/*
 * Player UI state-engine adapter (Task 6.1).
 *
 * Covers the adapter contract before the flag-on integration is trusted:
 *   - every player chart event maps through the real runtime/reducer;
 *   - every chart effect reaches the injected player action once;
 *   - a seek crosses the transport once (one demand + startLoad via the
 *     executor), a burst drag commits once, stale answers change nothing;
 *   - dispose aborts active channels and calls stop-session exactly once;
 *   - stateEngine=false keeps the legacy player path untouched.
 *
 * No real sleeps: microtasks/deterministic fetch doubles only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

import { createDocument } from './dom-stub.mjs';
import { mount } from '../packages/player-ui/dist/player-ui.js';
import {
  createPlayerTransport,
  createStateEngineAdapter,
  getPlayerDefinition,
} from '../packages/player-ui/src/state-engine-adapter.js';
import { loadClientPlayerChart } from '../packages/player-ui/src/state-engine-chart.js';
import { FakeTransport } from '../packages/state-engine/test-harness/js/fake-transport.js';
import { FakeClock } from '../packages/state-engine/test-harness/js/fake-clock.js';
import { RecordingObserver } from '../packages/state-engine/test-harness/js/recording-observer.js';

const BASE = 'http://host:8498';
const TOKEN = 's3cret';
const TORRENT = { kind: 'torrent', hash: 'abc123def456', index: 0 };
const LOCAL = { kind: 'local', ref: 'bG9jYWwvbW92aWUubXA0' };
const TOTAL = 640;
const DIST_URL = new URL('../packages/player-ui/dist/player-ui.js', import.meta.url);
const CONTRACT_CHART_URL = new URL(
  '../packages/state-engine/contract/charts/client-player.json',
  import.meta.url,
);

async function flush(turns = 20) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function recordingActions() {
  const calls = [];
  const record = (name) => (effect, context) => {
    calls.push({ name, effect, context });
    return undefined;
  };
  const actions = {
    loadSource: record('loadSource'),
    startLoad: record('startLoad'),
    sendSeekDemand: record('sendSeekDemand'),
    refreshLoading: record('refreshLoading'),
    stopSession: record('stopSession'),
  };
  return { calls, actions };
}

function namesSince(calls, index) {
  return calls.slice(index).map((call) => call.name);
}

/* ------------------------------------------------------------ unit adapter */

