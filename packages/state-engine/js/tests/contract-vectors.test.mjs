import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDefinition } from "../src/definition.js";
import { createReducer } from "../src/reducer.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const CONTRACT_DIR = path.join(MODULE_ROOT, "contract");
const MATRIX_FILE = path.join(CONTRACT_DIR, "vectors", "reducer-matrix.json");

const definition = loadDefinition(CONTRACT_DIR);
const vectors = JSON.parse(readFileSync(MATRIX_FILE, "utf8"));
const reducer = createReducer(definition);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function collectStates(chart) {
  const states = [];
  const walk = (entries, prefix) => {
    for (const [name, state] of Object.entries(entries)) {
      const full = prefix ? `${prefix}.${name}` : name;
      states.push(full);
      if (state.substates) walk(state.substates, full);
    }
  };
  walk(chart.states, "");
  return states;
}

function expectedPairs() {
  const pairs = [];
  for (const chartId of Object.keys(definition.charts).sort()) {
    const chart = definition.charts[chartId];
    const states = collectStates(chart);
    for (const state of states) {
      for (const event of chart.events) pairs.push(`${chartId}:${state}:${event}`);
    }
  }
  return pairs;
}

test("reducer matrix is a complete state × event matrix for both reference charts", () => {
  assert.equal(Array.isArray(vectors), true);
  assert.equal(vectors.length, 228);

  const ids = vectors.map((vector) => vector.id);
  assert.equal(new Set(ids).size, vectors.length);
  assert.deepEqual([...ids].sort(), expectedPairs().sort());

  const byChart = { clientPlayer: 0, serverDelivery: 0 };
  for (const vector of vectors) {
    assert.ok(Object.hasOwn(byChart, vector.chart), `unexpected chart ${vector.chart}`);
    byChart[vector.chart] += 1;
    assert.deepEqual(Object.keys(vector).sort(), ["chart", "event", "expect", "id", "state"]);
    assert.equal(typeof vector.state.value, "string");
    assert.equal(typeof vector.event.type, "string");
    assert.equal(Number.isInteger(vector.state.epochId), true);
    assert.equal(typeof vector.expect, "object");
    if ("rejected" in vector.expect) {
      assert.equal(vector.expect.rejected.code, "INVALID_TRANSITION");
      assert.equal(vector.expect.rejected.from, vector.state.value);
      assert.deepEqual(vector.expect.rejected.event, vector.event);
      assert.deepEqual(vector.expect.effects, []);
      assert.deepEqual(vector.expect.state, vector.state);
    }
  }
  assert.deepEqual(byChart, { clientPlayer: 156, serverDelivery: 72 });
  const valid = vectors.filter((vector) => !("rejected" in vector.expect));
  const forbidden = vectors.filter((vector) => "rejected" in vector.expect);
  assert.ok(valid.length > 0 && forbidden.length > 0);
  assert.equal(valid.length + forbidden.length, vectors.length);
});

test("JS reducer matches every vector of the matrix without mutating state or event", () => {
  let executed = 0;
  for (const vector of vectors) {
    const state = clone(vector.state);
    const event = clone(vector.event);
    const before = { state: clone(state), event: clone(event) };

    const decision = reducer(state, event);
    assert.deepEqual(decision, vector.expect, `vector ${vector.id}`);
    assert.notEqual(decision.state, state, `vector ${vector.id} state copy`);
    assert.notEqual(decision.state.context, state.context, `vector ${vector.id} context copy`);
    assert.deepEqual(state, before.state, `vector ${vector.id} state mutation`);
    assert.deepEqual(event, before.event, `vector ${vector.id} event mutation`);
    executed += 1;
  }
  assert.equal(executed, 228);
});

test("explicit per-chart reducers match their slice of the matrix", () => {
  const reducers = {
    clientPlayer: createReducer(definition, "clientPlayer"),
    serverDelivery: createReducer(definition, "serverDelivery"),
  };
  for (const vector of vectors) {
    const decision = reducers[vector.chart](clone(vector.state), clone(vector.event));
    assert.deepEqual(decision, vector.expect, `vector ${vector.id}`);
  }
});
