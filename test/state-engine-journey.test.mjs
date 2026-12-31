/*
 * Player UI client journeys J1–J11 through the state-engine adapter (Task 6.1).
 *
 * The scenarios are the module's canonical client journeys, driven against the
 * player adapter (real runtime/reducer/strategies + FakeTransport/FakeClock/
 * RecordingObserver). Every scenario measures before/during/after with
 * positive and negative rules, repeats 5x, and audits post-dispose for tokens,
 * observer entries, timers and pending workers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createStateEngineAdapter } from '../packages/player-ui/src/state-engine-adapter.js';
import { createDefinition } from '../packages/state-engine/js/src/definition.js';
import { createStrategies } from '../packages/state-engine/js/src/strategies.js';
import { FakeClock } from '../packages/state-engine/test-harness/js/fake-clock.js';
import { FakeTransport } from '../packages/state-engine/test-harness/js/fake-transport.js';
import { RecordingObserver } from '../packages/state-engine/test-harness/js/recording-observer.js';
import {
  createClientSnapshot,
  loadScenarios,
  runScenarioRepeated,
} from '../packages/state-engine/test-harness/js/journey-harness.js';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, '../packages/state-engine');
const SCENARIOS_DIR = path.join(MODULE_ROOT, 'test-harness', 'scenarios');
const JOURNEYS = ['J1', 'J2', 'J3', 'J4', 'J5', 'J6', 'J7', 'J8', 'J9', 'J10', 'J11'];
const REPETITIONS = 5;

function createPrefetchDefinition() {
  return createDefinition({
    charts: [
      {
        id: 'clientPrefetch',
        version: 1,
        initial: 'playing',
        events: ['PREFETCH', 'SEEK', 'SEGMENT_READY', 'DISPOSE'],
        channels: {
          prefetch: { keyFrom: 'payload.segment' },
          seek: { keyFrom: 'payload.position' },
        },
        states: {
          playing: {},
          seeking: {
            exit: [{ op: 'cancel', channel: 'seek', args: {} }],
          },
        },
        transitions: [
          {
            from: 'playing',
            event: 'PREFETCH',
            target: 'playing',
            effects: [
              { op: 'cancel', channel: 'prefetch', key: 'prefetch', args: {} },
              { op: 'prefetch-segment', channel: 'prefetch', args: {} },
            ],
          },
          {
            from: 'playing',
            event: 'SEEK',
            target: 'seeking',
            startsEpoch: true,
            effects: [
              { op: 'cancel', channel: 'seek', args: {} },
              { op: 'send-seek-demand', channel: 'seek', args: {} },
              { op: 'cancel', channel: 'prefetch', key: 'prefetch', args: {} },
            ],
          },
          {
            from: 'seeking',
            event: 'SEEK',
            target: 'seeking',
            startsEpoch: true,
            effects: [
              { op: 'cancel', channel: 'seek', args: {} },
              { op: 'send-seek-demand', channel: 'seek', args: {} },
              { op: 'cancel', channel: 'prefetch', key: 'prefetch', args: {} },
            ],
          },
          { from: 'seeking', event: 'SEGMENT_READY', target: 'playing' },
          { from: 'playing', event: 'DISPOSE', target: 'playing' },
          { from: 'seeking', event: 'DISPOSE', target: 'playing' },
        ],
      },
    ],
  });
}

const prefetchDefinition = createPrefetchDefinition();
const prefetchStrategies = createStrategies({
  playing: {
    view: (state) => ({
      state: state.value,
      status: 'playing',
      spinner: false,
      controls: true,
    }),
    intents: {
      seek: (payload) => ({ type: 'SEEK', payload: payload ?? {} }),
      prefetch: (payload) => ({ type: 'PREFETCH', payload: payload ?? {} }),
    },
  },
  seeking: {
    view: (state) => ({
      state: state.value,
      status: 'seeking',
      spinner: true,
      controls: true,
    }),
    intents: {
      seek: (payload) => ({ type: 'SEEK', payload: payload ?? {} }),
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

function buildPlayerJourney({ scenario, clock }) {
  const usesPrefetchChart =
    Array.isArray(scenario.tags) && scenario.tags.includes('prefetch-chart');
  const transport = new FakeTransport();
  const observer = new RecordingObserver();
  const adapter = createStateEngineAdapter({
    transport,
    observer,
    clock,
    id: scenario.id,
    ...(usesPrefetchChart
      ? {
          definition: prefetchDefinition,
          chartId: 'clientPrefetch',
          strategies: prefetchStrategies,
        }
      : {}),
  });
  const drag = { moves: 0, preview: null, commits: 0 };
  let disposed = false;

  function snapshot() {
    const base = createClientSnapshot({
      runtime: adapter.runtime,
      transport,
      observer,
      clock,
    });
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
    const view = adapter.view();
    return {
      ...base,
      events: observer.entries.map((entry) => entry.event.type),
      view,
      chrome: adapter.chromeView(),
      loading: adapter.loadingView(),
      seek: adapter.seekView(),
      intents: adapter.intents(),
      drag: { ...drag },
      seek_requests: selectCalls('seek'),
      prefetch_requests: selectCalls('prefetch'),
      pending_effects: pendingEffects,
      disposed,
    };
  }

  return {
    actions: {
      dispatch: (_ctx, args) => adapter.dispatch(args.event),
      respond: (_ctx, args) => transport.respond(args.index, args.event),
      fail: (_ctx, args) =>
        transport.fail(args.index, new Error(args.message ?? 'transport failure')),
      disposeRuntime: () => {
        disposed = true;
        adapter.dispose();
        return { tokens: adapter.activeChannels() };
      },
      dragMove: (_ctx, args) => {
        drag.moves += 1;
        drag.preview = args.position;
        return { moves: drag.moves, preview: drag.preview };
      },
      dragCommit: () => {
        if (drag.preview === null) {
          throw new Error('dragCommit requires a prior dragMove');
        }
        drag.commits += 1;
        return adapter.dispatch({
          type: 'SEEK',
          payload: { position: drag.preview },
        });
      },
    },
    snapshot,
    dispose: () => adapter.dispose(),
  };
}

const scenarios = loadScenarios(SCENARIOS_DIR, { prefix: 'client-' });

test('player adapter journeys cover J1–J11 with before/during/after and positive/negative rules', () => {
  assert.ok(scenarios.length >= JOURNEYS.length);
  assert.equal(new Set(scenarios.map((scenario) => scenario.id)).size, scenarios.length);
  const covered = new Set();
  for (const scenario of scenarios) {
    assert.equal(scenario.side, 'client', scenario.id);
    assert.ok(JOURNEYS.includes(scenario.journey), `${scenario.id} has a journey`);
    covered.add(scenario.journey);
    for (const phase of ['before', 'during', 'after']) {
      assert.equal(typeof scenario.expect[phase], 'object', `${scenario.id} must measure ${phase}`);
      assert.notEqual(scenario.expect[phase], null);
    }
    assert.ok(Array.isArray(scenario.expect.positive) && scenario.expect.positive.length > 0);
    assert.ok(Array.isArray(scenario.expect.negative) && scenario.expect.negative.length > 0);
    const hasDuring = scenario.steps.some(
      (step) =>
        (step.action === 'checkpoint' || step.action === 'snapshot') &&
        (step.args?.label ?? step.args?.name ?? step.args?.phase ?? 'during') === 'during',
    );
    assert.ok(hasDuring, `${scenario.id} needs a during checkpoint`);
  }
  assert.deepEqual(Array.from(covered).sort(), [...JOURNEYS].sort());
});

for (const scenario of scenarios) {
  test(`player adapter journey ${scenario.journey} ${scenario.id} is deterministic across ${REPETITIONS} runs`, async () => {
    let disposeAudit = null;
    const build = (options) => {
      const env = buildPlayerJourney(options);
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

    // Strategy-derived surface is coherent at every measured checkpoint.
    for (const [phase, snap] of Object.entries(repeated.snapshots)) {
      assert.deepEqual(snap.chrome, snap.view, `${scenario.id} ${phase}: chrome view`);
      assert.equal(snap.loading.visible, snap.view.spinner, `${scenario.id} ${phase}: loading`);
      assert.equal(snap.loading.spinner, snap.view.spinner, `${scenario.id} ${phase}: loader spin`);
      assert.equal(snap.seek.canSeek, snap.view.canSeek === true, `${scenario.id} ${phase}: seek gate`);
      assert.equal(
        snap.seek.pending,
        snap.view.status === 'seeking' || snap.view.status === 'waiting',
        `${scenario.id} ${phase}: seek pending`,
      );
      assert.ok(Array.isArray(snap.intents) && snap.intents.length > 0);
    }

    assert.ok(disposeAudit, `${scenario.id} dispose audit captured`);
    assert.deepEqual(disposeAudit.tokens, [], `${scenario.id} leaves no active tokens`);
    assert.equal(disposeAudit.observer.length, 0, `${scenario.id} leaves observer clean`);
    assert.equal(disposeAudit.events.length, 0, `${scenario.id} leaves no observer events`);
    assert.equal(disposeAudit.clock.pending, 0, `${scenario.id} leaves no pending timers`);
    assert.equal(
      disposeAudit.pending_effects.every((effect) => effect.op === 'stop-session'),
      true,
      `${scenario.id} only allows the dispose stop-session cleanup request`,
    );
    assert.equal(
      disposeAudit.workers.pending,
      disposeAudit.pending_effects.length,
      `${scenario.id} active workers match pending effects after dispose`,
    );
    assert.equal(disposeAudit.seek.pending, false, `${scenario.id} dispose clears seek view`);
    assert.equal(disposeAudit.loading.visible, false, `${scenario.id} dispose clears loading view`);

    if (scenario.id === 'client-j7-pause-resume') {
      const paused = repeated.snapshots.during;
      const rejectedPause = repeated.snapshots.rejected_pause;
      const rejectedPlay = repeated.snapshots.rejected_play;
      assert.equal(paused.state.value, 'ready.paused');
      assert.equal(rejectedPause.state.value, 'ready.paused');
      assert.deepEqual(rejectedPause.events, paused.events);
      assert.equal(rejectedPause.observer.length, paused.observer.length);
      assert.equal(rejectedPause.effects.length, paused.effects.length);
      assert.equal(rejectedPause.view.status, 'paused');
      assert.equal(rejectedPlay.state.value, 'ready.playing');
      assert.deepEqual(rejectedPlay.events, ['LOAD', 'MANIFEST_READY', 'PAUSE', 'PLAY']);
      assert.equal(rejectedPlay.observer.length, 4);
      assert.equal(rejectedPlay.effects.length, 4);
      assert.equal(rejectedPlay.view.status, 'playing');
    }

    if (scenario.id === 'client-j8-transient-retry') {
      const retry = repeated.snapshots.retry;
      assert.equal(retry.state.value, 'stalled');
      assert.deepEqual(retry.events, ['LOAD', 'MANIFEST_READY', 'FAILED', 'FAILED']);
      assert.equal(retry.observer.length, 4);
      assert.equal(retry.effects.length, 7);
      assert.equal(retry.effects[5].aborted, true);
      assert.equal(retry.effects[6].op, 'start-load');
      assert.equal(retry.effects[6].aborted, false);
      assert.deepEqual(retry.tokens, ['manifest', 'playback']);
    }

    if (scenario.id === 'client-j11-prefetch-preempted') {
      const during = repeated.snapshots.during;
      const stale = repeated.snapshots.stale_prefetch;
      assert.equal(during.state.value, 'seeking');
      assert.deepEqual(stale.state, during.state);
      assert.deepEqual(stale.events, during.events);
      assert.equal(stale.observer.length, during.observer.length);
      assert.equal(stale.effects.length, during.effects.length);
      assert.deepEqual(stale.tokens, ['seek']);
      assert.equal(stale.prefetch_requests[0].aborted, true);
      assert.equal(stale.prefetch_requests[0].settled, true);
      assert.equal(stale.view.status, 'seeking');
    }
  });
}
