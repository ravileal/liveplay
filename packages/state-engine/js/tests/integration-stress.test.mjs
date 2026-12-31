import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { createDefinition, loadDefinition } from "../src/definition.js";
import { createObserver } from "../src/observer.js";
import { createRuntime } from "../src/runtime.js";
import { createStrategies, playerStrategies } from "../src/strategies.js";
import { FakeClock } from "../../test-harness/js/fake-clock.js";
import { FakeTransport } from "../../test-harness/js/fake-transport.js";
import { RecordingObserver } from "../../test-harness/js/recording-observer.js";
import {
  createClientSnapshot,
  loadScenarios,
  runScenario,
} from "../../test-harness/js/journey-harness.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const SCENARIOS_DIR = path.join(MODULE_ROOT, "test-harness", "scenarios");
const definition = loadDefinition(path.join(MODULE_ROOT, "contract"));
const playerRegistry = createStrategies(playerStrategies);

const SEEK_BURSTS = 2;
const SEEKS_PER_BURST = 500;
const TOTAL_SEEKS = SEEK_BURSTS * SEEKS_PER_BURST;
const JOURNEY_REPETITIONS = 20;
const TIME_LIMIT_MS = 10000;

function flushMicrotasks() {
  return (async () => {
    for (let index = 0; index < 16; index += 1) {
      await Promise.resolve();
    }
  })();
}

function createStressSeekerDefinition() {
  return createDefinition({
    charts: [
      {
        id: "stressSeeker",
        version: 1,
        initial: "ready",
        events: ["SEEK", "DONE", "DISPOSE"],
        channels: { seek: { keyFrom: "payload.position" } },
        guards: { hasPosition: { op: "exists", path: "payload.position" } },
        states: { ready: {}, seeking: {}, finished: {} },
        transitions: [
          {
            from: "ready",
            event: "SEEK",
            guard: "hasPosition",
            target: "seeking",
            startsEpoch: true,
            effects: [
              { op: "cancel", channel: "seek", args: {} },
              { op: "send-seek-demand", channel: "seek", args: {} },
            ],
          },
          {
            from: "seeking",
            event: "SEEK",
            guard: "hasPosition",
            target: "seeking",
            startsEpoch: true,
            effects: [
              { op: "cancel", channel: "seek", args: {} },
              { op: "send-seek-demand", channel: "seek", args: {} },
            ],
          },
          { from: "seeking", event: "DONE", target: "ready" },
          { from: "ready", event: "DISPOSE", target: "ready" },
          { from: "seeking", event: "DISPOSE", target: "ready" },
          { from: "finished", event: "DISPOSE", target: "ready" },
        ],
      },
    ],
  });
}

function runtimeReport({ runtime, transport, observer, clock, initialObserverSize }) {
  const pendingCalls = transport.pending();
  const liveWorkers = pendingCalls.filter(
    (call) => call.context?.signal?.aborted !== true,
  ).length;
  return {
    state: runtime.getState(),
    activeChannels: runtime.activeChannels(),
    observerSize: observer.size,
    initialObserverSize,
    clockPending: clock.pending(),
    pendingCalls: pendingCalls.length,
    liveWorkers,
  };
}

function assertQuiescent(report, label) {
  assert.deepEqual(
    report.activeChannels,
    [],
    `${label}: active channels must be zero`,
  );
  assert.equal(
    report.observerSize,
    report.initialObserverSize,
    `${label}: observer size must equal initial`,
  );
  assert.equal(report.clockPending, 0, `${label}: no pending timers`);
  assert.equal(report.liveWorkers, 0, `${label}: no live workers`);
  assert.equal(report.pendingCalls, 0, `${label}: no pending transport calls`);
}

