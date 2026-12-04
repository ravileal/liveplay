/* test/browser/waiting_once.js — the loading percentage, counted on screen.
 *
 *   cd test/browser && npm install puppeteer-core@23
 *   node waiting_once.js
 *
 * The bug this pins: while the player waits for data the number was painted
 * twice — once inside the loading ring ("42%") and again in the "aguardando
 * dados" pill 8 px below it ("… 42,0% · 7 peers"). Two nodes, two formatters,
 * the same fact. The rule is "the percentage is written once on screen", so the
 * check is a count of VISIBLE percentage tokens, not a "node exists" check:
 *
 *   - visible `NN%` / `NN,N%` tokens inside the player: exactly 1;
 *   - it belongs to the ring (the big number read from across the room);
 *   - the pill carries what the ring cannot: peers and rate, never a `%`.
 *
 * The state is the real one, not a hand-written label: the player is mounted
 * against a mocked `/api/torrents` (42 %, 7 peers, 1.2 MB/s), the media element
 * is made to look like a playing element that stopped advancing (a seek into a
 * range the server has not produced yet), and the engine's own 1 s tick /
 * 4 s WAIT_MS turn that into `.is-waiting` + `setLoading(true, …)`. The
 * measurement happens after the overlay is up AND after two more ticks
 * (>= 3 s), so the text is the re-rendered one, never the first paint.
 *
 * Both viewports the bug was reported on: 1920x1080 (TV) and 1280x720.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const CHROME = process.env.CHROME || '/usr/bin/chromium';
const ROOT = path.resolve(__dirname, '../..');
const DIST = path.join(ROOT, 'packages/player-ui/dist');
const SRC = path.join(ROOT, 'packages/player-ui/src');

const VIEWPORTS = [
  { name: 'tv 1920x1080', width: 1920, height: 1080 },
  { name: 'desktop 1280x720', width: 1280, height: 720 },
];

/* The torrent the whole run is about: mid download, peers connected, bytes
   moving. 42 % keeps the ring away from both ends; 1 200 000 B/s is the
   "1,2 MB/s" the pill is expected to print. */
const TORRENT = {
  percentDone: 0.42, peersConnected: 7, status: 4, rateDownload: 1200000,
};

const PAGE = `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>waiting once</title>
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
  baseUrl: '', token: '', target: { kind: 'torrent', hash: 'a'.repeat(40), index: 0 },
  title: 'Show S01E02 1080p.mkv',
});
window.__lp = player;
window.__ready = true;
</script></body></html>`;

const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
};

function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (body, type) => {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(body);
    };
    if (url.pathname === '/') return send(PAGE, TYPES['.html']);
    if (url.pathname === '/api/torrents') {
      return send(JSON.stringify({ torrents: [{
        hash: 'a'.repeat(40), hashString: 'a'.repeat(40), name: 'Show S01E02 1080p',
        files: [{ index: 0, name: 'Show S01E02 1080p.mkv' }], ...TORRENT,
      }] }), 'application/json');
    }
    // No stream: the state under test is "playing but not advancing", which the
    // page builds on the media element (see STALL below). A missing manifest
    // only makes hls.js retry; it never touches the overlay.
    if (url.pathname.startsWith('/hls/') || url.pathname.startsWith('/stream/') ||
        url.pathname.startsWith('/markers') || url.pathname.startsWith('/thumb/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not in this harness');
    }
    const map = {
      '/static/liveplay/player-ui.js': path.join(DIST, 'player-ui.js'),
      '/static/liveplay/player-ui.css': path.join(DIST, 'player-ui.css'),
    };
    const file = map[url.pathname];
    if (!file) { res.writeHead(404); return res.end('nope'); }
    fs.readFile(file, (err, body) => {
      if (err) { res.writeHead(404); return res.end('missing'); }
      send(body, TYPES[path.extname(file)] || 'text/plain');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/* A media element that is playing and does not advance: that is exactly the
   engine's "waiting for data" condition (`tickWaiting`: paused false, position
   frozen for WAIT_MS). No decoder, no torrent, no ffmpeg. */
const STALL = `(() => {
  const v = document.querySelector('video');
  const fixed = (name, value) => Object.defineProperty(v, name, {
    configurable: true, get: () => value, set: () => {},
  });
  fixed('paused', false);
  fixed('ended', false);
  fixed('readyState', 2);
  fixed('currentTime', 12);
  fixed('duration', 1420);
  return { paused: v.paused, currentTime: v.currentTime, readyState: v.readyState };
})()`;

/* Count every visually rendered percentage token under the player root, with
   the text and owner of each one. `hidden`/`display:none` ancestors are
   skipped by the box test (a zero rect is not on screen), and so is anything
   outside the viewport. Two consecutive samples are taken by the caller so a
   stale first paint cannot pass as the settled one. */
const MEASURE = `(() => {
  const root = document.querySelector('.lp-root');
  const ring = document.getElementById('seek-ring');
  const ringLabel = root.querySelector('.seek-ring-label');
  const pill = document.getElementById('pl-waiting');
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
    while ((m = re.exec(text))) {
      tokens.push({
        token: m[0].replace(/\\s+/g, ''),
        owner: el.id || el.className || el.tagName,
        text: text.trim(),
        at: { x: Math.round(r.left), y: Math.round(r.top) },
      });
    }
  }
  const box = (el) => { const r = el.getBoundingClientRect();
    return { left: Math.round(r.left), top: Math.round(r.top),
      width: Math.round(r.width), height: Math.round(r.height) }; };
  return {
    tokens,
    count: tokens.length,
    waiting: document.getElementById('player').classList.contains('is-waiting'),
    ring: { hidden: ring.hidden, display: getComputedStyle(ring).display,
      unknown: ring.classList.contains('is-unknown'), box: box(ring) },
    ringLabel: ringLabel.textContent,
    pill: { hidden: pill.hidden, display: getComputedStyle(pill).display,
      box: box(pill) },
    pillText: pill.textContent,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  };
})()`;

const fails = [];
function check(name, ok, info) {
  if (!ok) fails.push({ name, info });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(info)));
}

