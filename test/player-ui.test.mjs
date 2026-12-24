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
import { playerMarkup } from '../packages/player-ui/src/template.js';
import { titleParts } from '../packages/player-ui/src/chrome.js';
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* Bounding box of an SVG path's drawn points. The paths in the template only
   use M/L and their relative forms, which is all this needs — the point is to
   measure the mark, not to be a renderer. */
function glyphBbox(d) {
  const tokens = String(d).match(/[A-Za-z]|-?\d*\.?\d+/g) || [];
  let cursor = 0;
  let cmd = '';
  let x = 0;
  let y = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const visit = () => {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (/^[A-Za-z]$/.test(token)) { cmd = token; cursor++; continue; }
    const px = Number(tokens[cursor]);
    const py = Number(tokens[cursor + 1]);
    cursor += 2;
    if (cmd === 'm' || cmd === 'l') { x += px; y += py; } else { x = px; y = py; }
    visit();
  }
  return {
    minX, minY, maxX, maxY,
    width: Number((maxX - minX).toFixed(3)),
    height: Number((maxY - minY).toFixed(3)),
    cx: (minX + maxX) / 2,
    cy: (minY + maxY) / 2,
  };
}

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

/* ------------------------------------------------------- the host names it */

/*
 * T55: the host names the player. The tracker composes "T4 · EP06 · Tokyo
 * Revengers" and hands it in as the title, but the engine titled the bar with
 * the file name of the library file it was about to play — the season and the
 * episode never reached the screen. The host title is the authority; the file
 * name is only the fallback for a host that gave none.
 */
test('the host title wins over the file name of a library file', async () => {
  const fetchImpl = makeFetch([
    ['/markers/local/', { duration: 1449 }],
    ['/api/local/subtitles', { tracks: [] }],
  ]);
  const env = setup({
    fetch: fetchImpl,
    mount: { target: LOCAL, title: 'T4 · EP06 · Tokyo Revengers' },
  });
  try {
    await settle();
    const title = env.wrap.querySelector('#player-title');
    assert.equal(title.textContent, 'T4 · EP06 · Tokyo Revengers');
    assert.notEqual(title.textContent, 'movie', 'the file name must not overwrite the host title');
    assert.equal(env.player.title, 'T4 · EP06 · Tokyo Revengers');
    // The tab is the host's business: the player never writes `document.title`.
    assert.equal(env.doc.title, undefined);
  } finally {
    env.player.destroy();
  }
});

test('the label is painted as episode first, series after', async () => {
  const fetchImpl = makeFetch([
    ['/markers/local/', { duration: 1449 }],
    ['/api/local/subtitles', { tracks: [] }],
  ]);
  const env = setup({
    fetch: fetchImpl,
    mount: { target: LOCAL, title: 'T4 · EP06 · Tokyo Revengers' },
  });
  try {
    await settle();
    const title = env.wrap.querySelector('#player-title');
    const episode = title.querySelector('.pl-title-ep');
    const series = title.querySelector('.pl-title-series');
    assert.ok(episode, 'the episode run has its own class');
    assert.ok(series, 'the series run has its own class');
    assert.equal(episode.textContent, 'T4 · EP06');
    assert.equal(series.textContent, 'Tokyo Revengers');
    assert.deepEqual(title.children.map((child) => child.className),
      ['pl-title-ep', 'pl-title-sep', 'pl-title-series'],
      'episode, separator, series — in that order, on one line');
  } finally {
    env.player.destroy();
  }
});

test('the host may hand the two runs of the label separately', async () => {
  const fetchImpl = makeFetch([
    ['/markers/local/', { duration: 1449 }],
    ['/api/local/subtitles', { tracks: [] }],
  ]);
  const env = setup({
    fetch: fetchImpl,
    mount: { target: LOCAL, name: { episode: 'T4 · EP06', series: 'Tokyo Revengers' } },
  });
  try {
    await settle();
    const title = env.wrap.querySelector('#player-title');
    assert.equal(title.textContent, 'T4 · EP06 · Tokyo Revengers');
    assert.equal(title.querySelector('.pl-title-ep').textContent, 'T4 · EP06');
    assert.equal(title.querySelector('.pl-title-series').textContent, 'Tokyo Revengers');
  } finally {
    env.player.destroy();
  }
});

test('an empty host name leaves the file name as the fallback', async () => {
  const fetchImpl = makeFetch([
    ['/markers/local/', { duration: 1449 }],
    ['/api/local/subtitles', { tracks: [] }],
  ]);
  const env = setup({ fetch: fetchImpl, mount: { target: LOCAL, title: '' } });
  try {
    await settle();
    const title = env.wrap.querySelector('#player-title');
    // The fallback is a file name, so it still goes through the pretty printer.
    assert.equal(title.textContent, 'movie');
    assert.equal(title.title, 'movie.mp4');
    assert.equal(title.querySelector('.pl-title-ep'), null, 'a bare name has no episode run');
  } finally {
    env.player.destroy();
  }
});

test('the episode run outweighs the series in the stylesheet', () => {
  const css = readFileSync(DIST_CSS, 'utf8');
  const size = (selector) => {
    const block = new RegExp(`\\.lp-root ${selector} \\{([^}]*)\\}`).exec(css);
    assert.ok(block, `${selector} has a rule in the shipped sheet`);
    const match = /font-size:\s*([\d.]+)em/.exec(block[1]);
    assert.ok(match, `${selector} sizes itself against .pl-title, so every breakpoint keeps the hierarchy`);
    return Number(match[1]);
  };
  const episode = size('\\.pl-title-ep');
  const series = size('\\.pl-title-series');
  assert.ok(episode > 1, `the episode is larger than the label base (${episode}em)`);
  assert.ok(series < 1, `the series is smaller than the label base (${series}em)`);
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

test('the file\'s own pt-BR track is the main one: nothing is translated over it', async () => {
  const vtt = 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\ntexto nacional\n';
  const fetchImpl = makeFetch([
    ['/subtitles.vtt', vtt],
    ['/subtitles', {
      tracks: [
        { id: '0', label: 'Inglês', lang: 'eng', title: 'English' },
        // `por` + "Brazilian" is what a Brazilian rip looks like; the label is
        // the localized one, the raw title travels beside it.
        { id: '1', label: 'Português (Brazilian_CR)', lang: 'por', title: 'Brazilian_CR' },
        // Worst case: a stale server still announcing the auto rendition.
        { id: '2', label: 'Português (auto)', lang: 'pt-BR', translated: true },
      ],
    }],
    ['/markers/', { duration: 600 }],
  ]);
  // `translate: true` is the old host option: it must be ignored now.
  const env = setup({ fetch: fetchImpl, mount: { target: LOCAL, translate: true } });
  try {
    await settle();
    await settle();
    const urls = fetchImpl.calls.map((c) => c.url);
    assert.equal(urls.some((u) => u.indexOf('/translate') >= 0), false,
      'no translation request when the file ships pt-BR: ' + urls.join(' '));
    assert.equal(env.wrap.querySelector('#subs-select').value, '1',
      'the file own track is the default, not the auto rendition');
    assert.ok(urls.some((u) => u.indexOf('subtitles.vtt') > 0 && u.indexOf('id=1') > 0),
      'the document of the native track is the one fetched: ' + urls.join(' '));
    const menu = env.wrap.querySelector('#subs-menu');
    const items = menu.querySelectorAll('.pl-menu-item');
    assert.equal(items[2].classList.contains('is-selected'), true);
    assert.equal(items[3].classList.contains('is-selected'), false, 'Desligada is not selected');
  } finally {
    env.player.destroy();
  }
});

test('a file with no pt-BR track asks for the translation automatically and selects it', async () => {
  const calls = [];
  let translated = false;
  const impl = (url, init) => {
    const full = String(url);
    calls.push({ url: full, init: init || {} });
    const path = full.replace(/^https?:\/\/[^/]+/, '');
    const json = (payload) => Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve(payload),
      text: () => Promise.resolve(JSON.stringify(payload)),
    });
    if (path.indexOf('/translate') >= 0) {
      translated = true;
      return json({ enabled: true, playlist: 'index_vtt_pt.m3u8' });
    }
    if (path.indexOf('/subtitles.vtt') >= 0) {
      return Promise.resolve({
        ok: true, status: 200,
        text: () => Promise.resolve('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nOlá\n'),
        json: () => Promise.reject(new Error('not json')),
      });
    }
    if (path.indexOf('/subtitles') >= 0) {
      const tracks = [{ id: '0', label: 'Inglês', lang: 'eng', title: 'English' }];
      // The rendition only exists after the POST, like the server.
      if (translated) tracks.push({ id: '1', label: 'Português (auto)', lang: 'pt-BR', translated: true });
      return json({ tracks });
    }
    if (path.indexOf('/markers/') >= 0) return json({ duration: 600 });
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error('404')), text: () => Promise.resolve('') });
  };
  const env = setup({ fetch: impl, mount: { target: LOCAL } });
  try {
    await settle();
    await settle();
    await settle();
    const posts = calls.filter((c) => c.url.indexOf('/translate') >= 0);
    assert.equal(posts.length, 1, 'one automatic translation request: ' + calls.map((c) => c.url).join(' '));
    assert.equal(posts[0].init.method, 'POST');
    assert.equal(JSON.parse(posts[0].init.body).ref, LOCAL.ref);
    assert.equal(env.wrap.querySelector('#subs-select').value, '1',
      'the pt-BR rendition is selected without any host option');
    const video = env.wrap.querySelector('video');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(env.wrap.querySelector('.pl-captions').textContent, 'Olá');
  } finally {
    env.player.destroy();
  }
});

/* The rule the viewer asked for (T65): translate if and only if the file has no
   Portuguese track — during the download **and** after it. These four tests are
   the cases the spec names: a finished download, a "not yet" answer that only
   becomes answerable at completion, a translator that is down, and a caption
   document that arrives empty. */

const VTT_PT = 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nOlá\n';
const VTT_EN = 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nHello\n';

function jsonAnswer(payload) {
  return Promise.resolve({
    ok: true, status: 200,
    json: () => Promise.resolve(payload),
    text: () => Promise.resolve(JSON.stringify(payload)),
  });
}

