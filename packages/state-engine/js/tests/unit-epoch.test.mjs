import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bumpEpoch, isCurrentEpoch } from "../src/epoch.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TESTS_DIR, "../src");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function frozenState() {
  const state = { value: "ready.playing", context: { nested: { count: 1 } }, epochId: 2 };
  Object.freeze(state.context.nested);
  Object.freeze(state.context);
  Object.freeze(state);
  return state;
}

test("isCurrentEpoch accepts equal epochs and intention events without epochId", () => {
  const state = frozenState();
  const before = clone(state);

  assert.equal(isCurrentEpoch(state, { type: "SEEK", payload: { position: 1 } }), true);
  assert.equal(isCurrentEpoch(state, { type: "MANIFEST_READY", epochId: 2 }), true);
  assert.equal(isCurrentEpoch(state, { type: "SEEK", epochId: 2, payload: { position: 1 } }), true);

  // Negative: different or malformed epochs are not current.
  assert.equal(isCurrentEpoch(state, { type: "MANIFEST_READY", epochId: 0 }), false);
  assert.equal(isCurrentEpoch(state, { type: "MANIFEST_READY", epochId: 1 }), false);
  assert.equal(isCurrentEpoch(state, { type: "MANIFEST_READY", epochId: 3 }), false);
  assert.equal(isCurrentEpoch(state, { type: "MANIFEST_READY", epochId: "2" }), false);
  assert.equal(isCurrentEpoch(state, { type: "MANIFEST_READY", epochId: null }), false);
  assert.equal(isCurrentEpoch(state, { type: "MANIFEST_READY", epochId: 2.5 }), false);

  // Input state and event are untouched (frozen state would throw on mutation).
  assert.deepEqual(state, before);
});

test("isCurrentEpoch tolerates malformed events without throwing", () => {
  const state = { value: "idle", context: {}, epochId: 0 };
  assert.equal(isCurrentEpoch(state, null), true);
  assert.equal(isCurrentEpoch(state, "SEEK"), true);
  assert.equal(isCurrentEpoch(state, {}), true);
  assert.equal(isCurrentEpoch(state, { type: "X", epochId: 0 }), true);
  assert.equal(isCurrentEpoch(state, { type: "X", epochId: 1 }), false);
});

test("bumpEpoch returns a fresh state with incremented epoch and copied context", () => {
  const state = { value: "seeking.requesting", context: { nested: { count: 1 } }, epochId: 0 };
  const before = clone(state);

  const bumped = bumpEpoch(state);
  assert.deepEqual(bumped, {
    value: "seeking.requesting",
    context: { nested: { count: 1 } },
    epochId: 1,
  });
  assert.notEqual(bumped, state);
  assert.notEqual(bumped.context, state.context);
  assert.notEqual(bumped.context.nested, state.context.nested);

  // Negative: original is unchanged and the result does not alias it.
  assert.deepEqual(state, before);
  bumped.context.nested.count = 99;
  assert.deepEqual(state.context.nested.count, 1);

  const second = bumpEpoch(bumped);
  assert.equal(second.epochId, 2);
  assert.equal(bumped.epochId, 1);
  assert.deepEqual(bumpEpoch(bumpEpoch(state)), bumpEpoch(bumpEpoch(before)));
});

test("bumpEpoch works on frozen input", () => {
  const state = frozenState();
  const bumped = bumpEpoch(state);
  assert.equal(bumped.epochId, 3);
  assert.equal(state.epochId, 2);
  assert.deepEqual(bumped.context, { nested: { count: 1 } });
});

test("isCurrentEpoch compares only valid integral numeric epochs", () => {
  const withEpoch = (epochId) => ({ value: "idle", context: {}, epochId });

  assert.equal(isCurrentEpoch(withEpoch(2), { type: "X", epochId: 2.0 }), true);
  assert.equal(isCurrentEpoch(withEpoch(2.0), { type: "X", epochId: 2 }), true);
  assert.equal(isCurrentEpoch(withEpoch(2.0), { type: "X", epochId: 2.0 }), true);
  assert.equal(isCurrentEpoch(withEpoch(0.0), { type: "X", epochId: 0 }), true);

  // Negative: non-integral, negative, non-finite or boolean epochs never match.
  for (const bad of [2.5, -1, -2.5, Number.NaN, Infinity, -Infinity, true, false, "2", null]) {
    assert.equal(
      isCurrentEpoch(withEpoch(bad), { type: "X", epochId: bad }),
      false,
      `state/event epochId ${String(bad)} must not match`,
    );
  }
  assert.equal(isCurrentEpoch(withEpoch(2), { type: "X", epochId: 2.5 }), false);
  assert.equal(isCurrentEpoch(withEpoch(2), { type: "X", epochId: -2 }), false);
  assert.equal(isCurrentEpoch(withEpoch(2), { type: "X", epochId: Number.NaN }), false);
  assert.equal(isCurrentEpoch(withEpoch(2), { type: "X", epochId: true }), false);
});

test("bumpEpoch normalizes integral numeric epochs and rejects invalid epochId values", () => {
  const state = { value: "idle", context: { nested: { count: 1 } }, epochId: 2.0 };
  const bumped = bumpEpoch(state);
  assert.equal(bumped.epochId, 3);
  assert.equal(Number.isInteger(bumped.epochId), true);
  assert.deepEqual(bumped.context, { nested: { count: 1 } });
  assert.equal(state.epochId, 2);
  assert.notEqual(bumped, state);

  for (const bad of [
    -1,
    2.5,
    Number.NaN,
    Infinity,
    -Infinity,
    true,
    false,
    "2",
    null,
    undefined,
    {},
    [],
  ]) {
    const malformed = { value: "idle", context: {}, epochId: bad };
    assert.throws(
      () => bumpEpoch(malformed),
      (error) => error instanceof TypeError,
      `epochId ${String(bad)} must be rejected`,
    );
    assert.ok(Object.is(malformed.epochId, bad));
  }
});

test("epoch sources are isolated from clock, random and timers", () => {
  const source = readFileSync(path.join(SRC_DIR, "epoch.js"), "utf8");
  for (const pattern of [
    /\bDate\b/,
    /Math\.random/,
    /setTimeout/,
    /setInterval/,
    /performance\.now/,
    /process\.hrtime/,
    /\brequire\s*\(/,
  ]) {
    assert.equal(pattern.test(source), false, `epoch.js must not use ${pattern}`);
  }
  assert.equal(/^\s*import\s/m.test(source), false);
});