(async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    protocolTimeout: 30000,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars',
      '--mute-audio', '--autoplay-policy=no-user-gesture-required'],
  });

  try {
    for (const vp of VIEWPORTS) {
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', (err) => errors.push(String(err && err.message)));
      await page.setViewport({ width: vp.width, height: vp.height });
      await page.goto(base + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForFunction('window.__ready === true && !!document.querySelector(".lp-root #seek-ring")',
        { timeout: 20000 });
      // Freeze the media element before the engine's first tick can call play().
      await page.evaluate(STALL);
      await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' });

      // The engine's own clock: 4 s of frozen picture, then the overlay.
      await page.waitForFunction(
        'document.querySelector(".lp-root #player").classList.contains("is-waiting") && ' +
        '!document.getElementById("pl-waiting").hidden',
        { timeout: 20000, polling: 250 }).catch(async (err) => {
        const state = await page.evaluate(() => ({
          root: document.querySelector('#player').className,
          pill: document.getElementById('pl-waiting').hidden,
          ring: document.getElementById('seek-ring').hidden,
          label: document.querySelector('.seek-ring-label').textContent,
          paused: document.querySelector('video').paused,
          ct: document.querySelector('video').currentTime,
        }));
        console.log('STATE AT FAILURE ' + JSON.stringify(state));
        throw err;
      });
      const appearedAt = Date.now();
      // Two more ticks (poll 2 s + tick 1 s) so the text is re-rendered from a
      // second /api/torrents answer, never the first paint.
      await new Promise((r) => setTimeout(r, 3200));

      const first = await page.evaluate(MEASURE);
      await new Promise((r) => setTimeout(r, 1100));
      const m = await page.evaluate(MEASURE);
      const settledMs = Date.now() - appearedAt;

      console.log(`\n--- ${vp.name} (viewport ${vp.width}x${vp.height}, ${settledMs} ms after the overlay)`);
      console.log('ring  ' + JSON.stringify(m.ring) + '  label ' + JSON.stringify(m.ringLabel));
      console.log('pill  ' + JSON.stringify(m.pill) + '  text ' + JSON.stringify(m.pillText));
      console.log('tokens ' + JSON.stringify(m.tokens));
      console.log('same text across two samples: ' +
        JSON.stringify(first.ringLabel === m.ringLabel && first.pillText === m.pillText));
      if (errors.length) console.log('page errors: ' + JSON.stringify(errors.slice(0, 3)));

      check(`${vp.name}: the real is-waiting state is up`,
        m.waiting && m.pill.hidden === false && m.pill.display !== 'none' &&
        m.ring.hidden === false && m.ring.display !== 'none' &&
        m.ring.box.width > 0 && m.pill.box.width > 0, m);
      check(`${vp.name}: a number was rendered at all`,
        /\d/.test(m.ringLabel), { ringLabel: m.ringLabel });
      check(`${vp.name}: exactly ONE visible percentage token (before the fix: 2)`,
        m.count === 1, { count: m.count, tokens: m.tokens });
      check(`${vp.name}: that token is the ring's`,
        m.tokens.length === 1 && /seek-ring-label/.test(m.tokens[0].owner),
        { tokens: m.tokens });
      check(`${vp.name}: the ring reads "42,0%"`,
        m.ringLabel === '42,0%', { ringLabel: m.ringLabel });
      check(`${vp.name}: the pill carries peers and rate, and no percentage`,
        /7 peers/.test(m.pillText) && /1,2 MB\/s/.test(m.pillText) && !/%/.test(m.pillText),
        { pillText: m.pillText });
      check(`${vp.name}: the two samples agree (settled text, not a transition)`,
        first.ringLabel === m.ringLabel && first.pillText === m.pillText,
        { first, second: { ringLabel: m.ringLabel, pillText: m.pillText } });
      check(`${vp.name}: no page errors`, errors.length === 0, errors.slice(0, 3));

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
  console.log('\nWAITING ONCE: PASS (one percentage, in the ring, every viewport)');
})().catch((err) => {
  console.error('harness error:', (err && err.stack) || err);
  process.exit(1);
});
