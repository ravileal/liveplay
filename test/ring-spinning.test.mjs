/*
 * The loading ring turns while the player waits, and stops when it plays.
 *
 * The owner's request: "ao estar carregando alguma parte (...) devemos mostrar
 * uma animacao de carregando com o circulo do meio girando. Se possivel, mostrar
 * o percentual com o circulo do meio indicando o progresso."
 *
 * The ring already painted the percentage; what it did not do was MOVE. These
 * tests pin the state machine of the motion, not the pixels (a DOM stub has no
 * animation clock, so "it turned" is asserted in test/browser/ringspin.js by
 * comparing two real screenshots):
 *
 *   - `is-spinning` is on while the engine says "waiting for data" (which is
 *     also the seek-pending and the buffering path — all three go through
 *     chrome.setLoading);
 *   - it goes off, and the ring hides, the moment the picture advances again;
 *   - an unknown percentage spins with NO number (no invented 0,0 %);
 *   - the percentage is still written exactly once on screen.
 *
 * They fail on 0.6.6 (no `is-spinning` at all) and pass on the spinning ring.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDocument } from './dom-stub.mjs';
import { mount } from '../packages/player-ui/dist/player-ui.js';

const BASE = 'http://host:8498';
const HASH = 'a'.repeat(40);

const json = (payload) => Promise.resolve({
  ok: true, status: 200,
  json: () => Promise.resolve(payload),
  text: () => Promise.resolve(JSON.stringify(payload)),
});
const missing = () => Promise.resolve({
  ok: false, status: 404,
  json: () => Promise.reject(new Error('404')),
  text: () => Promise.resolve(''),
});

/* The two numbers the ring reads: the percentage it paints and the peers/rate
   the pill below it paints. `percentDone: null` is the "torrent not listed yet"
   answer the server really gives while the magnet is still being added. */
function server(options = {}) {
  const torrent = {
    hash: HASH,
    name: 'Show S01E02 1080p',
    files: [{ index: 0, name: 'Show S01E02 1080p.mkv' }],
    percentDone: options.percentDone === undefined ? 0.42 : options.percentDone,
    peersConnected: 7,
    rateDownload: 1200000,
    status: 4,
  };
  return (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (path.indexOf('/api/torrents') >= 0) return json({ torrents: [torrent] });
    if (path.indexOf('/markers/') >= 0) return json({ duration: 600 });
    if (path.indexOf('/subtitles') >= 0) return json({ tracks: [] });
    return missing();
  };
}

const LOCAL = { kind: 'local', ref: 'L2FuaW1lcy9lcC5ta3Y' };

function setup(options = {}) {
  const { doc, win } = createDocument();
  const container = doc.createElement('div');
  container.id = 'host-slot';
  doc.body.appendChild(container);
  const fetchImpl = server(options);
  const player = mount(container, {
    baseUrl: BASE,
    token: 's3cret',
    target: options.target || { kind: 'torrent', hash: HASH, index: 0 },
    autoplay: false,
    fetch: fetchImpl,
  });
  return { doc, win, container, player, wrap: container.children[0] };
}

const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

/* Same driver as player-ui.test.mjs: the step is smaller than the 1 s tick so
   overdue timers are not stretched by node's mock clock. */
async function tickFor(t, ms, step = 500) {
  for (let left = ms; left > 0; left -= step) {
    t.mock.timers.tick(Math.min(step, left));
    await flush();
  }
}

/* Every rendered `NN%` / `NN,N%` inside one node, reading only leaves with
   their own text (an ancestor's textContent would count the same token once
   per level) and skipping hidden subtrees. Which nodes may carry it is a
   separate question: the browser proof (test/browser/ringspin.js) is the one
   that counts real painted pixels and computed styles. */
