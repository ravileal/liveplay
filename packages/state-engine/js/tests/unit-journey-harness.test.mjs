import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";

import { createDefinition } from "../src/definition.js";
import { createRuntime } from "../src/runtime.js";
import { FakeClock } from "../../test-harness/js/fake-clock.js";
import { FakeTransport } from "../../test-harness/js/fake-transport.js";
import { RecordingObserver } from "../../test-harness/js/recording-observer.js";
import {
  JourneyDeterminismError,
  JourneyExecutionError,
  JourneyExpectationError,
  JourneyValidationError,
  checkScenarioExpectations,
  createClientSnapshot,
  loadScenarios,
  runScenario,
  runScenarioRepeated,
  validateScenario,
} from "../../test-harness/js/journey-harness.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const SCENARIOS_DIR = path.join(MODULE_ROOT, "test-harness", "scenarios");

function workDefinition() {
  return createDefinition({
    charts: [
      {
        id: "harnessWork",
        version: 1,
        initial: "idle",
        events: ["START", "READY", "DISPOSE"],
        channels: { work: {} },
        states: {
          idle: {},
          loading: {
            entry: [{ op: "start-work", channel: "work", key: "job", args: {} }],
          },
          ready: {},
        },
        transitions: [
          { from: "idle", event: "START", target: "loading", startsEpoch: true },
          { from: "loading", event: "READY", target: "ready" },
          { from: "idle", event: "DISPOSE", target: "idle" },
          { from: "loading", event: "DISPOSE", target: "idle" },
          { from: "ready", event: "DISPOSE", target: "idle" },
        ],
      },
    ],
  });
}

function buildWorkHarness({ clock }) {
  const definition = workDefinition();
  const transport = new FakeTransport();
  const observer = new RecordingObserver();
  const runtime = createRuntime({
    definition,
    chartId: "harnessWork",
    transport,
    observer,
    clock,
    id: "harness-work",
  });
  return {
    actions: {
      dispatch: (_ctx, args) => runtime.dispatch(args.event),
      respond: (_ctx, args) => transport.respond(args.index, args.event),
      disposeRuntime: () => runtime.dispose(),
    },
    snapshot: () => createClientSnapshot({ runtime, transport, observer, clock }),
    dispose: () => runtime.dispose(),
  };
}

function buildDelayedHarness({ clock }) {
  const state = { value: "idle" };
  const effects = [];
  const observer = [];
  return {
    actions: {
      schedule: (_ctx, args) => {
        clock.setTimeout(() => {
          state.value = "ready";
          effects.push({ op: "delayed", at: clock.now() });
          observer.push({ type: "DELAYED_READY" });
        }, args.delay_ms);
        return clock.pending();
      },
    },
    snapshot: () => ({
      state: { ...state },
      effects: [...effects],
      observer: [...observer],
      tokens: [],
      workers: { pending: clock.pending() },
      clock: { now: clock.now(), pending: clock.pending() },
    }),
  };
}

const workScenario = {
  id: "smoke-client-work",
  side: "client",
  domain: "harness",
  title: "Harness smoke: dispatch, effect, response",
  steps: [
    { action: "dispatch", at: 0, args: { event: { type: "START" } } },
    { action: "checkpoint", at: 0, args: { label: "during" } },
    { action: "respond", at: 0, args: { index: 0, event: { type: "READY", epochId: 1 } } },
  ],
  expect: {
    before: {
      state: { value: "idle", context: {}, epochId: 0 },
      effects: [],
      observer: [],
      tokens: [],
      workers: { pending: 0 },
      clock: { now: 0, pending: 0 },
    },
    during: {
      state: { value: "loading", epochId: 1 },
      tokens: ["work"],
      workers: { pending: 1 },
    },
    after: {
      state: { value: "ready", epochId: 1 },
      tokens: [],
      workers: { pending: 0 },
      clock: { now: 0, pending: 0 },
    },
    positive: [
      { phase: "during", path: "effects.0.op", equals: "start-work" },
      { phase: "after", path: "effects", length: 1 },
      { phase: "after", path: "effects.0.settled", equals: true },
      { phase: "after", path: "observer", length: 2 },
      { phase: "after", path: "observer.0.event.type", equals: "START" },
      { phase: "after", path: "observer.1.event.type", equals: "READY" },
      { phase: "during", path: "tokens", contains: "work" },
      { phase: "after", path: "state.context", exists: true },
      { phase: "after", path: "state.not_there", exists: false },
    ],
    negative: [
      { phase: "after", path: "tokens", contains: "work" },
      { phase: "before", path: "state.value", equals: "loading" },
      { phase: "after", path: "workers.pending", equals: 1 },
      { phase: "after", path: "state.not_there", exists: true },
    ],
  },
};

