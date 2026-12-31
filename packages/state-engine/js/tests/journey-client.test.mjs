import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDefinition, loadDefinition } from "../src/definition.js";
import { createRuntime } from "../src/runtime.js";
import { createStrategies, playerStrategies } from "../src/strategies.js";
import { FakeClock } from "../../test-harness/js/fake-clock.js";
import { FakeTransport } from "../../test-harness/js/fake-transport.js";
import { RecordingObserver } from "../../test-harness/js/recording-observer.js";
import {
  createClientSnapshot,
  loadScenarios,
  runScenarioRepeated,
} from "../../test-harness/js/journey-harness.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const SCENARIOS_DIR = path.join(MODULE_ROOT, "test-harness", "scenarios");
const JOURNEYS = ["J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8", "J9", "J10", "J11"];
const REPETITIONS = 5;

const definition = loadDefinition(path.join(MODULE_ROOT, "contract"));
const playerRegistry = createStrategies(playerStrategies);

function createPrefetchDefinition() {
  return createDefinition({
    charts: [
      {
        id: "clientPrefetch",
        version: 1,
        initial: "playing",
        events: ["PREFETCH", "SEEK", "SEGMENT_READY", "DISPOSE"],
        channels: {
          prefetch: { keyFrom: "payload.segment" },
          seek: { keyFrom: "payload.position" },
        },
        states: {
          playing: {},
          seeking: {
            exit: [{ op: "cancel", channel: "seek", args: {} }],
          },
        },
        transitions: [
          {
            from: "playing",
            event: "PREFETCH",
            target: "playing",
            effects: [
              { op: "cancel", channel: "prefetch", key: "prefetch", args: {} },
              { op: "prefetch-segment", channel: "prefetch", args: {} },
            ],
          },
          {
            from: "playing",
            event: "SEEK",
            target: "seeking",
            startsEpoch: true,
            effects: [
              { op: "cancel", channel: "seek", args: {} },
              { op: "send-seek-demand", channel: "seek", args: {} },
              { op: "cancel", channel: "prefetch", key: "prefetch", args: {} },
            ],
          },
          {
            from: "seeking",
            event: "SEEK",
            target: "seeking",
            startsEpoch: true,
            effects: [
              { op: "cancel", channel: "seek", args: {} },
              { op: "send-seek-demand", channel: "seek", args: {} },
              { op: "cancel", channel: "prefetch", key: "prefetch", args: {} },
            ],
          },
          { from: "seeking", event: "SEGMENT_READY", target: "playing" },
          { from: "playing", event: "DISPOSE", target: "playing" },
          { from: "seeking", event: "DISPOSE", target: "playing" },
        ],
      },
    ],
  });
}

