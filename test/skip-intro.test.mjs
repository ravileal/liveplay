/*
 * The opening pill is a commitment, not a wish.
 *
 * Reproduction of the report "the skip-intro button only jumps as far as the
 * download got": the playhead is inside the opening, `intro.end` is 42 s past
 * what the playlist has produced, and the press clamps to the frontier. The
 * pill used to go straight back to "Pular abertura" (or vanish) as if the jump
 * had happened, leaving the viewer parked on the frontier with no explanation.
 *
 * The mount is the real bundle with the dom-stub `<video>`: a covered seek is
 * simulated by writing `currentTime` and the produced timeline by writing
 * `seekable`, which is exactly what hls.js does to the element.
 *
 * Runs without a browser and without timers of its own beyond the engine's 1 s
 * tick, so the whole file stays under ~5 s.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createDocument } from './dom-stub.mjs';
import { mount } from '../packages/player-ui/dist/player-ui.js';

const BASE = 'http://host:8498';
const TORRENT = { kind: 'torrent', hash: 'abc123def456', index: 0 };
const INTRO = { start: 78, end: 162 };
const MARKERS = {
  duration: 1422,
  chapters: [
    { start: 0, end: INTRO.start, title: 'Part A' },
    { start: INTRO.start, end: INTRO.end, title: 'Opening' },
    { start: INTRO.end, end: 1300, title: 'Part B' },
  ],
  intro: INTRO,
  outro: null,
  source: 'chapters',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fetchStub(routes) {
  return (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    for (const [prefix, payload] of routes) {
      if (path.indexOf(prefix) >= 0) {
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve(payload),
          text: () => Promise.resolve(JSON.stringify(payload)),
        });
      }
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error('404')), text: () => Promise.resolve('') });
  };
}

function setup() {
  const { doc } = createDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const player = mount(container, {
    baseUrl: BASE,
    target: TORRENT,
    autoplay: false,
    fetch: fetchStub([
      ['/markers/', MARKERS],
      ['/api/torrents', { torrents: [{ hash: TORRENT.hash, status: 4, percentDone: 0.08 }] }],
    ]),
  });
  const wrap = container.children[0];
  const video = wrap.querySelector('video');
  const pill = wrap.querySelector('#seek-skip-intro');
  // The produced prefix of the EVENT playlist: 120 s, clamped the way hls.js
  // clamps a seek past its end.
  const frontier = { end: 120 };
  video.seekable = { length: 1, start: () => 0, end: () => frontier.end };
  video.duration = 120;
  // hls.js clamps a seek past the produced end back to that end: model the
  // element instead of hand-editing the position after every press.
  let time = 0;
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => time,
    set: (v) => {
      const next = Number(v);
      time = Number.isFinite(next) ? Math.min(Math.max(0, next), frontier.end) : time;
    },
  });
  return { doc, player, wrap, video, pill, frontier };
}

/* Put the playhead inside the opening and let the chrome paint the pill. */
function placeInsideIntro(env, seconds = INTRO.start + 2) {
  env.video.currentTime = seconds;
  env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
}

test('pressing the pill with the opening not downloaded keeps the pill, saying it waits', async () => {
  const env = setup();
  try {
    await sleep(60);                       // /markers answered
    placeInsideIntro(env);
    assert.equal(env.pill.hidden, false, 'the pill is offered while the opening plays');

    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    // hls.js clamps the seek to the produced end.
    env.video.currentTime = env.frontier.end;

    assert.equal(env.pill.hidden, false, 'the pill does not disappear before the jump happens');
    assert.equal(env.pill.textContent, 'Aguardando abertura…', 'and it says what it is waiting for');

    // One engine tick later the target is still alive and still on screen:
    // this is the state the old code dropped after 20 s of frozen production.
    await sleep(1300);
    assert.equal(env.pill.hidden, false);
    assert.equal(env.pill.textContent, 'Aguardando abertura…');
    assert.equal(Math.round(env.video.currentTime), 120, 'the playhead waits on the frontier, it does not pretend');
  } finally {
    env.player.destroy();
  }
});

test('once production covers intro.end the jump finishes by itself and the pill leaves', async () => {
  const env = setup();
  try {
    await sleep(60);
    placeInsideIntro(env);
    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    env.video.currentTime = env.frontier.end;   // clamped
    await sleep(1300);
    assert.equal(env.pill.textContent, 'Aguardando abertura…');

    // The bytes arrive: the playlist now announces past the opening.
    env.frontier.end = INTRO.end + 6;
    await sleep(1600);                          // engine tick re-applies the target

    assert.equal(env.video.currentTime, INTRO.end, 'the playhead lands exactly on intro.end');
    assert.equal(env.pill.hidden, true, 'and only then the pill goes away');
  } finally {
    env.player.destroy();
  }
});

test('a second press while waiting gives up honestly instead of looping', async () => {
  const env = setup();
  try {
    await sleep(60);
    placeInsideIntro(env);
    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    env.video.currentTime = env.frontier.end;
    assert.equal(env.pill.textContent, 'Aguardando abertura…');

    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    assert.equal(env.pill.textContent, 'Pular abertura', 'the label goes back to the action');
    assert.equal(env.pill.hidden, false);

    // Production covers the target later, but the viewer cancelled it: the
    // playhead must stay put instead of jumping behind their back.
    env.frontier.end = INTRO.end + 6;
    await sleep(1600);
    assert.equal(env.video.currentTime, 120, 'no forgotten jump is applied');
  } finally {
    env.player.destroy();
  }
});

test('a complete file skips at once, with no waiting state', async () => {
  const env = setup();
  try {
    await sleep(60);
    env.frontier.end = 1422;
    env.video.duration = 1422;
    placeInsideIntro(env);
    env.pill.dispatchEvent({ type: 'click', target: env.pill });
    assert.equal(env.video.currentTime, INTRO.end, 'the jump is immediate');
    assert.equal(env.pill.hidden, true, 'and nothing is left saying it waits');
  } finally {
    env.player.destroy();
  }
});