test("runtime seek storm of 1000 requests leaks no channel, observer, timer or worker", async () => {
  const stressDefinition = createStressSeekerDefinition();
  const transport = new FakeTransport();
  const clock = new FakeClock();
  const observer = createObserver();
  const runtime = createRuntime({
    definition: stressDefinition,
    chartId: "stressSeeker",
    transport,
    observer,
    clock,
    id: "stress-seeker",
  });
  const entries = [];
  const unsubscribeFirst = runtime.subscribe((entry) => entries.push(entry));
  const unsubscribeSecond = runtime.subscribe(() => {});
  const initialObserverSize = observer.size;

  // BEFORE: ready state, one subscription pair, zero channels/calls/timers/events.
  assert.equal(initialObserverSize, 2);
  assert.deepEqual(runtime.getState(), { value: "ready", context: {}, epochId: 0 });
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(transport.calls.length, 0);
  assert.equal(clock.pending(), 0);
  assert.equal(entries.length, 0);

  const started = performance.now();
  let expectedEpoch = 0;
  let totalDispatched = 0;

  for (let burst = 0; burst < SEEK_BURSTS; burst += 1) {
    const entriesBefore = entries.length;
    const callsBefore = transport.calls.length;
    const firstEpoch = expectedEpoch + 1;

    for (let index = 0; index < SEEKS_PER_BURST; index += 1) {
      expectedEpoch += 1;
      const position = burst * SEEKS_PER_BURST + index + 1;
      runtime.dispatch({ type: "SEEK", payload: { position } });
      totalDispatched += 1;
      if (index === 0) {
        // DURING: state is seeking, exactly one token in the channel, observers stable.
        assert.deepEqual(runtime.getState(), {
          value: "seeking",
          context: {},
          epochId: expectedEpoch,
        });
        assert.deepEqual(runtime.activeChannels(), ["seek"]);
        assert.equal(observer.size, initialObserverSize);
        assert.equal(clock.pending(), 0);
        const liveCalls = transport.calls
          .slice(callsBefore)
          .filter(
            (call) =>
              call.deferred.settled !== true &&
              call.context.signal.aborted !== true,
          );
        assert.equal(liveCalls.length, 1);
      }
    }

    // DURING end of burst: 500 calls issued, 499 aborted, only the last is live.
    const burstCalls = transport.calls.slice(callsBefore);
    assert.equal(burstCalls.length, SEEKS_PER_BURST);
    const liveDuring = burstCalls.filter(
      (call) =>
        call.deferred.settled !== true && call.context.signal.aborted !== true,
    );
    assert.equal(liveDuring.length, 1);
    assert.equal(
      liveDuring[0].effect.key,
      String(burst * SEEKS_PER_BURST + SEEKS_PER_BURST),
    );
    assert.equal(liveDuring[0].effect.epochId, expectedEpoch);
    assert.equal(
      burstCalls.filter((call) => call.context.signal.aborted === true).length,
      SEEKS_PER_BURST - 1,
    );
    assert.equal(observer.size, initialObserverSize);
    assert.equal(clock.pending(), 0);
    assert.equal(entries.length, entriesBefore + SEEKS_PER_BURST);

    // Final response lands; state is ready and the single channel token is released.
    assert.equal(
      transport.respond(liveDuring[0].index, {
        type: "DONE",
        epochId: expectedEpoch,
      }),
      true,
    );
    await flushMicrotasks();
    assert.deepEqual(runtime.getState(), {
      value: "ready",
      context: {},
      epochId: expectedEpoch,
    });
    assert.equal(entries.length, entriesBefore + SEEKS_PER_BURST + 1);
    assert.deepEqual(runtime.activeChannels(), []);
    assert.equal(observer.size, initialObserverSize);
    assert.equal(clock.pending(), 0);

    // Stale responses from cancelled requests resolve late and are rejected silently.
    for (const call of burstCalls) {
      if (call.index === liveDuring[0].index) continue;
      assert.equal(call.context.signal.aborted, true);
      assert.equal(
        transport.respond(call.index, { type: "DONE", epochId: firstEpoch }),
        true,
      );
    }
    await flushMicrotasks();

    // AFTER: quiescent and no observer/effect from stale responses.
    assert.equal(entries.length, entriesBefore + SEEKS_PER_BURST + 1);
    assert.deepEqual(runtime.getState(), {
      value: "ready",
      context: {},
      epochId: expectedEpoch,
    });
    const report = runtimeReport({
      runtime,
      transport,
      observer,
      clock,
      initialObserverSize,
    });
    assertQuiescent(report, `burst-${burst}`);
  }

  const elapsed = performance.now() - started;
  assert.equal(TOTAL_SEEKS, 1000);
  assert.equal(totalDispatched, TOTAL_SEEKS);
  assert.equal(runtime.getState().epochId, TOTAL_SEEKS);
  assert.equal(entries.length, TOTAL_SEEKS + SEEK_BURSTS);
  assert.ok(
    elapsed < TIME_LIMIT_MS,
    `runtime stress took ${elapsed.toFixed(1)}ms (limit ${TIME_LIMIT_MS}ms)`,
  );

  // Dispose drains the DISPOSE notification, clears subscriptions and leaves no leaks.
  const entriesAtDispose = entries.length;
  runtime.dispose();
  assert.equal(entries.length, entriesAtDispose + 1);
  assert.equal(entries.at(-1).event.type, "DISPOSE");
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(observer.size, 0);
  assert.equal(clock.pending(), 0);
  assert.equal(transport.pending().length, 0);
  runtime.dispatch({ type: "SEEK", payload: { position: 9999 } });
  assert.equal(entries.length, entriesAtDispose + 1);
  assert.equal(unsubscribeFirst(), false);
  assert.equal(unsubscribeSecond(), false);
  assert.throws(() => runtime.subscribe(() => {}), /disposed/);
});

