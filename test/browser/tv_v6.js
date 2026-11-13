const puppeteer = require('puppeteer-core');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };
const CH = [{ start: 0, end: 90, title: 'Abertura' }, { start: 600, end: 1200, title: 'Parte B' }];
(async () => {
  const b = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: 'new', protocolTimeout: 40000,
    args: ['--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--hide-scrollbars','--autoplay-policy=no-user-gesture-required'] });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e.message)));
  await p.setRequestInterception(true);
  p.on('request', (r) => {
    if (/\/markers(\?|$)/.test(r.url())) {
      return r.respond({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ duration: 1420, source: 'chapters', chapters: CH, intro: { start: 0, end: 90 }, outro: null }) });
    }
    r.continue();
  });
  await p.setViewport({ width: 1920, height: 1080 });
  await p.goto('http://127.0.0.1:8099/', { waitUntil: 'domcontentloaded' });
  await sleep(2400);
  await p.evaluate(() => document.querySelector('#torrents .t-poster').click());
  for (let i = 0; i < 14; i++) { await sleep(1200); if (await p.evaluate(() => document.getElementById('video').currentTime > 1)) break; }
  await p.evaluate(async () => {
    const v = document.getElementById('video');
    v.currentTime = 20;
    await new Promise(r => setTimeout(r, 900));
    window.LPChrome.show();
    document.activeElement.blur();
  });
  await sleep(800);

  /* 1. pé do painel de sessões colado na borda de baixo */
  const peek = await p.evaluate(() => {
    const pk = document.getElementById('seek-peek');
    const st = document.getElementById('pl-stage');
    const bar = document.querySelector('.pl-bottom');
    const btn = document.getElementById('pl-play');
    if (!pk) return { missing: true };
    const pr = pk.getBoundingClientRect(), sr = st.getBoundingClientRect(), br = btn.getBoundingClientRect();
    return { hidden: pk.hidden, h: Math.round(pr.height),
      gapBottom: Math.round(sr.bottom - pr.bottom), overButton: pr.top < br.bottom && pr.bottom > br.top,
      barPad: getComputedStyle(bar).paddingBottom };
  });
  check('peek colado na borda de baixo da tela', peek.hidden === false && Math.abs(peek.gapBottom) <= 1, peek);
  check('peek não cobre o botão de play', peek.overButton === false, peek);

  /* 2. menu de legendas acima de tudo, inclusive da pill */
  await p.evaluate(async () => {
    const sel = document.getElementById('subs-select');
    for (let i = 0; i < 25 && sel.options.length < 2; i++) await new Promise(r => setTimeout(r, 400));
    window.LPChrome.show();
    document.getElementById('subs-toggle').focus();
  });
  await sleep(300);
  await p.keyboard.press('Enter');
  await sleep(700);
  const layers = await p.evaluate(() => {
    const bar = document.querySelector('.pl-bottom');
    const pills = document.querySelector('.seek-pills');
    const menu = document.getElementById('subs-menu');
    const open = !menu.hidden;
    // empurra a pill para cima do menu e pergunta quem está naquele pixel
    const mr = menu.getBoundingClientRect();
    const pill = document.getElementById('seek-skip-intro');
    pill.style.position = 'fixed';
    pill.style.left = Math.round(mr.left + mr.width / 2 - 40) + 'px';
    pill.style.top = Math.round(mr.top + mr.height / 2 - 14) + 'px';
    pill.style.zIndex = '9999';
    const cx = Math.round(mr.left + mr.width / 2), cy = Math.round(mr.top + mr.height / 2);
    const top = document.elementFromPoint(cx, cy);
    return { open, barZ: getComputedStyle(bar).zIndex, pillsZ: getComputedStyle(pills).zIndex,
      hit: top ? (top.id || top.className || top.tagName) : null,
      inMenu: !!(top && menu.contains(top)), cls: document.getElementById('player').className };
  });
  check('menu aberto sobe a barra acima das pills', layers.open === true && layers.barZ === '30' && +layers.pillsZ < 30, layers);
  check('menu pinta por cima da pill mesmo forçada', layers.inMenu === true, layers);
  await p.keyboard.press('Escape'); await sleep(400);
  const closed = await p.evaluate(() => document.getElementById('player').className);
  check('fechar o menu devolve a camada', !/is-menu-open/.test(closed), closed);

  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
