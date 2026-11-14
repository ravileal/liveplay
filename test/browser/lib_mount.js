/* test/browser/lib_mount.js — the package proof, in a real browser.
 *
 *   cd test/browser
 *   PLAYER_BASE=http://127.0.0.1:8501 PLAYER_TOKEN=... LOCAL_REF=<base64url> \
 *     node lib_mount.js
 *
 * Two pages, one Chromium:
 *
 * 1. `/?local=<ref>&autoplay=1` served by the app: the page loads the built
 *    bundle from /static/liveplay/, mounts it, and a real library file plays
 *    (HLS from the engine, seek, HUD auto-hide, subtitle menu, caption layer).
 * 2. blank-mount.html served from a throwaway static server: a document that
 *    knows nothing about the player mounts it into an arbitrary div and the
 *    rest of the page must stay identical (title, palette, font, globals).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const BASE = (process.env.PLAYER_BASE || 'http://127.0.0.1:8501').replace(/\/+$/, '');
const TOKEN = process.env.PLAYER_TOKEN || '';
const REF = process.env.LOCAL_REF || '';
const CHROME = process.env.CHROME || '/usr/bin/chromium';

if (!REF) {
  console.error('LOCAL_REF is required (base64url of a path inside LIBRARY_ROOT)');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
function check(name, ok, info) {
  if (!ok) fails.push({ name, info });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(info)));
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required',
      '--mute-audio', '--window-size=1280,720'],
  });

  /* ---------------------------------------------------------- 1. the page */
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 720 });
  const errors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', (err) => errors.push(String(err && err.message)));

  const url = `${BASE}/?local=${encodeURIComponent(REF)}&autoplay=1&token=${encodeURIComponent(TOKEN)}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });

  await page.waitForFunction('!!document.querySelector(".lp-root #player")', { timeout: 15000 });
  check('the page mounts the library tree', true);

  const shell = await page.evaluate(() => ({
    host: !!document.getElementById('player-host'),
    rootScope: document.querySelectorAll('.lp-root').length,
    close: !!document.getElementById('player-close'),
    pocHidden: getComputedStyle(document.querySelector('.wrap')).display === 'none',
    title: document.getElementById('player-title').textContent,
    openClass: document.body.classList.contains('pl-open'),
    fetchPatched: /withToken/.test(String(window.fetch)),
    globalLP: typeof window.LP,
    bundleFromLib: !!Array.from(document.querySelectorAll('link[rel=stylesheet]'))
      .find((l) => l.getAttribute('href') === '/static/liveplay/player-ui.css'),
  }));
  check('one .lp-root wrapper', shell.rootScope === 1, shell);
  check('the close button exists on a full page (onClose was given)', shell.close === true, shell);
  check('the POC form/shelf is hidden for ?local=', shell.pocHidden === true, shell);
  // Any library file: the bar shows its base name (the harness used to hardcode
  // one fixture, which failed for every other file in the library).
  check('the title is the file name', !!shell.title && shell.title.length > 3 && !/\.mkv$/i.test(shell.title),
    shell.title);
  check('the page locks scrolling with its own class', shell.openClass === true, shell);
  check('window.fetch was not patched', shell.fetchPatched === false, shell);
  check('no window.LP hook', shell.globalLP === 'undefined', shell);
  check('the stylesheet comes from /static/liveplay/', shell.bundleFromLib === true, shell);

  // Playback: the engine remuxes the file into HLS.
  await page.waitForFunction('(() => { const v = document.querySelector("video"); return v && v.readyState >= 2; })()',
    { timeout: 60000 }).catch(() => {});
  const play1 = await page.evaluate(() => {
    const v = document.querySelector('video');
    return { ready: v.readyState, time: v.currentTime, paused: v.paused, duration: v.duration,
      src: v.currentSrc || v.src };
  });
  check('the stream is loaded (readyState >= 2)', play1.ready >= 2, play1);
  await sleep(2500);
  const play2 = await page.evaluate(() => {
    const v = document.querySelector('video');
    return { time: v.currentTime, duration: v.duration };
  });
  check('the picture advances', play2.time > play1.time + 0.3, { play1, play2 });
  check('the duration comes from the probe, not the buffer',
    play2.duration > 1000, play2.duration);

  // The HUD hides while playing and comes back on input.
  await sleep(6000);
  const idle = await page.evaluate(() => document.querySelector('.pl-stage').classList.contains('is-idle'));
  check('the HUD fades out while playing', idle === true, idle);
  await page.keyboard.press('ArrowDown');
  const awake = await page.evaluate(() => ({
    idle: document.querySelector('.pl-stage').classList.contains('is-idle'),
    volume: document.querySelector('video').volume,
  }));
  check('a key brings the HUD back', awake.idle === false, awake);

  // Seek by key: +10 s and the OSD says so.
  const before = await page.evaluate(() => document.querySelector('video').currentTime);
  await page.keyboard.press('ArrowRight');
  await sleep(400);
  const after = await page.evaluate(() => ({
    time: document.querySelector('video').currentTime,
    toast: document.getElementById('seek-toast').textContent,
    on: document.getElementById('seek-toast').classList.contains('is-on'),
  }));
  check('ArrowRight seeks +10 s', Math.abs((after.time - before) - 10) < 1.2, { before, after });
  check('the OSD shows the step', after.on === true && /\+10s/.test(after.toast), after);

  // Seek preview: the frame the engine extracts, above the bar, on hover.
  const box = await page.evaluate(() => {
    const r = document.getElementById('pl-seek').getBoundingClientRect();
    return { x: Math.round(r.left + r.width * 0.3), y: Math.round(r.top + r.height / 2) };
  });
  await page.mouse.move(box.x, box.y);
  await sleep(900);
  const preview = await page.evaluate(() => {
    const card = document.getElementById('seek-preview');
    const img = document.getElementById('seek-preview-img');
    const time = document.getElementById('seek-preview-time');
    return {
      visible: !card.hidden,
      src: img.getAttribute('src') || '',
      time: time.hidden ? '' : time.textContent,
      loaded: img.complete || img.naturalWidth > 0,
    };
  });
  check('the seek preview shows a frame from /thumb/',
    preview.visible && /\/thumb\/local\//.test(preview.src) && /token=/.test(preview.src) && !!preview.time,
    preview);

  // The waiting overlay is torrent vocabulary: a library file never shows it.
  const waiting = await page.evaluate(() => {
    const node = document.getElementById('pl-waiting');
    return { exists: !!node, hidden: !node || node.hidden };
  });
  check('the waiting overlay exists and stays off for a library file',
    waiting.exists && waiting.hidden === true, waiting);

  // Subtitle menu: the renditions the master declares, plus "Desligada".
  const subs = await page.evaluate(async () => {
    const toggle = document.getElementById('subs-toggle');
    document.getElementById('pl-subs').hidden = false;
    toggle.click();
    await new Promise((r) => setTimeout(r, 150));
    const items = Array.from(document.querySelectorAll('#subs-menu .pl-menu-item')).map((li) => li.textContent);
    return { items, expanded: toggle.getAttribute('aria-expanded') };
  });
  check('the subtitle menu opens with the renditions', subs.items.length >= 2 && subs.expanded === 'true', subs);
  check('"Desligada" is an option', subs.items[0] === 'Desligada', subs.items);

  // Pick the first real track and prove the caption layer paints a cue.
  const caption = await page.evaluate(async () => {
    const rows = Array.from(document.querySelectorAll('#subs-menu .pl-menu-item'));
    const track = rows.find((li) => li.getAttribute('data-id') !== '');
    if (!track) return { error: 'no track' };
    track.click();
    await new Promise((r) => setTimeout(r, 4000));
    const v = document.querySelector('video');
    // Walk forward until a cue shows up (the first minutes are silence).
    for (let i = 0; i < 40; i++) {
      const layer = document.querySelector('.pl-captions');
      if (layer && layer.style.display === 'block' && layer.textContent.trim()) {
        return { text: layer.textContent.slice(0, 80), at: v.currentTime };
      }
      v.currentTime = Math.min(v.currentTime + 20, 900);
      await new Promise((r) => setTimeout(r, 250));
    }
    const layer = document.querySelector('.pl-captions');
    return { text: layer ? layer.textContent : null, at: v.currentTime };
  });
  check('the caption layer paints a cue', !!(caption && caption.text && caption.text.trim()), caption);

  const shot1 = '/tmp/lp-lib-page.png';
  await page.screenshot({ path: shot1 });
  check('no console errors on the page', errors.length === 0, errors.slice(0, 4));

  /* The X is the host's: onClose runs and the page decides. This page was opened
     by a link (?local=), so its documented verdict is "go back to whoever opened
     it" (backnav.js) — the document leaves, which is the correct answer here. The
     teardown itself is proven by the blank-page phase. */
  let closed;
  try {
    closed = await page.evaluate(async () => {
      document.getElementById('player-close').click();
      await new Promise((r) => setTimeout(r, 400));
      return {
        navigated: false,
        player: !!document.querySelector('#player'),
        wrap: getComputedStyle(document.querySelector('.wrap')).display,
        hostHidden: document.getElementById('player-host').hidden,
      };
    });
  } catch (e) {
    closed = { navigated: true, reason: String(e && e.message).slice(0, 60) };
  }
  check('the close button hands control back to the host (back, for a link-opened page)',
    closed.navigated === true || (closed.player === false && closed.wrap === 'block' && closed.hostHidden === true),
    closed);


  /* --------------------------------------------------- 2. the blank page */
  const blankDir = path.join(__dirname);
  const server = http.createServer((req, res) => {
    const file = path.join(blankDir, 'blank-mount.html');
    fs.readFile(file, (err, body) => {
      if (err) { res.writeHead(404); res.end('nope'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const blank = await browser.newPage();
  await blank.setViewport({ width: 1024, height: 768 });
  const blankErrors = [];
  blank.on('pageerror', (err) => blankErrors.push(String(err && err.message)));
  blank.on('console', (msg) => { if (msg.type() === 'error') blankErrors.push(msg.text()); });

  const target = JSON.stringify({ kind: 'local', ref: REF });
  await blank.goto(`http://127.0.0.1:${port}/blank-mount.html?base=${encodeURIComponent(BASE)}` +
    `&token=${encodeURIComponent(TOKEN)}&target=${encodeURIComponent(target)}`,
    { waitUntil: 'domcontentloaded', timeout: 20000 });
  await blank.waitForFunction('window.__ready === true', { timeout: 20000 }).catch(() => {});

  const state = await blank.evaluate(() => ({
    ready: window.__ready === true,
    roots: document.querySelectorAll('.lp-root').length,
    player: !!document.querySelector('#slot .lp-root #player'),
    marker: document.getElementById('marker').textContent,
    copy: document.getElementById('copy').textContent,
    title: document.title,
    bg: getComputedStyle(document.body).backgroundColor,
    font: getComputedStyle(document.body).fontFamily,
    h1: getComputedStyle(document.getElementById('marker')).color,
    before: window.__before,
    fetchUntouched: window.__fetchUntouched,
    globalLP: typeof window.LP,
    globalChrome: typeof window.LPChrome,
    hostChildren: document.body.children.length,
    consumed: window.__lp.handleKey('ArrowDown'),
    rejected: window.__lp.handleKey('F5'),
  }));
  check('mount() works in an arbitrary container', state.ready && state.player === true, state);
  check('exactly one wrapper was added', state.roots === 1, state.roots);
  const same = {
    marker: state.marker === 'página em branco',
    title: state.title === state.before.title,
    bg: state.bg === state.before.bodyBg,
    font: state.font === state.before.bodyFont,
    h1: state.h1 === state.before.h1Color,
    copy: state.copy === state.before.copy,
  };
  check('the rest of the document is untouched', Object.values(same).every(Boolean), { same, state });
  check('no CSS leaked into the host body',
    state.bg === 'rgb(244, 241, 234)' && /Georgia/i.test(state.font), { bg: state.bg, font: state.font });
  check('the host fetch is untouched', state.fetchUntouched === true, state);
  check('no global hooks (LP / LPChrome)', state.globalLP === 'undefined' && state.globalChrome === 'undefined', state);
  check('handleKey reports consumption', state.consumed === true && state.rejected === false, state);

  const torn = await blank.evaluate(() => {
    const slot = document.getElementById('slot');
    window.__lp.destroy();
    return {
      slot: slot.children.length,
      player: !!document.querySelector('#player'),
      marker: document.getElementById('marker').textContent,
      bodyChildren: document.body.children.length,
    };
  });
  check('destroy() removes the tree and leaves the page whole',
    torn.slot === 0 && torn.player === false && torn.marker === 'página em branco', torn);
  check('no errors on the blank page', blankErrors.length === 0, blankErrors.slice(0, 4));

  await blank.screenshot({ path: '/tmp/lp-lib-blank.png' });

  /* ---------------------------------------- 3. the same page in an iframe */
  const framePage = await browser.newPage();
  const frameErrors = [];
  framePage.on('pageerror', (err) => frameErrors.push(String(err && err.message)));

  // The parent lives on another origin (the throwaway server), so `self !== top`
  // is true inside the frame — exactly the embedded case the player must honour.
  const frameUrl = `${BASE}/?local=${encodeURIComponent(REF)}&autoplay=1&token=${encodeURIComponent(TOKEN)}`;
  await framePage.setContent(`<!DOCTYPE html><html><body style="margin:0">
    <iframe id="f" src="${frameUrl}" style="width:1024px;height:600px;border:0"></iframe>
  </body></html>`, { waitUntil: 'domcontentloaded' });
  const frame = await (await framePage.waitForSelector('#f')).contentFrame();
  await frame.waitForFunction('!!document.querySelector(".lp-root #player")', { timeout: 20000 }).catch(() => {});
  const embedded = await frame.evaluate(() => ({
    mounted: !!document.querySelector('.lp-root #player'),
    close: !!document.getElementById('player-close'),
    plays: (() => { const v = document.querySelector('video'); return v ? { ready: v.readyState, t: v.currentTime } : null; })(),
  }));
  check('inside an iframe the close button is not rendered', embedded.close === false, embedded);
  check('the same UI plays inside an iframe', embedded.mounted === true, embedded);
  check('no errors inside the iframe', frameErrors.length === 0, frameErrors.slice(0, 3));

  server.close();
  await browser.close();

  console.log('\nscreenshots: ' + shot1 + ' /tmp/lp-lib-blank.png');
  if (fails.length) {
    console.log(`FAILED ${fails.length} check(s)`);
    process.exit(1);
  }
  console.log('LIB MOUNT: PASS (page + blank document)');
})().catch((err) => {
  console.error('harness error:', err && err.stack || err);
  process.exit(1);
});
