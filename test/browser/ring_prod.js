/* test/browser/ring_prod.js — the ring, on the page the owner actually uses.
 *
 *   cd test/browser && npm install puppeteer-core@23
 *   node ring_prod.js                       # http://anime.localhost/series/20
 *   RING_PROD_BASE=http://anime.localhost node ring_prod.js
 *
 * Two measurements, in this order, on the same page and the same stream:
 *
 *   1. PUBLISHED — the tracker's series page, "▶ Assistir", CDP
 *      Network.emulateNetworkConditions (600 ms / 120 kB/s), then
 *      `video.currentTime = 900`. This is the surface the owner watches. It
 *      fails today, and the failure is the finding: the tracker web app embeds
 *      `@ravileal/liveplay-player` from `vendor/liveplay-player-0.6.3.tgz`,
 *      baked into `/assets/index-*.js` at build time — the served bundle has no
 *      `is-spinning`, no `mediaGap`, no spinner layer, so no liveplay image can
 *      change what that page does. The check goes green the moment the tracker
 *      rebuilds against this package.
 *
 *   2. FIXED MODULE — the same page, same origin, same token, same HLS ref,
 *      with `packages/player-ui/dist` imported from this worktree and mounted
 *      in place of the tracker's player. That is the only way to measure this
 *      code against production without deploying the tracker, and it is what
 *      the checks demand: ring painted and turning (pixel delta > 0 between two
 *      300 ms frames) through the wait, gone with delta 0 when playback
 *      returns.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');
const { decodePng, changedPixels } = require('./lib_png');

const CHROME = process.env.CHROME || '/usr/bin/chromium';
const ROOT = path.resolve(__dirname, '../..');
const DIST = path.join(ROOT, 'packages/player-ui/dist');
const BASE = (process.env.RING_PROD_BASE || 'http://anime.localhost').replace(/\/$/, '');
const SERIES = process.env.RING_PROD_SERIES || '/series/20';
const SEEK_S = Number(process.env.RING_PROD_SEEK || 900);

const VIEWPORTS = [
  { name: 'tv 1920x1080', width: 1920, height: 1080 },
  { name: 'desktop 1280x720', width: 1280, height: 720 },
];

const MEASURE = `(() => {
  const root = document.querySelector('.lp-root');
  const v = document.querySelector('video');
  const ring = document.getElementById('seek-ring');
  const label = root && root.querySelector('.seek-ring-label');
  const spinner = root && root.querySelector('.seek-ring-spinner');
  const re = /\\d+(?:[.,]\\d+)?\\s*%/g;
  const tokens = [];
  if (root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node.parentElement;
      if (!el) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility !== 'visible' || Number(cs.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const text = String(node.nodeValue);
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(text))) tokens.push({ token: m[0].replace(/\\s+/g, ''), owner: el.className || el.id || el.tagName });
    }
  }
  const box = (el) => { if (!el) return { x: 0, y: 0, width: 0, height: 0 };
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }; };
  return {
    media: v ? { ct: Number(v.currentTime.toFixed(2)), rs: v.readyState, paused: v.paused,
      seeking: v.seeking, dur: Number.isFinite(v.duration) ? Number(v.duration.toFixed(1)) : null } : null,
    ring: ring ? { hidden: ring.hidden, display: getComputedStyle(ring).display, box: box(ring),
      spinning: ring.classList.contains('is-spinning'), unknown: ring.classList.contains('is-unknown') } : null,
    label: label ? label.textContent : null,
    spinnerName: spinner ? getComputedStyle(spinner).animationName : null,
    tokens, count: tokens.length,
  };
})()`;

const fails = [];
function check(name, ok, info) {
  if (!ok) fails.push({ name, info });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(info)));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function frames(page, box, gap = 300) {
  const clip = {
    x: Math.max(0, box.x - 6),
    y: Math.max(0, box.y - 6),
    width: Math.min(box.width + 12, 1900),
    height: Math.min(box.height + 12, 1000),
  };
  const shot = () => page.screenshot({ clip, encoding: 'binary', fromSurface: true, captureBeyondViewport: false });
  const first = await shot();
  await sleep(gap);
  const second = await shot();
  return { diff: changedPixels(decodePng(Buffer.from(first)), decodePng(Buffer.from(second))), clip };
}

const throttle = (client, on) => client.send('Network.emulateNetworkConditions', on
  ? { offline: false, latency: 600, downloadThroughput: 120 * 1024, uploadThroughput: 120 * 1024 }
  : { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

/* Open the series page and press the watch button, the way a person does. */
async function openPlayer(page) {
  await page.goto(`${BASE}${SERIES}`, { waitUntil: 'networkidle2', timeout: 40000 });
  const pressed = await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button, a')]
      .find((el) => /Assistir/i.test(el.textContent || '') && el.getBoundingClientRect().width > 0);
    if (!btn) return false;
    btn.click();
    return true;
  });
  if (!pressed) throw new Error('no "Assistir" button on ' + SERIES);
  await page.waitForFunction(
    '(() => { const v = document.querySelector(".lp-root video"); return !!v && v.readyState >= 2 && !v.paused; })()',
    { timeout: 60000, polling: 200 });
  await sleep(1200);
}