test("leak guard rejects active channels, leaked subscribers, timers and live workers", async () => {
  const stressDefinition = createStressSeekerDefinition();
  const transport = new FakeTransport();
  const clock = new FakeClock();
  const observer = createObserver();
  const runtime = createRuntime({
    definition: stressDefinition,
    chartId: "stressSeeker",
    transport,
    observer,
    clock,
    id: "stress-leak-fixture",
  });
  const unsubscribe = runtime.subscribe(() => {});
  const initialObserverSize = observer.size;
  assert.equal(initialObserverSize, 1);

  runtime.dispatch({ type: "SEEK", payload: { position: 1 } });
  // Negative fixture: channel left active, response not settled, subscriber still live.
  const leaky = runtimeReport({
    runtime,
    transport,
    observer,
    clock,
    initialObserverSize,
  });
  assert.deepEqual(leaky.activeChannels, ["seek"]);
  assert.equal(leaky.liveWorkers, 1);
  assert.equal(leaky.observerSize, initialObserverSize);
  assert.throws(() => assertQuiescent(leaky, "leaky"), /active channels must be zero/);

  runtime.dispose();
  // Subscriber baseline mismatch is detected even when channels are already zero.
  const leakedSubscriber = runtimeReport({
    runtime,
    transport,
    observer,
    clock,
    initialObserverSize,
  });
  assert.deepEqual(leakedSubscriber.activeChannels, []);
  assert.equal(leakedSubscriber.observerSize, 0);
  assert.equal(unsubscribe(), false);
  assert.throws(
    () => assertQuiescent(leakedSubscriber, "leaked-subscriber"),
    /observer size must equal initial/,
  );

  const base = {
    state: { value: "ready", context: {}, epochId: 0 },
    activeChannels: [],
    observerSize: 1,
    initialObserverSize: 1,
    clockPending: 0,
    pendingCalls: 0,
    liveWorkers: 0,
  };
  assert.throws(
    () => assertQuiescent({ ...base, clockPending: 1 }, "timer-leak"),
    /no pending timers/,
  );
  assert.throws(
    () => assertQuiescent({ ...base, liveWorkers: 1, pendingCalls: 1 }, "worker-leak"),
    /no live workers/,
  );
  assert.throws(
    () => assertQuiescent({ ...base, pendingCalls: 1 }, "pending-call-leak"),
    /no pending transport calls/,
  );
  assertQuiescent(base, "clean");
});

function callSummary(call) {
  return {
    index: call.index,
    op: call.effect.op,
    channel: call.effect.channel,
    key: call.effect.key,
    epochId: call.effect.epochId,
    aborted: call.context?.signal?.aborted === true,
    settled: call.deferred?.settled === true,
  };
}