function percentTokensIn(el) {
  const tokens = [];
  const walk = (node) => {
    if (!node || !node.children) return;
    const style = node.style || {};
    if (node.hidden === true || style.display === 'none' || style.visibility === 'hidden') return;
    // The stub keeps a lone text value in `_text` (no child node) and children
    // in `childNodes`; read both, but never the subtree's textContent.
    const own = (node.childNodes || []).filter((child) => !child.tagName)
      .map((child) => String(child.textContent || ''));
    if (!own.length) own.push(String(node._text || ''));
    const text = own.join('');
    const found = text.match(/\d+(?:[.,]\d+)?\s*%/g);
    if (found) tokens.push({ owner: node.className || node.id || node.tagName, token: found[0] });
    (node.children || []).forEach(walk);
  };
  walk(el);
  return tokens;
}

function ringTokens(wrap) {
  return percentTokensIn(wrap.querySelector('#seek-ring'));
}
function pillTokens(wrap) {
  return percentTokensIn(wrap.querySelector('#pl-waiting'));
}

test('a frozen picture spins the central ring and keeps the percentage inside it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ percentDone: 0.42 });
  try {
    await flush();
    const video = env.wrap.querySelector('video');
    video.paused = false;
    video.currentTime = 12;
    await tickFor(t, 6000);

    const ring = env.wrap.querySelector('#seek-ring');
    assert.equal(ring.hidden, false, 'the ring is up while the picture is frozen');
    assert.equal(env.wrap.querySelector('.seek-ring-label').textContent, '42,0%',
      'the percentage lives inside the circle');
    assert.equal(ring.classList.contains('is-spinning'), true,
      'the ring turns while the player waits — this is the bug: 0.6.6 leaves it dead still');

    const tokens = ringTokens(env.wrap);
    assert.equal(tokens.length, 1, 'one percentage inside the circle, got ' + JSON.stringify(tokens));
    assert.match(String(tokens[0].owner), /seek-ring-label/, 'and it is the ring\'s own label');
    assert.equal(pillTokens(env.wrap).length, 0, 'the pill below it never repeats the number');
    assert.match(env.wrap.querySelector('#pl-waiting').textContent, /7 peers/,
      'the pill still carries what the ring cannot');
  } finally {
    env.player.destroy();
  }
});

test('the arc keeps showing the progress, and the label is not rotated away with it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ percentDone: 0.42 });
  try {
    await flush();
    const video = env.wrap.querySelector('video');
    video.paused = false;
    video.currentTime = 12;
    await tickFor(t, 6000);

    const ring = env.wrap.querySelector('#seek-ring');
    const arc = ring.querySelector('.seek-ring-arc');
    // 42 % of the circle is painted: the spinner is a second layer, so filling
    // the arc and turning it are not the same element fighting itself.
    const circ = 2 * Math.PI * 54;
    const offset = Number.parseFloat(arc.style.strokeDashoffset);
    assert.ok(Math.abs(offset - (circ - circ * 0.42)) < 1.5,
      'the arc still encodes 42 % (offset ' + offset + ' of ' + circ + ')');

    const spinner = ring.querySelector('.seek-ring-spinner');
    assert.ok(spinner, 'a separate layer does the turning');
    assert.ok(spinner.querySelector('.seek-ring-spin-arc'), 'and it is an arc, not a symmetric circle');
    assert.equal(ring.querySelector('.seek-ring-label').textContent, '42,0%');

    // The label is a sibling of the layers, never a child of the moving one:
    // rotating the svg must not carry the number with it.
    assert.equal(spinner.contains(ring.querySelector('.seek-ring-label')), false,
      'the percentage is not inside the rotating layer');
  } finally {
    env.player.destroy();
  }
});

