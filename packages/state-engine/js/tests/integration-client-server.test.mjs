import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDefinition, loadDefinition } from "../src/definition.js";
import { ProtocolError } from "../src/protocol.js";
import { createRuntime } from "../src/runtime.js";
import { Deferred } from "../../test-harness/js/deferred.js";
import { ScriptedServer, ScriptedServerTransport } from "../../test-harness/js/scripted-server.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const definition = loadDefinition(path.join(MODULE_ROOT, "contract"));

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function flushMicrotasks() {
  for (let index = 0; index < 16; index += 1) {
    await Promise.resolve();
  }
}

function journeyDefinition() {
  return createDefinition({
    charts: [
      {
        id: "clientJourney",
        version: 1,
        initial: "ready",
        events: ["WATCH", "SEEK", "SEGMENT_READY", "DISPOSE"],
        channels: {
          seek: { keyFrom: "payload.position" },
          aux: {},
        },
        guards: {
          hasSeekTarget: { op: "exists", path: "payload.position" },
        },
        states: {
          ready: {},
          pending: {},
        },
        transitions: [
          {
            from: "ready",
            event: "WATCH",
            target: "ready",
            effects: [
              { op: "start-aux", channel: "aux", key: "aux", args: { watch: true } },
            ],
          },
          {
            from: "ready",
            event: "SEEK",
            guard: "hasSeekTarget",
            target: "pending",
            startsEpoch: true,
            effects: [
              { op: "cancel", channel: "seek", args: {} },
              { op: "send-seek-demand", channel: "seek", args: {} },
            ],
          },
          {
            from: "pending",
            event: "SEEK",
            guard: "hasSeekTarget",
            target: "pending",
            startsEpoch: true,
            effects: [
              { op: "cancel", channel: "seek", args: {} },
              { op: "send-seek-demand", channel: "seek", args: {} },
            ],
          },
          { from: "pending", event: "SEGMENT_READY", target: "ready" },
          { from: "ready", event: "DISPOSE", target: "ready" },
          { from: "pending", event: "DISPOSE", target: "ready" },
        ],
      },
    ],
  });
}

function request(channel, key, epochId, type, payload = undefined) {
  const event = { type };
  if (payload !== undefined) event.payload = payload;
  return { channel, key, epochId, event };
}

test("scripted server rejects invalid envelopes with stable codes and records them", () => {
  const server = new ScriptedServer({ handler: () => ({ type: "DONE" }) });
  assert.throws(
    () =>
      server.submit({
        channel: "seek",
        epochId: 1,
        event: { type: "send-seek-demand" },
      }),
    (error) =>
      error instanceof ProtocolError &&
      error.code === "MISSING_FIELD" &&
      error.path === "key",
  );
  assert.throws(
    () => server.submit({ ...request("seek", "1", 1, "WORK"), extra: true }),
    (error) => error instanceof ProtocolError && error.code === "UNKNOWN_FIELD",
  );
  assert.throws(
    () => server.cancel({ channel: "" }),
    (error) => error instanceof ProtocolError && error.code === "INVALID_FIELD",
  );
  assert.throws(
    () => server.cancel({ channel: "seek", key: "1" }),
    (error) => error instanceof ProtocolError && error.code === "UNKNOWN_FIELD",
  );
  assert.equal(server.invalid.length, 4);
  assert.deepEqual(
    server.invalid.map((entry) => [entry.kind, entry.code, entry.path]),
    [
      ["request", "MISSING_FIELD", "key"],
      ["request", "UNKNOWN_FIELD", "extra"],
      ["cancel", "INVALID_FIELD", "channel"],
      ["cancel", "UNKNOWN_FIELD", "key"],
    ],
  );
  assert.equal(server.pending().length, 0);
  assert.equal(server.requests.length, 0);
  assert.equal(server.cancels.length, 0);
});

test("scripted server invalid response event rejects waiters and does not leave a flight", async () => {
  const server = new ScriptedServer({ handler: () => undefined });
  const pending = server.submit(request("seek", "10", 1, "send-seek-demand"));
  const [flight] = server.pending();
  server.release(flight.id, { type: "" });
  await assert.rejects(
    pending,
    (error) =>
      error instanceof ProtocolError &&
      error.code === "INVALID_FIELD" &&
      error.path === "event.type",
  );
  assert.equal(server.pending().length, 0);
  assert.equal(server.responses.length, 0);
  assert.equal(server.invalid.at(-1).kind, "response");
});