const prefetchDefinition = createPrefetchDefinition();
const prefetchRegistry = createStrategies({
  playing: {
    view: (state) => ({
      state: state.value,
      status: "playing",
      spinner: false,
      controls: true,
    }),
    intents: {
      seek: (payload) => ({ type: "SEEK", payload: payload ?? {} }),
      prefetch: (payload) => ({ type: "PREFETCH", payload: payload ?? {} }),
    },
  },
  seeking: {
    view: (state) => ({
      state: state.value,
      status: "seeking",
      spinner: true,
      controls: true,
    }),
    intents: {
      seek: (payload) => ({ type: "SEEK", payload: payload ?? {} }),
    },
  },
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
  const usesPrefetchChart =
    Array.isArray(scenario.tags) && scenario.tags.includes("prefetch-chart");
  const chartId = usesPrefetchChart ? "clientPrefetch" : "clientPlayer";
  const chartDefinition = usesPrefetchChart ? prefetchDefinition : definition;
  const registry = usesPrefetchChart ? prefetchRegistry : playerRegistry;
  const transport = new FakeTransport();
  const observer = new RecordingObserver();
  const runtime = createRuntime({
    definition: chartDefinition,
    chartId,
    transport,
    observer,
    clock,
    id: scenario.id,
  });
  const drag = { moves: 0, preview: null, commits: 0 };
  let disposed = false;

  function snapshot() {
    const base = createClientSnapshot({ runtime, transport, observer, clock });
    const selectCalls = (channel) =>
      transport.calls
        .filter((call) => call.effect.channel === channel)
        .map(callSummary);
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
      view: registry.render(base.state),
      drag: { ...drag },
      seek_requests: selectCalls("seek"),
      prefetch_requests: selectCalls("prefetch"),
      pending_effects: pendingEffects,
      disposed,
    };
  }

  return {
    actions: {
      dispatch: (_ctx, args) => runtime.dispatch(args.event),
      respond: (_ctx, args) => transport.respond(args.index, args.event),
      fail: (_ctx, args) =>
        transport.fail(args.index, new Error(args.message ?? "transport failure")),
      disposeRuntime: () => {
        disposed = true;
        runtime.dispose();
        return { tokens: runtime.activeChannels() };
      },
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
    dispose: () => runtime.dispose(),
  };
}

const scenarios = loadScenarios(SCENARIOS_DIR, { prefix: "client-" });

test("client journey scenarios cover J1-J11 with before/during/after and positive/negative rules", () => {
  assert.ok(scenarios.length >= JOURNEYS.length);
  assert.equal(new Set(scenarios.map((scenario) => scenario.id)).size, scenarios.length);
  const covered = new Set();
  for (const scenario of scenarios) {
    assert.equal(scenario.side, "client", scenario.id);
    assert.ok(JOURNEYS.includes(scenario.journey), `${scenario.id} has a journey`);
    covered.add(scenario.journey);
    for (const phase of ["before", "during", "after"]) {
      assert.equal(
        typeof scenario.expect[phase],
        "object",
        `${scenario.id} must measure ${phase}`,
      );
      assert.notEqual(scenario.expect[phase], null);
    }
    assert.ok(
      Array.isArray(scenario.expect.positive) && scenario.expect.positive.length > 0,
      `${scenario.id} needs positive rules`,
    );
    assert.ok(
      Array.isArray(scenario.expect.negative) && scenario.expect.negative.length > 0,
      `${scenario.id} needs negative rules`,
    );
    const hasDuringCheckpoint = scenario.steps.some(
      (step) =>
        (step.action === "checkpoint" || step.action === "snapshot") &&
        (step.args?.label ?? step.args?.name ?? step.args?.phase ?? "during") ===
          "during",
    );
    assert.ok(hasDuringCheckpoint, `${scenario.id} needs a during checkpoint`);
  }
  assert.deepEqual(Array.from(covered).sort(), [...JOURNEYS].sort());
});

for (const scenario of scenarios) {
  test(`client journey ${scenario.journey} ${scenario.id} is deterministic across ${REPETITIONS} runs`, async () => {
    let disposeAudit = null;
    const build = (options) => {
      const env = buildClientJourney(options);
      const originalDispose = env.dispose;
      env.dispose = () => {
        originalDispose();
        disposeAudit = env.snapshot();
      };
      return env;
    };
    const repeated = await runScenarioRepeated(scenario, {
      build,
      runs: REPETITIONS,
    });
    assert.equal(repeated.runs, REPETITIONS);
    assert.equal(repeated.results.length, REPETITIONS);
    for (let index = 1; index < repeated.results.length; index += 1) {
      assert.deepEqual(repeated.results[index], repeated.results[0]);
    }
    assert.ok(disposeAudit, `${scenario.id} dispose audit captured`);
    assert.deepEqual(disposeAudit.tokens, [], `${scenario.id} leaves no active tokens`);
    assert.equal(disposeAudit.observer.length, 0, `${scenario.id} leaves observer clean`);
    assert.equal(disposeAudit.events.length, 0, `${scenario.id} leaves no observer events`);
    assert.equal(
      disposeAudit.clock.pending,
      0,
      `${scenario.id} leaves no pending timers`,
    );
    assert.equal(
      disposeAudit.pending_effects.every((effect) => effect.op === "stop-session"),
      true,
      `${scenario.id} only allows the dispose stop-session cleanup request`,
    );
    assert.equal(
      disposeAudit.workers.pending,
      disposeAudit.pending_effects.length,
      `${scenario.id} active workers match pending effects after dispose`,
    );

    if (scenario.id === "client-j7-pause-resume") {
      const paused = repeated.snapshots.during;
      const rejectedPause = repeated.snapshots.rejected_pause;
      const rejectedPlay = repeated.snapshots.rejected_play;
      assert.equal(paused.state.value, "ready.paused");
      assert.equal(rejectedPause.state.value, "ready.paused");
      assert.deepEqual(rejectedPause.events, paused.events);
      assert.equal(rejectedPause.observer.length, paused.observer.length);
      assert.equal(rejectedPause.effects.length, paused.effects.length);
      assert.equal(rejectedPause.view.status, "paused");
      assert.equal(rejectedPlay.state.value, "ready.playing");
      assert.deepEqual(rejectedPlay.events, ["LOAD", "MANIFEST_READY", "PAUSE", "PLAY"]);
      assert.equal(rejectedPlay.observer.length, 4);
      assert.equal(rejectedPlay.effects.length, 4);
      assert.equal(rejectedPlay.view.status, "playing");
    }

    if (scenario.id === "client-j8-transient-retry") {
      const retry = repeated.snapshots.retry;
      assert.equal(retry.state.value, "stalled");
      assert.deepEqual(retry.events, ["LOAD", "MANIFEST_READY", "FAILED", "FAILED"]);
      assert.equal(retry.observer.length, 4);
      assert.equal(retry.effects.length, 7);
      assert.equal(retry.effects[5].aborted, true);
      assert.equal(retry.effects[6].op, "start-load");
      assert.equal(retry.effects[6].aborted, false);
      assert.deepEqual(retry.tokens, ["manifest", "playback"]);
    }

    if (scenario.id === "client-j11-prefetch-preempted") {
      const during = repeated.snapshots.during;
      const stale = repeated.snapshots.stale_prefetch;
      assert.equal(during.state.value, "seeking");
      assert.deepEqual(stale.state, during.state);
      assert.deepEqual(stale.events, during.events);
      assert.equal(stale.observer.length, during.observer.length);
      assert.equal(stale.effects.length, during.effects.length);
      assert.deepEqual(stale.tokens, ["seek"]);
      assert.equal(stale.prefetch_requests[0].aborted, true);
      assert.equal(stale.prefetch_requests[0].settled, true);
      assert.equal(stale.view.status, "seeking");
    }
  });
}

test("ENDED cancels all active channels and clears observer subscriptions without disposing the runtime", async () => {
  const transport = new FakeTransport();
  const observer = new RecordingObserver();
  const clock = new FakeClock();
  const runtime = createRuntime({
    definition,
    chartId: "clientPlayer",
    transport,
    observer,
    clock,
    id: "ended-cleanup",
  });
  const seenBefore = [];
  const seenAfter = [];
  runtime.subscribe((entry) => seenBefore.push(entry.event.type));

  runtime.dispatch({ type: "LOAD" });
  transport.respond(0, { type: "MANIFEST_READY", epochId: 1 });
  for (let index = 0; index < 16; index += 1) await Promise.resolve();
  runtime.dispatch({ type: "SEEK", payload: { position: 25 } });
  assert.equal(runtime.getState().value, "seeking.requesting");
  assert.deepEqual(runtime.activeChannels(), ["manifest", "playback", "seek"]);

  runtime.dispatch({ type: "ENDED", payload: { position: 25 } });

  assert.equal(runtime.getState().value, "ended");
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(observer.size, 0);
  assert.deepEqual(seenBefore, ["LOAD", "MANIFEST_READY", "SEEK", "ENDED"]);
  assert.equal(clock.pending(), 0);
  assert.equal(transport.calls[0].deferred.settled, true);
  assert.equal(transport.calls[0].context.signal.aborted, false);
  assert.equal(transport.pending().length, 6);
  for (const call of transport.pending()) {
    assert.equal(call.context.signal.aborted, true);
  }

  // Subscriptions were cleared: the old listener gets nothing after LOAD, while
  // a fresh subscription works and the runtime is not disposed.
  runtime.dispatch({ type: "LOAD" });
  assert.equal(runtime.getState().value, "loading.manifest");
  assert.deepEqual(seenBefore, ["LOAD", "MANIFEST_READY", "SEEK", "ENDED"]);
  const turnsBefore = transport.calls.length;
  const unsubscribe = runtime.subscribe((entry) => seenAfter.push(entry.event.type));
  transport.respond(turnsBefore - 2, { type: "MANIFEST_READY", epochId: 3 });
  for (let index = 0; index < 16; index += 1) await Promise.resolve();
  assert.equal(runtime.getState().value, "ready.playing");
  assert.deepEqual(seenBefore, ["LOAD", "MANIFEST_READY", "SEEK", "ENDED"]);
  assert.deepEqual(seenAfter, ["MANIFEST_READY"]);
  unsubscribe();
  runtime.dispose();
});
