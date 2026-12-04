/* test/browser/ring_live.js — the ring, on the path that actually buffers.
 *
 *   cd test/browser && npm install puppeteer-core@23
 *   PLAYER_UPSTREAM=http://172.21.0.7:8080 PLAYER_TOKEN=… \
 *     PLAYER_LOCAL_REF=<base64url do caminho> node ring_live.js
 *
 * Why this exists: `ringspin.js` builds the loading state with the engine's own
 * `setLoading`, which is not the state the player enters when a stream starves.
 * Measured on 0.6.8 against the real HLS route, seeking to 900 s with the
 * network throttled:
 *
 *   seeking + waiting at 3.5 s, readyState 1; `#seek-ring` display:none for the
 *   next 9 s (only one 18 ms flash when a /api/torrents poll happened to land);
 *   `#pl-waiting` never shows for a library file. The screen sat frozen.
 *
 * This harness drives the real thing: a real page, the real engine, the real
 * `/hls/local/<ref>` EVENT playlist served by the deployed player, and CDP
 * `Network.emulateNetworkConditions` (600 ms latency, 120 kB/s) to make the
 * seek land beyond what ffmpeg has produced. Only the static assets are local
 * (packages/player-ui/dist), so the same harness measures 0.6.8 and the fix.
 *
 * Checks, in the buffering window:
 *   - #seek-ring display != none, box > 0, class is-spinning;
 *   - pixel delta > 0 between two frames 300 ms apart inside the ring's box;
 *   - exactly the allowed number of visible percentage tokens (1 when the ring
 *     paints a value, 0 when it is is-unknown — never 2);
 * and after the throttle is lifted and playback resumes: ring invisible, delta
 * exactly 0.
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');
const { decodePng, changedPixels } = require('./lib_png');

const CHROME = process.env.CHROME || '/usr/bin/chromium';
const ROOT = path.resolve(__dirname, '../..');
const DIST = path.join(ROOT, 'packages/player-ui/dist');

const UPSTREAM = (process.env.PLAYER_UPSTREAM || 'http://172.21.0.7:8080').replace(/\/$/, '');
const TOKEN = process.env.PLAYER_TOKEN || '';

/* The library file, as the player addresses it: base64url of the absolute path
   inside the container. `PLAYER_LOCAL_PATH` is accepted for convenience. */
function localRef() {
  if (process.env.PLAYER_LOCAL_REF) return process.env.PLAYER_LOCAL_REF;
  const file = process.env.PLAYER_LOCAL_PATH;
  if (!file) throw new Error('set PLAYER_LOCAL_REF (base64url) or PLAYER_LOCAL_PATH');
  return Buffer.from(file, 'utf8').toString('base64url').replace(/=+$/, '');
}

const REF = localRef();
const SEEK_S = Number(process.env.PLAYER_SEEK || 900);
/* Optional: pretend the file is a torrent with a known percentage. The engine's
   torrent branch is the one that paints a number inside the ring, and the
   deployed transmission has no torrent to lend — so the snapshot is mocked and
   the media is NOT: `/hls/<hash>/…` is rewritten to the real `/hls/local/…`
   route, which keeps the stall, the playlist and the throttle real. */
const HASH = process.env.PLAYER_TORRENT_HASH || '';
const PCT = Number(process.env.PLAYER_TORRENT_PCT || 0.42);
const VIEWPORTS = [
  { name: 'tv 1920x1080', width: 1920, height: 1080 },
  { name: 'desktop 1280x720', width: 1280, height: 720 },
];

const PAGE = `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>ring live</title>
<link rel="stylesheet" href="/static/liveplay/player-ui.css">
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}
#slot{position:fixed;inset:0}
.lp-root{height:100%}
#player{height:100%}
</style></head>
<body><div id="slot"></div>
<script type="module">
import { mount } from '/static/liveplay/player-ui.js';
const player = mount(document.getElementById('slot'), {
  baseUrl: '', token: '',
  target: ${HASH
    ? `{ kind: 'torrent', hash: ${JSON.stringify(HASH)}, index: 0 }`
    : `{ kind: 'local', ref: ${JSON.stringify(REF)} }`},
  title: 'Ring live',
  autoplay: true,
});
window.__lp = player;
window.__ready = true;
</script></body></html>`;

