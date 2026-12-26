/*
 * Package tests for the four pieces of chrome that came back in 0.3.1: the
 * skip/next pills, the chapter bar, the torrent piece map and the caption
 * settings modal.
 *
 * Same ground rules as ./player-ui.test.mjs: the bundle comes from dist/ (the
 * shipped artifact), the DOM from ./dom-stub.mjs, no browser and no network.
 * The fixture of the markers is the shape the engine really answers (captured
 * from the live server):
 *
 *   {"duration":1422.463,"source":"chapters",
 *    "chapters":[{start,end,title}…],"intro":{start,end},"outro":{start,end}}
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createDocument, memoryStore } from './dom-stub.mjs';
import { mount } from '../packages/player-ui/dist/player-ui.js';
import { playerMarkup } from '../packages/player-ui/src/template.js';
import { sanitizeMarkers, spanHas, chapterIndexAt, chapterAt, chapters } from '../packages/player-ui/src/markers.js';

const TORRENT = { kind: 'torrent', hash: 'abc123def456', index: 0 };
const LOCAL = { kind: 'local', ref: 'bG9jYWwvbW92aWUubXA0' };
const BASE = 'http://host:8498';
const TOKEN = 's3cret';

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const settleTwice = async () => { await settle(); await settle(); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/* The drawer leaves with a 210 ms fade (extras.css); the node is only dropped
   when it ends, so a test that wants it gone has to outlast the transition. */
const STRIP_EXIT_MS = 320;

/* The timeline the engine answers for a real episode: five chapters (the first
   one at 0 s), a 29 s intro and a 92 s credits block. */
const MARKERS = {
  hash: TORRENT.hash,
  index: 0,
  duration: 1422.463,
  source: 'chapters',
  chapters: [
    { start: 0, end: 29.029, title: 'Intro' },
    { start: 29.029, end: 119.036, title: 'OP' },
    { start: 119.036, end: 780.029, title: 'Part A' },
    { start: 780.029, end: 1330.037, title: 'Part B' },
    { start: 1330.037, end: 1422.422, title: 'ED' },
  ],
  intro: { start: 0, end: 29.029 },
  outro: { start: 1330.037, end: 1422.422 },
};

const TORRENT_ENTRY = {
  hash: TORRENT.hash,
  name: 'Bloom Into You',
  percentDone: 0.5,
  files: [{ index: 0, name: 'E04.mkv', offset: 0, length: 800, bytesCompleted: 400 }],
};

/* fetch double: ordered [substring, payload] pairs; a payload is an object
   (JSON), a string (text) or the number 503. */
function makeFetch(routes) {
  const calls = [];
  const impl = (url, init) => {
    const full = String(url);
    calls.push({ url: full, init: init || {} });
    const path = full.replace(/^https?:\/\/[^/]+/, '');
    for (const [needle, payload] of routes) {
      if (path.indexOf(needle) < 0) continue;
      if (payload === 503) {
        return Promise.resolve({ ok: false, status: 503, json: () => Promise.reject(new Error('503')), text: () => Promise.resolve('') });
      }
      if (typeof payload === 'string') {
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(payload), json: () => Promise.reject(new Error('not json')) });
      }
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve(payload),
        text: () => Promise.resolve(JSON.stringify(payload)),
      });
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error('404')), text: () => Promise.resolve('') });
  };
  impl.calls = calls;
  return impl;
}

function setup(options = {}) {
  const { doc, win } = createDocument();
  const container = doc.createElement('div');
  container.id = 'host-slot';
  doc.body.appendChild(container);
  const fetchImpl = options.fetch || makeFetch(options.routes || []);
  const player = mount(container, Object.assign({
    baseUrl: BASE,
    token: TOKEN,
    target: TORRENT,
    autoplay: false,
    fetch: fetchImpl,
  }, options.mount || {}));
  const wrap = container.children[0];
  const root = wrap.querySelector('#player');
  return {
    doc, win, container, player, fetch: fetchImpl, wrap, root,
    video: root.querySelector('video'),
    $: (selector) => root.querySelector(selector),
  };
}

function seekTo(env, seconds) {
  env.video.currentTime = seconds;
  env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
}

/* The state `hideNow()` leaves behind — `is-idle` on the stage and no control
   holding the focus — which is exactly what the chrome's `hidden()` reads.
   Waiting out the real 5 s idle clock belongs to the browser proof; here the
   flag is the thing under test. */
function hideHud(env) {
  const active = env.doc.activeElement;
  if (active && typeof active.blur === 'function') active.blur();
  env.$('.pl-stage').classList.add('is-idle');
}

/* ------------------------------------------------------------- pure parts */

