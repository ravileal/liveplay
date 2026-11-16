/*
 * Package tests — no browser, no network, no node_modules.
 *
 * The player bundle is imported from dist/ (that is the shipped artifact, and
 * the CSS imports only esbuild can resolve never reach Node), while the pure
 * modules under src/ are imported directly.
 *
 * The DOM comes from ./dom-stub.mjs: see the note at the top of that file for
 * why it is not jsdom.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDocument } from './dom-stub.mjs';
import { mount } from '../packages/player-ui/dist/player-ui.js';
import { createApi } from '../packages/player-ui/src/api.js';
import { parseVtt, cueAt, parseTimestamp, stripTags } from '../packages/player-ui/src/vtt.js';
import { waitingLabel, WAIT_MS } from '../packages/player-ui/src/waiting.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_JS = join(ROOT, 'packages/player-ui/dist/player-ui.js');
const DIST_CSS = join(ROOT, 'packages/player-ui/dist/player-ui.css');

const TORRENT = { kind: 'torrent', hash: 'abc123def456', index: 0 };
const LOCAL = { kind: 'local', ref: 'bG9jYWwvbW92aWUubXA0' }; // base64url of "local/movie.mp4"
const BASE = 'http://host:8498';
const TOKEN = 's3cret';

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/* fetch double: ordered [prefix, payload] pairs. A payload is an object
   (JSON), a string (text) or the number 503. */