test('the spin stops, and the ring hides, as soon as the picture advances', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ percentDone: 0.42 });
  try {
    await flush();
    const video = env.wrap.querySelector('video');
    video.paused = false;
    video.currentTime = 12;
    await tickFor(t, 6000);

    const ring = env.wrap.querySelector('#seek-ring');
    assert.equal(ring.classList.contains('is-spinning'), true);

    video.readyState = 3; // data is ahead: the advance is real playback, not a stall
    video.currentTime = 12.5; // the picture moved: not waiting any more
    await tickFor(t, 1500);
    assert.equal(ring.hidden, true, 'the ring is gone while the film plays');
    assert.equal(ring.classList.contains('is-spinning'), false, 'and nothing keeps turning behind it');
    assert.equal(ringTokens(env.wrap).length, 0, 'no percentage left over a playing picture');
  } finally {
    env.player.destroy();
  }
});

test('an unknown percentage spins with no number instead of inventing 0,0 %', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const env = setup({ percentDone: null });
  try {
    await flush();
    const video = env.wrap.querySelector('video');
    video.paused = false;
    video.currentTime = 12;
    await tickFor(t, 6000);

    const ring = env.wrap.querySelector('#seek-ring');
    assert.equal(ring.hidden, false, 'the ring still says the player is waiting');
    assert.equal(ring.classList.contains('is-unknown'), true, 'the arc reads as indeterminate');
    assert.equal(ring.classList.contains('is-spinning'), true, 'and it turns');
    assert.equal(env.wrap.querySelector('.seek-ring-label').textContent, '', 'no number is painted');
    assert.equal(ringTokens(env.wrap).length, 0, 'nothing invented in the circle');
    assert.equal(pillTokens(env.wrap).length, 0, 'and nothing invented below it');
  } finally {
    env.player.destroy();
  }
});

/* The path the owner actually hits: the media element stops for lack of data.
   On 0.6.8 the `waiting` event only reached tickWaiting(), which returns early
   for a library file, so a real buffer left the screen with no ring at all —
   measured on production: `waiting` at 3.5 s, readyState 1, `#seek-ring`
   display:none for the next 9 s. */
test('a library file that stops for data shows the ring too, straight from the event', () => {
  const env = setup({ target: LOCAL });
  try {
    const video = env.wrap.querySelector('video');
    const ring = env.wrap.querySelector('#seek-ring');
    video.paused = false;
    video.readyState = 1;
    video.dispatchEvent({ type: 'waiting' });

    assert.equal(ring.hidden, false, 'the wait paints the ring for a local file as well');
    assert.equal(ring.classList.contains('is-spinning'), true, 'and it turns');
    assert.equal(ring.classList.contains('is-unknown'), true, 'no torrent, no number');
    assert.equal(env.wrap.querySelector('.seek-ring-label').textContent, '');

    // Data is back: the same event family takes it off the screen.
    video.readyState = 4;
    video.dispatchEvent({ type: 'playing' });
    assert.equal(ring.hidden, true, 'playing hides the ring');
    assert.equal(ring.classList.contains('is-spinning'), false);
  } finally {
    env.player.destroy();
  }
});

/* A starved HLS stream can sit at readyState 2 (HAVE_CURRENT_DATA) while the
   picture is frozen: the property says "there is a frame", the event says
   "nothing is moving". The event has to win, or the ring never comes up. */
test('the element saying it is waiting beats a readyState that looks fine', () => {
  const env = setup({ target: LOCAL });
  try {
    const video = env.wrap.querySelector('video');
    const ring = env.wrap.querySelector('#seek-ring');
    video.paused = false;
    video.readyState = 2;
    video.dispatchEvent({ type: 'stalled' });
    assert.equal(ring.hidden, false, 'readyState 2 with a stalled element still means waiting');

    video.readyState = 3;
    video.dispatchEvent({ type: 'canplay' });
    assert.equal(ring.hidden, true, 'canplay is data being back');
  } finally {
    env.player.destroy();
  }
});

/* A seek is the other way in, and it does not announce itself as `waiting`:
   measured on the production HLS route, `video.currentTime = 900` emitted
   `seeking` and stayed there for 14 s with a frozen picture. The trigger has to
   be on the entry of that state. */
