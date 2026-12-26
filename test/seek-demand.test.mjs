/*
 * Seek demand beyond the produced frontier (spec 47, player side).
 *
 * The mount is the shipped bundle with the dom-stub <video> and a fetch double
 * that records every request; the produced prefix is written to `seekable`,
 * the way hls.js reports an EVENT playlist. The `<video>` clamps `currentTime`
 * to that frontier, so a seek past it is exactly what the browser does.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createDocument } from './dom-stub.mjs';
import { mount } from '../packages/player-ui/dist/player-ui.js';

const BASE = 'http://host:8498';
const TOKEN = 's3cret';
const TORRENT = { kind: 'torrent', hash: 'abc123def456', index: 0 };
const LOCAL = { kind: 'local', ref: 'bG9jYWwvbW92aWUubXA0' };
// 640 keeps 60/300/162 at exact pixel ratios on the 320 px stub bar.
const TOTAL = 640;
const MARKERS = {
  duration: TOTAL,
  chapters: [
    { start: 0, end: 78, title: 'Part A' },
    { start: 78, end: 162, title: 'Opening' },
    { start: 162, end: 600, title: 'Part B' },
  ],
  intro: { start: 78, end: 162 },
  outro: null,
  source: 'chapters',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};
async function tickFor(t, ms, step = 250) {
  for (let left = ms; left > 0; left -= step) {
    t.mock.timers.tick(Math.min(step, left));
    await flush();
  }
}

function makeFetch(routes) {
  const calls = [];
  const impl = (url, init) => {
    const full = String(url);
    const opts = init || {};
    const method = String(opts.method || 'GET').toUpperCase();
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
      method,
      headers: Object.assign({}, opts.headers || {}),
      body: opts.body,
      at: Date.now(),
    };
    calls.push(entry);
    for (const [prefix, payload] of routes) {
      if (path.indexOf(prefix) >= 0) {
        if (typeof payload === 'function') return payload(entry);
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve(payload),
          text: () => Promise.resolve(JSON.stringify(payload)),
        });
      }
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
  const target = options.target || TORRENT;
  const { doc } = createDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const fetchImpl = makeFetch([
    ['/hls/seek', options.seekPayload || { ok: true }],
    ['/markers/', MARKERS],
    ['/api/torrents', { torrents: [{ hash: TORRENT.hash, status: 4, percentDone: 0.08 }] }],
  ]);
  const player = mount(container, {
    baseUrl: BASE,
    token: options.token === undefined ? TOKEN : options.token,
    target,
    autoplay: false,
    fetch: fetchImpl,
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
    set: (v) => {
      const next = Number(v);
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

test('P1: a seek beyond the produced frontier posts the demand and keeps the guard target', async () => {
  const env = setup();
  try {
    await sleep(60);
    assert.equal(env.fetch.seekPosts().length, 0, 'ANTES: no demand before the seek');

    seekBar(env, 300);
    const posts = env.fetch.seekPosts();
    assert.equal(posts.length, 1, 'DURANTE: one demand POST for the seek');
    const post = posts[0];
    assert.equal(post.path, '/api/torrents/' + TORRENT.hash + '/0/hls/seek');
    assert.ok(post.url.indexOf(BASE + '/api/torrents/') === 0, 'baseUrl applied, got ' + post.url);
    assert.match(post.url, /[?&]token=s3cret(?:&|$)/, 'token applied to the URL');
    assert.equal(post.headers['X-Player-Token'], TOKEN);
    assert.deepEqual(JSON.parse(post.body), { seconds: 300 });
    assert.equal(env.video.currentTime, 120, 'the element clamps to the frontier');
    assert.equal(env.fetch.calls.filter((c) => c.method === 'POST').length, 1, 'no other POST');

    // The guard remembered 300: production covering it re-applies the target.
    env.frontier.end = 310;
    env.buffered.ranges = [[0, 310]];
    await sleep(1300);
    assert.equal(env.video.currentTime, 300, 'DEPOIS: the remembered target lands');
    assert.equal(env.fetch.seekPosts().length, 1, 'no new demand once production covers it');
  } finally {
    env.player.destroy();
  }
});

test('P1 local: the demand goes to the local route with the ref and token', async () => {
  const env = setup({ target: LOCAL });
  try {
    await sleep(60);
    seekBar(env, 300);
    const posts = env.fetch.seekPosts();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, '/api/local/hls/seek');
    assert.match(posts[0].search, /[?&]ref=bG9jYWwvbW92aWUubXA0(?:&|$)/);
    assert.match(posts[0].search, /[?&]token=s3cret(?:&|$)/);
    assert.deepEqual(JSON.parse(posts[0].body), { seconds: 300 });
  } finally {
    env.player.destroy();
  }
});

test('P1 failure: a failed demand request is ignored and never breaks the seek', async () => {
  const env = setup({ seekPayload: () => Promise.reject(new Error('offline')) });
  try {
    await sleep(60);
    seekBar(env, 300);
    assert.equal(env.fetch.seekPosts().length, 1, 'the demand was attempted');
    assert.equal(env.video.currentTime, 120, 'the seek still reached the element');
    await sleep(20);
  } finally {
    env.player.destroy();
  }
});

test('P2: a seek inside the produced frontier posts no demand', async () => {
  const env = setup({ buffered: [[0, 120]] });
  try {
    await sleep(60);
    assert.equal(env.fetch.seekPosts().length, 0);
    seekBar(env, 60);
    assert.equal(env.video.currentTime, 60, 'the covered seek applies');
    assert.equal(env.fetch.seekPosts().length, 0, 'DURANTE: zero demand POSTs');
    await sleep(1100);
    assert.equal(env.fetch.seekPosts().length, 0, 'DEPOIS: still zero');
    assert.equal(env.video.currentTime, 60);
  } finally {
    env.player.destroy();
  }
});

test('P3: while waiting the demand repeats at most once per 2 s and stops when covered', async () => {
  const env = setup();
  try {
    await sleep(60);
    seekBar(env, 300);
    assert.equal(env.fetch.seekPosts().length, 1);

    await sleep(3300);
    const posts = env.fetch.seekPosts();
    assert.equal(posts.length, 2, 'DURANTE: one resend in the 2 s window');
    assert.deepEqual(JSON.parse(posts[1].body), { seconds: 300 });
    const gap = posts[1].at - posts[0].at;
    assert.ok(gap >= 1900, 'the resend respects the 2 s window, gap=' + gap);
    assert.equal(env.video.currentTime, 120, 'still waiting on the frozen frontier');

    env.frontier.end = 310;
    env.buffered.ranges = [[0, 310]];
    await sleep(2200);
    assert.equal(env.video.currentTime, 300, 'DEPOIS: the guard retry lands on the target');
    assert.equal(env.fetch.seekPosts().length, 2, 'no demand after production covers it');
  } finally {
    env.player.destroy();
  }
});

test('P4 cancel: cancelling the seek stops the demand', async () => {
  const env = setup();
  try {
    await sleep(60);
    env.video.currentTime = 80;
    env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
    const pill = env.wrap.querySelector('#seek-skip-intro');
    assert.equal(pill.hidden, false, 'the opening pill is offered');
    pill.dispatchEvent({ type: 'click', target: pill });
    assert.equal(env.fetch.seekPosts().length, 1, 'the held jump asks for production');
    assert.deepEqual(JSON.parse(env.fetch.seekPosts()[0].body), { seconds: 162 });
    assert.equal(pill.textContent, 'Aguardando abertura…');

    pill.dispatchEvent({ type: 'click', target: pill });
    assert.equal(pill.textContent, 'Pular abertura', 'the second press cancels the target');
    await sleep(3300);
    assert.equal(env.fetch.seekPosts().length, 1, 'DEPOIS: no new POST after cancelSeek');
    assert.equal(env.video.currentTime, 120, 'the playhead stays on the frontier');
  } finally {
    env.player.destroy();
  }
});

test('P4 destroy: destroying the player stops the demand', async () => {
  const env = setup();
  try {
    await sleep(60);
    seekBar(env, 300);
    assert.equal(env.fetch.seekPosts().length, 1);
    env.player.destroy();
    await sleep(3300);
    assert.equal(env.fetch.seekPosts().length, 1, 'DEPOIS: no new POST after destroy');
  } finally {
    env.player.destroy();
  }
});

/* PL1–PL5 (spec 51): a seek into a gap is seekable but not buffered, so it
   still needs the production demand; the guard must not call a forward skip
   over that gap a landing. */