function errorAnswer(status, payload) {
  return Promise.resolve({
    ok: false, status,
    json: () => Promise.resolve(payload),
    text: () => Promise.resolve(JSON.stringify(payload || {})),
  });
}

/* A server that only publishes the pt-BR rendition after `POST …/translate`,
   like the engine does: the list before the POST carries the original only. */
function translationServer(options = {}) {
  const calls = [];
  const startedAt = Date.now();
  const state = { translated: false, docAsks: 0, posts: 0 };
  const impl = (url, init) => {
    const full = String(url);
    calls.push({ url: full, init: init || {} });
    const path = full.replace(/^https?:\/\/[^/]+/, '');
    if (path.indexOf('/translate') >= 0) {
      state.posts++;
      if (options.refuse) return errorAnswer(409, { error: options.refuse });
      // A file whose head is not readable yet answers "no text track": true for
      // the bytes that exist, wrong for the episode.
      if (options.refuseFirst && state.posts === 1) return errorAnswer(409, { error: options.refuseFirst });
      if (options.notYetTimes && state.posts <= options.notYetTimes) return errorAnswer(503, { error: 'subtitle not ready' });
      state.translated = true;
      return jsonAnswer({ enabled: true, playlist: 'index_vtt_pt.m3u8' });
    }
    if (path.indexOf('/subtitles.vtt') >= 0) {
      state.docAsks++;
      if (path.indexOf('id=1') >= 0) return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(VTT_PT), json: () => Promise.reject(new Error('not json')) });
      const empty = options.emptyDocs === undefined ? 0 : options.emptyDocs;
      const body = state.docAsks <= empty ? '' : VTT_EN;
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(body), json: () => Promise.reject(new Error('not json')) });
    }
    if (path.indexOf('/subtitles') >= 0) {
      const tracks = [{ id: '0', label: 'Inglês', lang: 'eng', title: 'English' }];
      if (state.translated) tracks.push({ id: '1', label: 'Português (auto)', lang: 'pt-BR', translated: true });
      return jsonAnswer({ tracks });
    }
    if (path.indexOf('/markers/') >= 0) return jsonAnswer({ duration: 600 });
    if (path.indexOf('/api/torrents') >= 0) {
      // The download the engine polls every 2 s. It is keyed on time, not on a
      // call count: the page asks this route once for the title before the
      // engine's first poll, and a counter would make the fixture depend on
      // that order.
      const after = options.progressAtMs === undefined ? 0 : options.progressAtMs;
      const late = Date.now() - startedAt >= after;
      const value = late ? (options.progressDone === undefined ? 1 : options.progressDone)
        : (options.progressBefore === undefined ? 0 : options.progressBefore);
      return jsonAnswer({ torrents: [{ hash: TORRENT.hash, name: 'Show', percentDone: value, files: [] }] });
    }
    return errorAnswer(404, { error: 'not found' });
  };
  impl.calls = calls;
  impl.state = state;
  return impl;
}

test('a finished download with no pt-BR track still asks for the translation', async () => {
  const impl = translationServer();
  const env = setup({ fetch: impl });
  try {
    await settle();
    await settle();
    await settle();
    const posts = impl.calls.filter((c) => c.url.indexOf('/translate') >= 0);
    assert.equal(posts.length, 1, 'the download is over and the file has no pt-BR track: ' + impl.calls.map((c) => c.url).join(' '));
    assert.equal(posts[0].init.method, 'POST');
    assert.equal(env.wrap.querySelector('#subs-select').value, '1',
      'the rendition the POST published is applied');
    const video = env.wrap.querySelector('video');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(env.wrap.querySelector('.pl-captions').textContent, 'Olá');
  } finally {
    env.player.destroy();
  }
});

test('a file that finishes after a "not yet" answer asks again at completion', async () => {
  // While the file was arriving the probe could not read a text track at all
  // (409 no_text_track, final for the old code). The download then reached
  // 100 % — the moment that code had already closed the window, which is why the
  // episode stayed without captions. No list retry is pending here, so the
  // second request can only come from the completion.
  const impl = translationServer({ progressAtMs: 1200, progressBefore: 0.4, refuseFirst: 'no_text_track' });
  const env = setup({ fetch: impl });
  try {
    await settle();
    await settle();
    assert.equal(env.wrap.querySelector('#subs-select').value, '0', 'nothing published yet: the original stays');
    assert.equal(impl.state.posts, 1, 'one ask while the file was still arriving');
    // The engine polls the torrent every 2 s; the poll after 1.2 s reports 100 %.
    await sleep(2600);
    await settle();
    await settle();
    assert.equal(impl.state.posts, 2, 'the completion re-opened the window');
    assert.equal(env.wrap.querySelector('#subs-select').value, '1', 'and the rendition is applied');
  } finally {
    env.player.destroy();
  }
});

test('the translator is down: the menu says so and the original track stays', async () => {
  const impl = translationServer({ refuse: 'translator_unavailable' });
  const env = setup({ fetch: impl });
  try {
    await settle();
    await settle();
    await settle();
    const posts = impl.calls.filter((c) => c.url.indexOf('/translate') >= 0);
    assert.equal(posts.length, 1, 'one request, never a loop: ' + impl.calls.map((c) => c.url).join(' '));
    assert.equal(env.wrap.querySelector('#subs-select').value, '0', 'the original track is the one in use');
    const note = env.wrap.querySelector('#subs-menu .pl-menu-note');
    assert.ok(note, 'the menu carries the reason');
    assert.match(note.textContent, /Tradução automática indisponível/);
    assert.match(note.textContent, /legenda original/);
    assert.equal(note.classList.contains('pl-menu-item'), false, 'a note is not a choice');
    // The row is not left spinning: the 409 is an answer, not a pending state.
    const rows = env.wrap.querySelectorAll('#subs-menu .pl-menu-item');
    assert.equal(rows.some((row) => row.classList.contains('is-pending')), false);
    const hint = env.wrap.querySelector('#player-hint');
    assert.equal(hint.hidden, false, 'and the player says it on screen too');
    assert.match(hint.textContent, /indisponível/);
  } finally {
    env.player.destroy();
  }
});

test('an empty subtitle document is never confirmed: the next answer paints', async () => {
  // No translatable rendition (409 no_text_track): the file's own track is the
  // one in use, and its document answers 200 with an empty body twice — what a
  // segmenter that has not written the file yet looks like.
  const impl = translationServer({ refuse: 'no_text_track', emptyDocs: 2 });
  const env = setup({ fetch: impl });
  try {
    await settle();
    await settle();
    const video = env.wrap.querySelector('video');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    // The server answered 200 with an empty body twice: the track stays pending
    // and the caption layer stays empty — an empty document is not a subtitle.
    assert.equal(env.wrap.querySelector('.pl-captions').textContent, '');
    const row = () => env.wrap.querySelectorAll('#subs-menu .pl-menu-item')[1];
    assert.equal(row().classList.contains('is-pending'), true, 'still waiting, not confirmed');
    // Two retries at 400 ms + 640 ms of backoff, then the answer with cues:
    // wait for the row to stop being pending instead of assuming how long the
    // fetch takes on a loaded machine.
    const deadline = Date.now() + 5000;
    while (row().classList.contains('is-pending') && Date.now() < deadline) await sleep(50);
    await settle();
    assert.equal(row().classList.contains('is-pending'), false, 'the document with cues confirmed it');
    assert.equal(env.wrap.querySelector('.pl-captions').textContent, 'Hello');
  } finally {
    env.player.destroy();
  }
});

test('two quick track changes end on the last one and cancel the one before', async () => {
  const pendingDocs = [];
  const calls = [];
  const impl = (url, init) => {
    const full = String(url);
    calls.push({ url: full, init: init || {} });
    const path = full.replace(/^https?:\/\/[^/]+/, '');
    if (path.indexOf('/subtitles.vtt') >= 0) {
      const id = (/[?&]id=([^&]+)/.exec(path) || [])[1] || '';
      return new Promise((resolve, reject) => {
        const entry = { id, init: init || {}, settled: false };
        pendingDocs.push(entry);
        const signal = entry.init.signal;
        if (signal && typeof signal.addEventListener === 'function') {
          signal.addEventListener('abort', () => {
            if (entry.settled) return;
            entry.settled = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }
        entry.resolve = (body) => {
          if (entry.settled) return;
          entry.settled = true;
          resolve({
            ok: true, status: 200,
            text: () => Promise.resolve(body),
            json: () => Promise.reject(new Error('not json')),
          });
        };
      });
    }
    if (path.indexOf('/subtitles') >= 0) {
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({
          tracks: [
            { id: '0', label: 'Espanhol', lang: 'spa', title: 'Spanish' },
            { id: '1', label: 'Português (Brazilian)', lang: 'por', title: 'Brazilian_CR' },
          ],
        }),
        text: () => Promise.resolve(''),
      });
    }
    if (path.indexOf('/markers/') >= 0) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ duration: 600 }), text: () => Promise.resolve('') });
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error('404')), text: () => Promise.resolve('') });
  };

  const env = setup({ fetch: impl, mount: { target: LOCAL } });
  try {
    await settle();
    const select = env.wrap.querySelector('#subs-select');
    assert.equal(select.value, '1', 'the native pt-BR track is the default');
    assert.equal(pendingDocs.length, 1, 'its document is being fetched');
    const first = pendingDocs[0];
    assert.equal(first.id, '1');

    // The viewer moves the selection before the first document arrives.
    select.value = '0';
    select.dispatchEvent({ type: 'change' });
    await settle();

    assert.equal(pendingDocs.length, 2, 'the second selection asked for its own document');
    assert.equal(pendingDocs[1].id, '0');
    assert.equal(first.init.signal.aborted, true, 'the superseded request was aborted');
    const live = pendingDocs.filter((doc) => !doc.init.signal.aborted);
    assert.equal(live.length, 1, 'exactly one document request is alive');

    // The last selection is the one that confirms.
    pendingDocs[1].resolve('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nHola\n');
    await settle();
    assert.equal(select.value, '0');
    const menu = env.wrap.querySelector('#subs-menu');
    const rows = menu.querySelectorAll('.pl-menu-item');
    const rowFor = (id) => rows.find((row) => row.getAttribute('data-id') === id);
    assert.equal(rowFor('0').classList.contains('is-selected'), true);
    assert.equal(rowFor('0').classList.contains('is-pending'), false, 'the confirmed row is not pending');
    assert.equal(rowFor('1').classList.contains('is-selected'), false);
    const video = env.wrap.querySelector('video');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(env.wrap.querySelector('.pl-captions').textContent, 'Hola',
      'the last selection is the one painted');

    // Nothing here is a translation: one track is already pt-BR.
    assert.equal(calls.some((c) => c.url.indexOf('/translate') >= 0), false);
  } finally {
    env.player.destroy();
  }
});