test("scripted server shares single-flight work, stamps subscriber epochs and releases out of order", async () => {
  const handlerCalls = [];
  const server = new ScriptedServer({
    handler(input, context) {
      handlerCalls.push({ channel: input.channel, key: input.key, signal: context.signal });
      return undefined;
    },
  });

  const first = server.submit(
    request("seek", "10", 1, "send-seek-demand", { position: 10 }),
  );
  const second = server.submit(
    request("seek", "10", 2, "send-seek-demand", { position: 10 }),
  );
  const other = server.submit(request("aux", "aux", 1, "start-aux", { watch: true }));

  assert.equal(handlerCalls.length, 2);
  const flights = server.pending();
  assert.equal(flights.length, 2);
  const seekFlight = flights.find((flight) => flight.channel === "seek");
  const auxFlight = flights.find((flight) => flight.channel === "aux");
  assert.ok(seekFlight && auxFlight);
  assert.equal(seekFlight.subscribers, 2);
  assert.deepEqual(seekFlight.epochs, [1, 2]);
  assert.equal(auxFlight.subscribers, 1);
  assert.equal(
    handlerCalls.filter((call) => call.channel === "seek").length,
    1,
    "same channel/key/type shares one handler run",
  );

  // Out of order: the later request's response is released first.
  assert.equal(
    server.release(auxFlight.id, { type: "AUX_READY", payload: { done: true } }),
    auxFlight.id,
  );
  assert.deepEqual(await other, {
    event: { type: "AUX_READY", epochId: 1, payload: { done: true } },
  });
  assert.equal(server.pending().length, 1);
  assert.equal(handlerCalls.length, 2);

  assert.equal(
    server.release(seekFlight.id, { type: "SEGMENT_READY", payload: { position: 10 } }),
    seekFlight.id,
  );
  const [firstResponse, secondResponse] = await Promise.all([first, second]);
  assert.deepEqual(firstResponse, {
    event: { type: "SEGMENT_READY", epochId: 1, payload: { position: 10 } },
  });
  assert.deepEqual(secondResponse, {
    event: { type: "SEGMENT_READY", epochId: 2, payload: { position: 10 } },
  });
  assert.equal(server.pending().length, 0);
  assert.deepEqual(
    server.stats(),
    {
      active_flights: 0,
      subscribers: 0,
      handler_calls: 2,
      completed: 2,
      cancelled_subscribers: 0,
      requests: 3,
      cancels: 0,
    },
  );
});

test("scripted server cancel filters channel/epoch, aborts only the last waiter and suppresses late results", async () => {
  const signals = new Map();
  let lateDeferred = null;
  const server = new ScriptedServer({
    handler(input, context) {
      signals.set(`${input.channel}:${input.key}:${input.epochId}`, context.signal);
      if (input.channel === "slow") return lateDeferred.promise;
      return undefined;
    },
  });

  const seekOne = server.submit(request("seek", "10", 1, "send-seek-demand", { position: 10 }));
  const seekTwo = server.submit(request("seek", "20", 2, "send-seek-demand", { position: 20 }));
  const aux = server.submit(request("aux", "aux", 2, "start-aux", { watch: true }));
  // Two waiters on one single-flight key: cancelling one keeps the shared work alive.
  const sharedOne = server.submit(request("shared", "s", 1, "work", { id: 1 }));
  const sharedTwo = server.submit(request("shared", "s", 2, "work", { id: 2 }));

  assert.equal(server.pending().length, 4);
  assert.equal(server.cancel({ channel: "seek", epochId: 1 }), 1);
  await assert.rejects(
    seekOne,
    (error) => error.code === "REQUEST_CANCELLED" && error.channel === "seek" && error.epochId === 1,
  );
  assert.equal(signals.get("seek:10:1").aborted, true);
  assert.equal(signals.get("seek:20:2").aborted, false);
  assert.equal(signals.get("aux:aux:2").aborted, false);
  assert.equal(server.pending().length, 3);

  // Cancel one waiter of the shared key: flight stays active for the other waiter.
  assert.equal(server.cancel({ channel: "shared", epochId: 1 }), 1);
  await assert.rejects(sharedOne, (error) => error.code === "REQUEST_CANCELLED");
  const sharedFlight = server.pending().find((flight) => flight.channel === "shared");
  assert.ok(sharedFlight);
  assert.equal(sharedFlight.subscribers, 1);
  assert.equal(signals.get("shared:s:1").aborted, false);
  // The signal passed to the single-flight worker belongs to the flight, not a waiter.

  // Cancel aux by channel: only aux is affected.
  assert.equal(server.cancel({ channel: "aux" }), 1);
  await assert.rejects(aux, (error) => error.code === "REQUEST_CANCELLED");
  assert.equal(signals.get("aux:aux:2").aborted, true);
  assert.equal(server.pending().length, 2);
  assert.equal(signals.get("seek:20:2").aborted, false);

  // Late completion after the last waiter cancelled is not emitted.
  lateDeferred = new Deferred();
  const slow = server.submit(request("slow", "s1", 3, "work", {}));
  assert.equal(server.cancel({ channel: "slow" }), 1);
  await assert.rejects(slow, (error) => error.code === "REQUEST_CANCELLED");
  lateDeferred.resolve({ type: "SEGMENT_READY", payload: { late: true } });
  await flushMicrotasks();
  assert.equal(server.responses.length, 0);
  assert.equal(server.pending().length, 2);

  const remaining = server.pending();
  const seekFlight = remaining.find((flight) => flight.channel === "seek");
  const shared = remaining.find((flight) => flight.channel === "shared");
  server.release(seekFlight.id, { type: "SEGMENT_READY", payload: { position: 20 } });
  server.release(shared.id, { type: "DONE", payload: { ok: true } });
  assert.deepEqual(await seekTwo, {
    event: { type: "SEGMENT_READY", epochId: 2, payload: { position: 20 } },
  });
  assert.deepEqual(await sharedTwo, {
    event: { type: "DONE", epochId: 2, payload: { ok: true } },
  });
  assert.deepEqual(server.cancels, [
    { channel: "seek", epochId: 1 },
    { channel: "shared", epochId: 1 },
    { channel: "aux" },
    { channel: "slow" },
  ]);
  assert.equal(server.stats().cancelled_subscribers, 4);
  assert.equal(server.pending().length, 0);
});

