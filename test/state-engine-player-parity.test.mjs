/*
 * Player parity between the legacy path (`stateEngine` off, default) and the
 * state-engine adapter (`stateEngine: true`) — Task 6.2.
 *
 * Each critical scenario from the shipped suites (seekguard, seek-demand,
 * spinner-playing, player-chrome, skip-intro, player-ui) is run twice with the
 * same DOM/video/fetch mock and the same fake clock. The observable result
 * (requests, currentTime writes/final position, ring/overlay/pill/hint/aria
 * state, focus, listeners and destroy) must be identical; the state-engine
 * adapter itself is asserted separately.
 *
 * The documented pre-6.2 flag-on debts (seek from loading/ended/error, retry
 * from stalled, standalone cancelSeek) are pinned explicitly at the end: the
 * test asserts the exact legacy behavior and the exact flag-on difference
 * instead of silently weakening parity.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createDocument } from './dom-stub.mjs';
import { mount } from '../packages/player-ui/dist/player-ui.js';

const BASE = 'http://host:8498';
const TOKEN = 's3cret';
const TORRENT = { kind: 'torrent', hash: 'abc123def456', index: 0 };
const LOCAL = { kind: 'local', ref: 'bG9jYWwvbW92aWUubXA0' };
const TOTAL = 640;
const INTRO = { start: 78, end: 162 };
const MARKERS = {
  duration: TOTAL,
  chapters: [
    { start: 0, end: INTRO.start, title: 'Part A' },
    { start: INTRO.start, end: INTRO.end, title: 'Opening' },
    { start: INTRO.end, end: 600, title: 'Part B' },
  ],
  intro: INTRO,
  outro: null,
  source: 'chapters',
};
const LONG_MARKERS = {
  duration: 1422,
  chapters: [
    { start: 0, end: 78, title: 'Part A' },
    { start: 78, end: 162, title: 'Opening' },
    { start: 162, end: 1422, title: 'Part B' },
  ],
  intro: { start: 78, end: 162 },
  outro: null,
  source: 'chapters',
};
const MODES = [
  { name: 'off', stateEngine: false },
  { name: 'on', stateEngine: true },
];

const flush = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

async function tickFor(t, ms, step = 250) {
  for (let left = ms; left > 0; left -= step) {
    t.mock.timers.tick(Math.min(step, left));
    await flush();
  }
}

function makeFetch(options = {}) {
  const calls = [];
  const impl = (url, init) => {
    const full = String(url);
    const opts = init || {};
    const method = String(opts.method || 'GET').toUpperCase();
    let path = full;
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
      method,
      body: opts.body,
      keepalive: opts.keepalive === true,
    };
    calls.push(entry);
    const respond = (payload) => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(payload),
      text: () => Promise.resolve(JSON.stringify(payload)),
    });
    if (path.indexOf('/hls/seek') >= 0) {
      const payload = options.seekPayload || { ok: true };
      return typeof payload === 'function' ? payload(entry) : respond(payload);
    }
    if (path.indexOf('/markers/') >= 0) return respond(options.markers || MARKERS);
    if (path.indexOf('/subtitles') >= 0) return respond({ tracks: [] });
    if (path.indexOf('/api/torrents') >= 0) {
      return respond(options.torrents || {
        torrents: [{
          hash: TORRENT.hash,
          name: 'Show S01E02 1080p',
          percentDone: options.percentDone === undefined ? 0.08 : options.percentDone,
          peersConnected: 7,
          rateDownload: 1200000,
          status: options.status === undefined ? 4 : options.status,
        }],
      });
    }
    return Promise.resolve({
      ok: false,
      status: 404,
      json: () => Promise.reject(new Error('404')),
      text: () => Promise.resolve(''),
    });
  };
  impl.calls = calls;
  impl.seekPosts = () => calls.filter((c) => c.method === 'POST' && /\/hls\/seek$/.test(c.path));
  impl.stops = () => calls.filter((c) => c.method === 'DELETE' && /\/hls$/.test(c.path));
  return impl;
}

function setup(options = {}) {
  const mode = options.mode || MODES[0];
  const { doc } = createDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const fetchImpl = options.fetch || makeFetch(options);
  const player = mount(container, Object.assign({
    baseUrl: BASE,
    token: TOKEN,
    target: options.target || TORRENT,
    autoplay: false,
    fetch: fetchImpl,
    stateEngine: mode.stateEngine,
  }, options.hls ? { __hls: options.hls } : {}, options.mount || {}));
  const wrap = container.children[0];
  const root = wrap.querySelector('#player');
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
  let time = options.initialTime || 0;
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
  if (options.paused !== undefined) video.paused = options.paused;
  if (options.readyState !== undefined) video.readyState = options.readyState;
  const setTime = (seconds) => {
    time = Math.min(Math.max(0, Number(seconds) || 0), frontier.end);
  };
  const advance = (delta) => {
    time = Math.min(time + Number(delta || 0), frontier.end);
  };
  const $ = (selector) => wrap.querySelector(selector);
  return {
    mode, doc, container, player, fetch: fetchImpl, wrap, root, video, bar,
    ring: $('#seek-ring'),
    pill: $('#seek-skip-intro'),
    hint: $('#player-hint'),
    retry: $('#player-retry'),
    overlay: $('#pl-waiting'),
    frontier, buffered, sets, setTime, advance, $,
  };
}

function observe(env) {
  const q = (selector) => env.wrap.querySelector(selector);
  const calls = env.fetch.calls.map((call) => ({
    method: call.method,
    path: call.path,
    search: call.search,
    body: call.body === undefined ? null : call.body,
    keepalive: call.keepalive,
  }));
  const ring = q('#seek-ring');
  const active = env.doc.activeElement;
  const strip = q('.seek-strip');
  const cfg = q('#cfg-scrim');
  const cfgGear = q('#pl-cfg');
  return {
    calls,
    sets: env.sets.slice(),
    currentTime: env.video.currentTime,
    paused: env.video.paused,
    ended: env.video.ended,
    readyState: env.video.readyState,
    src: env.video.src,
    containerChildren: env.container.children.length,
    videoListeners: typeof env.video.listenerCount === 'function' ? env.video.listenerCount() : 0,
    rootHidden: q('#player') ? q('#player').hidden : null,
    rootClass: q('#player') ? q('#player').className : null,
    ringHidden: ring ? ring.hidden : null,
    ringSpinning: ring ? ring.classList.contains('is-spinning') : null,
    ringUnknown: ring ? ring.classList.contains('is-unknown') : null,
    ringLabel: q('.seek-ring-label') ? q('.seek-ring-label').textContent : null,
    chapterTicks: q('#pl-seek') ? q('#pl-seek').querySelectorAll('.seek-chapter-tick').length : null,
    peekCards: q('.seek-peek') ? q('.seek-peek').querySelectorAll('.seek-peek-card').length : null,
    stripCards: strip ? strip.querySelectorAll('.seek-strip-card').length : null,
    cfgHidden: cfg ? cfg.hidden : null,
    cfgOpen: q('#player') ? q('#player').classList.contains('is-cfg-open') : null,
    cfgExpanded: cfgGear ? cfgGear.getAttribute('aria-expanded') : null,
    overlayHidden: q('#pl-waiting') ? q('#pl-waiting').hidden : null,
    overlayText: q('#pl-waiting') ? q('#pl-waiting').textContent : null,
    hintHidden: q('#player-hint') ? q('#player-hint').hidden : null,
    hintText: q('#player-hint') ? q('#player-hint').textContent : null,
    retryHidden: q('#player-retry') ? q('#player-retry').hidden : null,
    pillHidden: q('#seek-skip-intro') ? q('#seek-skip-intro').hidden : null,
    pillText: q('#seek-skip-intro') ? q('#seek-skip-intro').textContent : null,
    ariaNow: q('#pl-seek') ? q('#pl-seek').getAttribute('aria-valuenow') : null,
    ariaText: q('#pl-seek') ? q('#pl-seek').getAttribute('aria-valuetext') : null,
    thumb: q('#pl-seek-thumb') ? q('#pl-seek-thumb').style.left : null,
    played: q('#pl-seek-played') ? q('#pl-seek-played').style.width : null,
    timeNow: q('#pl-time-now') ? q('#pl-time-now').textContent : null,
    previewHidden: q('#seek-preview-time') ? q('#seek-preview-time').hidden : null,
    previewText: q('#seek-preview-time') ? q('#seek-preview-time').textContent : null,
    focus: active ? (active.id || active.tagName) : null,
  };
}

function seekBar(env, seconds, total = TOTAL) {
  const rect = env.bar.getBoundingClientRect();
  const clientX = (seconds / total) * rect.width;
  env.bar.dispatchEvent({ type: 'pointerdown', target: env.bar, clientX, button: 0, pointerId: 1 });
  env.bar.dispatchEvent({ type: 'pointerup', target: env.bar, clientX, button: 0, pointerId: 1 });
}

function placeInsideIntro(env, seconds) {
  env.video.currentTime = seconds;
  env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
}

function assertRing(env, hidden, label) {
  assert.equal(env.ring.hidden, hidden, label + ': ring hidden=' + hidden);
  assert.equal(env.ring.classList.contains('is-spinning'), !hidden, label + ': spin matches visibility');
}

function makeFakeHls() {
  const instances = [];
  class FakeHls {
    constructor(config) {
      this.config = config;
      this.handlers = {};
      this.destroyed = false;
      this.loadSourceUrls = [];
      this.startLoadCalls = [];
      this.stopLoadCalls = 0;
      instances.push(this);
    }
    on(event, fn) {
      if (!this.handlers[event]) this.handlers[event] = [];
      this.handlers[event].push(fn);
    }
    loadSource(url) { this.loadSourceUrls.push(url); }
    attachMedia(video) { this.media = video; }
    startLoad(position) { this.startLoadCalls.push(position); }
    stopLoad() { this.stopLoadCalls += 1; }
    destroy() { this.destroyed = true; }
    emit(event, data) {
      for (const fn of this.handlers[event] || []) fn(event, data);
    }
  }
  FakeHls.isSupported = () => true;
  FakeHls.Events = {
    ERROR: 'hlsError',
    MANIFEST_PARSED: 'hlsManifestParsed',
    FRAG_LOADED: 'hlsFragLoaded',
  };
  return { FakeHls, instances };
}

/* -------------------------------------------- loading failure / auto-retry */

