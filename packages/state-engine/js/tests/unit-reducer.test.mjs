import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { StatechartError, createDefinition, loadDefinition } from "../src/definition.js";
import { createInitialState, createReducer } from "../src/reducer.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const CONTRACT_DIR = path.join(MODULE_ROOT, "contract");
const SRC_DIR = path.resolve(TESTS_DIR, "../src");

const definition = loadDefinition(CONTRACT_DIR);
const reducer = createReducer(definition);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeState(value, epochId = 0, context = {}) {
  return { value, context, epochId };
}

function freezeDeep(value) {
  if (value === null || typeof value !== "object") return value;
  for (const key of Object.keys(value)) freezeDeep(value[key]);
  return Object.freeze(value);
}

function singleGuardDefinition(guard) {
  return createDefinition({
    charts: [
      {
        id: "guarded",
        version: 1,
        initial: "idle",
        events: ["GO"],
        channels: {},
        guards: { g: guard },
        states: { idle: {}, hit: {} },
        transitions: [{ from: "idle", event: "GO", guard: "g", target: "hit" }],
      },
    ],
  });
}

test("createInitialState resolves the chart initial and returns fresh copies", () => {
  assert.deepEqual(createInitialState(definition, "clientPlayer"), makeState("idle"));
  assert.deepEqual(createInitialState(definition, "serverDelivery"), makeState("idle"));

  const first = createInitialState(definition, "clientPlayer");
  const second = createInitialState(definition, "clientPlayer");
  assert.notEqual(first, second);
  assert.notEqual(first.context, second.context);
  first.context.mutated = true;
  assert.deepEqual(second.context, {});
  assert.deepEqual(createInitialState(definition, "clientPlayer").context, {});

  assert.throws(
    () => createInitialState(definition, "missing"),
    (error) =>
      error instanceof StatechartError &&
      error.code === "UNKNOWN_CHART" &&
      error.path === "missing",
  );

  const compound = createDefinition({
    charts: [
      {
        id: "compoundInitial",
        version: 1,
        initial: "root",
        events: ["GO"],
        channels: {},
        states: {
          root: { initial: "a", substates: { a: {}, b: {} } },
          idle: {},
        },
        transitions: [{ from: "root", event: "GO", target: "idle" }],
      },
    ],
  });
  assert.deepEqual(createInitialState(compound, "compoundInitial"), makeState("root.a"));
});

test("createReducer rejects invalid definitions and unknown explicit charts", () => {
  assert.throws(
    () => createReducer({}),
    (error) => error instanceof StatechartError && error.code === "INVALID_CHART",
  );
  assert.throws(
    () => createReducer(definition, "missing"),
    (error) =>
      error instanceof StatechartError &&
      error.code === "UNKNOWN_CHART" &&
      error.path === "missing",
  );
});

test("LOAD enters the leaf loading.manifest with ordered entry effects and bumps epoch first", () => {
  const state = makeState("idle");
  const event = { type: "LOAD" };
  const before = { state: clone(state), event: clone(event) };

  const decision = reducer(state, event);

  // During: decision is the pure result for the transition.
  assert.deepEqual(decision.state, makeState("loading.manifest", 1));
  assert.deepEqual(decision.effects, [
    {
      op: "load-source",
      channel: "manifest",
      key: "manifest",
      args: {},
      epochId: 1,
    },
    {
      op: "refresh-loading",
      channel: "playback",
      key: "loading",
      args: { visible: true },
      epochId: 1,
    },
  ]);
  assert.equal("rejected" in decision, false);

  // Negative: effects are exactly the declared ones, in order, with the bumped epoch.
  assert.equal(decision.effects.length, 2);
  assert.equal(decision.effects.some((effect) => effect.channel === "seek"), false);
  assert.equal(decision.effects.some((effect) => effect.epochId !== 1), false);
  assert.equal(decision.effects[0].op, "load-source");
  assert.equal(decision.effects[1].op, "refresh-loading");

  // After: inputs are untouched; outputs do not alias inputs or the definition.
  assert.deepEqual(state, before.state);
  assert.deepEqual(event, before.event);
  assert.notEqual(decision.state, state);
  assert.notEqual(decision.state.context, state.context);
  decision.effects[1].args.visible = false;
  const again = reducer(state, event);
  assert.deepEqual(again.effects[1].args, { visible: true });
});

