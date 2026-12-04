/* test/browser/ringspin.js — the loading ring, measured in pixels.
 *
 *   cd test/browser && npm install puppeteer-core@23
 *   node ringspin.js
 *
 * The owner's request: "ao estar carregando alguma parte (...) devemos mostrar
 * uma animacao de carregando com o circulo do meio girando. Se possivel, mostrar
 * o percentual com o circulo do meio indicando o progresso."
 *
 * Why pixel deltas and not `animation-name`: a computed style says what the CSS
 * declares, not what the screen does — a rule that never wins, a layer that a
 * later rule covers or an animation paused by a reduced-motion block all still
 * report a name. Two screenshots 300 ms apart, decoded and compared inside the
 * ring's own box, answer the only question the user asked: does the circle
 * move? The same measurement is taken with the film playing, where the answer
 * must be zero.
 *
 * Both viewports the player ships to: 1920x1080 (TV) and 1280x720.
 *
 * The states are the real ones, built on the media element (no decoder, no
 * torrent, no ffmpeg): a picture that is playing but frozen for 4 s is the
 * engine's "waiting for data"; the same element with the position advancing is
 * playback. The torrent is a mocked /api/torrents, 42 %, 7 peers, 1.2 MB/s.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const puppeteer = require('puppeteer-core');

const CHROME = process.env.CHROME || '/usr/bin/chromium';
const ROOT = path.resolve(__dirname, '../..');
const DIST = path.join(ROOT, 'packages/player-ui/dist');

const VIEWPORTS = [
  { name: 'tv 1920x1080', width: 1920, height: 1080 },
  { name: 'desktop 1280x720', width: 1280, height: 720 },
];

const KNOWN = { percentDone: 0.42, peersConnected: 7, status: 4, rateDownload: 1200000 };
const UNKNOWN = { peersConnected: 7, status: 4, rateDownload: 1200000 };

const PAGE = `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>ring spin</title>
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
      const entry = KNOWN.percentDone === undefined ? UNKNOWN : KNOWN;
      return send(JSON.stringify({ torrents: [{
        hash: 'a'.repeat(40), hashString: 'a'.repeat(40), name: 'Show S01E02 1080p',
        files: [{ index: 0, name: 'Show S01E02 1080p.mkv' }], ...entry,
      }] }), 'application/json');
    }
    if (url.pathname.startsWith('/hls/') || url.pathname.startsWith('/stream/') ||
        url.pathname.startsWith('/markers') || url.pathname.startsWith('/thumb/') ||
        url.pathname.startsWith('/subtitles')) {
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

/* A media element that says what the state under test needs: `frozen` is a
   playing picture whose clock does not move (the 4 s that turn the overlay
   on); `advance` lets the clock run, which is playback and must stop the ring. */
function setMedia(mode) {
  const v = document.querySelector('video');
  const t0 = performance.now();
  const fixed = (name, value) => Object.defineProperty(v, name, {
    configurable: true, get: () => value, set: () => {},
  });
  fixed('paused', false);
  fixed('ended', false);
  fixed('readyState', 2);
  fixed('duration', 1420);
  Object.defineProperty(v, 'currentTime', {
    configurable: true,
    get: () => (mode === 'advance' ? 12 + (performance.now() - t0) / 1000 : 12),
    set: () => {},
  });
  return { paused: v.paused, ct: v.currentTime, rs: v.readyState };
}

/* ---- PNG reader: only what Page.captureScreenshot emits (8-bit, filters
   0-4, no interlace). Enough to compare two frames pixel by pixel without
   adding a dependency to a repo whose gate has to run offline. */
function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png');
  let at = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  const idat = [];
  while (at < buffer.length) {
    const length = buffer.readUInt32BE(at);
    const type = buffer.toString('ascii', at + 4, at + 8);
    const data = buffer.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error('interlaced png is not supported');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + length;
  }
  if (bitDepth !== 8) throw new Error('bit depth ' + bitDepth + ' is not supported');
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels) throw new Error('colour type ' + colorType + ' is not supported');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const line = raw.subarray(src, src + stride);
    src += stride;
    const row = out.subarray(y * stride, (y + 1) * stride);
    const prior = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = prior ? prior[x] : 0;
      const upLeft = prior && x >= channels ? prior[x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      row[x] = value & 0xff;
    }
  }
  return { width, height, channels, data: out };
}

/* Pixels that differ between two frames of the same clip. A tiny per-channel
   tolerance absorbs the 8-bit rounding of the shadow, never a rotation: a
   turning arc moves whole strokes. */
function changedPixels(a, b, tolerance = 12) {
  if (a.width !== b.width || a.height !== b.height) throw new Error('frames differ in size');
  let count = 0;
  const ch = a.channels;
  for (let i = 0; i < a.data.length; i += ch) {
    if (Math.abs(a.data[i] - b.data[i]) > tolerance ||
        Math.abs(a.data[i + 1] - b.data[i + 1]) > tolerance ||
        Math.abs(a.data[i + 2] - b.data[i + 2]) > tolerance) count++;
  }
  return count;
}