test('parity: transient HLS error while loading schedules retry and recovers in both modes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const { FakeHls, instances } = makeFakeHls();
    const env = setup({ mode, markers: MARKERS, hls: FakeHls });
    await flush();
    assert.equal(instances.length, 1, 'initial Hls created');
    assert.equal(instances[0].loadSourceUrls.length, 1);
    if (mode.name === 'on') {
      assert.equal(env.player.stateEngine.getState().value, 'loading.manifest');
      assert.equal(env.player.stateEngine.getState().epochId, 1);
    }
    assert.equal(env.hint.hidden, true);

    // ANTES/DURANTE: fatal transient error during loading keeps loading (on)
    // and schedules the legacy auto-retry timer.
    instances[0].emit(FakeHls.Events.ERROR, { fatal: true, details: 'manifestLoadError' });
    await flush();
    assert.equal(instances.length, 1, 'retry waits RETRY_MS');
    assert.equal(env.hint.hidden, true);
    if (mode.name === 'on') {
      assert.equal(env.player.stateEngine.getState().value, 'loading.buffering');
      assert.notEqual(env.player.stateEngine.getState().value, 'error');
      assert.equal(env.player.stateEngine.view().spinner, true);
    }

    // DEPOIS: retry timer rebuilds Hls; a parsed manifest reaches ready.
    await tickFor(t, 2100);
    assert.equal(instances.length, 2, 'one retried Hls instance');
    assert.equal(instances[0].destroyed, true, 'failed instance destroyed');
    assert.equal(instances[1].loadSourceUrls.length, 1);
    instances[1].emit(FakeHls.Events.MANIFEST_PARSED, {});
    await flush();
    assert.equal(env.hint.hidden, true);
    if (mode.name === 'on') {
      assert.equal(env.player.stateEngine.getState().value, 'ready.playing');
      assert.notEqual(env.player.stateEngine.getState().value, 'error');
      assert.equal(env.player.stateEngine.view().spinner, false);
    }
    const observed = {
      hintHidden: env.hint.hidden,
      hintText: env.hint.textContent,
      instances: instances.length,
      destroyed: instances.map((instance) => instance.destroyed),
      loadSources: instances.map((instance) => instance.loadSourceUrls.slice()),
    };
    env.player.destroy();
    await flush();
    return observed;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

test('parity: terminal HLS error after the retry budget goes error in both modes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const { FakeHls, instances } = makeFakeHls();
    const env = setup({ mode, markers: MARKERS, hls: FakeHls });
    await flush();
    assert.equal(instances.length, 1);
    // Burn the retry budget without ticking the timer: still retrying, no hint.
    for (let i = 0; i < 60; i += 1) {
      instances[0].emit(FakeHls.Events.ERROR, { fatal: true, details: 'manifestLoadError' });
      await flush();
      assert.equal(env.hint.hidden, true, 'no terminal hint while retrying');
      if (mode.name === 'on') {
        assert.equal(env.player.stateEngine.getState().value, 'loading.buffering');
        assert.notEqual(env.player.stateEngine.getState().value, 'error');
      }
    }
    assert.equal(instances.length, 1);
    // Next fatal error is terminal: hint set and flag on lands in error.
    instances[0].emit(FakeHls.Events.ERROR, { fatal: true, details: 'manifestLoadError' });
    await flush();
    assert.equal(instances.length, 1);
    assert.equal(env.hint.hidden, false);
    assert.equal(env.hint.textContent,
      'não foi possível carregar o vídeo. toque em “Tentar de novo”.');
    if (mode.name === 'on') {
      assert.equal(env.player.stateEngine.getState().value, 'error');
      assert.notEqual(env.player.stateEngine.getState().value, 'loading.buffering');
      assert.equal(env.player.stateEngine.view().failed, true);
    }
    const observed = {
      hintHidden: env.hint.hidden,
      hintText: env.hint.textContent,
      instances: instances.length,
    };
    env.player.destroy();
    await flush();
    return observed;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

/* ---------------------------------------------------------------- boot/UI */

test('parity: boot, keyboard controls, report and destroy are identical', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const reports = [];
    const env = setup({
      mode,
      markers: MARKERS,
      mount: { onReport: (payload) => reports.push({ position: payload.position, duration: payload.duration }) },
    });
    await flush();
    const shots = {};
    shots.boot = observe(env);
    assert.equal(env.root.hidden, false, 'root visible');
    assert.equal(env.video.src, BASE + '/stream/' + TORRENT.hash + '/0?token=' + TOKEN, 'direct fallback source');
    assert.equal(env.player.handleKey('ArrowRight'), true);
    shots.arrow = observe(env);
    assert.equal(env.video.currentTime, 10, 'arrow seeks 10 s');
    assert.equal(env.player.handleKey(' '), true);
    shots.playing = observe(env);
    assert.equal(env.video.paused, false, 'space plays');
    env.video.currentTime = 95;
    env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
    assert.equal(env.player.handleKey(' '), true);
    shots.paused = observe(env);
    assert.equal(env.video.paused, true, 'space pauses');
    assert.ok(reports.length >= 1, 'pause reported the position');
    env.player.destroy();
    await flush();
    shots.destroyed = observe(env);
    assert.equal(env.container.children.length, 0, 'destroy removed the subtree');
    assert.equal(env.video.listenerCount(), 0, 'destroy took every media listener back');
    const stops = env.fetch.stops();
    assert.equal(stops.length, 1, 'destroy stopped the session exactly once');
    assert.equal(env.player.stateEngine === null, mode.name === 'off', 'adapter only exists with flag on');
    if (mode.name === 'on') {
      assert.equal(env.player.stateEngine.getState().value, 'idle', 'destroy leaves the chart idle');
      assert.equal(env.player.stateEngine.isDisposed(), true);
    }
    return { shots, reports };
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

/* ------------------------------------------------ seekguard / seek-demand */

test('parity: buffered seek, frontier demand cadence and landing are identical', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({
      mode,
      markers: MARKERS,
      frontier: 120,
      buffered: [[0, 120]],
      paused: false,
      readyState: 4,
      initialTime: 40,
    });
    await flush();
    const shots = {};
    shots.before = observe(env);
    assert.equal(env.fetch.seekPosts().length, 0, 'ANTES: no demand');

    seekBar(env, 60);
    shots.inside = observe(env);
    assert.equal(env.video.currentTime, 60, 'buffered target applies');
    assert.equal(env.fetch.seekPosts().length, 0, 'buffered target needs no demand');
    await tickFor(t, 1100);
    shots.insideTick = observe(env);
    assert.equal(env.video.currentTime, 60);
    assert.equal(env.fetch.seekPosts().length, 0);
    assertRing(env, true, 'buffered seek while playing');

    seekBar(env, 300);
    shots.beyond = observe(env);
    assert.equal(env.video.currentTime, 120, 'element clamps to the frontier');
    assert.equal(env.fetch.seekPosts().length, 1, 'one demand on the seek');
    assert.deepEqual(JSON.parse(env.fetch.seekPosts()[0].body), { seconds: 300 });
    await tickFor(t, 1000);
    shots.waiting1 = observe(env);
    assert.equal(env.fetch.seekPosts().length, 1, 'no resend inside the 2 s window');
    await tickFor(t, 2200);
    shots.waiting2 = observe(env);
    assert.equal(env.fetch.seekPosts().length, 2, 'one resend after the 2 s window');
    await tickFor(t, 2200);
    shots.waiting3 = observe(env);
    assert.equal(env.fetch.seekPosts().length, 3, 'one resend per 2 s window');

    env.frontier.end = 310;
    env.buffered.ranges = [[0, 310]];
    await tickFor(t, 2200);
    shots.landed = observe(env);
    assert.equal(env.video.currentTime, 300, 'production covers the target: lands');
    assert.equal(env.fetch.seekPosts().length, 3, 'no demand after cover');
    assertRing(env, true, 'after landing while playing');

    env.buffered.ranges = [];
    env.video.currentTime = 305;
    const setsAfter = env.sets.length;
    await tickFor(t, 4000);
    shots.after = observe(env);
    assert.equal(env.sets.length, setsAfter, 'guard cleared: no rewind after landing');
    assert.equal(env.fetch.seekPosts().length, 3, 'guard cleared: no demand after landing');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

test('parity: unbuffered gap demand and guard rewind match (PL3/SR5)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({
      mode,
      markers: MARKERS,
      frontier: 120,
      buffered: [[80, 104]],
    });
    await flush();
    const shots = {};
    shots.before = observe(env);
    seekBar(env, 40);
    shots.seek = observe(env);
    assert.equal(env.fetch.seekPosts().length, 1, 'gap target asks for demand');
    assert.deepEqual(JSON.parse(env.fetch.seekPosts()[0].body), { seconds: 40 });
    assert.equal(env.video.currentTime, 40, 'target applied');

    env.video.currentTime = 82; // hls.js skips the hole to the next chunk
    await tickFor(t, 1000);
    shots.skip1 = observe(env);
    assert.equal(env.video.currentTime, 40, 'DURANTE: gap target re-applied');
    assert.equal(env.fetch.seekPosts().length, 1, 'no resend inside the 2 s window');

    env.video.currentTime = 82;
    await tickFor(t, 2000);
    shots.skip2 = observe(env);
    assert.equal(env.video.currentTime, 40, 'gap target re-applied again');
    assert.equal(env.fetch.seekPosts().length, 2, 'new demand after 2 s');
    assert.deepEqual(JSON.parse(env.fetch.seekPosts()[1].body), { seconds: 40 });

    env.buffered.ranges = [[0, 120]];
    env.video.currentTime = 40;
    await tickFor(t, 1000);
    const setsAfterLand = env.sets.length;
    await tickFor(t, 4000);
    shots.landed = observe(env);
    assert.equal(env.fetch.seekPosts().length, 2, 'DEPOIS: no demand once buffered');
    assert.equal(env.sets.length, setsAfterLand, 'DEPOIS: guard cleared after landing');
    env.buffered.ranges = [];
    env.video.currentTime = 50;
    const setsAfterSkip = env.sets.length;
    await tickFor(t, 2000);
    shots.after = observe(env);
    assert.equal(env.fetch.seekPosts().length, 2, 'DEPOIS: no demand after guard cleared');
    assert.equal(env.sets.length, setsAfterSkip, 'DEPOIS: no rewind after guard cleared');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

test('parity: backward seek lands after one retry with no repeated rewind (S5)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({
      mode,
      markers: MARKERS,
      frontier: 400,
      buffered: [[0, 400]],
      paused: false,
      readyState: 4,
      initialTime: 300,
    });
    await flush();
    const shots = {};
    seekBar(env, 200);
    shots.seek = observe(env);
    assert.equal(env.video.currentTime, 200);
    const before = env.sets.length;
    env.advance(1);
    await tickFor(t, 1000);
    shots.retry = observe(env);
    assertRing(env, true, 'retry while playing');
    assert.equal(env.video.currentTime, 200, 'single retry rewinds to target');
    for (let i = 1; i <= 3; i += 1) {
      env.advance(1);
      await tickFor(t, 1000);
      shots['tick' + i] = observe(env);
      assertRing(env, true, 'tick ' + i + ' while playing');
      assert.equal(env.video.currentTime, 200 + i, 'playhead keeps advancing');
    }
    const rewinds = env.sets.slice(before).filter((value) => value <= 200.5).length;
    assert.equal(rewinds, 1, 'exactly one retry re-applied the backward seek');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

/* ---------------------------------------------------------- spinner/ring */

test('parity: seek beyond frontier with video playing keeps the ring hidden (S1)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({
      mode,
      markers: MARKERS,
      frontier: 120,
      paused: false,
      readyState: 4,
      initialTime: 120,
    });
    await flush();
    const shots = {};
    shots.before = observe(env);
    assertRing(env, true, 'ANTES playing with data');
    seekBar(env, 300);
    shots.seek = observe(env);
    assert.equal(env.video.currentTime, 120, 'clamps to frontier');
    assert.equal(env.fetch.seekPosts().length, 1);
    for (let i = 1; i <= 3; i += 1) {
      env.frontier.end = 120 + i;
      env.advance(1);
      await tickFor(t, 1000);
      shots['tick' + i] = observe(env);
      assertRing(env, true, 'DURANTE tick ' + i);
    }
    assert.ok(env.fetch.seekPosts().length >= 2, 'target stayed alive and demanded');
    env.frontier.end = 310;
    await tickFor(t, 2300);
    shots.landed = observe(env);
    assert.equal(env.video.currentTime, 300, 'DEPOIS: landed on target');
    assertRing(env, true, 'DEPOIS landed');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

test('parity: held opening pill keeps the ring hidden playing, shown on stall/pause (S2)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({
      mode,
      markers: LONG_MARKERS,
      frontier: 120,
      paused: false,
      readyState: 4,
      initialTime: 100,
    });
    await flush();
    const shots = {};
    env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
    shots.before = observe(env);
    assert.equal(env.pill.hidden, false, 'ANTES: pill offered');
    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    shots.click = observe(env);
    assert.equal(env.video.currentTime, 120, 'seek clamps to frontier');
    assert.equal(env.pill.textContent, 'Aguardando abertura…');
    assertRing(env, true, 'DURANTE playing with held pill');
    for (let i = 1; i <= 2; i += 1) {
      env.frontier.end = 120 + i;
      env.advance(1);
      await tickFor(t, 1000);
      shots['tick' + i] = observe(env);
      assert.equal(env.pill.textContent, 'Aguardando abertura…');
      assertRing(env, true, 'DURANTE playing tick ' + i);
    }
    env.video.readyState = 1;
    await tickFor(t, 1000);
    shots.stall = observe(env);
    assertRing(env, false, 'DURANTE stall');
    env.video.readyState = 4;
    env.video.dispatchEvent({ type: 'playing', target: env.video });
    shots.playing = observe(env);
    assertRing(env, true, 'DEPOIS playing');
    env.video.paused = true;
    env.video.dispatchEvent({ type: 'pause', target: env.video });
    shots.paused = observe(env);
    assertRing(env, false, 'DEPOIS paused without data ahead');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

