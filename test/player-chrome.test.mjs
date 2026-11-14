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
import { sanitizeMarkers, spanHas, chapterIndexAt, chapterAt, chapters } from '../packages/player-ui/src/markers.js';
import { bitfieldBytes, pieceOn, filePieceRange, buildCells, pieceMap } from '../packages/player-ui/src/pieces.js';

const TORRENT = { kind: 'torrent', hash: 'abc123def456', index: 0 };
const LOCAL = { kind: 'local', ref: 'bG9jYWwvbW92aWUubXA0' };
const BASE = 'http://host:8498';
const TOKEN = 's3cret';

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const settleTwice = async () => { await settle(); await settle(); };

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

/* ------------------------------------------------------------- pure parts */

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

test('pieces: base64 bitfield, file range and the aggregated cells', () => {
  // 0xFF is eight pieces present; 0xF0 is four present then four missing.
  assert.deepEqual(Array.from(bitfieldBytes('/w==')), [255]);
  assert.deepEqual(Array.from(bitfieldBytes('8A==')), [240]);
  assert.equal(pieceOn(bitfieldBytes('/w=='), 0), true, 'bit 0 is the MSB of the first byte');
  assert.equal(pieceOn(bitfieldBytes('8A=='), 3), true);
  assert.equal(pieceOn(bitfieldBytes('8A=='), 4), false);
  assert.equal(pieceOn(bitfieldBytes(''), 0), false);

  const range = filePieceRange({ offset: 250, length: 300 }, 100, 20);
  assert.deepEqual(range, { first: 2, last: 5, count: 4 });
  assert.equal(filePieceRange({ offset: 0, length: 0 }, 100, 20), null);
  assert.equal(filePieceRange({ offset: 0, length: 10 }, 0, 20), null);

  const cells = buildCells({ bytes: bitfieldBytes('8A=='), first: 0, last: 7, cells: 4 });
  assert.deepEqual(cells, [2, 2, 0, 0], 'two cells done, two empty');
  // 0xAA is "on, off, on, off": a bucket that straddles reads as partial.
  const mixed = buildCells({ bytes: bitfieldBytes('qg=='), first: 0, last: 7, cells: 2 });
  assert.deepEqual(mixed, [1, 1], 'some pieces under the cell is partial');
  assert.deepEqual(buildCells({ bytes: bitfieldBytes('qg=='), first: 0, last: 7, cells: 1 }), [1]);
  assert.deepEqual(buildCells({ bytes: bitfieldBytes('AA=='), first: 0, last: 7, cells: 1 }), [0],
    '0x00 is eight missing pieces');

  const map = pieceMap({ files: [{ index: 0, offset: 0, length: 800 }] }, 0,
    { pieceCount: 8, pieceSize: 100, bitfield: '/w==' }, 200);
  assert.equal(map.length, 200);
  assert.ok(map.every((cell) => cell === 2), 'a fully downloaded file is a full map');
  assert.equal(pieceMap({ files: [] }, 0, { pieceCount: 8, pieceSize: 100, bitfield: '/w==' }), null);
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
    seekTo(env, 1340);
    assert.equal(next.hidden, false, 'inside the credits the pill is up');
    assert.equal(next.textContent, 'Próximo episódio');

    seekTo(env, 800);
    assert.equal(next.hidden, true, 'outside the credits it is gone');

    seekTo(env, 1345);
    env.player.handleKey('Enter');
    assert.equal(advanced, 1, 'Enter on the focused pill calls onNext');
    assert.equal(next.hidden, true, 'and the pill leaves');
  } finally {
    env.player.destroy();
  }
});

test('Enter on the focused skip pill jumps to the end of the intro', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const skip = env.$('#seek-skip-intro');
    seekTo(env, 3);
    assert.equal(env.doc.activeElement, skip, 'a pill that appears takes the focus');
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
    seekTo(env, 3);
    assert.equal(env.doc.activeElement, skip);
    seekTo(env, 500);
    assert.equal(skip.hidden, true);
    assert.notEqual(env.doc.activeElement, skip, 'the focus never stays on a hidden button');
  } finally {
    env.player.destroy();
  }
});

test('the arrows walk pill -> OSD and are consumed instead of reaching the host', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    seekTo(env, 3);
    const skip = env.$('#seek-skip-intro');
    assert.equal(env.doc.activeElement, skip);
    const before = env.video.currentTime;

    assert.equal(env.player.handleKey('ArrowRight'), true, 'consumed');
    assert.notEqual(env.doc.activeElement, skip, 'the focus left the pill for the OSD');
    assert.equal(env.video.currentTime, before, 'and the playhead did not move');

    // Once the focus is in the OSD the arrows are the usual ±10 s again.
    env.player.handleKey('ArrowRight');
    assert.equal(env.video.currentTime, before + 10);
  } finally {
    env.player.destroy();
  }
});

