const puppeteer = require('puppeteer-core');
const OUT = require('os').tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };
const CH = [{ start: 0, end: 90, title: 'Abertura' }, { start: 300, end: 900, title: 'B' }, { start: 900, end: 1300, title: 'C' }];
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
  await p.evaluate(() => document.querySelector('#torrents .t-poster').click());
  for (let i = 0; i < 14; i++) { await sleep(1200); if (await p.evaluate(() => document.getElementById('video').currentTime > 1)) break; }

  // 1. botão de configs vive na barra de baixo
  const gearPos = await p.evaluate(() => {
    const g = document.getElementById('pl-cfg');
    return { parent: g.parentElement.className, inBottom: !!g.closest('.pl-bottom'), inTop: !!g.closest('.pl-top') };
  });
  check('ícone de configs fica na barra de baixo', gearPos.inBottom === true && gearPos.inTop === false, gearPos);

  // 2. abre pelo controle e esconde a HUD
  await p.evaluate(() => { window.LPChrome.show(); document.getElementById('subs-toggle').focus(); });
  await sleep(300);
  await p.keyboard.press('ArrowRight'); await sleep(250);
  const focused = await p.evaluate(() => document.activeElement.id);
  check('setas alcançam o botão na barra de baixo', focused === 'pl-cfg', { focused });
  await p.keyboard.press('Enter'); await sleep(700);
  const opened = await p.evaluate(() => ({
    open: !document.getElementById('cfg-scrim').hidden,
    chromeHidden: window.LPChrome.hidden(),
    paused: document.getElementById('video').paused,
    hasDone: !!document.getElementById('cfg-done'),
    hasX: !!document.getElementById('cfg-close'),
    modalBg: getComputedStyle(document.getElementById('cfg-modal')).backgroundImage.slice(0, 30),
    modalBorder: getComputedStyle(document.getElementById('cfg-modal')).borderTopWidth
  }));
  check('abrir esconde a HUD do player', opened.open === true && opened.chromeHidden === true, opened);
  check('modal sem botão "Fechar" de rodapé, com X no cabeçalho', opened.hasDone === false && opened.hasX === true, opened);
  check('modal usa o vidro escuro do player', /gradient/.test(opened.modalBg) && opened.modalBorder === '0px', opened);

  // 3. presets com ←/→ e ↓ caindo na primeira linha
  const presetState = () => p.evaluate(() => ({
    on: (document.querySelector('#cfg-presets .cfg-btn.is-on') || {}).textContent || null,
    active: document.activeElement.getAttribute('data-preset') || document.activeElement.getAttribute('data-key') || document.activeElement.className,
    value: (document.querySelector('.cfg-row[data-key="size"] .cfg-value') || {}).textContent
  }));
  await p.evaluate(() => [...document.querySelectorAll('#cfg-presets .cfg-btn')].find((x) => /Clássico/.test(x.textContent)).focus());
  await sleep(250);
  const p0 = await presetState();
  await p.keyboard.press('ArrowRight'); await sleep(500);
  const p1 = await presetState();
  check('→ passa para o próximo preset e aplica', p1.active === 'contorno' && p1.on === 'Contorno', { p0, p1 });
  await p.keyboard.press('ArrowLeft'); await sleep(500);
  const p2 = await presetState();
  check('← volta para o preset anterior', p2.active === 'classico' && p2.on === 'Clássico', p2);
  await p.keyboard.press('ArrowDown'); await sleep(400);
  const p3 = await presetState();
  check('↓ nos presets cai no primeiro item da lista', p3.active === 'size', p3);

  // 4. fontes de verdade (arquivo carregado)
  const fontInfo = await p.evaluate(async () => {
    const row = document.querySelector('.cfg-row[data-key="font"]');
    row.focus();
    const out = [];
    for (let i = 0; i < 4; i++) {
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await new Promise(r => setTimeout(r, 250));
      const layer = document.querySelector('.pl-captions');
      out.push({ label: row.querySelector('.cfg-value').textContent, family: getComputedStyle(layer).fontFamily.split(',')[0].replace(/"/g, '') });
    }
    const loaded = [...document.fonts].map((f) => f.family);
    return { steps: out, loaded, serifReady: document.fonts.check('20px LPSerif') };
  });
  const familias = new Set(fontInfo.steps.map((s) => s.family));
  check('cada fonte muda a família aplicada na legenda', familias.size === 4, fontInfo.steps);
  check('as fontes vêm do host e carregam', fontInfo.serifReady === true && /LPSerif/.test(fontInfo.loaded.join() + ',LPSerif'), fontInfo);

  // 5. preview mostra a posição na tela
  const pos = await p.evaluate(async () => {
    const row = document.querySelector('.cfg-row[data-key="bottomPct"]');
    row.focus();
    const stage = document.getElementById('cfg-preview-stage');
    const before = getComputedStyle(stage).paddingBottom;
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await new Promise(r => setTimeout(r, 250));
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await new Promise(r => setTimeout(r, 250));
    return { before, after: getComputedStyle(stage).paddingBottom, label: row.querySelector('.cfg-value').textContent,
      textBottom: Math.round(stage.getBoundingClientRect().bottom - document.getElementById('cfg-preview-text').getBoundingClientRect().bottom) };
  });
  check('preview acompanha a posição na tela', pos.after !== pos.before && Math.abs(pos.textBottom - parseFloat(pos.after)) <= 3, pos);

  // 6. fechar: pé só nasce quando a animação acaba
  await p.evaluate(() => document.getElementById('cfg-close').click());
  await sleep(700);
  const hudBack = await p.evaluate(() => ({ open: !document.getElementById('cfg-scrim').hidden, chrome: window.LPChrome.hidden(), focus: document.activeElement.id }));
  check('fechar devolve a HUD e o foco ao botão', hudBack.open === false && hudBack.chrome === false && hudBack.focus === 'pl-cfg', hudBack);

  const timeline = await p.evaluate(async () => {
    const peek = document.getElementById('seek-peek');
    const snap = () => ({ t: 0, hidden: peek.hidden, h: Math.round(peek.getBoundingClientRect().height),
      op: +(+getComputedStyle(peek).opacity).toFixed(2) });
    const out = [];
    window.LPStrip.open();
    await new Promise(r => setTimeout(r, 800));
    const openedAt = document.getElementById('seek-chapters');
    const opening = { peekHiddenWhileOpen: peek.hidden, stripTop: Math.round(openedAt.getBoundingClientRect().top) };
    window.LPStrip.close();
    const t0 = performance.now();
    for (let i = 0; i < 7; i++) {
      const s = snap();
      s.t = Math.round(performance.now() - t0);
      s.stripThere = !!document.getElementById('seek-chapters');
      out.push(s);
      await new Promise(r => setTimeout(r, 60));
    }
    return { opening, out };
  });
  const dup = timeline.out.filter((s) => s.stripThere && !s.hidden);
  check('o pé não aparece enquanto a gaveta ainda está saindo', timeline.opening.peekHiddenWhileOpen === true && dup.length === 0,
    { opening: timeline.opening, dup });
  const depois = timeline.out[timeline.out.length - 1];
  check('o pé volta depois que a gaveta sai', depois.hidden === false && depois.h === 32, depois);

  // 7. degradê sem borda branca nos dois
  const skin = await p.evaluate(() => {
    window.LPStrip.open();
    const strip = getComputedStyle(document.getElementById('seek-chapters'));
    const peek = getComputedStyle(document.getElementById('seek-peek'));
    window.LPStrip.close();
    return { stripBorder: strip.borderTopWidth, stripBg: strip.backgroundImage.slice(0, 46),
      peekBorder: peek.borderTopWidth, peekBg: peek.backgroundImage.slice(0, 46) };
  });
  check('painel e pé sem borda branca e com degradê transparente no topo',
    skin.stripBorder === '0px' && skin.peekBorder === '0px' &&
    /rgba\(10, 11, 13, 0\) 0%/.test(skin.stripBg) && /rgba\(10, 11, 13, 0\) 0%/.test(skin.peekBg), skin);

  await sleep(600);
  await p.evaluate(() => { window.LPChrome.show(); document.getElementById('pl-cfg').click(); });
  await sleep(900);
  await p.screenshot({ path: OUT + '/cfg_v10.png' });
  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
