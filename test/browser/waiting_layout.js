/* test/browser/waiting_layout.js — the "aguardando dados" pill against the
 * loading ring, measured in a real browser.
 *
 *   cd test/browser && npm install puppeteer-core@23
 *   node waiting_layout.js
 *
 * The bug this pins: with a torrent in the middle of the download the overlay
 * text ("Aguardando dados… 42,0% · 7 peers") and the download ring are two
 * nodes centred on the same point — the pill paints over the circle it is
 * explaining. The rule is geometric, so the check is geometric:
 *
 *   - the pill's top edge sits at least 4 px BELOW the ring's bottom edge;
 *   - nothing overlaps (vertical intersection height 0);
 *   - `elementFromPoint` in the middle of the ring returns the ring, and in
 *     the middle of the pill returns the pill (hover-only hacks never get to
 *     win the layer);
 *   - the pill is still drawn (a box with width/height and opacity 1) — it is
 *     not allowed to fix the overlap by hiding.
 *
 * The player is the real bundle mounted through `mount()`, but no stream is
 * opened: the engine's own two states are built by hand on the mounted tree
 * (see the frontend-browser-validation skill, "não precisa de vídeo tocando"),
 * and the label text comes from the real pure function `waitingLabel()`.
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
  // The ring is 108 px under 760 px; the pill has to follow it there too.
  { name: 'phone 390x844', width: 390, height: 844 },
];

const TORRENT = { percentDone: 0.42, peersConnected: 7, status: 4, rateDownload: 1200000 };

const PAGE = `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>waiting layout</title>
<link rel="stylesheet" href="/static/liveplay/player-ui.css">
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}
#slot{position:fixed;inset:0}
.lp-root{height:100%}
#player{height:100%}
</style></head>
<body><div id="slot"></div>
<script type="module">
import { mount } from '/static/liveplay/player-ui.js';
import { waitingLabel } from '/src/waiting.js';
const player = mount(document.getElementById('slot'), {
  baseUrl: '', token: '', target: { kind: 'torrent', hash: 'a'.repeat(40), index: 0 },
  title: 'Show S01E02 1080p.mkv',
});
window.__lp = player;
window.__waitingLabel = waitingLabel;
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
    // No stream here: the layout under test never touches the bytes.
    if (url.pathname.startsWith('/hls/') || url.pathname.startsWith('/stream/') ||
        url.pathname.startsWith('/markers') || url.pathname.startsWith('/thumb/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not in this harness');
    }
    const map = {
      '/static/liveplay/player-ui.js': path.join(DIST, 'player-ui.js'),
      '/static/liveplay/player-ui.css': path.join(DIST, 'player-ui.css'),
      '/src/waiting.js': path.join(SRC, 'waiting.js'),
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

const fails = [];
function check(name, ok, info) {
  if (!ok) fails.push({ name, info });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(info)));
}
const r1 = (n) => Math.round(n * 10) / 10;

/* Everything the assertion needs, read in ONE evaluate so the numbers come
   from the same layout pass: both boxes, the two z-index values, the DOM
   order, the crossing point hit-test and the pill's own visibility. */
const MEASURE = `(() => {
  const root = document.querySelector('.lp-root #player');
  const ring = document.getElementById('seek-ring');
  const center = document.getElementById('pl-center');
  const label = root.querySelector('.seek-ring-label');
  const pill = document.getElementById('pl-waiting');

  // The engine's "waiting with an active torrent" state, node by node:
  // showWaiting() (engine.js) + setLoading(true, label) (chrome.js).
  root.classList.add('is-waiting');
  center.classList.add('seek-ring-on');
  ring.hidden = false;
  ring.classList.remove('is-out', 'is-unknown');
  label.textContent = '42,0%';
  pill.textContent = window.__waitingLabel({ percentDone: 0.42, peers: 7, rate: 1200000, status: 4 });
  pill.hidden = false;

  // Every visually rendered percentage token, counted after the state is on.
  const pctTokens = [];
  const re = /[0-9]+(?:[.,][0-9]+)? *%/g;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement;
    if (!el) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility !== 'visible' || Number(cs.opacity) === 0) continue;
    const box0 = el.getBoundingClientRect();
    if (!box0.width || !box0.height) continue;
    const found = String(n.nodeValue).match(re) || [];
    for (const t of found) pctTokens.push({ token: t, owner: el.className || el.id || el.tagName });
  }

  const box = (el) => { const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
  const rb = box(ring), pb = box(pill);
  const z = (el) => getComputedStyle(el).zIndex;
  const order = Array.from(document.querySelector('.pl-stage').children);

  // overlap of the two boxes, in px of height and width
  const ovX = Math.max(0, Math.min(rb.right, pb.right) - Math.max(rb.left, pb.left));
  const ovY = Math.max(0, Math.min(rb.bottom, pb.bottom) - Math.max(rb.top, pb.top));
  const cross = { x: Math.round((Math.max(rb.left, pb.left) + Math.min(rb.right, pb.right)) / 2),
                  y: Math.round((Math.max(rb.top, pb.top) + Math.min(rb.bottom, pb.bottom)) / 2) };
  const owner = (el) => !el ? 'none'
    : ring.contains(el) || el === ring ? 'ring'
    : pill.contains(el) || el === pill ? 'waiting'
    : (el.id || el.className || el.tagName);

  // Both layers are pointer-events:none by design (they must never eat a tap),
  // and elementFromPoint skips those — so the hit test turns them on for the
  // duration of the read and puts them back.
  const ringPE = ring.style.pointerEvents, pillPE = pill.style.pointerEvents;
  ring.style.pointerEvents = 'auto'; pill.style.pointerEvents = 'auto';
  const atCross = owner(document.elementFromPoint(cross.x, cross.y));
  const atRingCenter = owner(document.elementFromPoint(
    Math.round((rb.left + rb.right) / 2), Math.round((rb.top + rb.bottom) / 2)));
  const atPillCenter = owner(document.elementFromPoint(
    Math.round((pb.left + pb.right) / 2), Math.round((pb.top + pb.bottom) / 2)));
  ring.style.pointerEvents = ringPE; pill.style.pointerEvents = pillPE;

  const stage = document.querySelector('.pl-stage').getBoundingClientRect();
  const bar = document.querySelector('.pl-bottom').getBoundingClientRect();

  return {
    ring: rb, pill: pb, zRing: z(ring), zPill: z(pill),
    domOrder: order.map((el) => el.id || el.className),
    zCenter: z(center), overlap: { x: ovX, y: ovY }, cross,
    atCross, atRingCenter, atPillCenter,
    gap: pb.top - rb.bottom,
    text: pill.textContent, ringLabel: label.textContent, tokens: pctTokens,
    pillHidden: pill.hidden, pillDisplay: getComputedStyle(pill).display,
    pillOpacity: Number(getComputedStyle(pill).opacity),
    stage: { top: stage.top, bottom: stage.bottom, left: stage.left, right: stage.right },
    bar: { top: bar.top },
    scrollH: document.documentElement.scrollHeight, innerH: window.innerHeight,
  };
})()`;

