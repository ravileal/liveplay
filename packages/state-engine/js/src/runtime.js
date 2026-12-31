// Client runtime: serialized event queue, synchronous reducer, isolated
// observer, per-channel active cancellation and asynchronous response re-entry.
// I/O is delegated to the injected transport; this module owns no networking
// and never uses global clock or random sources.

import { StatechartError } from "./definition.js";
import { cloneJsonValue } from "./epoch.js";
import { createCancellationRegistry } from "./cancellation.js";
import { createObserver } from "./observer.js";
import { createInitialState, createReducer } from "./reducer.js";

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function createObserverBridge(provided) {
  if (provided === undefined || provided === null) {
    const hub = createObserver();
    return { hub, mirror: null };
  }
  if (typeof provided.subscribe === "function" && typeof provided.emit === "function") {
    return { hub: provided, mirror: null };
  }
  if (typeof provided.record === "function") {
    return { hub: createObserver(), mirror: provided };
  }
  throw new TypeError("Runtime observer must expose subscribe/emit or record");
}

export function createRuntime(options = {}) {
  const { definition, chartId, transport, clock, id, observer } = options;

  if (!isNonEmptyString(chartId)) {
    throw new StatechartError("UNKNOWN_CHART", String(chartId), `Unknown chart: ${chartId}`);
  }
  if (transport === null || typeof transport !== "object" || typeof transport.send !== "function") {
    throw new TypeError("Runtime requires a transport with send(effect, context)");
  }
  if (
    clock !== undefined &&
    clock !== null &&
    typeof clock !== "object" &&
    typeof clock !== "function"
  ) {
    throw new TypeError("Runtime clock must be an object when provided");
  }

  const runtimeId = isNonEmptyString(id) ? id : "runtime";
  const reducer = createReducer(definition, chartId);
  let state = createInitialState(definition, chartId);
  const cancellation = createCancellationRegistry();
  const { hub, mirror } = createObserverBridge(observer);

  let queue = [];
  let draining = false;
  let disposing = false;
  let disposed = false;

  function getState() {
    return cloneJsonValue(state);
  }

  function notify(entry) {
    try {
      hub.emit(entry);
    } catch {
      // Custom observers may throw; the queue must keep running.
    }
    if (mirror !== null) {
      try {
        mirror.record(entry);
      } catch {
        // A failing recording observer never breaks the queue.
      }
    }
  }

  function clearObservers() {
    try {
      hub.clear();
    } catch {
      // Clearing a custom observer must not block teardown.
    }
    if (mirror !== null && typeof mirror.clear === "function") {
      try {
        mirror.clear();
      } catch {
        // Clearing a recording observer must not block teardown.
      }
    }
  }

  function scheduleResponse(responseEvent) {
    if (disposed) return;
    // Two microtask hops let the cancellation token release before the
    // response event is applied, so its channel is free before new effects.
    Promise.resolve()
      .then(() => undefined)
      .then(() => {
        if (disposed) return;
        dispatch(responseEvent);
      });
  }

  function sendToTransport(effect, signal) {
    let pending;
    try {
      pending = transport.send(effect, {
        signal,
        epochId: effect.epochId,
        key: effect.key,
        channel: effect.channel,
      });
    } catch {
      return undefined;
    }
    return Promise.resolve(pending).then(
      (responseEvent) => {
        if (disposed || disposing) return undefined;
        scheduleResponse(responseEvent);
        return undefined;
      },
      () => undefined,
    );
  }

  function executeEffects(effects) {
    for (const effect of effects) {
      if (disposed) return;
      if (effect.op === "cancel") {
        cancellation.cancel(effect.channel);
        continue;
      }
      if (disposing) {
        // Teardown effects (DISPOSE) use a fresh untracked signal so cleanup
        // requests such as stop-session can complete after dispose returns.
        sendToTransport(effect, new AbortController().signal);
        continue;
      }
      cancellation.start(effect.channel, ({ signal }) => {
        if (disposed || disposing) return undefined;
        return sendToTransport(effect, signal);
      });
    }
  }

  function processEvent(event) {
    if (disposed) return;
    const previousState = state;
    const decision = reducer(state, event);
    if (decision.rejected) {
      return;
    }
    state = decision.state;
    executeEffects(decision.effects);
    const ended =
      event !== null &&
      typeof event === "object" &&
      event.type === "ENDED" &&
      state.value === "ended";
    if (ended) cancellation.cancelAll();
    notify({
      previousState: cloneJsonValue(previousState),
      state: cloneJsonValue(state),
      event: cloneJsonValue(event),
      effects: cloneJsonValue(decision.effects),
    });
    if (ended) clearObservers();
  }

  function drain() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0 && !disposed) {
        const next = queue.shift();
        processEvent(next);
      }
    } finally {
      draining = false;
    }
  }

  function dispatch(event) {
    if (disposed || disposing) return getState();
    queue.push(event);
    drain();
    return getState();
  }

  function subscribe(fn) {
    if (disposed) {
      throw new Error(`Runtime ${runtimeId} is disposed`);
    }
    return hub.subscribe(fn);
  }

  function activeChannels() {
    return cancellation.activeChannels();
  }

  function dispose(disposeEvent) {
    if (disposed || disposing) return;
    disposing = true;
    // Cancel pre-existing channels before the DISPOSE transition is applied;
    // its cleanup effects run on fresh untracked signals below.
    cancellation.cancelAll();
    if (!draining) {
      const event =
        disposeEvent !== null &&
        disposeEvent !== undefined &&
        typeof disposeEvent === "object" &&
        typeof disposeEvent.type === "string" &&
        disposeEvent.type.length > 0
          ? disposeEvent
          : { type: "DISPOSE" };
      queue.push(event);
      drain();
    }
    disposed = true;
    disposing = false;
    cancellation.cancelAll();
    queue = [];
    clearObservers();
  }

  return { dispatch, getState, subscribe, activeChannels, dispose };
}