test('adapter maps every player chart event and effect to player actions', async () => {
  const recorder = recordingActions();
  const observer = new RecordingObserver();
  const clock = new FakeClock(0);
  const adapter = createStateEngineAdapter({
    actions: recorder.actions,
    observer,
    clock,
    id: 'mapping',
  });

  // ANTES: idle, no action, no channel, idle strategy view.
  assert.deepEqual(adapter.getState(), { value: 'idle', context: {}, epochId: 0 });
  assert.deepEqual(adapter.activeChannels(), []);
  assert.equal(adapter.view().status, 'idle');
  assert.equal(adapter.view().controls, false);
  assert.equal(adapter.loadingView().visible, false);
  assert.equal(adapter.seekView().pending, false);
  assert.equal(recorder.calls.length, 0);

  let mark = recorder.calls.length;
  adapter.dispatch('LOAD');
  assert.deepEqual(adapter.getState(), { value: 'loading.manifest', context: {}, epochId: 1 });
  assert.equal(adapter.view().status, 'loading');
  assert.equal(adapter.view().spinner, true);
  assert.equal(adapter.view().controls, false);
  assert.equal(adapter.loadingView().visible, true);
  assert.deepEqual(namesSince(recorder.calls, mark), ['loadSource', 'refreshLoading']);
  assert.equal(recorder.calls[mark].effect.op, 'load-source');
  assert.equal(recorder.calls[mark].effect.channel, 'manifest');
  assert.equal(recorder.calls[mark].effect.key, 'manifest');
  assert.equal(recorder.calls[mark].context.signal.aborted, false);
  assert.equal(recorder.calls[mark + 1].effect.op, 'refresh-loading');
  assert.equal(recorder.calls[mark + 1].effect.args.visible, true);
  assert.equal(namesSince(recorder.calls, mark).includes('startLoad'), false);
  assert.equal(namesSince(recorder.calls, mark).includes('sendSeekDemand'), false);

  mark = recorder.calls.length;
  adapter.dispatch('MANIFEST_READY', { position: 0 }, 1);
  assert.equal(adapter.getState().value, 'ready.playing');
  assert.equal(adapter.view().status, 'playing');
  assert.equal(adapter.view().spinner, false);
  assert.equal(adapter.view().controls, true);
  assert.equal(adapter.view().canPause, true);
  assert.equal(adapter.view().canSeek, true);
  assert.deepEqual(namesSince(recorder.calls, mark), ['startLoad', 'refreshLoading']);
  assert.equal(recorder.calls[mark].effect.op, 'start-load');
  assert.equal(recorder.calls[mark + 1].effect.args.visible, false);
  assert.equal(namesSince(recorder.calls, mark).includes('sendSeekDemand'), false);

  adapter.dispatch('PAUSE');
  assert.equal(adapter.getState().value, 'ready.paused');
  assert.equal(adapter.view().status, 'paused');
  assert.equal(adapter.view().canPlay, true);
  assert.equal(adapter.view().canPause, false);
  adapter.dispatch('PLAY');
  assert.equal(adapter.getState().value, 'ready.playing');
  assert.equal(adapter.view().status, 'playing');

  mark = recorder.calls.length;
  adapter.dispatch('SEEK', { position: 60 });
  assert.deepEqual(adapter.getState(), { value: 'seeking.requesting', context: {}, epochId: 2 });
  assert.equal(adapter.view().status, 'seeking');
  assert.equal(adapter.view().spinner, true);
  assert.equal(adapter.seekView().pending, true);
  assert.equal(adapter.seekView().canSeek, true);
  assert.deepEqual(namesSince(recorder.calls, mark), ['sendSeekDemand', 'refreshLoading']);
  const demandCall = recorder.calls[mark];
  assert.equal(demandCall.effect.op, 'send-seek-demand');
  assert.equal(demandCall.effect.channel, 'seek');
  assert.equal(demandCall.effect.key, '60');
  assert.equal(demandCall.effect.epochId, 2);
  assert.equal(demandCall.context.signal.aborted, false);
  assert.equal(recorder.calls[mark + 1].effect.args.visible, true);
  assert.equal(namesSince(recorder.calls, mark).includes('startLoad'), false);

  mark = recorder.calls.length;
  adapter.dispatch('SEGMENT_PENDING', { position: 60 }, 2);
  assert.equal(adapter.getState().value, 'seeking.waiting');
  assert.equal(adapter.view().status, 'waiting');
  assert.equal(adapter.view().spinner, true);
  assert.equal(recorder.calls.length, mark, 'pending is a state transition without effects');

  mark = recorder.calls.length;
  adapter.dispatch('SEGMENT_READY', { position: 60 }, 2);
  assert.equal(adapter.getState().value, 'ready.playing');
  assert.equal(adapter.getState().epochId, 2);
  assert.deepEqual(namesSince(recorder.calls, mark), ['refreshLoading']);
  assert.equal(recorder.calls[mark].effect.args.visible, false);
  assert.equal(adapter.seekView().pending, false);
  assert.equal(adapter.view().spinner, false);

  adapter.dispatch('BUFFER_EMPTY');
  assert.equal(adapter.getState().value, 'stalled');
  assert.equal(adapter.view().status, 'stalled');
  assert.equal(adapter.view().spinner, true);
  assert.equal(adapter.loadingView().visible, true);

  adapter.dispatch('BUFFER_READY');
  assert.equal(adapter.getState().value, 'ready.playing');
  assert.equal(adapter.view().status, 'playing');

  mark = recorder.calls.length;
  adapter.dispatch('FAILED', { transient: true, position: 30 });
  assert.equal(adapter.getState().value, 'stalled');
  assert.deepEqual(namesSince(recorder.calls, mark), ['refreshLoading', 'startLoad']);
  assert.equal(recorder.calls[mark].effect.op, 'refresh-loading');
  assert.equal(recorder.calls[mark].effect.args.visible, true);
  assert.equal(recorder.calls[mark + 1].effect.op, 'start-load');
  assert.equal(recorder.calls[mark + 1].effect.channel, 'manifest');

  adapter.dispatch('BUFFER_READY');
  assert.equal(adapter.getState().value, 'ready.playing');

  mark = recorder.calls.length;
  adapter.dispatch('FAILED', { transient: false });
  assert.equal(adapter.getState().value, 'error');
  assert.equal(adapter.view().status, 'error');
  assert.equal(adapter.view().failed, true);
  assert.equal(adapter.view().canRetry, true);
  assert.deepEqual(namesSince(recorder.calls, mark), ['refreshLoading']);
  assert.equal(recorder.calls[mark].effect.args.visible, false);
  assert.equal(adapter.getState().value !== 'stalled', true);

  adapter.dispatch('LOAD');
  assert.equal(adapter.getState().value, 'loading.manifest');
  assert.equal(adapter.getState().epochId, 3);
  adapter.dispatch('MANIFEST_READY', { position: 0 }, 3);
  assert.equal(adapter.getState().value, 'ready.playing');

  // ENDED from ready cancels channels and clears observers, like the module.
  adapter.dispatch('ENDED', { position: 30 });
  assert.equal(adapter.getState().value, 'ended');
  assert.equal(adapter.view().status, 'ended');
  assert.equal(adapter.view().ended, true);
  assert.equal(observer.size, 0);
  await flush();
  assert.deepEqual(adapter.activeChannels(), []);

  // DISPOSE is covered in its own flow below (ENDED cleared this observer).
  const second = recordingActions();
  const secondObserver = new RecordingObserver();
  const secondAdapter = createStateEngineAdapter({
    actions: second.actions,
    observer: secondObserver,
    id: 'dispose-map',
  });
  secondAdapter.dispatch('LOAD');
  secondAdapter.dispatch('MANIFEST_READY', { position: 0 }, 1);
  const beforeDispose = second.calls.length;
  secondAdapter.dispatch('DISPOSE');
  assert.equal(secondAdapter.getState().value, 'idle');
  assert.equal(secondAdapter.getState().epochId, 1);
  assert.equal(secondAdapter.view().status, 'idle');
  assert.deepEqual(namesSince(second.calls, beforeDispose), ['stopSession']);
  assert.equal(second.calls[beforeDispose].effect.op, 'stop-session');
  assert.equal(second.calls[beforeDispose].effect.channel, 'session');
  assert.equal(second.calls[beforeDispose].effect.key, 'session');
  assert.equal(secondObserver.size, 3, 'dispatch(DISPOSE) maps the event without disposing the observer hub');
  await flush();
  assert.deepEqual(secondAdapter.activeChannels(), []);
});

