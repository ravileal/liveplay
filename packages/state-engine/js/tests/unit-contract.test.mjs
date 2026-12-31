import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  StatechartError,
  lintStatechart,
  resolveEffectKey,
  validateStatechart,
} from "../src/definition.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const CONTRACT_DIR = path.join(MODULE_ROOT, "contract");
const CHARTS_DIR = path.join(CONTRACT_DIR, "charts");
const LINT_SCRIPT = path.join(MODULE_ROOT, "scripts", "check-contract.mjs");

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
    states: {
      idle: {},
      done: {},
    },
    transitions: [
      {
        from: "idle",
        event: "GO",
        target: "done",
        effects: [{ op: "do-work", channel: "work", key: "job", args: {} }],
      },
    ],
  };
}

const INVALID_CASES = [
  {
    name: "unknown transition target",
    code: "UNKNOWN_TARGET",
    path: "transitions[0].target",
    mutate(chart) {
      chart.transitions[0].target = "missing";
    },
  },
  {
    name: "undeclared event",
    code: "UNKNOWN_EVENT",
    path: "transitions[0].event",
    mutate(chart) {
      chart.transitions[0].event = "NOPE";
    },
  },
  {
    name: "undeclared channel",
    code: "UNKNOWN_CHANNEL",
    path: "transitions[0].effects[0].channel",
    mutate(chart) {
      chart.transitions[0].effects[0].channel = "other";
    },
  },
  {
    name: "missing chart initial state",
    code: "MISSING_INITIAL",
    path: "initial",
    mutate(chart) {
      delete chart.initial;
    },
  },
  {
    name: "missing substate initial state",
    code: "MISSING_INITIAL",
    path: "states.loading.initial",
    mutate(chart) {
      chart.states.loading = { substates: { one: {} } };
    },
  },
  {
    name: "effect without op",
    code: "MISSING_EFFECT_OP",
    path: "transitions[0].effects[0].op",
    mutate(chart) {
      delete chart.transitions[0].effects[0].op;
    },
  },
  {
    name: "unknown guard name",
    code: "UNKNOWN_GUARD",
    path: "transitions[0].guard",
    mutate(chart) {
      chart.transitions[0].guard = "nope";
    },
  },
  {
    name: "invalid guard op",
    code: "INVALID_GUARD",
    path: "guards.bad.op",
    mutate(chart) {
      chart.guards = { bad: { op: "eval", path: "payload.value" } };
    },
  },
  {
    name: "chart version other than 1",
    code: "INVALID_CHART",
    path: "version",
    mutate(chart) {
      chart.version = 2;
    },
  },
  {
    name: "duplicate transition",
    code: "DUPLICATE_TRANSITION",
    path: "transitions[1]",
    mutate(chart) {
      chart.transitions.push(clone(chart.transitions[0]));
    },
  },
  {
    name: "effect without key and channel without keyFrom",
    code: "MISSING_EFFECT_KEY",
    path: "transitions[0].effects[0].key",
    mutate(chart) {
      delete chart.transitions[0].effects[0].key;
    },
  },
  {
    name: "channel keyFrom is not a payload path",
    code: "INVALID_CHART",
    path: "channels.work.keyFrom",
    mutate(chart) {
      chart.channels.work.keyFrom = "segment";
    },
  },
];

test("valid chart is accepted and lint does not mutate input", () => {
  const chart = validChart();
  const before = clone(chart);
  assert.deepEqual(lintStatechart(chart), []);
  assert.doesNotThrow(() => validateStatechart(chart));
  assert.deepEqual(chart, before);
});

test("duplicate transitions are rejected while guarded alternatives stay valid", () => {
  const chart = validChart();
  chart.guards = {
    first: { op: "eq", path: "payload.mode", value: "a" },
    second: { op: "eq", path: "payload.mode", value: "b" },
  };
  chart.transitions = [
    { from: "idle", event: "GO", guard: "first", target: "done" },
    { from: "idle", event: "GO", guard: "second", target: "done" },
  ];
  assert.deepEqual(lintStatechart(chart), []);

  chart.transitions.push({ from: "idle", event: "GO", guard: "first", target: "idle" });
  assert.deepEqual(lintStatechart(chart), [
    { code: "DUPLICATE_TRANSITION", path: "transitions[2]" },
  ]);
});

