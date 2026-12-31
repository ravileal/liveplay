import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDefinition } from "../src/definition.js";
import { createReducer } from "../src/reducer.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const CONTRACT_DIR = path.join(MODULE_ROOT, "contract");
const MATRIX_FILE = path.join(CONTRACT_DIR, "vectors", "reducer-matrix.json");
const COVERAGE_SCRIPT = path.join(MODULE_ROOT, "scripts", "check-coverage.mjs");

const definition = loadDefinition(CONTRACT_DIR);
const vectors = JSON.parse(readFileSync(MATRIX_FILE, "utf8"));
const reducer = createReducer(definition);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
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

test("canonical Decision serialization is key-sorted, stable and matches every expected vector", () => {
  assert.equal(
    canonicalJson({ b: 1, a: { d: 2, c: 3 } }),
    '{"a":{"c":3,"d":2},"b":1}',
  );

  const first = vectors.map((vector) => [
    vector.id,
    canonicalJson(reducer(clone(vector.state), clone(vector.event))),
  ]);
  const second = vectors.map((vector) => [
    vector.id,
    canonicalJson(reducer(clone(vector.state), clone(vector.event))),
  ]);
  assert.deepEqual(first, second);
  assert.equal(first.length, 228);
  for (let index = 0; index < vectors.length; index += 1) {
    assert.equal(first[index][0], vectors[index].id);
    assert.equal(first[index][1], canonicalJson(vectors[index].expect), vectors[index].id);
  }
});

test("JS and Python reducers produce identical canonical Decision JSON for every vector", () => {
  const pythonScript = `
import copy
import json
import sys
from pathlib import Path

from state_engine.definition import load_definition
from state_engine.reducer import create_reducer

root = Path(sys.argv[1])
contract = root / "contract"
definition = load_definition(contract)
vectors = json.loads((contract / "vectors" / "reducer-matrix.json").read_text(encoding="utf-8"))
reducers = {chart_id: create_reducer(definition, chart_id) for chart_id in sorted(definition.charts)}
result = []
for vector in vectors:
    decision = reducers[vector["chart"]](
        copy.deepcopy(vector["state"]), copy.deepcopy(vector["event"])
    )
    result.append([
        vector["id"],
        json.dumps(decision, sort_keys=True, separators=(",", ":"), ensure_ascii=False),
    ])
sys.stdout.write(json.dumps(result, separators=(",", ":"), ensure_ascii=False))
`;
  const env = {
    ...process.env,
    PYTHONPATH: path.join(MODULE_ROOT, "python"),
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const child = spawnSync("python3", ["-c", pythonScript, MODULE_ROOT], {
    cwd: MODULE_ROOT,
    encoding: "utf8",
    env,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);

  const pythonDecisions = JSON.parse(child.stdout);
  const jsDecisions = vectors.map((vector) => [
    vector.id,
    canonicalJson(reducer(clone(vector.state), clone(vector.event))),
  ]);
  assert.equal(pythonDecisions.length, 228);
  assert.deepEqual(pythonDecisions, jsDecisions);
});

test("reducer matrix is reproducible from the charts with the deterministic generator", async () => {
  const { buildMatrix, renderMatrix } = await import("../../scripts/generate-vectors.mjs");
  const generated = buildMatrix(CONTRACT_DIR);
  const rendered = renderMatrix(generated);
  assert.equal(rendered, renderMatrix(buildMatrix(CONTRACT_DIR)));
  assert.equal(rendered, readFileSync(MATRIX_FILE, "utf8"));
  assert.deepEqual(
    generated.map((vector) => vector.id),
    vectors.map((vector) => vector.id),
  );
});

test("check-coverage prints stable counters with missing=0 for the committed matrix", () => {
  const result = spawnSync(process.execPath, [COVERAGE_SCRIPT, "--contract-dir", CONTRACT_DIR], {
    cwd: MODULE_ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(
    result.stdout.trim(),
    "coverage: states=21 transitions=95 forbidden=133 covered=228 missing=0",
  );
  assert.equal(result.stderr, "");
});

test("check-coverage fails with missing=1 when a valid or forbidden vector is removed", () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "state-engine-coverage-"));
  try {
    const contractDir = path.join(tempRoot, "contract");
    cpSync(CONTRACT_DIR, contractDir, { recursive: true });
    const matrixFile = path.join(contractDir, "vectors", "reducer-matrix.json");

    const cases = [
      {
        removed: "clientPlayer:ready.playing:SEEK",
        expected: "coverage: states=21 transitions=94 forbidden=133 covered=227 missing=1",
      },
      {
        removed: "clientPlayer:idle:PAUSE",
        expected: "coverage: states=21 transitions=95 forbidden=132 covered=227 missing=1",
      },
    ];
    for (const scenario of cases) {
      assert.ok(vectors.some((vector) => vector.id === scenario.removed));
      const remaining = vectors.filter((vector) => vector.id !== scenario.removed);
      writeFileSync(matrixFile, `${JSON.stringify(remaining, null, 2)}\n`);

      const result = spawnSync(
        process.execPath,
        [COVERAGE_SCRIPT, "--contract-dir", contractDir],
        { cwd: MODULE_ROOT, encoding: "utf8" },
      );
      assert.notEqual(result.status, 0, `removing ${scenario.removed} must fail coverage`);
      assert.equal(result.stdout.trim(), scenario.expected);
      assert.match(result.stderr, new RegExp(scenario.removed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