test('createPlayerTransport maps effect ops to the existing player function names once', async () => {
  const calls = [];
  const pending = [];
  const transport = createPlayerTransport({
    loadSource(effect, context) {
      calls.push(['loadSource', effect.op, effect.key]);
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
        context.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    },
    startLoad(effect) { calls.push(['startLoad', effect.op, effect.key]); },
    sendSeekDemand(effect, context) {
      calls.push(['sendSeekDemand', effect.op, effect.key, context.signal.aborted]);
      return new Promise((resolve, reject) => {
        context.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    },
    refreshLoading(effect) { calls.push(['refreshLoading', effect.op, effect.args.visible]); },
    stopSession() { calls.push(['stopSession', 'stop-session', 'session']); },
  });
  const adapter = createStateEngineAdapter({ transport });
  adapter.dispatch('LOAD');
  assert.deepEqual(calls, [
    ['loadSource', 'load-source', 'manifest'],
    ['refreshLoading', 'refresh-loading', true],
  ]);
  await flush();
  assert.deepEqual(adapter.activeChannels(), ['manifest']); // local refresh-loading settles
  adapter.dispatch('MANIFEST_READY', { position: 0 }, 1);
  assert.deepEqual(calls.slice(2), [
    ['startLoad', 'start-load', 'manifest'],
    ['refreshLoading', 'refresh-loading', false],
  ]);
  adapter.dispatch('SEEK', { position: 25 });
  assert.deepEqual(calls.slice(4), [
    ['sendSeekDemand', 'send-seek-demand', '25', false],
    ['refreshLoading', 'refresh-loading', true],
  ]);
  assert.equal(calls.filter((c) => c[0] === 'sendSeekDemand').length, 1);
  await flush();
  assert.deepEqual(adapter.activeChannels(), ['seek']);
  adapter.dispose();
  assert.deepEqual(adapter.activeChannels(), []);
  assert.equal(calls.filter((c) => c[0] === 'stopSession').length, 1);
  for (const item of pending) {
    assert.equal(typeof item.reject, 'function');
  }
});

test('seek effect maps to exactly one demand + hls.startLoad; abort cancels the old target', async () => {
  const hls = {
    log: [],
    loadSource(url) { this.log.push(['loadSource', url]); },
    startLoad(position) { this.log.push(['startLoad', position]); },
    stopLoad() { this.log.push(['stopLoad']); },
  };
  let demands = 0;
  let cancelSeeks = 0;
  const pendingOnAbort = (signal, onAbort) =>
    new Promise((resolve, reject) => {
      const abort = () => {
        if (onAbort) onAbort();
        reject(new Error('aborted'));
      };
      if (signal.aborted) { abort(); return; }
      signal.addEventListener('abort', abort, { once: true });
    });
  const adapter = createStateEngineAdapter({
    id: 'fake-hls',
    actions: {
      loadSource(effect, context) {
        hls.loadSource('/hls/abc/0/master.m3u8');
        return pendingOnAbort(context.signal, () => hls.stopLoad());
      },
      startLoad(effect, context) {
        hls.startLoad();
        return pendingOnAbort(context.signal, () => hls.stopLoad());
      },
      sendSeekDemand(effect, context) {
        const position = Number(effect.key);
        hls.startLoad(position);
        demands += 1;
        return pendingOnAbort(context.signal, () => { cancelSeeks += 1; });
      },
      refreshLoading() {},
      stopSession() { hls.log.push(['stopSession']); },
    },
  });

  adapter.dispatch('LOAD');
  assert.deepEqual(hls.log, [['loadSource', '/hls/abc/0/master.m3u8']]);
  assert.equal(demands, 0, 'ANTES: no seek demand');
  adapter.dispatch('MANIFEST_READY', { position: 0 }, 1);
  assert.equal(adapter.getState().value, 'ready.playing');
  assert.deepEqual(hls.log.slice(-1), [['startLoad', undefined]]);

  const logMark = hls.log.length;
  adapter.dispatch('SEEK', { position: 300 });
  assert.equal(demands, 1, 'DURANTE: exactly one demand for the seek');
  assert.deepEqual(hls.log.slice(logMark), [['startLoad', 300]], 'one hls.startLoad at the target');
  assert.equal(adapter.getState().value, 'seeking.requesting');
  assert.equal(adapter.activeChannels().includes('seek'), true);

  adapter.dispatch('SEEK', { position: 40 });
  assert.equal(cancelSeeks, 1, 'the old seek target was cancelled on the new intent');
  assert.equal(demands, 2);
  assert.deepEqual(hls.log.slice(logMark), [
    ['startLoad', 300],
    ['startLoad', 40],
  ]);
  assert.equal(adapter.getState().epochId, 3);

  const stopsBefore = hls.log.filter((entry) => entry[0] === 'stopSession').length;
  adapter.dispose();
  assert.equal(cancelSeeks, 2, 'dispose aborts the active seek target');
  assert.equal(demands, 2, 'dispose sends no extra demand');
  assert.equal(adapter.activeChannels().length, 0);
  assert.equal(hls.log.filter((entry) => entry[0] === 'stopSession').length, stopsBefore + 1);
  await flush();
  assert.equal(demands, 2);
});

/* ------------------------------------------------------ fake transport flow */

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

test('a seek crosses the channel once, a stale answer changes neither state nor view, and the newest seek wins', async () => {
  const transport = new FakeTransport();
  const observer = new RecordingObserver();
  const clock = new FakeClock(0);
  const adapter = createStateEngineAdapter({ transport, observer, clock, id: 'stale' });

  // ANTES: no channel, no request, idle view.
  assert.deepEqual(adapter.getState(), { value: 'idle', context: {}, epochId: 0 });
  assert.deepEqual(adapter.activeChannels(), []);
  assert.equal(transport.calls.length, 0);

  adapter.dispatch('LOAD');
  assert.equal(transport.calls.length, 2);
  assert.deepEqual(adapter.activeChannels(), ['manifest', 'playback']);
  transport.respond(0, { type: 'MANIFEST_READY', epochId: 1 });
  await flush();
  assert.equal(adapter.getState().value, 'ready.playing');
  assert.equal(transport.calls.length, 4);
  assert.equal(transport.calls[0].deferred.settled, true, 'load-source request answered');

  adapter.dispatch('SEEK', { position: 10 });
  const firstSeek = transport.calls.find(
    (call) => call.effect.channel === 'seek' && call.effect.epochId === 2,
  );
  assert.ok(firstSeek, 'first seek request exists');
  assert.equal(callSummary(firstSeek).key, '10');
  assert.equal(firstSeek.context.signal.aborted, false);
  assert.equal(transport.calls.length, 6, 'exactly one seek demand + refresh-loading');
  assert.equal(adapter.getState().value, 'seeking.requesting');
  assert.equal(adapter.view().status, 'seeking');
  assert.equal(adapter.view().spinner, true);

  adapter.dispatch('SEEK', { position: 20 });
  const secondSeek = transport.calls.find(
    (call) => call.effect.channel === 'seek' && call.effect.epochId === 3,
  );
  assert.ok(secondSeek, 'second seek request exists');
  assert.equal(callSummary(firstSeek).aborted, true, 'new seek aborts the old channel');
  assert.equal(callSummary(firstSeek).settled, false);
  assert.equal(callSummary(secondSeek).key, '20');
  assert.equal(callSummary(secondSeek).aborted, false);
  assert.equal(adapter.getState().value, 'seeking.requesting');
  assert.equal(adapter.getState().epochId, 3);
  assert.deepEqual(adapter.activeChannels().includes('seek'), true);
  assert.equal(adapter.activeChannels().filter((c) => c === 'seek').length, 1);

  // DURANTE: stale answer (direct event with old epoch + old transport response).
  const stateBefore = adapter.getState();
  const viewBefore = adapter.view();
  const entriesBefore = observer.entries.length;
  const callsBefore = transport.calls.length;
  adapter.dispatch('SEGMENT_READY', { position: 10 }, 2);
  transport.respond(firstSeek.index, {
    type: 'SEGMENT_READY',
    epochId: 2,
    payload: { position: 10 },
  });
  await flush();
  assert.deepEqual(adapter.getState(), stateBefore, 'stale answer leaves state untouched');
  assert.deepEqual(adapter.view(), viewBefore, 'stale answer leaves the UI view untouched');
  assert.equal(observer.entries.length, entriesBefore, 'stale answer emits no observer entry');
  assert.equal(transport.calls.length, callsBefore, 'stale answer starts no new effect');
  assert.equal(adapter.getState().value !== 'ready.playing', true);
  assert.equal(adapter.view().status !== 'playing', true);
  assert.deepEqual(adapter.activeChannels(), ['manifest', 'playback', 'seek']);

  // DEPOIS: the current seek answer lands and releases its channel.
  transport.respond(secondSeek.index, {
    type: 'SEGMENT_READY',
    epochId: 3,
    payload: { position: 20 },
  });
  await flush();
  assert.equal(adapter.getState().value, 'ready.playing');
  assert.equal(adapter.getState().epochId, 3);
  assert.equal(observer.entries.length, entriesBefore + 1);
  assert.equal(observer.entries[observer.entries.length - 1].event.payload.position, 20);
  assert.equal(adapter.view().status, 'playing');
  assert.equal(adapter.view().spinner, false);
  assert.equal(adapter.activeChannels().includes('seek'), false);
  assert.equal(transport.calls.length, callsBefore + 1, 'landing emits one refresh-loading');
  assert.equal(transport.calls[transport.calls.length - 1].effect.op, 'refresh-loading');
  assert.equal(transport.calls[transport.calls.length - 1].effect.args.visible, false);
});

test('dispose aborts all active channels, sends stop-session once and ignores late answers', async () => {
  const transport = new FakeTransport();
  const observer = new RecordingObserver();
  const clock = new FakeClock(0);
  const adapter = createStateEngineAdapter({ transport, observer, clock, id: 'dispose' });

  // ANTES: idle, nothing active, stop-session never sent.
  assert.equal(transport.calls.filter((c) => c.effect.op === 'stop-session').length, 0);
  adapter.dispatch('LOAD');
  transport.respond(0, { type: 'MANIFEST_READY', epochId: 1 });
  await flush();
  adapter.dispatch('SEEK', { position: 25 });
  const seekCall = transport.calls.find((c) => c.effect.channel === 'seek');
  assert.ok(seekCall);
  const pendingBefore = transport.calls.filter(
    (call) => call.deferred.settled !== true && call.context.signal.aborted !== true,
  );
  assert.ok(pendingBefore.length >= 1, 'DURANTE: at least the seek channel is active');
  assert.equal(seekCall.context.signal.aborted, false);
  assert.equal(adapter.getState().value, 'seeking.requesting');
  const entriesBefore = observer.entries.length;
  const callsBefore = transport.calls.length;

  adapter.dispose();

  // DEPOIS: all channels cancelled before stop-session, live stop signal;
  // the adapter supplies the last seek position so the chart owns DISPOSE and
  // lands idle with a single stop-session effect.
  assert.equal(adapter.isDisposed(), true);
  assert.equal(adapter.getState().value, 'idle');
  assert.equal(adapter.view().status, 'idle');
  assert.deepEqual(adapter.activeChannels(), []);
  assert.equal(seekCall.context.signal.aborted, true);
  for (const call of pendingBefore) {
    assert.equal(call.context.signal.aborted, true, `pending channel aborted: ${call.effect.op}`);
  }
  const stopCalls = transport.calls.slice(callsBefore).filter((c) => c.effect.op === 'stop-session');
  assert.equal(stopCalls.length, 1, 'dispose sends exactly one stop-session');
  assert.equal(stopCalls[0].effect.channel, 'session');
  assert.equal(stopCalls[0].effect.key, 'session');
  assert.equal(stopCalls[0].context.signal.aborted, false);
  assert.equal(observer.size, 0);

  // Negative: dispose is idempotent, late answers and post-dispose dispatch do nothing.
  const totalAfterDispose = transport.calls.length;
  adapter.dispose();
  adapter.dispatch('LOAD');
  transport.respond(seekCall.index, {
    type: 'SEGMENT_READY',
    epochId: 2,
    payload: { position: 25 },
  });
  await flush();
  assert.equal(transport.calls.length, totalAfterDispose, 'no request after dispose');
  assert.equal(adapter.getState().value, 'idle');
  assert.equal(observer.entries.length, 0, 'dispose cleared recorded observer entries');
  assert.equal(observer.size, 0);
  assert.ok(entriesBefore > 0, 'there were entries before dispose');
});

test('strategies expose chrome/loading/seekguard views and intents without deciding transitions', async () => {
  const transport = new FakeTransport();
  const adapter = createStateEngineAdapter({ transport, id: 'strategies' });

  assert.deepEqual(adapter.intents().sort(), ['dispose', 'load']);
  assert.throws(
    () => adapter.intent('seek', { position: 1 }),
    (error) => error.code === 'INTENT_NOT_FOUND' && error.intent === 'seek' && error.state === 'idle',
  );
  const load = adapter.intent('load');
  assert.deepEqual(load, { type: 'LOAD', payload: {} });
  adapter.dispatchIntent('load');
  assert.equal(adapter.getState().value, 'loading.manifest');
  assert.deepEqual(adapter.chromeView(), adapter.view());
  assert.equal(adapter.chromeView().controls, false);
  assert.deepEqual(adapter.loadingView(), { visible: true, spinner: true, status: 'loading' });
  assert.deepEqual(adapter.seekView(), { canSeek: false, pending: false });
  assert.deepEqual(adapter.intents(), ['dispose']);
  assert.throws(
    () => adapter.intent('seek', { position: 1 }),
    (error) => error.code === 'INTENT_NOT_FOUND',
  );
  transport.respond(0, { type: 'MANIFEST_READY', epochId: 1 });
  await flush();
  assert.equal(adapter.getState().value, 'ready.playing');
  assert.equal(adapter.chromeView().canPause, true);
  assert.equal(adapter.chromeView().canSeek, true);
  assert.equal(adapter.loadingView().visible, false);
  assert.equal(adapter.seekView().canSeek, true);
  assert.equal(adapter.seekView().pending, false);
  const seek = adapter.intent('seek', { position: 40 });
  assert.deepEqual(seek, { type: 'SEEK', payload: { position: 40 } });
  adapter.dispatchIntent('seek', { position: 40 });
  assert.equal(adapter.getState().value, 'seeking.requesting');
  assert.equal(adapter.seekView().pending, true);
  assert.throws(() => adapter.intent('pause', {}), /not available/);
});

/* ----------------------------------------------------------- mount / engine */

function makeFetch(options = {}) {
  const calls = [];
  const impl = (url, init = {}) => {
    const full = String(url);
    const opts = init || {};
    let path = full.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    let search = '';
    try {
      const parsed = new URL(full);
      path = parsed.pathname;
      search = parsed.search;
    } catch (e) { /* relative URL */ }
    const entry = {
      url: full,
      path,
      search,
      method: String(opts.method || 'GET').toUpperCase(),
      headers: Object.assign({}, opts.headers || {}),
      body: opts.body,
      signal: opts.signal || null,
      aborted: false,
    };
    if (entry.signal) {
      entry.signal.addEventListener('abort', () => { entry.aborted = true; });
    }
    calls.push(entry);
    if (path.indexOf('/hls/seek') >= 0) {
      if (options.deferSeek) {
        return new Promise((resolve, reject) => {
          if (entry.signal) {
            entry.signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }
        });
      }
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ ok: true }),
        text: () => Promise.resolve('{"ok":true}'),
      });
    }
    if (path.indexOf('/markers/') >= 0) {
      const payload = {
        duration: TOTAL,
        chapters: [{ start: 0, end: TOTAL, title: 'Full' }],
        intro: null,
        outro: null,
        source: 'chapters',
      };
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve(payload),
        text: () => Promise.resolve(JSON.stringify(payload)),
      });
    }
    if (path.indexOf('/api/torrents') >= 0) {
      const payload = {
        torrents: [{
          hash: TORRENT.hash, status: 4, percentDone: 0.08,
          peersConnected: 2, rateDownload: 1000,
        }],
      };
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve(payload),
        text: () => Promise.resolve(JSON.stringify(payload)),
      });
    }
    if (path.indexOf('/subtitles') >= 0) {
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ tracks: [] }),
        text: () => Promise.resolve('{"tracks":[]}'),
      });
    }
    return Promise.resolve({
      ok: false, status: 404,
      json: () => Promise.reject(new Error('404')),
      text: () => Promise.resolve(''),
    });
  };
  impl.calls = calls;
  impl.seekPosts = () => calls.filter((c) => c.method === 'POST' && /\/hls\/seek$/.test(c.path));
  impl.stops = () => calls.filter((c) => c.method === 'DELETE' && /\/hls$/.test(c.path));
  return impl;
}