test("MANIFEST_READY emits exit, transition and entry effects in declared order", () => {
  const decision = reducer(makeState("loading.manifest", 1), { type: "MANIFEST_READY" });
  assert.deepEqual(decision.state, makeState("ready.playing", 1));
  assert.deepEqual(decision.effects, [
    { op: "cancel", channel: "manifest", key: "manifest", args: {}, epochId: 1 },
    { op: "start-load", channel: "manifest", key: "manifest", args: {}, epochId: 1 },
    {
      op: "refresh-loading",
      channel: "playback",
      key: "loading",
      args: { visible: false },
      epochId: 1,
    },
  ]);
  assert.equal("rejected" in decision, false);
});

test("SEEK increments epoch before building effects and carries the new epoch on every effect", () => {
  const state = makeState("ready.playing", 0);
  const event = { type: "SEEK", payload: { position: 12.5 } };
  const before = { state: clone(state), event: clone(event) };

  const decision = reducer(state, event);
  assert.deepEqual(decision.state, makeState("seeking.requesting", 1));
  assert.deepEqual(decision.effects, [
    { op: "cancel", channel: "seek", key: "12.5", args: {}, epochId: 1 },
    { op: "send-seek-demand", channel: "seek", key: "12.5", args: {}, epochId: 1 },
    {
      op: "refresh-loading",
      channel: "playback",
      key: "loading",
      args: { visible: true },
      epochId: 1,
    },
  ]);
  assert.equal("rejected" in decision, false);
  assert.equal(decision.effects.every((effect) => effect.epochId === 1), true);
  assert.equal(decision.effects.some((effect) => effect.epochId === 0), false);
  assert.equal(decision.state.epochId, 1);

  // A second SEEK uses the new state epoch and never mutates the previous state/decision.
  const second = reducer(decision.state, { type: "SEEK", payload: { position: "240" } });
  assert.deepEqual(second.state, makeState("seeking.requesting", 2));
  assert.equal(second.effects.every((effect) => effect.epochId === 2), true);
  assert.equal(second.effects[0].key, "240");
  assert.equal(decision.state.epochId, 1);
  assert.equal(decision.effects[0].epochId, 1);
  assert.deepEqual(state, before.state);
  assert.deepEqual(event, before.event);
});

test("guard failure rejects SEEK without position with INVALID_TRANSITION and unchanged state", () => {
  const state = makeState("ready.playing", 3, { keep: true });
  const event = { type: "SEEK" };
  const before = { state: clone(state), event: clone(event) };

  const decision = reducer(state, event);
  assert.deepEqual(decision.state, state);
  assert.notEqual(decision.state, state);
  assert.notEqual(decision.state.context, state.context);
  assert.deepEqual(decision.effects, []);
  assert.deepEqual(decision.rejected, {
    code: "INVALID_TRANSITION",
    from: "ready.playing",
    event: { type: "SEEK" },
  });
  assert.notEqual(decision.rejected.event, event);

  assert.deepEqual(state, before.state);
  assert.deepEqual(event, before.event);
  decision.state.context.keep = false;
  decision.rejected.event.type = "MUTATED";
  assert.deepEqual(state, before.state);
  assert.deepEqual(event, before.event);
});

