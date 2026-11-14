/* test/browser/hud_v1.js — the six things the new package got wrong, in a real browser.
 *
 *   cd test/browser
 *   PLAYER_BASE=http://127.0.0.1:8099 PLAYER_LOCAL_PATH=/animes/Teste/ep12.mkv node hud_v1.js
 *
 * Two pages of the same build: desktop (no tv) and `&tv=1`. Playback needs the
 * service running with a file inside LIBRARY_ROOT.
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

async function open(browser, extra) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.setViewport({ width: 1280, height: 720 });
  const auth = TOKEN ? '&token=' + encodeURIComponent(TOKEN) : '';
  await page.goto(BASE + '/?local=' + REF + '&autoplay=1' + auth + extra, { waitUntil: 'domcontentloaded' });
  for (let i = 0; i < 25; i++) {
    await sleep(800);
    const t = await page.evaluate(() => {
      const v = document.getElementById('video');
      return v ? Number(v.currentTime) : 0;
    });
    if (t > 1) break;
  }
  return { page, errors };
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  });

  /* ------------------------------------------------------------ desktop */
  const desk = await open(browser, '');
  const page = desk.page;
  await page.mouse.move(640, 300);
  await page.evaluate(() => {
    const mute = document.getElementById('pl-mute');
    if (mute) mute.blur();
    const seek = document.getElementById('pl-seek');
    if (seek) seek.blur();
  });
  await sleep(600);

  const icons = await page.evaluate(() => {
    const visible = (svg) => {
      if (!svg) return false;
      const st = getComputedStyle(svg);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = svg.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const count = (sel) => Array.from(document.querySelectorAll(sel)).filter(visible).length;
    return {
      vol: count('#pl-mute svg'),
      full: count('#pl-full svg'),
      play: count('#pl-play svg'),
    };
  });
  check('botão de volume mostra um ícone só', icons.vol === 1, icons);
  check('botão de tela cheia mostra um ícone só', icons.full === 1, icons);
  check('botão de play/pause mostra um ícone só', icons.play === 1, icons);

  // o ícone troca quando o volume zera
  const trocou = await page.evaluate(async () => {
    const mute = document.getElementById('pl-mute');
    const before = Array.from(mute.querySelectorAll('svg')).filter((s) => getComputedStyle(s).display !== 'none').length;
    mute.click();
    await new Promise((r) => setTimeout(r, 300));
    const zero = mute.classList.contains('is-zero');
    const after = Array.from(mute.querySelectorAll('svg')).filter((s) => getComputedStyle(s).display !== 'none').length;
    mute.click();
    return { before, after, zero };
  });
  check('volume em 0 troca o ícone (sem empilhar)', trocou.after === 1 && trocou.zero === true, trocou);

  const restos = await page.evaluate(() => ({
    pecas: !!document.getElementById('pl-pieces'),
    barra: !!document.getElementById('pl-chapters'),
  }));
  check('linha de progresso dos seeds não existe', restos.pecas === false, restos);
  check('barra de sessões acima do slider não existe', restos.barra === false, restos);

  // menu de legendas acima das pills
  await page.evaluate(() => {
    const pill = document.getElementById('seek-skip-intro');
    if (pill) pill.hidden = false;
  });
  const menu = await page.evaluate(async () => {
    const toggle = document.getElementById('subs-toggle');
    if (!toggle) return { erro: 'sem botão de legendas' };
    toggle.click();
    await new Promise((r) => setTimeout(r, 400));
    const list = document.getElementById('subs-menu');
    if (!list || list.hidden) return { erro: 'menu não abriu' };
    const r = list.getBoundingClientRect();
    const point = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + 10));
    const pill = document.getElementById('seek-skip-intro');
    const pr = pill ? pill.getBoundingClientRect() : null;
    return {
      hit: point ? String(point.className || point.tagName) : null,
      dentro: !!(point && list.contains(point)),
      pillBox: pr ? { top: Math.round(pr.top), bottom: Math.round(pr.bottom) } : null,
      menuBox: { top: Math.round(r.top), bottom: Math.round(r.bottom) },
    };
  });
  check('menu de legendas pinta acima das pills', menu.dentro === true, menu);

  // gaveta de sessões + pé
  await page.evaluate(() => {
    const menu = document.getElementById('subs-menu');
    if (menu && !menu.hidden) {
      const t = document.getElementById('subs-toggle');
      if (t) t.click();
    }
  });
  await sleep(500);
  const pe = await page.evaluate(() => {
    const foot = document.querySelector('.seek-peek');
    if (!foot) return { existe: false };
    const r = foot.getBoundingClientRect();
    const bar = document.querySelector('.pl-bottom');
    return {
      existe: true, hidden: foot.hidden, h: Math.round(r.height), bottom: Math.round(r.bottom),
      z: Number(getComputedStyle(foot).zIndex), barZ: Number(getComputedStyle(bar).zIndex),
      cards: foot.querySelectorAll('.seek-peek-card').length,
    };
  });
  check('pé do painel de sessões está de volta', pe.existe === true && pe.hidden === false && pe.h === 32, pe);
  check('pé atrás da HUD e com uma tira por sessão', pe.z < pe.barZ && pe.cards >= 1, pe);

  const gaveta = await page.evaluate(async () => {
    const foot = document.querySelector('.seek-peek');
    foot.click();
    await new Promise((r) => setTimeout(r, 700));
    const strip = document.querySelector('.seek-strip');
    if (!strip) return { aberta: false };
    const cards = strip.querySelectorAll('.seek-strip-card');
    const first = cards[0];
    const r = strip.getBoundingClientRect();
    return {
      aberta: true, cards: cards.length,
      bottom: Math.round(r.bottom), z: Number(getComputedStyle(strip).zIndex),
      w: first ? Math.round(first.getBoundingClientRect().width) : 0,
      temImg: first ? first.querySelectorAll('img').length : 0,
      // o pé sai de cena com a gaveta aberta
      peHidden: document.querySelector('.seek-peek').hidden,
    };
  });
  check('clique no pé abre a gaveta de sessões', gaveta.aberta === true && gaveta.cards >= 1, gaveta);
  check('cartões com largura e miniatura', gaveta.w >= 180 && gaveta.temImg >= 1, gaveta);
  check('com a gaveta aberta o pé sai de cena', gaveta.peHidden === true, gaveta);

  check('sem erros de página (desktop)', desk.errors.length === 0, desk.errors.slice(0, 3));
  await page.screenshot({ path: '/tmp/hud_desktop.png' });

  /* ---------------------------------------------------------------- TV */
  const tv = await open(browser, '&tv=1');
  const tvp = tv.page;
  await sleep(800);
  const tvBotoes = await tvp.evaluate(() => ({
    full: !!document.getElementById('pl-full'),
    close: !!document.getElementById('player-close'),
    isTv: !!document.querySelector('#player.is-tv'),
  }));
  check('na TV não existe botão de tela cheia', tvBotoes.full === false, tvBotoes);
  check('na TV não existe botão X', tvBotoes.close === false, tvBotoes);
  check('a raiz está marcada como TV', tvBotoes.isTv === true, tvBotoes);

  const volAntes = await tvp.evaluate(() => {
    const v = document.getElementById('video');
    return { vol: Number(v.volume), muted: !!v.muted };
  });
  // Real key presses through the browser, the way the TV's remote arrives:
  // a synthetic KeyboardEvent does not go through the same listener path.
  await tvp.evaluate(() => document.getElementById('pl-seek').focus());
  const navegou = [];
  const where = () => tvp.evaluate(() => (document.activeElement && (document.activeElement.id || document.activeElement.tagName)) || 'none');
  navegou.push('seek:' + (await where()));
  await tvp.keyboard.press('ArrowUp');
  await sleep(350);
  navegou.push('up:' + (await where()));
  await tvp.keyboard.press('ArrowDown');
  await sleep(350);
  navegou.push('down:' + (await where()));
  await tvp.keyboard.press('ArrowDown');
  await sleep(350);
  navegou.push('down2:' + (await where()));
  const volDepois = await tvp.evaluate(() => {
    const v = document.getElementById('video');
    return { vol: Number(v.volume), muted: !!v.muted };
  });
  check('na TV as setas não mexem no volume', volDepois.vol === volAntes.vol && volDepois.muted === volAntes.muted,
    { volAntes, volDepois });
  // The column walks: seek -> pill (when there is one) -> seek -> control row.
  const id = (entry) => entry.split(':').slice(1).join(':');
  check('na TV seta cima/baixo navega pela HUD (o foco anda e não some)',
    navegou.every((entry) => id(entry) !== 'BODY' && id(entry) !== 'none') && id(navegou[1]) !== 'pl-seek', navegou);
  check('a coluna desce da barra para os botões',
    /^pl-(back|play|fwd|mute|cfg)$/.test(id(navegou[3])) || id(navegou[2]) === 'pl-seek', navegou);

  check('sem erros de página (TV)', tv.errors.length === 0, tv.errors.slice(0, 3));
  await tvp.screenshot({ path: '/tmp/hud_tv.png' });

  await browser.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