test('PL1: a seek into an unbuffered gap posts the demand and applies the target', async () => {
  const env = setup({ frontier: 120, buffered: [] });
  try {
    await sleep(60);
    assert.equal(env.fetch.seekPosts().length, 0, 'ANTES: no demand');
    seekBar(env, 60);
    const posts = env.fetch.seekPosts();
    assert.equal(posts.length, 1, 'DURANTE: one demand for the unbuffered target');
    assert.deepEqual(JSON.parse(posts[0].body), { seconds: 60 });
    assert.equal(env.video.currentTime, 60, 'the target is applied');
    await sleep(1100);
    assert.equal(env.fetch.seekPosts().length, 1, 'DEPOIS: no extra demand while still waiting');
  } finally {
    env.player.destroy();
  }
});

test('PL2: a buffered seek inside the frontier posts no demand', async () => {
  const env = setup({ frontier: 120, buffered: [[0, 120]] });
  try {
    await sleep(60);
    assert.equal(env.fetch.seekPosts().length, 0, 'ANTES: no demand');
    seekBar(env, 60);
    assert.equal(env.video.currentTime, 60, 'the buffered seek applies');
    assert.equal(env.fetch.seekPosts().length, 0, 'DURANTE: zero demand POSTs');
    await sleep(1100);
    assert.equal(env.fetch.seekPosts().length, 0, 'DEPOIS: still zero');
    assert.equal(env.video.currentTime, 60);
  } finally {
    env.player.destroy();
  }
});