test("FAILED selects the first passing guard: transient retries, terminal and missing go to error", () => {
  const transient = reducer(makeState("ready.playing"), {
    type: "FAILED",
    payload: { transient: true },
  });
  assert.deepEqual(transient.state, makeState("stalled"));
  assert.deepEqual(transient.effects, [
    {
      op: "refresh-loading",
      channel: "playback",
      key: "loading",
      args: { visible: true },
      epochId: 0,
    },
    { op: "start-load", channel: "manifest", key: "manifest", args: {}, epochId: 0 },
  ]);
  assert.equal("rejected" in transient, false);

  for (const payload of [{ transient: false }, {}, { transient: "true" }]) {
    const terminal = reducer(makeState("ready.playing"), { type: "FAILED", payload });
    assert.deepEqual(terminal.state, makeState("error"));
    assert.deepEqual(terminal.effects, [
      {
        op: "refresh-loading",
        channel: "playback",
        key: "loading",
        args: { visible: false },
        epochId: 0,
      },
    ]);
    assert.equal("rejected" in terminal, false);
  }

  // While loading, a transient FAILED retries inside loading; a terminal one errors.
  const loadingTransient = reducer(makeState("loading.manifest"), {
    type: "FAILED",
    payload: { transient: true },
  });
  assert.deepEqual(loadingTransient.state, makeState("loading.buffering"));
  assert.deepEqual(loadingTransient.effects, [
    {
      op: "start-load",
      channel: "manifest",
      key: "manifest",
      args: {},
      epochId: 0,
    },
  ]);
  assert.equal("rejected" in loadingTransient, false);
  for (const payload of [{ transient: false }, {}, { transient: "true" }]) {
    const loadingTerminal = reducer(makeState("loading.manifest"), {
      type: "FAILED",
      payload,
    });
    assert.deepEqual(loadingTerminal.state, makeState("error"));
    assert.deepEqual(
      loadingTerminal.effects.map((effect) => effect.op),
      ["cancel", "refresh-loading"],
    );
  }
});

test("declarative guards eq, ne, exists and in evaluate against payload and context", () => {
  const run = (guard, event) => createReducer(singleGuardDefinition(guard))(makeState("idle"), event);

  const eq = { op: "eq", path: "payload.mode", value: "a" };
  assert.equal(run(eq, { type: "GO", payload: { mode: "a" } }).state.value, "hit");
  for (const payload of [{ mode: "b" }, {}, { mode: 1 }, { mode: true }]) {
    const decision = run(eq, { type: "GO", payload });
    assert.equal(decision.rejected.code, "INVALID_TRANSITION");
    assert.equal(decision.state.value, "idle");
  }
  const eqOne = { op: "eq", path: "payload.mode", value: 1 };
  assert.equal(run(eqOne, { type: "GO", payload: { mode: true } }).rejected.code, "INVALID_TRANSITION");
  assert.equal(run(eqOne, { type: "GO", payload: { mode: 1 } }).state.value, "hit");

  const deepEq = {
    op: "eq",
    path: "payload.meta",
    value: { a: [1, 2], b: true },
  };
  assert.equal(
    run(deepEq, { type: "GO", payload: { meta: { b: true, a: [1, 2] } } }).state.value,
    "hit",
  );
  assert.equal(
    run(deepEq, { type: "GO", payload: { meta: { a: [1, 3], b: true } } }).rejected.code,
    "INVALID_TRANSITION",
  );

  const ne = { op: "ne", path: "payload.mode", value: "a" };
  assert.equal(run(ne, { type: "GO", payload: { mode: "b" } }).state.value, "hit");
  assert.equal(run(ne, { type: "GO", payload: {} }).state.value, "hit");
  assert.equal(run(ne, { type: "GO", payload: { mode: "a" } }).rejected.code, "INVALID_TRANSITION");
  const neOne = { op: "ne", path: "payload.mode", value: 1 };
  assert.equal(run(neOne, { type: "GO", payload: { mode: true } }).state.value, "hit");

  const exists = { op: "exists", path: "payload.x" };
  for (const payload of [{ x: 0 }, { x: false }, { x: "" }, { x: [] }]) {
    assert.equal(run(exists, { type: "GO", payload }).state.value, "hit");
  }
  for (const payload of [{}, { x: null }]) {
    assert.equal(run(exists, { type: "GO", payload }).rejected.code, "INVALID_TRANSITION");
  }

  const member = { op: "in", path: "payload.kind", values: ["net", "timeout"] };
  assert.equal(run(member, { type: "GO", payload: { kind: "net" } }).state.value, "hit");
  assert.equal(run(member, { type: "GO", payload: { kind: "timeout" } }).state.value, "hit");
  assert.equal(run(member, { type: "GO", payload: { kind: "other" } }).rejected.code, "INVALID_TRANSITION");
  assert.equal(run(member, { type: "GO", payload: {} }).rejected.code, "INVALID_TRANSITION");

  const contextGuard = createDefinition({
    charts: [
      {
        id: "contextGuard",
        version: 1,
        initial: "idle",
        events: ["GO"],
        channels: {},
        guards: { ready: { op: "eq", path: "context.ready", value: true } },
        states: { idle: {}, hit: {} },
        transitions: [{ from: "idle", event: "GO", guard: "ready", target: "hit" }],
      },
    ],
  });
  const contextReducer = createReducer(contextGuard);
  assert.equal(
    contextReducer(makeState("idle", 0, { ready: true }), { type: "GO" }).state.value,
    "hit",
  );
  assert.equal(
    contextReducer(makeState("idle", 0, { ready: false }), { type: "GO" }).rejected.code,
    "INVALID_TRANSITION",
  );
});