test('parity: frozen readyState=2 picture opens the overlay with the ring (S6)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({
      mode,
      markers: MARKERS,
      frontier: 120,
      paused: false,
      readyState: 2,
      initialTime: 12,
    });
    await flush();
    const shots = {};
    await tickFor(t, 1000);
    shots.before = observe(env);
    assert.equal(env.overlay.hidden, true, 'ANTES: overlay hidden');
    assertRing(env, true, 'ANTES: ring hidden');
    await tickFor(t, 4000);
    shots.frozen = observe(env);
    assert.equal(env.overlay.hidden, false, 'DURANTE: overlay open');
    assertRing(env, false, 'DURANTE: ring accompanies overlay');
    env.video.dispatchEvent({ type: 'playing', target: env.video });
    shots.playing = observe(env);
    assert.equal(env.overlay.hidden, true, 'DEPOIS playing: overlay hidden');
    assertRing(env, true, 'DEPOIS playing: ring hidden');
    await tickFor(t, 4000);
    shots.frozen2 = observe(env);
    assert.equal(env.overlay.hidden, false, 'second freeze: overlay visible');
    assertRing(env, false, 'second freeze: ring spinning');
    env.advance(1);
    await tickFor(t, 1000);
    shots.advance = observe(env);
    assert.equal(env.overlay.hidden, true, 'advance: overlay hidden');
    assertRing(env, true, 'advance: ring hidden');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

