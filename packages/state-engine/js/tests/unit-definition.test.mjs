import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  StatechartError,
  createDefinition,
  lintStatechart,
  loadDefinition,
  parseStatechartJson,
  resolveEffectKey,
  statePath,
  validateStatechart,
} from "../src/definition.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const CONTRACT_DIR = path.join(MODULE_ROOT, "contract");
const CHARTS_DIR = path.join(CONTRACT_DIR, "charts");
const FIXTURES_DIR = path.join(CONTRACT_DIR, "vectors", "fixtures");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function validChart() {
  return {
    id: "fixture",
    version: 1,
    initial: "idle",
    events: ["GO"],
    channels: { work: {} },
    states: { idle: {}, done: {} },
    transitions: [{ from: "idle", event: "GO", target: "done" }],
  };
}

function assertFrozenDeep(value, seen = new Set()) {
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true);
  for (const key of Object.keys(value)) assertFrozenDeep(value[key], seen);
}

const FIXTURE_FILES = readdirSync(FIXTURES_DIR)
  .filter((name) => name.endsWith(".json"))
  .sort();

for (const file of FIXTURE_FILES) {
  const fixture = readJson(path.join(FIXTURES_DIR, file));

  test(`shared fixture ${fixture.id}: matches expected code/path`, () => {
    if (Object.hasOwn(fixture, "raw")) {
      assert.throws(
        () => parseStatechartJson(fixture.raw),
        (error) => {
          assert.ok(error instanceof StatechartError);
          assert.equal(error.code, fixture.expect.code);
          assert.equal(error.path, fixture.expect.path);
          assert.ok(error.message.length > 0);
          return true;
        },
      );
      return;
    }

    const chart = clone(fixture.chart);
    const before = clone(chart);
    const expected = Array.isArray(fixture.expect) ? fixture.expect : [fixture.expect];
    assert.deepEqual(lintStatechart(chart), expected);
    if (expected.length === 0) {
      assert.doesNotThrow(() => validateStatechart(chart));
    } else {
      const first = expected[0];
      assert.throws(
        () => validateStatechart(chart),
        (error) => {
          assert.ok(error instanceof StatechartError);
          assert.equal(error.code, first.code);
          assert.equal(error.path, first.path);
          assert.ok(error.message.length > 0);
          return true;
        },
      );
    }
    assert.deepEqual(chart, before);
  });
}

test("createDefinition validates reference charts and returns a frozen definition", () => {
  const client = readJson(path.join(CHARTS_DIR, "client-player.json"));
  const server = readJson(path.join(CHARTS_DIR, "server-delivery.json"));
  const charts = [client, server];
  const before = clone(charts);

  const definition = createDefinition({ charts });
  assert.equal(definition.contractVersion, 1);
  assert.deepEqual(Object.keys(definition.charts).sort(), ["clientPlayer", "serverDelivery"]);
  assert.deepEqual(charts, before);
  assert.equal(Object.isFrozen(charts), false);
  assert.equal(Object.isFrozen(client), false);
  assertFrozenDeep(definition);
});

test("createDefinition accepts a chart map, rejects duplicate ids and merges shared guards", () => {
  const chart = validChart();
  const shared = { hasValue: { op: "exists", path: "payload.value" } };
  const definition = createDefinition({ charts: { fixture: chart }, guards: shared });
  assert.equal(definition.charts.fixture.guards.hasValue.op, "exists");
  assert.equal(definition.guards.hasValue.op, "exists");
  assert.equal("guards" in chart, false);

  const guarded = validChart();
  guarded.transitions[0].guard = "hasValue";
  const fromShared = createDefinition({ charts: [guarded], guards: shared });
  assert.equal(fromShared.charts.fixture.transitions[0].guard, "hasValue");

  assert.throws(
    () => createDefinition({ charts: [validChart(), validChart()] }),
    (error) => error instanceof StatechartError && error.code === "DUPLICATE_CHART_ID" && error.path === "id",
  );
  assert.throws(
    () =>
      createDefinition({
        charts: [validChart()],
        guards: { bad: { op: "eval", path: "payload.x" } },
      }),
    (error) => error instanceof StatechartError && error.code === "INVALID_GUARD" && error.path === "guards.bad.op",
  );
  assert.throws(
    () => createDefinition({ charts: "nope" }),
    (error) => error instanceof StatechartError && error.code === "INVALID_CHART" && error.path === "charts",
  );
});

test("statePath resolves nested states and rejects unknown charts or states", () => {
  const definition = createDefinition({
    charts: [readJson(path.join(CHARTS_DIR, "client-player.json"))],
  });

  const ready = statePath(definition, "clientPlayer", "ready");
  assert.equal(ready.chartId, "clientPlayer");
  assert.equal(ready.path, "ready");
  assert.equal(ready.parent, null);
  assert.equal(ready.initial, "ready.playing");
  assert.deepEqual([...ready.children], ["ready.playing", "ready.paused"]);
  assert.equal(Object.isFrozen(ready), true);

  const playing = statePath(definition, "clientPlayer", "ready.playing");
  assert.equal(playing.parent, "ready");
  assert.equal(playing.initial, null);
  assert.deepEqual([...playing.children], []);

  assert.throws(
    () => statePath(definition, "missing", "ready"),
    (error) => error instanceof StatechartError && error.code === "UNKNOWN_CHART" && error.path === "missing",
  );
  assert.throws(
    () => statePath(definition, "clientPlayer", "ready.missing"),
    (error) =>
      error instanceof StatechartError &&
      error.code === "UNKNOWN_STATE" &&
      error.path === "ready.missing",
  );
});

