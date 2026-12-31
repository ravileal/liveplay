// Deterministic stdio transport: spawns the Python server_stdio harness,
// exchanges JSON lines using the canonical request/cancel/response envelopes
// and keeps both virtual clocks aligned with acknowledged `advance` commands.
// No real timers or sleeps are used.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { cloneJsonValue } from "../../js/src/epoch.js";
import {
  parseResponse,
  serializeCancel,
  serializeRequest,
} from "../../js/src/protocol.js";
import { effectToRequest } from "./scripted-server.js";

function cancelledError(channel, epochId) {
  const error = new Error(`Request cancelled for channel ${channel}`);
  error.name = "RequestCancelledError";
  error.code = "REQUEST_CANCELLED";
  error.channel = channel;
  error.epochId = epochId;
  return error;
}

function closedError() {
  const error = new Error("Stdio transport closed");
  error.name = "TransportClosedError";
  error.code = "TRANSPORT_CLOSED";
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class StdioTransport {
  constructor(options = {}) {
    if (!isPlainObject(options)) {
      throw new TypeError("StdioTransport options must be an object");
    }
    const { scriptPath, cwd, python = "python3", args = [], id = null, env } = options;
    if (typeof scriptPath !== "string" || scriptPath.length === 0) {
      throw new TypeError("StdioTransport requires scriptPath");
    }
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
      throw new TypeError("StdioTransport args must be an array of strings");
    }
    this.scriptPath = scriptPath;
    this.cwd = cwd;
    this.id = id;
    this.calls = [];
    this.requests = [];
    this.cancels = [];
    this.responses = [];
    this.unmatched = [];
    this.protocolErrors = [];
    this.stderr = "";
    this.serverNow = 0;
    this.bridgeClosed = false;
    this.bridgeStats = null;
    this.exited = false;
    this.exitCode = null;
    this.exitSignal = null;
    this.closed = false;
    this._sequence = 0;
    this._commands = new Map();
    this._inflight = new Set();
    this._pendingSends = new Map();
    this._shutdown = false;
    this._reader = null;

    this.child = spawn(python, [scriptPath, ...args], {
      cwd,
      env: {
        ...process.env,
        ...(env ?? {}),
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONUNBUFFERED: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this._ready = new Promise((resolve, reject) => {
      this.child.once("spawn", () => resolve());
      this.child.once("error", (error) => {
        this.protocolErrors.push({
          kind: "spawn",
          message: `${error.name}: ${error.message}`,
        });
        reject(error);
      });
    });
    this._ready.catch(() => {});

    this._exitPromise = new Promise((resolve) => {
      this.child.once("close", (code, signal) => {
        this.exited = true;
        this.exitCode = code;
        this.exitSignal = signal;
        this.exitCode = this.child.exitCode;
        this.exitSignal = this.child.signalCode ?? signal;
        this._reader?.close();
        resolve({ code, signal });
      });
    });

    this._reader = createInterface({
      input: this.child.stdout,
      crlfDelay: Infinity,
    });
    this._reader.on("line", (line) => this._handleLine(line));
  }

  async start() {
    await this._ready;
    return this;
  }

  _allocateId() {
    this._sequence += 1;
    return this._sequence;
  }

  async _writeCommandWithId(id, payload) {
    await this._ready;
    if (this._shutdown) throw closedError();
    const line = JSON.stringify({ id, ...payload });
    const promise = new Promise((resolve, reject) => {
      this._commands.set(id, { resolve, reject });
    });
    const tracked = promise.finally(() => {
      this._inflight.delete(tracked);
    });
    this._inflight.add(tracked);
    this.child.stdin.write(`${line}\n`);
    return promise;
  }

  async _writeCommand(payload) {
    const id = this._allocateId();
    return this._writeCommandWithId(id, payload);
  }

  _handleLine(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch (error) {
      this.protocolErrors.push({
        kind: "stdout-json",
        message: `${error.name}: ${error.message}`,
      });
      return;
    }
    if (!isPlainObject(message)) {
      this.protocolErrors.push({ kind: "stdout-shape", message: raw });
      return;
    }
    if (message.kind === "response") {
      this._handleResponse(message);
      return;
    }
    if (typeof message.id === "number") {
      const entry = this._commands.get(message.id);
      if (!entry) {
        this.protocolErrors.push({
          kind: "unknown-command-id",
          message: raw,
        });
        return;
      }
      this._commands.delete(message.id);
      if (message.ok === true) {
        entry.resolve(message);
      } else {
        entry.reject(
          new Error(
            `Command ${message.id} failed: ${
              message.error?.message ?? message.error ?? "unknown error"
            }`,
          ),
        );
      }
      return;
    }
    this.protocolErrors.push({ kind: "stdout-unexpected", message: raw });
  }

  _handleResponse(message) {
    let envelope;
    try {
      envelope = parseResponse(message.response);
    } catch (error) {
      this.protocolErrors.push({
        kind: "response-protocol",
        message: `${error.name}: ${error.message}`,
      });
      return;
    }
    if (
      typeof message.requestId !== "number" ||
      typeof message.channel !== "string" ||
      typeof message.key !== "string" ||
      !Number.isInteger(message.epochId)
    ) {
      this.protocolErrors.push({
        kind: "response-metadata",
        message: JSON.stringify(message),
      });
      return;
    }
    const entry = this._pendingSends.get(message.requestId);
    if (!entry) {
      this.unmatched.push({
        requestId: message.requestId,
        channel: message.channel,
        key: message.key,
        epochId: message.epochId,
        event: envelope.event,
      });
      return;
    }
    if (
      message.channel !== entry.request.channel ||
      message.key !== entry.request.key ||
      message.epochId !== entry.request.epochId ||
      envelope.event.epochId !== message.epochId
    ) {
      this.protocolErrors.push({
        kind: "response-routing-mismatch",
        expected: {
          channel: entry.request.channel,
          key: entry.request.key,
          epochId: entry.request.epochId,
        },
        actual: {
          channel: message.channel,
          key: message.key,
          epochId: message.epochId,
          eventEpochId: envelope.event.epochId,
        },
      });
      entry.finish(
        entry.reject,
        new Error("Response routing mismatch in stdio transport"),
      );
      return;
    }
    this.responses.push({
      requestId: message.requestId,
      channel: message.channel,
      key: message.key,
      epochId: message.epochId,
      event: cloneJsonValue(envelope.event),
    });
    entry.finish(entry.resolve, envelope.event);
  }

  send(effect, context = {}) {
    const signal = context.signal;
    let request;
    let requestText;
    let buildError = null;
    try {
      request = effectToRequest(effect, context);
      requestText = serializeRequest(request);
    } catch (error) {
      buildError = error;
    }
    const call = {
      index: this.calls.length,
      effect: cloneJsonValue(effect),
      context,
      deferred: { settled: false },
    };
    this.calls.push(call);
    let resolveSend;
    let rejectSend;
    const promise = new Promise((resolve, reject) => {
      resolveSend = resolve;
      rejectSend = reject;
    });
    call.promise = promise;
    if (buildError !== null) {
      call.deferred.settled = true;
      this.protocolErrors.push({
        kind: "effect-protocol",
        message: `${buildError.name}: ${buildError.message}`,
      });
      rejectSend(buildError);
      promise.catch(() => {});
      return promise;
    }
    const id = this._allocateId();
    const entry = {
      request,
      call,
      settle: false,
      finish: (fn, value) => {
        if (entry.settle) return;
        entry.settle = true;
        call.deferred.settled = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        this._pendingSends.delete(id);
        fn(value);
      },
      resolve: resolveSend,
      reject: rejectSend,
    };
    this._pendingSends.set(id, entry);

    const sendCancel = () => {
      const channel = request.channel;
      const epochId = request.epochId;
      this.cancels.push(cloneJsonValue({ channel, epochId }));
      let cancelText;
      try {
        cancelText = serializeCancel({ channel, epochId });
      } catch (error) {
        this.protocolErrors.push({
          kind: "cancel-protocol",
          message: `${error.name}: ${error.message}`,
        });
        return;
      }
      const cancelId = this._allocateId();
      this._writeCommandWithId(cancelId, {
        command: "cancel",
        cancel: cancelText,
      }).catch((error) => {
        this.protocolErrors.push({
          kind: "cancel-command",
          message: `${error.name}: ${error.message}`,
        });
      });
    };

    const onAbort = () => {
      sendCancel();
      entry.finish(
        entry.reject,
        cancelledError(request.channel, request.epochId),
      );
    };
    if (signal) {
      if (signal.aborted) {
        entry.finish(
          entry.reject,
          cancelledError(request.channel, request.epochId),
        );
        promise.catch(() => {});
        return promise;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    this.requests.push(cloneJsonValue(request));
    const ackPromise = this._writeCommandWithId(id, {
      command: "submit",
      request: requestText,
    });
    ackPromise.then(
      (message) => {
        if (typeof message.rejected === "string") {
          const error = new Error(
            `Request rejected by server: ${message.rejected}`,
          );
          error.name = "RequestRejectedError";
          error.code = message.rejected;
          entry.finish(entry.reject, error);
        }
      },
      (error) => {
        entry.finish(entry.reject, error);
      },
    );
    promise.catch(() => {});
    return promise;
  }

  pending() {
    const pending = [];
    for (const call of this.calls) {
      if (call.deferred.settled !== true) pending.push(call);
    }
    return pending;
  }

  async whenIdle() {
    await this._ready;
    for (;;) {
      const inflight = Array.from(this._inflight);
      if (inflight.length === 0) return;
      const results = await Promise.allSettled(inflight);
      const rejected = results.find((result) => result.status === "rejected");
      if (rejected) throw rejected.reason;
    }
  }

  async syncClock(now) {
    if (!Number.isInteger(now) || now < 0) {
      throw new RangeError("syncClock requires a non-negative integer");
    }
    await this.whenIdle();
    if (now < this.serverNow) {
      throw new Error(
        `Server clock is already at ${this.serverNow}; cannot move back to ${now}`,
      );
    }
    const delta = now - this.serverNow;
    if (delta > 0) {
      const message = await this._writeCommand({
        command: "advance",
        ms: delta,
      });
      if (message.now !== now) {
        this.protocolErrors.push({
          kind: "advance-mismatch",
          expected: now,
          actual: message.now,
        });
        throw new Error(
          `Server clock mismatch: expected ${now}, received ${message.now}`,
        );
      }
      this.serverNow = message.now;
    }
    await this.whenIdle();
    return this.serverNow;
  }

  async serverSnapshot() {
    await this.whenIdle();
    const message = await this._writeCommand({ command: "snapshot" });
    if (!isPlainObject(message.snapshot)) {
      throw new Error("Snapshot command returned an invalid snapshot");
    }
    this.serverNow = message.snapshot.clock.now;
    return message.snapshot;
  }

  _rejectPendingSends(error) {
    for (const [id, entry] of Array.from(this._pendingSends.entries())) {
      this._pendingSends.delete(id);
      entry.finish(entry.reject, error);
    }
  }

  async closeBridge() {
    if (this.bridgeClosed) return this.bridgeStats;
    await this.whenIdle();
    const message = await this._writeCommand({ command: "close" });
    this.bridgeClosed = true;
    this.bridgeStats = cloneJsonValue(message.stats);
    this._rejectPendingSends(closedError());
    return this.bridgeStats;
  }

  async shutdown() {
    if (this.exited) return this._exitPromise;
    try {
      await this.whenIdle();
    } catch {
      // Pending command errors are reported through state()/protocolErrors.
    }
    if (!this.bridgeClosed && !this._shutdown) {
      try {
        await this.closeBridge();
      } catch (error) {
        this.protocolErrors.push({
          kind: "close-command",
          message: `${error.name}: ${error.message}`,
        });
      }
    }
    this._shutdown = true;
    this._rejectPendingSends(closedError());
    for (const [id, entry] of this._commands) {
      this._commands.delete(id);
      entry.reject(closedError());
    }
    try {
      this.child.stdin.end();
    } catch {
      // The child may already have exited.
    }
    const result = await this._exitPromise;
    this.closed = true;
    return result;
  }

  async close() {
    return this.shutdown();
  }

  transcript() {
    return cloneJsonValue({
      requests: this.requests,
      cancels: this.cancels,
      responses: this.responses,
      unmatched: this.unmatched,
      protocol_errors: this.protocolErrors.map((entry) => ({ ...entry })),
      server_now: this.serverNow,
      bridge_closed: this.bridgeClosed,
    });
  }

  state() {
    return cloneJsonValue({
      exited: this.exited,
      exit_code: this.child.exitCode,
      exit_signal: this.child.signalCode,
      stderr: this.stderr,
      requests: this.requests,
      cancels: this.cancels,
      responses: this.responses,
      unmatched: this.unmatched,
      protocol_errors: this.protocolErrors,
      server_now: this.serverNow,
      bridge_closed: this.bridgeClosed,
      pending_commands: this._commands.size,
      pending_sends: this._pendingSends.size,
      stdin_destroyed: this.child.stdin.destroyed,
      stdout_destroyed: this.child.stdout.destroyed,
      stderr_destroyed: this.child.stderr.destroyed,
    });
  }
}
