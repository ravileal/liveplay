/* test/browser/nav_v1.js — the three navigation fixes of the 0.3.2 package, in a real browser.
 *
 *   cd test/browser
 *   PLAYER_BASE=http://127.0.0.1:8099 PLAYER_LOCAL_PATH=/animes/Teste/ep12.mkv node nav_v1.js
 *
 * Two pages of the same build: `&tv=1` (a remote, one press at a time) and a
 * phone viewport (a finger). The file needs chapters — the drawer is built from
 * `/markers/local/<ref>` and `openStrip()` refuses an empty list, so a file
 * without markers fails the drawer checks with `cards: 0` in the measured value.
 */
const puppeteer = require('puppeteer-core');

const BASE = (process.env.PLAYER_BASE || 'http://127.0.0.1:8099').replace(/\/+$/, '');
const FILE = process.env.PLAYER_LOCAL_PATH || '';
const TOKEN = process.env.PLAYER_TOKEN || '';
const CHROME = process.env.CHROME || '/usr/bin/chromium';

if (!FILE) {
  console.error('PLAYER_LOCAL_PATH is required (an absolute path inside the engine\'s LIBRARY_ROOT)');
  process.exit(2);
}

const REF = Buffer.from(FILE, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
function check(name, ok, info) {
  if (!ok) fails.push({ name, info });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(info)));
}

const PHONE = { width: 390, height: 844, hasTouch: true, isMobile: true };

async function open(browser, extra, viewport) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.setViewport(viewport || { width: 1280, height: 720 });
  const auth = TOKEN ? '&token=' + encodeURIComponent(TOKEN) : '';
  await page.goto(BASE + '/?local=' + REF + '&autoplay=1' + auth + extra, { waitUntil: 'domcontentloaded' });
  let played = false;
  for (let i = 0; i < 25; i++) {
    await sleep(800);
    const t = await page.evaluate(() => {
      const v = document.querySelector('video') || document.getElementById('video');
      return v ? Number(v.currentTime) : 0;
    });
    if (t > 1) { played = true; break; }
  }
  return { page, errors, played };
}

// The HUD sleeps after a few seconds; the TV keys only reach the drawer while it
// is awake, so nudge it with a real mousemove before asserting anything.
async function isIdle(page) {
  return page.evaluate(() => {
    const stage = document.querySelector('.pl-stage');
    return !!(stage && stage.classList.contains('is-idle'));
  });
}

async function wake(page) {
  for (let i = 0; i < 3; i++) {
    if (!(await isIdle(page))) return true;
    await page.mouse.move(640, 300);
    await page.mouse.move(642, 302);
    await sleep(350);
  }
  return !(await isIdle(page));
}

// A finger: pointerdown on the stage, two moves, pointerup on the document —
// the drawer listens for the end of the gesture there, so the event is
// dispatched there too. Everything is synchronous so the gesture stays well
// under the 900 ms the player allows.
function swipe(page, spec) {
  return page.evaluate((s) => {
    const stage = document.querySelector('.pl-stage');
    if (!stage) return { error: 'no .pl-stage' };
    const box = stage.getBoundingClientRect();
    const x = Math.round(box.left + box.width / 2);
    const y0 = Math.round(box.top + box.height * s.fromPct);
    const y1 = s.dy != null ? y0 + s.dy : Math.round(box.top + box.height * s.toPct);
    const event = (type, y) => new PointerEvent(type, {
      bubbles: true, cancelable: true, composed: true,
      pointerType: 'touch', pointerId: 1, isPrimary: true,
      clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1,
    });
    stage.dispatchEvent(event('pointerdown', y0));
    stage.dispatchEvent(event('pointermove', Math.round((y0 + y1) / 2)));
    stage.dispatchEvent(event('pointermove', y1));
    // The drawer ends the gesture on the document, where a bubbling pointerup
    // from the stage lands just like a real one.
    stage.dispatchEvent(event('pointerup', y1));
    return { from: y0, to: y1, dy: y1 - y0, stageHeight: Math.round(box.height) };
  }, spec);
}

function drawer(page) {
  return page.evaluate(() => {
    const strip = document.querySelector('.seek-strip');
    return { open: !!strip, cards: strip ? strip.querySelectorAll('.seek-strip-card').length : 0 };
  });
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  });

  /* ------------------------------------------------------- TV: the drawer */
  const tv = await open(browser, '&tv=1');
  const tvp = tv.page;
  await sleep(600);
  const awake = await wake(tvp);

  // Real key presses: a synthetic KeyboardEvent does not walk the player's
  // listener path the way the remote's keydown does.
  await tvp.evaluate(() => document.getElementById('pl-play').focus());
  const focusedBefore = await tvp.evaluate(() => (document.activeElement && document.activeElement.id) || 'none');
  await tvp.keyboard.press('ArrowDown');
  await sleep(900);
  const fromRow = await drawer(tvp);
  check('TV: ArrowDown from a bottom-row button opens the sessions drawer',
    fromRow.open === true && fromRow.cards >= 1,
    { focusedBefore, playing: tv.played, awake, ...fromRow });

  // Close it with the drawer's own back key so the next check starts empty.
  await tvp.keyboard.press('ArrowUp');
  await sleep(900);
  const closed = await drawer(tvp);

  /* ------------------------------------------- TV: one press on HUD entry */
  const awakeAgain = await wake(tvp);
  await tvp.evaluate(() => {
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  });
  const blurred = await tvp.evaluate(() => (document.activeElement && (document.activeElement.id || document.activeElement.tagName)) || 'none');
  await tvp.keyboard.press('ArrowDown');
  await sleep(400);
  const entry = await tvp.evaluate(() => {
    const active = document.activeElement;
    const stage = document.querySelector('.pl-stage');
    return {
      id: (active && (active.id || active.tagName)) || 'none',
      idle: !!(stage && stage.classList.contains('is-idle')),
    };
  });
  check('TV: a single ArrowDown on entry focuses #pl-seek',
    entry.id === 'pl-seek',
    { drawerClosedFirst: closed.open === false, awake: awakeAgain, blurred, ...entry });

  /* ----------------------------------------------------- phone: the swipe */
  const phone = await open(browser, '', PHONE);
  const pp = phone.page;
  await sleep(400);

  const up = await swipe(pp, { fromPct: 0.75, toPct: 0.35 });
  await sleep(900);
  const opened = await drawer(pp);
  check('phone: a swipe up over the picture opens the drawer',
    opened.open === true && opened.cards >= 1,
    { gesture: up, playing: phone.played, ...opened });

  const down = await swipe(pp, { fromPct: 0.35, toPct: 0.75 });
  await sleep(900);
  const afterDown = await drawer(pp);
  check('phone: a swipe down closes it again', afterDown.open === false,
    { gesture: down, ...afterDown });

  const tiny = await swipe(pp, { fromPct: 0.6, dy: -20 });
  await sleep(700);
  const afterTiny = await drawer(pp);
  check('phone: a 20 px swipe up does not open it', afterTiny.open === false,
    { gesture: tiny, ...afterTiny });

  check('no page errors (TV)', tv.errors.length === 0, tv.errors.slice(0, 3));
  check('no page errors (phone)', phone.errors.length === 0, phone.errors.slice(0, 3));

  await browser.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