test("client runtime journey: SEEK -> request -> pending -> ready over JSON protocol envelopes", async () => {
  const server = new ScriptedServer({ handler: () => undefined });
  const transport = new ScriptedServerTransport(server, { roundtrip: true });
  const runtime = createRuntime({
    definition: journeyDefinition(),
    chartId: "clientJourney",
    transport,
    id: "journey",
  });
  const entries = [];
  runtime.subscribe((entry) => entries.push(entry));

  // Prohibited intent without the guard payload is rejected without I/O.
  runtime.dispatch({ type: "SEEK" });
  assert.deepEqual(runtime.getState(), { value: "ready", context: {}, epochId: 0 });
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(server.requests.length, 0);
  assert.equal(entries.length, 0);

  // BEFORE: ready, no pending request, no observer entry.
  assert.deepEqual(runtime.getState(), { value: "ready", context: {}, epochId: 0 });
  assert.equal(server.pending().length, 0);

  // SEEK -> request over the protocol (serialized and parsed back).
  runtime.dispatch({ type: "SEEK", payload: { position: 42 } });
  assert.deepEqual(runtime.getState(), { value: "pending", context: {}, epochId: 1 });
  assert.deepEqual(runtime.activeChannels(), ["seek"]);
  assert.equal(server.requests.length, 1);
  assert.deepEqual(server.requests[0], {
    channel: "seek",
    key: "42",
    epochId: 1,
    event: { type: "send-seek-demand", payload: {} },
  });
  const [flight] = server.pending();
  assert.equal(flight.channel, "seek");
  assert.equal(flight.epochId, 1);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].state, { value: "pending", context: {}, epochId: 1 });

  // PENDING is observable: no response yet, state not ready, channel active.
  assert.equal(runtime.getState().value, "pending");
  assert.notDeepEqual(runtime.getState(), { value: "ready", context: {}, epochId: 1 });
  assert.equal(server.pending().length, 1);

  // Server completes the request: response envelope travels back through JSON.
  const payload = { position: 42, nested: { label: "segmento" }, tags: ["a", "b"] };
  server.release(flight.id, { type: "SEGMENT_READY", payload });
  await flushMicrotasks();

  // AFTER: ready at the same epoch, channel released, no pending work.
  assert.deepEqual(runtime.getState(), { value: "ready", context: {}, epochId: 1 });
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(server.pending().length, 0);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[1].event, {
    type: "SEGMENT_READY",
    epochId: 1,
    payload,
  });
  assert.deepEqual(entries[1].state, { value: "ready", context: {}, epochId: 1 });
  assert.deepEqual(entries[1].effects, []);
  assert.equal(server.responses.length, 1);
  assert.equal(server.responses[0].event.epochId, 1);
  assert.equal(server.responses[0].event.payload.nested.label, "segmento");
});

