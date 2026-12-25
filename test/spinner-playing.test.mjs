/*
 * The loading ring never spins while the video is actually playing (spec 49).
 *
 * Three measured paths kept `#seek-ring` up with the <video> advancing
 * (`paused=false`, `readyState=4`, `currentTime` moving):
 *
 *   1. `seekPending` had unconditional priority (a seek beyond the produced
 *      frontier, or a `hold` from the opening pill);
 *   2. a backward seek got stuck in `retry` because the guard never accepted
 *      normal playback drift after applying `currentTime = goal`;
 *   3. stale `mediaGap`/`seekSlow` latches survived when `seeked` was lost.
 *
 * The mount is the shipped bundle with the dom-stub <video> whose `currentTime`
 * clamps to the produced frontier, exactly like hls.js on an EVENT playlist.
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

const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

/* Smaller than the 1 s engine tick so overdue timers are not stretched. */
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
    let path = full.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    try { path = new URL(full).pathname; } catch (e) { /* relative URL */ }
    const entry = { url: full, path, method, body: opts.body };
    calls.push(entry);
    if (path.indexOf('/hls/seek') >= 0) {
      const payload = options.seekPayload || { ok: true };
      return typeof payload === 'function'
        ? payload(entry)
        : Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve(payload),
          text: () => Promise.resolve(JSON.stringify(payload)),
        });
    }
    if (path.indexOf('/markers/') >= 0) {
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve(MARKERS),
        text: () => Promise.resolve(JSON.stringify(MARKERS)),
      });
    }
    if (path.indexOf('/api/torrents') >= 0) {
      const payload = {
        torrents: [{
          hash: TORRENT.hash,
          name: 'Show S01E02 1080p',
          files: [{ index: 0, name: 'Show S01E02 1080p.mkv' }],
          percentDone: options.percentDone === undefined ? 0.08 : options.percentDone,
          peersConnected: 7,
          rateDownload: 1200000,
          status: 4,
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
  return impl;
}

function setup(options = {}) {
  const { doc } = createDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const fetchImpl = makeFetch(options);
  const player = mount(container, {
    baseUrl: BASE,
    token: TOKEN,
    target: options.target || TORRENT,
    autoplay: false,
    fetch: fetchImpl,
  });
  const wrap = container.children[0];
  const video = wrap.querySelector('video');
  const ring = wrap.querySelector('#seek-ring');
  const pill = wrap.querySelector('#seek-skip-intro');
  const bar = wrap.querySelector('#pl-seek');
  const frontier = { end: options.frontier === undefined ? 120 : options.frontier };
  video.seekable = { length: 1, start: () => 0, end: () => frontier.end };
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
  const setTime = (seconds) => { time = Math.min(Math.max(0, Number(seconds) || 0), frontier.end); };
  const advance = (delta) => { time = Math.min(time + Number(delta || 0), frontier.end); };
  return {
    doc, container, player, wrap, video, ring, pill, bar, frontier,
    fetch: fetchImpl, sets, setTime, advance,
  };
}

function seekBar(env, seconds) {
  const rect = env.bar.getBoundingClientRect();
  const clientX = (seconds / TOTAL) * rect.width;
  env.bar.dispatchEvent({ type: 'pointerdown', target: env.bar, clientX, button: 0, pointerId: 1 });
  env.bar.dispatchEvent({ type: 'pointerup', target: env.bar, clientX, button: 0, pointerId: 1 });
}

function assertHidden(env, message) {
  assert.equal(env.ring.hidden, true, message + ': ring hidden');
  assert.equal(env.ring.classList.contains('is-spinning'), false, message + ': no is-spinning');
}

function assertSpinning(env, message) {
  assert.equal(env.ring.hidden, false, message + ': ring visible');
  assert.equal(env.ring.classList.contains('is-spinning'), true, message + ': is-spinning');
}

function setBuffered(video, ranges) {
  video.buffered = {
    length: ranges.length,
    start: (i) => ranges[i][0],
    end: (i) => ranges[i][1],
  };
}

/* S1: seek beyond the produced frontier while the video plays. The guard keeps
   the target and the production demand keeps repeating, but the ring stays
   hidden; once production covers the target the playhead lands and the ring
   is still hidden. */
test('S1: a seek beyond the frontier keeps the ring hidden while the video plays', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 120 });
  try {
    env.video.paused = false;
    env.video.readyState = 4;
    env.setTime(120);
    await flush();
    assertHidden(env, 'ANTES: playing with data');

    seekBar(env, 300);
    assert.equal(env.video.currentTime, 120, 'the element clamps to the frontier');
    assert.equal(env.fetch.seekPosts().length, 1, 'DURANTE: the production demand was posted');

    // The picture advances 120 -> 122 while production still covers only that
    // prefix: the guard target is alive and the ring must stay hidden.
    for (let i = 1; i <= 3; i++) {
      env.frontier.end = 120 + i;
      env.advance(1);
      await tickFor(t, 1000);
      assertHidden(env, 'DURANTE tick ' + i);
    }
    assert.ok(env.fetch.seekPosts().length >= 2,
      'the guard target stayed alive and the demand was resent, got ' + env.fetch.seekPosts().length);

    // Production reaches the target: the guard re-applies it and lands.
    env.frontier.end = 310;
    await tickFor(t, 2300);
    assert.equal(env.video.currentTime, 300, 'DEPOIS: the playhead lands on the target');
    assertHidden(env, 'DEPOIS: landed');
  } finally {
    env.player.destroy();
  }
});