function buildClientJourney({ scenario, clock }) {
  const transport = new FakeTransport();
  const observer = new RecordingObserver();
  const runtime = createRuntime({
    definition,
    chartId: "clientPlayer",
    transport,
    observer,
    clock,
    id: scenario.id,
  });
  const drag = { moves: 0, preview: null, commits: 0 };
  let disposed = false;
  let disposeAudit = null;

  function snapshot() {
    const base = createClientSnapshot({ runtime, transport, observer, clock });
    const pendingEffects = transport.calls
      .filter(
        (call) =>
          call.deferred.settled !== true &&
          call.context?.signal?.aborted !== true,
      )
      .map((call) => ({
        channel: call.effect.channel,
        key: call.effect.key,
        epochId: call.effect.epochId,
        op: call.effect.op,
      }));
    return {
      ...base,
      events: observer.entries.map((entry) => entry.event.type),
      view: playerRegistry.render(base.state),
      drag: { ...drag },
      seek_requests: transport.calls
        .filter((call) => call.effect.channel === "seek")
        .map(callSummary),
      pending_effects: pendingEffects,
      disposed,
    };
  }

  return {
    actions: {
      dispatch: (_ctx, args) => runtime.dispatch(args.event),
      respond: (_ctx, args) => transport.respond(args.index, args.event),
      dragMove: (_ctx, args) => {
        drag.moves += 1;
        drag.preview = args.position;
        return { moves: drag.moves, preview: drag.preview };
      },
      dragCommit: () => {
        if (drag.preview === null) {
          throw new Error("dragCommit requires a prior dragMove");
        }
        drag.commits += 1;
        return runtime.dispatch({
          type: "SEEK",
          payload: { position: drag.preview },
        });
      },
    },
    snapshot,
    audit: () => disposeAudit,
    dispose: () => {
      runtime.dispose();
      disposed = true;
      const pendingAndLive = transport.calls.filter(
        (call) =>
          call.deferred.settled !== true &&
          call.context?.signal?.aborted !== true,
      );
      const liveCalls = pendingAndLive.filter(
        (call) => call.effect.op !== "stop-session",
      );
      disposeAudit = {
        activeChannels: runtime.activeChannels(),
        observerSize: observer.size,
        clockPending: clock.pending(),
        liveWorkers: liveCalls.length,
        cleanupOps: pendingAndLive
          .filter((call) => call.effect.op === "stop-session")
          .map((call) => call.effect.op),
      };
    },
  };
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const output = {};
    for (const key of Object.keys(value).sort()) {
      output[key] = canonicalize(value[key]);
    }
    return output;
  }
  return value;
}

function hashJson(value) {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex");
}

const clientScenarios = loadScenarios(SCENARIOS_DIR, { prefix: "client-" }).filter(
  (scenario) => scenario.journey === "J4" || scenario.journey === "J5",
);

test("client journeys J4 and J5 repeat 20 times with identical snapshot hashes and clean disposal", async () => {
  assert.deepEqual(
    clientScenarios.map((scenario) => scenario.journey).sort(),
    ["J4", "J5"],
  );
  const started = performance.now();
  for (const scenario of clientScenarios) {
    const hashes = [];
    const results = [];
    const audits = [];
    const build = (options) => {
      const env = buildClientJourney(options);
      const originalDispose = env.dispose;
      env.dispose = () => {
        originalDispose();
        audits.push(env.audit());
      };
      return env;
    };
    for (let run = 0; run < JOURNEY_REPETITIONS; run += 1) {
      const result = await runScenario(scenario, { build });
      results.push(result);
      hashes.push(hashJson(result.snapshots));
    }
    assert.equal(hashes.length, JOURNEY_REPETITIONS);
    assert.equal(
      new Set(hashes).size,
      1,
      `${scenario.id}: snapshot hashes must match across 20 runs`,
    );
    assert.match(hashes[0], /^[0-9a-f]{64}$/);
    for (const result of results.slice(1)) {
      assert.deepEqual(result, results[0], `${scenario.id}: results deterministic`);
    }
    assert.equal(audits.length, JOURNEY_REPETITIONS);
    assert.equal(
      new Set(audits.map(hashJson)).size,
      1,
      `${scenario.id}: disposal audits must match across 20 runs`,
    );
    for (const audit of audits) {
      const { cleanupOps, ...rest } = audit;
      assert.deepEqual(
        rest,
        {
          activeChannels: [],
          observerSize: 0,
          clockPending: 0,
          liveWorkers: 0,
        },
        `${scenario.id}: disposal must leave no leaks`,
      );
      assert.equal(
        cleanupOps.every((op) => op === "stop-session"),
        true,
        `${scenario.id}: only stop-session cleanup may remain pending`,
      );
    }
  }
  const elapsed = performance.now() - started;
  assert.ok(
    elapsed < TIME_LIMIT_MS,
    `journey repetition took ${elapsed.toFixed(1)}ms (limit ${TIME_LIMIT_MS}ms)`,
  );
});