test('a switch shows the pending row until the document arrives', async () => {
  let release = null;
  const impl = (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (path.indexOf('/subtitles.vtt') >= 0) {
      return new Promise((resolve) => {
        release = () => resolve({
          ok: true, status: 200,
          text: () => Promise.resolve('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nnacional\n'),
          json: () => Promise.reject(new Error('not json')),
        });
      });
    }
    if (path.indexOf('/subtitles') >= 0) {
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ tracks: [{ id: '0', label: 'Português', lang: 'por', title: 'Portuguese' }] }),
        text: () => Promise.resolve(''),
      });
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error('404')), text: () => Promise.resolve('') });
  };
  const env = setup({ fetch: impl, mount: { target: LOCAL } });
  try {
    await settle();
    const rows = env.wrap.querySelectorAll('#subs-menu .pl-menu-item');
    const row = rows.find((item) => item.getAttribute('data-id') === '0');
    assert.ok(row, 'the track row exists');
    assert.equal(row.classList.contains('is-pending'), true, 'the row is pending while the document loads');
    assert.equal(row.getAttribute('aria-busy'), 'true');
    assert.equal(row.querySelectorAll('.pl-pending i').length, 3, 'three dots, one line tall');
    assert.equal(env.wrap.querySelector('#subs-select').value, '0', 'the selection is optimistic');

    release();
    await settle();
    assert.equal(row.classList.contains('is-pending'), false, 'document arrived: confirmed');
    assert.equal(row.getAttribute('aria-busy'), 'false');
    assert.equal(row.classList.contains('is-selected'), true);
  } finally {
    env.player.destroy();
  }
});

test('a 503 on the subtitle document is retried until the track arrives', async () => {
  let asks = 0;
  const impl = (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (path.indexOf('/subtitles.vtt') >= 0) {
      asks++;
      if (asks < 3) {
        return Promise.resolve({ ok: false, status: 503, text: () => Promise.resolve(''), json: () => Promise.reject(new Error('503')) });
      }
      return Promise.resolve({
        ok: true, status: 200,
        text: () => Promise.resolve('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nchegou\n'),
        json: () => Promise.reject(new Error('not json')),
      });
    }
    if (path.indexOf('/subtitles') >= 0) {
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve({ tracks: [{ id: '0', label: 'Português', lang: 'por' }] }),
        text: () => Promise.resolve(''),
      });
    }
    return Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error('404')), text: () => Promise.resolve('') });
  };
  const env = setup({ fetch: impl, mount: { target: LOCAL } });
  try {
    await settle();
    assert.ok(asks >= 1, 'the first ask happened');
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.ok(asks >= 3, 'the document was retried: ' + asks + ' asks');
    const video = env.wrap.querySelector('video');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(env.wrap.querySelector('.pl-captions').textContent, 'chegou',
      'the caption layer is not left empty by an early 503');
  } finally {
    env.player.destroy();
  }
});

/* T76 — the translated track exists in the menu long before its document does.
   Measured on the TV: `Português (auto)` selected, `503 subtitle not ready` for
   the first ten minutes, and no caption at all on screen — the player never
   fell back to the original it already had. These tests build that server: the
   original document is one request away, the whole-file translation is not, and
   the fragments of the translated rendition are already written. */

function textAnswer(body) {
  return Promise.resolve({
    ok: true, status: 200,
    text: () => Promise.resolve(body),
    json: () => Promise.reject(new Error('not json')),
  });
}

const VTT_EN_LONG = 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nHello\n\n' +
  '00:00:10.000 --> 00:00:15.000\nStill English\n';
const VTT_PT_LONG = 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nOlá\n';
const PT_PLAYLIST = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n' +
  '#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n' +
  '#EXTINF:4.000000,\nvtt00000.pt.vtt\n' +
  '#EXTINF:4.000000,\nvtt00001.pt.vtt\n' +
  '#EXTINF:4.000000,\nvtt00002.pt.vtt\n';
const VTT_SEG_PT = 'WEBVTT\n\n00:00:00.000 --> 00:00:04.000\nOlá do segmento\n';

function fallbackServer(options = {}) {
  const calls = [];
  const state = { posts: 0, docAsks: 0, originalAsks: 0, playlistAsks: 0 };
  const impl = (url, init) => {
    const full = String(url);
    calls.push({ url: full, init: init || {} });
    const path = full.replace(/^https?:\/\/[^/]+/, '');
    if (path.indexOf('/translate') >= 0) {
      state.posts++;
      return jsonAnswer({ enabled: true });
    }
    if (path.indexOf('/index_vtt_pt.m3u8') >= 0) {
      state.playlistAsks++;
      return options.segments ? textAnswer(PT_PLAYLIST) : errorAnswer(404, { error: 'not found' });
    }
    if (/vtt\d+\.pt\.vtt(\?|$)/.test(path)) {
      return textAnswer(path.indexOf('vtt00000.pt.vtt') > 0 ? VTT_SEG_PT : 'WEBVTT\n');
    }
    if (path.indexOf('/subtitles.vtt') >= 0) {
      if (path.indexOf('id=1') >= 0) {
        state.docAsks++;
        if (options.translatedDoc === 'never') return errorAnswer(503, { error: 'subtitle not ready' });
        const after = options.translatedAfterAsks === undefined ? 0 : options.translatedAfterAsks;
        if (state.docAsks <= after) return errorAnswer(503, { error: 'subtitle not ready' });
        return textAnswer(VTT_PT_LONG);
      }
      state.originalAsks++;
      const empty = options.emptyOriginal === undefined ? 0 : options.emptyOriginal;
      return textAnswer(state.originalAsks <= empty ? '' : VTT_EN_LONG);
    }
    if (path.indexOf('/subtitles') >= 0) {
      const tracks = [{ id: '0', label: 'Inglês', lang: 'eng', title: 'English' }];
      tracks.push(options.native === true
        ? { id: '1', label: 'Português (Brazilian)', lang: 'por', title: 'Brazilian_CR' }
        : { id: '1', label: 'Português (auto)', lang: 'pt-BR', translated: true });
      return jsonAnswer({ tracks });
    }
    if (path.indexOf('/markers/') >= 0) return jsonAnswer({ duration: 600 });
    if (path.indexOf('/api/torrents') >= 0) return jsonAnswer({ torrents: [] });
    return errorAnswer(404, { error: 'not found' });
  };
  impl.calls = calls;
  impl.state = state;
  return impl;
}

/* A rendition that keeps growing under the playhead: fragment N covers
   [4N, 4N+4) and carries "pt N". The playlist is long on purpose — the point
   of these tests is that the bridge does not stop asking after a fixed number
   of reads, and a three-fragment playlist cannot show that. */
const LONG_PT_PLAYLIST = (() => {
  let out = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n' +
    '#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n';
  for (let i = 0; i < 400; i++) {
    out += '#EXTINF:4.000000,\nvtt' + String(i).padStart(5, '0') + '.pt.vtt\n';
  }
  return out;
})();

function longSegmentServer() {
  const state = { playlistAsks: 0, fragmentAsks: 0 };
  const stamp = (seconds) => new Date(seconds * 1000).toISOString().substr(11, 12);
  const impl = (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (path.indexOf('/translate') >= 0) return jsonAnswer({ enabled: true });
    if (path.indexOf('/index_vtt_pt.m3u8') >= 0) {
      state.playlistAsks++;
      return textAnswer(LONG_PT_PLAYLIST);
    }
    const frag = /vtt(\d{5})\.pt\.vtt/.exec(path);
    if (frag) {
      state.fragmentAsks++;
      const at = Number(frag[1]) * 4;
      return textAnswer('WEBVTT\n\n' + stamp(at) + ' --> ' + stamp(at + 4) +
        '\npt ' + Number(frag[1]) + '\n');
    }
    if (path.indexOf('/subtitles.vtt') >= 0) {
      // The whole document is the slow pass the fragments stand in for.
      if (path.indexOf('id=1') >= 0) return errorAnswer(503, { error: 'subtitle not ready' });
      return textAnswer(VTT_EN_LONG);
    }
    if (path.indexOf('/subtitles') >= 0) {
      return jsonAnswer({ tracks: [
        { id: '0', label: 'Inglês', lang: 'eng', title: 'English' },
        { id: '1', label: 'Português (auto)', lang: 'pt-BR', translated: true },
      ] });
    }
    if (path.indexOf('/markers/') >= 0) return jsonAnswer({ duration: 1600 });
    if (path.indexOf('/api/torrents') >= 0) return jsonAnswer({ torrents: [] });
    return errorAnswer(404, { error: 'not found' });
  };
  impl.state = state;
  return impl;
}