test('PL3: a forward skip over a hole does not land and re-demands the target', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  const env = setup({ frontier: 120, buffered: [[80, 104]] });
  try {
    await flush();
    seekBar(env, 40);
    assert.equal(env.fetch.seekPosts().length, 1, 'ANTES: the gap target asks for demand');
    assert.equal(env.video.currentTime, 40, 'the target is applied');
    // hls.js skipped the gap to the next real chunk ahead.
    env.video.currentTime = 82;
    await tickFor(t, 1000);
    assert.equal(env.video.currentTime, 40, 'DURANTE: the guard retries and re-applies the target');
    assert.equal(env.fetch.seekPosts().length, 1, 'no resend inside the 2 s window');
    // The skipped seek happens again; after the window a new demand goes out.
    env.video.currentTime = 82;
    await tickFor(t, 2000);
    assert.equal(env.video.currentTime, 40, 'the retry re-applies the target again');
    assert.equal(env.fetch.seekPosts().length, 2, 'DEPOIS: one new demand after 2 s');
    assert.deepEqual(JSON.parse(env.fetch.seekPosts()[1].body), { seconds: 40 });
  } finally {
    env.player.destroy();
  }
});

test('PL4: a buffered target lands and clears the guard with zero rewind', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  const env = setup({ frontier: 120, buffered: [[40, 44]] });
  try {
    await flush();
    seekBar(env, 40);
    env.video.currentTime = 40.2;
    const setsBefore = env.sets.length;
    assert.equal(env.fetch.seekPosts().length, 0, 'ANTES: buffered target needs no demand');
    await tickFor(t, 1000);
    assert.equal(env.video.currentTime, 40.2, 'the playhead stays on target');
    assert.equal(env.sets.length, setsBefore, 'zero rewind: currentTime was not set again');
    // The guard is cleared: a later forward position does not rewind to 40.
    env.buffered.ranges = [];
    env.video.currentTime = 50;
    const afterLanded = env.sets.length;
    await tickFor(t, 1000);
    assert.equal(env.sets.length, afterLanded, 'DEPOIS: guard cleared, no retry after landing');
    assert.equal(env.video.currentTime, 50, 'the playhead stays where it moved');
  } finally {
    env.player.destroy();
  }
});

