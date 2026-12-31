// Scripted fake server speaking the strict request/cancel/response protocol.
// Simulates single-flight per (channel, event type, key), out-of-order release,
// per-channel/epoch cancel and suppressed late results without timers/IO.

import { cloneJsonValue } from "../../js/src/epoch.js";
import {
  ProtocolError,
  parseCancel,
  parseRequest,
  parseResponse,
  serializeCancel,
  serializeRequest,
  serializeResponse,
  validateCancel,
  validateRequest,
  validateResponse,
} from "../../js/src/protocol.js";
import { Deferred } from "./deferred.js";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isThenable(value) {
  return (
    value !== null && typeof value === "object" && typeof value.then === "function"
  );
}

function cancelledError(channel, epochId) {
  const error = new Error(`Request cancelled for channel ${channel}`);
  error.name = "RequestCancelledError";
  error.code = "REQUEST_CANCELLED";
  error.channel = channel;
  error.epochId = epochId;
  return error;
}

function defaultHandler(request) {
  return { type: "ACK", payload: { channel: request.channel, key: request.key } };
}

export class ScriptedServer {
  constructor({ handler = defaultHandler } = {}) {
    if (typeof handler !== "function") {
      throw new TypeError("ScriptedServer handler must be a function");
    }
    this.handler = handler;
    this.requests = [];
    this.cancels = [];
    this.responses = [];
    this.invalid = [];
    this._flights = new Map();
    this._nextFlightId = 1;
    this._nextSubscriberId = 1;
    this._handlerCalls = 0;
    this._completed = 0;
    this._cancelledSubscribers = 0;
  }

  _recordInvalid(kind, error) {
    this.invalid.push({
      kind,
      code: error.code,
      path: error.path,
      message: error.message,
    });
  }

  _validate(raw, validate, kind) {
    try {
      return validate(raw);
    } catch (error) {
      if (error instanceof ProtocolError) this._recordInvalid(kind, error);
      throw error;
    }
  }

  submit(rawEnvelope) {
    const request = this._validate(rawEnvelope, validateRequest, "request");
    this.requests.push(cloneJsonValue(request));
    const flightKey = `${request.channel}\u0000${request.event.type}\u0000${request.key}`;
    let flight = this._flights.get(flightKey);
    const isNew = !flight;
    if (isNew) {
      flight = {
        id: this._nextFlightId,
        flightKey,
        channel: request.channel,
        key: request.key,
        type: request.event.type,
        request: cloneJsonValue(request),
        subscribers: new Map(),
        controller: new AbortController(),
        cancelled: false,
        done: false,
      };
      this._nextFlightId += 1;
      this._flights.set(flightKey, flight);
    }
    const subscriber = {
      id: this._nextSubscriberId,
      request: cloneJsonValue(request),
      deferred: new Deferred(),
      flight,
    };
    this._nextSubscriberId += 1;
    flight.subscribers.set(subscriber.id, subscriber);
    if (isNew) this._startFlight(flight);
    return subscriber.deferred.promise;
  }

  _startFlight(flight) {
    this._handlerCalls += 1;
    let outcome;
    try {
      outcome = this.handler(cloneJsonValue(flight.request), {
        signal: flight.controller.signal,
        flightId: flight.id,
        channel: flight.channel,
        key: flight.key,
      });
    } catch (error) {
      this._failFlight(flight, error);
      return;
    }
    if (isThenable(outcome)) {
      Promise.resolve(outcome).then(
        (result) => {
          if (flight.cancelled || flight.done) return;
          this._completeFlight(flight, result);
        },
        (error) => {
          if (flight.cancelled || flight.done) return;
          this._failFlight(flight, error);
        },
      );
    } else if (outcome !== undefined) {
      this._completeFlight(flight, outcome);
    }
  }