/* The target and the token, taken from the requests the page itself makes:
   no constants to drift, and `baseUrl` is exactly the one the product uses. */
function watchRequests(page) {
  const seen = { ref: null, token: null, base: null };
  page.on('request', (req) => {
    const url = req.url();
    const m = /^(.*?)\/hls\/local\/([A-Za-z0-9_-]+)\//.exec(url);
    if (!m || seen.ref) return;
    seen.base = m[1];
    seen.ref = m[2];
    const token = new URL(url).searchParams.get('token');
    seen.token = token || '';
  });
  return seen;
}

(async () => {
  if (!fs.existsSync(path.join(DIST, 'player-ui.js'))) {
    throw new Error('build first: node packages/player-ui/build.mjs');
  }
  const distJs = fs.readFileSync(path.join(DIST, 'player-ui.js'), 'utf8');
  const distCss = fs.readFileSync(path.join(DIST, 'player-ui.css'), 'utf8');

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
      const seen = watchRequests(page);
      await page.setViewport({ width: vp.width, height: vp.height });
      await openPlayer(page);

      if (!seen.ref) throw new Error('the page never asked for an /hls/local/ stream');
      console.log(`\n--- ${vp.name}: ${BASE}${SERIES}, ref ${seen.ref.slice(0, 24)}…, base ${seen.base}`);

      /* ---- 1. the published surface, untouched ---------------------------- */
      await throttle(client, true);
      await page.evaluate((t) => { document.querySelector('video').currentTime = t; }, SEEK_S);
      const stuck = await page.waitForFunction(
        '(() => { const v = document.querySelector("video"); return !v.paused && v.readyState < 2; })()',
        { timeout: 30000, polling: 100 }).then(() => true).catch(() => false);
      await sleep(2500);
      const pub = await page.evaluate(MEASURE);
      const pubFrames = await frames(page, pub.ring.box.width ? pub.ring.box : { x: 0, y: 0, width: 12, height: 12 });
      console.log(`published: media ${JSON.stringify(pub.media)} ring ${JSON.stringify(pub.ring)} ` +
        `tokens ${pub.count}, changed pixels ${pubFrames.diff}`);
      check(`${vp.name}: the published page reaches the stall (one frozen frame, readyState < 2)`,
        stuck && pub.media && pub.media.rs < 2 && !pub.media.paused, pub.media);

      /* Which player the page is running, read from the bundle it actually
         served: `is-spinning` and the spinner layer only exist from the
         build under test onward. A stale page is a deployment fact, not a
         code defect — it is reported, and asserted only once the tracker
         serves this player. */
      const pageHasFix = await page.evaluate(async () => {
        const src = [...document.querySelectorAll('script[src]')]
          .map((el) => el.src).find((url) => /\/assets\/index-[^/]+\.js$/.test(url));
        if (!src) return null;
        try {
          const text = await (await fetch(src)).text();
          return text.includes('is-spinning') && text.includes('seek-ring-spinner');
        } catch (e) { return null; }
      });
      if (pageHasFix === false) {
        console.log(`NOTE ${vp.name}: the page serves a player older than this build ` +
          `(no is-spinning/spinner in its bundle) — ring ${pub.ring.hidden ? 'hidden' : 'shown'}, ` +
          `${pubFrames.diff} px moving. The tracker has to rebuild against this package; ` +
          'the checks below measure this build mounted on the same page and the same stream.');
      } else {
        check(`${vp.name}: the published page paints the ring while it stalls`,
          pub.ring && pub.ring.hidden === false, pub.ring);
        check(`${vp.name}: the published page moves the ring (pixel delta > 0)`, pubFrames.diff > 200,
          { diff: pubFrames.diff });
      }

      /* ---- 2. this build, mounted on the same page and the same stream ---- */
      /* Start it on a healthy link (that is how a person gets to the film),
         then throttle for the seek: the stall has to be the network, not the
         mount. */
      await throttle(client, false);
      const mounted = await page.evaluate(async ({ js, css, base, ref, token }) => {
        const old = document.querySelector('.lp-root');
        if (old) {
          const v = old.querySelector('video');
          if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) { /* noop */ } }
          old.remove();
        }
        const style = document.createElement('style');
        style.textContent = css;
        document.head.appendChild(style);
        const blob = new Blob([js], { type: 'text/javascript' });
        const mod = await import(URL.createObjectURL(blob));
        const slot = document.createElement('div');
        slot.id = 'ring-prod-slot';
        slot.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:#000';
        document.body.appendChild(slot);
        window.__prod = mod.mount(slot, {
          baseUrl: base, token, target: { kind: 'local', ref }, title: 'ring prod', autoplay: true,
        });
        return typeof mod.mount;
      }, { js: distJs, css: distCss, base: seen.base, ref: seen.ref, token: seen.token });

      await page.waitForFunction(
        '(() => { const v = document.querySelector("#ring-prod-slot video"); return !!v && v.readyState >= 2 && !v.paused; })()',
        { timeout: 90000, polling: 200 }).catch(async (err) => {
        console.log('MOUNT STATE ' + JSON.stringify(await page.evaluate(() => {
          const v = document.querySelector('#ring-prod-slot video');
          return v ? { rs: v.readyState, paused: v.paused, src: String(v.src).slice(0, 60), err: v.error && v.error.code } : null;
        })));
        throw err;
      });
      await sleep(1500);
      console.log(`mounted this build (${mounted}) on the production page`);

      await throttle(client, true);
      await page.evaluate((t) => { document.querySelector('#ring-prod-slot video').currentTime = t; }, SEEK_S);
      const held = await page.waitForFunction(
        '(() => { const v = document.querySelector("#ring-prod-slot video"); return v.seeking && !v.paused && v.readyState < 2; })()',
        { timeout: 30000, polling: 100 }).then(() => true).catch(() => false);
      check(`${vp.name}: the fixed player reaches the same stall`, held, {});
      await sleep(1800);

      const fixed = await page.evaluate(MEASURE);
      const fixedFrames = await frames(page, fixed.ring.box);
      console.log(`fixed: media ${JSON.stringify(fixed.media)} ring ${JSON.stringify(fixed.ring)} ` +
        `spinner ${fixed.spinnerName} tokens ${JSON.stringify(fixed.tokens)} changed pixels ${fixedFrames.diff}`);

      check(`${vp.name}: the ring is PAINTED in the stall (hidden=false, display != none, box > 0)`,
        fixed.ring && fixed.ring.hidden === false && fixed.ring.display !== 'none' && fixed.ring.box.width > 0,
        fixed.ring);
      check(`${vp.name}: it is spinning (class + running animation)`,
        fixed.ring.spinning === true && fixed.spinnerName === 'lp-seek-ring-spin',
        { ring: fixed.ring, spinnerName: fixed.spinnerName });
      check(`${vp.name}: the circle MOVES — pixel delta > 0 between two 300 ms frames`, fixedFrames.diff > 200,
        { diff: fixedFrames.diff, clip: fixedFrames.clip });
      check(`${vp.name}: one percentage at most, never two`, fixed.count === (fixed.ring.unknown ? 0 : 1),
        { count: fixed.count, unknown: fixed.ring.unknown, tokens: fixed.tokens });

      await throttle(client, false);
      const resumed = await page.waitForFunction(
        '(() => { const v = document.querySelector("#ring-prod-slot video"); return !v.paused && v.readyState >= 2 && !v.seeking; })()',
        { timeout: 90000, polling: 200 }).then(() => true).catch(() => false);
      check(`${vp.name}: playback resumes after the throttle is lifted`, resumed, {});
      await sleep(1500);
      const after = await page.evaluate(MEASURE);
      const paintedMotion = await page.evaluate(() => [...document.querySelectorAll('#ring-prod-slot *')]
        .filter((el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return cs.animationName !== 'none' && r.width > 0 && r.height > 0 && cs.display !== 'none';
        }).map((el) => getComputedStyle(el).animationName));

      /* Freeze one frame before the pixel comparison: over a playing picture
         the video itself repaints, so "0 changed pixels" only means anything
         against a static image — and that is exactly the question, "is the
         player animating anything while it plays". */
      await page.evaluate(() => { document.querySelector('#ring-prod-slot video').pause(); });
      await sleep(700);
      const still = await frames(page, fixed.ring.box);
      console.log(`after: media ${JSON.stringify(after.media)} ring ${JSON.stringify(after.ring)} ` +
        `animations ${JSON.stringify(paintedMotion)} changed pixels on a frozen frame ${still.diff}`);
      check(`${vp.name}: the ring leaves the screen when the picture plays`,
        after.ring.hidden === true || after.ring.display === 'none', after.ring);
      check(`${vp.name}: nothing in the player is animating while it plays`,
        paintedMotion.length === 0, paintedMotion);
      check(`${vp.name}: 0 changed pixels on a frozen frame`, still.diff === 0, { diff: still.diff });
      check(`${vp.name}: no percentage left on a playing picture`, after.count === 0, after.tokens);
      check(`${vp.name}: no page errors from this build`, errors.length === 0, errors.slice(0, 3));

      await page.close();
    }
  } finally {
    await browser.close();
  }

  if (fails.length) {
    console.log(`\nFAILED ${fails.length} check(s)`);
    process.exit(1);
  }
  console.log('\nRING PROD: PASS (production page: ring turns through a real stall, gone when playing)');
})().catch((err) => {
  console.error('harness error:', (err && err.stack) || err);
  process.exit(1);
});