test("keyFrom derives distinct effect keys from event payloads", () => {
  const serverChart = readJson(path.join(CHARTS_DIR, "server-delivery.json"));
  const requestEffect = serverChart.transitions.find(
    (item) => item.from === "idle" && item.event === "REQUEST",
  ).effects[0];
  assert.equal("key" in requestEffect, false);
  const segmentA = resolveEffectKey(
    requestEffect,
    serverChart.channels,
    { type: "REQUEST", payload: { segment: "seg001" } },
  );
  const segmentB = resolveEffectKey(
    requestEffect,
    serverChart.channels,
    { type: "REQUEST", payload: { segment: "seg002" } },
  );
  assert.equal(segmentA, "seg001");
  assert.equal(segmentB, "seg002");
  assert.notEqual(segmentA, segmentB);

  const clientChart = readJson(path.join(CHARTS_DIR, "client-player.json"));
  const seekEffect = clientChart.transitions.find(
    (item) => item.from === "ready" && item.event === "SEEK",
  ).effects.find((effect) => effect.op === "send-seek-demand");
  assert.equal("key" in seekEffect, false);
  const positionA = resolveEffectKey(
    seekEffect,
    clientChart.channels,
    { type: "SEEK", payload: { position: "12.5" } },
  );
  const positionB = resolveEffectKey(
    seekEffect,
    clientChart.channels,
    { type: "SEEK", payload: { position: "240" } },
  );
  assert.equal(positionA, "12.5");
  assert.equal(positionB, "240");
  assert.notEqual(positionA, positionB);

  assert.throws(
    () =>
      resolveEffectKey(
        { op: "do-work", channel: "work" },
        { work: {} },
        { type: "GO", payload: {} },
      ),
    (error) => error instanceof StatechartError && error.code === "MISSING_EFFECT_KEY",
  );
});

test("reference charts omit constant keys on channels with keyFrom", () => {
  for (const file of ["client-player.json", "server-delivery.json"]) {
    const chart = readJson(path.join(CHARTS_DIR, file));
    const effects = [];
    const collect = (state) => {
      for (const list of [state.entry || [], state.exit || []]) effects.push(...list);
      for (const substate of Object.values(state.substates || {})) collect(substate);
    };
    for (const state of Object.values(chart.states)) collect(state);
    for (const transition of chart.transitions) effects.push(...(transition.effects || []));
    for (const effect of effects) {
      const channel = chart.channels[effect.channel];
      if (channel && channel.keyFrom) {
        assert.equal("key" in effect, false, `${file} ${effect.op} hardcodes key`);
      }
    }
  }
});

test("v1 accepts declarative guards eq/ne/exists/in", () => {
  const chart = validChart();
  chart.guards = {
    equals: { op: "eq", path: "payload.mode", value: "play" },
    differs: { op: "ne", path: "payload.mode", value: "idle" },
    exists: { op: "exists", path: "payload.position" },
    member: { op: "in", path: "payload.kind", values: ["network", "timeout"] },
  };
  assert.deepEqual(lintStatechart(chart), []);
});

for (const fixture of INVALID_CASES) {
  test(`invalid chart rejected: ${fixture.name} -> ${fixture.code}`, () => {
    const chart = validChart();
    fixture.mutate(chart);
    const before = clone(chart);

    assert.deepEqual(lintStatechart(chart), [{ code: fixture.code, path: fixture.path }]);
    assert.throws(
      () => validateStatechart(chart),
      (error) => {
        assert.ok(error instanceof StatechartError);
        assert.equal(error.code, fixture.code);
        assert.equal(error.path, fixture.path);
        assert.ok(error.message.length > 0);
        return true;
      },
    );
    assert.deepEqual(chart, before);
  });
}

test("huge numeric version is rejected without overflowing", () => {
  const versions = [
    Number.MAX_SAFE_INTEGER + 1,
    Number.MAX_VALUE,
    10 ** 400,
    JSON.parse(`{"version":${"1"}${"0".repeat(400)}}`).version,
  ];
  for (const version of versions) {
    const chart = validChart();
    chart.version = version;
    assert.deepEqual(lintStatechart(chart), [{ code: "INVALID_CHART", path: "version" }]);
    assert.throws(
      () => validateStatechart(chart),
      (error) =>
        error instanceof StatechartError &&
        error.code === "INVALID_CHART" &&
        error.path === "version",
    );
  }
});