test('the template drops both top-bar controls when it is told it is a TV', () => {
  // The flag wins over the caller's own arithmetic: a template that received
  // `tv` never emits a fullscreen or a close button, so no host can end up
  // with a control the remote cannot use.
  const tv = playerMarkup({ tv: true, withClose: true, withFull: true });
  assert.equal(tv.includes('id="pl-full"'), false, 'no fullscreen button');
  assert.equal(tv.includes('id="player-close"'), false, 'no close button');
  assert.equal(tv.includes('pl-ico-expand'), false, 'not even the expand icon');

  const desktop = playerMarkup({ tv: false });
  assert.equal(desktop.includes('id="pl-full"'), true, 'the desktop keeps the fullscreen button');
  assert.equal(desktop.includes('id="player-close"'), true, 'and the close button');

  // Without `tv` the old switches still work on their own.
  const noClose = playerMarkup({ withClose: false });
  assert.equal(noClose.includes('id="player-close"'), false);
  assert.equal(noClose.includes('id="pl-full"'), true);
});

test('markers: chapters keep their span, the 0 s one included, and credits reads the contract name', () => {
  const clean = sanitizeMarkers(MARKERS);
  assert.equal(clean.duration, 1422.463);
  assert.equal(clean.chapters.length, 5);
  assert.equal(clean.chapters[0].title, 'Intro');
  assert.equal(clean.chapters[4].end, 1422.422, 'the end the server sent is kept');
  // Without an end the segment is closed by the next start, and the last one
  // by the duration — the bar always covers the timeline.
  const closed = chapters({ chapters: [{ start: 0 }, { start: 30 }] }, 120);
  assert.deepEqual(closed.map((c) => [c.start, c.end]), [[0, 30], [30, 120]]);
  assert.deepEqual(clean.intro, { start: 0, end: 29.029 });
  assert.deepEqual(clean.credits, { start: 1330.037, end: 1422.422 }, 'outro is the credits span');

  // Some builds answer `credits` instead of `outro`, and `markers` instead of
  // `chapters`: both spellings are accepted.
  const alt = sanitizeMarkers({ duration: 100, markers: [{ start: 10, title: 'B' }], credits: { start: 90, end: 100 } });
  assert.equal(alt.chapters.length, 1);
  assert.deepEqual(alt.credits, { start: 90, end: 100 });

  // Junk in, empty timeline out — never a throw.
  const empty = sanitizeMarkers(null);
  assert.deepEqual(empty.chapters, []);
  assert.equal(empty.intro, null);
  assert.equal(empty.credits, null);
  assert.equal(chapters({ chapters: [{ start: -1 }, { start: 'x' }, { start: 5, end: 0 }] }, 60).length, 1);
});

test('markers: span membership and the chapter under a position', () => {
  const list = sanitizeMarkers(MARKERS).chapters;
  assert.equal(spanHas({ start: 0, end: 29.029 }, 0), true);
  assert.equal(spanHas({ start: 0, end: 29.029 }, 28.5), true);
  assert.equal(spanHas({ start: 0, end: 29.029 }, 29.1), false, 'the tail is trimmed');
  assert.equal(spanHas(null, 5), false);

  assert.equal(chapterIndexAt(list, 0), 0);
  assert.equal(chapterIndexAt(list, 500), 2);
  assert.equal(chapterIndexAt(list, 1400), 4);
  assert.equal(chapterAt(list, 805).title, 'Part B');
  assert.equal(chapterAt([], 5), null);
});

/* ------------------------------------------------------------------ pills */

test('the skip pill is on screen exactly while the playhead is inside the intro', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const skip = env.$('#seek-skip-intro');
    assert.ok(skip, 'the pill exists');
    assert.equal(skip.hidden, false, 'at 0 s the intro has started: the pill is up');

    seekTo(env, 10);
    assert.equal(skip.hidden, false, 'inside the intro');

    seekTo(env, 29.5);
    assert.equal(skip.hidden, true, 'past the intro the pill goes away');

    seekTo(env, 500);
    assert.equal(skip.hidden, true, 'the middle of the episode has no shortcut');

    seekTo(env, 5);
    assert.equal(skip.hidden, false, 'coming back into the intro brings it back');
  } finally {
    env.player.destroy();
  }
});

test('the next pill only exists when the host passed onNext', async () => {
  const plain = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    seekTo(plain, 1340);
    assert.equal(plain.$('#seek-next-episode').hidden, true,
      'no onNext, no pill: the UI never navigates by itself');
  } finally {
    plain.player.destroy();
  }

  let advanced = 0;
  const env = setup({ routes: [['/markers/', MARKERS]], mount: { onNext: () => { advanced++; } } });
  try {
    await settle();
    const next = env.$('#seek-next-episode');
    // The pill only takes the focus with the HUD away (see the claim tests
    // below), so the one-press path is exercised from there.
    hideHud(env);
    seekTo(env, 1340);
    assert.equal(next.hidden, false, 'inside the credits the pill is up');
    assert.equal(next.textContent, 'Próximo episódio');
    assert.equal(env.doc.activeElement, next, 'the hidden HUD handed it the focus');

    seekTo(env, 800);
    assert.equal(next.hidden, true, 'outside the credits it is gone');

    seekTo(env, 1345);
    assert.equal(env.doc.activeElement, next, 'back inside the credits, the focus is on it again');
    env.player.handleKey('Enter');
    assert.equal(advanced, 1, 'Enter on the focused pill calls onNext');
    assert.equal(next.hidden, true, 'and the pill leaves');
  } finally {
    env.player.destroy();
  }
});