test('PL5: wait/retry re-demands at most once per window and stops when covered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  const env = setup({ frontier: 120, buffered: [[0, 120]] });
  try {
    await flush();
    seekBar(env, 300);
    assert.equal(env.video.currentTime, 120, 'ANTES: clamps to the frozen frontier');
    assert.equal(env.fetch.seekPosts().length, 1, 'ANTES: initial demand');
    await tickFor(t, 4000);
    let posts = env.fetch.seekPosts();
    assert.equal(posts.length, 3, 'DURANTE: initial + two 2 s resends in 4 s');
    for (let i = 1; i < posts.length; i++) {
      assert.ok(posts[i].at - posts[i - 1].at >= 1900,
        'the resend respects the 2 s window, gap=' + (posts[i].at - posts[i - 1].at));
    }
    // Production covers the target and the segment is buffered: retry lands
    // and the demand stops.
    env.frontier.end = 310;
    env.buffered.ranges = [[0, 310]];
    await tickFor(t, 2000);
    posts = env.fetch.seekPosts();
    assert.equal(posts.length, 3, 'DEPOIS: no demand after the target is covered and buffered');
    assert.equal(env.video.currentTime, 300, 'DEPOIS: the playhead lands on the target');
    // The guard is cleared: a later forward skip does not rewind to 300 or
    // post another demand.
    env.buffered.ranges = [];
    env.video.currentTime = 305;
    const afterLanded = env.sets.length;
    await tickFor(t, 4000);
    assert.equal(env.fetch.seekPosts().length, 3, 'DEPOIS: no demand in later ticks');
    assert.equal(env.sets.length, afterLanded, 'DEPOIS: guard cleared, no rewind after landing');
    assert.equal(env.video.currentTime, 305, 'the playhead stays where it moved');
  } finally {
    env.player.destroy();
  }
});

test('seekBy goes through the same demand path', async () => {
  const env = setup({ buffered: [[0, 120]] });
  try {
    await sleep(60);
    for (let i = 0; i < 13; i++) env.player.handleKey('ArrowRight');
    const posts = env.fetch.seekPosts();
    assert.equal(posts.length, 1, 'only the step that crosses the frontier asks');
    assert.deepEqual(JSON.parse(posts[0].body), { seconds: 130 });
    assert.equal(posts[0].path, '/api/torrents/' + TORRENT.hash + '/0/hls/seek');
  } finally {
    env.player.destroy();
  }
});

/* SR5 (spec 51 real proof): a gap target behind the frontier is not buffered
   even when currentTime sits on it for an instant, and hls.js skips the hole
   to a real chunk far ahead. The guard must stay armed, keep retrying and
   keep re-demanding every 2 s until the real segment lands in the buffer. */
function seekBarTo(env, seconds, total) {
  const rect = env.bar.getBoundingClientRect();
  const clientX = (seconds / total) * rect.width;
  env.bar.dispatchEvent({ type: 'pointerdown', target: env.bar, clientX, button: 0, pointerId: 1 });
  env.bar.dispatchEvent({ type: 'pointerup', target: env.bar, clientX, button: 0, pointerId: 1 });
}