function setupMount(options = {}) {
  const { doc } = createDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const fetchImpl = options.fetch || makeFetch(options.fetchOptions || {});
  const stateEngine = Object.prototype.hasOwnProperty.call(options, 'stateEngine')
    ? options.stateEngine
    : true;
  const player = mount(container, {
    baseUrl: BASE,
    token: TOKEN,
    target: options.target || TORRENT,
    autoplay: false,
    fetch: fetchImpl,
    stateEngine,
  });
  const wrap = container.children[0];
  const video = wrap.querySelector('video');
  const bar = wrap.querySelector('#pl-seek');
  const frontier = { end: options.frontier === undefined ? 120 : options.frontier };
  video.seekable = { length: 1, start: () => 0, end: () => frontier.end };
  const buffered = { ranges: options.buffered ? options.buffered.map((r) => r.slice()) : [] };
  video.buffered = {
    get length() { return buffered.ranges.length; },
    start: (i) => buffered.ranges[i][0],
    end: (i) => buffered.ranges[i][1],
  };
  const sets = [];
  let time = 0;
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => time,
    set: (value) => {
      const next = Number(value);
      if (!Number.isFinite(next)) return;
      time = Math.min(Math.max(0, next), frontier.end);
      sets.push(time);
    },
  });
  return { doc, container, player, wrap, video, bar, frontier, buffered, sets, fetch: fetchImpl };
}

