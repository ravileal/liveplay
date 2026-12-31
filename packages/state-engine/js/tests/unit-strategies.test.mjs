import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDefinition } from "../src/definition.js";
import {
  StrategyNotFound,
  createStrategies,
  playerStrategies,
  serverStrategies,
} from "../src/strategies.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const STRATEGIES_SOURCE = path.join(TESTS_DIR, "../src/strategies.js");
const definition = loadDefinition(path.join(MODULE_ROOT, "contract"));

const VIEW_KEYS = [
  "state",
  "status",
  "spinner",
  "controls",
  "canPlay",
  "canPause",
  "canSeek",
  "canRetry",
  "ended",
  "failed",
];
const PLAYER_VIEW_KEYS = VIEW_KEYS;
const SERVER_VIEW_KEYS = [
  "state",
  "status",
  "serving",
  "producing",
  "throttled",
  "cancelled",
  "failed",
  "canRequest",
  "canCancel",
];

function playerView(status, overrides = {}) {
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
    ...overrides,
  };
}

const PLAYER_VIEWS = {
  idle: playerView("idle"),
  loading: playerView("loading", { spinner: true }),
  "loading.manifest": playerView("loading", { spinner: true }),
  "loading.buffering": playerView("buffering", { spinner: true }),
  ready: playerView("ready", {
    controls: true,
    canPlay: true,
    canPause: true,
    canSeek: true,
  }),
  "ready.playing": playerView("playing", {
    controls: true,
    canPause: true,
    canSeek: true,
  }),
  "ready.paused": playerView("paused", {
    controls: true,
    canPlay: true,
    canSeek: true,
  }),
  seeking: playerView("seeking", { spinner: true, controls: true, canSeek: true }),
  "seeking.requesting": playerView("seeking", {
    spinner: true,
    controls: true,
    canSeek: true,
  }),
  "seeking.waiting": playerView("waiting", {
    spinner: true,
    controls: true,
    canSeek: true,
  }),
  stalled: playerView("stalled", { spinner: true, controls: true, canSeek: true }),
  ended: playerView("ended", { controls: true, canRetry: true, ended: true }),
  error: playerView("error", { controls: true, canRetry: true, failed: true }),
};

const PLAYER_INTENTS = {
  idle: ["dispose", "load"],
  loading: ["dispose"],
  "loading.manifest": ["dispose"],
  "loading.buffering": ["dispose"],
  ready: ["dispose", "pause", "play", "seek"],
  "ready.playing": ["dispose", "pause", "seek"],
  "ready.paused": ["dispose", "play", "seek"],
  seeking: ["dispose", "seek"],
  "seeking.requesting": ["dispose", "seek"],
  "seeking.waiting": ["dispose", "seek"],
  stalled: ["dispose", "seek"],
  ended: ["dispose", "load"],
  error: ["dispose", "load"],
};

const PLAYER_INTENT_TYPES = {
  load: "LOAD",
  play: "PLAY",
  pause: "PAUSE",
  seek: "SEEK",
  dispose: "DISPOSE",
};

function serverView(status, overrides = {}) {
  return {
    status,
    serving: false,
    producing: false,
    throttled: false,
    cancelled: false,
    failed: false,
    canRequest: true,
    canCancel: false,
    ...overrides,
  };
}

const SERVER_VIEWS = {
  idle: serverView("idle"),
  checking: serverView("checking", { canCancel: true }),
  producing: serverView("producing", { producing: true, canCancel: true }),
  "producing.running": serverView("producing", {
    producing: true,
    canCancel: true,
  }),
  "producing.throttled": serverView("throttled", {
    producing: true,
    throttled: true,
    canCancel: true,
  }),
  serving: serverView("serving", { serving: true, canCancel: true }),
  cancelled: serverView("cancelled", { cancelled: true }),
  failed: serverView("failed", { failed: true }),
};

const SERVER_INTENTS = {
  idle: ["request", "reset"],
  checking: ["cancel", "request", "reset"],
  producing: ["cancel", "pause", "request", "reset", "resume"],
  "producing.running": ["cancel", "pause", "request", "reset"],
  "producing.throttled": ["cancel", "request", "reset", "resume"],
  serving: ["cancel", "request", "reset"],
  cancelled: ["request", "reset"],
  failed: ["request", "reset"],
};

const SERVER_INTENT_TYPES = {
  request: "REQUEST",
  cancel: "CANCEL",
  reset: "RESET",
  pause: "THROTTLE_PAUSE",
  resume: "THROTTLE_RESUME",
};