test('a pill that appears under an open HUD does not take the focus', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]], mount: { onNext: () => {} } });
  try {
    await settle();
    const skip = env.$('#seek-skip-intro');
    const next = env.$('#seek-next-episode');

    // The viewer is on the play button of the bottom row — the place the old
    // bug used to yank the selection away from.
    const play = env.$('#pl-play');
    play.focus();
    assert.equal(env.doc.activeElement, play);

    seekTo(env, 5);
    assert.equal(skip.hidden, false, 'the intro pill is on screen');
    assert.equal(env.doc.activeElement, play, 'and the focus stayed on the play button');

    seekTo(env, 1345);
    assert.equal(next.hidden, false, 'the next pill is on screen');
    assert.equal(env.doc.activeElement, play, 'and the focus still did not move');

    // The press still belongs to the button the viewer was on: the pill asked
    // for nothing.
    assert.equal(env.player.handleKey('Enter'), true);
    assert.equal(env.video.paused, false, 'Enter played the film, it did not skip');
  } finally {
    env.player.destroy();
  }
});

test('a pill that appears under a hidden HUD may take the focus', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const skip = env.$('#seek-skip-intro');
    assert.equal(skip.hidden, false, 'the pill is up at 0 s');
    assert.equal(env.doc.activeElement, null, 'but with the HUD up it asked for nothing');

    hideHud(env);
    seekTo(env, 29.5);            // the pill leaves...
    assert.equal(skip.hidden, true);
    seekTo(env, 5);               // ...and comes back with nobody holding the focus
    assert.equal(env.doc.activeElement, skip, 'a pill that appears over a hidden HUD takes the focus');
  } finally {
    env.player.destroy();
  }
});

test('Enter on the skip pill the hidden HUD focused jumps to the end of the intro', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const skip = env.$('#seek-skip-intro');
    hideHud(env);
    seekTo(env, 29.5);
    seekTo(env, 3);
    assert.equal(env.doc.activeElement, skip, 'the pill appeared with the HUD away: it has the focus');
    assert.equal(env.player.handleKey('Enter'), true);
    assert.ok(Math.abs(env.video.currentTime - 29.029) < 0.01, 'the playhead is at the intro end');
    assert.equal(skip.hidden, true, 'the shortcut is done, the pill is gone');
  } finally {
    env.player.destroy();
  }
});

test('a pill that leaves the screen gives the focus back', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const skip = env.$('#seek-skip-intro');
    hideHud(env);
    seekTo(env, 29.5);
    seekTo(env, 3);
    assert.equal(env.doc.activeElement, skip);
    seekTo(env, 500);
    assert.equal(skip.hidden, true);
    assert.notEqual(env.doc.activeElement, skip, 'the focus never stays on a hidden button');
  } finally {
    env.player.destroy();
  }
});

test('a seek-bar drag is visual: pointer moves do not touch the video and the release commits once', async () => {
  // Spec 53: the measured bug was 42 seek POSTs and a thumb frozen at 0.0122
  // during the drag. The slider is visual while the pointer is down; a single
  // seek lands on the release point.
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const seek = env.$('#pl-seek');       // the stub's box is 0..320, 40 high
    assert.ok(seek, 'the slider exists');
    const total = MARKERS.duration;       // the bar's total, from the probe
    const start = total * 0.0122;
    env.video.currentTime = start;
    env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
    let current = env.video.currentTime;
    const sets = [];
    Object.defineProperty(env.video, 'currentTime', {
      configurable: true,
      get: () => current,
      set: (value) => { current = Number(value); sets.push(current); },
    });

    // ANTES: the bar shows the playhead and nothing was written.
    assert.equal(env.$('#pl-seek-thumb').style.left, (0.0122 * 100).toFixed(3) + '%');
    assert.equal(env.$('#pl-time-now').textContent, '0:17');
    assert.equal(sets.length, 0, 'ANTES: no currentTime assignment');

    seek.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, clientX: 6.4, clientY: 20, bubbles: true });
    // DURANTE (pointerdown): visual only; no seek, no currentTime write.
    assert.equal(sets.length, 0, 'pointerdown does not seek');
    assert.equal(current, start, 'pointerdown leaves video.currentTime untouched');
    assert.equal(env.$('#pl-seek-thumb').style.left, '2.000%', 'thumb jumps to the pointer');
    assert.equal(env.$('#pl-seek-played').style.width, '2.00%');
    assert.equal(env.$('#pl-time-now').textContent, '0:28');
    assert.equal(env.$('#pl-seek').getAttribute('aria-valuenow'), '2');
    assert.match(env.$('#pl-seek').getAttribute('aria-valuetext'), /^0:28 de 23:42/);
    assert.equal(env.$('#seek-preview-time').hidden, false, 'time preview is up');
    assert.equal(env.$('#seek-preview-time').textContent, '0:28');

    seek.dispatchEvent({ type: 'pointermove', pointerType: 'mouse', clientX: 160, clientY: 20, bubbles: true });
    // DURANTE (move): follows the pointer with no timeupdate and no seek.
    assert.equal(sets.length, 0, 'no video.currentTime assignment during the drag');
    assert.equal(current, start, 'playhead did not move during the drag');
    assert.equal(env.$('#pl-seek-thumb').style.left, '50.000%', 'thumb follows the pointer');
    assert.equal(env.$('#pl-seek-played').style.width, '50.00%');
    assert.equal(env.$('#pl-time-now').textContent, '11:51');
    assert.equal(env.$('#pl-seek').getAttribute('aria-valuenow'), '50');
    assert.match(env.$('#pl-seek').getAttribute('aria-valuetext'), /^11:51 de 23:42/);
    await sleep(180);
    assert.equal(env.$('#seek-preview-time').textContent, '11:51', 'time preview follows the pointer');

    seek.dispatchEvent({ type: 'pointerup', pointerType: 'mouse', clientX: 262.4, clientY: 20, bubbles: true });
    // DEPOIS: exactly one seek, at the release point (82 %).
    assert.equal(sets.length, 1, 'exactly one seek on release');
    assert.ok(Math.abs(current - total * 0.82) < 0.01,
      'the release point is the target, got ' + current);
    assert.equal(env.video.currentTime, current);
    env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
    assert.equal(env.$('#pl-seek-thumb').style.left, '82.000%', 'after release the bar follows currentTime');
    assert.equal(env.$('#pl-time-now').textContent, '19:26');
  } finally {
    env.player.destroy();
  }
});