test("cancel is scoped to one channel and a late stale response from another channel is discarded", async () => {
  const server = new ScriptedServer({ handler: () => undefined });
  const transport = new ScriptedServerTransport(server, { roundtrip: true });
  const runtime = createRuntime({
    definition: journeyDefinition(),
    chartId: "clientJourney",
    transport,
    id: "journey-stale",
  });
  const entries = [];
  runtime.subscribe((entry) => entries.push(entry));

  // WATCH opens an aux request at epoch 0 that should survive a later seek.
  runtime.dispatch({ type: "WATCH" });
  assert.deepEqual(runtime.getState(), { value: "ready", context: {}, epochId: 0 });
  assert.deepEqual(runtime.activeChannels(), ["aux"]);
  assert.deepEqual(server.requests[0], {
    channel: "aux",
    key: "aux",
    epochId: 0,
    event: { type: "start-aux", payload: { watch: true } },
  });

  // First SEEK epoch 1: aux stays active, seek has its own channel/token.
  runtime.dispatch({ type: "SEEK", payload: { position: 10 } });
  assert.deepEqual(runtime.getState(), { value: "pending", context: {}, epochId: 1 });
  assert.deepEqual(runtime.activeChannels(), ["aux", "seek"]);
  assert.equal(server.pending().length, 2);
  const auxFlight = server.pending().find((flight) => flight.channel === "aux");
  const firstSeekFlight = server.pending().find((flight) => flight.channel === "seek");
  assert.ok(auxFlight && firstSeekFlight);

  // Second SEEK epoch 2: only the seek channel is aborted/cancelled.
  runtime.dispatch({ type: "SEEK", payload: { position: 20 } });
  assert.deepEqual(runtime.getState(), { value: "pending", context: {}, epochId: 2 });
  assert.deepEqual(runtime.activeChannels(), ["aux", "seek"]);
  assert.deepEqual(server.cancels, [{ channel: "seek", epochId: 1 }]);
  assert.equal(server.pending().length, 2);
  assert.ok(server.pending().some((flight) => flight.id === auxFlight.id));
  assert.ok(server.pending().some((flight) => flight.channel === "seek" && flight.epochId === 2));
  assert.equal(server.pending().some((flight) => flight.id === firstSeekFlight.id), false);
  const secondSeekFlight = server.pending().find((flight) => flight.channel === "seek");

  // Releasing the old aux response with its stale epoch reaches the runtime
  // through the protocol but must not change state, notify or issue effects.
  const entriesBeforeStale = entries.length;
  const requestsBeforeStale = server.requests.length;
  server.release(auxFlight.id, {
    type: "SEGMENT_READY",
    epochId: 0,
    payload: { late: true },
  });
  await flushMicrotasks();
  assert.deepEqual(runtime.getState(), { value: "pending", context: {}, epochId: 2 });
  assert.equal(entries.length, entriesBeforeStale);
  assert.equal(server.requests.length, requestsBeforeStale);
  assert.deepEqual(runtime.activeChannels(), ["seek"]);
  assert.equal(server.pending().length, 1);
  assert.equal(server.pending()[0].id, secondSeekFlight.id);
  assert.equal(server.responses.length, 1);
  assert.equal(server.responses[0].event.payload.late, true);

  // Only the current seek response completes the journey.
  server.release(secondSeekFlight.id, {
    type: "SEGMENT_READY",
    epochId: 2,
    payload: { position: 20 },
  });
  await flushMicrotasks();
  assert.deepEqual(runtime.getState(), { value: "ready", context: {}, epochId: 2 });
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(entries.length, entriesBeforeStale + 1);
  assert.deepEqual(entries.at(-1).event, {
    type: "SEGMENT_READY",
    epochId: 2,
    payload: { position: 20 },
  });
  assert.equal(server.pending().length, 0);
  assert.deepEqual(server.cancels, [{ channel: "seek", epochId: 1 }]);
  assert.equal(server.stats().cancelled_subscribers, 1);
});

async function runDeterministicJourney() {
  const server = new ScriptedServer({ handler: () => undefined });
  const transport = new ScriptedServerTransport(server, { roundtrip: true });
  const runtime = createRuntime({
    definition: journeyDefinition(),
    chartId: "clientJourney",
    transport,
    id: "journey-repeat",
  });
  const transcripts = [];
  runtime.subscribe((entry) => transcripts.push(clone(entry)));
  runtime.dispatch({ type: "WATCH" });
  runtime.dispatch({ type: "SEEK", payload: { position: 5 } });
  runtime.dispatch({ type: "SEEK", payload: { position: 15 } });
  const pending = server.pending();
  const auxFlight = pending.find((flight) => flight.channel === "aux");
  const seekFlight = pending.find((flight) => flight.channel === "seek");
  server.release(auxFlight.id, { type: "SEGMENT_READY", epochId: 0, payload: { late: true } });
  await flushMicrotasks();
  server.release(seekFlight.id, { type: "SEGMENT_READY", payload: { position: 15 } });
  await flushMicrotasks();
  return clone({
    state: runtime.getState(),
    activeChannels: runtime.activeChannels(),
    entries: transcripts,
    requests: server.requests,
    cancels: server.cancels,
    responses: server.responses,
    stats: server.stats(),
  });
}

test("client-server fake journey is deterministic across repeated runs", async () => {
  const first = await runDeterministicJourney();
  for (let index = 0; index < 4; index += 1) {
    assert.deepEqual(await runDeterministicJourney(), first);
  }
  assert.equal(first.state.value, "ready");
  assert.equal(first.state.epochId, 2);
  assert.equal(first.cancels.length, 1);
  assert.equal(first.responses.length, 2);
});