function collectStates(states, prefix = "") {
  const result = [];
  for (const [name, state] of Object.entries(states)) {
    const statePath = prefix.length > 0 ? `${prefix}.${name}` : name;
    result.push(statePath);
    if (state.substates && typeof state.substates === "object") {
      result.push(...collectStates(state.substates, statePath));
    }
  }
  return result;
}

function stateObject(statePath) {
  return { value: statePath, context: {}, epochId: 0 };
}

function assertIntentEvents(strategy, intents, types, statePath) {
  assert.deepEqual(Object.keys(strategy.intents).sort(), [...intents].sort());
  const forbidden = Object.keys(types).filter((name) => !intents.includes(name));
  for (const name of forbidden) {
    assert.equal(
      strategy.intents[name],
      undefined,
      `${statePath} must not expose ${name} intent`,
    );
  }
  for (const name of intents) {
    assert.equal(typeof strategy.intents[name], "function");
    const payload = { marker: statePath, position: 42, nested: { value: 7 } };
    const event = strategy.intents[name](payload);
    assert.deepEqual(Object.keys(event).sort(), ["payload", "type"]);
    assert.equal(event.type, types[name]);
    assert.deepEqual(event.payload, payload);
    assert.notEqual(event.payload, payload);
    assert.notEqual(event.payload.nested, payload.nested);

    const empty = strategy.intents[name]();
    assert.deepEqual(empty, { type: types[name], payload: {} });
    assert.throws(() => strategy.intents[name]("bad"), TypeError);
    assert.throws(() => strategy.intents[name]([1]), TypeError);
  }
}

function assertViewAbsence(view, viewKeys, expectedKeys) {
  for (const key of viewKeys) {
    if (!expectedKeys.includes(key)) {
      assert.equal(Object.hasOwn(view, key), false, `unexpected key ${key}`);
    }
  }
}

for (const statePath of Object.keys(PLAYER_VIEWS)) {
  test(`player strategy ${statePath}: view/intents positive and negative`, () => {
    const registry = createStrategies(playerStrategies);
    const state = stateObject(statePath);
    const before = JSON.stringify(state);

    const strategy = registry.resolve(statePath);
    assert.deepEqual(Object.keys(strategy).sort(), ["intents", "view"]);
    for (const forbidden of ["transition", "decide", "reducer", "dispatch", "state"]) {
      assert.equal(
        Object.hasOwn(strategy, forbidden),
        false,
        `strategy must not expose ${forbidden}`,
      );
    }

    const view = registry.render(state);
    assert.deepEqual(Object.keys(view).sort(), [...PLAYER_VIEW_KEYS].sort());
    assert.deepEqual(view, { state: statePath, ...PLAYER_VIEWS[statePath] });
    assert.equal(view.state, statePath);
    assert.equal(view.status, PLAYER_VIEWS[statePath].status);
    for (const [key, value] of Object.entries(PLAYER_VIEWS[statePath])) {
      if (key === "status") continue;
      if (value === true) assert.equal(view[key], true, `expected ${key} visible`);
      if (value === false) assert.equal(view[key], false, `expected ${key} hidden`);
    }
    assert.equal(JSON.stringify(state), before);
    assert.equal("effects" in view, false);
    assert.equal("rejected" in view, false);
    assert.equal("epochId" in view, false);

    assertIntentEvents(
      strategy,
      PLAYER_INTENTS[statePath],
      PLAYER_INTENT_TYPES,
      statePath,
    );
  });
}

for (const statePath of Object.keys(SERVER_VIEWS)) {
  test(`server strategy ${statePath}: view/intents positive and negative`, () => {
    const registry = createStrategies(serverStrategies);
    const state = stateObject(statePath);
    const before = JSON.stringify(state);

    const strategy = registry.resolve(statePath);
    assert.deepEqual(Object.keys(strategy).sort(), ["intents", "view"]);

    const view = registry.render(state);
    assert.deepEqual(Object.keys(view).sort(), [...SERVER_VIEW_KEYS].sort());
    assert.deepEqual(view, { state: statePath, ...SERVER_VIEWS[statePath] });
    assert.equal(view.state, statePath);
    assert.equal(view.status, SERVER_VIEWS[statePath].status);
    for (const [key, value] of Object.entries(SERVER_VIEWS[statePath])) {
      if (key === "status") continue;
      if (value === true) assert.equal(view[key], true, `expected ${key} visible`);
      if (value === false) assert.equal(view[key], false, `expected ${key} hidden`);
    }
    assert.equal(JSON.stringify(state), before);
    assert.equal("effects" in view, false);

    assertIntentEvents(
      strategy,
      SERVER_INTENTS[statePath],
      SERVER_INTENT_TYPES,
      statePath,
    );
  });
}