test("malformed, unknown and unresolvable-key events reject explicitly with no crash", () => {
  const state = makeState("idle", 0, { nested: { n: 1 } });
  const before = clone(state);
  for (const event of [null, undefined, "SEEK", 5, {}, { type: "" }, { type: 7 }, { type: "NOPE" }]) {
    const decision = reducer(state, event);
    assert.deepEqual(decision.state, state);
    assert.notEqual(decision.state, state);
    assert.deepEqual(decision.effects, []);
    assert.equal(decision.rejected.code, "INVALID_TRANSITION");
    assert.equal(decision.rejected.from, "idle");
    assert.equal(typeof decision.rejected.event, "object");
    assert.deepEqual(state, before);
  }

  // DISPOSE from seeking exits `seeking`, whose cancel effect needs payload.position.
  const seeking = makeState("seeking.requesting", 2);
  const broken = reducer(seeking, { type: "DISPOSE" });
  assert.equal(broken.rejected.code, "INVALID_TRANSITION");
  assert.deepEqual(broken.state, seeking);
  assert.deepEqual(broken.effects, []);

  const disposed = reducer(seeking, { type: "DISPOSE", payload: { position: 42 } });
  assert.deepEqual(disposed.state, makeState("idle", 2));
  assert.deepEqual(disposed.effects, [
    { op: "cancel", channel: "seek", key: "42", args: {}, epochId: 2 },
    { op: "stop-session", channel: "session", key: "session", args: {}, epochId: 2 },
  ]);

  const serverBroken = reducer(makeState("producing.running"), { type: "RESET" });
  assert.equal(serverBroken.rejected.code, "INVALID_TRANSITION");
  assert.deepEqual(serverBroken.state, makeState("producing.running"));
  assert.deepEqual(serverBroken.effects, []);
});

test("STALE_EPOCH is checked before transitions and effects, leaving state unchanged", () => {
  const state = makeState("loading.manifest", 1, { marker: "x" });
  const event = { type: "MANIFEST_READY", epochId: 0 };
  const before = { state: clone(state), event: clone(event) };

  const stale = reducer(state, event);
  assert.deepEqual(stale.state, state);
  assert.notEqual(stale.state, state);
  assert.deepEqual(stale.effects, []);
  assert.deepEqual(stale.rejected, {
    code: "STALE_EPOCH",
    from: "loading.manifest",
    event: { type: "MANIFEST_READY", epochId: 0 },
  });
  assert.deepEqual(state, before.state);
  assert.deepEqual(event, before.event);

  // Stale intent event is also rejected before bumping the epoch or applying its effects.
  const ready = makeState("ready.playing", 4);
  const staleSeek = reducer(ready, {
    type: "SEEK",
    epochId: 3,
    payload: { position: 10 },
  });
  assert.equal(staleSeek.rejected.code, "STALE_EPOCH");
  assert.equal(staleSeek.state.epochId, 4);
  assert.equal(staleSeek.state.value, "ready.playing");
  assert.deepEqual(staleSeek.effects, []);

  // Matching epoch and absent epochId both proceed.
  const matching = reducer(state, { type: "MANIFEST_READY", epochId: 1 });
  assert.deepEqual(matching.state, makeState("ready.playing", 1, { marker: "x" }));
  assert.equal("rejected" in matching, false);
  const absent = reducer(state, { type: "MANIFEST_READY" });
  assert.deepEqual(absent.state, makeState("ready.playing", 1, { marker: "x" }));
  assert.equal("rejected" in absent, false);
});

