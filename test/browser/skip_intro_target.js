/* test/browser/skip_intro_target.js — measured reproduction of "the opening
 * pill only jumps as far as the download got", and of the fix.
 *
 *   bash test/browser/skip_fixture_media.sh
 *   node test/browser/skip_intro_target.js            (writes a JSON report)
 *
 * The fixture is an episode of 1422 s whose opening runs 78..162 s; the
 * producer announces only 120 s, so `intro.end` sits 42 s beyond what the
 * playlist can cover — the state of a file still downloading.
 *
 * Three measurements, all with real mouse presses on the real pill:
 *
 *   A. 10 presses with production frozen (the bytes of the end of the opening
 *      never arrive): each must show an explicit waiting state and must never
 *      pretend the jump happened. A fresh page per press, so every press is
 *      its own user action.
 *   B. 10 presses where production covers `intro.end` after the press (two of
 *      them after a 25 s freeze, the remuxer waiting for pieces): every one
 *      must land on 162 s.
 *   C. a complete file: the jump is immediate.
 */
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');
const { createFixture, HASH, DURATION, INTRO } = require('./skip_fixture.js');

const CHROME = process.env.CHROME || '/usr/bin/chromium';
const MEDIA = process.env.SKIP_MEDIA_DIR || path.join(process.env.TMPDIR || '/tmp', 'liveplay-skip-fixture');
const OUT = process.env.SKIP_OUT || path.join(process.env.TMPDIR || '/tmp', 'skip-intro-report.json');
const ROOT = path.resolve(__dirname, '../..');
const FRONTIER_S = Number(process.env.SKIP_FRONTIER_S || 120);   // produced at press time
const PRESSES = Number(process.env.SKIP_PRESSES || 10);
const FROZEN_MS = Number(process.env.SKIP_FROZEN_MS || 10000);   // window measured in A
const TOLERANCE = 1.0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...args) => console.log(...args);
const SEG = 4;                                   // fragment length of the fixture

function segmentFor(seconds) { return Math.round(seconds / SEG); }

async function pillState(page) {
  return page.evaluate(() => {
    const el = document.getElementById('seek-skip-intro');
    if (!el) return { exists: false, visible: false, text: '' };
    const rect = el.getBoundingClientRect();
    return {
      exists: true,
      hidden: !!el.hidden,
      visible: !el.hidden && rect.width > 0 && rect.height > 0,
      rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
      text: el.textContent,
      waitingClass: el.classList.contains('is-waiting'),
    };
  });
}

async function playerState(page) {
  return page.evaluate(() => {
    const v = document.querySelector('video');
    const ring = document.getElementById('seek-ring');
    const wait = document.getElementById('pl-waiting');
    const hint = document.getElementById('player-hint');
    let seekable = [];
    try { const s = v.seekable; for (let i = 0; i < s.length; i++) seekable.push([+s.start(i).toFixed(2), +s.end(i).toFixed(2)]); }
    catch (e) { seekable = 'throw'; }
    let buffered = [];
    try { const b = v.buffered; for (let i = 0; i < b.length; i++) buffered.push([+b.start(i).toFixed(2), +b.end(i).toFixed(2)]); }
    catch (e) { buffered = 'throw'; }
    return {
      time: +v.currentTime.toFixed(3),
      paused: v.paused,
      ready: v.readyState,
      duration: Number.isFinite(v.duration) ? +v.duration.toFixed(2) : String(v.duration),
      seekable, buffered,
      ring: ring ? !ring.hidden : null,
      ringLabel: document.querySelector('#seek-ring .seek-ring-label')?.textContent || '',
      waiting: wait ? !wait.hidden : null,
      waitingText: wait ? wait.textContent : '',
      hint: hint ? (!hint.hidden ? hint.textContent : '') : '',
    };
  });
}

async function freshPage(browser, errors) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 720 });
  // Resume positions live in localStorage per origin: a second mount on the
  // same fixture origin would start at the previous target and never load.
  await page.evaluateOnNewDocument(() => { try { localStorage.clear(); } catch (e) { /* noop */ } });
  page.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e && e.message)));
  return page;
}