test("reference maps cover every chart state and substate directly", () => {
  const clientStates = collectStates(definition.charts.clientPlayer.states);
  const serverStates = collectStates(definition.charts.serverDelivery.states);
  assert.equal(clientStates.length, 13);
  assert.equal(serverStates.length, 8);
  assert.deepEqual(Object.keys(playerStrategies).sort(), [...clientStates].sort());
  assert.deepEqual(Object.keys(serverStrategies).sort(), [...serverStates].sort());

  const playerRegistry = createStrategies(playerStrategies);
  const serverRegistry = createStrategies(serverStrategies);
  for (const statePath of clientStates) {
    assert.equal(Object.hasOwn(playerStrategies, statePath), true);
    const strategy = playerRegistry.resolve(statePath);
    assert.equal(typeof strategy.view, "function");
    assert.equal(typeof strategy.intents, "object");
    const view = playerRegistry.render(stateObject(statePath));
    assert.equal(view.state, statePath);
  }
  for (const statePath of serverStates) {
    assert.equal(Object.hasOwn(serverStrategies, statePath), true);
    const strategy = serverRegistry.resolve(statePath);
    assert.equal(typeof strategy.view, "function");
    assert.equal(typeof strategy.intents, "object");
    const view = serverRegistry.render(stateObject(statePath));
    assert.equal(view.state, statePath);
  }
});

test("resolution prefers the exact path, falls back to ancestors, and child overrides parent", () => {
  const calls = [];
  const parent = {
    view(state) {
      calls.push(`parent:${state.value}`);
      return { kind: "parent", state: state.value };
    },
    intents: {
      go: () => ({ type: "GO", payload: {} }),
    },
  };
  const child = {
    view(state) {
      calls.push(`child:${state.value}`);
      return { kind: "child", state: state.value };
    },
    intents: {
      stay: () => ({ type: "STAY", payload: {} }),
    },
  };
  const other = {
    view: () => ({ kind: "other", state: "other" }),
    intents: {},
  };
  const table = {
    ready: parent,
    "ready.playing": child,
    other,
  };
  const snapshot = { ...table };

  const registry = createStrategies(table);
  assert.deepEqual(Object.keys(registry).sort(), ["render", "resolve"]);
  assert.equal(Object.isFrozen(registry), true);
  assert.deepEqual(table, snapshot);

  const resolvedExact = registry.resolve("ready.playing");
  const resolvedParent = registry.resolve("ready");
  assert.notEqual(resolvedExact, resolvedParent);
  assert.deepEqual(Object.keys(resolvedExact).sort(), ["intents", "view"]);
  assert.deepEqual(Object.keys(resolvedExact.intents), ["stay"]);
  assert.equal(resolvedExact.intents.go, undefined);

  assert.deepEqual(registry.render(stateObject("ready.playing")), {
    kind: "child",
    state: "ready.playing",
  });
  assert.deepEqual(registry.render(stateObject("ready.paused")), {
    kind: "parent",
    state: "ready.paused",
  });
  assert.deepEqual(registry.render(stateObject("ready.playing.extra")), {
    kind: "child",
    state: "ready.playing.extra",
  });
  assert.deepEqual(calls, [
    "child:ready.playing",
    "parent:ready.paused",
    "child:ready.playing.extra",
  ]);
  assert.equal(registry.resolve("ready.paused"), resolvedParent);
  assert.equal(registry.resolve("ready.playing.extra"), resolvedExact);
  assert.equal(registry.resolve("other"), registry.resolve("other"));
});