function seekBar(env, seconds) {
  const rect = env.bar.getBoundingClientRect();
  const clientX = (seconds / TOTAL) * rect.width;
  env.bar.dispatchEvent({ type: 'pointerdown', target: env.bar, clientX, button: 0, pointerId: 1 });
  env.bar.dispatchEvent({ type: 'pointerup', target: env.bar, clientX, button: 0, pointerId: 1 });
}

test('flag on: seek beyond the frontier posts one demand + one startLoad path and applies the target once', async () => {
  const fetchImpl = makeFetch({ deferSeek: true });
  const env = setupMount({ fetch: fetchImpl });
  try {
    await flush();
    assert.equal(env.player.stateEngine.getState().value, 'ready.playing');
    assert.equal(env.fetch.seekPosts().length, 0, 'ANTES: no demand');
    assert.equal(env.sets.length, 0, 'ANTES: currentTime untouched');

    seekBar(env, 300);
    const posts = env.fetch.seekPosts();
    assert.equal(posts.length, 1, 'DURANTE: exactly one demand POST');
    assert.equal(posts[0].path, `/api/torrents/${TORRENT.hash}/0/hls/seek`);
    assert.deepEqual(JSON.parse(posts[0].body), { seconds: 300 });
    assert.ok(posts[0].signal, 'the fetch carries the channel AbortSignal');
    assert.equal(posts[0].signal.aborted, false);
    assert.equal(env.sets.length, 1, 'the target was applied once');
    assert.equal(env.video.currentTime, 120, 'element clamps to the produced frontier');
    assert.equal(env.player.stateEngine.getState().value, 'seeking.requesting');
    assert.equal(env.player.stateEngine.view().spinner, true);
    assert.equal(env.player.stateEngine.activeChannels().includes('seek'), true);

    await flush();
    assert.equal(env.fetch.seekPosts().length, 1, 'DEPOIS: no duplicate demand from adapter wiring');
    assert.equal(env.sets.length, 1);

    // A second seek aborts the first fetch signal through the active channel.
    const firstSignal = posts[0].signal;
    env.frontier.end = 310;
    seekBar(env, 250);
    assert.equal(firstSignal.aborted, true, 'new seek aborts the previous channel/fetch');
    assert.equal(posts[0].aborted, true);
    assert.equal(env.fetch.seekPosts().length, 2);
    assert.equal(env.fetch.seekPosts()[1].signal.aborted, false);
    assert.equal(env.sets.length, 2);
    assert.equal(env.video.currentTime, 250);
  } finally {
    env.player.destroy();
  }
});