/* S2: the opening pill held beyond the frontier while the video plays. The
   pill says it is waiting, the ring stays hidden; when the video stalls or
   pauses without data ahead, the ring comes back. */
test('S2: a held opening pill keeps the ring hidden while playing, shown on stall/pause', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 120 });
  try {
    env.video.paused = false;
    env.video.readyState = 4;
    env.setTime(100);
    await flush();

    env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
    assert.equal(env.pill.hidden, false, 'ANTES: the opening pill is offered');

    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    assert.equal(env.video.currentTime, 120, 'the seek clamps to the frontier');
    assert.equal(env.pill.textContent, 'Aguardando abertura…', 'DURANTE: the pill says it waits');

    for (let i = 1; i <= 2; i++) {
      env.frontier.end = 120 + i;
      env.advance(1);
      await tickFor(t, 1000);
      assert.equal(env.pill.textContent, 'Aguardando abertura…', 'the pill still waits at tick ' + i);
      assertHidden(env, 'DURANTE playing tick ' + i);
    }

    // The picture stops for lack of data: the ring appears.
    env.video.readyState = 1;
    await tickFor(t, 1000);
    assertSpinning(env, 'DURANTE stall');

    // Data is back and the picture plays: hidden again.
    env.video.readyState = 4;
    env.video.dispatchEvent({ type: 'playing', target: env.video });
    assertHidden(env, 'DEPOIS playing');

    // Paused with no data ahead and download incomplete: the ring appears.
    env.video.paused = true;
    env.video.dispatchEvent({ type: 'pause', target: env.video });
    assertSpinning(env, 'DEPOIS paused without data ahead');
  } finally {
    env.player.destroy();
  }
});

/* S3 (positive pin): a pending seek with the picture stopped or without data
   (paused, readyState < 2, or a seek in course) still shows the spinning ring. */
test('S3: a pending seek with no data or a seek in course still spins the ring', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 120 });
  try {
    env.video.paused = true;
    env.video.readyState = 1;
    env.setTime(100);
    await flush();

    seekBar(env, 300);
    assertSpinning(env, 'paused and readyState < 2');

    // A seek in course (video.seeking) also counts as waiting even while the
    // element reports playing and data.
    const seekFlag = { on: false };
    Object.defineProperty(env.video, 'seeking', {
      configurable: true,
      get: () => seekFlag.on,
      set: () => {},
    });
    env.video.paused = false;
    env.video.readyState = 4;
    seekFlag.on = true;
    await tickFor(t, 1000);
    assertSpinning(env, 'playing but video.seeking is true');
  } finally {
    env.player.destroy();
  }
});