test("forbidden transitions are rejected and explicit chart binding narrows dispatch", () => {
  const forbidden = reducer(makeState("idle"), { type: "PAUSE" });
  assert.equal(forbidden.rejected.code, "INVALID_TRANSITION");
  assert.equal(forbidden.rejected.from, "idle");
  assert.deepEqual(forbidden.state, makeState("idle"));
  assert.deepEqual(forbidden.effects, []);

  const serverForbidden = reducer(makeState("serving"), { type: "PAUSE" });
  assert.equal(serverForbidden.rejected.code, "INVALID_TRANSITION");
  assert.deepEqual(serverForbidden.state, makeState("serving"));

  const clientOnly = createReducer(definition, "clientPlayer");
  const notInClient = clientOnly(makeState("idle"), {
    type: "REQUEST",
    payload: { segment: "seg001" },
  });
  assert.equal(notInClient.rejected.code, "INVALID_TRANSITION");
  assert.deepEqual(notInClient.state, makeState("idle"));

  const serverOnly = createReducer(definition, "serverDelivery");
  const check = serverOnly(makeState("producing.running"), {
    type: "REQUEST",
    payload: { segment: 7 },
  });
  assert.deepEqual(check.state, makeState("checking", 1));
  assert.deepEqual(check.effects, [
    { op: "cancel", channel: "produce", key: "7", args: {}, epochId: 1 },
    { op: "check-segment", channel: "check", key: "7", args: {}, epochId: 1 },
  ]);
});

test("hierarchy: exact state path takes precedence and parent transitions are inherited", () => {
  const hierarchy = createDefinition({
    charts: [
      {
        id: "hierarchy",
        version: 1,
        initial: "root.a",
        events: ["GO"],
        channels: {},
        guards: { hasValue: { op: "exists", path: "payload.value" } },
        states: {
          root: {
            initial: "a",
            substates: { a: {}, b: {}, c: {} },
          },
        },
        transitions: [
          { from: "root", event: "GO", target: "root.c" },
          { from: "root.a", event: "GO", guard: "hasValue", target: "root.b" },
        ],
      },
    ],
  });
  const hierarchyReducer = createReducer(hierarchy);

  const exact = hierarchyReducer(makeState("root.a"), {
    type: "GO",
    payload: { value: 1 },
  });
  assert.deepEqual(exact.state, makeState("root.b"));
  assert.equal("rejected" in exact, false);

  // Exact path guard is false: parent transition is used instead.
  const fallback = hierarchyReducer(makeState("root.a"), { type: "GO", payload: {} });
  assert.deepEqual(fallback.state, makeState("root.c"));
  assert.equal("rejected" in fallback, false);

  // No exact transition on root.b: parent transition is inherited.
  const inherited = hierarchyReducer(makeState("root.b"), { type: "GO", payload: {} });
  assert.deepEqual(inherited.state, makeState("root.c"));

  const compoundTarget = createDefinition({
    charts: [
      {
        id: "compoundTarget",
        version: 1,
        initial: "idle",
        events: ["GO"],
        channels: {},
        states: {
          idle: {},
          root: { initial: "a", substates: { a: {}, b: {} } },
        },
        transitions: [{ from: "idle", event: "GO", target: "root" }],
      },
    ],
  });
  const composite = createReducer(compoundTarget)(makeState("idle"), { type: "GO" });
  assert.deepEqual(composite.state, makeState("root.a"));
  assert.deepEqual(composite.effects, []);
});