test('flag on: drag of 40 moves commits one seek and one demand on release', async () => {
  const env = setupMount({ buffered: [[0, 120]], fetchOptions: { deferSeek: true } });
  try {
    await flush();
    const adapter = env.player.stateEngine;
    assert.equal(adapter.getState().value, 'ready.playing');
    const epochBefore = adapter.getState().epochId;
    const rect = env.bar.getBoundingClientRect();
    const at = (ratio) => rect.width * ratio;
    env.bar.dispatchEvent({ type: 'pointerdown', target: env.bar, clientX: at(0.02), button: 0, pointerId: 1 });
    let ratio = 0.02;
    for (let i = 0; i < 40; i += 1) {
      ratio = 0.02 + (0.82 - 0.02) * ((i + 1) / 40);
      env.bar.dispatchEvent({ type: 'pointermove', target: env.bar, clientX: at(ratio), button: 0, pointerId: 1 });
    }
    assert.equal(ratio, 0.82);
    assert.equal(env.fetch.seekPosts().length, 0, 'DURANTE: zero POST across 40 moves');
    assert.equal(env.sets.length, 0, 'DURANTE: currentTime never written during drag');
    assert.equal(adapter.getState().value, 'ready.playing');
    assert.equal(adapter.getState().epochId, epochBefore);
    assert.equal(env.wrap.querySelector('#pl-seek-thumb').style.left, '82.000%');

    env.bar.dispatchEvent({ type: 'pointerup', target: env.bar, clientX: at(0.82), button: 0, pointerId: 1 });
    const posts = env.fetch.seekPosts();
    assert.equal(posts.length, 1, 'DEPOIS: exactly one demand on release');
    assert.deepEqual(JSON.parse(posts[0].body), { seconds: TOTAL * 0.82 });
    assert.equal(env.sets.length, 1, 'DEPOIS: exactly one target write');
    assert.equal(env.video.currentTime, 120);
    assert.equal(adapter.getState().value, 'seeking.requesting');
    assert.equal(adapter.getState().epochId, epochBefore + 1);
    assert.equal(adapter.seekView().pending, true);
    await flush();
    assert.equal(env.fetch.seekPosts().length, 1);
  } finally {
    env.player.destroy();
  }
});