/* S4a: a lost `seeked` leaves `seekSlow` behind; `playing` clears it. */
test('S4a: stale seekSlow is cleared by playing without seeked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 400 });
  try {
    const video = env.video;
    const seekFlag = { on: true };
    Object.defineProperty(video, 'seeking', {
      configurable: true,
      get: () => seekFlag.on,
      set: () => {},
    });
    video.paused = false;
    video.readyState = 2;
    env.setTime(10.3);
    await flush();

    // Arm seekSlow through the real grace timer, then lose the `seeked` event.
    video.dispatchEvent({ type: 'seeking', target: video });
    assert.equal(env.ring.hidden, true, 'ANTES: grace period hides the ring');
    t.mock.timers.tick(300);
    await flush();
    assertSpinning(env, 'DURANTE: slow seek');

    // The element resumes playing without ever firing `seeked`.
    seekFlag.on = false;
    video.readyState = 4;
    env.advance(1);
    video.dispatchEvent({ type: 'playing', target: video });
    assertHidden(env, 'DEPOIS playing without seeked');
  } finally {
    env.player.destroy();
  }
});

/* S4b: the same stale seekSlow clears when currentTime advances between ticks
   with no event at all. */
test('S4b: stale seekSlow is cleared by currentTime advancing between ticks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 400 });
  try {
    const video = env.video;
    const seekFlag = { on: true };
    Object.defineProperty(video, 'seeking', {
      configurable: true,
      get: () => seekFlag.on,
      set: () => {},
    });
    video.paused = false;
    video.readyState = 2;
    env.setTime(10.3);
    await flush();

    video.dispatchEvent({ type: 'seeking', target: video });
    t.mock.timers.tick(300);
    await flush();
    assertSpinning(env, 'DURANTE: slow seek');
    await tickFor(t, 700);               // engine tick records the frozen position
    assertSpinning(env, 'still slow seek at the tick');

    seekFlag.on = false;
    video.readyState = 4;
    env.advance(1.2);                    // > 0.05 s between ticks
    await tickFor(t, 1000);
    assertHidden(env, 'DEPOIS currentTime advance clears seekSlow');
  } finally {
    env.player.destroy();
  }
});

/* S4c: `retry()` clears the seekSlow latch instead of inheriting it. */
test('S4c: retry does not inherit the stale seekSlow latch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 400 });
  try {
    const video = env.video;
    const seekFlag = { on: true };
    Object.defineProperty(video, 'seeking', {
      configurable: true,
      get: () => seekFlag.on,
      set: () => {},
    });
    video.paused = false;
    video.readyState = 2;
    env.setTime(10.3);
    await flush();

    video.dispatchEvent({ type: 'seeking', target: video });
    t.mock.timers.tick(300);
    await flush();
    assertSpinning(env, 'DURANTE: slow seek before retry');

    seekFlag.on = false;
    video.readyState = 4;
    const retryButton = env.wrap.querySelector('#player-retry');
    retryButton.dispatchEvent({ type: 'click', target: retryButton });
    await tickFor(t, 1000);
    assertHidden(env, 'DEPOIS retry does not inherit the latch');
  } finally {
    env.player.destroy();
  }
});

/* S4d: the mediaGap latch armed by `waiting`/`stalled` is cleared by `canplay`. */
test('S4d: mediaGap latch is cleared by canplay when data is back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 400 });
  try {
    const video = env.video;
    video.paused = false;
    video.readyState = 2;
    env.setTime(10);
    await flush();

    video.dispatchEvent({ type: 'waiting', target: video });
    assertSpinning(env, 'DURANTE: waiting latch');
    video.readyState = 4;
    video.dispatchEvent({ type: 'canplay', target: video });
    assertHidden(env, 'DEPOIS canplay clears mediaGap');
  } finally {
    env.player.destroy();
  }
});

