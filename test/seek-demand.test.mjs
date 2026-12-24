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
  let time = 0;
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => time,
    set: (v) => {
      const next = Number(v);
      if (!Number.isFinite(next)) return;
      time = Math.min(Math.max(0, next), frontier.end);
    },
  });
  return { doc, container, player, wrap, video, bar, frontier, fetch: fetchImpl };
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
  const env = setup();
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

test('seekBy goes through the same demand path', async () => {
  const env = setup();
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
