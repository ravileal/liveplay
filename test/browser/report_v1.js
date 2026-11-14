/* test/browser/report_v1.js — progresso de volta e toggle de legenda, no browser de verdade.
 *
 *   cd test/browser
 *   PLAYER_BASE=http://127.0.0.1:8498 PLAYER_TOKEN=<token> node report_v1.js
 *
 * Três coisas que só o navegador prova (as suítes de unidade provam a lógica,
 * não o fio):
 *
 * 1. `&report=<url>` faz POST de verdade a cada 15 s de reprodução, com
 *    `Content-Type: application/json`, corpo {positionSeconds, durationSeconds}
 *    e `X-Player-Token` — o receptor é um servidor local deste script, então o
 *    que se mede é o que saiu pela rede (preflight CORS incluído).
 * 2. `pause` (e a saída da página) mandam o retrato do instante, sem esperar os
 *    15 s.
 * 3. `&translate=1` liga a tradução ao abrir: a lista de faixas passa a ter a
 *    rendition PT-BR e OK no botão de legenda alterna original ↔ PT-BR, com
 *    `aria-label` em PT-BR.
 *
 * Um report quebrado (porta fechada) não pode parar o vídeo: é o caso 4.
 */
const http = require('node:http');
const puppeteer = require('puppeteer-core');

const BASE = (process.env.PLAYER_BASE || 'http://127.0.0.1:8498').replace(/\/+$/, '');
const TOKEN = process.env.PLAYER_TOKEN || '';
// h264 8-bit no disco: toca liso no Chromium headless (o outro fixture do
// sandbox é HEVC 10-bit e depende de transcode em tempo real).
const FILE = process.env.LOCAL_PATH
  || '/animes/Azumanga/03_S1_-_1080p.BluRay.x264_-_22.Apr.2002_-_Yukari and Nyamo_Azumanga Daioh.mkv';
// HEVC 10-bit com faixas em inglês: é onde a tradução automática tem o que fazer.
const TRANSLATE_FILE = process.env.TRANSLATE_PATH
  || '/animes/Tokyo Revengers/Season 4/Tokyo Revengers - S04E06 - Shows Her Color HDTV-1080p.mkv';

const PORT = Number(process.env.REPORT_PORT || 8765);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (name, ok, info) => {
  if (!ok) fails.push({ name, info });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(info)));
};

const refOf = (path) => Buffer.from(path, 'utf8').toString('base64url');
const tokenQs = TOKEN ? `&token=${encodeURIComponent(TOKEN)}` : '';

/* ---------------------------------------------- receptor local do progresso */

const received = [];

function startReceiver() {
  const server = http.createServer((req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Player-Token',
      'Access-Control-Max-Age': '600'
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      received.push({
        at: Date.now(),
        method: req.method,
        path: req.url,
        contentType: req.headers['content-type'],
        token: req.headers['x-player-token'],
        raw,
        body: (() => { try { return JSON.parse(raw); } catch (e) { return null; } })()
      });
      res.writeHead(204, cors);
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}

async function newPage(browser) {
  const page = await browser.newPage();
  const errors = [];
  const consoleErrors = [];
  // Uma exceção de JS é defeito; um 503 de segmento de legenda é o retry
  // documentado (a rendition está sendo escrita) e só entra como informação.
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push('console: ' + m.text()); });
  await page.setViewport({ width: 1280, height: 900 });
  return { page, errors, consoleErrors };
}

const videoState = (page) => page.evaluate(() => {
  const v = document.querySelector('#video');
  return {
    currentTime: v ? Number(v.currentTime) || 0 : 0,
    paused: v ? !!v.paused : true,
    readyState: v ? v.readyState : -1,
    open: !!(window.LP && window.LP.current && window.LP.current())
  };
});