/* S4e: the mediaGap latch armed by `stalled` is cleared when currentTime
   advances between ticks, even without a canplay event. */
test('S4e: mediaGap latch is cleared by currentTime advancing between ticks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 400 });
  try {
    const video = env.video;
    video.paused = false;
    video.readyState = 2;
    env.setTime(10);
    await flush();

    video.dispatchEvent({ type: 'stalled', target: video });
    assertSpinning(env, 'DURANTE: stalled latch');
    await tickFor(t, 1000);
    assertSpinning(env, 'still stalled at the tick');

    env.advance(1);
    await tickFor(t, 1000);
    assertHidden(env, 'DEPOIS currentTime advance clears mediaGap');
  } finally {
    env.player.destroy();
  }
});

/* S4f: `canplay` while the element is still `seeking` must not clear the
   latches or hide a positive seek state; once the seek ends, the ring hides. */
test('S4f: canplay while video.seeking keeps the positive seek ring visible', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 120 });
  try {
    const video = env.video;
    const seekFlag = { on: true };
    Object.defineProperty(video, 'seeking', {
      configurable: true,
      get: () => seekFlag.on,
      set: () => {},
    });
    video.paused = false;
    video.readyState = 4;
    env.setTime(100);
    await flush();

    seekBar(env, 300);
    await tickFor(t, 1000);
    assertSpinning(env, 'DURANTE: pending seek with video.seeking');

    // canplay while still seeking: the positive seek state stays visible.
    video.dispatchEvent({ type: 'canplay', target: video });
    assertSpinning(env, 'canplay while seeking keeps pendingSeek ring');

    // Arm seekSlow too; canplay while seeking must not clear that latch either.
    video.readyState = 2;
    video.dispatchEvent({ type: 'seeking', target: video });
    t.mock.timers.tick(300);
    await flush();
    assertSpinning(env, 'DURANTE: slow seek while seeking');
    video.readyState = 4;
    video.dispatchEvent({ type: 'canplay', target: video });
    assertSpinning(env, 'canplay while seeking keeps seekSlow latch');

    // The seek ends: playing with data and no latches hides the ring.
    seekFlag.on = false;
    video.dispatchEvent({ type: 'seeked', target: video });
    assertHidden(env, 'DEPOIS seeked with data and playing');
  } finally {
    env.player.destroy();
  }
});

/* S5: backward seek covered by production while the video plays. After one
   retry the guard accepts normal playback drift, lands, and stops rewinding
   the playhead every tick; the ring stays hidden throughout. */
test('S5: a backward seek lands after one retry without repeated rewinds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 400 });
  try {
    env.video.paused = false;
    env.video.readyState = 4;
    env.setTime(300);
    await flush();

    seekBar(env, 200);
    assert.equal(env.video.currentTime, 200, 'the backward seek is applied');
    const before = env.sets.length;

    // One second of playback after the seek: the first tick sees 201 and
    // retries once (re-applying currentTime = 200).
    env.advance(1);
    await tickFor(t, 1000);
    assertHidden(env, 'DURANTE first tick (retry)');
    assert.equal(env.video.currentTime, 200, 'the single retry rewinds to the target');

    // The next ticks see normal playback drift and land, never rewinding again.
    for (let i = 1; i <= 3; i++) {
      env.advance(1);
      const expected = 200 + i;
      await tickFor(t, 1000);
      assertHidden(env, 'DEPOIS tick ' + i);
      assert.equal(env.video.currentTime, expected, 'the playhead keeps advancing at tick ' + i);
    }
    const rewinds = env.sets.slice(before).filter((value) => value <= 200.5).length;
    assert.equal(rewinds, 1, 'exactly one retry re-applied the backward seek');
  } finally {
    env.player.destroy();
  }
});