test("loadDefinition loads the contract charts and reports malformed or duplicate-key JSON", () => {
  const definition = loadDefinition(CONTRACT_DIR);
  assert.deepEqual(Object.keys(definition.charts).sort(), ["clientPlayer", "serverDelivery"]);

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "state-engine-definition-"));
  try {
    const malformedDir = path.join(tempRoot, "malformed");
    mkdirSync(path.join(malformedDir, "charts"), { recursive: true });
    writeFileSync(path.join(malformedDir, "charts", "broken.json"), "{\"id\": ", "utf8");
    assert.throws(
      () => loadDefinition(malformedDir),
      (error) => error instanceof StatechartError && error.code === "INVALID_JSON" && error.path === "$",
    );

    const duplicateDir = path.join(tempRoot, "duplicate");
    mkdirSync(path.join(duplicateDir, "charts"), { recursive: true });
    writeFileSync(
      path.join(duplicateDir, "charts", "dup.json"),
      "{\"id\":\"x\",\"version\":1,\"initial\":\"a\",\"initial\":\"b\",\"events\":[\"GO\"],\"channels\":{},\"states\":{\"a\":{},\"b\":{}},\"transitions\":[{\"from\":\"a\",\"event\":\"GO\",\"target\":\"b\"}]}",
      "utf8",
    );
    assert.throws(
      () => loadDefinition(duplicateDir),
      (error) => error instanceof StatechartError && error.code === "DUPLICATE_KEY" && error.path === "initial",
    );

    assert.throws(
      () => loadDefinition(path.join(tempRoot, "missing")),
      (error) =>
        error instanceof StatechartError &&
        error.code === "MISSING_CONTRACT_FILE" &&
        error.path === "charts",
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("hierarchy cycle in an in-memory chart is rejected without looping", () => {
  const chart = validChart();
  chart.states.idle = { initial: "idle" };
  chart.states.idle.substates = chart.states;
  assert.deepEqual(lintStatechart(chart), [
    { code: "HIERARCHY_CYCLE", path: "states.idle.substates" },
  ]);
  assert.throws(
    () => validateStatechart(chart),
    (error) =>
      error instanceof StatechartError &&
      error.code === "HIERARCHY_CYCLE" &&
      error.path === "states.idle.substates",
  );
});

test("keyFrom segments must match schema [A-Za-z0-9_]+", () => {
  for (const keyFrom of ["payload.bad-segment", "payload.seg/1", "payload.é", "payload.seg.", "payload..seg"]) {
    const chart = validChart();
    chart.channels.work = { keyFrom };
    chart.transitions[0].effects = [{ op: "do-work", channel: "work", args: {} }];
    assert.deepEqual(lintStatechart(chart), [
      { code: "INVALID_CHART", path: "channels.work.keyFrom" },
    ]);
  }

  for (const keyFrom of ["payload.seg", "payload.seg_1", "payload.seg1.part2"]) {
    const chart = validChart();
    chart.channels.work = { keyFrom };
    chart.transitions[0].effects = [{ op: "do-work", channel: "work", args: {} }];
    assert.deepEqual(lintStatechart(chart), []);
  }
});

test("chart version accepts only numeric 1 and rejects bool, string and other numbers", () => {
  for (const version of [1, 1.0]) {
    const chart = validChart();
    chart.version = version;
    assert.deepEqual(lintStatechart(chart), []);
    assert.doesNotThrow(() => validateStatechart(chart));
  }
  for (const version of [2, 0, 1.5, true, false, "1", null]) {
    const chart = validChart();
    chart.version = version;
    assert.deepEqual(lintStatechart(chart), [{ code: "INVALID_CHART", path: "version" }]);
  }
  const parsed = parseStatechartJson(JSON.stringify(validChart()).replace('"version":1', '"version":1.0'));
  assert.equal(parsed.version, 1);
  assert.deepEqual(lintStatechart(parsed), []);

  const hugeRaw = JSON.stringify(validChart()).replace(
    '"version":1',
    `"version":${"1"}${"0".repeat(400)}`,
  );
  const hugeParsed = parseStatechartJson(hugeRaw);
  assert.equal(hugeParsed.version, Number.POSITIVE_INFINITY);
  assert.deepEqual(lintStatechart(hugeParsed), [{ code: "INVALID_CHART", path: "version" }]);
});

test("resolveEffectKey formats numbers and rejects non-finite values", () => {
  const effect = { op: "do-work", channel: "work" };
  const channels = { work: { keyFrom: "payload.value" } };
  const key = (value) => resolveEffectKey(effect, channels, { type: "GO", payload: { value } });

  assert.equal(key("abc"), "abc");
  assert.equal(key(1.0), "1");
  assert.equal(key(12.5), "12.5");
  assert.equal(key(1000.0), "1000");
  assert.equal(key(-0.0), "0");
  assert.equal(key(0), "0");

  const boundaries = [
    [1e-5, "0.00001"],
    [1e-6, "0.000001"],
    [1e-7, "1e-7"],
    [1e20, "100000000000000000000"],
    [1e21, "1e+21"],
    [9007199254740992, "9007199254740992"],
    [9007199254740993, "9007199254740992"],
    [123456789012345678901, "123456789012345680000"],
    [-1e-7, "-1e-7"],
  ];
  for (const [value, expected] of boundaries) {
    assert.equal(key(value), expected, `number ${value}`);
  }

  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, true, null, {}, []]) {
    assert.throws(
      () => key(value),
      (error) => error instanceof StatechartError && error.code === "MISSING_EFFECT_KEY" && error.path === "key",
    );
  }
});
