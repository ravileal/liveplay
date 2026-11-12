const puppeteer = require('puppeteer-core');
const OUT = require('os').tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };
const CH = [{ start: 0, end: 90, title: 'Abertura' }, { start: 600, end: 1200, title: 'Parte B' }, { start: 1330, end: 1400, title: 'Encerramento' }];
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
        body: JSON.stringify({ duration: 1420, source: 'chapters', chapters: CH, intro: { start: 0, end: 90 }, outro: { start: 1330, end: 1400 } }) });
    }
    r.continue();
  });
  await p.setViewport({ width: 1920, height: 1080 });
  await p.goto('http://127.0.0.1:8099/', { waitUntil: 'domcontentloaded' });
  await sleep(2400);
  await p.evaluate(() => document.querySelector('#torrents .t-poster').click());
  for (let i = 0; i < 14; i++) { await sleep(1200); if (await p.evaluate(() => document.getElementById('video').currentTime > 1)) break; }

  /* 3. pular abertura aparece -> recebe o foco -> Enter pula */
  // Sai da janela da abertura e volta: a pill precisa APARECER agora para o
  // foco ser reivindicado (ela já estava visível desde o início do episódio).
  await p.evaluate(async () => {
    const v = document.getElementById('video');
    v.currentTime = 300;
    await new Promise(r => setTimeout(r, 1200));
    window.LPChrome.show();
    document.activeElement.blur();
    v.currentTime = 20;
  });
  await sleep(1800);
  const pill = await p.evaluate(() => ({ visible: !document.getElementById('seek-skip-intro').hidden,
    active: document.activeElement.id }));
  check('pill de pular abertura aparece com o foco nela', pill.visible === true && pill.active === 'seek-skip-intro', pill);
  await p.keyboard.press('Enter');
  await sleep(1500);
  const skipped = await p.evaluate(() => ({ t: +document.getElementById('video').currentTime.toFixed(1),
    hidden: document.getElementById('seek-skip-intro').hidden }));
  check('Enter na pill pula a abertura', skipped.t >= 85 && skipped.hidden === true, skipped);

  /* 1. menu de legendas abre na faixa confirmada e o foco acompanha */
  await p.evaluate(async () => {
    const sel = document.getElementById('subs-select');
    for (let i = 0; i < 25 && sel.options.length < 2; i++) await new Promise(r => setTimeout(r, 400));
    const pt = [...sel.options].find((o) => /Portugu/i.test(o.textContent));
    if (pt) { sel.value = pt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    await new Promise(r => setTimeout(r, 1200));
    window.LPChrome.show();
    document.getElementById('subs-toggle').focus();
  });
  await sleep(300);
  await p.keyboard.press('Enter');
  await sleep(600);
  const menu = () => p.evaluate(() => {
    const items = [...document.getElementById('subs-menu').querySelectorAll('li')];
    const live = window.LP.subtitle();
    return { live, value: document.getElementById('subs-select').value,
      focusIdx: items.findIndex((i) => i.classList.contains('is-focus')),
      selectedIdx: items.findIndex((i) => i.classList.contains('is-selected')),
      activeLabel: (document.activeElement.textContent || '').trim().slice(0, 18),
      labels: items.map((i) => (i.textContent || '').trim().slice(0, 14)) };
  });
  const m0 = await menu();
  check('menu abre com o foco na legenda confirmada',
    m0.focusIdx === m0.selectedIdx && m0.focusIdx >= 0 && m0.live !== '', m0);
  await p.keyboard.press('ArrowDown'); await sleep(300);
  const m1 = await menu();
  check('o foco acompanha a navegação', m1.focusIdx === (m0.focusIdx + 1) % m1.labels.length, { m0, m1 });
  await p.keyboard.press('Escape'); await sleep(400);

  /* 2. ↓ na barra volta para o item de onde saiu */
  await p.evaluate(() => { window.LPChrome.show(); document.getElementById('pl-fwd').focus(); });
  await sleep(200);
  await p.keyboard.press('ArrowUp'); await sleep(300);
  const onBar = await p.evaluate(() => document.activeElement.id);
  await p.keyboard.press('ArrowDown'); await sleep(350);
  const backTo = await p.evaluate(() => document.activeElement.id);
  check('↑ vai do botão para a barra', onBar === 'pl-seek', onBar);
  check('↓ volta para o botão de onde saiu (não para a legenda)', backTo === 'pl-fwd', { onBar, backTo });

  /* 5. retomada: 60 s assistidos, fecha e volta no mesmo ponto */
  await p.evaluate(async () => {
    const v = document.getElementById('video');
    v.currentTime = 60;
    await new Promise(r => setTimeout(r, 900));
    v.pause();
    await new Promise(r => setTimeout(r, 700));
    window.LP.close();
  });
  await sleep(1200);
  const stored = await p.evaluate(() => {
    const k = Object.keys(localStorage).filter((x) => x.indexOf('tp.pos.') === 0 || x.indexOf('tp.pct.') === 0);
    return { keys: k.length, pos: k.filter((x) => x.indexOf('tp.pos.') === 0).map((x) => [x.split(':').pop(), localStorage[x]]) };
  });
  check('posição e fração gravadas ao sair', stored.keys >= 2, stored);
  const barOnCard = await p.evaluate(() => {
    const w = document.querySelector('#torrents .torrent .t-watch');
    const f = w && w.querySelector('.t-watch-fill');
    return w ? { hidden: w.hidden, width: f.style.width, rect: Math.round(w.getBoundingClientRect().width) } : null;
  });
  check('barra de progresso aparece na miniatura', !!barOnCard && barOnCard.hidden === false && parseFloat(barOnCard.width) > 1, barOnCard);

  await p.evaluate(() => document.querySelector('#torrents .t-poster').click());
  for (let i = 0; i < 16; i++) { await sleep(1000); if (await p.evaluate(() => document.getElementById('video').currentTime > 5)) break; }
  const resumed = await p.evaluate(() => +document.getElementById('video').currentTime.toFixed(1));
  check('reabrir volta de onde parou (~60 s)', resumed > 45 && resumed < 120, { resumed });

  /* 6. episódio concluído volta do começo */
  await p.evaluate(async () => {
    const v = document.getElementById('video');
    const d = v.duration;
    v.currentTime = isFinite(d) && d > 10 ? d * 0.97 : 1380;
    await new Promise(r => setTimeout(r, 900));
    v.pause();
    await new Promise(r => setTimeout(r, 800));
    window.LP.close();
  });
  await sleep(1200);
  const cleared = await p.evaluate(() => Object.keys(localStorage).filter((x) => /^tp\.(pos|pct)\./.test(x)).length);
  check('concluído limpa a retomada', cleared === 0, { cleared });
  await p.evaluate(() => document.querySelector('#torrents .t-poster').click());
  for (let i = 0; i < 14; i++) { await sleep(1000); if (await p.evaluate(() => document.getElementById('video').currentTime > 0.5)) break; }
  const fromStart = await p.evaluate(() => +document.getElementById('video').currentTime.toFixed(1));
  check('episódio concluído reabre no começo', fromStart < 20, { fromStart });

  /* 7. cursor da estante: só azul */
  await p.evaluate(() => { window.LP.close(); });
  await sleep(800);
  await p.evaluate(() => document.getElementById('view-tv').click());
  await sleep(700);
  const cursor = await p.evaluate(() => {
    const c = document.querySelector('#torrents .torrent.is-cursor .t-poster');
    return c ? getComputedStyle(c).boxShadow : '';
  });
  check('cursor da estante é só azul (sem branco)', /rgb/.test(cursor) && cursor.indexOf('255, 255, 255') < 0, cursor);

  /* 4. próximo episódio: a pill usa o mesmo claimFocus, mas o teste precisaria
     de um segundo episódio no torrent; o caminho é idêntico ao do pular
     abertura, coberto acima. */


  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