/* The percentage, counted the way the 0.6.5 fix counts it: visible tokens
   inside the player, not nodes that exist. Two samples are taken by the
   caller so a stale paint cannot pass. */
const MEASURE = `(() => {
  const root = document.querySelector('.lp-root');
  const ring = document.getElementById('seek-ring');
  const ringLabel = root.querySelector('.seek-ring-label');
  const pill = document.getElementById('pl-waiting');
  const spinner = root.querySelector('.seek-ring-spinner');
  const spinArc = root.querySelector('.seek-ring-spin-arc');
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
      tokens.push({ token: m[0].replace(/\\s+/g, ''), owner: el.id || el.className || el.tagName });
    }
  }
  const box = (el) => { const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top),
      width: Math.round(r.width), height: Math.round(r.height) }; };
  return {
    tokens, count: tokens.length,
    waiting: document.getElementById('player').classList.contains('is-waiting'),
    ring: { hidden: ring.hidden, display: getComputedStyle(ring).display,
      spinning: ring.classList.contains('is-spinning'),
      unknown: ring.classList.contains('is-unknown'), box: box(ring) },
    ringLabel: ringLabel.textContent,
    pillText: pill.textContent,
    motion: {
      spinnerName: spinner ? getComputedStyle(spinner).animationName : null,
      spinnerPlay: spinner ? getComputedStyle(spinner).animationPlayState : null,
      arcName: spinArc ? getComputedStyle(spinArc).animationName : null,
    },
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
  const first = await page.screenshot({ clip, encoding: 'binary', fromSurface: true, captureBeyondViewport: false });
  await new Promise((resolve) => setTimeout(resolve, gap));
  const second = await page.screenshot({ clip, encoding: 'binary', fromSurface: true, captureBeyondViewport: false });
  const a = decodePng(Buffer.from(first));
  const b = decodePng(Buffer.from(second));
  return { diff: changedPixels(a, b), clip, size: `${a.width}x${a.height}` };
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

  const openPage = async (vp) => {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(String(err && err.message)));
    await page.setViewport({ width: vp.width, height: vp.height });
    await page.goto(base + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForFunction('window.__ready === true && !!document.querySelector(".lp-root #seek-ring")',
      { timeout: 20000 });
    return { page, errors };
  };

  try {
    for (const vp of VIEWPORTS) {
      /* ---- waiting for data: the ring must move, with one percentage. */
      const { page, errors } = await openPage(vp);
      await page.evaluate(setMedia, 'frozen');
      await page.waitForFunction(
        'document.querySelector(".lp-root #player").classList.contains("is-waiting") && ' +
        '!document.getElementById("seek-ring").hidden',
        { timeout: 20000, polling: 250 });
      // Two more engine ticks, so the number is the re-rendered one.
      await new Promise((resolve) => setTimeout(resolve, 2600));

      const m = await page.evaluate(MEASURE);
      const spin = await frames(page, m.ring.box);

      console.log(`\n--- ${vp.name} waiting (ring ${m.ring.box.width}px at ${m.ring.box.x},${m.ring.box.y}, clip ${spin.size})`);
      console.log('ring  ' + JSON.stringify(m.ring) + '  label ' + JSON.stringify(m.ringLabel));
      console.log('motion ' + JSON.stringify(m.motion) + '  tokens ' + JSON.stringify(m.tokens));
      console.log('changed pixels in 300 ms: ' + spin.diff);
      if (errors.length) console.log('page errors: ' + JSON.stringify(errors.slice(0, 3)));

      check(`${vp.name}: the waiting state is up and the ring is painted`,
        m.waiting && m.ring.hidden === false && m.ring.display !== 'none' && m.ring.box.width > 0, m.ring);
      check(`${vp.name}: the ring is in the spinning state`, m.ring.spinning === true, m.ring);
      check(`${vp.name}: the spinner is the running animation`,
        m.motion.spinnerName === 'lp-seek-ring-spin' && m.motion.spinnerPlay === 'running', m.motion);
      check(`${vp.name}: the circle MOVES — changed pixels > 0 (0 before the fix)`,
        spin.diff > 200, { diff: spin.diff, clip: spin.clip });
      check(`${vp.name}: exactly ONE visible percentage token`, m.count === 1, { count: m.count, tokens: m.tokens });
      check(`${vp.name}: the token is the ring's own label`,
        m.tokens.length === 1 && /seek-ring-label/.test(m.tokens[0].owner), m.tokens);
      check(`${vp.name}: the ring reads 42,0%`, m.ringLabel === '42,0%', m.ringLabel);
      check(`${vp.name}: the pill below says peers and speed, never a percentage`,
        /7 peers/.test(m.pillText) && !/%/.test(m.pillText), m.pillText);
      check(`${vp.name}: no page errors`, errors.length === 0, errors.slice(0, 3));

      /* ---- playing: the ring leaves and NOTHING keeps moving. */
      // Same element, clock let loose: the picture advances, the wait ends.
      await page.evaluate(setMedia, 'advance');
      await page.waitForFunction('document.getElementById("seek-ring").hidden === true',
        { timeout: 10000, polling: 150 }).catch(async (err) => {
        const state = await page.evaluate(() => ({
          hidden: document.getElementById('seek-ring').hidden,
          cls: document.getElementById('seek-ring').className,
          root: document.getElementById('player').className,
          ct: document.querySelector('video').currentTime,
          paused: document.querySelector('video').paused,
          rs: document.querySelector('video').readyState,
          videos: document.querySelectorAll('video').length,
          desc: String(!!Object.getOwnPropertyDescriptor(document.querySelector('video'), 'readyState')),
          hiddenDoc: document.hidden,
        }));
        console.log('STATE AT PLAYBACK FAILURE ' + JSON.stringify(state));
        throw err;
      });
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const playing = await page.evaluate(MEASURE);
      const still = await frames(page, m.ring.box);
      console.log(`playing: ring hidden ${playing.ring.hidden}, spinning ${playing.ring.spinning}, ` +
        `changed pixels in 300 ms: ${still.diff}`);
      check(`${vp.name}: playing hides the ring and stops the spin`,
        playing.ring.hidden === true && playing.ring.spinning === false, playing.ring);
      check(`${vp.name}: 0 changed pixels while the film plays`, still.diff === 0,
        { diff: still.diff, clip: still.clip });
      check(`${vp.name}: no percentage left on a playing picture`, playing.count === 0, playing.tokens);

      await page.close();

      /* ---- unknown progress: it turns, and paints no number at all. */
      const unknown = await browser.newPage();
      await unknown.setViewport({ width: vp.width, height: vp.height });
      await unknown.setRequestInterception(true);
      unknown.on('request', (req) => {
        if (req.url().indexOf('/api/torrents') < 0) return req.continue();
        const body = JSON.stringify({ torrents: [{
          hash: 'a'.repeat(40), hashString: 'a'.repeat(40), name: 'Show S01E02 1080p',
          files: [{ index: 0, name: 'Show S01E02 1080p.mkv' }], ...UNKNOWN,
        }] });
        req.respond({ status: 200, contentType: 'application/json', body });
      });
      await unknown.goto(base + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });
      await unknown.waitForFunction('window.__ready === true && !!document.querySelector(".lp-root #seek-ring")',
        { timeout: 20000 });
      await unknown.evaluate(setMedia, 'frozen');
      await unknown.waitForFunction(
        'document.querySelector(".lp-root #player").classList.contains("is-waiting") && ' +
        '!document.getElementById("seek-ring").hidden',
        { timeout: 20000, polling: 250 });
      await new Promise((resolve) => setTimeout(resolve, 2600));
      const u = await unknown.evaluate(MEASURE);
      const uSpin = await frames(unknown, u.ring.box);
      console.log(`\n--- ${vp.name} unknown: label ${JSON.stringify(u.ringLabel)}, ` +
        `unknown ${u.ring.unknown}, tokens ${u.count}, changed pixels ${uSpin.diff}`);
      check(`${vp.name}: unknown progress still turns`, u.ring.spinning === true && uSpin.diff > 200,
        { ring: u.ring, diff: uSpin.diff });
      check(`${vp.name}: unknown progress paints NO number and invents no value`,
        u.ring.unknown === true && u.ringLabel === '' && u.count === 0, { ring: u.ring, tokens: u.tokens });
      check(`${vp.name}: the progress arc is out when there is no value`,
        u.ring.unknown === true, u.ring);
      await unknown.close();
    }

    /* ---- reduced motion: the turn becomes a pulse, declared and computed. */
    const { page } = await openPage(VIEWPORTS[1]);
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await page.evaluate(setMedia, 'frozen');
    await page.waitForFunction(
      'document.querySelector(".lp-root #player").classList.contains("is-waiting") && ' +
      '!document.getElementById("seek-ring").hidden',
      { timeout: 20000, polling: 250 });
    await new Promise((resolve) => setTimeout(resolve, 2600));
    const rm = await page.evaluate(MEASURE);
    const rmFrames = await frames(page, rm.ring.box);
    console.log(`\n--- reduced motion: spinner ${rm.motion.spinnerName}, arc ${rm.motion.arcName}, ` +
      `changed pixels ${rmFrames.diff}`);
    check('reduced motion: the spin is off', rm.motion.spinnerName === 'none', rm.motion);
    check('reduced motion: the segment pulses instead',
      rm.motion.arcName === 'lp-seek-ring-breathe', rm.motion);
    check('reduced motion: the ring still shows it is alive',
      rmFrames.diff > 0 && rmFrames.diff < 40000, { diff: rmFrames.diff, clip: rmFrames.clip });
    check('reduced motion: the percentage is still there, once',
      rm.count === 1 && rm.ringLabel === '42,0%', { count: rm.count, label: rm.ringLabel });
    await page.close();
  } finally {
    await browser.close();
    server.close();
  }

  if (fails.length) {
    console.log(`\nFAILED ${fails.length} check(s)`);
    process.exit(1);
  }
  console.log('\nRING SPIN: PASS (it turns while loading, it stops while playing, one percentage, two viewports)');
})().catch((err) => {
  console.error('harness error:', (err && err.stack) || err);
  process.exit(1);
});