test('media events during a drag do not pull the thumb back to video.currentTime', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const seek = env.$('#pl-seek');
    const total = MARKERS.duration;
    const start = total * 0.0122;
    env.video.currentTime = start;
    let current = start;
    let record = true;
    const sets = [];
    Object.defineProperty(env.video, 'currentTime', {
      configurable: true,
      get: () => current,
      set: (value) => { current = Number(value); if (record) sets.push(current); },
    });

    seek.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, clientX: 6.4, clientY: 20, bubbles: true });
    seek.dispatchEvent({ type: 'pointermove', pointerType: 'mouse', clientX: 160, clientY: 20, bubbles: true });
    // The element still reports the old playhead (the real browser keeps
    // currentTime at the start while the server has not produced the target).
    record = false;
    env.video.currentTime = start;
    record = true;

    for (const type of ['timeupdate', 'progress', 'seeking', 'seeked', 'durationchange']) {
      env.video.dispatchEvent({ type, target: env.video });
      assert.equal(env.$('#pl-seek-thumb').style.left, '50.000%', type + ' cannot pull the thumb back');
      assert.equal(env.$('#pl-seek-played').style.width, '50.00%', type + ' cannot rewind played');
      assert.equal(env.$('#pl-time-now').textContent, '11:51', type + ' cannot rewind timeNow');
      assert.equal(env.$('#pl-seek').getAttribute('aria-valuenow'), '50', type + ' cannot rewind aria-valuenow');
      assert.match(env.$('#pl-seek').getAttribute('aria-valuetext'), /^11:51 de 23:42/, type + ' cannot rewind aria-valuetext');
    }
    assert.equal(sets.length, 0, 'no seek happened during the drag');

    seek.dispatchEvent({ type: 'pointerup', pointerType: 'mouse', clientX: 160, clientY: 20, bubbles: true });
    assert.equal(sets.length, 1, 'one seek on release');
    assert.ok(Math.abs(current - total * 0.5) < 0.01, 'release lands on the pointer point');
  } finally {
    env.player.destroy();
  }
});

test('a click on the seek bar without movement seeks exactly once on release', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const seek = env.$('#pl-seek');
    const total = MARKERS.duration;
    let current = env.video.currentTime;
    const sets = [];
    Object.defineProperty(env.video, 'currentTime', {
      configurable: true,
      get: () => current,
      set: (value) => { current = Number(value); sets.push(current); },
    });

    seek.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, clientX: 80, clientY: 20, bubbles: true });
    assert.equal(sets.length, 0, 'pointerdown alone does not seek');
    assert.equal(current, 0, 'playhead untouched before release');
    assert.equal(env.$('#pl-seek-thumb').style.left, '25.000%', 'thumb follows the pointer down');

    seek.dispatchEvent({ type: 'pointerup', pointerType: 'mouse', clientX: 80, clientY: 20, bubbles: true });
    assert.equal(sets.length, 1, 'the click commits exactly one seek on release');
    assert.ok(Math.abs(current - total * 0.25) < 0.01,
      'the click point is the target, got ' + current);
  } finally {
    env.player.destroy();
  }
});

