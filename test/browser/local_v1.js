/* test/browser/local_v1.js — arquivo da biblioteca (?local=<ref>) e o botão "Fechar" no iframe.
 *
 *   cd test/browser
 *   PLAYER_BASE=http://127.0.0.1:8498 PLAYER_TOKEN=... node local_v1.js
 *
 * Duas coisas que só o navegador prova:
 *
 * 1. `?local=<ref>&autoplay=1` abre o player direto no arquivo que já está no
 *    disco — sem formulário de magnet, sem estante de torrents e sem o overlay
 *    "Aguardando dados" (que é vocabulário de peça faltando). O master.m3u8 é
 *    pedido de verdade e responde 200.
 * 2. O botão "Fechar" existe em página cheia e NÃO existe quando o player está
 *    embutido num iframe: fechar de dentro do iframe não fecha o overlay de quem
 *    embute, então quem fecha é o modal do tracker.
 *
 * O arquivo tem de estar dentro do LIBRARY_ROOT do player. Padrão: o episódio de
 * Tokyo Revengers do sandbox (montado em /animes, somente leitura).
 */
const puppeteer = require('puppeteer-core');

const BASE = (process.env.PLAYER_BASE || 'http://127.0.0.1:8498').replace(/\/+$/, '');
const TOKEN = process.env.PLAYER_TOKEN || '';
const FILE = process.env.LOCAL_PATH
  || '/animes/Tokyo Revengers/Season 4/Tokyo Revengers - S04E06 - Shows Her Color HDTV-1080p.mkv';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (name, ok, info) => {
  if (!ok) fails.push({ name, info });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(info)));
};

const REF = Buffer.from(FILE, 'utf8').toString('base64url');
const LOCAL_URL = `${BASE}/?local=${REF}&autoplay=1` + (TOKEN ? `&token=${encodeURIComponent(TOKEN)}` : '');

(async () => {
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/chromium',
    headless: 'new',
    protocolTimeout: 60000,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars',
      '--autoplay-policy=no-user-gesture-required']
  });

  /* ------------------------------------------------ 1. página cheia (top) */
  const page = await browser.newPage();
  const errors = [];
  const masterHits = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('response', (res) => {
    const url = res.url();
    if (url.includes('/hls/local/')) masterHits.push({ url, status: res.status() });
  });
  await page.setViewport({ width: 1280, height: 900 });
  await page.goto(LOCAL_URL, { waitUntil: 'domcontentloaded' });
  await sleep(9000);

  const top = await page.evaluate(() => {
    const shown = (el) => {
      if (!el) return false;
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && el.offsetWidth > 0;
    };
    const player = document.getElementById('player');
    return {
      bodyClass: document.body.className,
      playerOpen: !!player && !player.hidden,
      title: (document.getElementById('player-title') || {}).textContent || '',
      closeShown: shown(document.getElementById('player-close')),
      formShown: shown(document.getElementById('magnet-form')),
      shelfShown: shown(document.querySelector('section.section')),
      waitingShown: shown(document.getElementById('pl-waiting'))
    };
  });

  check('top-level: o player abre sozinho no arquivo', top.playerOpen === true, top);
  check('top-level: sem formulário de magnet', top.formShown === false, top);
  check('top-level: sem estante de torrents', top.shelfShown === false, top);
  check('top-level: modo local marcado no body', /pl-local/.test(top.bodyClass), top.bodyClass);
  check('top-level: título é o nome do arquivo', /S04E06/.test(top.title), top.title);
  check('top-level: botão Fechar visível em página cheia', top.closeShown === true, top);
  check('top-level: sem overlay "Aguardando dados"', top.waitingShown === false, top);
  const master = masterHits.filter((h) => /\/master\.m3u8(\?|$)/.test(h.url));
  const segments = masterHits.filter((h) => /\/seg\d+\.m4s(\?|$)/.test(h.url));
  check('top-level: master.m3u8 do arquivo respondeu 200',
    master.some((h) => h.status === 200), master.map((h) => h.status));
  check('top-level: ao menos um segmento do arquivo respondeu 200',
    segments.some((h) => h.status === 200), segments.map((h) => h.status));
  check('top-level: nenhum erro no console', errors.length === 0, errors);
  await page.screenshot({ path: require('os').tmpdir() + '/local_top.png' });
  await page.close();

  /* --------------------------------------------------- 2. dentro do iframe */
  const host = await browser.newPage();
  const hostErrors = [];
  host.on('pageerror', (e) => hostErrors.push(String(e.message)));
  await host.setViewport({ width: 1280, height: 900 });
  await host.setContent(
    `<!doctype html><meta charset="utf-8"><title>tracker</title>` +
    `<body style="margin:0"><iframe id="pl" src="${LOCAL_URL}" ` +
    `style="width:1200px;height:760px;border:0" allow="autoplay; fullscreen"></iframe></body>`);
  await sleep(9000);

  const frames = host.frames().filter((f) => f.url().includes('local='));
  check('iframe: o player carregou dentro do frame', frames.length > 0, host.frames().map((f) => f.url()));
  let inner = null;
  if (frames.length > 0) {
    inner = await frames[0].evaluate(() => {
      const close = document.getElementById('player-close');
      const player = document.getElementById('player');
      const s = close ? getComputedStyle(close) : null;
      return {
        bodyClass: document.body.className,
        playerOpen: !!player && !player.hidden,
        closeExists: !!close,
        closeDisplay: s ? s.display : 'absent',
        closeHiddenAttr: close ? close.hidden === true : null,
        closeWidth: close ? close.offsetWidth : 0,
        embeddedFlag: window.self !== window.top
      };
    });
  }
  check('iframe: a página sabe que está embutida', inner && inner.embeddedFlag === true, inner);
  check('iframe: o player abriu no arquivo', inner && inner.playerOpen === true, inner);
  check('iframe: o body carrega pl-embedded', inner && /pl-embedded/.test(inner.bodyClass), inner);
  // The package does not render a close button when the host passed no
  // onClose — inside a frame the host's modal owns closing, so "absent" is the
  // contract, and "present but hidden" is the same answer from an older build.
  check('iframe: sem botão Fechar (o host fecha)',
    inner && (inner.closeExists === false || (inner.closeDisplay === 'none' && inner.closeWidth === 0)), inner);
  await host.screenshot({ path: require('os').tmpdir() + '/local_iframe.png' });
  await host.close();

  await browser.close();

  if (fails.length === 0) {
    console.log('TODOS OS CHECKS OK');
  } else {
    console.log(JSON.stringify(fails, null, 2));
    process.exitCode = 1;
  }
})().catch((e) => { console.log('ERRO: ' + (e && e.stack || e)); process.exitCode = 1; });