test('a translation that is not ready shows loading, never the original', async () => {
  const impl = fallbackServer({ translatedDoc: 'never' });
  const env = setup({ fetch: impl });
  try {
    await settle();
    await settle();
    const video = env.wrap.querySelector('video');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    await settle();

    const layer = env.wrap.querySelector('.pl-captions');
    assert.equal(env.wrap.querySelector('#subs-select').value, '1',
      'the translated track stays the chosen one while its block is written');
    assert.equal(layer.textContent, 'Traduzindo…', 'loading stands in — never an English cue');
    assert.equal(layer.classList.contains('is-loading'), true);
    assert.equal(layer.getAttribute('aria-busy'), 'true');
    assert.equal(layer.style.display, 'block');
    assert.equal(impl.state.originalAsks, 0, 'the original document is not read as a stand-in');

    const hint = env.wrap.querySelector('.pl-captions-note');
    assert.ok(hint, 'the discreet line lives above the caption, on its own element');
    assert.equal(hint.style.display, 'block');
    assert.match(hint.textContent, /traduzindo/i);
    assert.equal(/original/i.test(hint.textContent), false);
    const note = env.wrap.querySelector('#subs-menu .pl-menu-note');
    assert.ok(note, 'the menu carries the same line, durably');
    assert.match(note.textContent, /traduzindo/i);
    assert.equal(/original/i.test(note.textContent), false);
    assert.equal(note.classList.contains('pl-menu-item'), false, 'a note is never a choice');

    // Every sample during the wait stays in loading: no original cue leaks in.
    const samples = [2.5, 4.2, 10.5, 14.5, 30];
    for (let i = 0; i < samples.length; i++) {
      video.currentTime = samples[i];
      video.dispatchEvent({ type: 'timeupdate' });
      assert.equal(layer.style.display, 'block', 'loading is visible at ' + samples[i] + 's');
      assert.equal(layer.textContent, 'Traduzindo…');
      assert.equal(layer.classList.contains('is-loading'), true);
      assert.equal(impl.state.originalAsks, 0);
    }
  } finally {
    env.player.destroy();
  }
});

test('the switch to portuguese happens at the playhead once the document arrives', async () => {
  // Two 503s, then the document: the pass the engine runs while the viewer is
  // already watching. Until it lands the layer is loading, not the original.
  const impl = fallbackServer({ translatedAfterAsks: 2 });
  const env = setup({ fetch: impl });
  try {
    await settle();
    const video = env.wrap.querySelector('video');
    video.currentTime = 3;
    video.dispatchEvent({ type: 'timeupdate' });
    await settle();
    const layer = env.wrap.querySelector('.pl-captions');
    assert.equal(layer.textContent, 'Traduzindo…', 'loading is on screen before the document');
    assert.equal(layer.classList.contains('is-loading'), true);
    assert.equal(impl.state.originalAsks, 0);

    // 400 ms + 640 ms of backoff: the third ask is the one that answers.
    await sleep(1800);
    video.dispatchEvent({ type: 'timeupdate' });
    await settle();
    assert.equal(layer.textContent, 'Olá', 'the translated cue takes over where the video is');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(video.currentTime, 3, 'no seek, no reload: the position is untouched');
    const noteEl = env.wrap.querySelector('.pl-captions-note');
    assert.ok(!noteEl || noteEl.style.display === 'none',
      'the notice goes away with the translation');
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
  } finally {
    env.player.destroy();
  }
});

test('translated segments already on disk are preferred over the original', async () => {
  // The measured case: 351 `*.pt.vtt` fragments were translated while the whole
  // document was not. Reading the fragment under the playhead shows Portuguese
  // now, instead of waiting for the pass to finish.
  const impl = fallbackServer({ translatedDoc: 'never', segments: true });
  const env = setup({ fetch: impl });
  try {
    await settle();
    await settle();
    const video = env.wrap.querySelector('video');
    video.currentTime = 3;
    video.dispatchEvent({ type: 'timeupdate' });
    await settle();
    await settle();

    const layer = env.wrap.querySelector('.pl-captions');
    assert.equal(layer.textContent, 'Olá do segmento',
      'the fragment of the translated rendition is what the viewer reads');
    assert.equal(impl.state.playlistAsks >= 1, true, 'the translated playlist was read');
    const noteEl = env.wrap.querySelector('.pl-captions-note');
    assert.ok(!noteEl || noteEl.style.display === 'none',
      'translated cues on screen: nothing to announce');
    // The whole-file document is still being asked for: the blocks are a
    // bridge, not the destination.
    assert.ok(impl.state.docAsks >= 1);

    // Inside the loaded block (0–12 s) but outside any cue: the layer is
    // hidden, without loading and without the original standing in.
    video.currentTime = 4.5;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(layer.textContent, '');
    assert.equal(layer.style.display, 'none');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    assert.equal(impl.state.originalAsks, 0, 'the original never fills a gap in a loaded block');
  } finally {
    env.player.destroy();
  }
});

test('the fragment bridge keeps reading past any fixed count while coverage advances', async () => {
  // Measured live: a cold translation answers fragments for ~22 minutes, and
  // the old fixed budget (40 reads, ~3.6 min at the read interval) ran out
  // long before the pass did — after that the player never read a translated
  // fragment again for that mount, and a seek showed English with the notice
  // for 50+ s while translated fragments were there in 5 ms. The bridge is
  // paced by coverage now: 60 windows, each one further ahead than the last,
  // and it is still reading at the end.
  const impl = longSegmentServer();
  const env = setup({ fetch: impl });
  const realNow = Date.now;
  let fake = realNow();
  // The cadence is wall-clock, so the test owns the clock instead of waiting
  // minutes for the read interval to elapse: the bridge must not care.
  Date.now = () => fake;
  try {
    await settle();
    await settle();
    const video = env.wrap.querySelector('video');
    for (let i = 0; i < 60; i++) {
      fake += 2000;
      video.currentTime = i * 16 + 1;     // a fresh 4-fragment window each time
      video.dispatchEvent({ type: 'timeupdate' });
      await settle();
      await settle();
    }
    assert.ok(impl.state.playlistAsks >= 55,
      'the bridge is still asking after 60 windows: ' + impl.state.playlistAsks);
    assert.equal(env.wrap.querySelector('.pl-captions').textContent, 'pt 236',
      'and the window under the playhead is the translated one');
    assert.ok(impl.state.fragmentAsks > 40, 'the fragments themselves were read');
  } finally {
    Date.now = realNow;
    env.player.destroy();
  }
});

test('a seek re-opens the bridge at once instead of waiting out the cadence', async () => {
  // The viewer jumps to another part of the file while the translation is
  // still running: the read cadence belongs to the stretch they left, so the
  // new position is asked for immediately.
  const impl = longSegmentServer();
  const env = setup({ fetch: impl });
  const realNow = Date.now;
  let fake = realNow();
  Date.now = () => fake;
  try {
    await settle();
    await settle();
    const video = env.wrap.querySelector('video');
    video.currentTime = 5;
    video.dispatchEvent({ type: 'timeupdate' });
    await settle();
    await settle();
    const before = impl.state.playlistAsks;
    assert.ok(before >= 1, 'the first window was read');

    fake += 200;                          // well inside the 1.5 s read cadence
    video.currentTime = 305;              // fragment 76, far outside the window read
    video.dispatchEvent({ type: 'seeking' });
    video.dispatchEvent({ type: 'seeked' });
    await settle();
    await settle();

    assert.ok(impl.state.playlistAsks > before,
      'the new position is asked for now, not after the cadence');
    assert.equal(env.wrap.querySelector('.pl-captions').textContent, 'pt 76');
  } finally {
    Date.now = realNow;
    env.player.destroy();
  }
});

test('after the block budget ends, a late original document is retried, never abandoned', async () => {
  // The translated rendition has no playlist and the original answers 200 with
  // an empty body twice (the segmenter has not written it yet). Only after the
  // block failure budget is exhausted may the original fallback start, and it
  // must keep asking instead of announcing that there is no subtitle.
  const impl = fallbackServer({ translatedDoc: 'never', emptyOriginal: 2 });
  const env = setup({ fetch: impl });
  try {
    await settle();
    const video = env.wrap.querySelector('video');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    const layer = env.wrap.querySelector('.pl-captions');
    assert.equal(layer.textContent, 'Traduzindo…');
    assert.equal(impl.state.originalAsks, 0, 'no original before the block budget ends');
    const ok = await waitUntil(() => layer.textContent === 'Hello', 9000);
    assert.equal(ok, true, 'the original arrives on a retry and fills the screen');
    const hint = env.wrap.querySelector('#player-hint');
    assert.equal(/ainda não disponível/i.test(hint.textContent), false,
      'nothing was given up on: ' + hint.textContent);
    assert.match(hint.textContent, /Tradução automática indisponível/);
  } finally {
    env.player.destroy();
  }
});