test('pointer cancel drops the drag without seeking and restores the thumb to currentTime', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const seek = env.$('#pl-seek');
    const total = MARKERS.duration;
    const start = total * 0.0122;
    env.video.currentTime = start;
    env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
    let current = start;
    const sets = [];
    Object.defineProperty(env.video, 'currentTime', {
      configurable: true,
      get: () => current,
      set: (value) => { current = Number(value); sets.push(current); },
    });

    seek.dispatchEvent({ type: 'pointerdown', pointerType: 'touch', button: 0, clientX: 160, clientY: 20, bubbles: true });
    seek.dispatchEvent({ type: 'pointermove', pointerType: 'touch', clientX: 240, clientY: 20, bubbles: true });
    assert.equal(sets.length, 0, 'no seek during the touch drag');
    assert.equal(env.$('#pl-seek-thumb').style.left, '75.000%', 'thumb followed the touch');

    // A cancel carries no meaningful coordinate: it must not move the playhead.
    seek.dispatchEvent({ type: 'pointercancel', pointerType: 'touch', bubbles: true });
    assert.equal(sets.length, 0, 'cancel does not seek');
    assert.equal(current, start, 'the playhead stays where it was');
    env.video.dispatchEvent({ type: 'timeupdate', target: env.video });
    assert.equal(env.$('#pl-seek-thumb').style.left, (0.0122 * 100).toFixed(3) + '%',
      'the thumb goes back to video.currentTime');
  } finally {
    env.player.destroy();
  }
});

test('the arrows walk pill -> OSD and are consumed instead of reaching the host', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    hideHud(env);
    seekTo(env, 29.5);
    seekTo(env, 3);
    const skip = env.$('#seek-skip-intro');
    assert.equal(env.doc.activeElement, skip);
    const before = env.video.currentTime;

    assert.equal(env.player.handleKey('ArrowRight'), true, 'consumed');
    assert.notEqual(env.doc.activeElement, skip, 'the focus left the pill for the OSD');
    assert.equal(env.video.currentTime, before, 'and the playhead did not move');

    // With a control of the row focused the sideways arrows walk the row, so
    // the seek needs an empty focus (the state the HUD is in while idle).
    const row = env.doc.activeElement;
    assert.equal(env.player.handleKey('ArrowRight'), true);
    assert.notEqual(env.doc.activeElement, row, 'right walks the row');

    env.$('#pl-seek').focus();
    env.player.handleKey('ArrowRight');
    assert.equal(env.video.currentTime, before + 10, 'on the seek, right is the 10 s step');
  } finally {
    env.player.destroy();
  }
});

/* --------------------------------------------------------------- chapters */

test('chapters from markers: ticks on the seek and one card per chapter in the drawer', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    // The 0 s chapter is not a mark (the strip already starts there).
    assert.equal(env.root.querySelectorAll('.seek-chapter-tick').length, 4);
    const foot = env.root.querySelector('.seek-peek');
    assert.ok(foot, 'the sessions foot exists');
    assert.equal(foot.hidden, false, 'the foot is up while the HUD is');
    assert.equal(foot.querySelectorAll('.seek-peek-card').length, 4, 'one sliver per chapter');
    foot.click();
    await settle();
    const strip = env.root.querySelector('.seek-strip');
    assert.ok(strip, 'clicking the foot opens the drawer');
    assert.equal(strip.querySelectorAll('.seek-strip-card').length, 4, 'one card per chapter');
  } finally {
    env.player.destroy();
  }
});

test('no chapter bar above the seek: the drawer is the only chapter UI', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    assert.equal(env.$('#pl-chapters'), null, 'the label bar is gone');
    assert.equal(env.$('#pl-pieces'), null, 'and so is the seed map');
  } finally {
    env.player.destroy();
  }
});

test('no chapters in the answer: nothing appears instead of erroring', async () => {
  const env = setup({ routes: [['/markers/', { duration: 1449 }]] });
  try {
    await settle();
    assert.equal(env.root.querySelectorAll('.seek-chapter-tick').length, 0);
    assert.equal(env.$('#seek-skip-intro').hidden, true);
    const foot = env.root.querySelector('.seek-peek');
    assert.ok(!foot || foot.hidden, 'no chapters, no foot');

    // A 503 on the probe is the same: an empty timeline, no pill, no drawer.
    const failed = setup({ routes: [['/markers/', 503]] });
    try {
      await settle();
      assert.equal(failed.$('#seek-skip-intro').hidden, true);
      assert.equal(failed.root.querySelector('.seek-strip'), null);
    } finally {
      failed.player.destroy();
    }
  } finally {
    env.player.destroy();
  }
});


/* ----------------------------------------- the remote and gesture doors */

test('on the TV, down from the bottom row opens the sessions drawer', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]], mount: { tv: true } });
  try {
    await settle();
    const play = env.$('#pl-play');
    play.focus();
    assert.equal(env.doc.activeElement, play, 'a button of the bottom row holds the focus');
    const before = env.video.currentTime;

    // The bottom row is the end of the column, so down from it is the drawer
    // and not a volume step: on a ten-foot screen the sessions have to be one
    // press away from the buttons the user is already on.
    assert.equal(env.player.handleKey('ArrowDown'), true, 'the press is consumed');
    assert.ok(env.root.querySelector('.seek-strip'), 'the drawer came down');
    assert.equal(env.video.currentTime, before, 'and the playhead did not move');
  } finally {
    env.player.destroy();
  }
});