async function openPlayer(browser, base, errors) {
  const page = await freshPage(browser, errors);
  await page.goto(base + '/?hash=' + HASH, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForFunction('!!document.querySelector(".lp-root #player")', { timeout: 20000 });
  await page.waitForFunction(
    '(() => { const v = document.querySelector("video"); return v && v.readyState >= 2 && v.currentTime > 0; })()',
    { timeout: 30000 },
  );
  return page;
}

async function placeAt(page, seconds) {
  await page.evaluate((s) => { const v = document.querySelector('video'); v.currentTime = s; }, seconds);
  await page.waitForFunction(
    (s) => Math.abs(document.querySelector('video').currentTime - s) < 2,
    { timeout: 15000 }, seconds,
  ).catch(() => {});
  await sleep(900);
}

/* A real press: mouse down/up on the centre of the pill as it is drawn. */
async function pressPill(page) {
  const pill = await pillState(page);
  if (!pill.visible) return { clicked: false, pill };
  await page.mouse.move(pill.rect.x + pill.rect.w / 2, pill.rect.y + pill.rect.h / 2);
  await sleep(120);
  await page.mouse.down();
  await sleep(60);
  await page.mouse.up();
  return { clicked: true, pill };
}

(async () => {
  if (!fs.existsSync(path.join(MEDIA, 'index.m3u8'))) {
    console.error('media missing: run bash test/browser/skip_fixture_media.sh first (' + MEDIA + ')');
    process.exit(2);
  }
  const fx = createFixture({ mediaDir: MEDIA, root: ROOT, frontier: segmentFor(FRONTIER_S) });
  fx.state.percentDone = fx.state.frontier / (DURATION / SEG);
  const port = await fx.listen(0);
  const base = 'http://127.0.0.1:' + port;
  const setFrontier = async (seconds) => (await fetch(base + '/ctl/frontier?n=' + segmentFor(seconds))).json();
  log('fixture', base, 'produced', fx.state.frontier * SEG + 's of', DURATION + 's, intro', INTRO.start + '-' + INTRO.end);

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required',
      '--mute-audio', '--window-size=1280,720'],
  });
  const errors = [];
  const report = {
    fixture: { duration: DURATION, intro: INTRO, producedAtPress: FRONTIER_S, segment: SEG },
    frozen: [], catchUp: [], complete: null, errors,
  };

  try {
    /* ---------- A. production frozen: explicit waiting, never a fake jump */
    for (let i = 1; i <= PRESSES; i++) {
      const page = await openPlayer(browser, base, errors);
      await placeAt(page, INTRO.start + 2);
      const before = await playerState(page);
      const hit = await pressPill(page);
      await sleep(1000);
      const after1 = await playerState(page);
      const pill1 = await pillState(page);
      await sleep(Math.max(0, FROZEN_MS - 1000));
      const after10 = await playerState(page);
      const pill10 = await pillState(page);
      report.frozen.push({
        n: i, pressed: hit.clicked, before: before.time, target: INTRO.end,
        after1: after1.time, after10: after10.time,
        reached: Math.abs(after10.time - INTRO.end) <= TOLERANCE,
        pillAfter1: { visible: pill1.visible, text: pill1.text, waitingClass: pill1.waitingClass },
        pillAfter10: { visible: pill10.visible, text: pill10.text, waitingClass: pill10.waitingClass },
        waiting1: after1.waiting, waitingText1: after1.waitingText, hint1: after1.hint,
        ring1: after1.ring, seekable1: after1.seekable,
      });
      log('A', i, 'press at', before.time, '->', after1.time, 'pill', JSON.stringify(pill1.text),
        'visible', pill1.visible, 'ring', after1.ring);
      await page.close();
    }

    /* ------ B. production covers the opening after the press: it must land */
    // A fresh page per press: hls.js does not shrink a playlist it has already
    // loaded, so a page reused after a grown frontier would never reproduce
    // "the end of the opening is not downloaded".
    for (let i = 1; i <= PRESSES; i++) {
      const freezeMs = (i % 5 === 0) ? 25000 : 0;     // the remux waiting on pieces
      await setFrontier(FRONTIER_S);
      const page = await openPlayer(browser, base, errors);
      await placeAt(page, INTRO.start + 2);
      const before = await playerState(page);
      const hit = await pressPill(page);
      await sleep(1000);
      const atPress = await playerState(page);
      const pillAtPress = await pillState(page);
      if (freezeMs) await sleep(freezeMs);
      await setFrontier(INTRO.end + 24);              // the bytes arrive
      const started = Date.now();
      let landedAt = null;
      let last = atPress;
      while (Date.now() - started < 30000) {
        await sleep(400);
        last = await playerState(page);
        if (last.time >= INTRO.end - TOLERANCE) { landedAt = Date.now() - started; break; }
      }
      report.catchUp.push({
        n: i, pressed: hit.clicked, before: before.time, atPress: atPress.time,
        freezeMs, target: INTRO.end, final: last.time, landedMs: landedAt,
        pillAtPress: { visible: pillAtPress.visible, text: pillAtPress.text },
        ringAtPress: atPress.ring, seekableAtPress: atPress.seekable,
      });
      log('B', i, 'freeze', freezeMs, 'press at', before.time, '->', atPress.time,
        'final', last.time, 'landed(ms)', landedAt, 'pill', JSON.stringify(pillAtPress.text));
      await page.close();
      if (!landedAt) break;                            // a miss is the finding
    }

    /* ----------------------------------- C. a complete file skips at once */
    await setFrontier(DURATION);
    const pageC = await openPlayer(browser, base, errors);
    await placeAt(pageC, INTRO.start + 2);
    const beforeC = await playerState(pageC);
    const hitC = await pressPill(pageC);
    await sleep(700);
    const afterC = await playerState(pageC);
    const pillC = await pillState(pageC);
    report.complete = {
      pressed: hitC.clicked, before: beforeC.time, target: INTRO.end, after: afterC.time,
      reached: Math.abs(afterC.time - INTRO.end) <= TOLERANCE,
      pill: { visible: pillC.visible, text: pillC.text }, seekable: afterC.seekable,
    };
    log('C complete: press at', beforeC.time, '->', afterC.time, 'pill', pillC.visible, JSON.stringify(pillC.text));

    fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
    const landedFrozen = report.frozen.filter((p) => p.reached).length;
    const waitedFrozen = report.frozen.filter((p) => p.pillAfter1.text !== 'Pular abertura').length;
    const landedB = report.catchUp.filter((p) => p.landedMs !== null).length;
    log('RESULT A frozen:', report.frozen.length, 'presses,', landedFrozen, 'reached,', waitedFrozen, 'showed waiting');
    log('RESULT B catch-up:', landedB + '/' + report.catchUp.length, 'landed on', INTRO.end + 's');
    log('RESULT C complete:', report.complete && report.complete.reached ? 'landed' : 'missed');
    log('report', OUT);
    await browser.close();
    await fx.close();
    process.exit(0);
  } catch (err) {
    console.error('harness failed:', err && err.stack || err);
    console.error('page errors:', JSON.stringify(errors.slice(0, 10)));
    report.fatal = String(err && err.message || err);
    fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
    try { await browser.close(); } catch (e) { /* noop */ }
    try { await fx.close(); } catch (e) { /* noop */ }
    process.exit(1);
  }
})();