test('SR5: a momentary playhead on an unbuffered gap target keeps the guard armed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  const env = setup({ frontier: 120, buffered: [[80, 104]] });
  try {
    await flush();
    seekBar(env, 40);
    assert.equal(env.fetch.seekPosts().length, 1, 'ANTES: the gap target asks for demand');
    const setsAfterSeek = env.sets.length;
    // hls.js put currentTime on the target for an instant, still not buffered.
    env.video.currentTime = 40;
    const setsBeforeTick = env.sets.length;
    await tickFor(t, 1000);
    assert.equal(env.player.seekState, undefined);
    assert.ok(env.sets.length > setsBeforeTick, 'DURANTE: the target is re-applied, not landed');
    assert.equal(env.video.currentTime, 40);
    assert.equal(env.fetch.seekPosts().length, 1, 'no resend inside the 2 s window');
    // The guard is still armed: a skip to a real chunk ahead is rewound.
    env.video.currentTime = 82;
    await tickFor(t, 2000);
    assert.equal(env.video.currentTime, 40, 'DEPOIS: the gap target still wins over the skip');
    assert.ok(env.sets.length > setsAfterSeek, 'the guard never cleared on the unbuffered target');
  } finally {
    env.player.destroy();
  }
});

test('SR5: a skip to 1278 over an unbuffered gap target keeps the guard and re-demands after 2 s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  const env = setup({ frontier: 1300, buffered: [[1278, 1300]] });
  try {
    await flush();
    seekBarTo(env, 40, 1300);
    assert.equal(env.video.currentTime, 40);
    assert.equal(env.fetch.seekPosts().length, 1);
    // hls.js skipped the gap to the next real chunk far ahead.
    env.video.currentTime = 1278;
    await tickFor(t, 1000);
    assert.equal(env.video.currentTime, 40, 'DURANTE: the guard retries and re-applies the gap target');
    assert.equal(env.fetch.seekPosts().length, 1, 'no resend inside the 2 s window');
    // The skip happens again; after the 2 s window a new demand goes out.
    env.video.currentTime = 1278;
    await tickFor(t, 1000);
    assert.equal(env.fetch.seekPosts().length, 2, 'DEPOIS: one new demand after 2 s');
    assert.deepEqual(JSON.parse(env.fetch.seekPosts()[1].body), { seconds: 40 });
    const gap = env.fetch.seekPosts()[1].at - env.fetch.seekPosts()[0].at;
    assert.ok(gap >= 1900, 'the resend respects the 2 s window, gap=' + gap);
    // The guard still owns the target: the next retry rewinds the skip.
    await tickFor(t, 1000);
    assert.equal(env.video.currentTime, 40, 'the guard stays armed past the first resend');
  } finally {
    env.player.destroy();
  }
});

test('SR5: gap retries beyond the 20 s stall clock keep the target armed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  const env = setup({ frontier: 120, buffered: [[80, 104]] });
  try {
    await flush();
    seekBar(env, 40);
    assert.equal(env.fetch.seekPosts().length, 1);
    for (let elapsed = 0; elapsed < 26000; elapsed += 1000) {
      env.video.currentTime = 82; // hls.js keeps skipping the hole
      await tickFor(t, 1000);
    }
    assert.ok(env.fetch.seekPosts().length >= 10, 'demand kept repeating, got ' + env.fetch.seekPosts().length);
    // Still armed after the stall clock: the next retry rewinds the skip.
    env.video.currentTime = 82;
    await tickFor(t, 2000);
    assert.equal(env.video.currentTime, 40, 'DEPOIS: the target survived past 20 s');
  } finally {
    env.player.destroy();
  }
});

/* DR1–DR3 (spec 53): the slider is visual during the drag. No seekTo, no
   currentTime write and no demand POST per pointermove; one seek and at most
   one demand on release; cancel ends the drag with nothing sent. */
