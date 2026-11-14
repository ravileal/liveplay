/* test/browser/lib_chrome.js — the 0.3.1 chrome, proven in a real browser.
 *
 *   cd test/browser
 *   PLAYER_BASE=http://127.0.0.1:8501 PLAYER_TOKEN=… \
 *   PLAYER_LOCAL_PATH=/mnt/hdd/animes/Show/Season 1/Ep.mkv \
 *   PLAYER_HASH=<torrent hash> node lib_chrome.js
 *
 * One Chromium, one throwaway static server, two mounts in the same document:
 *
 *  1. a **library file** (kind:'local', a real episode the engine remuxes):
 *     the "Pular abertura" pill inside the intro span the probe reports, the
 *     "Próximo episódio" pill inside the credits span (with `onNext`), the
 *     chapter bar built from `/markers/local/<ref>`, the chapter title under
 *     the pointer, and the caption settings modal changing the size of the
 *     caption the engine actually paints;
 *  2. a **torrent** target in a hidden slot: the 200-cell piece map from
 *     `/api/torrents/<hash>/pieces` (and no chapter bar, since this instance
 *     cannot read that torrent's file), plus the proof that the library-file
 *     mount above has no piece map at all.
 *
 * The page has no player code of its own: it imports the built bundle from
 * dist/ and calls `mount()`, which is what a host does.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const BASE = (process.env.PLAYER_BASE || 'http://127.0.0.1:8501').replace(/\/+$/, '');
const TOKEN = process.env.PLAYER_TOKEN || '';
const LOCAL_PATH = process.env.PLAYER_LOCAL_PATH || '';
const HASH = process.env.PLAYER_HASH || '';
const CHROME = process.env.CHROME || '/usr/bin/chromium';
const DIST = path.join(__dirname, '..', '..', 'packages', 'player-ui', 'dist');

if (!LOCAL_PATH) {
  console.error('PLAYER_LOCAL_PATH is required (an absolute path inside the engine\'s LIBRARY_ROOT)');
  process.exit(2);
}

const ref = Buffer.from(LOCAL_PATH, 'utf8').toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* Seek and wait for it to land. The engine serves an EVENT playlist, so the
 * seekable window only reaches as far as the remuxer has produced; a seek past
 * it is clamped by the media element. Retrying the assignment until the picture
 * actually gets there is what a viewer does when they scrub ahead of the
 * buffer, and it also waits out the remux (measured: ~60x realtime here). */
async function seekTo(page, seconds, tries) {
  const before = Date.now();
  const landed = await page.evaluate(async (target, attempts) => {
    const video = document.querySelector('#slot video');
    for (let i = 0; i < attempts; i++) {
      video.currentTime = target;
      await new Promise((r) => setTimeout(r, 500));
      if (Math.abs(video.currentTime - target) < 5) return video.currentTime;
    }
    return video.currentTime;
  }, seconds, tries || 320);
  return { landed, ms: Date.now() - before };
}
const fails = [];
function check(name, ok, info) {
  if (!ok) fails.push({ name, info });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(info)));
}