function makeFetch(routes) {
  const calls = [];
  const impl = (url, init) => {
    const full = String(url);
    calls.push({ url: full, init: init || {} });
    const path = full.replace(/^https?:\/\/[^/]+/, '');
    for (const [prefix, payload] of routes) {
      if (path.indexOf(prefix) >= 0) {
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
  return { doc, win, container, player, fetch: fetchImpl, wrap: container.children[0] };
}

/* ------------------------------------------------------------------ build */

test('dist carries the JS bundle and the stylesheet', () => {
  assert.ok(existsSync(DIST_JS), 'dist/player-ui.js is missing — run `npm run build` (the gate does)');
  assert.ok(existsSync(DIST_CSS), 'dist/player-ui.css is missing — run `npm run build` (the gate does)');
  const js = readFileSync(DIST_JS, 'utf8');
  const css = readFileSync(DIST_CSS, 'utf8');
  assert.match(js, /export\s*\{/, 'the bundle must stay an ES module');
  assert.ok(js.includes('mount'), 'mount() must be exported');
  assert.ok(css.length > 10000, 'the stylesheet looks truncated');
});

/* ------------------------------------------------------------------ mount */

test('mount builds the tree inside the container it was given', () => {
  const env = setup();
  try {
    assert.equal(env.container.children.length, 1);
    assert.ok(env.wrap.classList.contains('lp-root'), 'the wrapper carries the scope class');
    const root = env.wrap.querySelector('#player');
    assert.ok(root, '#player exists inside the wrapper');
    assert.equal(root.hidden, false, 'the overlay is shown after mount');
    assert.ok(root.querySelector('video'), 'the video element is there');
    assert.ok(root.querySelector('.pl-seek'), 'the seek bar is there');
    assert.ok(root.querySelector('#subs-menu'), 'the subtitle menu is there');
  } finally {
    env.player.destroy();
  }
});

test('the close button exists only when the host passed onClose', () => {
  const without = setup();
  try {
    assert.equal(without.wrap.querySelector('#player-close'), null);
  } finally {
    without.player.destroy();
  }
  const withClose = setup({ mount: { onClose() {} } });
  try {
    assert.ok(withClose.wrap.querySelector('#player-close'), 'a host that can close gets the X');
  } finally {
    withClose.player.destroy();
  }
});

test('a TV gets neither the fullscreen nor the close button, in the markup itself', () => {
  // The desktop preview of the ten-foot UI passes the same flag: "TV mode has
  // no fullscreen and no X" holds for both surfaces.
  const tv = setup({ mount: { tv: true, onClose() {} } });
  try {
    const root = tv.wrap.querySelector('#player');
    assert.equal(root.querySelector('#pl-full'), null, 'no fullscreen button');
    assert.equal(root.querySelector('#player-close'), null, 'no close button');
    // Hidden by CSS would still be a node the D-pad can land on: the markup
    // has to be free of both.
    assert.equal(/pl-full|player-close/.test(tv.wrap.innerHTML), false, 'not even in the markup');
    assert.equal(root.classList.contains('is-tv'), true, 'and the root says it is a TV');
    // Nothing to wire, nothing to open: `f` stays a consumed no-op.
    assert.equal(tv.player.handleKey('f'), true, 'the key is swallowed, the API is never asked');
    assert.equal(tv.doc.fullscreenElement, null);
  } finally {
    tv.player.destroy();
  }

  const desktop = setup({ mount: { tv: false, onClose() {} } });
  try {
    const root = desktop.wrap.querySelector('#player');
    assert.ok(root.querySelector('#pl-full'), 'the desktop keeps the fullscreen button');
    assert.ok(root.querySelector('#player-close'), 'and the close button');
    assert.equal(root.classList.contains('is-tv'), false);
  } finally {
    desktop.player.destroy();
  }
});

test('mount rejects a missing or malformed target', () => {
  const { doc } = createDocument();
  const container = doc.createElement('div');
  assert.throws(() => mount(container, {}), /target is required/);
  assert.throws(() => mount(container, { target: { kind: 'torrent' } }), /target\.hash/);
  assert.throws(() => mount(container, { target: { kind: 'torrent', hash: 'ab', index: -1 } }), /target\.index/);
  assert.throws(() => mount(container, { target: { kind: 'local' } }), /target\.ref/);
  assert.throws(() => mount(container, { target: { kind: 'nope' } }), /must be "torrent" or "local"/);
});

/* -------------------------------------------------------------------- API */

test('api() builds baseUrl + token URLs and leaves the rest alone', () => {
  const bare = createApi({});
  assert.equal(bare.url('/hls/abc/0/master.m3u8'), '/hls/abc/0/master.m3u8');

  const api = createApi({ baseUrl: 'http://host:8498/', token: 'tok' });
  assert.equal(api.url('/hls/abc/0/master.m3u8'), 'http://host:8498/hls/abc/0/master.m3u8?token=tok');
  assert.equal(api.url('/thumb/local/xyz?t=5&w=240'),
    'http://host:8498/thumb/local/xyz?t=5&w=240&token=tok');
  // A route the engine does not protect stays clean.
  assert.equal(api.url('/public/thing'), 'http://host:8498/public/thing');
  // A token already in the query is not duplicated.
  assert.equal(api.url('/api/torrents?token=other'), 'http://host:8498/api/torrents?token=other');
  // Absolute URLs (what hls.js hands to xhrSetup) only get the token.
  assert.equal(api.url('http://host:8498/hls/a/0/seg0.m4s'),
    'http://host:8498/hls/a/0/seg0.m4s?token=tok');
});

test('a torrent target asks the server with baseUrl + token everywhere', async () => {
  const fetchImpl = makeFetch([
    ['/markers/', { duration: 600 }],
    ['/api/torrents/', { tracks: [] }],
    ['/api/torrents', { torrents: [{ hash: TORRENT.hash, name: 'Show', files: [{ index: 0, name: 'Ep 01.mkv' }] }] }],
    ['/subtitles', { tracks: [] }],
  ]);
  const env = setup({ fetch: fetchImpl });
  try {
    await settle();
    const urls = fetchImpl.calls.map((call) => call.url);
    assert.ok(urls.some((u) => u === `${BASE}/api/torrents?token=${TOKEN}`), 'torrent list: ' + urls.join(' '));
    assert.ok(urls.some((u) => u === `${BASE}/markers/${TORRENT.hash}/${TORRENT.index}?token=${TOKEN}`),
      'markers: ' + urls.join(' '));
    assert.ok(urls.some((u) => u.indexOf(`${BASE}/api/torrents/${TORRENT.hash}/${TORRENT.index}/subtitles?token=${TOKEN}`) === 0),
      'subtitle list: ' + urls.join(' '));
    // hls.js is not supported in Node, so the engine takes its direct fallback:
    // the URL proves the route shape and the token.
    const video = env.wrap.querySelector('video');
    assert.equal(video.src, `${BASE}/stream/${TORRENT.hash}/${TORRENT.index}?token=${TOKEN}`);
    // The bar shows the readable name; the raw filename stays in `title`.
    assert.equal(env.wrap.querySelector('#player-title').textContent, 'Ep 01');
    assert.equal(env.wrap.querySelector('#player-title').title, 'Ep 01.mkv');
  } finally {
    env.player.destroy();
  }
});

test('a local target addresses the library routes by ref', async () => {
  const fetchImpl = makeFetch([
    ['/markers/local/', { duration: 1449 }],
    ['/api/local/subtitles', { tracks: [] }],
  ]);
  const env = setup({ fetch: fetchImpl, mount: { target: LOCAL } });
  try {
    await settle();
    const urls = fetchImpl.calls.map((call) => call.url);
    const ref = encodeURIComponent(LOCAL.ref);
    assert.ok(urls.some((u) => u === `${BASE}/markers/local/${ref}?token=${TOKEN}`), urls.join(' '));
    assert.ok(urls.some((u) => u.indexOf(`${BASE}/api/local/subtitles?ref=${ref}&token=${TOKEN}`) === 0), urls.join(' '));
    // No torrent poll for a library file.
    assert.ok(!urls.some((u) => u.indexOf('/api/torrents') >= 0), 'a local file must not poll torrents');
    assert.equal(env.wrap.querySelector('#player-title').textContent, 'movie');
    assert.equal(env.wrap.querySelector('#player-title').title, 'movie.mp4');
  } finally {
    env.player.destroy();
  }
});

/* ------------------------------------------------------------------- keys */

test('handleKey reports whether the player consumed the key', () => {
  const env = setup();
  try {
    const video = env.wrap.querySelector('video');
    const volume = video.volume;
    assert.equal(env.player.handleKey('ArrowDown'), true, 'navigation down is ours');
    assert.equal(env.player.handleKey('ArrowUp'), true);
    assert.equal(video.volume, volume, 'the arrows never touch the volume');
    assert.equal(env.player.handleKey('ArrowRight'), true);
    assert.equal(env.player.handleKey(' '), true);
    assert.equal(env.player.handleKey('m'), true);
    assert.equal(env.player.handleKey('c'), true, 'c cycles the subtitle rendition');
    assert.equal(env.player.handleKey('q'), false, 'an unknown key is the host\'s');
    assert.equal(env.player.handleKey('Tab'), false);
    // `s` opens the caption settings; while that screen is up it owns every
    // key, and Escape gives it back.
    assert.equal(env.player.handleKey('s'), true);
    assert.equal(env.player.handleKey('q'), true, 'the modal consumes the keys');
    assert.equal(env.player.handleKey('Escape'), true, 'Escape closes the modal');
    assert.equal(env.player.handleKey('q'), false, 'closed again: the host decides');
  } finally {
    env.player.destroy();
  }
});

test('Escape closes only when the host gave onClose', () => {
  let closed = 0;
  const withClose = setup({ mount: { onClose: () => { closed++; } } });
  try {
    assert.equal(withClose.player.handleKey('Escape'), true);
    assert.equal(closed, 1);
  } finally {
    withClose.player.destroy();
  }
  const without = setup();
  try {
    assert.equal(without.player.handleKey('Escape'), false, 'no onClose: the host decides');
  } finally {
    without.player.destroy();
  }
});

test('the arrow keys move the playhead by ten seconds', async () => {
  const env = setup({ fetch: makeFetch([['/markers/', { duration: 600 }]]) });
  try {
    await settle();
    const video = env.wrap.querySelector('video');
    env.player.handleKey('ArrowRight');
    assert.equal(video.currentTime, 10);
    env.player.handleKey('ArrowLeft');
    assert.equal(video.currentTime, 0);
    env.player.handleKey('ArrowLeft');
    assert.equal(video.currentTime, 0, 'the playhead never goes below zero');
  } finally {
    env.player.destroy();
  }
});

/* ------------------------------------------------------------------- subs */

test('the menu lists every rendition plus "Desligada" and defaults to the translation', async () => {
  const vtt = 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\n<v Speaker>Olá <i>mundo</i> &amp; cia\n';
  const fetchImpl = makeFetch([
    ['/subtitles.vtt', vtt],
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
    const menu = env.wrap.querySelector('#subs-menu');
    const items = menu.querySelectorAll('.pl-menu-item');
    assert.equal(items.length, 3, 'two renditions + Desligada');
    assert.equal(items[0].textContent, 'Desligada');
    assert.equal(items[2].textContent, 'Português (auto)');
    const select = env.wrap.querySelector('#subs-select');
    assert.equal(select.value, '1', 'the machine translation is the default');
    assert.ok(env.wrap.querySelector('#pl-subs').classList.contains('is-on'));
    assert.ok(fetchImpl.calls.some((c) => c.url.indexOf('/subtitles.vtt?id=1') > 0 && c.url.indexOf('token=') > 0),
      'the chosen document is fetched through the tokenised api()');
  } finally {
    env.player.destroy();
  }
});

test('the caption layer paints the cue at the playhead and clears outside it', async () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nlinha um\nlinha dois\n\n' +
    '00:00:10.000 --> 00:00:12.000\nsegunda\n';
  const fetchImpl = makeFetch([
    ['/subtitles.vtt', vtt],
    ['/subtitles', { tracks: [{ id: '0', label: 'Inglês', lang: 'en' }] }],
    ['/markers/', { duration: 600 }],
  ]);
  const env = setup({ fetch: fetchImpl });
  try {
    await settle();
    await settle();
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    assert.ok(layer, 'the layer lives in the stage');

    video.currentTime = 2;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(layer.style.display, 'block');
    assert.equal(layer.textContent, 'linha um\nlinha dois');

    video.currentTime = 6;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(layer.style.display, 'none', 'no cue, no text');

    video.currentTime = 11;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(layer.textContent, 'segunda');
  } finally {
    env.player.destroy();
  }
});

test('translate opts in before the track list, so the pt-BR rendition is there', async () => {
  const fetchImpl = makeFetch([
    ['/api/local/translate', { enabled: true, playlist: 'index_vtt_pt.m3u8' }],
    ['/api/local/subtitles.vtt', 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nolá\n'],
    ['/api/local/subtitles', { tracks: [{ id: '1', label: 'Português (auto)', lang: 'pt', translated: true }] }],
    ['/markers/local/', { duration: 1449 }],
  ]);
  const env = setup({
    fetch: fetchImpl,
    mount: { target: LOCAL, translate: true },
  });
  try {
    await settle();
    await settle();
    const urls = fetchImpl.calls.map((c) => c.url);
    const at = (needle) => urls.findIndex((u) => u.indexOf(needle) === 0 || u.indexOf(needle) > 0);
    const translateAt = urls.findIndex((u) => u.indexOf('/api/local/translate') >= 0);
    const listAt = urls.findIndex((u) => u.indexOf('/api/local/subtitles') >= 0);
    assert.ok(translateAt >= 0, 'translate was posted');
    assert.ok(listAt > translateAt, 'the list is requested after the translation: ' + urls.join(' '));
    const post = fetchImpl.calls[translateAt];
    assert.equal(post.init.method, 'POST');
    assert.equal(JSON.parse(post.init.body).ref, LOCAL.ref);
    assert.equal(env.wrap.querySelector('#subs-select').value, '1');
    assert.equal(at('subtitles'), listAt);
  } finally {
    env.player.destroy();
  }
});

/* -------------------------------------------------------------- destroy */

test('destroy removes the DOM, the listeners, and adds nothing else to the document', async () => {
  const env = setup({ mount: { onClose() {} } });
  const video = env.wrap.querySelector('video');
  assert.ok(video.listenerCount('timeupdate') > 0, 'the engine listens while mounted');
  // The swipe is the one piece that lives on the document: a gesture starts on
  // the stage and may end anywhere, so `pointerup` follows the finger and
  // `pointercancel` drops it. Nothing else of the player belongs there.
  assert.deepEqual(env.doc.listeners.map((entry) => entry.type).sort(),
    ['pointercancel', 'pointerup'], 'only the swipe listens on the document');
  env.player.destroy();
  assert.equal(env.container.children.length, 0, 'the subtree is gone');
  assert.equal(video.listenerCount(), 0, 'every media listener was taken back');
  assert.equal(env.wrap.parentNode, null, 'the wrapper is detached from the host');
  assert.equal(env.doc.listeners.length, 2, 'destroy added nothing to the document');
  env.player.destroy(); // idempotent
  assert.equal(env.container.children.length, 0);
});

test('a second mount in the same document works after a destroy', () => {
  const first = setup();
  first.player.destroy();
  const second = setup();
  try {
    assert.ok(second.container.querySelector('#player'));
  } finally {
    second.player.destroy();
  }
});

/* --------------------------------------------------------------- report */

test('onReport gets position and the probed duration, never the growing buffer', async () => {
  const reports = [];
  const env = setup({
    fetch: makeFetch([['/markers/', { duration: 1449 }]]),
    mount: { onReport: (payload) => reports.push(payload) },
  });
  try {
    await settle();
    const video = env.wrap.querySelector('video');
    video.play();
    video.currentTime = 95;
    video.dispatchEvent({ type: 'timeupdate' });
    video.pause();
    await settle();
    assert.ok(reports.length >= 1, 'a pause reports the instant');
    const last = reports[reports.length - 1];
    assert.equal(last.position, 95);
    assert.equal(last.duration, 1449, 'the duration comes from /markers, not from video.duration');
  } finally {
    env.player.destroy();
  }
});

/* -------------------------------------------------------------------- CSS */

/* Rule headers of a stylesheet, comments removed, at-rules skipped. Keyframe
   steps ("from", "to", "50%") are not selectors. */
function ruleHeaders(css) {
  const body = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const headers = [];
  let insideKeyframes = 0;
  let i = 0;
  while (i < body.length) {
    const open = body.indexOf('{', i);
    if (open < 0) break;
    const start = body.lastIndexOf('}', open) + 1;
    const header = body.slice(start, open).trim();
    if (/^@keyframes/i.test(header)) insideKeyframes++;
    else if (!/^@/.test(header) && insideKeyframes === 0) headers.push(header);
    i = open + 1;
    // a keyframes block ends where its brace count returns to zero
    if (insideKeyframes > 0) {
      let depth = 0;
      let j = open;
      for (; j < body.length; j++) {
        if (body[j] === '{') depth++;
        else if (body[j] === '}') { depth--; if (depth === 0) break; }
      }
      insideKeyframes = 0;
      i = j + 1;
    }
  }
  return headers;
}

test('the stylesheet has no global selector: everything lives under .lp-root', () => {
  const css = readFileSync(DIST_CSS, 'utf8');
  assert.equal(/body\s*\./.test(css), false, 'no `body.` rules');
  assert.equal(/body\s*\{/.test(css), false, 'no bare `body` rule');
  assert.equal(/(^|[\s,}])html\s*\{/.test(css), false, 'no `html` rule');
  assert.equal(/:root/.test(css), false, 'no `:root` block');

  const headers = ruleHeaders(css);
  assert.ok(headers.length > 100, 'the sheet was read (' + headers.length + ' rules)');
  const offenders = [];
  for (const header of headers) {
    for (const selector of header.split(',')) {
      const sel = selector.trim();
      if (!sel) continue;
      const unscoped = sel === '*' || /^(body|html|:root)\b/.test(sel) ||
        !/^\.lp-root(\s|$|[.:[>+~])/.test(sel);
      if (unscoped) offenders.push(sel);
    }
  }
  assert.deepEqual(offenders, [], 'unscoped selectors: ' + offenders.slice(0, 5).join(' | '));
});

test('the scoped sheet still carries the rules the parity needs', () => {
  const css = readFileSync(DIST_CSS, 'utf8');
  // HUD fade + auto-hide
  assert.match(css, /\.lp-root \.pl-stage\.is-idle \.pl-top\s*\{[^}]*opacity:\s*0/);
  assert.match(css, /\.lp-root \.pl-toast\.is-on/);
  // seek preview thumbnail above the bar
  assert.match(css, /\.lp-root \.seek-preview img/);
  // the download/loading ring around the centre button
  assert.match(css, /\.lp-root \.seek-ring/);
  // no ring-shaped focus outline anywhere
  assert.equal(/outline:\s*(?!none)[^;]*solid/.test(css), false, 'selection is never an outline');
});

/* ------------------------------------------------------------- pure parts */

test('WebVTT: timestamps, tags and cue lookup', () => {
  assert.equal(parseTimestamp('00:01:02.500'), 62.5);
  assert.equal(parseTimestamp('01:02,500'), 62.5);
  assert.equal(parseTimestamp('nope'), NaN);
  assert.equal(stripTags('<font color="#fff">olá</font> &amp; <i>tchau</i>'), 'olá & tchau');

  const cues = parseVtt('WEBVTT\n\nNOTE comentário\n\n1\n00:00:01.000 --> 00:00:02.000 align:start\num\n\n00:00:03.000 --> 00:00:04.000\ndois\n');
  assert.equal(cues.length, 2);
  assert.equal(cueAt(cues, 1.5).text, 'um');
  assert.equal(cueAt(cues, 2.5), null);
  assert.equal(cueAt(cues, 3.9).text, 'dois');
});

test('waiting overlay: text follows the torrent, never invents a percentage', () => {
  assert.equal(waitingLabel({}), 'Aguardando dados…');
  assert.equal(waitingLabel({ percentDone: 0 }), 'Aguardando dados… 0,0%');
  assert.equal(waitingLabel({ percentDone: 0.994, peers: 3 }), 'Aguardando dados… 99,4% · 3 peers');
  assert.equal(waitingLabel({ percentDone: 0.5, peers: 1 }), 'Aguardando dados… 50,0% · 1 peer');
  assert.equal(waitingLabel({ status: 0 }), 'Download parado');
  assert.equal(WAIT_MS, 4000);
});
