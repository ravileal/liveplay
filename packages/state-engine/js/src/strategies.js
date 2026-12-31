// State-indexed strategy registry: resolves views and intents by state path.
// Pure functions only: no I/O, timers, clock, random or transition logic.
// Strategies describe what the consumer sees and may emit as events; they
// never decide transitions and never touch the transition core.

import { cloneJsonValue } from "./epoch.js";

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class StrategyNotFound extends Error {
  constructor(path) {
    super(`Strategy not found for state path: ${path}`);
    this.name = "StrategyNotFound";
    this.code = "STRATEGY_NOT_FOUND";
    this.path = path;
  }
}

function stateValueOf(state) {
  if (!isObject(state) || typeof state.value !== "string" || state.value.length === 0) {
    throw new TypeError("State must be an object with a non-empty string value");
  }
  return state.value;
}

function clonePayload(payload) {
  const raw = payload === undefined || payload === null ? {} : payload;
  if (!isObject(raw)) {
    throw new TypeError("Intent payload must be an object");
  }
  return cloneJsonValue(raw);
}

function makeIntent(type) {
  return function intent(payload) {
    return { type, payload: clonePayload(payload) };
  };
}

function makeIntents(spec) {
  const result = {};
  for (const name of Object.keys(spec)) {
    Object.defineProperty(result, name, {
      value: makeIntent(spec[name]),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(result);
}

function playerTemplate(status, flags = {}) {
  return {
    status,
    spinner: false,
    controls: false,
    canPlay: false,
    canPause: false,
    canSeek: false,
    canRetry: false,
    ended: false,
    failed: false,
    ...flags,
  };
}

function serverTemplate(status, flags = {}) {
  return {
    status,
    serving: false,
    producing: false,
    throttled: false,
    cancelled: false,
    failed: false,
    canRequest: true,
    canCancel: false,
    ...flags,
  };
}

function createStrategy(template, intentSpec) {
  const frozenTemplate = Object.freeze({ ...template });
  const intents = makeIntents(intentSpec);
  return Object.freeze({
    view(state) {
      return { state: stateValueOf(state), ...frozenTemplate };
    },
    intents,
  });
}

function normalizeStrategy(entry, statePath) {
  if (!isObject(entry)) {
    throw new TypeError(`Strategy for ${statePath} must be an object`);
  }
  const keys = Object.keys(entry);
  if (
    keys.length !== 2 ||
    !hasOwn(entry, "view") ||
    !hasOwn(entry, "intents")
  ) {
    throw new TypeError(`Strategy for ${statePath} must expose only view and intents`);
  }
  const { view, intents } = entry;
  if (typeof view !== "function") {
    throw new TypeError(`Strategy for ${statePath} requires a view function`);
  }
  if (!isObject(intents)) {
    throw new TypeError(`Strategy for ${statePath} requires an intents object`);
  }
  const normalizedIntents = {};
  for (const name of Object.keys(intents)) {
    if (name.length === 0) {
      throw new TypeError(`Strategy for ${statePath} has an empty intent name`);
    }
    const intent = intents[name];
    if (typeof intent !== "function") {
      throw new TypeError(`Intent ${name} for ${statePath} must be a function`);
    }
    Object.defineProperty(normalizedIntents, name, {
      value: intent,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze({
    view,
    intents: Object.freeze(normalizedIntents),
  });
}

export function createStrategies(table) {
  if (!isObject(table)) {
    throw new TypeError("Strategies table must be an object");
  }
  const index = Object.create(null);
  for (const statePath of Object.keys(table)) {
    if (statePath.length === 0) {
      throw new TypeError("Strategy state path must be a non-empty string");
    }
    Object.defineProperty(index, statePath, {
      value: normalizeStrategy(table[statePath], statePath),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  Object.freeze(index);

  function resolve(statePath) {
    if (typeof statePath !== "string" || statePath.length === 0) {
      throw new TypeError("State path must be a non-empty string");
    }
    let current = statePath;
    while (current.length > 0) {
      if (hasOwn(index, current)) return index[current];
      const dot = current.lastIndexOf(".");
      if (dot < 0) break;
      current = current.slice(0, dot);
    }
    throw new StrategyNotFound(statePath);
  }

  function render(state) {
    const strategy = resolve(stateValueOf(state));
    const snapshot = cloneJsonValue(state);
    return strategy.view(snapshot);
  }

  return Object.freeze({ resolve, render });
}

export const playerStrategies = Object.freeze({
  idle: createStrategy(playerTemplate("idle"), {
    load: "LOAD",
    dispose: "DISPOSE",
  }),
  loading: createStrategy(playerTemplate("loading", { spinner: true }), {
    dispose: "DISPOSE",
  }),
  "loading.manifest": createStrategy(
    playerTemplate("loading", { spinner: true }),
    { dispose: "DISPOSE" },
  ),
  "loading.buffering": createStrategy(
    playerTemplate("buffering", { spinner: true }),
    { dispose: "DISPOSE" },
  ),
  ready: createStrategy(
    playerTemplate("ready", {
      controls: true,
      canPlay: true,
      canPause: true,
      canSeek: true,
    }),
    { play: "PLAY", pause: "PAUSE", seek: "SEEK", dispose: "DISPOSE" },
  ),
  "ready.playing": createStrategy(
    playerTemplate("playing", {
      controls: true,
      canPause: true,
      canSeek: true,
    }),
    { pause: "PAUSE", seek: "SEEK", dispose: "DISPOSE" },
  ),
  "ready.paused": createStrategy(
    playerTemplate("paused", {
      controls: true,
      canPlay: true,
      canSeek: true,
    }),
    { play: "PLAY", seek: "SEEK", dispose: "DISPOSE" },
  ),
  seeking: createStrategy(
    playerTemplate("seeking", { spinner: true, controls: true, canSeek: true }),
    { seek: "SEEK", dispose: "DISPOSE" },
  ),
  "seeking.requesting": createStrategy(
    playerTemplate("seeking", { spinner: true, controls: true, canSeek: true }),
    { seek: "SEEK", dispose: "DISPOSE" },
  ),
  "seeking.waiting": createStrategy(
    playerTemplate("waiting", { spinner: true, controls: true, canSeek: true }),
    { seek: "SEEK", dispose: "DISPOSE" },
  ),
  stalled: createStrategy(
    playerTemplate("stalled", { spinner: true, controls: true, canSeek: true }),
    { seek: "SEEK", dispose: "DISPOSE" },
  ),
  ended: createStrategy(
    playerTemplate("ended", { controls: true, canRetry: true, ended: true }),
    { load: "LOAD", dispose: "DISPOSE" },
  ),
  error: createStrategy(
    playerTemplate("error", { controls: true, canRetry: true, failed: true }),
    { load: "LOAD", dispose: "DISPOSE" },
  ),
});

export const serverStrategies = Object.freeze({
  idle: createStrategy(serverTemplate("idle"), {
    request: "REQUEST",
    reset: "RESET",
  }),
  checking: createStrategy(serverTemplate("checking", { canCancel: true }), {
    request: "REQUEST",
    cancel: "CANCEL",
    reset: "RESET",
  }),
  producing: createStrategy(
    serverTemplate("producing", { producing: true, canCancel: true }),
    {
      request: "REQUEST",
      cancel: "CANCEL",
      pause: "THROTTLE_PAUSE",
      resume: "THROTTLE_RESUME",
      reset: "RESET",
    },
  ),
  "producing.running": createStrategy(
    serverTemplate("producing", { producing: true, canCancel: true }),
    {
      request: "REQUEST",
      cancel: "CANCEL",
      pause: "THROTTLE_PAUSE",
      reset: "RESET",
    },
  ),
  "producing.throttled": createStrategy(
    serverTemplate("throttled", {
      producing: true,
      throttled: true,
      canCancel: true,
    }),
    {
      request: "REQUEST",
      cancel: "CANCEL",
      resume: "THROTTLE_RESUME",
      reset: "RESET",
    },
  ),
  serving: createStrategy(serverTemplate("serving", { serving: true, canCancel: true }), {
    request: "REQUEST",
    cancel: "CANCEL",
    reset: "RESET",
  }),
  cancelled: createStrategy(serverTemplate("cancelled", { cancelled: true }), {
    request: "REQUEST",
    reset: "RESET",
  }),
  failed: createStrategy(serverTemplate("failed", { failed: true }), {
    request: "REQUEST",
    reset: "RESET",
  }),
});