test("reference chart clientPlayer loads and validates", () => {
  const chart = readJson(path.join(CHARTS_DIR, "client-player.json"));
  assert.deepEqual(lintStatechart(chart), []);
  assert.doesNotThrow(() => validateStatechart(chart));

  assert.equal(chart.id, "clientPlayer");
  assert.equal(chart.version, 1);
  assert.equal(chart.initial, "idle");
  assert.deepEqual(Object.keys(chart.states).sort(), [
    "ended",
    "error",
    "idle",
    "loading",
    "ready",
    "seeking",
    "stalled",
  ]);
  assert.deepEqual(Object.keys(chart.states.loading.substates).sort(), ["buffering", "manifest"]);
  assert.equal(chart.states.loading.initial, "manifest");
  assert.deepEqual(Object.keys(chart.states.ready.substates).sort(), ["paused", "playing"]);
  assert.equal(chart.states.ready.initial, "playing");
  assert.deepEqual(Object.keys(chart.states.seeking.substates).sort(), ["requesting", "waiting"]);
  assert.equal(chart.states.seeking.initial, "requesting");
  assert.deepEqual([...chart.events].sort(), [
    "BUFFER_EMPTY",
    "BUFFER_READY",
    "DISPOSE",
    "ENDED",
    "FAILED",
    "LOAD",
    "MANIFEST_READY",
    "PAUSE",
    "PLAY",
    "SEEK",
    "SEGMENT_PENDING",
    "SEGMENT_READY",
  ]);
  assert.deepEqual(Object.keys(chart.channels).sort(), [
    "manifest",
    "playback",
    "prefetch",
    "seek",
    "session",
  ]);

  const seek = chart.transitions.filter((item) => item.event === "SEEK");
  assert.ok(seek.length > 0);
  for (const transition of seek) {
    assert.equal(transition.startsEpoch, true);
    assert.ok(transition.effects.some((effect) => effect.channel === "seek"));
    assert.ok(chart.guards[transition.guard]);
  }
});

test("reference chart serverDelivery loads and validates", () => {
  const chart = readJson(path.join(CHARTS_DIR, "server-delivery.json"));
  assert.deepEqual(lintStatechart(chart), []);
  assert.doesNotThrow(() => validateStatechart(chart));

  assert.equal(chart.id, "serverDelivery");
  assert.equal(chart.version, 1);
  assert.equal(chart.initial, "idle");
  assert.deepEqual(Object.keys(chart.states).sort(), [
    "cancelled",
    "checking",
    "failed",
    "idle",
    "producing",
    "serving",
  ]);
  assert.deepEqual(Object.keys(chart.states.producing.substates).sort(), ["running", "throttled"]);
  assert.equal(chart.states.producing.initial, "running");
  assert.deepEqual([...chart.events].sort(), [
    "CANCEL",
    "CHECK_MISSING",
    "CHECK_READY",
    "FAIL",
    "REQUEST",
    "RESET",
    "SEGMENT_READY",
    "THROTTLE_PAUSE",
    "THROTTLE_RESUME",
  ]);

  const cancel = chart.transitions.find(
    (item) => item.from === "producing" && item.event === "CANCEL",
  );
  assert.ok(cancel);
  assert.equal(cancel.target, "cancelled");
});

test("check-contract lint passes deterministically on the module contract", () => {
  const first = spawnSync(process.execPath, [LINT_SCRIPT], {
    cwd: MODULE_ROOT,
    encoding: "utf8",
  });
  assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
  assert.match(first.stdout, /^contract: ok charts=2 schemas=2 vectors=12$/m);

  const second = spawnSync(process.execPath, [LINT_SCRIPT], {
    cwd: MODULE_ROOT,
    encoding: "utf8",
  });
  assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
  assert.equal(second.stdout, first.stdout);
});

test("check-contract lint fails on an invalid chart with a stable code", () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "state-engine-contract-"));
  try {
    const tempContract = path.join(tempRoot, "contract");
    cpSync(CONTRACT_DIR, tempContract, { recursive: true });
    const chartFile = path.join(tempContract, "charts", "client-player.json");
    const chart = readJson(chartFile);
    chart.transitions[0].target = "missing";
    writeFileSync(chartFile, `${JSON.stringify(chart, null, 2)}\n`, "utf8");

    const result = spawnSync(process.execPath, [LINT_SCRIPT, "--contract-dir", tempContract], {
      cwd: MODULE_ROOT,
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}${result.stderr}`, /UNKNOWN_TARGET/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
