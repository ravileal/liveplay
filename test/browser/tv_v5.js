const puppeteer = require('puppeteer-core');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };
const CH = [{ start: 0, end: 90, title: 'Abertura' }, { start: 600, end: 1200, title: 'Parte B' }, { start: 1330, end: 1400, title: 'Fim' }];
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
        body: JSON.stringify({ duration: 1420, source: 'chapters', chapters: CH, intro: null, outro: null }) });
    }
    r.continue();
  });
  await p.setViewport({ width: 1920, height: 1080 });
  await p.goto('http://127.0.0.1:8099/', { waitUntil: 'domcontentloaded' });
  await sleep(2400);
  // deixa uma marca de "assistido" para a barra da thumb
  await p.evaluate(() => {
    const hash = document.querySelector('#torrents .t-poster').getAttribute('data-hash');
    const main = [...document.querySelectorAll('#torrents .torrent')][0];
    localStorage.setItem('tp.pct.' + hash + ':0', '0.42');
    localStorage.setItem('tp.pos.' + hash + ':0', '600');
  });
  await p.reload({ waitUntil: 'domcontentloaded' });
  await sleep(2600);
  const bars = await p.evaluate(() => {
    const card = document.querySelector('#torrents .torrent');
    const poster = card.querySelector('.t-poster');
    const w = card.querySelector('.t-watch');
    const pr = poster.getBoundingClientRect(), wr = w.getBoundingClientRect();
    return { hide: w.hidden, h: Math.round(wr.height), bottomGap: Math.round(pr.bottom - wr.bottom),
      fill: w.querySelector('.t-watch-fill').style.width, wide: Math.round(wr.width), posterW: Math.round(pr.width) };
  });
  check('barra de visualização colada no pé da miniatura', bars.hide === false && bars.bottomGap === 0 && bars.h === 5, bars);
  check('barra de visualização ocupa a largura toda da base', parseFloat(bars.fill) > 40 && bars.wide === bars.posterW, bars);

  await p.evaluate(() => document.querySelector('#torrents .t-poster').click());
  for (let i = 0; i < 14; i++) { await sleep(1200); if (await p.evaluate(() => document.getElementById('video').currentTime > 1)) break; }

  /* peek do painel de sessões */
  await p.evaluate(() => { window.LPChrome.show(); document.activeElement.blur(); });
  await sleep(700);
  const peek = await p.evaluate(() => {
    const pk = document.getElementById('seek-peek');
    const st = document.getElementById('pl-stage');
    if (!pk) return { missing: true };
    const pr = pk.getBoundingClientRect(), sr = st.getBoundingClientRect();
    const card = pk.querySelector('.seek-peek-card');
    return { hidden: pk.hidden, h: Math.round(pr.height), gapBottom: Math.round(sr.bottom - pr.bottom),
      cardH: card ? Math.round(card.getBoundingClientRect().height) : 0,
      visible: getComputedStyle(pk).opacity };
  });
  // 32 px = 20 px de respiro (como no painel aberto) + 12 px de thumb.
  check('pé do painel de sessões na borda de baixo (respiro + 12 px de thumb)',
    peek.hidden === false && peek.h === 32 && peek.cardH >= 10 && peek.cardH <= 13 && Math.abs(peek.gapBottom) <= 1, peek);
  await p.evaluate(() => window.LPChrome.hide());
  await sleep(500);
  const peekIdle = await p.evaluate(() => getComputedStyle(document.getElementById('seek-peek')).opacity);
  check('com a HUD oculta o peek some', peekIdle === '0', { peekIdle });
  await p.evaluate(() => window.LPChrome.show());
  await sleep(500);

  /* ↓ depois do reveal: barra -> pause */
  await p.evaluate(() => window.LPChrome.hide());
  await sleep(400);
  await p.keyboard.press('ArrowDown'); await sleep(400);
  const step1 = await p.evaluate(() => document.activeElement.id);
  await p.keyboard.press('ArrowDown'); await sleep(400);
  const step2 = await p.evaluate(() => document.activeElement.id);
  check('↓ de HUD oculta vai para a barra', step1 === 'pl-seek', { step1, step2 });
  check('↓ de novo vai para o play/pause', step2 === 'pl-play', { step1, step2 });

  /* pill -> ↓ barra -> ↓ pause (página com abertura detectada) */
  const p2 = await b.newPage();
  p2.on('pageerror', (e) => errs.push('pill: ' + String(e.message)));
  await p2.setRequestInterception(true);
  p2.on('request', (r) => {
    if (/\/markers(\?|$)/.test(r.url())) {
      return r.respond({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ duration: 1420, source: 'chapters', chapters: CH,
          intro: { start: 0, end: 90 }, outro: null }) });
    }
    r.continue();
  });
  await p2.setViewport({ width: 1920, height: 1080 });
  await p2.goto('http://127.0.0.1:8099/', { waitUntil: 'domcontentloaded' });
  await sleep(2400);
  await p2.evaluate(() => document.querySelector('#torrents .t-poster').click());
  for (let i = 0; i < 14; i++) { await sleep(1200); if (await p2.evaluate(() => document.getElementById('video').currentTime > 1)) break; }
  await p2.evaluate(async () => {
    const v = document.getElementById('video');
    v.currentTime = 400; await new Promise(r => setTimeout(r, 800));
    v.currentTime = 20;  await new Promise(r => setTimeout(r, 1000));
    window.LPChrome.show();
    document.activeElement.blur();
  });
  await sleep(900);
  const pill = await p2.evaluate(() => {
    const x = window.LPPills.top();
    return { id: x ? x.id : null, active: document.activeElement.id,
      visible: !document.getElementById('seek-skip-intro').hidden };
  });
  if (pill.visible) {
    await p2.evaluate(() => window.LPChrome.hide());
    await sleep(400);
    await p2.keyboard.press('ArrowDown'); await sleep(400);
    const p1 = await p2.evaluate(() => document.activeElement.id);
    await p2.keyboard.press('ArrowDown'); await sleep(400);
    const p2b = await p2.evaluate(() => document.activeElement.id);
    await p2.keyboard.press('ArrowDown'); await sleep(400);
    const p3 = await p2.evaluate(() => document.activeElement.id);
    check('↓ de HUD oculta pega a pill', p1 === 'seek-skip-intro', { p1, p2b, p3 });
    check('↓ da pill vai para a barra', p2b === 'pl-seek', { p1, p2b, p3 });
    check('↓ da barra vai para o play/pause', p3 === 'pl-play', { p1, p2b, p3 });
  } else {
    check('pill de abertura disponível para o teste', false, pill);
  }
  await p2.close();

  /* menu de legendas: janela centrada no item selecionado */
  const menu = await p.evaluate(async () => {
    const sel = document.getElementById('subs-select');
    for (let i = 0; i < 25 && sel.options.length < 2; i++) await new Promise(r => setTimeout(r, 400));
    const pt = [...sel.options].find((o) => /Portugu/i.test(o.textContent));
    if (pt) { sel.value = pt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    await new Promise(r => setTimeout(r, 1000));
    const box = document.getElementById('subs-menu');
    box.style.maxHeight = '54px';        // força o scroll numa lista de 3
    box.style.overflowY = 'auto';
    window.LPChrome.show();
    document.getElementById('subs-toggle').focus();
    return { opts: sel.options.length };
  });
  await sleep(300);
  await p.keyboard.press('Enter');
  await sleep(700);
  const centered = await p.evaluate(() => {
    const box = document.getElementById('subs-menu');
    const it = [...box.querySelectorAll('li')].find((i) => i.classList.contains('is-focus'));
    if (!it) return { none: true };
    const br = box.getBoundingClientRect(), ir = it.getBoundingClientRect();
    return { delta: Math.round((ir.top + ir.height / 2) - (br.top + br.height / 2)),
      scroll: box.scrollTop, scrollable: box.scrollHeight > box.clientHeight + 1,
      label: (it.textContent || '').trim().slice(0, 16) };
  });
  check('a janela do menu centraliza o item selecionado',
    centered.scrollable === true && Math.abs(centered.delta) <= 18, centered);
  await p.keyboard.press('Escape'); await sleep(300);

  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