const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
};

/* Same-origin server: static files from the build under test, everything the
   player asks the backend for (`/api`, `/hls`, `/markers`, `/thumb`) proxied to
   the deployed player, token appended the way the page does it. */
function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-store' });
      return res.end(PAGE);
    }
    const statics = {
      '/static/liveplay/player-ui.js': path.join(DIST, 'player-ui.js'),
      '/static/liveplay/player-ui.css': path.join(DIST, 'player-ui.css'),
    };
    const file = statics[url.pathname];
    if (file) {
      return fs.readFile(file, (err, body) => {
        if (err) { res.writeHead(404); return res.end('missing'); }
        res.writeHead(200, {
          'Content-Type': TYPES[path.extname(file)] || 'text/plain',
          'Cache-Control': 'no-store',
        });
        res.end(body);
      });
    }
    const proxied = ['/api/', '/hls/', '/markers/', '/thumb/', '/stream/', '/subtitles'];
    if (proxied.some((prefix) => url.pathname.startsWith(prefix))) {
      if (TOKEN && !url.searchParams.has('token')) url.searchParams.set('token', TOKEN);
      const target = `${UPSTREAM}${url.pathname}${url.search}`;
      const upstream = http.get(target, (answer) => {
        const headers = Object.assign({}, answer.headers);
        delete headers['content-length']; // streamed, length is upstream's business
        res.writeHead(answer.statusCode || 502, headers);
        answer.pipe(res);
      });
      upstream.on('error', () => { res.writeHead(502); res.end('upstream'); });
      req.on('close', () => upstream.destroy());
      return undefined;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('not in this harness');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/* Everything the panel shows, in one round trip: the media facts, the ring's
   own computed state, and every percentage token that is really being painted
   (visible node, inside the viewport, non-zero box). */
const MEASURE = `(() => {
  const root = document.querySelector('.lp-root');
  const v = document.querySelector('video');
  const ring = document.getElementById('seek-ring');
  const pill = document.getElementById('pl-waiting');
  const label = root.querySelector('.seek-ring-label');
  const spinner = root.querySelector('.seek-ring-spinner');
  const re = /\\d+(?:[.,]\\d+)?\\s*%/g;
  const tokens = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility !== 'visible' || Number(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) continue;
    const text = String(node.nodeValue);
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(text))) tokens.push({ token: m[0].replace(/\\s+/g, ''), owner: el.className || el.id || el.tagName });
  }
  const box = (el) => { const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }; };
  return {
    media: { ct: Number(v.currentTime.toFixed(2)), rs: v.readyState, paused: v.paused, seeking: v.seeking,
      dur: Number.isFinite(v.duration) ? Number(v.duration.toFixed(1)) : null },
    ring: { hidden: ring.hidden, display: getComputedStyle(ring).display, box: box(ring),
      spinning: ring.classList.contains('is-spinning'), unknown: ring.classList.contains('is-unknown') },
    label: label.textContent,
    spinnerName: spinner ? getComputedStyle(spinner).animationName : null,
    waiting: !pill.hidden, pillText: pill.textContent,
    tokens, count: tokens.length,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  };
})()`;

const fails = [];
function check(name, ok, info) {
  if (!ok) fails.push({ name, info });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(info)));
}

async function frames(page, box, gap = 300) {
  const clip = {
    x: Math.max(0, box.x - 6),
    y: Math.max(0, box.y - 6),
    width: Math.min(box.width + 12, 2000),
    height: Math.min(box.height + 12, 2000),
  };
  const shot = () => page.screenshot({ clip, encoding: 'binary', fromSurface: true, captureBeyondViewport: false });
  const first = await shot();
  await new Promise((resolve) => setTimeout(resolve, gap));
  const second = await shot();
  return { diff: changedPixels(decodePng(Buffer.from(first)), decodePng(Buffer.from(second))), clip };
}