/* ------------------------------------------------------------- skip pill */

test('parity: skip-intro waiting and landing match', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({ mode, markers: LONG_MARKERS, frontier: 120, initialTime: 80 });
    await flush();
    const shots = {};
    placeInsideIntro(env, 80);
    shots.before = observe(env);
    assert.equal(env.pill.hidden, false, 'pill offered inside intro');
    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    shots.click = observe(env);
    assert.equal(env.pill.textContent, 'Aguardando abertura…', 'pill waits');
    assert.equal(env.pill.hidden, false, 'pill stays while waiting');
    assert.equal(env.video.currentTime, 120, 'playhead clamps to frontier');
    assert.equal(env.fetch.seekPosts().length, 1, 'held jump demands production');
    assert.deepEqual(JSON.parse(env.fetch.seekPosts()[0].body), { seconds: 162 });
    await tickFor(t, 1300);
    shots.waiting = observe(env);
    assert.equal(env.pill.textContent, 'Aguardando abertura…');
    assert.equal(env.video.currentTime, 120, 'still parked on the frontier');
    env.frontier.end = 168;
    env.buffered.ranges = [[0, 168]];
    await tickFor(t, 2500);
    shots.landed = observe(env);
    assert.equal(env.video.currentTime, 162, 'lands exactly on intro end');
    assert.equal(env.pill.hidden, true, 'pill leaves after landing');
    assert.equal(env.fetch.seekPosts().length, 1, 'no extra demand once covered and buffered');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

test('parity: skip-intro second press cancels without a forgotten jump', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({ mode, markers: LONG_MARKERS, frontier: 120, initialTime: 80 });
    await flush();
    const shots = {};
    placeInsideIntro(env, 80);
    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    assert.equal(env.pill.textContent, 'Aguardando abertura…');
    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    shots.canceled = observe(env);
    assert.equal(env.pill.textContent, 'Pular abertura', 'label goes back to the action');
    assert.equal(env.pill.hidden, false);
    env.frontier.end = 168;
    env.buffered.ranges = [[0, 168]];
    await tickFor(t, 3000);
    shots.final = observe(env);
    assert.equal(env.video.currentTime, 120, 'no forgotten jump is applied');
    assert.equal(env.fetch.seekPosts().length, 1, 'no new demand after cancel');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

test('parity: skip-intro immediate complete-file skip and hidden-HUD focus match', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function runImmediate(mode) {
    const env = setup({
      mode,
      markers: LONG_MARKERS,
      frontier: 1422,
      buffered: [[0, 1422]],
      initialTime: 80,
    });
    env.video.duration = 1422;
    await flush();
    placeInsideIntro(env, 80);
    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    const shot = observe(env);
    assert.equal(env.video.currentTime, 162, 'complete file skips at once');
    assert.equal(env.pill.hidden, true, 'no waiting state left');
    assert.equal(env.fetch.seekPosts().length, 0, 'buffered target needs no demand');
    env.player.destroy();
    return shot;
  }
  async function runFocus(mode) {
    const markers = {
      duration: 1422,
      chapters: [
        { start: 0, end: 29.029, title: 'Intro' },
        { start: 29.029, end: 1422, title: 'Main' },
      ],
      intro: { start: 0, end: 29.029 },
      outro: null,
      source: 'chapters',
    };
    const env = setup({
      mode,
      markers,
      frontier: 1422,
      buffered: [[0, 1422]],
      initialTime: 29.5,
    });
    await flush();
    const active = env.doc.activeElement;
    if (active && typeof active.blur === 'function') active.blur();
    env.$('.pl-stage').classList.add('is-idle');
    env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
    placeInsideIntro(env, 3);
    const shot = observe(env);
    assert.equal(env.pill.hidden, false, 'pill returns inside intro');
    assert.equal(env.doc.activeElement, env.pill, 'hidden HUD lets the pill take the focus');
    assert.equal(env.player.handleKey('Enter'), true);
    const after = observe(env);
    assert.ok(Math.abs(env.video.currentTime - 29.029) < 0.01, 'Enter jumps to intro end');
    assert.equal(env.pill.hidden, true, 'pill leaves after jump');
    env.player.destroy();
    return { shot, after };
  }
  const immediateOff = await runImmediate(MODES[0]);
  const immediateOn = await runImmediate(MODES[1]);
  assert.deepEqual(immediateOn, immediateOff);
  const focusOff = await runFocus(MODES[0]);
  const focusOn = await runFocus(MODES[1]);
  assert.deepEqual(focusOn, focusOff);
});

/* ----------------------------------------------------- player-chrome drag */

test('parity: slider drag is visual and commits one demand on release (DR1)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({ mode, markers: MARKERS, frontier: 120, buffered: [[0, 120]] });
    await flush();
    const shots = {};
    const rect = env.bar.getBoundingClientRect();
    const at = (ratio) => rect.width * ratio;
    shots.before = observe(env);
    assert.equal(env.fetch.seekPosts().length, 0);
    assert.equal(env.sets.length, 0);
    env.bar.dispatchEvent({ type: 'pointerdown', target: env.bar, clientX: at(0.02), button: 0, pointerId: 1 });
    shots.down = observe(env);
    assert.equal(env.sets.length, 0, 'pointerdown does not seek');
    assert.equal(env.fetch.seekPosts().length, 0, 'pointerdown does not demand');
    let ratio = 0.02;
    for (let i = 0; i < 12; i += 1) {
      ratio = 0.02 + (0.82 - 0.02) * ((i + 1) / 12);
      env.bar.dispatchEvent({ type: 'pointermove', target: env.bar, clientX: at(ratio), button: 0, pointerId: 1 });
    }
    shots.move = observe(env);
    assert.equal(env.sets.length, 0, 'DURANTE: currentTime untouched');
    assert.equal(env.fetch.seekPosts().length, 0, 'DURANTE: zero demand POSTs');
    assert.equal(env.$('#pl-seek-thumb').style.left, '82.000%');
    assert.equal(env.$('#pl-seek-played').style.width, '82.00%');
    assert.equal(env.$('#pl-time-now').textContent, '8:44');
    assert.equal(env.$('#pl-seek').getAttribute('aria-valuenow'), '82');
    assert.match(env.$('#pl-seek').getAttribute('aria-valuetext'), /^8:44 de 10:40/);
    env.bar.dispatchEvent({ type: 'pointerup', target: env.bar, clientX: at(0.82), button: 0, pointerId: 1 });
    shots.up = observe(env);
    assert.equal(env.fetch.seekPosts().length, 1, 'DEPOIS: exactly one demand');
    assert.deepEqual(JSON.parse(env.fetch.seekPosts()[0].body), { seconds: 640 * 0.82 });
    assert.equal(env.sets.length, 1, 'DEPOIS: exactly one currentTime write');
    assert.equal(env.video.currentTime, 120, 'element clamps to frontier');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

test('parity: pointerdown cancels a pending seek before the drag commits (DR3)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({ mode, markers: MARKERS, frontier: 120, buffered: [[0, 120]] });
    await flush();
    const shots = {};
    seekBar(env, 300);
    shots.seek = observe(env);
    assert.equal(env.fetch.seekPosts().length, 1);
    assert.equal(env.video.currentTime, 120);
    const setsBefore = env.sets.length;
    const rect = env.bar.getBoundingClientRect();
    env.bar.dispatchEvent({ type: 'pointerdown', target: env.bar, clientX: rect.width * 0.5, button: 0, pointerId: 1 });
    env.bar.dispatchEvent({ type: 'pointermove', target: env.bar, clientX: rect.width * 0.5, button: 0, pointerId: 1 });
    shots.down = observe(env);
    assert.equal(env.sets.length, setsBefore, 'pointerdown cancels instead of seeking');
    env.frontier.end = 640;
    env.buffered.ranges = [[0, 640]];
    await tickFor(t, 2500);
    shots.dragging = observe(env);
    assert.equal(env.sets.length, setsBefore, 'cancelled guard does not reapply 300');
    assert.equal(env.video.currentTime, 120, 'playhead stays while dragging');
    assert.equal(env.fetch.seekPosts().length, 1, 'no new demand during drag');
    assert.equal(env.$('#pl-seek-thumb').style.left, '50.000%');
    env.bar.dispatchEvent({ type: 'pointerup', target: env.bar, clientX: rect.width * 0.5, button: 0, pointerId: 1 });
    shots.up = observe(env);
    assert.equal(env.sets.length, setsBefore + 1, 'one seek on release');
    assert.equal(env.video.currentTime, 320, 'release target 50% = 320 s');
    assert.equal(env.fetch.seekPosts().length, 1, 'buffered target needs no new demand');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

/* ----------------------------------------------------- ring-spinning / chrome */

test('parity: frozen ring, percentage label, seeking grace and waiting events match', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  async function run(mode) {
    const env = setup({
      mode,
      markers: { duration: 600 },
      percentDone: 0.42,
      frontier: 600,
      paused: false,
      readyState: 0,
      initialTime: 12,
    });
    await flush();
    const shots = {};
    await tickFor(t, 6000);
    shots.frozen = observe(env);
    assertRing(env, false, 'DURANTE frozen picture');
    assert.equal(env.$('.seek-ring-label').textContent, '42,0%', 'percentage in the ring');
    env.video.readyState = 3;
    env.setTime(12.5);
    await tickFor(t, 1500);
    shots.advanced = observe(env);
    assertRing(env, true, 'DEPOIS picture advanced');

    const seek = { on: true };
    Object.defineProperty(env.video, 'seeking', {
      configurable: true,
      get: () => seek.on,
      set: () => {},
    });
    env.video.paused = false;
    env.video.readyState = 2;
    env.setTime(20);
    env.video.dispatchEvent({ type: 'seeking', target: env.video });
    shots.seeking = observe(env);
    assertRing(env, true, 'seeking grace hides the ring');
    t.mock.timers.tick(300);
    await flush();
    shots.slow = observe(env);
    assertRing(env, false, 'slow seek shows the ring');
    seek.on = false;
    env.video.readyState = 4;
    env.video.dispatchEvent({ type: 'seeked', target: env.video });
    shots.seeked = observe(env);
    assertRing(env, true, 'seeked hides the ring');

    env.video.readyState = 1;
    env.video.dispatchEvent({ type: 'waiting', target: env.video });
    shots.waiting = observe(env);
    assertRing(env, false, 'waiting event shows the ring');
    env.video.readyState = 4;
    env.video.dispatchEvent({ type: 'playing', target: env.video });
    shots.playing = observe(env);
    assertRing(env, true, 'playing hides the ring');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

test('parity: chapter drawer and caption settings modal chrome match', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({ mode, markers: MARKERS, frontier: TOTAL, buffered: [[0, TOTAL]] });
    await flush();
    const shots = {};
    shots.boot = observe(env);
    assert.equal(env.$('#pl-seek').querySelectorAll('.seek-chapter-tick').length, 2, 'non-zero chapters are ticks');
    const foot = env.$('.seek-peek');
    assert.ok(foot, 'drawer foot exists');
    foot.click();
    await flush();
    shots.drawer = observe(env);
    const strip = env.$('.seek-strip');
    assert.ok(strip, 'drawer opened');
    assert.equal(strip.querySelectorAll('.seek-strip-card').length, 2, 'one card per chapter');
    const gear = env.$('#pl-cfg');
    assert.ok(gear, 'settings gear exists');
    gear.click();
    await flush();
    shots.modal = observe(env);
    assert.equal(env.$('#cfg-scrim').hidden, false, 'modal opened');
    assert.equal(gear.getAttribute('aria-expanded'), 'true');
    assert.equal(env.player.handleKey('Escape'), true);
    shots.closed = observe(env);
    assert.equal(env.$('#cfg-scrim').hidden, true, 'modal closed');
    assert.equal(gear.getAttribute('aria-expanded'), 'false');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

/* ---------------------------------------- documented pre-6.2 flag-on gaps */

test('pinned gap: seek from loading is dropped flag-on while legacy applies it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({
      mode,
      target: LOCAL,
      markers: MARKERS,
      frontier: 120,
      initialTime: 0,
    });
    await flush();
    const before = observe(env);
    assert.equal(before.hintText, 'este navegador não reproduz HLS.', 'local fallback hint');
    if (mode.name === 'on') {
      assert.equal(env.player.stateEngine.getState().value, 'loading.manifest', 'flag on still loading');
    } else {
      assert.equal(env.player.stateEngine, null);
    }
    seekBar(env, 300);
    const after = observe(env);
    if (mode.name === 'off') {
      assert.equal(after.sets.length, 1, 'legacy applies the target even while loading');
      assert.equal(after.currentTime, 120, 'legacy clamps to the frontier');
      assert.equal(env.fetch.seekPosts().length, 1, 'legacy demands production');
      assert.deepEqual(JSON.parse(env.fetch.seekPosts()[0].body), { seconds: 300 });
    } else {
      assert.equal(after.sets.length, 0, 'flag on rejects SEEK from loading');
      assert.equal(after.currentTime, 0, 'flag on drops the target');
      assert.equal(env.fetch.seekPosts().length, 0, 'flag on posts no demand');
      assert.equal(env.player.stateEngine.getState().value, 'loading.manifest', 'state unchanged');
      assert.equal(env.player.stateEngine.getState().epochId, 1, 'no new epoch from forbidden SEEK');
    }
    env.player.destroy();
    return { before, after };
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  // Everything visible except the seek application is identical.
  assert.equal(on.before.hintText, off.before.hintText);
  assert.equal(on.after.calls.filter((c) => c.method === 'DELETE').length,
    off.after.calls.filter((c) => c.method === 'DELETE').length);
});

test('pinned gap: seek from ended/error is dropped flag-on while legacy applies it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode, kind) {
    const env = setup({
      mode,
      markers: MARKERS,
      frontier: 640,
      buffered: [[0, 640]],
      initialTime: 100,
    });
    await flush();
    if (kind === 'ended') {
      env.video.dispatchEvent({ type: 'ended', target: env.video });
    } else {
      env.video.error = { code: 4 };
      env.video.dispatchEvent({ type: 'error', target: env.video });
    }
    const before = observe(env);
    if (kind === 'error') assert.equal(before.hintText, 'erro ao carregar o stream.');
    const stateBefore = env.player.stateEngine ? env.player.stateEngine.getState().value : null;
    if (mode.name === 'on') assert.equal(stateBefore, kind === 'ended' ? 'ended' : 'error');
    seekBar(env, 300);
    const after = observe(env);
    if (mode.name === 'off') {
      assert.equal(after.sets.length, before.sets.length + 1, 'legacy applies seek from ' + kind);
      assert.equal(after.currentTime, 300, 'legacy moves playhead');
      assert.equal(env.fetch.seekPosts().length, 0, 'buffered seek needs no demand');
    } else {
      assert.equal(after.sets.length, before.sets.length, 'flag on rejects SEEK from ' + kind);
      assert.equal(after.currentTime, 100, 'flag on leaves playhead');
      assert.equal(env.fetch.seekPosts().length, 0);
      assert.equal(env.player.stateEngine.getState().value, stateBefore, 'state unchanged');
    }
    env.player.destroy();
    return { before, after };
  }
  for (const kind of ['ended', 'error']) {
    const off = await run(MODES[0], kind);
    const on = await run(MODES[1], kind);
    assert.equal(on.before.hintText, off.before.hintText, kind + ': hint parity outside the seek');
  }
});

test('pinned gap: retry from stalled falls back to startHls and stays stalled flag-on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({
      mode,
      markers: MARKERS,
      frontier: 120,
      paused: false,
      readyState: 4,
      initialTime: 50,
    });
    await flush();
    env.video.dispatchEvent({ type: 'waiting', target: env.video });
    const shots = {};
    shots.stalled = observe(env);
    if (mode.name === 'on') assert.equal(env.player.stateEngine.getState().value, 'stalled');
    env.retry.dispatchEvent({ type: 'click', target: env.retry });
    shots.retry = observe(env);
    assert.equal(env.video.src, BASE + '/stream/' + TORRENT.hash + '/0?token=' + TOKEN, 'retry reloaded the source');
    if (mode.name === 'off') {
      assert.equal(env.player.stateEngine, null);
    } else {
      assert.equal(env.player.stateEngine.getState().value, 'stalled',
        'flag on stay stalled after rejected LOAD + fallback startHls');
    }
    // The next buffer-ready event converges flag-on to ready.playing.
    env.video.dispatchEvent({ type: 'playing', target: env.video });
    shots.playing = observe(env);
    if (mode.name === 'on') assert.equal(env.player.stateEngine.getState().value, 'ready.playing');
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});