const delayedScenario = {
  id: "smoke-virtual-clock",
  side: "client",
  domain: "harness",
  title: "Harness smoke: delayed effect fires through virtual clock",
  steps: [
    { action: "schedule", at: 0, args: { delay_ms: 30_000 } },
    { action: "checkpoint", at: 30_000, args: { label: "during" } },
  ],
  expect: {
    before: {
      state: { value: "idle" },
      effects: [],
      observer: [],
      tokens: [],
      workers: { pending: 0 },
      clock: { now: 0, pending: 0 },
    },
    during: {
      state: { value: "ready" },
      effects: [{ op: "delayed", at: 30_000 }],
      observer: [{ type: "DELAYED_READY" }],
      workers: { pending: 0 },
      clock: { now: 30_000, pending: 0 },
    },
    after: {
      state: { value: "ready" },
      clock: { now: 30_000, pending: 0 },
    },
    positive: [
      { phase: "during", path: "clock.now", equals: 30_000 },
      { phase: "during", path: "observer.0.type", equals: "DELAYED_READY" },
      { phase: "during", path: "effects.0.op", equals: "delayed" },
      { phase: "after", path: "observer", length: 1 },
    ],
    negative: [
      { phase: "before", path: "state.value", equals: "ready" },
      { phase: "before", path: "observer", length: 1 },
      { phase: "after", path: "clock.pending", equals: 1 },
    ],
  },
};

test("journey harness runs the same scenario twice with identical snapshots", async () => {
  assert.equal(validateScenario(workScenario), workScenario);

  const first = await runScenario(workScenario, { build: buildWorkHarness });
  const second = await runScenario(workScenario, { build: buildWorkHarness });
  assert.deepEqual(first.snapshots, second.snapshots);
  assert.deepEqual(first, second);
  assert.deepEqual(Object.keys(first.snapshots.before).sort(), [
    "clock",
    "effects",
    "observer",
    "state",
    "tokens",
    "workers",
  ]);

  const repeated = await runScenarioRepeated(workScenario, {
    build: buildWorkHarness,
    runs: 3,
  });
  assert.equal(repeated.runs, 3);
  assert.deepEqual(repeated.snapshots, first.snapshots);
  for (const result of repeated.results) {
    assert.deepEqual(result, first);
  }
  assert.deepEqual(first.steps.map((step) => step.action), [
    "dispatch",
    "checkpoint",
    "respond",
  ]);
  assert.equal(first.snapshots.during.state.value, "loading");
  assert.equal(first.snapshots.after.state.value, "ready");
});

test("journey harness advances virtual time without real sleeps for delayed effects", async () => {
  const started = performance.now();
  const first = await runScenario(delayedScenario, { build: buildDelayedHarness });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `virtual 30s advance took ${elapsed}ms of real time`);
  assert.ok(first.steps.at(-1).now >= 30_000);

  const repeated = await runScenarioRepeated(delayedScenario, {
    build: buildDelayedHarness,
    runs: 2,
  });
  assert.deepEqual(repeated.snapshots.before.clock, { now: 0, pending: 0 });
  assert.deepEqual(repeated.snapshots.during.clock, { now: 30_000, pending: 0 });
  assert.deepEqual(repeated.snapshots.after.clock, { now: 30_000, pending: 0 });
  assert.equal(repeated.results[0].snapshots.during.state.value, "ready");
  assert.deepEqual(
    repeated.results[0].snapshots,
    repeated.results[1].snapshots,
  );
});

test("journey harness supports the built-in advance action", async () => {
  const scenario = {
    id: "smoke-advance-action",
    side: "client",
    domain: "harness",
    steps: [{ action: "advance", at: 0, args: { ms: 5_000 } }],
    expect: {
      before: { clock: { now: 0, pending: 0 } },
      after: { clock: { now: 5_000, pending: 0 } },
      positive: [{ path: "clock.now", equals: 5_000 }],
      negative: [{ path: "clock.now", equals: 0 }],
    },
  };
  const result = await runScenario(scenario, { build: buildDelayedHarness });
  assert.equal(result.snapshots.after.clock.now, 5_000);
  assert.equal(result.steps[0].result, 5_000);

  const past = {
    ...scenario,
    id: "smoke-advance-past",
    steps: [
      { action: "advance", at: 0, args: { ms: 10 } },
      { action: "checkpoint", at: 5, args: { label: "during" } },
    ],
    expect: {},
  };
  await assert.rejects(
    runScenario(past, { build: buildDelayedHarness }),
    (error) =>
      error instanceof JourneyExecutionError && /in the past/.test(error.message),
  );
});