test('on the TV, down with nothing focused lands on the slider on the first press', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]], mount: { tv: true } });
  try {
    await settle();
    // The test is about ONE press, so it starts from an awake HUD and says so
    // instead of silently accepting a first press that only wakes the bar.
    assert.equal(env.$('.pl-stage').classList.contains('is-idle'), false, 'the HUD starts awake');
    const active = env.doc.activeElement;
    if (active && active.blur) active.blur();
    assert.equal(env.doc.activeElement, null, 'nothing holds the focus');

    assert.equal(env.player.handleKey('ArrowDown'), true, 'the press is consumed');
    assert.equal(env.doc.activeElement, env.$('#pl-seek'), 'the slider has the focus after one press');
  } finally {
    env.player.destroy();
  }
});

test('a swipe up over the picture opens the drawer and a swipe down closes it', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  const stage = env.$('.pl-stage');
  // A press on the picture plus its release on the document: the gesture is
  // followed across elements, like a real pointer that leaves the stage.
  const swipe = (fromY, toY) => {
    stage.dispatchEvent({ type: 'pointerdown', pointerType: 'touch', clientX: 300, clientY: fromY, bubbles: true });
    env.doc.dispatchEvent({ type: 'pointerup', pointerType: 'touch', clientX: 300, clientY: toY, bubbles: true });
  };
  try {
    await settle();
    // Twenty pixels is a tap with a shake, not a flick: the drawer stays shut.
    swipe(600, 580);
    assert.equal(env.root.querySelector('.seek-strip'), null, 'a short drag opens nothing');

    swipe(600, 400);
    assert.ok(env.root.querySelector('.seek-strip'), 'a swipe up brings the sessions');
    assert.ok(stage.classList.contains('is-strip-open'), 'and the stage knows it is open');

    swipe(400, 600);
    assert.equal(stage.classList.contains('is-strip-open'), false, 'a swipe down puts them away');
    assert.equal(env.root.querySelector('.seek-strip.is-in'), null, 'the panel is not the visible one any more');
  } finally {
    env.player.destroy();
  }
});

/* ------------------------------------------------------------------ modal */

test('the gear and `s` open the caption settings, Escape closes them', async () => {
  let closed = 0;
  const env = setup({ routes: [['/markers/', MARKERS]], mount: { onClose: () => { closed++; } } });
  try {
    await settle();
    const scrim = env.$('#cfg-scrim');
    const gear = env.$('#pl-cfg');
    assert.ok(scrim && gear, 'both exist');
    assert.equal(scrim.hidden, true, 'the modal starts closed');

    gear.click();
    assert.equal(scrim.hidden, false, 'the gear opens it');
    assert.ok(env.root.classList.contains('is-cfg-open'));
    assert.equal(gear.getAttribute('aria-expanded'), 'true');

    assert.equal(env.player.handleKey('Escape'), true, 'Escape is the modal\'s while it is open');
    assert.equal(scrim.hidden, true, 'and it closed the modal');
    assert.equal(closed, 0, 'the player was NOT closed');
    assert.equal(gear.getAttribute('aria-expanded'), 'false');

    assert.equal(env.player.handleKey('Escape'), true);
    assert.equal(closed, 1, 'with the modal closed Escape is the host\'s onClose again');

    // `s` toggles it, and the video is paused while the screen is open.
    env.video.play();
    assert.equal(env.player.handleKey('s'), true);
    assert.equal(scrim.hidden, false);
    assert.equal(env.video.paused, true, 'the settings pause the film');
    assert.equal(env.player.handleKey('s'), true);
    assert.equal(scrim.hidden, true, 's closes it again');
  } finally {
    env.player.destroy();
  }
});

test('the settings modal changes the caption size and persists it', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const layer = env.$('.pl-captions');
    assert.ok(layer, 'the caption layer exists');
    const before = layer.style.fontSize;

    env.player.handleKey('s');
    assert.equal(env.$('#cfg-scrim').hidden, false);

    // Walk the focus from the presets into the rows and step the size.
    const rows = env.$('#cfg-rows').children;
    assert.equal(rows.length, 8, 'size, colour, background, shadow x3, position, font');
    env.player.handleKey('ArrowDown');   // preset 2
    env.player.handleKey('ArrowDown');
    env.player.handleKey('ArrowDown');
    env.player.handleKey('ArrowDown');   // reset
    env.player.handleKey('ArrowDown');   // row: size
    assert.equal(env.doc.activeElement.getAttribute('data-key'), 'size');
    env.player.handleKey('ArrowRight');

    const stored = JSON.parse(env.win.localStorage.getItem('tp.subsStyle'));
    assert.equal(stored.size, 18, 'the value is saved under the standalone key');
    assert.notEqual(layer.style.fontSize, before, 'the caption grew');
    assert.equal(layer.style.fontSize, '24px', '18 px on a 1280-wide stage');

    // The preview row shows the value it is now using.
    assert.equal(rows[0].querySelector('.cfg-value').textContent, '18 px');

    // A preset applies at once and lands in the same key.
    env.player.handleKey('ArrowUp');     // back to the reset (still rows -> reset)
    env.player.handleKey('ArrowLeft');   // walk back through the presets
    env.player.handleKey('Enter');
    const afterPreset = JSON.parse(env.win.localStorage.getItem('tp.subsStyle'));
    assert.ok(Object.keys(afterPreset).length >= 8, 'a whole config is stored');
  } finally {
    env.player.destroy();
  }
});