test('a file whose own pt-BR track is there keeps todays behaviour', async () => {
  const impl = fallbackServer({ native: true });
  const env = setup({ fetch: impl });
  try {
    await settle();
    await settle();
    const video = env.wrap.querySelector('video');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    await settle();
    assert.equal(env.wrap.querySelector('.pl-captions').textContent, 'Olá');
    assert.equal(env.wrap.querySelector('.pl-captions-note'), null,
      'no notice: there is nothing to translate');
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    assert.equal(impl.state.playlistAsks, 0, 'the segmented rendition is not read at all');
    assert.equal(impl.state.posts, 0, 'and nothing is translated');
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

test('the time glyphs sit in the same optical box as their neighbours', () => {
  const markup = playerMarkup({});
  const pathOf = (id) => {
    const at = markup.indexOf('id="' + id + '"');
    assert.ok(at > 0, id + ' exists');
    const open = markup.indexOf('<svg', at);
    const close = markup.indexOf('</svg>', open);
    const d = / d="([^"]+)"/.exec(markup.slice(open, close));
    assert.ok(d, id + ' has a path');
    return d[1];
  };
  const bbox = glyphBbox;
  const back = bbox(pathOf('pl-back'));
  const fwd = bbox(pathOf('pl-fwd'));
  const play = bbox(pathOf('pl-play'));
  const close = bbox(pathOf('player-close'));

  // The drawn mark, not the 24-unit viewBox: 11 x 12 inside it, exactly the
  // play triangle's width and the close X's height.
  assert.equal(back.width, 11);
  assert.equal(back.height, 12);
  assert.equal(fwd.width, 11);
  assert.equal(fwd.height, 12);
  assert.ok(Math.abs(back.width - play.width) < 0.01, 'same width as the play glyph');
  assert.ok(Math.abs(back.height - close.height) < 0.01, 'same height as the close glyph');
  // Centred on the viewBox' middle, so neither chevron leans on an edge (the
  // old path reached x 5..19 and read as one oversized "<").
  assert.deepEqual([back.cx, back.cy], [12, 12]);
  assert.deepEqual([fwd.cx, fwd.cy], [12, 12]);
  assert.ok(back.minX >= 6, 'the back glyph leaves the edge empty: minX ' + back.minX);

  // Same stroke for the whole row, and no per-button size rule that would
  // undo the shared box.
  const css = readFileSync(DIST_CSS, 'utf8');
  assert.match(css, /\.lp-root \.pl-icon svg \{[^}]*stroke-width:\s*2/);
  assert.equal(/#pl-back\s+svg|#pl-fwd\s+svg/.test(css), false,
    'the time buttons take the shared .pl-icon glyph box');
});

test('the pending dots are centred by inline-flex, never by an offset', () => {
  const css = readFileSync(DIST_CSS, 'utf8');
  const block = /\.lp-root \.pl-pending \{([^}]*)\}/.exec(css);
  assert.ok(block, 'the dots rule exists');
  const body = block[1];
  assert.match(body, /display:\s*inline-flex/, 'the dots are a flex row');
  assert.match(body, /align-items:\s*center/, 'and their dots are centred in it');
  assert.match(body, /height:\s*1em/, 'the box is one text line tall: no layout shift');
  assert.match(body, /vertical-align:\s*middle/);
  assert.equal(/position:\s*relative/.test(body), false, 'no magic position');
  assert.equal(/(^|[\s;])top:\s*-/.test(body), false, 'no negative nudge');
  assert.match(css, /\.lp-root \.pl-pending i \{[^}]*border-radius:\s*50%/);
  assert.match(css, /\.lp-root \.pl-menu-item:not\(\.is-pending\) \.pl-pending \{\s*display:\s*none/,
    'only the pending row shows them');
});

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

test('the label splits into episode and series, and never invents one', () => {
  // What the tracker composes: season and episode first, then the series.
  assert.deepEqual(titleParts('T4 · EP06 · Tokyo Revengers'),
    { episode: 'T4 · EP06', series: 'Tokyo Revengers' });
  // Two parts: both are the episode, there is no series to show.
  assert.deepEqual(titleParts('T4 · EP06'), { episode: 'T4 · EP06', series: '' });
  // A season/episode mark alone is still the episode run.
  assert.deepEqual(titleParts('EP06 · Tokyo Revengers'), { episode: 'EP06', series: 'Tokyo Revengers' });
  // The parts may also arrive apart, from a host that already split them.
  assert.deepEqual(titleParts({ episode: 'T4 · EP06', series: 'Tokyo Revengers' }),
    { episode: 'T4 · EP06', series: 'Tokyo Revengers' });
  // A plain name (a series, a file name) stays one run: no hierarchy invented.
  assert.deepEqual(titleParts('Tokyo Revengers'), { episode: '', series: 'Tokyo Revengers' });
  assert.deepEqual(titleParts('movie.mp4'), { episode: '', series: 'movie.mp4' });
  assert.deepEqual(titleParts(''), { episode: '', series: '' });
});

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

test('waiting overlay: the pill says peers and speed, never the percentage', () => {
  assert.equal(waitingLabel({}), 'Aguardando dados…');
  // The ring paints the number (chrome.setLoading); a second one here is the bug.
  assert.equal(waitingLabel({ percentDone: 0.42, status: 4 }), 'Aguardando dados…');
  assert.equal(waitingLabel({ percentDone: 0.994, peers: 3, rate: 1200000 }),
    'Aguardando dados… 3 peers · 1,2 MB/s');
  assert.equal(waitingLabel({ percentDone: 0.5, peers: 1 }), 'Aguardando dados… 1 peer');
  assert.equal(waitingLabel({ status: 0 }), 'Download parado');
  assert.equal(WAIT_MS, 4000);
});


/* A file that already carries pt-BR, still downloading. Measured on a
   disposable stack: `/subtitles` listed the por track and the player selected
   it, `/subtitles.vtt?id=1` answered 503 for the whole download (the whole-file
   extraction reads into the part that is not there yet) and the screen stayed
   empty while the video played. The engine's own segmented rendition of that
   same track — `index_vtt.m3u8` plus `vttNNNNN.vtt` — already carried the cue
   at that moment, so the caption layer reads it there, exactly like the
   translated rendition it already falls back to. */
const EMBEDDED_PLAYLIST = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n' +
  '#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n' +
  '#EXTINF:6.000000,\nvtt00000.vtt\n';

function embeddedServer() {
  const state = { playlistAsks: 0, fragmentAsks: 0, docAsks: 0 };
  const impl = (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (path.indexOf('/index_vtt.m3u8') >= 0) {
      state.playlistAsks++;
      return textAnswer(EMBEDDED_PLAYLIST);
    }
    if (/vtt\d+\.vtt(\?|$)/.test(path)) {
      state.fragmentAsks++;
      return textAnswer('WEBVTT\n\n00:00:00.000 --> 00:00:04.000\nOlá da faixa embutida\n');
    }
    if (path.indexOf('/subtitles.vtt') >= 0) {
      state.docAsks++;
      // The document of a partial file: the extraction cannot read the end yet.
      return errorAnswer(503, { error: 'subtitle not ready' });
    }
    if (path.indexOf('/subtitles') >= 0) {
      return jsonAnswer({ tracks: [
        { id: '0', label: 'Inglês', lang: 'eng', title: 'English', default: false },
        { id: '1', label: 'Português', lang: 'por', title: 'Português', default: true },
      ] });
    }
    if (path.indexOf('/markers/') >= 0) return jsonAnswer({ duration: 600 });
    if (path.indexOf('/api/torrents') >= 0) return jsonAnswer({ torrents: [] });
    return errorAnswer(404, { error: 'not found' });
  };
  impl.state = state;
  return impl;
}

test('an embedded pt-BR track paints from the segmented rendition while downloading', async () => {
  const impl = embeddedServer();
  const env = setup({ fetch: impl });
  try {
    await settle();
    await settle();
    const video = env.wrap.querySelector('video');
    video.currentTime = 2;
    video.dispatchEvent({ type: 'timeupdate' });
    await settle();
    await settle();

    const layer = env.wrap.querySelector('.pl-captions');
    assert.equal(layer.textContent, 'Olá da faixa embutida',
      'the embedded track is on screen without waiting for the whole document');
    assert.equal(layer.style.display, 'block');
    assert.ok(impl.state.fragmentAsks >= 1, 'the rendition fragment was read');
    assert.ok(impl.state.docAsks >= 1, 'the whole document was asked for and refused');

    // The file's own Portuguese track is not a translation: nothing to announce.
    const noteEl = env.wrap.querySelector('.pl-captions-note');
    assert.ok(!noteEl || noteEl.style.display === 'none', 'no "traduzindo" line for a native track');
  } finally {
    env.player.destroy();
  }
});

/* T80 — the subtitle list wait is a progress budget, not a clock.

   Measured limit of 0.6.3: `LIST_RETRY_MAX` 40 asks 2.5 s apart is exactly
   100 s, and a torrent whose head took longer lost the menu for the rest of
   the mount — no message, no retry, not even the completion of the download
   brought it back. These tests drive the player on a fake clock (node:test
   mock timers, `Date` included) so the 150 s scenario runs in milliseconds;
   they fail on the 0.6.3 bundle and pass on the progress budget. */

function headServer(options = {}) {
  const state = {
    listAsks: 0,
    listAt: [],
    docAsks: 0,
    pct: options.pct === undefined ? 0 : options.pct,
    headAt: options.headAt === undefined ? 150000 : options.headAt,
    rate: options.rate === undefined ? 8192 : options.rate,
    downloading: options.downloading === undefined ? true : options.downloading,
  };
  const impl = (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (path.indexOf('/subtitles.vtt') >= 0) {
      state.docAsks++;
      return textAnswer('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nchegou\n');
    }
    if (/\/subtitles(\?|$)/.test(path)) {
      state.listAsks++;
      state.listAt.push(Date.now());
      if (Date.now() < state.headAt) return jsonAnswer({ tracks: [] });
      return jsonAnswer({ tracks: [{ id: '0', label: 'Inglês', lang: 'eng' }] });
    }
    if (path.indexOf('/api/torrents') >= 0) {
      if (state.downloading && state.rate > 0) state.pct += 0.0005;
      // A stopped torrent keeps its last rate on the wire (measured on a real
      // Transmission): status 0 and rateDownload 4096 forever.
      return jsonAnswer({ torrents: [{
        hash: TORRENT.hash, index: 0,
        percentDone: state.pct, rateDownload: state.rate,
        status: state.downloading ? 4 : 0,
      }] });
    }
    if (path.indexOf('/markers/') >= 0) return jsonAnswer({ duration: 600 });
    return errorAnswer(404, { error: 'not found' });
  };
  impl.state = state;
  return impl;
}

/* Fake-clock driver. The step is smaller than the retry cadence on purpose:
   node's mock timers fire an overdue timer at the END of the tick that
   contains its due time, so a 2 s tick would stretch every 2.5 s retry to 4 s
   and the run would stop looking like the real one. */
async function tickFor(t, ms, step = 500) {
  for (let left = ms; left > 0; left -= step) {
    t.mock.timers.tick(Math.min(step, left));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('a head slower than the old 100 s budget still fills the menu', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const impl = headServer({ headAt: 150000 });
  const env = setup({ fetch: impl });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    await tickFor(t, 150000 + 6000);

    assert.ok(impl.state.listAsks > 40,
      'the list was asked more than the old 40 times: ' + impl.state.listAsks + ' asks');
    assert.ok(impl.state.listAt.some((at) => at > 100000),
      'and past the old 100 s wall clock, which is where 0.6.3 stopped');
    const items = env.wrap.querySelectorAll('#subs-menu .pl-menu-item');
    assert.equal(items.length, 2, 'Desligada + the track that arrived late');
    assert.equal(items[1].textContent, 'Inglês');
    assert.equal(env.wrap.querySelector('#pl-subs').hidden, false, 'the menu button is back');

    // And the document of that track paints at the playhead.
    const video = env.wrap.querySelector('video');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(env.wrap.querySelector('.pl-captions').textContent, 'chegou',
      'the caption layer follows the track that arrived after 100 s');
  } finally {
    env.player.destroy();
  }
});

test('a download that stops moving gives up with a message, and comes back when it moves', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  // The measured pause: status 0, and the last rate still on the wire.
  const impl = headServer({ rate: 4096, downloading: false, headAt: 150000 });
  const env = setup({ fetch: impl });
  const hint = () => env.wrap.querySelector('#player-hint');
  try {
    await new Promise((resolve) => setImmediate(resolve));
    await tickFor(t, 100000);
    assert.equal(/Download parado/.test(hint().textContent), false,
      'nothing to report during the first 100 s');

    await tickFor(t, 40000);
    assert.match(hint().textContent, /Download parado/,
      'the stall has a message, not a silent empty menu');
    // The engine rewrites the hint on every manifest/segment event, so the
    // reason also lives on our own line above the captions.
    const note = () => env.wrap.querySelector('.pl-captions-note');
    assert.ok(note(), 'the stall line is on our own element');
    assert.match(note().textContent, /Download parado/);
    assert.equal(env.wrap.querySelector('#subs-menu').children.length, 0, 'no invented track row');
    const asksAtGiveUp = impl.state.listAsks;

    // Nothing moves: the asks stop instead of hammering the probe forever.
    await tickFor(t, 60000);
    assert.equal(impl.state.listAsks, asksAtGiveUp, 'a stalled download is not asked again');

    // The download moves again: the wait re-opens by itself, the head is read
    // now, and the menu arrives without the viewer reopening the player.
    impl.state.downloading = true;
    impl.state.rate = 8192;
    impl.state.headAt = 140000;
    await tickFor(t, 6000);
    assert.ok(impl.state.listAsks > asksAtGiveUp,
      'progress re-opened the wait: ' + impl.state.listAsks + ' asks');
    assert.equal(env.wrap.querySelector('#pl-subs').hidden, false, 'the menu is back');
    assert.equal(/Download parado/.test(hint().textContent), false, 'and the message is gone');
    assert.equal(note().style.display, 'none', 'including the line above the captions');
  } finally {
    env.player.destroy();
  }
});