test("journey harness enforces before/during/after snapshots and positive/negative rules", async () => {
  async function rejectsWith(mutator, pattern) {
    const scenario = JSON.parse(JSON.stringify(workScenario));
    mutator(scenario);
    await assert.rejects(
      runScenario(scenario, { build: buildWorkHarness }),
      (error) =>
        error instanceof JourneyExpectationError &&
        pattern.test(error.message) &&
        error.failures.length > 0,
    );
  }

  await rejectsWith(
    (scenario) => {
      scenario.expect.after = { state: { value: "broken" } };
    },
    /snapshot after.*state\.value/s,
  );
  await rejectsWith(
    (scenario) => {
      scenario.expect.positive = [
        { phase: "after", path: "state.value", equals: "broken" },
      ];
    },
    /positive.*state\.value/s,
  );
  await rejectsWith(
    (scenario) => {
      scenario.expect.negative = [
        { phase: "after", path: "state.value", equals: "ready" },
      ];
    },
    /negative.*state\.value/s,
  );
  await rejectsWith(
    (scenario) => {
      scenario.steps = scenario.steps.filter(
        (step) => step.action !== "checkpoint",
      );
      scenario.expect.during = { state: { value: "loading" } };
      scenario.expect.positive = [];
      scenario.expect.negative = [];
    },
    /missing snapshot during/,
  );

  assert.throws(
    () =>
      checkScenarioExpectations(workScenario, {
        snapshots: {
          before: {},
          during: {},
          after: {},
        },
      }),
    JourneyExpectationError,
  );
});

test("validateScenario rejects malformed scenario data with explicit paths", () => {
  const minimal = {
    id: "valid-scenario",
    side: "client",
    domain: "harness",
    steps: [{ action: "noop", at: 0, args: {} }],
    expect: {},
  };
  assert.equal(validateScenario(minimal), minimal);

  const cases = [
    ["missing id", (s) => delete s.id],
    ["bad side", (s) => (s.side = "browser")],
    ["missing domain", (s) => delete s.domain],
    ["bad journey", (s) => (s.journey = "J12")],
    ["steps not array", (s) => (s.steps = {})],
    ["negative at", (s) => (s.steps[0].at = -1)],
    ["fractional at", (s) => (s.steps[0].at = 1.5)],
    ["string at", (s) => (s.steps[0].at = "0")],
    ["unknown step key", (s) => (s.steps[0].delay = 1)],
    ["empty action", (s) => (s.steps[0].action = "")],
    [
      "non-monotonic at",
      (s) =>
        (s.steps = [
          { action: "noop", at: 10 },
          { action: "noop", at: 5 },
        ]),
    ],
    ["expect not object", (s) => (s.expect = [])],
    ["unknown expect key", (s) => (s.expect.extra = true)],
    ["negative array wrong", (s) => (s.expect.positive = {})],
    [
      "rule missing path",
      (s) => (s.expect.positive = [{ equals: 1 }]),
    ],
    [
      "rule two matchers",
      (s) => (s.expect.positive = [{ path: "state", equals: 1, length: 1 }]),
    ],
    [
      "rule no matcher",
      (s) => (s.expect.negative = [{ path: "state" }]),
    ],
    [
      "rule bad phase",
      (s) => (s.expect.positive = [{ phase: "later", path: "state", equals: 1 }]),
    ],
    [
      "rule bad length",
      (s) => (s.expect.positive = [{ path: "state", length: -1 }]),
    ],
    [
      "rule bad exists",
      (s) => (s.expect.positive = [{ path: "state", exists: "yes" }]),
    ],
    [
      "rule empty path segment",
      (s) => (s.expect.positive = [{ path: "state..value", exists: true }]),
    ],
    ["tags not array", (s) => (s.tags = "smoke")],
  ];
  for (const [label, mutate] of cases) {
    const broken = JSON.parse(JSON.stringify(minimal));
    mutate(broken);
    assert.throws(
      () => validateScenario(broken),
      JourneyValidationError,
      `expected validation failure for ${label}`,
    );
  }
});