  _completeFlight(flight, rawEvent) {
    if (flight.done || flight.cancelled) return;
    let base;
    try {
      base = validateResponse({ event: rawEvent }).event;
    } catch (error) {
      this._failFlight(flight, error);
      return;
    }
    flight.done = true;
    if (this._flights.get(flight.flightKey) === flight) {
      this._flights.delete(flight.flightKey);
    }
    const subscribers = Array.from(flight.subscribers.values());
    flight.subscribers.clear();
    for (const subscriber of subscribers) {
      const event = cloneJsonValue(base);
      if (!Object.hasOwn(event, "epochId")) {
        event.epochId = subscriber.request.epochId;
      }
      let response;
      try {
        response = validateResponse({ event });
      } catch (error) {
        if (error instanceof ProtocolError) this._recordInvalid("response", error);
        subscriber.deferred.reject(error);
        continue;
      }
      this.responses.push(cloneJsonValue(response));
      subscriber.deferred.resolve(response);
    }
    this._completed += 1;
  }

  _failFlight(flight, error) {
    if (flight.done || flight.cancelled) return;
    flight.done = true;
    if (this._flights.get(flight.flightKey) === flight) {
      this._flights.delete(flight.flightKey);
    }
    if (error instanceof ProtocolError) this._recordInvalid("response", error);
    const subscribers = Array.from(flight.subscribers.values());
    flight.subscribers.clear();
    for (const subscriber of subscribers) {
      subscriber.deferred.reject(error);
    }
  }

  cancel(rawEnvelope) {
    const envelope = this._validate(rawEnvelope, validateCancel, "cancel");
    this.cancels.push(cloneJsonValue(envelope));
    let cancelled = 0;
    const hasEpoch = Object.hasOwn(envelope, "epochId");
    for (const flight of Array.from(this._flights.values())) {
      if (flight.channel !== envelope.channel) continue;
      for (const subscriber of Array.from(flight.subscribers.values())) {
        if (hasEpoch && subscriber.request.epochId !== envelope.epochId) continue;
        flight.subscribers.delete(subscriber.id);
        cancelled += 1;
        this._cancelledSubscribers += 1;
        subscriber.deferred.reject(
          cancelledError(envelope.channel, subscriber.request.epochId),
        );
      }
      if (flight.subscribers.size === 0 && !flight.done) {
        flight.cancelled = true;
        if (!flight.controller.signal.aborted) flight.controller.abort();
        if (this._flights.get(flight.flightKey) === flight) {
          this._flights.delete(flight.flightKey);
        }
      }
    }
    return cancelled;
  }

  _findFlight(selector) {
    const flights = Array.from(this._flights.values());
    if (typeof selector === "number") {
      return flights.find((flight) => flight.id === selector);
    }
    if (typeof selector === "function") {
      return flights.find((flight) =>
        selector({
          id: flight.id,
          channel: flight.channel,
          key: flight.key,
          type: flight.type,
        }),
      );
    }
    if (isObject(selector)) {
      return flights.find((flight) => {
        if (selector.id !== undefined && flight.id !== selector.id) return false;
        if (selector.channel !== undefined && flight.channel !== selector.channel) return false;
        if (selector.key !== undefined && flight.key !== selector.key) return false;
        if (selector.type !== undefined && flight.type !== selector.type) return false;
        if (selector.epochId !== undefined) {
          return Array.from(flight.subscribers.values()).some(
            (subscriber) => subscriber.request.epochId === selector.epochId,
          );
        }
        return true;
      });
    }
    return undefined;
  }

  release(selector, rawEvent) {
    const flight = this._findFlight(selector);
    if (!flight) {
      throw new Error(`No pending scripted-server flight matching ${JSON.stringify(selector)}`);
    }
    this._completeFlight(flight, rawEvent);
    return flight.id;
  }