/* --------------------------------------------------------- session lifecycle */

function stopCalls(fetchImpl) {
  return fetchImpl.calls.filter((c) => c.init && c.init.method === 'DELETE');
}

test('closing the player stops its torrent session on the server', async () => {
  const env = setup();
  await settle();
  const before = stopCalls(env.fetch).length;
  env.player.destroy();
  await settle();
  const stops = stopCalls(env.fetch).slice(before);
  assert.equal(stops.length, 1, 'destroy must emit exactly one session stop');
  assert.match(stops[0].url, /\/api\/torrents\/abc123def456\/0\/hls(\?|$)/);
  assert.equal(stops[0].init.keepalive, true, 'the stop must survive the page teardown');
});

test('closing the player stops its local session on the server', async () => {
  const env = setup({ mount: { target: LOCAL } });
  await settle();
  const before = stopCalls(env.fetch).length;
  env.player.destroy();
  await settle();
  const stops = stopCalls(env.fetch).slice(before);
  assert.equal(stops.length, 1, 'destroy must emit exactly one session stop');
  assert.match(stops[0].url, /\/api\/local\/hls\?ref=bG9jYWwvbW92aWUubXA0/);
});

test('pausing the video with the player open does not stop the session', async () => {
  const env = setup();
  try {
    await settle();
    const video = env.wrap.querySelector('video');
    const before = stopCalls(env.fetch).length;
    video.dispatchEvent({ type: 'pause' });
    await settle();
    assert.equal(stopCalls(env.fetch).length, before,
      'a plain pause keeps the transcode: killing it would restart the remux from zero on resume');
  } finally {
    env.player.destroy();
  }
});

/* ==========================================================================
   Spec 45 — live translation blocks (S0–S8)
   The translated track paints a resolved block (all fragments 200) or a
   loading state; the original document is never a stand-in except after the
   persistent-failure budget is exhausted.
   ========================================================================== */

function blockStamp(seconds) {
  return new Date(seconds * 1000).toISOString().slice(11, 23);
}

function blockVttBody(text, at = 0, duration = 4) {
  return 'WEBVTT\n\n' + blockStamp(at) + ' --> ' + blockStamp(at + duration) + '\n' + text + '\n';
}

function blockPlaylistText(rows = 20, duration = 4) {
  let out = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n' +
    '#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n';
  for (let i = 0; i < rows; i++) {
    out += '#EXTINF:' + duration.toFixed(6) + ',\nvtt' + String(i).padStart(5, '0') + '.pt.vtt\n';
  }
  return out;
}

function blockFragmentTotal(state) {
  return Object.keys(state.fragmentAsks).reduce((sum, key) => sum + state.fragmentAsks[key], 0);
}

function blockServer(options = {}) {
  const calls = [];
  const state = {
    posts: 0,
    playlistAsks: 0,
    docAsks: 0,
    originalDocAsks: 0,
    fragmentAsks: {},
    fragments: [],
    held: {},
  };
  const tracksFor = () => {
    if (typeof options.tracks === 'function') return options.tracks(state);
    if (options.tracks) return options.tracks;
    return [
      { id: '0', label: 'Inglês', lang: 'eng', title: 'English' },
      { id: '1', label: 'Português (auto)', lang: 'pt-BR', translated: true },
    ];
  };
  const fragmentAnswer = (info) => {
    if (typeof options.fragment === 'function') {
      const custom = options.fragment(info);
      if (custom !== undefined) return custom;
    }
    const body = options.fragmentBody
      ? options.fragmentBody(info.index)
      : blockVttBody('pt ' + info.index, info.index * 4, 4);
    return textAnswer(body);
  };
  const impl = (url, init) => {
    const full = String(url);
    calls.push({ url: full, init: init || {} });
    const path = full.replace(/^https?:\/\/[^/]+/, '');
    if (path.indexOf('/translate') >= 0) {
      state.posts++;
      return jsonAnswer({ enabled: true });
    }
    if (path.indexOf('/index_vtt_pt.m3u8') >= 0) {
      state.playlistAsks++;
      if (options.playlistStatus) return errorAnswer(options.playlistStatus, { error: 'not ready' });
      const body = typeof options.playlist === 'function'
        ? options.playlist(state)
        : (options.playlist || blockPlaylistText(options.rows === undefined ? 20 : options.rows));
      return textAnswer(body);
    }
    const frag = /vtt(\d{5})\.pt\.vtt(\?|$)/.exec(path);
    if (frag) {
      const index = Number(frag[1]);
      const uri = 'vtt' + frag[1] + '.pt.vtt';
      const attempt = (state.fragmentAsks[uri] || 0) + 1;
      state.fragmentAsks[uri] = attempt;
      const info = { index, uri, attempt, state };
      state.fragments.push({ index, uri, attempt });
      if (options.hold && options.hold.has(index) && attempt === 1) {
        return new Promise((resolve) => {
          state.held[index] = () => resolve(fragmentAnswer(info));
        });
      }
      return fragmentAnswer(info);
    }
    if (path.indexOf('/subtitles.vtt') >= 0) {
      const id = (/[?&]id=([^&]+)/.exec(path) || [])[1] || '';
      if (options.doc) {
        const custom = options.doc({ id, state, path, init });
        if (custom !== undefined) return custom;
      }
      if (id === '1') {
        state.docAsks++;
        return errorAnswer(503, { error: 'subtitle not ready' });
      }
      state.originalDocAsks++;
      return textAnswer(options.originalBody === undefined ? VTT_EN_LONG : options.originalBody);
    }
    if (path.indexOf('/subtitles') >= 0) return jsonAnswer({ tracks: tracksFor() });
    if (path.indexOf('/markers/') >= 0) return jsonAnswer({ duration: 600 });
    if (path.indexOf('/api/torrents') >= 0) return jsonAnswer({ torrents: [] });
    return errorAnswer(404, { error: 'not found' });
  };
  impl.calls = calls;
  impl.state = state;
  return impl;
}

async function waitUntil(condition, timeout = 2000, step = 10) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, step));
  }
  return condition();
}

function releaseHeld(impl, indexes) {
  indexes.forEach((index) => {
    const release = impl.state.held[index];
    if (typeof release === 'function') {
      delete impl.state.held[index];
      release();
    }
  });
}

const BLOCK_LOADING = 'Traduzindo…';

test('S0: native/off tracks never load the translated playlist or the loading state', async () => {
  const impl = blockServer({
    hold: new Set([0, 1, 2, 3]),
    tracks: [
      { id: '0', label: 'Inglês', lang: 'eng' },
      { id: '1', label: 'Português', lang: 'por', title: 'Portuguese' },
      { id: '2', label: 'Português (auto)', lang: 'pt-BR', translated: true },
    ],
    doc: ({ id, state }) => {
      if (id === '0') { state.originalDocAsks++; return textAnswer(VTT_EN_LONG); }
      if (id === '1') return textAnswer(blockVttBody('Nativa', 0, 5));
      if (id === '2') { state.docAsks++; return errorAnswer(503, { error: 'not ready' }); }
      return undefined;
    },
  });
  const env = setup({ fetch: impl });
  try {
    const select = env.wrap.querySelector('#subs-select');
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    await waitUntil(() => select.value === '1' && layer.textContent === 'Nativa', 1500);
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    // Antes: a faixa nativa pinta normalmente, sem loading nem playlist pt.
    assert.equal(select.value, '1');
    assert.equal(layer.textContent, 'Nativa');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    assert.equal(impl.state.playlistAsks, 0, 'native track never asks index_vtt_pt.m3u8');

    // Desligada: limpa a legenda, sem loading e sem pedir a playlist traduzida.
    select.value = '';
    select.dispatchEvent({ type: 'change' });
    await settle();
    assert.equal(layer.style.display, 'none');
    assert.equal(layer.textContent, '');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    video.currentTime = 2;
    video.dispatchEvent({ type: 'timeupdate' });
    await sleep(60);
    assert.equal(impl.state.playlistAsks, 0, 'off state never asks the translated playlist');

    // Seleciona a traduzida: loading aparece (fragmentos retidos).
    select.value = '2';
    select.dispatchEvent({ type: 'change' });
    await waitUntil(() => layer.classList.contains('is-loading'), 1000);
    assert.equal(layer.textContent, BLOCK_LOADING);
    assert.equal(impl.state.playlistAsks >= 1, true);

    // Troca para a nativa durante o voo: limpa loading/prefetch e estado.
    select.value = '1';
    select.dispatchEvent({ type: 'change' });
    await waitUntil(() => layer.textContent === 'Nativa' && !layer.classList.contains('is-loading'), 1500);
    const playlistAsks = impl.state.playlistAsks;
    const fragmentAsks = blockFragmentTotal(impl.state);
    assert.equal(layer.textContent, 'Nativa', 'native cue is back');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    // A late answer from the cancelled block must not leak into the native state.
    releaseHeld(impl, [0, 1, 2, 3]);
    await sleep(80);
    assert.equal(layer.textContent, 'Nativa');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(impl.state.playlistAsks, playlistAsks, 'no leaked playlist prefetch');
    assert.equal(blockFragmentTotal(impl.state), fragmentAsks, 'no leaked fragment prefetch');
    assert.equal(impl.state.originalDocAsks, 0, 'the original fallback document was never read');
  } finally {
    env.player.destroy();
  }
});