test('DR1: dragging past the frontier posts nothing until release, then one demand', async () => {
  const env = setup({ frontier: 120, buffered: [[0, 120]] });
  try {
    await sleep(60);
    const rect = env.bar.getBoundingClientRect();
    const at = (ratio) => rect.width * ratio;
    const startCt = env.video.currentTime;
    assert.equal(env.fetch.seekPosts().length, 0, 'ANTES: zero demand');
    assert.equal(env.sets.length, 0, 'ANTES: currentTime untouched');

    env.bar.dispatchEvent({ type: 'pointerdown', target: env.bar, clientX: at(0.02), button: 0, pointerId: 1 });
    assert.equal(env.sets.length, 0, 'pointerdown does not seek');
    assert.equal(env.fetch.seekPosts().length, 0, 'pointerdown does not demand');

    let ratio = 0.02;
    for (let i = 0; i < 12; i++) {
      ratio = 0.02 + (0.82 - 0.02) * ((i + 1) / 12);
      env.bar.dispatchEvent({ type: 'pointermove', target: env.bar, clientX: at(ratio), button: 0, pointerId: 1 });
    }
    const during = env.fetch.seekPosts().length;
    assert.equal(during, 0, 'DURANTE: zero POST /hls/seek during the drag, got ' + during);
    assert.equal(env.sets.length, 0, 'DURANTE: video.currentTime was never assigned');
    assert.equal(env.video.currentTime, startCt, 'DURANTE: playhead stays where it was');
    assert.equal(env.wrap.querySelector('#pl-seek-thumb').style.left, '82.000%', 'DURANTE: thumb follows the pointer');
    assert.equal(env.wrap.querySelector('#pl-seek-played').style.width, '82.00%');
    assert.equal(env.wrap.querySelector('#pl-time-now').textContent, '8:44');

    const releaseRatio = 0.82;
    env.bar.dispatchEvent({ type: 'pointerup', target: env.bar, clientX: at(releaseRatio), button: 0, pointerId: 1 });
    const posts = env.fetch.seekPosts();
    assert.equal(posts.length, 1, 'DEPOIS: exactly one demand on release, got ' + posts.length);
    assert.deepEqual(JSON.parse(posts[0].body), { seconds: 640 * releaseRatio });
    assert.equal(posts[0].path, '/api/torrents/' + TORRENT.hash + '/0/hls/seek');
    assert.equal(env.sets.length, 1, 'DEPOIS: exactly one currentTime assignment');
    assert.equal(env.video.currentTime, 120, 'DEPOIS: element clamps to the frontier');
  } finally {
    env.player.destroy();
  }
});

test('DR2: pointercancel ends the drag with zero seeks and zero demands', async () => {
  const env = setup({ frontier: 120, buffered: [] });
  try {
    await sleep(60);
    const rect = env.bar.getBoundingClientRect();
    const startCt = env.video.currentTime;
    env.bar.dispatchEvent({ type: 'pointerdown', target: env.bar, clientX: rect.width * 0.25, button: 0, pointerId: 1 });
    for (let i = 1; i <= 10; i++) {
      env.bar.dispatchEvent({ type: 'pointermove', target: env.bar, clientX: rect.width * (0.25 + 0.05 * i), button: 0, pointerId: 1 });
    }
    assert.equal(env.sets.length, 0, 'DURANTE: no currentTime assignment');
    assert.equal(env.fetch.seekPosts().length, 0, 'DURANTE: zero demand POSTs');
    assert.equal(env.wrap.querySelector('#pl-seek-thumb').style.left, '75.000%');

    env.bar.dispatchEvent({ type: 'pointercancel', target: env.bar, pointerId: 1 });
    assert.equal(env.sets.length, 0, 'DEPOIS: cancel does not seek');
    assert.equal(env.fetch.seekPosts().length, 0, 'DEPOIS: cancel does not demand');
    assert.equal(env.video.currentTime, startCt, 'DEPOIS: playhead stays where it was');
    env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
    assert.equal(env.wrap.querySelector('#pl-seek-thumb').style.left, '0.000%',
      'DEPOIS: thumb returns to video.currentTime');
    await sleep(50);
    assert.equal(env.fetch.seekPosts().length, 0, 'no delayed demand after cancel');
  } finally {
    env.player.destroy();
  }
});