/* S6 (manager regression): a frozen picture at readyState=2 with no `waiting`/
   `stalled` event still opens the waiting overlay after WAIT_MS (4 s). The
   ring accompanies that overlay; once the picture plays/advances, both hide. */
test('S6: a frozen readyState=2 picture opens the overlay with the ring spinning', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 120 });
  try {
    const video = env.video;
    const overlay = env.wrap.querySelector('#pl-waiting');
    video.paused = false;
    video.readyState = 2;
    env.setTime(12);
    await flush();

    // First tick records the frozen position; the next 4 s hit WAIT_MS.
    await tickFor(t, 1000);
    assert.equal(overlay.hidden, true, 'ANTES: overlay hidden');
    assertHidden(env, 'ANTES: no event, still hidden during the wait clock');

    await tickFor(t, 4000);
    assert.equal(overlay.hidden, false, 'DURANTE: frozen picture opens the waiting overlay');
    assertSpinning(env, 'DURANTE: ring accompanies the waiting overlay');

    // A `playing` event clears the wait and both overlays.
    video.dispatchEvent({ type: 'playing', target: video });
    assert.equal(overlay.hidden, true, 'DEPOIS playing: overlay hidden');
    assertHidden(env, 'DEPOIS playing: ring hidden');

    // Freeze again, then let the playhead advance between ticks.
    await tickFor(t, 4000);
    assert.equal(overlay.hidden, false, 'DURANTE second freeze: overlay visible');
    assertSpinning(env, 'DURANTE second freeze: ring spinning');
    env.advance(1);
    await tickFor(t, 1000);
    assert.equal(overlay.hidden, true, 'DEPOIS advance: overlay hidden');
    assertHidden(env, 'DEPOIS advance: ring hidden');
  } finally {
    env.player.destroy();
  }
});

/* S7 (finding 1a): paused with the download complete and data buffered ahead
   must hide the ring, even if a `waiting` latch was armed while playing. */
test('S7: pausing after a waiting latch with buffered complete download hides the ring', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 120, percentDone: 1 });
  try {
    const video = env.video;
    video.paused = false;
    video.readyState = 2;
    env.setTime(10);
    setBuffered(video, [[0, 98]]);        // 88 s buffered ahead
    await flush();
    assertHidden(env, 'ANTES: playing with data');

    video.dispatchEvent({ type: 'waiting', target: video });
    assertSpinning(env, 'DURANTE: waiting latch while playing');

    video.paused = true;
    video.dispatchEvent({ type: 'pause', target: video });
    assertHidden(env, 'DEPOIS paused with 100% and 88 s buffered ahead');
    await tickFor(t, 1000);
    assertHidden(env, 'DEPOIS paused still hidden after a tick');
  } finally {
    env.player.destroy();
  }
});

/* S8 (finding 1b): paused with a stale seekSlow latch (aborted seek without
   `seeked`) and a complete buffered download must hide the ring too. */
test('S8: pausing with a stale seekSlow latch and buffered complete download hides the ring', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ frontier: 120, percentDone: 1 });
  try {
    const video = env.video;
    const seekFlag = { on: true };
    Object.defineProperty(video, 'seeking', {
      configurable: true,
      get: () => seekFlag.on,
      set: () => {},
    });
    video.paused = false;
    video.readyState = 2;
    env.setTime(10);
    setBuffered(video, [[0, 98]]);        // 88 s buffered ahead
    await flush();

    video.dispatchEvent({ type: 'seeking', target: video });
    t.mock.timers.tick(300);
    await flush();
    assertSpinning(env, 'DURANTE: slow seek while playing');

    // The seek is aborted (no `seeked`) and the video pauses.
    seekFlag.on = false;
    video.paused = true;
    video.dispatchEvent({ type: 'pause', target: video });
    assertHidden(env, 'DEPOIS paused with stale seekSlow and buffered data');
  } finally {
    env.player.destroy();
  }
});