test('the settings survive a remount through localStorage', async () => {
  const store = memoryStore();
  store.setItem('tp.subsStyle', JSON.stringify({ size: 36, color: '#ffe680', bg: 'soft', shadow: 1, shadowDir: 'down', shadowColor: '#000000', bottomPct: 8, font: 'serif' }));
  const { doc, win } = createDocument();
  win.localStorage = store;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const player = mount(container, {
    baseUrl: BASE, token: TOKEN, target: TORRENT, autoplay: false, fetch: makeFetch([['/markers/', MARKERS]]),
  });
  try {
    const layer = container.querySelector('.pl-captions');
    assert.equal(layer.style.fontSize, '49px', '36 px scaled for the stage');
    assert.equal(layer.style.color, '#ffe680');
    assert.match(layer.style.background, /rgba/);
  } finally {
    player.destroy();
  }
});

test('destroy() takes the extras and the modal listeners back', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  await settle();
  const gear = env.$('#pl-cfg');
  const listeners = gear.listenerCount();
  assert.ok(listeners > 0, 'the gear is wired while mounted');
  env.player.destroy();
  assert.equal(gear.listenerCount(), 0, 'and unwired after destroy');
  assert.equal(env.container.children.length, 0);
});

test('the wheel closes the drawer it opened', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    env.root.querySelector('.seek-peek').click();
    await settle();
    assert.ok(env.root.querySelector('.seek-strip'), 'the foot opens it');
    env.$('.pl-stage').dispatchEvent({ type: 'wheel', deltaY: -120, target: env.$('.pl-stage') });
    await settle();
    // The close is a fade: the node stays on screen carrying `is-out` while the
    // exit transition runs, and only then is it dropped. Never hand a stub node
    // to assert.equal — the failure diff walks the object and hangs the file.
    const leaving = env.root.querySelector('.seek-strip');
    assert.equal(!!leaving && leaving.classList.contains('is-out'), true, 'a wheel up starts the exit');
    await sleep(STRIP_EXIT_MS);
    assert.equal(!!env.root.querySelector('.seek-strip'), false, 'and the drawer leaves for good');
  } finally {
    env.player.destroy();
  }
});