  pending() {
    return Array.from(this._flights.values()).map((flight) => ({
      id: flight.id,
      channel: flight.channel,
      key: flight.key,
      type: flight.type,
      epochId: flight.request.epochId,
      subscribers: flight.subscribers.size,
      epochs: Array.from(flight.subscribers.values()).map(
        (subscriber) => subscriber.request.epochId,
      ),
      request: cloneJsonValue(flight.request),
    }));
  }

  stats() {
    let subscribers = 0;
    for (const flight of this._flights.values()) subscribers += flight.subscribers.size;
    return {
      active_flights: this._flights.size,
      subscribers,
      handler_calls: this._handlerCalls,
      completed: this._completed,
      cancelled_subscribers: this._cancelledSubscribers,
      requests: this.requests.length,
      cancels: this.cancels.length,
    };
  }

  close() {
    for (const flight of Array.from(this._flights.values())) {
      flight.cancelled = true;
      if (!flight.controller.signal.aborted) flight.controller.abort();
      for (const subscriber of flight.subscribers.values()) {
        const error = new Error("Scripted server closed");
        error.name = "ServerClosedError";
        error.code = "SERVER_CLOSED";
        subscriber.deferred.reject(error);
      }
      flight.subscribers.clear();
    }
    this._flights.clear();
  }
}

export function effectToRequest(effect, context = {}) {
  if (!isObject(effect)) {
    throw new TypeError("Transport effect must be an object");
  }
  const args = isObject(effect.args) ? effect.args : {};
  return validateRequest({
    channel: context.channel !== undefined ? context.channel : effect.channel,
    key: context.key !== undefined ? context.key : effect.key,
    epochId: context.epochId !== undefined ? context.epochId : effect.epochId,
    event: {
      type: effect.op,
      payload: cloneJsonValue(args),
    },
  });
}

export class ScriptedServerTransport {
  constructor(server, { roundtrip = true, mapEffect = null } = {}) {
    if (
      server === null ||
      typeof server !== "object" ||
      typeof server.submit !== "function" ||
      typeof server.cancel !== "function"
    ) {
      throw new TypeError("ScriptedServerTransport requires a ScriptedServer-like object");
    }
    if (mapEffect !== null && typeof mapEffect !== "function") {
      throw new TypeError("mapEffect must be a function when provided");
    }
    this.server = server;
    this.roundtrip = roundtrip !== false;
    this.mapEffect = mapEffect;
  }

  send(effect, context = {}) {
    let request;
    try {
      const mapped = this.mapEffect ? this.mapEffect(effect, context) : effectToRequest(effect, context);
      request = validateRequest(mapped);
      if (this.roundtrip) {
        request = parseRequest(serializeRequest(request));
      }
    } catch (error) {
      return Promise.reject(error);
    }

    const signal = context.signal;
    if (signal && signal.aborted) {
      return Promise.reject(cancelledError(request.channel, request.epochId));
    }

    let cancelSent = false;
    const sendCancel = () => {
      if (cancelSent) return;
      cancelSent = true;
      try {
        let envelope = { channel: request.channel, epochId: request.epochId };
        if (this.roundtrip) {
          envelope = parseCancel(serializeCancel(envelope));
        } else {
          envelope = validateCancel(envelope);
        }
        this.server.cancel(envelope);
      } catch {
        // Cancellation is best-effort on the transport side; server errors do
        // not crash the runtime.
      }
    };
    if (signal) signal.addEventListener("abort", sendCancel, { once: true });

    let pending;
    try {
      pending = this.server.submit(request);
    } catch (error) {
      if (signal) signal.removeEventListener("abort", sendCancel);
      return Promise.reject(error);
    }
    return Promise.resolve(pending).then(
      (responseEnvelope) => {
        if (signal) signal.removeEventListener("abort", sendCancel);
        const response = this.roundtrip
          ? parseResponse(serializeResponse(responseEnvelope))
          : validateResponse(responseEnvelope);
        return response.event;
      },
      (error) => {
        if (signal) signal.removeEventListener("abort", sendCancel);
        throw error;
      },
    );
  }
}