test('flag on: destroy cancels the active channel/fetch and calls stop-session once', async () => {
  const fetchImpl = makeFetch({ deferSeek: true });
  const env = setupMount({ fetch: fetchImpl });
  try {
    await flush();
    const adapter = env.player.stateEngine;
    assert.equal(fetchImpl.stops().length, 0, 'ANTES: no stop session');
    seekBar(env, 300);
    const post = fetchImpl.seekPosts()[0];
    assert.ok(post);
    assert.equal(post.signal.aborted, false);
    assert.equal(adapter.activeChannels().includes('seek'), true);
    assert.equal(adapter.view().status, 'seeking');

    env.player.destroy();

    assert.equal(post.signal.aborted, true, 'destroy aborts the pending seek fetch');
    assert.equal(post.aborted, true);
    assert.deepEqual(adapter.activeChannels(), []);
    assert.equal(adapter.isDisposed(), true);
    assert.equal(adapter.getState().value, 'idle');
    assert.equal(adapter.view().status, 'idle');
    const stops = fetchImpl.stops();
    assert.equal(stops.length, 1, 'DEPOIS: exactly one stop-session DELETE');
    assert.equal(stops[0].path, `/api/torrents/${TORRENT.hash}/0/hls`);
    assert.equal(stops[0].method, 'DELETE');
    assert.equal(fetchImpl.seekPosts().length, 1, 'no new demand after destroy');
    await flush();
    assert.equal(fetchImpl.stops().length, 1);
    assert.equal(adapter.activeChannels().length, 0);
  } finally {
    env.player.destroy();
  }
});

test('stateEngine=false keeps the legacy player path and creates no adapter', async () => {
  const fetchImpl = makeFetch({ deferSeek: true });
  const env = setupMount({ fetch: fetchImpl, stateEngine: false });
  try {
    await flush();
    assert.equal(env.player.stateEngine, null, 'flag off exposes no adapter');
    assert.equal(fetchImpl.seekPosts().length, 0);
    seekBar(env, 300);
    assert.equal(fetchImpl.seekPosts().length, 1, 'legacy seek posts one demand');
    assert.deepEqual(JSON.parse(fetchImpl.seekPosts()[0].body), { seconds: 300 });
    assert.equal(fetchImpl.seekPosts()[0].signal, null, 'legacy path has no state-engine signal');
    assert.equal(env.video.currentTime, 120);
    assert.equal(env.sets.length, 1);
    assert.equal(fetchImpl.stops().length, 0);
    env.player.destroy();
    assert.equal(fetchImpl.stops().length, 1, 'legacy destroy still stops the session once');
  } finally {
    env.player.destroy();
  }
});

test('flag on: manual adapter dispose followed by destroy sends stop-session exactly once', async () => {
  const fetchImpl = makeFetch({ deferSeek: true });
  const env = setupMount({ fetch: fetchImpl });
  try {
    await flush();
    const adapter = env.player.stateEngine;
    seekBar(env, 300);
    assert.equal(adapter.getState().value, 'seeking.requesting');
    assert.equal(fetchImpl.stops().length, 0, 'ANTES: no stop yet');
    adapter.dispose();
    assert.equal(adapter.getState().value, 'idle');
    assert.equal(adapter.activeChannels().length, 0);
    assert.equal(fetchImpl.stops().length, 1, 'manual dispose sends one stop-session');
    env.player.destroy();
    assert.equal(fetchImpl.stops().length, 1, 'destroy after disposed adapter adds no duplicate stop');
    assert.equal(adapter.getState().value, 'idle');
    assert.equal(adapter.isDisposed(), true);
  } finally {
    env.player.destroy();
  }
});