test('DR3: pointerdown cancels a pending seek so the guard cannot reapply it mid-drag', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  const env = setup({ frontier: 120, buffered: [[0, 120]] });
  try {
    await flush();
    // A seek beyond the frontier arms the guard at 300 s and posts one demand.
    seekBar(env, 300);
    assert.equal(env.fetch.seekPosts().length, 1, 'ANTES: the pending seek asked for demand');
    assert.equal(env.video.currentTime, 120, 'ANTES: playhead clamped to the frontier');
    const setsBeforeDrag = env.sets.length;

    const rect = env.bar.getBoundingClientRect();
    env.bar.dispatchEvent({ type: 'pointerdown', target: env.bar, clientX: rect.width * 0.5, button: 0, pointerId: 1 });
    env.bar.dispatchEvent({ type: 'pointermove', target: env.bar, clientX: rect.width * 0.5, button: 0, pointerId: 1 });
    assert.equal(env.sets.length, setsBeforeDrag, 'DURANTE: pointerdown cancels instead of seeking');

    // Production catches up; the cancelled guard would land on the next tick.
    env.frontier.end = 640;
    env.buffered.ranges = [[0, 640]];
    await tickFor(t, 2500);
    assert.equal(env.sets.length, setsBeforeDrag, 'DURANTE: the cancelled guard does not reapply 300');
    assert.equal(env.video.currentTime, 120, 'DURANTE: playhead stays on the frontier while dragging');
    assert.equal(env.fetch.seekPosts().length, 1, 'DURANTE: no new demand during the drag');
    assert.equal(env.wrap.querySelector('#pl-seek-thumb').style.left, '50.000%', 'DURANTE: thumb stays on the pointer');

    env.bar.dispatchEvent({ type: 'pointerup', target: env.bar, clientX: rect.width * 0.5, button: 0, pointerId: 1 });
    assert.equal(env.sets.length, setsBeforeDrag + 1, 'DEPOIS: one seek on release');
    assert.equal(env.video.currentTime, 320, 'DEPOIS: release target 50 % = 320 s');
    assert.equal(env.fetch.seekPosts().length, 1, 'DEPOIS: buffered target needs no new demand');
  } finally {
    env.player.destroy();
  }
});

test('SR5: once the gap is filled and buffered, the guard lands and stops demanding', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000000 });
  const env = setup({ frontier: 120, buffered: [[80, 104]] });
  try {
    await flush();
    seekBar(env, 40);
    env.video.currentTime = 82;
    await tickFor(t, 3000);
    assert.equal(env.video.currentTime, 40, 'still waiting on the gap');
    const postsBefore = env.fetch.seekPosts().length;
    assert.ok(postsBefore >= 2, 'demand repeated while the gap was open');
    // The server produced the real segment: buffer covers the target now.
    env.buffered.ranges = [[0, 120]];
    env.video.currentTime = 40;
    await tickFor(t, 1000);
    const setsAfterLanded = env.sets.length;
    await tickFor(t, 4000);
    assert.equal(env.fetch.seekPosts().length, postsBefore, 'DEPOIS: no more demand after landing');
    assert.equal(env.sets.length, setsAfterLanded, 'DEPOIS: no more rewind after landing');
    assert.equal(env.video.currentTime, 40);
    // The guard is cleared: a later skip does not rewind or demand.
    env.buffered.ranges = [];
    env.video.currentTime = 50;
    const setsAfterSkip = env.sets.length;
    await tickFor(t, 2000);
    assert.equal(env.fetch.seekPosts().length, postsBefore, 'DEPOIS: guard cleared, no demand');
    assert.equal(env.sets.length, setsAfterSkip, 'DEPOIS: guard cleared, no rewind');
    assert.equal(env.video.currentTime, 50);
  } finally {
    env.player.destroy();
  }
});
