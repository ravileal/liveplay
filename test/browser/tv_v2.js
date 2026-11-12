const puppeteer = require('puppeteer-core');
const OUT = require('os').tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };
const CH = [{ start: 0, end: 90, title: 'Inicio' }, { start: 600, end: 1200, title: 'Parte B' }, { start: 1330, end: 1400, title: 'Encerramento' }];
const browser = () => puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: 'new', protocolTimeout: 40000,
  args: ['--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--hide-scrollbars','--autoplay-policy=no-user-gesture-required'] });

(async () => {
  const b = await browser();
  /* ---------------- A. TV (modo travado) ---------------- */
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e.message)));
  await p.setRequestInterception(true);
  p.on('request', (r) => {
    if (/\/markers(\?|$)/.test(r.url())) {
      return r.respond({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ duration: 1420, source: 'chapters', chapters: CH, intro: { start: 0, end: 90 }, outro: { start: 1330, end: 1400 } }) });
    }
    r.continue();
  });
  await p.setViewport({ width: 1920, height: 1080 });
  await p.goto('http://127.0.0.1:8099/?tv=1', { waitUntil: 'domcontentloaded' });
  await sleep(2800);

  const tv = await p.evaluate(() => ({
    view: document.body.className,
    formHidden: document.getElementById('magnet-form').hidden,
    switchHidden: document.querySelector('.view-switch').hidden,
    n: document.querySelectorAll('#torrents .torrent').length,
    cursor: [...document.querySelectorAll('#torrents .torrent')].findIndex((c) => c.classList.contains('is-cursor')),
    cols: getComputedStyle(document.getElementById('torrents')).gridTemplateColumns.split(' ').length,
  }));
  check('TV entra direto na estante', /view-tv/.test(tv.view), tv);
  check('estante não tem campo de magnet nem seletor', tv.formHidden === true && tv.switchHidden === true, tv);
  check('primeiro cartão já vem com o cursor', tv.cursor === 0 && tv.n > 2, tv);

  const cursorInfo = () => p.evaluate(() => {
    const all = [...document.querySelectorAll('#torrents .torrent')];
    const i = all.findIndex((c) => c.classList.contains('is-cursor'));
    const po = all[i] && all[i].querySelector('.t-poster');
    return { i, n: all.length, hash: po ? po.getAttribute('data-hash') : '', cols: getComputedStyle(document.getElementById('torrents')).gridTemplateColumns.split(' ').length,
      shadow: po ? getComputedStyle(po).boxShadow : '' };
  });
  const c0 = await cursorInfo();
  check('cursor tem contorno visível', /rgb/.test(c0.shadow || ''), c0);
  await p.keyboard.press('ArrowRight'); await sleep(350);
  const c1 = await cursorInfo();
  check('→ anda um cartão', c1.i === c0.i + 1, { c0, c1 });
  await p.keyboard.press('ArrowDown'); await sleep(350);
  const c2 = await cursorInfo();
  // Numa fileira de 4 colunas com 4 cartões, ↓ satura no último.
  check('↓ pula uma linha inteira', c2.i === Math.min(c1.i + c1.cols, c2.n - 1), { c1, c2 });
  await p.keyboard.press('ArrowLeft'); await sleep(350);
  const c3 = await cursorInfo();
  check('← volta um cartão', c3.i === c2.i - 1, { c2, c3 });

  // OK abre o episódio em foco
  const before = c3.hash;
  await p.keyboard.press('Enter');
  for (let i = 0; i < 12; i++) { await sleep(1200); if (await p.evaluate(() => document.getElementById('video').currentTime > 1)) break; }
  const opened = await p.evaluate(() => ({ open: !document.getElementById('player').hidden,
    closeHidden: document.getElementById('player-close').hidden,
    title: document.getElementById('player-title').textContent.slice(0, 30) }));
  check('OK dá play no episódio em foco', opened.open === true && before.length === 40, { before, opened });
  check('no modo TV o X do canto não existe', opened.closeHidden === true, opened);

  // voltar do controle fecha o player e devolve o cursor
  await p.evaluate(() => { const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }); document.dispatchEvent(e); });
  await sleep(700);
  const afterClose = await p.evaluate(() => ({ open: !document.getElementById('player').hidden,
    cursor: [...document.querySelectorAll('#torrents .torrent')].findIndex((c) => c.classList.contains('is-cursor')) }));
  check('voltar fecha o player e o cursor continua', afterClose.open === false && afterClose.cursor >= 0, afterClose);
  await p.keyboard.press('ArrowRight'); await sleep(300);
  check('setas voltam a mover o cursor depois do player',
    (await cursorInfo()).i === afterClose.cursor + 1, await cursorInfo());
  await p.screenshot({ path: OUT + '/tv_library.png' });

  /* ---------------- C. itens do player (desktop) ---------------- */
  const d = await b.newPage();
  d.on('pageerror', (e) => errs.push('desktop: ' + String(e.message)));
  await d.setRequestInterception(true);
  d.on('request', (r) => {
    if (/\/markers(\?|$)/.test(r.url())) {
      return r.respond({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ duration: 1420, source: 'chapters', chapters: CH, intro: { start: 0, end: 90 }, outro: { start: 1330, end: 1400 } }) });
    }
    r.continue();
  });
  await d.setViewport({ width: 1920, height: 1080 });
  await d.goto('http://127.0.0.1:8099/', { waitUntil: 'domcontentloaded' });
  await sleep(2500);
  await d.evaluate(() => document.querySelector('#torrents .t-poster').click());
  for (let i = 0; i < 12; i++) { await sleep(1200); if (await d.evaluate(() => document.getElementById('video').currentTime > 1)) break; }
  await d.evaluate(() => window.LPChrome.show());
  await sleep(500);

  // 1. seleção da barra sem caixa
  await d.evaluate(() => document.getElementById('pl-play').focus());
  await sleep(150);
  await d.keyboard.press('ArrowUp');
  await sleep(400);
  const bar = await d.evaluate(() => {
    const el = document.getElementById('pl-seek');
    const tr = el.querySelector('.pl-seek-track');
    return { active: document.activeElement.id, plate: getComputedStyle(el).boxShadow,
      h: Math.round(tr.getBoundingClientRect().height), thumb: Math.round(el.querySelector('.pl-seek-thumb').getBoundingClientRect().width) };
  });
  check('barra selecionada cresce e não ganha caixa', bar.active === 'pl-seek' && bar.plate === 'none' && bar.h > 8, bar);
  check('bolinha da barra fica maior', bar.thumb >= 20, bar);

  // 10. volume: ↑ barra, ↓ seções
  await d.evaluate(() => document.getElementById('pl-mute').focus());
  await sleep(150);
  await d.keyboard.press('ArrowUp'); await sleep(300);
  check('↑ no volume vai para a barra', await d.evaluate(() => document.activeElement.id) === 'pl-seek', null);
  await d.evaluate(() => document.getElementById('pl-mute').focus());
  await sleep(150);
  await d.keyboard.press('ArrowDown'); await sleep(900);
  const strip = await d.evaluate(() => ({ open: !!document.getElementById('seek-chapters'),
    cards: document.querySelectorAll('#seek-chapters .seek-strip-card').length }));
  check('↓ no volume abre as seções', strip.open === true && strip.cards >= 2, strip);
  await d.evaluate(() => window.LPStrip.close());
  await sleep(500);

  // 2. ↓ na barra devolve o foco ao item de onde o usuário saiu
  await d.evaluate(() => document.getElementById('pl-back').focus());
  await sleep(150);
  await d.keyboard.press('ArrowUp'); await sleep(300);
  await d.keyboard.press('ArrowDown'); await sleep(350);
  const last = await d.evaluate(() => ({ active: document.activeElement.id,
    strip: !!document.getElementById('seek-chapters') }));
  check('↓ na barra volta ao botão de origem (não às seções)',
    last.active === 'pl-back' && !last.strip, last);

  // ... e de HUD oculta, ↓ desce para o topo da coluna (pill ou barra)
  await d.evaluate(() => window.LPChrome.hide());
  await sleep(400);
  await d.keyboard.press('ArrowDown'); await sleep(400);
  const afterHide = await d.evaluate(() => {
    const pill = window.LPPills && window.LPPills.top ? window.LPPills.top() : null;
    return { active: document.activeElement.id, hidden: window.LPChrome.hidden(),
      expected: pill ? pill.id : 'pl-seek' };
  });
  check('de HUD oculta, ↓ seleciona a pill ou a barra',
    afterHide.active === afterHide.expected && afterHide.hidden === false, afterHide);

  // 4. legenda mais alta na TV
  await d.evaluate(async () => {
    const sel = document.getElementById('subs-select');
    for (let i = 0; i < 20 && sel.options.length < 2; i++) await new Promise(r => setTimeout(r, 400));
    const pt = [...sel.options].find((o) => /Portugu/i.test(o.textContent));
    if (pt) { sel.value = pt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    const v = document.getElementById('video'); v.currentTime = 8; try { await v.play(); } catch (e) {}
  });
  let land = null;
  for (let i = 0; i < 30; i++) {
    await d.evaluate(() => window.LPChrome.hide());
    await sleep(500);
    land = await d.evaluate(() => {
      const c = document.querySelector('.pl-captions');
      if (!c || !c.textContent.trim()) return null;
      const r = c.getBoundingClientRect();
      return { gap: Math.round(window.innerHeight - r.bottom), vh: window.innerHeight, px: parseFloat(getComputedStyle(c).fontSize) };
    });
    if (land) break;
  }
  check('legenda da TV sobe (~7,5% da altura)', !!land && land.gap >= 60 && land.gap <= 100, land);

  /* ---------------- B. modo opcional fora da TV ---------------- */
  await d.evaluate(() => { window.LP.close(); });
  await sleep(600);
  await d.click('#view-tv');
  await sleep(600);
  const opt = await d.evaluate(() => ({ view: document.body.className,
    formHidden: document.getElementById('magnet-form').hidden,
    cursor: [...document.querySelectorAll('#torrents .torrent')].findIndex((c) => c.classList.contains('is-cursor')) }));
  check('"Controle" é opcional fora da TV (esconde o magnet)', /view-tv/.test(opt.view) && opt.formHidden === true, opt);
  await d.keyboard.press('ArrowRight');
  await sleep(300);
  const moved = await d.evaluate(() => [...document.querySelectorAll('#torrents .torrent')].findIndex((c) => c.classList.contains('is-cursor')));
  check('setas movem o cursor no modo opcional', moved === opt.cursor + 1, { opt, moved });
  await d.evaluate(() => document.getElementById('view-grid').click());
  await sleep(500);
  const back = await d.evaluate(() => ({ view: document.body.className, formHidden: document.getElementById('magnet-form').hidden,
    switchHidden: document.querySelector('.view-switch').hidden }));
  check('voltar para Grade devolve o campo de magnet', /view-grid/.test(back.view) && back.formHidden === false && back.switchHidden === false, back);
  await d.screenshot({ path: OUT + '/home_opt_tv.png' });

  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