test("missing strategy fails explicitly with StrategyNotFound carrying the path", () => {
  const registry = createStrategies({ ready: Object.values(playerStrategies)[0] });
  for (const missing of ["ghost", "ghost.child", "loading.manifest"]) {
    assert.throws(
      () => registry.resolve(missing),
      (error) => {
        assert.ok(error instanceof StrategyNotFound);
        assert.equal(error.name, "StrategyNotFound");
        assert.equal(error.code, "STRATEGY_NOT_FOUND");
        assert.equal(error.path, missing);
        assert.match(error.message, /Strategy not found/);
        return true;
      },
    );
    assert.throws(
      () => registry.render(stateObject(missing)),
      (error) => {
        assert.ok(error instanceof StrategyNotFound);
        assert.equal(error.path, missing);
        return true;
      },
    );
  }

  const playerRegistry = createStrategies(playerStrategies);
  assert.throws(
    () => playerRegistry.resolve("ghost"),
    (error) => error instanceof StrategyNotFound && error.path === "ghost",
  );
  assert.throws(
    () => playerRegistry.render({ value: "ghost.child", context: {}, epochId: 0 }),
    (error) => error instanceof StrategyNotFound && error.path === "ghost.child",
  );
  assert.throws(() => playerRegistry.resolve(""), TypeError);
  assert.throws(() => playerRegistry.resolve(42), TypeError);
  assert.throws(() => playerRegistry.render(null), TypeError);
  assert.throws(() => playerRegistry.render({ value: 42 }), TypeError);
});

test("render is pure: does not mutate state, call intents or the reducer, and is deterministic", () => {
  const registry = createStrategies(playerStrategies);
  const state = {
    value: "ready.playing",
    context: { nested: { counter: 1 }, list: [1, 2] },
    epochId: 3,
  };
  const before = JSON.parse(JSON.stringify(state));
  Object.freeze(state);
  Object.freeze(state.context);
  Object.freeze(state.context.nested);
  Object.freeze(state.context.list);

  const views = [];
  for (let i = 0; i < 5; i += 1) {
    const view = registry.render(state);
    views.push(view);
    assert.deepEqual(view, { state: "ready.playing", ...PLAYER_VIEWS["ready.playing"] });
  }
  assert.deepEqual(JSON.parse(JSON.stringify(state)), before);
  for (const view of views.slice(1)) assert.deepEqual(view, views[0]);
  assert.notEqual(views[0], views[1]);
  views[0].status = "tampered";
  assert.equal(registry.render(state).status, "playing");

  assert.equal("reducer" in state, false);
  const source = readFileSync(STRATEGIES_SOURCE, "utf8");
  assert.equal(/\breducer\b/i.test(source), false);
  assert.equal(/\bcreateReducer\b/.test(source), false);
  assert.equal(/from\s+["']\.\/reducer/.test(source), false);

  let viewCalls = 0;
  let intentCalls = 0;
  const crafted = createStrategies({
    custom: {
      view(input) {
        viewCalls += 1;
        input.context.nested.counter = 999;
        return { seen: input.value, counter: 1 };
      },
      intents: {
        boom() {
          intentCalls += 1;
          throw new Error("intents must not be called by render");
        },
      },
    },
  });
  const original = {
    value: "custom",
    context: { nested: { counter: 1 } },
    epochId: 0,
  };
  const rendered = crafted.render(original);
  assert.deepEqual(rendered, { seen: "custom", counter: 1 });
  assert.equal(viewCalls, 1);
  assert.equal(intentCalls, 0);
  assert.deepEqual(original, {
    value: "custom",
    context: { nested: { counter: 1 } },
    epochId: 0,
  });
});

test("createStrategies validates table and strategy shape without mutating input", () => {
  const view = () => ({});
  const good = { view, intents: { go: () => ({ type: "GO", payload: {} }) } };
  assert.throws(() => createStrategies(null), TypeError);
  assert.throws(() => createStrategies([]), TypeError);
  assert.throws(() => createStrategies({ "": good }), TypeError);
  assert.throws(() => createStrategies({ a: null }), TypeError);
  assert.throws(() => createStrategies({ a: { view } }), TypeError);
  assert.throws(() => createStrategies({ a: { intents: {} } }), TypeError);
  assert.throws(() => createStrategies({ a: { view, intents: {} , extra: true } }), TypeError);
  assert.throws(() => createStrategies({ a: { view: "no", intents: {} } }), TypeError);
  assert.throws(() => createStrategies({ a: { view, intents: [] } }), TypeError);
  assert.throws(() => createStrategies({ a: { view, intents: { go: "no" } } }), TypeError);
  assert.throws(() => createStrategies({ a: { view, intents: { "": view } } }), TypeError);

  const table = { a: good };
  const registry = createStrategies(table);
  assert.equal(table.a.view, view);
  assert.equal(Object.isFrozen(table), false);
  const strategy = registry.resolve("a");
  assert.equal(Object.isFrozen(strategy), true);
  assert.equal(Object.isFrozen(strategy.intents), true);
  assert.deepEqual(Object.keys(strategy.intents), ["go"]);
  assert.deepEqual(strategy.intents.go(), { type: "GO", payload: {} });
});