function seekable(env) {
  const video = env.wrap.querySelector('video');
  const seek = { on: true };
  Object.defineProperty(video, 'seeking', { configurable: true, get: () => seek.on, set: () => {} });
  return { video, seek, ring: env.wrap.querySelector('#seek-ring') };
}

test('a seek with no data lights the ring on the seeking event alone', () => {
  const env = setup({ target: LOCAL });
  try {
    const { video, ring } = seekable(env);
    video.paused = false;
    video.readyState = 1;      // no frame at the target yet
    video.dispatchEvent({ type: 'seeking' });

    assert.equal(ring.hidden, false, 'no `waiting` event needed: the seek itself is the wait');
    assert.equal(ring.classList.contains('is-spinning'), true);
  } finally {
    env.player.destroy();
  }
});

test('a seek still in flight after the grace period lights the ring even when readyState looks fine', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = setup({ target: LOCAL });
  try {
    const { video, seek, ring } = seekable(env);
    video.paused = false;
    video.readyState = 2;      // HAVE_CURRENT_DATA: the property says nothing is wrong
    video.dispatchEvent({ type: 'seeking' });
    assert.equal(ring.hidden, true, 'no flash for a seek that may land in a frame');

    t.mock.timers.tick(300);
    assert.equal(ring.hidden, false, 'still seeking after the grace: the picture is frozen, show it');
    assert.equal(ring.classList.contains('is-spinning'), true);

    seek.on = false;
    video.readyState = 4;
    video.dispatchEvent({ type: 'seeked' });
    assert.equal(ring.hidden, true, 'the seek landed, the ring leaves');
  } finally {
    env.player.destroy();
  }
});

test('an instant seek never flashes the ring', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = setup({ target: LOCAL });
  try {
    const { video, seek, ring } = seekable(env);
    video.paused = false;
    video.readyState = 4;
    video.dispatchEvent({ type: 'seeking' });
    seek.on = false;
    video.dispatchEvent({ type: 'seeked' });

    t.mock.timers.tick(1000);
    assert.equal(ring.hidden, true, 'a seek that lands inside the grace leaves nothing behind');
  } finally {
    env.player.destroy();
  }
});

test('the stylesheet carries the turn, and reduced motion gets a pulse instead', () => {
  const extras = readFileSync(new URL('../packages/player-ui/src/styles/extras.css', import.meta.url), 'utf8');
  const player = readFileSync(new URL('../packages/player-ui/src/styles/player.css', import.meta.url), 'utf8');
  const dist = readFileSync(new URL('../packages/player-ui/dist/player-ui.css', import.meta.url), 'utf8');

  const ok = (pattern, text, message) => assert.ok(pattern.test(text), message);
  ok(/@keyframes\s+lp-seek-ring-spin\b/, extras, 'the turn is a keyframe');
  ok(/\.seek-ring\.is-spinning\s+\.seek-ring-spinner\s*\{[^}]*animation:\s*lp-seek-ring-spin/, extras,
    'and it is attached to the spinning class, not to the ring always');
  ok(/@keyframes\s+lp-seek-ring-breathe\b/, extras, 'the reduced-motion alternative exists');

  // Reduced motion wins over the spin: `animation` shorthand would otherwise
  // still turn, and the block in player.css is the one that owns that promise.
  const reduced = player.slice(player.indexOf('prefers-reduced-motion: reduce'));
  ok(/\.seek-ring\.is-spinning\s+\.seek-ring-spinner\s*\{[^}]*animation:\s*none\s*!important/, reduced,
    'the spin is switched off under prefers-reduced-motion');
  ok(/\.seek-ring\.is-spinning\s+\.seek-ring-spin-arc\s*\{[^}]*animation:\s*lp-seek-ring-breathe/, reduced,
    'and replaced by the pulse');

  ok(/lp-seek-ring-spin/, dist, 'the shipped stylesheet is the built one');
});