test('opening the caption menu puts the focus on the track in use', async () => {
  const fetchImpl = makeFetch([
    ['/subtitles.vtt', 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nOla\n'],
    ['/subtitles', {
      tracks: [
        { id: '0', label: 'Inglês', lang: 'en' },
        { id: '1', label: 'Português (auto)', lang: 'pt', translated: true },
      ],
    }],
    ['/markers/', { duration: 600 }],
  ]);
  const env = setup({ fetch: fetchImpl });
  try {
    await settle();
    await settle();
    // The default rendition is the machine translation, and it is not the first
    // row of the list: the menu has to open with the focus already on it.
    const chosen = String(env.wrap.querySelector('#subs-select').value);
    env.$('#subs-toggle').click();
    await settle();
    const focused = env.doc.activeElement;
    assert.ok(focused, 'something took the focus');
    assert.equal(focused.getAttribute('data-id'), chosen, 'the chosen track, not the top of the list');
    assert.equal(focused.classList.contains('is-selected'), true, 'and it is the marked one');
    assert.equal(focused === env.root.querySelector('.pl-menu-item'), false, 'never the first row');
  } finally {
    env.player.destroy();
  }
});


/* ------------------------------------------------ the clock of the bar (T65)
   An EVENT playlist without `#EXT-X-ENDLIST` — every episode still being
   downloaded/remuxed — reaches the page as `duration === Infinity`. The bar used
   to treat that as "no total": `--:--` on the right, 0 % on the track, and the
   viewer saw only the elapsed time. These tests pin the three cases the spec
   names: a `duration` that starts unknown, a `durationchange`, and a position
   that survives both. */

/* What hls.js leaves on the element for a growing playlist: no finite duration,
   and the produced segments as the seekable range. */
function growingPlaylist(video, produced) {
  video.duration = Infinity;
  video.seekable = { length: 1, start: () => 0, end: () => produced };
}

const bar = (env) => ({
  now: env.$('#pl-time-now').textContent,
  total: env.$('#pl-time-total').textContent,
  growing: env.$('#pl-time-total').classList.contains('is-growing'),
  played: env.$('#pl-seek-played').style.width,
  valuetext: env.$('#pl-seek').getAttribute('aria-valuetext'),
});

test('a growing playlist shows the total and the position, not only the elapsed time', async () => {
  const env = setup({ routes: [['/markers/', 503]] });
  try {
    await settle();
    growingPlaylist(env.video, 600);
    env.video.currentTime = 100;
    env.video.dispatchEvent({ type: 'durationchange', target: env.video });

    const shown = bar(env);
    assert.equal(shown.now, '1:40', 'the position');
    assert.equal(shown.total, '10:00', 'the sum of the produced segments, never --:--');
    assert.equal(shown.growing, true, 'and it says it is still growing');
    assert.equal(shown.played, '16.67%', 'the bar covers the produced timeline');
    assert.match(shown.valuetext, /em andamento/);
  } finally {
    env.player.destroy();
  }
});

test('new segments grow the total and leave the position where it is', async () => {
  const env = setup({ routes: [['/markers/', 503]] });
  try {
    await settle();
    growingPlaylist(env.video, 600);
    env.video.currentTime = 100;
    env.video.dispatchEvent({ type: 'durationchange', target: env.video });
    assert.equal(bar(env).total, '10:00');

    // The download advanced: 150 s more of the episode exist.
    growingPlaylist(env.video, 750);
    env.video.dispatchEvent({ type: 'durationchange', target: env.video });
    const shown = bar(env);
    assert.equal(shown.total, '12:30', 'the total followed production');
    assert.equal(shown.now, '1:40', 'the playhead did not move');
    assert.equal(shown.played, '13.33%', 'and the fraction was recomputed, not reset');
  } finally {
    env.player.destroy();
  }
});

test('a durationchange never zeroes or stalls the position', async () => {
  const env = setup({ routes: [['/markers/', 503]] });
  try {
    await settle();
    growingPlaylist(env.video, 600);
    env.video.currentTime = 100;
    env.video.dispatchEvent({ type: 'durationchange', target: env.video });

    // The three shapes a `duration` takes while a playlist is written: unknown,
    // infinite, then a number. None of them may touch the playhead.
    const shapes = [NaN, Infinity, 900];
    for (const shape of shapes) {
      env.video.duration = shape;
      env.video.dispatchEvent({ type: 'durationchange', target: env.video });
      assert.equal(env.video.currentTime, 100, 'the media position is untouched');
      assert.equal(bar(env).now, '1:40', 'and the bar still shows it (duration ' + shape + ')');
    }
  } finally {
    env.player.destroy();
  }
});

test('the total never moves backwards under the playhead', async () => {
  const env = setup({ routes: [['/markers/', 503]] });
  try {
    await settle();
    growingPlaylist(env.video, 900);
    env.video.currentTime = 300;
    env.video.dispatchEvent({ type: 'durationchange', target: env.video });
    assert.equal(bar(env).total, '15:00');

    // A playlist reload that reports less (a range dropped, a torn manifest)
    // must not shrink the bar: the playhead would jump to the far right.
    growingPlaylist(env.video, 600);
    env.video.dispatchEvent({ type: 'durationchange', target: env.video });
    assert.equal(bar(env).total, '15:00', 'the floor holds');
    assert.equal(bar(env).now, '5:00');
  } finally {
    env.player.destroy();
  }
});

test('the probe duration wins and drops the growing marker', async () => {
  const env = setup({ routes: [['/markers/', { duration: 1422 }]] });
  try {
    await settle();
    growingPlaylist(env.video, 600);
    env.video.currentTime = 300;
    env.video.dispatchEvent({ type: 'durationchange', target: env.video });

    const shown = bar(env);
    assert.equal(shown.total, '23:42', 'the length of the file, not of the prefix');
    assert.equal(shown.now, '5:00');
    assert.equal(shown.growing, false, 'a known length is not marked as growing');
  } finally {
    env.player.destroy();
  }
});

test('a seek keeps its position through the next durationchange', async () => {
  const env = setup({ routes: [['/markers/', 503]] });
  try {
    await settle();
    growingPlaylist(env.video, 600);
    env.video.dispatchEvent({ type: 'durationchange', target: env.video });

    env.video.currentTime = 240;
    env.video.dispatchEvent({ type: 'seeking', target: env.video });
    assert.equal(bar(env).now, '4:00', 'the bar followed the seek at once');

    growingPlaylist(env.video, 900);
    env.video.dispatchEvent({ type: 'durationchange', target: env.video });
    assert.equal(bar(env).now, '4:00', 'still the place the viewer chose');
    assert.equal(bar(env).played, '26.67%', 'within the new total');
  } finally {
    env.player.destroy();
  }
});

test('the clock resolver: probe, then a finite duration, then the produced sum', async () => {
  const { resolveTotal } = await import('../packages/player-ui/src/clock.js');
  const video = (duration, produced) => ({
    duration,
    seekable: { length: produced ? 1 : 0, start: () => 0, end: () => produced || 0 },
  });

  assert.deepEqual(resolveTotal(video(Infinity, 600), 0, 0), { seconds: 600, live: true });
  assert.deepEqual(resolveTotal(video(Infinity, 600), 1422, 0), { seconds: 1422, live: false });
  assert.deepEqual(resolveTotal(video(600, 0), 0, 0), { seconds: 600, live: false });
  // A probe of a file that was still arriving knows less than what exists.
  assert.deepEqual(resolveTotal(video(Infinity, 900), 300, 0), { seconds: 900, live: true });
  // Nothing known: the bar keeps its placeholder.
  assert.deepEqual(resolveTotal(video(NaN, 0), 0, 0), { seconds: 0, live: false });
});