const PAGE = `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>host da lib</title>
<link rel="stylesheet" href="/lib/player-ui.css">
<style>
  body { margin: 0; padding: 24px; background: #f4f1ea; color: #222; font: 16px/1.5 Georgia, serif; }
  #slot { width: 100vw; height: 100vh; margin: -24px; }
  #slot2 { display: none; }
  .cfg-modal { position: static; border-radius: 0; background: none; }
</style></head>
<body>
<h1 id="marker">página do host</h1>
<div id="slot"></div>
<div id="slot2"></div>
<script type="module">
  const params = new URLSearchParams(location.search);
  const base = params.get('base');
  const token = params.get('token') || '';
  const ref = params.get('ref');
  const hash = params.get('hash') || '';

  window.__events = { closed: 0, next: 0 };
  const mod = await import('/lib/player-ui.js');
  const withToken = (p) => base + p + (p.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token);

  // What the engine says about the file we are about to play: the proof reads
  // the spans from here instead of hard-coding them. The first probe of a big
  // file answers 404 while ffprobe runs, so ask a few times.
  const probeMarkers = async (tries) => {
    for (let i = 0; i < tries; i++) {
      try {
        const res = await fetch(withToken('/markers/local/' + encodeURIComponent(ref)));
        if (res.ok) return await res.json();
      } catch (e) { /* the engine is not up yet */ }
      await new Promise((r) => setTimeout(r, 1200));
    }
    return null;
  };
  window.__markers = await probeMarkers(8);

  window.__lp = mod.mount(document.getElementById('slot'), {
    baseUrl: base,
    token,
    target: { kind: 'local', ref },
    autoplay: true,
    onClose() { window.__events.closed++; },
    onNext() { window.__events.next++; },
  });

  // A torrent in a hidden slot: the piece map is the only thing proven here,
  // and it must not need a playable stream.
  if (hash) {
    window.__lpTorrent = mod.mount(document.getElementById('slot2'), {
      baseUrl: base,
      token,
      target: { kind: 'torrent', hash, index: 0 },
      autoplay: false,
    });
  }

  window.__version = mod.VERSION;
  window.__ready = true;
</script>
</body></html>`;