test("exit/entry effects follow hierarchy order: exit inner-to-outer, entry outer-to-inner, then transition", () => {
  const chan = { chan: {} };
  const effect = (op) => ({ op, channel: "chan", key: "k", args: { mark: op } });
  const chart = {
    id: "ordered",
    version: 1,
    initial: "outer",
    events: ["GO", "BACK"],
    channels: chan,
    states: {
      outer: {
        initial: "inner",
        entry: [effect("e1"), effect("e2")],
        exit: [effect("x1"), effect("x2")],
        substates: {
          inner: {
            entry: [effect("e3")],
            exit: [effect("x3")],
          },
        },
      },
      other: {
        entry: [effect("e4")],
        exit: [effect("xOther")],
      },
    },
    transitions: [
      { from: "outer.inner", event: "GO", target: "other", effects: [effect("t1")] },
      { from: "other", event: "BACK", target: "outer", effects: [effect("t2")] },
    ],
  };
  const ordered = createReducer(createDefinition({ charts: [chart] }));
  assert.deepEqual(createInitialState(createDefinition({ charts: [chart] }), "ordered"), makeState("outer.inner"));

  const leaving = ordered(makeState("outer.inner"), { type: "GO" });
  assert.deepEqual(leaving.state, makeState("other"));
  assert.deepEqual(
    leaving.effects.map((item) => item.op),
    ["x3", "x1", "x2", "e4", "t1"],
  );
  assert.equal(leaving.effects.length, 5);

  const reentering = ordered(makeState("other"), { type: "BACK" });
  assert.deepEqual(reentering.state, makeState("outer.inner"));
  assert.deepEqual(
    reentering.effects.map((item) => item.op),
    ["xOther", "e1", "e2", "e3", "t2"],
  );
  assert.equal(reentering.effects.length, 5);
});

test("reducer is pure: frozen inputs work, copies are isolated and N repeats are identical", () => {
  const state = freezeDeep(makeState("ready.playing", 2, { nested: { count: 1 } }));
  const event = freezeDeep({ type: "SEEK", payload: { position: 42 } });

  const first = reducer(state, event);
  assert.deepEqual(first.state, makeState("seeking.requesting", 3, { nested: { count: 1 } }));
  assert.deepEqual(first.state.context, state.context);
  assert.notEqual(first.state.context, state.context);
  assert.notEqual(first.state.context.nested, state.context.nested);
  assert.notEqual(first.effects, []);

  // Mutating any output never leaks into the input or into later decisions.
  first.state.context.nested.count = 99;
  first.effects[0].args.visible = "mutated";
  assert.deepEqual(state.context, { nested: { count: 1 } });

  for (const output of [first.effects[0], first.effects[2]]) {
    assert.equal(typeof output.op, "string");
    assert.equal(typeof output.channel, "string");
    assert.equal(typeof output.key, "string");
    assert.ok(output.channel.length > 0 && output.key.length > 0);
    assert.equal(typeof output.args, "object");
    assert.equal(typeof output.epochId, "number");
  }

  const canonical = JSON.stringify(reducer(state, event));
  const snapshots = [];
  for (let index = 0; index < 10; index += 1) {
    snapshots.push(JSON.stringify(reducer(state, event)));
  }
  assert.equal(new Set(snapshots).size, 1);
  assert.equal(snapshots[0], canonical);
});