test('pinned gap: standalone cancelSeek leaves flag-on state stale until next SEEK', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  async function run(mode) {
    const env = setup({
      mode,
      markers: LONG_MARKERS,
      frontier: 120,
      initialTime: 80,
    });
    await flush();
    placeInsideIntro(env, 80);
    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    if (mode.name === 'on') {
      assert.equal(env.player.stateEngine.getState().value, 'seeking.requesting');
    }
    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    const shots = {};
    shots.canceled = observe(env);
    assert.equal(env.pill.textContent, 'Pular abertura');
    if (mode.name === 'on') {
      assert.equal(env.player.stateEngine.getState().value, 'seeking.requesting',
        'pinned debt: standalone cancelSeek does not reconcile the chart state');
      assert.equal(env.player.stateEngine.seekView().pending, true,
        'pinned debt: seekView still reports pending while UI cancelled');
    }
    env.frontier.end = 168;
    env.buffered.ranges = [[0, 168]];
    await tickFor(t, 3000);
    shots.afterTick = observe(env);
    assert.equal(env.video.currentTime, 120, 'cancelled guard never reapplies the target');
    assert.equal(env.fetch.seekPosts().length, 1);
    if (mode.name === 'on') {
      assert.equal(env.player.stateEngine.getState().value, 'seeking.requesting');
    }
    // A later SEEK is accepted from seeking and converges the chart.
    env.frontier.end = 1422;
    env.buffered.ranges = [[0, 1422]];
    seekBar(env, 100, 1422);
    shots.nextSeek = observe(env);
    assert.equal(env.video.currentTime, 100);
    if (mode.name === 'on') {
      const state = env.player.stateEngine.getState();
      assert.equal(state.value, 'seeking.requesting', 'next SEEK accepted with a fresh epoch');
      assert.equal(state.epochId, 3, 'epoch started on initial SEEK and next SEEK');
    }
    env.player.destroy();
    return shots;
  }
  const off = await run(MODES[0]);
  const on = await run(MODES[1]);
  assert.deepEqual(on, off);
});