(async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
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
      // The engine paints its name from /api/torrents a moment later; the
      // measurement does not depend on it, but the tree must be settled.
      await new Promise((r) => setTimeout(r, 600));
      // Measure the settled state, never a transition.
      await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' });

      const m = await page.evaluate(MEASURE);
      console.log(`\n--- ${vp.name} (viewport ${vp.width}x${vp.height})`);
      console.log('ring   ' + JSON.stringify({ ...m.ring, z: m.zRing }));
      console.log('pill   ' + JSON.stringify({ ...m.pill, z: m.zPill }));
      console.log(`computed: z(ring)=${m.zRing} z(pill)=${m.zPill} z(.pl-center)=${m.zCenter} ` +
        `dom=${JSON.stringify(m.domOrder)}`);
      console.log(`overlap ${JSON.stringify(m.overlap)}  gap(pill.top - ring.bottom)=${r1(m.gap)}`);
      console.log(`elementFromPoint cross(${m.cross.x},${m.cross.y}) -> ${m.atCross}; ` +
        `ring centre -> ${m.atRingCenter}; pill centre -> ${m.atPillCenter}`);
      console.log(`pill text ${JSON.stringify(m.text)} / ring label ${JSON.stringify(m.ringLabel)}; ` +
        `hidden=${m.pillHidden} display=${m.pillDisplay} opacity=${m.pillOpacity}`);
      if (errors.length) console.log('page errors: ' + JSON.stringify(errors.slice(0, 3)));

      /* The contract: the pill sits BELOW the circle, with air. */
      check(`${vp.name}: pill top is at least 4 px below the ring bottom (gap >= 4)`,
        m.gap >= 4, { gap: r1(m.gap), ringBottom: m.ring.bottom, pillTop: m.pill.top });
      check(`${vp.name}: the two boxes do not overlap`,
        m.overlap.y === 0, { overlap: m.overlap, ring: m.ring, pill: m.pill });
      check(`${vp.name}: the loading ring owns its own centre (elementFromPoint)`,
        m.atRingCenter === 'ring', { at: m.atRingCenter, cross: m.cross });
      check(`${vp.name}: the pill owns its own centre (elementFromPoint)`,
        m.atPillCenter === 'waiting', { at: m.atPillCenter });
      check(`${vp.name}: the pill is still drawn below the ring`,
        m.pillHidden === false && m.pillDisplay !== 'none' && m.pillOpacity === 1 &&
        m.pill.width > 80 && m.pill.height >= 30,
        { hidden: m.pillHidden, display: m.pillDisplay, opacity: m.pillOpacity,
          w: m.pill.width, h: m.pill.height });
      check(`${vp.name}: the pill stays inside the stage and above the bottom bar`,
        m.pill.top >= m.stage.top && m.pill.bottom <= m.stage.bottom &&
        m.pill.left >= m.stage.left && m.pill.right <= m.stage.right &&
        m.pill.bottom <= m.bar.top,
        { pill: m.pill, stage: m.stage, bar: m.bar });
      /* The number is the ring's alone now: the pill below it carries peers and
         speed. Every visible percentage token in the player is counted, so a
         second one cannot come back without failing here. */
      check(`${vp.name}: the ring is the only percentage on screen`,
        (m.tokens || []).length === 1 && m.ringLabel === '42,0%', { tokens: m.tokens, ringLabel: m.ringLabel });
      check(`${vp.name}: the pill carries peers and speed, no percentage`,
        /7 peers/.test(m.text) && /1,2 MB\/s/.test(m.text) && !/%/.test(m.text), { text: m.text });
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
  console.log('\nWAITING LAYOUT: PASS (pill below the ring, every viewport)');
})().catch((err) => {
  console.error('harness error:', (err && err.stack) || err);
  process.exit(1);
});