test('S1: selecting the translated track shows loading, never the original document', async () => {
  const impl = blockServer({ hold: new Set([0, 1, 2, 3]) });
  const env = setup({ fetch: impl });
  try {
    const select = env.wrap.querySelector('#subs-select');
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    await waitUntil(() => select.value === '1' && layer.classList.contains('is-loading'), 1500);

    // Durante: bloco inicial em voo.
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(layer.style.display, 'block', 'loading is visible in the caption layer');
    assert.equal(layer.textContent, BLOCK_LOADING);
    assert.equal(layer.classList.contains('is-loading'), true);
    assert.equal(layer.getAttribute('aria-busy'), 'true');
    assert.equal(/Hello|Still English/.test(layer.textContent), false, 'never paints the original');
    assert.equal(impl.state.originalDocAsks, 0, 'the original document is not fetched as a stand-in');
    assert.equal(impl.calls.some((c) => c.url.indexOf('/subtitles.vtt') >= 0 && c.url.indexOf('id=0') >= 0), false);
    const note = env.wrap.querySelector('#subs-menu .pl-menu-note');
    assert.ok(note, 'menu carries the durable line while the block loads');
    assert.match(note.textContent, /Traduzindo…/);
    assert.equal(/original/i.test(note.textContent), false, 'no "mostrando a legenda original"');

    await waitUntil(() => [0, 1, 2, 3].every((i) => impl.state.held[i]), 1500);
    releaseHeld(impl, [0, 1, 2, 3]);
    await waitUntil(() => layer.textContent === 'pt 0' && !layer.classList.contains('is-loading'), 1500);
    // Depois: bloco resolvido.
    assert.equal(layer.textContent, 'pt 0');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    assert.equal(impl.state.originalDocAsks, 0);
  } finally {
    env.player.destroy();
  }
});

test('S2: initial block paints only when all fragments are 200 and prefetch starts behind it', async () => {
  const impl = blockServer({ hold: new Set([0, 1, 2, 3, 4, 5, 6, 7]) });
  const env = setup({ fetch: impl });
  try {
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    await waitUntil(() => env.wrap.querySelector('#subs-select').value === '1' && layer.classList.contains('is-loading'), 1500);
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    // Antes: loading visível, texto traduzido ausente.
    assert.equal(layer.textContent, BLOCK_LOADING);
    assert.equal(layer.classList.contains('is-loading'), true);
    assert.equal(/pt 0/.test(layer.textContent), false);

    await waitUntil(() => [0, 1, 2, 3].every((i) => impl.state.held[i]), 1500);
    releaseHeld(impl, [0, 1, 2, 3]);
    await waitUntil(() => layer.textContent === 'pt 0' && !layer.classList.contains('is-loading'), 1500);
    // Depois: texto traduzido visível, loading e aviso ausentes.
    assert.equal(layer.textContent, 'pt 0');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);

    // Prefetch do próximo bloco já pedido enquanto o atual permanece na tela.
    await waitUntil(() => [4, 5, 6, 7].every((i) => impl.state.held[i]), 1500);
    assert.equal(impl.state.held[4] !== undefined && impl.state.held[7] !== undefined, true);
    assert.equal(layer.textContent, 'pt 0', 'prefetch never hides the current translation');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(impl.state.originalDocAsks, 0);
  } finally {
    env.player.destroy();
  }
});

test('S3: advancing to prefetched coverage shows it, or loading while the next block is in flight', async () => {
  const impl = blockServer({ hold: new Set([4, 5, 6, 7]) });
  const env = setup({ fetch: impl });
  try {
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    await waitUntil(() => layer.textContent === 'pt 0' && !layer.classList.contains('is-loading'), 1500);
    await waitUntil(() => [4, 5, 6, 7].every((i) => impl.state.held[i]), 1500);

    // Antes: bloco atual visível, próximo bloco em voo.
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(layer.textContent, 'pt 0');
    assert.equal(layer.classList.contains('is-loading'), false);

    // Avança para a cobertura do bloco seguinte, ainda em voo: loading, sem original.
    video.currentTime = 17;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(layer.textContent, BLOCK_LOADING);
    assert.equal(layer.classList.contains('is-loading'), true);
    assert.equal(layer.getAttribute('aria-busy'), 'true');
    assert.equal(/pt 0|Hello|Still English/.test(layer.textContent), false);
    assert.equal(impl.state.originalDocAsks, 0);

    releaseHeld(impl, [4, 5, 6, 7]);
    await waitUntil(() => layer.textContent === 'pt 4' && !layer.classList.contains('is-loading'), 1500);
    // Depois: tradução do próximo bloco visível.
    assert.equal(layer.textContent, 'pt 4');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    assert.equal(impl.state.originalDocAsks, 0);
  } finally {
    env.player.destroy();
  }
});

test('S4: a 200 passthrough fragment is content, loaded once, with no retry loop', async () => {
  const impl = blockServer({
    hold: new Set([0, 1, 2, 3]),
    fragmentBody: (index) => (index === 0 ? blockVttBody('CHA-LA HEAD-CHA-LA', 0, 4)
      : blockVttBody('pt ' + index, index * 4, 4)),
  });
  const env = setup({ fetch: impl });
  try {
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    await waitUntil(() => layer.classList.contains('is-loading'), 1500);
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    // Antes/durante: bloco em loading.
    assert.equal(layer.textContent, BLOCK_LOADING);
    assert.equal(layer.classList.contains('is-loading'), true);

    await waitUntil(() => [0, 1, 2, 3].every((i) => impl.state.held[i]), 1500);
    releaseHeld(impl, [0, 1, 2, 3]);
    await waitUntil(() => layer.textContent === 'CHA-LA HEAD-CHA-LA' && !layer.classList.contains('is-loading'), 1500);
    // Depois: texto passthrough é conteúdo normal do bloco.
    assert.equal(layer.textContent, 'CHA-LA HEAD-CHA-LA');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    assert.equal(impl.state.originalDocAsks, 0);
    const counts = Object.keys(impl.state.fragmentAsks).map((uri) => impl.state.fragmentAsks[uri]);
    assert.deepEqual(counts, [1, 1, 1, 1], 'one read per fragment, no retry');
    for (let i = 0; i < 5; i++) {
      video.dispatchEvent({ type: 'timeupdate' });
      await settle();
    }
    assert.equal(impl.state.fragmentAsks['vtt00000.pt.vtt'], 1, 'no re-fetch after paint');
    assert.equal(layer.textContent, 'CHA-LA HEAD-CHA-LA');
  } finally {
    env.player.destroy();
  }
});

test('S5: a transient 503 keeps loading until the retry answers 200', async () => {
  const impl = blockServer({
    fragment: ({ index, attempt }) => {
      if (index === 0 && attempt === 1) return errorAnswer(503, { error: 'subtitle not ready' });
      return undefined;
    },
  });
  const env = setup({ fetch: impl });
  try {
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    await waitUntil(() => impl.state.fragmentAsks['vtt00000.pt.vtt'] >= 1 && layer.classList.contains('is-loading'), 1500);
    // Durante o 503: loading segue, original ausente.
    assert.equal(layer.textContent, BLOCK_LOADING);
    assert.equal(layer.classList.contains('is-loading'), true);
    assert.equal(layer.getAttribute('aria-busy'), 'true');
    assert.equal(/Hello|Still English/.test(layer.textContent), false);
    assert.equal(impl.state.originalDocAsks, 0);

    await waitUntil(() => layer.textContent === 'pt 0' && !layer.classList.contains('is-loading'), 2500);
    // Depois do 200: tradução visível.
    assert.equal(layer.textContent, 'pt 0');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(impl.state.fragmentAsks['vtt00000.pt.vtt'], 2, 'the 503 fragment was retried once');
    assert.equal(impl.state.fragmentAsks['vtt00001.pt.vtt'], 1, 'successful fragments are not re-read');
    assert.equal(impl.state.originalDocAsks, 0);
  } finally {
    env.player.destroy();
  }
});

test('S6: seek outside coverage returns to loading; inside keeps the cue; silent gaps stay hidden', async () => {
  const impl = blockServer({
    rows: 20,
    fragmentBody: (index) => (index === 1 ? 'WEBVTT\n' : blockVttBody('pt ' + index, index * 4, 4)),
  });
  const env = setup({ fetch: impl });
  try {
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    await waitUntil(() => layer.textContent === 'pt 0' && !layer.classList.contains('is-loading'), 1500);

    // Lacuna silenciosa dentro do bloco carregado: oculta, sem loading e sem original.
    video.currentTime = 5;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(layer.style.display, 'none');
    assert.equal(layer.textContent, '');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(impl.state.originalDocAsks, 0);

    // Seek dentro da cobertura: cue imediata, sem loading.
    video.currentTime = 2;
    video.dispatchEvent({ type: 'seeking' });
    video.dispatchEvent({ type: 'seeked' });
    assert.equal(layer.textContent, 'pt 0');
    assert.equal(layer.style.display, 'block');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);

    // Seek fora da cobertura carregada: loading síncrono, original ausente.
    video.currentTime = 70;
    video.dispatchEvent({ type: 'seeking' });
    video.dispatchEvent({ type: 'seeked' });
    assert.equal(layer.textContent, BLOCK_LOADING);
    assert.equal(layer.classList.contains('is-loading'), true);
    assert.equal(layer.getAttribute('aria-busy'), 'true');
    assert.equal(layer.style.display, 'block');
    assert.equal(/pt 0|Hello|Still English/.test(layer.textContent), false);
    assert.equal(impl.state.originalDocAsks, 0);

    await waitUntil(() => layer.textContent === 'pt 17' && !layer.classList.contains('is-loading'), 1500);
    // Depois: novo bloco traduzido.
    assert.equal(layer.textContent, 'pt 17');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    assert.equal(impl.state.originalDocAsks, 0);
  } finally {
    env.player.destroy();
  }
});