(async () => {
  const server = await startReceiver();
  const reportUrl = `http://127.0.0.1:${PORT}/api/v1/episodes/7/progress`;

  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/chromium',
    headless: 'new',
    protocolTimeout: 120000,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars',
      '--autoplay-policy=no-user-gesture-required']
  });

  try {
    /* ------------------------------------------------ 1+2. report e checkpoint */
    const first = await newPage(browser);
    const page = first.page;
    await page.goto(
      `${BASE}/?local=${refOf(FILE)}&autoplay=1&report=${encodeURIComponent(reportUrl)}${tokenQs}`,
      { waitUntil: 'domcontentloaded' });

    await sleep(6000);
    const playing = await videoState(page);
    check('o arquivo da biblioteca abriu e está tocando', playing.open && !playing.paused && playing.currentTime > 0,
      playing);

    // 15 s de reprodução: primeira batida; mais 15 s: segunda.
    await sleep(26000);
    const periodic = received.slice();
    check('o POST periódico chegou (>= 2 em ~30 s de reprodução)', periodic.length >= 2,
      { count: periodic.length, bodies: periodic.map((p) => p.body) });

    const after = await videoState(page);
    const okHeaders = periodic.every((p) => /application\/json/.test(p.contentType || ''));
    check('Content-Type: application/json em todas', okHeaders,
      periodic.map((p) => p.contentType));
    const okToken = periodic.every((p) => (p.token || '') === TOKEN);
    check('X-Player-Token igual ao da query', okToken, periodic.map((p) => p.token));
    const okPath = periodic.every((p) => p.path === '/api/v1/episodes/7/progress' && p.method === 'POST');
    check('POST no caminho do deep link', okPath, periodic.map((p) => `${p.method} ${p.path}`));

    const bodies = periodic.map((p) => p.body).filter(Boolean);
    const okShape = bodies.length === periodic.length
      && bodies.every((b) => typeof b.positionSeconds === 'number' && typeof b.durationSeconds === 'number'
        && b.positionSeconds >= 0 && b.durationSeconds > 600);
    check('corpo {positionSeconds, durationSeconds} finito e plausível', okShape, bodies);
    const okDuration = bodies.length > 0 && bodies.every((b) => b.durationSeconds === bodies[0].durationSeconds);
    check('duração estável entre batidas (vem do probe, não do buffer)', okDuration, bodies);
    const okProgress = bodies.length >= 2
      && bodies[bodies.length - 1].positionSeconds > bodies[0].positionSeconds
      && bodies[bodies.length - 1].positionSeconds <= after.currentTime + 2;
    check('a posição acompanha o playhead', okProgress,
      { bodies, currentTime: after.currentTime });

    // pause: o retrato do instante sai na hora
    const beforePause = received.length;
    await page.evaluate(() => document.querySelector('#video').pause());
    await sleep(2500);
    const pausePost = received.slice(beforePause);
    check('pause manda o progresso sem esperar 15 s', pausePost.length >= 1,
      { count: pausePost.length, last: received[received.length - 1] });
    if (pausePost.length) {
      const last = pausePost[pausePost.length - 1];
      check('o POST do pause tem o corpo do instante',
        last.body && last.body.positionSeconds > 0 && last.body.durationSeconds > 600, last.body);
    }

    // pagehide: sair da página também entrega o último instante
    const beforeLeave = received.length;
    await page.goto('about:blank', { waitUntil: 'domcontentloaded' });
    await sleep(1500);
    check('pagehide manda o progresso', received.length > beforeLeave,
      { before: beforeLeave, after: received.length });
    await page.close();
    check('nenhum erro de página durante o report', first.errors.length === 0, first.errors);

    /* ------------------------------------- 3. translate=1 e o toggle pelo OK */
    const second = await newPage(browser);
    const tpage = second.page;
    await tpage.goto(
      `${BASE}/?local=${refOf(TRANSLATE_FILE)}&autoplay=0&translate=1${tokenQs}`,
      { waitUntil: 'domcontentloaded' });
    // A lista de faixas vem do probe; a tradução é publicada depois do POST.
    await sleep(14000);

    const subs = await tpage.evaluate(() => {
      const tracks = (window.LP && window.LP.subtitleTracks) ? window.LP.subtitleTracks() : [];
      const btn = document.querySelector('#subs-toggle');
      const sel = document.querySelector('#subs-select');
      const menu = document.querySelector('#subs-menu');
      return {
        tracks,
        translated: tracks.filter((t) => t.translated).map((t) => String(t.id)),
        current: window.LP.subtitle(),
        selectValue: sel ? String(sel.value) : '',
        selectHidden: sel ? !!sel.hidden : true,
        aria: btn ? btn.getAttribute('aria-label') : '',
        menuHidden: menu ? !!menu.hidden : true,
        focusable: btn ? (btn.offsetParent !== null) : false
      };
    });
    check('translate=1 publicou a rendition PT-BR', subs.translated.length === 1,
      subs.tracks.map((t) => `${t.id}:${t.label}${t.translated ? '*' : ''}`));
    check('a legenda começa no PT-BR (tradução ligada)', subs.selectValue === subs.translated[0],
      { selectValue: subs.selectValue, current: subs.current, translated: subs.translated });
    check('aria-label em PT-BR no botão de legenda',
      /legenda/i.test(subs.aria) && /PT-BR/.test(subs.aria), subs.aria);

    // OK no controle: foco no botão e Enter (é o caminho do D-pad, não o clique)
    await tpage.evaluate(() => {
      const btn = document.querySelector('#subs-toggle');
      if (btn) btn.focus();
    });
    await sleep(300);
    await tpage.keyboard.press('Enter');
    await sleep(1200);
    const afterFirst = await tpage.evaluate(() => ({
      value: String(document.querySelector('#subs-select').value),
      current: window.LP.subtitle(),
      menuHidden: !!document.querySelector('#subs-menu').hidden
    }));
    check('OK alterna PT-BR -> original', afterFirst.value !== subs.translated[0]
      && subs.translated.indexOf(afterFirst.value) < 0, { afterFirst, before: subs.current });
    check('o menu NÃO abre nesse OK (o botão alterna a faixa)', afterFirst.menuHidden === true, afterFirst);

    await tpage.keyboard.press('Enter');
    await sleep(1200);
    const afterSecond = await tpage.evaluate(() => ({
      value: String(document.querySelector('#subs-select').value),
      current: window.LP.subtitle()
    }));
    check('OK de volta: original -> PT-BR', afterSecond.value === subs.translated[0],
      { afterSecond, translated: subs.translated });
    await tpage.close();
    check('nenhum pageerror durante a tradução', second.errors.length === 0,
      { errors: second.errors, console: second.consoleErrors });

    /* ---------------------------------- 4. report quebrado não quebra o play */
    const third = await newPage(browser);
    const bpage = third.page;
    await bpage.goto(
      `${BASE}/?local=${refOf(FILE)}&autoplay=1&report=${encodeURIComponent('http://127.0.0.1:1/dead')}${tokenQs}`,
      { waitUntil: 'domcontentloaded' });
    await sleep(11000);
    const broken = await videoState(bpage);
    check('report em porta fechada não para o vídeo', broken.currentTime > 0 && !broken.paused, broken);
    check('falha do report é silenciosa (nenhum pageerror)', third.errors.length === 0,
      { errors: third.errors, console: third.consoleErrors });
    await bpage.close();
  } finally {
    await browser.close();
    server.close();
  }

  if (fails.length) {
    console.log('\nFALHAS:');
    for (const f of fails) console.log(' - ' + f.name + ' :: ' + JSON.stringify(f.info));
    process.exit(1);
  }
  console.log('\nPOSTs recebidos pelo receptor local:');
  for (const p of received) {
    console.log('  ' + p.method + ' ' + p.path + ' :: ' + p.raw
      + ' :: token=' + (p.token ? p.token.slice(0, 6) + '…' : '(vazio)')
      + ' :: ' + p.contentType);
  }
  console.log('\nTODOS OS CHECKS OK (' + received.length + ' POSTs recebidos)');
})().catch((err) => {
  console.error('erro no harness:', err);
  process.exit(2);
});