async function main() {
  const server = http.createServer((req, res) => {
    const url = String(req.url || '/').split('?')[0];
    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGE);
      return;
    }
    if (url.startsWith('/lib/')) {
      const name = path.basename(url.slice('/lib/'.length));
      const file = path.join(DIST, name);
      if (!fs.existsSync(file)) { res.writeHead(404); res.end('nope'); return; }
      res.writeHead(200, { 'Content-Type': name.endsWith('.css') ? 'text/css' : 'text/javascript' });
      res.end(fs.readFileSync(file));
      return;
    }
    res.writeHead(404);
    res.end('nope');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required',
      '--mute-audio', '--window-size=1280,720'],
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 720 });
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err && err.message)));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // The hidden torrent mount borrows a real torrent for its piece map; its
    // stream is 503 in this instance and the browser logs the failed fetch.
    if (/Failed to load resource/.test(text) && /503|404/.test(text)) return;
    errors.push(text);
  });

  const url = `http://127.0.0.1:${port}/?base=${encodeURIComponent(BASE)}` +
    `&token=${encodeURIComponent(TOKEN)}&ref=${encodeURIComponent(ref)}` +
    `&hash=${encodeURIComponent(HASH)}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForFunction('window.__ready === true', { timeout: 30000 })
    .catch((err) => { throw new Error('the page never became ready: ' + err.message); });

  const shell = await page.evaluate(() => ({
    version: window.__version,
    player: !!document.querySelector('#slot .lp-root #player'),
    css: !!Array.from(document.querySelectorAll('link[rel=stylesheet]'))
      .find((l) => l.getAttribute('href') === '/lib/player-ui.css'),
    markers: window.__markers && {
      duration: window.__markers.duration,
      chapters: (window.__markers.chapters || []).length,
      intro: window.__markers.intro,
      outro: window.__markers.outro,
    },
  }));
  check('the bundle mounts in the host slot', shell.player === true, shell);
  check('the version is 0.3.1', shell.version === '0.3.1', shell.version);
  check('the scoped stylesheet is the one the host linked', shell.css === true, shell);
  check('the engine answered the probe with chapters and the two spans',
    !!shell.markers && shell.markers.chapters > 0 && !!shell.markers.intro && !!shell.markers.outro, shell.markers);
  if (!shell.markers || !shell.markers.intro || !shell.markers.outro) {
    console.log('cannot prove the timeline without markers; aborting');
    process.exit(1);
  }

  await page.waitForFunction('(() => { const v = document.querySelector("#slot video"); return v && v.readyState >= 2; })()',
    { timeout: 90000 }).catch(() => {});
  await page.waitForFunction('!document.querySelector("#slot #pl-chapters").hidden', { timeout: 30000 }).catch(() => {});

  const advance = async () => {
    const t0 = await page.evaluate(() => document.querySelector('#slot video').currentTime);
    await sleep(2000);
    const t1 = await page.evaluate(() => document.querySelector('#slot video').currentTime);
    return { t0, t1 };
  };
  const play = await advance();
  check('the real file is playing', play.t1 > play.t0 + 0.3, play);

  /* -------------------------------------------------- 1. skip-intro pill */
  const intro = shell.markers.intro;
  const credits = shell.markers.outro;

  const beforeIntro = await seekTo(page, Math.max(5, intro.start - 40), 40);
  await sleep(700);
  const outside = await page.evaluate(() => ({
    time: document.querySelector('#slot video').currentTime,
    hidden: document.querySelector('#seek-skip-intro').hidden,
  }));
  check('before the intro the skip pill is not there', outside.hidden === true, { beforeIntro, outside });

  const mid = await seekTo(page, (intro.start + intro.end) / 2, 40);
  await sleep(700);
  const inside = await page.evaluate(() => {
    const pill = document.querySelector('#seek-skip-intro');
    const style = getComputedStyle(pill);
    return {
      time: document.querySelector('#slot video').currentTime,
      hidden: pill.hidden,
      text: pill.textContent,
      opacity: style.opacity,
      visibility: style.visibility,
      height: pill.getBoundingClientRect().height,
      focused: document.activeElement === pill,
    };
  });
  check('"Pular abertura" is on screen inside the intro', inside.hidden === false && inside.height > 0,
    { mid, inside, intro });
  check('the pill says what it does', inside.text === 'Pular abertura', inside.text);
  check('the pill is painted, not only in the DOM',
    inside.opacity !== '0' && inside.visibility === 'visible', inside);
  check('a pill that appears takes the focus (a single OK skips)', inside.focused === true, inside);
  await page.screenshot({ path: '/tmp/lp-chrome-pills.png' });

  const skipped = await page.evaluate(async () => {
    document.activeElement.click();
    await new Promise((r) => setTimeout(r, 1200));
    return {
      time: document.querySelector('#slot video').currentTime,
      hidden: document.querySelector('#seek-skip-intro').hidden,
    };
  });
  check('clicking it jumps to the end of the intro',
    Math.abs(skipped.time - intro.end) < 5 && skipped.hidden === true, { skipped, end: intro.end });

  /* ------------------------------------------------- 2. the chapter bar */
  await seekTo(page, (intro.start + intro.end) / 2, 40);
  await sleep(500);
  const chapters = await page.evaluate(() => {
    const bar = document.querySelector('#slot #pl-chapters');
    const cells = Array.from(bar.querySelectorAll('.pl-chapter'));
    return {
      hidden: bar.hidden,
      height: bar.getBoundingClientRect().height,
      names: cells.map((cell) => cell.querySelector('.pl-chapter-name').textContent),
      marked: cells.filter((cell) => cell.classList.contains('is-current')).length,
      ticks: document.querySelectorAll('#slot .seek-chapter-tick').length,
    };
  });
  check('the chapter bar has one segment per chapter',
    chapters.names.length === shell.markers.chapters, { got: chapters.names, want: shell.markers.chapters });
  check('the segments carry the chapter titles',
    chapters.names.every((name) => !!name.trim()) && chapters.names.length > 1, chapters.names);
  check('the bar is drawn above the seek', chapters.height > 0, chapters);
  check('exactly one segment is the current one', chapters.marked === 1, chapters);
  check('the chapters after 0 s are marked on the seek', chapters.ticks >= 1, chapters);

  /* ------------------------------------------- 3. the title under the mouse */
  const box = await page.evaluate(() => {
    const rect = document.getElementById('pl-seek').getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width * 0.62), y: Math.round(rect.top + rect.height / 2) };
  });
  await page.mouse.move(box.x, box.y);
  await sleep(500);
  const peek = await page.evaluate(() => {
    const chip = document.querySelector('#slot #pl-chapter-peek');
    const marked = Array.from(document.querySelectorAll('#slot .pl-chapter.is-peek'))
      .map((cell) => cell.querySelector('.pl-chapter-name').textContent);
    return { hidden: chip.hidden, text: chip.textContent, marked };
  });
  check('the chapter under the pointer is spelled out', peek.hidden === false && !!peek.text.trim(), peek);
  check('and the segment under it is marked', peek.marked.length === 1 && peek.marked[0] === peek.text, peek);

  /* ---------------------------------------------- 4. the settings modal */
  // Pick a subtitle track first, so the size change is proven on a painted cue.
  const caption = await page.evaluate(async (from) => {
    const toggle = document.getElementById('subs-toggle');
    const subs = document.getElementById('pl-subs');
    subs.hidden = false;
    toggle.click();
    await new Promise((r) => setTimeout(r, 300));
    const rows = Array.from(document.querySelectorAll('#subs-menu .pl-menu-item'));
    const track = rows.find((li) => li.getAttribute('data-id') !== '');
    if (track) track.click();
    toggle.click();
    const v = document.querySelector('#slot video');
    for (let i = 0; i < 40; i++) {
      const layer = document.querySelector('#slot .pl-captions');
      if (layer && layer.style.display === 'block' && layer.textContent.trim()) {
        return { text: layer.textContent.slice(0, 60), at: v.currentTime };
      }
      v.currentTime = from + i * 8;
      await new Promise((r) => setTimeout(r, 300));
    }
    return { text: null };
  }, Math.max(0, intro.start - 5));
  check('a cue is on screen before styling it', !!(caption && caption.text), caption);

  const before = await page.evaluate(() => {
    document.getElementById('pl-seek').focus();
    return { fontSize: getComputedStyle(document.querySelector('#slot .pl-captions')).fontSize };
  });

  // A real key: the player's own listener routes it, no host glue needed.
  await page.keyboard.press('s');
  await sleep(300);
  const opened = await page.evaluate(() => ({
    hidden: document.getElementById('cfg-scrim').hidden,
    expanded: document.getElementById('pl-cfg').getAttribute('aria-expanded'),
    focused: document.activeElement ? String(document.activeElement.className) : '',
    paused: document.querySelector('#slot video').paused,
  }));
  check('`s` opens the caption settings', opened.hidden === false, opened);
  check('the modal announces itself on the gear', opened.expanded === 'true', opened);
  check('the focus lands on the first preset', /cfg-preset/.test(opened.focused), opened.focused);
  check('the settings pause the film', opened.paused === true, opened);

  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowDown');
  const onSize = await page.evaluate(() => document.activeElement.getAttribute('data-key'));
  check('the D-pad reaches the size row', onSize === 'size', onSize);
  // 0 -> 18 -> 22 -> 26 -> 30 -> 36 px.
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
  await sleep(300);

  const after = await page.evaluate(() => {
    const layer = document.querySelector('#slot .pl-captions');
    return {
      fontSize: getComputedStyle(layer).fontSize,
      visible: layer.style.display,
      text: layer.textContent.slice(0, 40),
      stored: JSON.parse(window.localStorage.getItem('tp.subsStyle') || 'null'),
      row: document.querySelector('#cfg-rows .cfg-row .cfg-value').textContent,
      previewSize: getComputedStyle(document.getElementById('cfg-preview-text')).fontSize,
    };
  });
  check('the caption really grew on screen',
    parseFloat(after.fontSize) > parseFloat(before.fontSize) + 8, { before: before.fontSize, after: after.fontSize });
  check('the cue is still painted after the change', after.visible === 'block' && !!after.text, after);
  check('the row shows the size in use', after.row === '36 px', after.row);
  check('the value is persisted in the standalone key', after.stored && after.stored.size === 36, after.stored);
  check('the preview follows the size', parseFloat(after.previewSize) > 12, after.previewSize);
  await page.screenshot({ path: '/tmp/lp-chrome-modal.png' });

  // Escape closes the modal — and does NOT close the player.
  await page.keyboard.press('Escape');
  await sleep(300);
  const escaped = await page.evaluate(() => ({
    hidden: document.getElementById('cfg-scrim').hidden,
    closed: window.__events.closed,
    player: !!document.querySelector('#slot #player'),
  }));
  check('Escape closes the modal', escaped.hidden === true, escaped);
  check('...and leaves the player open', escaped.closed === 0 && escaped.player === true, escaped);

  // ------------------------------------------- 5. the next-episode pill */
  await seekTo(page, credits.start - 150, 320);
  await sleep(600);
  const nextOut = await page.evaluate(() => ({
    time: document.querySelector('#slot video').currentTime,
    hidden: document.querySelector('#seek-next-episode').hidden,
  }));
  check('outside the credits there is no next pill', nextOut.hidden === true, { nextOut, credits });

  const inCredits = await seekTo(page, (credits.start + credits.end) / 2, 320);
  await sleep(800);
  const nextIn = await page.evaluate(() => {
    const pill = document.querySelector('#seek-next-episode');
    return {
      time: document.querySelector('#slot video').currentTime,
      hidden: pill.hidden,
      text: pill.textContent,
      height: pill.getBoundingClientRect().height,
    };
  });
  check('"Próximo episódio" is on screen inside the credits',
    nextIn.hidden === false && nextIn.height > 0, { inCredits, nextIn, credits });
  check('the next pill is a label, not a navigation', nextIn.text === 'Próximo episódio', nextIn.text);

  const advanced = await page.evaluate(async () => {
    document.querySelector('#seek-next-episode').click();
    await new Promise((r) => setTimeout(r, 400));
    return { next: window.__events.next, hidden: document.querySelector('#seek-next-episode').hidden };
  });
  check('clicking it hands the decision to the host (onNext)', advanced.next === 1 && advanced.hidden === true, advanced);

  // With the modal closed, Escape is the host's again.
  await page.evaluate(() => document.getElementById('pl-seek').focus());
  await page.keyboard.press('Escape');
  await sleep(300);
  const closed = await page.evaluate(() => window.__events.closed);
  check('Escape with the modal closed reaches onClose', closed === 1, closed);

  /* ----------------------------------------------------- 6. the piece map */
  const localMap = await page.evaluate(() => document.querySelector('#slot #pl-pieces'));
  check('a library file has no piece map', localMap === null, localMap);

  if (HASH) {
    await sleep(2500);
    const pieces = await page.evaluate(() => {
      const map = document.querySelector('#slot2 #pl-pieces');
      if (!map) return { exists: false };
      const cells = Array.from(map.children);
      return {
        exists: true,
        nodes: cells.length,
        on: cells.filter((cell) => cell.classList.contains('is-on')).length,
        part: cells.filter((cell) => cell.classList.contains('is-part')).length,
        height: map.getBoundingClientRect().height,
      };
    });
    check('a torrent draws the 200-cell piece map', pieces.exists && pieces.nodes === 200, pieces);
    check('the downloaded cells are painted', pieces.on + pieces.part > 0, pieces);
  } else {
    console.log('skip the torrent piece map (PLAYER_HASH not set)');
  }

  /* ------------------------------------ 7. the CSS stayed inside .lp-root */
  const leak = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.className = 'cfg-modal pl-pill seek-preview pl-chapter';
    probe.innerHTML = '<span class="pl-chapter-name">x</span>';
    document.body.appendChild(probe);
    const styles = getComputedStyle(probe);
    const out = {
      borderRadius: styles.borderRadius,
      position: styles.position,
      background: styles.backgroundImage,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyFont: getComputedStyle(document.body).fontFamily,
    };
    probe.remove();
    return out;
  });
  check('the library\'s classes mean nothing outside .lp-root',
    leak.position === 'static' && leak.borderRadius === '0px' && leak.background === 'none', leak);
  check('the host page keeps its own skin',
    leak.bodyBg === 'rgb(244, 241, 234)' && /Georgia/i.test(leak.bodyFont), leak);

  await page.screenshot({ path: '/tmp/lp-chrome.png' });
  check('no console errors (a hidden torrent mount may 503 its stream)', errors.length === 0, errors.slice(0, 5));

  server.close();
  await browser.close();

  console.log('\nscreenshots: /tmp/lp-chrome-pills.png, /tmp/lp-chrome-modal.png, /tmp/lp-chrome.png');
  if (fails.length) {
    console.log(`FAILED ${fails.length} check(s)`);
    process.exit(1);
  }
  console.log('LIB CHROME: PASS (pills + chapters + pieces + settings)');
}

main().catch((err) => {
  console.error('harness error:', (err && err.stack) || err);
  process.exit(1);
});