test('S7: persistent transient failure ends in a durable notice and only then falls back', async () => {
  const impl = blockServer({
    fragment: () => errorAnswer(503, { error: 'subtitle not ready' }),
    doc: ({ id, state }) => {
      if (id === '1') { state.docAsks++; return errorAnswer(503, { error: 'subtitle not ready' }); }
      if (id === '0') { state.originalDocAsks++; return textAnswer(VTT_EN_LONG); }
      return undefined;
    },
  });
  const env = setup({ fetch: impl });
  try {
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    await waitUntil(() => layer.classList.contains('is-loading'), 1500);
    // Antes de esgotar: loading visível, original ainda não foi buscado.
    assert.equal(layer.textContent, BLOCK_LOADING);
    assert.equal(layer.classList.contains('is-loading'), true);
    assert.equal(layer.getAttribute('aria-busy'), 'true');
    assert.equal(impl.state.originalDocAsks, 0, 'no original stand-in before the budget ends');
    assert.equal(/Hello|Still English/.test(layer.textContent), false);

    await waitUntil(() => {
      const note = env.wrap.querySelector('#subs-menu .pl-menu-note');
      return !!note && /Tradução automática indisponível/.test(note.textContent);
    }, 6000);
    const note = env.wrap.querySelector('#subs-menu .pl-menu-note');
    assert.ok(note, 'durable notice is in the menu');
    assert.match(note.textContent, /Tradução automática indisponível — usando a legenda original/);
    const hint = env.wrap.querySelector('#player-hint');
    assert.equal(hint.hidden, false);
    assert.match(hint.textContent, /Tradução automática indisponível/);
    await waitUntil(() => layer.textContent === 'Hello', 2000);
    // Depois: aviso durável, sem loading eterno; fallback original permitido só aqui.
    assert.equal(layer.textContent, 'Hello');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(impl.state.originalDocAsks >= 1, true);
  } finally {
    env.player.destroy();
  }
});

test('S8: the translated document takes over, clears loading/notice and stops prefetch', async () => {
  const impl = blockServer({
    hold: new Set([4, 5, 6, 7]),
    doc: ({ id, state }) => {
      if (id === '1') {
        state.docAsks++;
        if (state.docAsks === 1) return errorAnswer(503, { error: 'subtitle not ready' });
        return textAnswer(blockVttBody('Olá do documento', 0, 10));
      }
      if (id === '0') { state.originalDocAsks++; return textAnswer(VTT_EN_LONG); }
      return undefined;
    },
  });
  const env = setup({ fetch: impl });
  try {
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    await waitUntil(() => layer.textContent === 'pt 0' && !layer.classList.contains('is-loading'), 1500);
    await waitUntil(() => [4, 5, 6, 7].every((i) => impl.state.held[i]), 1500);
    // Antes: bloco/fragmentos em uso, prefetch ativo, documento ainda não chegou.
    assert.equal(layer.textContent, 'pt 0');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    assert.equal(impl.state.originalDocAsks, 0);

    await waitUntil(() => layer.textContent === 'Olá do documento', 2500);
    // Depois: documento assume; loading/aviso ausentes.
    assert.equal(layer.textContent, 'Olá do documento');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    const playlistAsks = impl.state.playlistAsks;
    const fragmentAsks = blockFragmentTotal(impl.state);
    releaseHeld(impl, [4, 5, 6, 7]);
    await sleep(100);
    video.dispatchEvent({ type: 'timeupdate' });
    await settle();
    assert.equal(layer.textContent, 'Olá do documento', 'late prefetch ignored after the document');
    assert.equal(impl.state.playlistAsks, playlistAsks, 'prefetch stops');
    assert.equal(blockFragmentTotal(impl.state), fragmentAsks, 'no next prefetch block after the document');
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
  } finally {
    env.player.destroy();
  }
});

test('S2/S3: a growing playlist 4→8 refreshes ahead so prefetch covers without loading', async () => {
  const impl = blockServer({
    hold: new Set([0, 1, 2, 3, 4, 5, 6, 7]),
    playlist: (state) => blockPlaylistText(state.grow ? 8 : 4),
  });
  const env = setup({ fetch: impl });
  try {
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    const select = env.wrap.querySelector('#subs-select');
    await waitUntil(() => select.value === '1' && layer.classList.contains('is-loading'), 1500);
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    // Antes: loading visível, bloco traduzido ainda ausente.
    assert.equal(layer.textContent, BLOCK_LOADING);
    assert.equal(layer.classList.contains('is-loading'), true);
    assert.equal(/pt 0|Hello|Still English/.test(layer.textContent), false);

    await waitUntil(() => [0, 1, 2, 3].every((i) => impl.state.held[i]), 1500);
    releaseHeld(impl, [0, 1, 2, 3]);
    await waitUntil(() => layer.textContent === 'pt 0' && !layer.classList.contains('is-loading'), 1500);
    // Depois do bloco inicial, a playlist ainda tem 4 linhas: o refresh
    // periódico acontece, mas não há fragmento adiante para pedir.
    const asksBefore = impl.state.playlistAsks;
    await waitUntil(() => impl.state.playlistAsks > asksBefore, 1500);
    assert.equal(impl.state.fragmentAsks['vtt00004.pt.vtt'], undefined,
      'no prefetch of fragments outside the 4-row playlist');
    assert.equal(impl.state.held[4], undefined);
    assert.equal(layer.textContent, 'pt 0');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    assert.equal(impl.state.originalDocAsks, 0);

    // Durante: a playlist cresce para 8 linhas e o refresh descobre o bloco seguinte.
    impl.state.grow = true;
    await waitUntil(() => [4, 5, 6, 7].every((i) => impl.state.held[i]), 3000);
    assert.equal(layer.textContent, 'pt 0', 'prefetch never hides the current translation');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(impl.state.originalDocAsks, 0);

    // Depois: bloco seguinte pronto; cruzar a cobertura pinta direto, sem loading.
    releaseHeld(impl, [4, 5, 6, 7]);
    await settle();
    await sleep(40);
    video.currentTime = 17;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(layer.textContent, 'pt 4', 'prefetched next block painted');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(impl.state.originalDocAsks, 0);
  } finally {
    env.player.destroy();
  }
});

test('P2: a failed prefetch never drops the translation while the current block covers the playhead', async () => {
  const impl = blockServer({
    fragment: ({ index }) => (index >= 4
      ? errorAnswer(503, { error: 'subtitle not ready' })
      : undefined),
    originalBody: blockVttBody('Hello', 68, 4),
    doc: ({ id, state }) => {
      if (id === '1') { state.docAsks++; return errorAnswer(503, { error: 'subtitle not ready' }); }
      if (id === '0') { state.originalDocAsks++; return textAnswer(blockVttBody('Hello', 68, 4)); }
      return undefined;
    },
  });
  const env = setup({ fetch: impl });
  try {
    const video = env.wrap.querySelector('video');
    const layer = env.wrap.querySelector('.pl-captions');
    await waitUntil(() => layer.textContent === 'pt 0' && !layer.classList.contains('is-loading'), 1500);

    // Durante: o prefetch 4..7 falha e retenta; o bloco atual permanece na tela.
    await waitUntil(() => (impl.state.fragmentAsks['vtt00004.pt.vtt'] || 0) >= 1, 1500);
    // Antes do orçamento esgotar: tradução atual visível, sem aviso nem original.
    assert.equal(layer.textContent, 'pt 0');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(env.wrap.querySelector('#subs-menu .pl-menu-note'), null);
    assert.equal(impl.state.originalDocAsks, 0);
    video.currentTime = 1;
    video.dispatchEvent({ type: 'timeupdate' });
    assert.equal(layer.textContent, 'pt 0');

    // Depois de 6 tentativas (orçamento do prefetch esgotado), a tradução global
    // continua válida porque o bloco atual ainda cobre o playhead.
    await waitUntil(() => (impl.state.fragmentAsks['vtt00004.pt.vtt'] || 0) >= 6, 6000);
    await sleep(120);
    assert.equal(layer.textContent, 'pt 0', 'current translated block stays on screen');
    assert.equal(layer.classList.contains('is-loading'), false);
    assert.equal(layer.getAttribute('aria-busy'), null);
    assert.equal(!!env.wrap.querySelector('#subs-menu .pl-menu-note'), false,
      'no global unavailable notice for a prefetch failure');
    const hint = env.wrap.querySelector('#player-hint');
    assert.equal(/indisponível/.test(hint.textContent || ''), false,
      'no global unavailable hint for a prefetch failure');
    assert.equal(impl.state.originalDocAsks, 0, 'no original fallback for a prefetch failure');

    // Cobertura ausente: o primary esgota o orçamento e só então cai no aviso global.
    video.currentTime = 70;
    video.dispatchEvent({ type: 'seeking' });
    video.dispatchEvent({ type: 'seeked' });
    assert.equal(layer.textContent, BLOCK_LOADING);
    assert.equal(layer.classList.contains('is-loading'), true);
    assert.equal(impl.state.originalDocAsks, 0);
    await waitUntil(() => {
      const note = env.wrap.querySelector('#subs-menu .pl-menu-note');
      return !!note && /Tradução automática indisponível/.test(note.textContent);
    }, 8000);
    assert.equal(impl.state.originalDocAsks >= 1, true);
    await waitUntil(() => layer.textContent === 'Hello', 2000);
    assert.equal(layer.textContent, 'Hello');
    assert.equal(layer.classList.contains('is-loading'), false);
  } finally {
    env.player.destroy();
  }
});