test("journey harness wraps unknown actions and action errors explicitly", async () => {
  const unknown = {
    id: "smoke-unknown-action",
    side: "client",
    domain: "harness",
    steps: [{ action: "missing-action", at: 0 }],
    expect: {},
  };
  await assert.rejects(
    runScenario(unknown, {
      build: () => ({ snapshot: () => ({}), dispose: () => {} }),
    }),
    (error) =>
      error instanceof JourneyExecutionError &&
      /unknown action/i.test(error.message) &&
      /missing-action/.test(error.message),
  );

  const throwing = {
    ...unknown,
    id: "smoke-throwing-action",
    steps: [{ action: "boom", at: 0 }],
  };
  await assert.rejects(
    runScenario(throwing, {
      build: () => ({
        actions: {
          boom: () => {
            throw new Error("boom from action");
          },
        },
        snapshot: () => ({}),
      }),
    }),
    (error) =>
      error instanceof JourneyExecutionError &&
      /boom from action/.test(error.message) &&
      /step 0/.test(error.message),
  );

  const nonJson = {
    id: "smoke-non-json-snapshot",
    side: "client",
    domain: "harness",
    steps: [],
    expect: {},
  };
  await assert.rejects(
    runScenario(nonJson, {
      build: () => ({ snapshot: () => ({ bad: undefined }) }),
    }),
    JourneyExecutionError,
  );
});

test("createClientSnapshot requires explicit runtime, transport, observer and clock connections", () => {
  const runtime = {
    getState: () => ({ value: "idle", context: {}, epochId: 0 }),
    activeChannels: () => [],
  };
  const transport = {
    send() {},
    calls: [],
    pending() {
      return [];
    },
  };
  const observer = new RecordingObserver();
  const clock = new FakeClock();

  const baseline = createClientSnapshot({ runtime, transport, observer, clock });
  assert.deepEqual(baseline.workers, { pending: 0 });
  assert.deepEqual(baseline.observer, []);
  assert.deepEqual(baseline.effects, []);
  assert.deepEqual(baseline.clock, { now: 0, pending: 0 });

  const cases = [
    ["missing observer", () => createClientSnapshot({ runtime, transport, clock })],
    [
      "observer without entries",
      () => createClientSnapshot({ runtime, transport, observer: {}, clock }),
    ],
    [
      "observer entries not array",
      () => createClientSnapshot({ runtime, transport, observer: { entries: null }, clock }),
    ],
    ["missing transport", () => createClientSnapshot({ runtime, observer, clock })],
    [
      "transport without calls/send",
      () => createClientSnapshot({ runtime, transport: {}, observer, clock }),
    ],
    [
      "transport without pending",
      () => createClientSnapshot({ runtime, transport: { send() {}, calls: [] }, observer, clock }),
    ],
    [
      "malformed server",
      () => createClientSnapshot({ runtime, transport, observer, clock, server: {} }),
    ],
    ["missing clock", () => createClientSnapshot({ runtime, transport, observer })],
    [
      "clock without now/pending",
      () => createClientSnapshot({ runtime, transport, observer, clock: {} }),
    ],
  ];
  for (const [label, invoke] of cases) {
    assert.throws(invoke, TypeError, `expected explicit failure for ${label}`);
  }

  // Aborted-but-unsettled transport calls are not active workers.
  const controller = new AbortController();
  const abortedCall = {
    effect: { op: "send", channel: "seek", key: "1", epochId: 1, args: {} },
    context: { signal: controller.signal },
    deferred: { settled: false },
  };
  controller.abort();
  const withAborted = createClientSnapshot({
    runtime,
    transport: { send() {}, calls: [abortedCall], pending: () => [abortedCall] },
    observer,
    clock,
  });
  assert.deepEqual(withAborted.workers, { pending: 0 });
  assert.equal(withAborted.effects[0].aborted, true);
  assert.equal(withAborted.effects[0].settled, false);

  // Scripted server snapshots still require the server shape, and use its
  // requests as effects when the transport has no calls array.
  const server = {
    requests: [
      {
        channel: "seek",
        key: "10",
        epochId: 1,
        event: { type: "send-seek-demand", payload: { position: 10 } },
      },
    ],
    pending: () => [],
    stats: () => ({ requests: 1 }),
  };
  const scripted = createClientSnapshot({
    runtime,
    transport: { send() {} },
    observer,
    clock,
    server,
  });
  assert.equal(scripted.effects.length, 1);
  assert.deepEqual(scripted.workers, { pending: [], stats: { requests: 1 } });
});