test('contract chart loader keeps Node 18 compatibility and the contract as the single source', () => {
  const adapterSource = readFileSync(
    new URL('../packages/player-ui/src/state-engine-adapter.js', import.meta.url),
    'utf8',
  );
  assert.equal(/\bwith\s*\{\s*type\s*:\s*['"]json['"]\s*\}/.test(adapterSource), false);
  assert.equal(/\bassert\s*\{\s*type\s*:\s*['"]json['"]\s*\}/.test(adapterSource), false);
  const contractChart = JSON.parse(readFileSync(CONTRACT_CHART_URL, 'utf8'));
  assert.deepEqual(loadClientPlayerChart(), contractChart);
  assert.deepEqual(getPlayerDefinition().charts.clientPlayer, contractChart);
  assert.equal(getPlayerDefinition().charts.clientPlayer.id, 'clientPlayer');
});

test('loading transient FAILED retries via start-load; terminal FAILED goes error', () => {
  const recorder = recordingActions();
  const adapter = createStateEngineAdapter({
    actions: recorder.actions,
    id: 'loading-failure',
  });
  adapter.dispatch('LOAD');
  const mark = recorder.calls.length;
  adapter.dispatch('FAILED', { transient: true, position: 0 });
  assert.equal(adapter.getState().value, 'loading.buffering');
  assert.notEqual(adapter.getState().value, 'error');
  assert.deepEqual(namesSince(recorder.calls, mark), ['startLoad']);
  assert.equal(recorder.calls[mark].effect.channel, 'manifest');
  assert.equal(adapter.view().spinner, true);

  const terminalMark = recorder.calls.length;
  adapter.dispatch('FAILED', { transient: false, position: 0 });
  assert.equal(adapter.getState().value, 'error');
  assert.notEqual(adapter.getState().value, 'loading.buffering');
  assert.deepEqual(namesSince(recorder.calls, terminalMark), ['refreshLoading']);
  assert.equal(recorder.calls[terminalMark].effect.args.visible, false);
  assert.equal(adapter.view().failed, true);
});

test('dist has no Object.hasOwn and mounts flag-off when Object.hasOwn is unavailable', () => {
  const distSource = readFileSync(DIST_URL, 'utf8');
  assert.equal(/\bObject\.hasOwn\b/.test(distSource), false, 'dist must not reference ES2022 Object.hasOwn');
  const domStubUrl = new URL('./dom-stub.mjs', import.meta.url).href;
  const script = `
    Object.hasOwn = undefined;
    const { createDocument } = await import(${JSON.stringify(domStubUrl)});
    const { mount } = await import(${JSON.stringify(DIST_URL.href)});
    const { doc } = createDocument();
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const player = mount(container, {
      baseUrl: 'http://host:8498',
      target: { kind: 'torrent', hash: 'abc123def456', index: 0 },
      autoplay: false,
      stateEngine: false,
      fetch: () => Promise.resolve({
        ok: false, status: 404,
        json: () => Promise.reject(new Error('404')),
        text: () => Promise.resolve(''),
      }),
    });
    if (player.stateEngine !== null) throw new Error('adapter created with flag off');
    player.destroy();
    process.stdout.write('ok');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'ok');
});

test('flag on documented gaps: seek from loading/ended/error is dropped and retry from stalled bypasses the chart', async () => {
  // loading.manifest (local fallback has no manifest event): seek is rejected.
  const loadingEnv = setupMount({ target: LOCAL, fetch: makeFetch() });
  try {
    await flush();
    const adapter = loadingEnv.player.stateEngine;
    assert.equal(adapter.getState().value, 'loading.manifest', 'ANTES: loading');
    assert.equal(loadingEnv.fetch.seekPosts().length, 0);
    assert.equal(loadingEnv.sets.length, 0);
    seekBar(loadingEnv, 300);
    assert.equal(adapter.getState().value, 'loading.manifest', 'DURANTE/DEPOIS: state unchanged');
    assert.equal(loadingEnv.fetch.seekPosts().length, 0, 'no demand from forbidden SEEK');
    assert.equal(loadingEnv.sets.length, 0, 'no currentTime write from forbidden SEEK');
    assert.equal(adapter.view().status, 'loading');
  } finally {
    loadingEnv.player.destroy();
  }

  // ended: SEEK is not a chart transition; the legacy seek is dropped.
  const endedEnv = setupMount({ fetch: makeFetch() });
  try {
    await flush();
    const adapter = endedEnv.player.stateEngine;
    adapter.dispatch('ENDED', { position: 0 });
    assert.equal(adapter.getState().value, 'ended', 'ANTES: ended');
    seekBar(endedEnv, 300);
    assert.equal(adapter.getState().value, 'ended', 'DURANTE/DEPOIS: ended unchanged');
    assert.equal(endedEnv.fetch.seekPosts().length, 0);
    assert.equal(endedEnv.sets.length, 0);
    assert.equal(adapter.view().status, 'ended');
  } finally {
    endedEnv.player.destroy();
  }

  // error: SEEK is rejected; no target is applied.
  const errorEnv = setupMount({ fetch: makeFetch() });
  try {
    await flush();
    const adapter = errorEnv.player.stateEngine;
    adapter.dispatch('FAILED', { transient: false });
    assert.equal(adapter.getState().value, 'error', 'ANTES: error');
    seekBar(errorEnv, 300);
    assert.equal(adapter.getState().value, 'error', 'DURANTE/DEPOIS: error unchanged');
    assert.equal(errorEnv.fetch.seekPosts().length, 0);
    assert.equal(errorEnv.sets.length, 0);
    assert.equal(adapter.view().status, 'error');
  } finally {
    errorEnv.player.destroy();
  }

  // stalled: retry() dispatches LOAD (rejected), falls back to startHls and
  // leaves the chart state stalled until the next BUFFER_READY.
  const stalledEnv = setupMount({ fetch: makeFetch() });
  try {
    await flush();
    const adapter = stalledEnv.player.stateEngine;
    adapter.dispatch('BUFFER_EMPTY');
    assert.equal(adapter.getState().value, 'stalled', 'ANTES: stalled');
    const retry = stalledEnv.wrap.querySelector('#player-retry');
    assert.ok(retry);
    retry.dispatchEvent({ type: 'click', target: retry });
    assert.equal(adapter.getState().value, 'stalled', 'DURANTE: LOAD rejected, state remains stalled');
    assert.equal(adapter.getState().value !== 'loading.manifest', true);
    assert.equal(stalledEnv.video.src.indexOf('/stream/') >= 0, true, 'fallback startHls ran');
    adapter.dispatch('BUFFER_READY');
    assert.equal(adapter.getState().value, 'ready.playing', 'DEPOIS: BUFFER_READY recovers');
    assert.equal(stalledEnv.fetch.seekPosts().length, 0);
    assert.equal(adapter.view().status, 'playing');
  } finally {
    stalledEnv.player.destroy();
  }
});