/* --------------------------------------------------------------- chapters */

test('the chapter bar is built from markers, with a label per chapter and ticks on the seek', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const bar = env.$('#pl-chapters');
    assert.equal(bar.hidden, false, 'the bar is up');
    const cells = env.$('#pl-chapters-rail').children;
    assert.equal(cells.length, 5, 'one segment per chapter, the 0 s one included');
    assert.deepEqual(cells.map((cell) => cell.querySelector('.pl-chapter-name').textContent),
      ['Intro', 'OP', 'Part A', 'Part B', 'ED']);
    // Widths follow the chapter, so the bar covers the timeline in proportion.
    assert.ok(Number(cells[2].style.flexGrow) > Number(cells[1].style.flexGrow));
    // The 0 s chapter is not a mark (the bar already starts there).
    assert.equal(env.root.querySelectorAll('.seek-chapter-tick').length, 4);
    // The bar reads the position: the segment under the playhead is marked.
    seekTo(env, 500);
    assert.equal(cells[2].classList.contains('is-current'), true);
    seekTo(env, 50);
    assert.equal(cells[1].classList.contains('is-current'), true);
  } finally {
    env.player.destroy();
  }
});

test('the chapter under the pointer is spelled out above the bar', async () => {
  const env = setup({ routes: [['/markers/', MARKERS]] });
  try {
    await settle();
    const seek = env.$('#pl-seek');
    seek.dispatchEvent({ type: 'pointermove', pointerType: 'mouse', clientX: 160 });
    const peek = env.$('#pl-chapter-peek');
    assert.equal(peek.hidden, false);
    assert.ok(['Intro', 'OP', 'Part A', 'Part B', 'ED'].includes(peek.textContent), peek.textContent);
    seek.dispatchEvent({ type: 'pointerleave' });
    assert.equal(peek.hidden, true, 'leaving the bar hides the label');
  } finally {
    env.player.destroy();
  }
});

test('no chapters in the answer: the bar hides silently instead of erroring', async () => {
  const env = setup({ routes: [['/markers/', { duration: 1449 }]] });
  try {
    await settle();
    assert.equal(env.$('#pl-chapters').hidden, true);
    assert.equal(env.$('#pl-chapters-rail').children.length, 0);
    assert.equal(env.root.querySelectorAll('.seek-chapter-tick').length, 0);
    assert.equal(env.$('#seek-skip-intro').hidden, true);

    // A 503 on the probe is the same: an empty timeline, no pill, no bar.
    const failed = setup({ routes: [['/markers/', 503]] });
    try {
      await settle();
      assert.equal(failed.$('#pl-chapters').hidden, true);
      assert.equal(failed.$('#seek-skip-intro').hidden, true);
    } finally {
      failed.player.destroy();
    }
  } finally {
    env.player.destroy();
  }
});

/* ----------------------------------------------------------------- pieces */

test('a torrent target paints the piece map from /pieces', async () => {
  const fetchImpl = makeFetch([
    ['/pieces', { pieceCount: 8, pieceSize: 100, bitfield: '8A==' }],
    ['/api/torrents', { torrents: [TORRENT_ENTRY] }],
    ['/markers/', MARKERS],
    ['/subtitles', { tracks: [] }],
  ]);
  const env = setup({ fetch: fetchImpl });
  try {
    await settleTwice();
    assert.ok(fetchImpl.calls.some((call) => call.url.indexOf(`/api/torrents/${TORRENT.hash}/pieces`) >= 0),
      'the piece map asks the engine');
    const map = env.$('#pl-pieces');
    assert.ok(map, 'the strip exists for a torrent');
    assert.equal(map.hidden, false);
    const cells = map.children;
    assert.equal(cells.length, 200, '200 cells, the count the contract documents');
    // 8 pieces of 100 bytes for an 800-byte file: the first half is on disk.
    const done = cells.filter((cell) => cell.classList.contains('is-on')).length;
    const part = cells.filter((cell) => cell.classList.contains('is-part')).length;
    assert.equal(done, 100, 'half the file is downloaded');
    assert.equal(part + done, 100, 'nothing beyond the downloaded half is painted');
  } finally {
    env.player.destroy();
  }
});

test('a library file has no piece map at all', async () => {
  const fetchImpl = makeFetch([
    ['/markers/local/', MARKERS],
    ['/api/local/subtitles', { tracks: [] }],
  ]);
  const env = setup({ fetch: fetchImpl, mount: { target: LOCAL } });
  try {
    await settleTwice();
    assert.equal(env.$('#pl-pieces'), null, 'the strip is not even in the markup');
    assert.equal(env.root.querySelectorAll('.pl-piece').length, 0);
    assert.ok(!fetchImpl.calls.some((call) => call.url.indexOf('/pieces') >= 0),
      'and nothing asks for pieces: ' + fetchImpl.calls.map((c) => c.url).join(' '));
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