const throttle = (client, on) => client.send('Network.emulateNetworkConditions', on
  ? { offline: false, latency: 600, downloadThroughput: 120 * 1024, uploadThroughput: 120 * 1024 }
  : { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    protocolTimeout: 120000,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars',
      '--mute-audio', '--autoplay-policy=no-user-gesture-required'],
  });

  try {
    for (const vp of VIEWPORTS) {
      const page = await browser.newPage();
      const client = await page.createCDPSession();
      await client.send('Network.enable');
      const errors = [];
      page.on('pageerror', (err) => errors.push(String(err && err.message)));
      if (HASH) {
        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const url = req.url();
          const parsed = new URL(url);
          if (parsed.pathname === '/api/torrents') {
            const body = JSON.stringify({ torrents: [{
              hash: HASH, hashString: HASH, name: 'Ring live', percentDone: PCT,
              peersConnected: 7, status: 4, rateDownload: 1200000,
              files: [{ index: 0, name: 'ring.mkv' }],
            }] });
            return req.respond({ status: 200, contentType: 'application/json', body });
          }
          const torrentPath = /^\/hls\/[0-9a-fA-F]{40}\/\d+\/(.*)$/.exec(parsed.pathname);
          if (torrentPath) {
            parsed.pathname = `/hls/local/${REF}/${torrentPath[1]}`;
            return req.continue({ url: parsed.toString() });
          }
          return req.continue();
        });
      }
      await page.setViewport({ width: vp.width, height: vp.height });
      /* No resume: a saved position from the previous viewport would put the
         seek back inside the produced range and there would be nothing to
         wait for. */
      await page.evaluateOnNewDocument(() => { try { localStorage.clear(); } catch (e) { /* no storage */ } });
      await page.goto(base + '/', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForFunction('window.__ready === true && !!document.querySelector(".lp-root video")',
        { timeout: 30000 });

      /* Record what the element actually did, so a failure names the path and
         not just the symptom. */
      await page.evaluate(() => {
        const v = document.querySelector('video');
        window.__ev = [];
        const t0 = performance.now();
        ['waiting', 'stalled', 'seeking', 'seeked', 'canplay', 'playing', 'pause'].forEach((type) => {
          v.addEventListener(type, () => window.__ev.push(type + '@' + Math.round(performance.now() - t0) +
            'ms rs=' + v.readyState));
        });
      });

      /* The head of the file on a normal connection: the stream has to be
         playing before the stall means anything. */
      await page.waitForFunction('document.querySelector("video").readyState >= 2 && !document.querySelector("video").paused',
        { timeout: 60000, polling: 200 });
      await sleep(1500);

      const before = await page.evaluate(MEASURE);
      console.log(`\n--- ${vp.name}: playing at ${before.media.ct}s (duration ${before.media.dur})`);

      /* Throttle, then ask for a range ffmpeg has not produced: the EVENT
         playlist only announces the prefix, so the seek has to wait. A target
         that turns out to be produced already is retried further ahead —
         "buffering happened" is a fact to establish, not to assume. */
      await throttle(client, true);
      let m = null;
      for (let attempt = 0; attempt < 4 && !m; attempt++) {
        const target = attempt === 0
          ? SEEK_S
          : Math.min((before.media.dur || 1400) - 40, 300 * (attempt + 1));
        await page.evaluate((t) => { document.querySelector('video').currentTime = t; }, target);
        const stalled = await page.waitForFunction(
          '(() => { const v = document.querySelector("video"); return v.seeking && !v.paused && v.readyState < 2; })()',
          { timeout: 30000, polling: 100 }).then(() => true).catch(() => false);
        if (!stalled) continue;
        /* Settle: the ring has to be up for the whole wait, not for the instant
           a poll happened to land (that was the 18 ms flash of 0.6.8). With a
           torrent snapshot the extra seconds also let the 4 s waiting pill
           arrive, which is the state that carries peers and speed. */
        await sleep(HASH ? 4800 : 1500);
        const candidate = await page.evaluate(MEASURE);
        if (!candidate.media.paused && candidate.media.rs < 2) m = candidate;
        else console.log(`  attempt ${attempt + 1} at ${target}s did not stay stalled, retrying`);
      }
      check(`${vp.name}: the real buffering state was reached and held (readyState < 2, playing)`,
        m !== null, {});
      if (!m) { await page.close(); continue; }
      const spin = await frames(page, m.ring.box);
      const ev = await page.evaluate(() => window.__ev.slice(0, 12));
      console.log(`media ${JSON.stringify(m.media)} ring ${JSON.stringify(m.ring)} tokens ${JSON.stringify(m.tokens)}`);
      console.log(`events ${JSON.stringify(ev)}`);
      console.log(`changed pixels in 300 ms: ${spin.diff}`);

      check(`${vp.name}: the ring is PAINTED while the stream buffers (display != none, box > 0)`,
        m.ring.hidden === false && m.ring.display !== 'none' && m.ring.box.width > 0, m.ring);
      check(`${vp.name}: it is in the spinning state and the spin animation runs`,
        m.ring.spinning === true && m.spinnerName === 'lp-seek-ring-spin', { ring: m.ring, spinnerName: m.spinnerName });
      check(`${vp.name}: the circle MOVES — pixel delta > 0 between two 300 ms frames`,
        spin.diff > 200, { diff: spin.diff, clip: spin.clip });
      check(`${vp.name}: never two percentage tokens (unknown -> 0, known -> 1)`,
        m.count === (m.ring.unknown ? 0 : 1), { count: m.count, unknown: m.ring.unknown, tokens: m.tokens });
      check(`${vp.name}: an unknown percentage paints no number`,
        m.ring.unknown ? m.label === '' && m.count === 0 : m.count === 1,
        { label: m.label, count: m.count });
      if (HASH) {
        check(`${vp.name}: with a torrent snapshot the ring paints the percentage, once`,
          m.ring.unknown === false && m.count === 1 && /^\d+,\d%$/.test(m.label),
          { label: m.label, count: m.count, unknown: m.ring.unknown });
        check(`${vp.name}: the waiting pill carries peers and speed, never a second percentage`,
          m.waiting && /peers/.test(m.pillText) && !/%/.test(m.pillText),
          { waiting: m.waiting, pillText: m.pillText });
      }
      check(`${vp.name}: no page errors`, errors.length === 0, errors.slice(0, 3));

      /* Lift the throttle: playback resumes by itself and the ring must leave
         the screen without a single moving pixel left behind. */
      await throttle(client, false);
      const resumed = await page.waitForFunction(
        '(() => { const v = document.querySelector("video"); return !v.paused && v.readyState >= 2 && !v.seeking; })()',
        { timeout: 90000, polling: 200 }).then(() => true).catch(() => false);
      check(`${vp.name}: playback resumed after the throttle was lifted`, resumed, {});
      await sleep(1200);
      const after = await page.evaluate(MEASURE);
      const still = await frames(page, m.ring.box);
      console.log(`after resume: media ${JSON.stringify(after.media)} ring ${JSON.stringify(after.ring)} ` +
        `changed pixels ${still.diff}`);
      check(`${vp.name}: the ring is gone once the picture plays`,
        after.ring.hidden === true || after.ring.display === 'none', after.ring);
      check(`${vp.name}: 0 changed pixels in the ring's box while playing`, still.diff === 0,
        { diff: still.diff, clip: still.clip });
      check(`${vp.name}: no percentage left over a playing picture`, after.count === 0, after.tokens);

      await page.close();
    }
  } finally {
    await browser.close();
    server.close();
  }

  if (fails.length) {
    console.log(`\nFAILED ${fails.length} check(s)`);
    process.exit(1);
  }
  console.log('\nRING LIVE: PASS (ring on screen and turning through a real HLS buffer, gone when playing)');
})().catch((err) => {
  console.error('harness error:', (err && err.stack) || err);
  process.exit(1);
});