test("invalid states are rejected with INVALID_STATE and returned unchanged in shape", () => {
  const invalidStates = [
    null,
    undefined,
    "idle",
    5,
    [],
    { value: "idle", epochId: 0 },
    { value: "idle", context: null, epochId: 0 },
    { value: "idle", context: [], epochId: 0 },
    { value: "", context: {}, epochId: 0 },
    { value: 7, context: {}, epochId: 0 },
    { value: "idle", context: {}, epochId: -1 },
    { value: "idle", context: {}, epochId: 2.5 },
    { value: "idle", context: {}, epochId: Number.NaN },
    { value: "idle", context: {}, epochId: Infinity },
    { value: "idle", context: {}, epochId: true },
    { value: "idle", context: {}, epochId: "0" },
    { value: "idle", context: {}, epochId: null },
  ];
  const events = [{ type: "LOAD" }, { type: "MANIFEST_READY", epochId: 0 }];

  for (const state of invalidStates) {
    for (const event of events) {
      const stateSnapshot = structuredClone(state);
      const eventSnapshot = structuredClone(event);
      const decision = reducer(state, event);

      // Positive: explicit INVALID_STATE rejection with no effects.
      assert.equal(decision.rejected.code, "INVALID_STATE");
      assert.deepEqual(decision.effects, []);
      const expectedFrom =
        state !== null && typeof state === "object" && typeof state.value === "string"
          ? state.value
          : "";
      assert.equal(decision.rejected.from, expectedFrom);

      // State is returned with the exact same value/shape.
      assert.deepEqual(decision.state, state);
      if (state !== null && typeof state === "object") {
        assert.notEqual(decision.state, state);
      }
      assert.deepEqual(state, stateSnapshot);
      assert.deepEqual(event, eventSnapshot);

      // Negative: never misclassified as STALE_EPOCH/INVALID_TRANSITION.
      assert.notEqual(decision.rejected.code, "STALE_EPOCH");
      assert.notEqual(decision.rejected.code, "INVALID_TRANSITION");
    }
  }

  const nullState = reducer(null, { type: "MANIFEST_READY", epochId: 0 });
  assert.equal(nullState.state, null);
  assert.equal(nullState.rejected.code, "INVALID_STATE");
  assert.deepEqual(nullState.effects, []);

  const malformedObject = { value: "idle", context: { nested: { n: 1 } }, epochId: -1 };
  const malformedDecision = reducer(malformedObject, { type: "LOAD" });
  assert.deepEqual(malformedDecision.state, malformedObject);
  assert.notEqual(malformedDecision.state, malformedObject);
  assert.notEqual(malformedDecision.state.context, malformedObject.context);
  malformedDecision.state.context.nested.n = 99;
  assert.deepEqual(malformedObject.context, { nested: { n: 1 } });
});

test("integral numeric epochId is accepted and normalized before bumping", () => {
  const state = { value: "ready.playing", context: {}, epochId: 2.0 };
  const event = { type: "SEEK", epochId: 2.0, payload: { position: 42 } };
  const before = { state: clone(state), event: clone(event) };

  const decision = reducer(state, event);
  assert.deepEqual(decision.state, makeState("seeking.requesting", 3));
  assert.equal(Number.isInteger(decision.state.epochId), true);
  assert.equal(decision.state.epochId, 3);
  assert.equal(decision.effects.every((effect) => effect.epochId === 3), true);
  assert.equal("rejected" in decision, false);
  assert.deepEqual(state, before.state);
  assert.deepEqual(event, before.event);
});

test("reducer and epoch sources stay free of clock, random, timers, I/O and foreign imports", () => {
  const allowedBySource = {
    "reducer.js": new Set(["./definition.js", "./epoch.js", "./transition.js"]),
    "epoch.js": new Set(),
    "transition.js": new Set(),
  };
  for (const name of ["reducer.js", "epoch.js", "transition.js"]) {
    const allowed = allowedBySource[name];
    const source = readFileSync(path.join(SRC_DIR, name), "utf8");
    for (const pattern of [
      /\bDate\b/,
      /Math\.random/,
      /setTimeout/,
      /setInterval/,
      /setImmediate/,
      /performance\.now/,
      /process\.hrtime/,
      /\brequire\s*\(/,
    ]) {
      assert.equal(pattern.test(source), false, `${name} must not use ${pattern}`);
    }
    for (const match of source.matchAll(/^\s*import\s+[^;]*?from\s+["']([^"']+)["']/gm)) {
      assert.equal(allowed.has(match[1]), true, `${name} has foreign import ${match[1]}`);
    }
    assert.equal(/node:/.test(source), false, `${name} must not import node builtins`);
  }
});