test("scenario catalog maps J1-J11 and the loader validates scenario files", () => {
  const catalog = JSON.parse(
    readFileSync(path.join(SCENARIOS_DIR, "catalog.json"), "utf8"),
  );
  assert.equal(catalog.version, 1);
  assert.deepEqual(
    catalog.journeys.map((journey) => journey.id),
    ["J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8", "J9", "J10", "J11"],
  );
  const expectedSides = {
    J1: ["client", "loopback"],
    J2: ["client", "server"],
    J3: ["client", "server"],
    J4: ["client", "server", "loopback"],
    J5: ["client", "server", "loopback"],
    J6: ["client", "server", "loopback"],
    J7: ["client", "server"],
    J8: ["client", "server"],
    J9: ["client", "server"],
    J10: ["client", "server", "loopback"],
    J11: ["client", "server"],
  };
  const clientScenarios = loadScenarios(SCENARIOS_DIR, { prefix: "client-" });
  const serverScenarios = loadScenarios(SCENARIOS_DIR, { prefix: "server-" });
  const loopbackScenarios = loadScenarios(SCENARIOS_DIR, { prefix: "loopback-" });
  assert.ok(clientScenarios.length >= 11);
  assert.ok(serverScenarios.length >= 10);
  assert.ok(loopbackScenarios.length >= 5);
  for (const scenario of serverScenarios) {
    assert.equal(scenario.side, "server");
  }
  for (const scenario of loopbackScenarios) {
    assert.equal(scenario.side, "loopback");
  }
  for (const journey of catalog.journeys) {
    assert.equal(typeof journey.title, "string");
    assert.ok(journey.title.length > 0);
    assert.deepEqual(journey.sides, expectedSides[journey.id]);
    assert.deepEqual(
      [...journey.scenarios].sort(),
      [...clientScenarios, ...serverScenarios, ...loopbackScenarios]
        .filter((scenario) => scenario.journey === journey.id)
        .map((scenario) => scenario.id)
        .sort(),
    );
    assert.ok(journey.scenarios.length > 0, `${journey.id} maps scenarios`);
    if (journey.id === "J11") {
      assert.deepEqual(journey.test_charts, ["clientPrefetch", "serverPrefetch"]);
      assert.deepEqual(journey.transitions, []);
    } else {
      assert.ok(
        journey.transitions.length > 0,
        `${journey.id} maps critical transitions`,
      );
    }
    for (const transition of journey.transitions) {
      assert.deepEqual(Object.keys(transition).sort(), [
        "chart",
        "event",
        "from",
        "target",
      ]);
    }
  }
  const required = catalog.required_transitions.map((transition) =>
    [transition.chart, transition.from, transition.event, transition.target].join(":"),
  );
  assert.equal(new Set(required).size, required.length);
  const covered = new Set(
    catalog.journeys.flatMap((journey) =>
      journey.transitions.map((transition) =>
        [transition.chart, transition.from, transition.event, transition.target].join(":"),
      ),
    ),
  );
  assert.deepEqual([...covered].sort(), [...required].sort());

  assert.equal(
    loadScenarios(SCENARIOS_DIR).length,
    clientScenarios.length + serverScenarios.length + loopbackScenarios.length,
  );

  const minimal = {
    id: "valid-scenario",
    side: "client",
    domain: "harness",
    steps: [{ action: "noop", at: 0, args: {} }],
    expect: {},
  };
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "state-engine-scenarios-"));
  try {
    writeFileSync(path.join(tempDir, "catalog.json"), JSON.stringify(catalog));
    writeFileSync(path.join(tempDir, "client-smoke.json"), JSON.stringify(minimal));
    assert.deepEqual(
      loadScenarios(tempDir).map((scenario) => scenario.id),
      ["valid-scenario"],
    );
    assert.deepEqual(loadScenarios(tempDir, { prefix: "server-" }), []);
    writeFileSync(
      path.join(tempDir, "server-smoke.json"),
      JSON.stringify({ ...minimal, id: "server-smoke" }),
    );
    assert.deepEqual(
      loadScenarios(tempDir, { prefix: "server-" }).map((scenario) => scenario.id),
      ["server-smoke"],
    );
    writeFileSync(path.join(tempDir, "client-duplicate.json"), JSON.stringify(minimal));
    assert.throws(() => loadScenarios(tempDir), JourneyValidationError);
    rmSync(path.join(tempDir, "client-duplicate.json"));
    writeFileSync(path.join(tempDir, "broken.json"), "{");
    assert.throws(() => loadScenarios(tempDir), JourneyValidationError);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runScenarioRepeated reports the first differing snapshot path", async () => {
  let run = 0;
  await assert.rejects(
    runScenarioRepeated(
      {
        id: "smoke-nondeterministic",
        side: "client",
        domain: "harness",
        steps: [{ action: "tick", at: 0 }],
        expect: {},
      },
      {
        runs: 2,
        build: () => ({
          actions: {
            tick: () => {
              run += 1;
              return run;
            },
          },
          snapshot: () => ({ state: { counter: run } }),
        }),
      },
    ),
    (error) =>
      error instanceof JourneyDeterminismError &&
      /snapshots\.after\.state\.counter/.test(error.message),
  );
});
