const puppeteer = require('puppeteer-core');
const OUT = require('os').tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };
const CH = [{ start: 0, end: 90, title: 'A' }, { start: 300, end: 900, title: 'B' }, { start: 900, end: 1300, title: 'C' }];
(async () => {
  const b = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: 'new', protocolTimeout: 40000,
    args: ['--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--hide-scrollbars','--autoplay-policy=no-user-gesture-required'] });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e.message)));
  await p.setRequestInterception(true);
  p.on('request', (r) => { if (/\/markers(\?|$)/.test(r.url())) return r.respond({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ duration: 1420, source: 'chapters', chapters: CH, intro: null, outro: null }) }); r.continue(); });
  await p.setViewport({ width: 1920, height: 1080 });
  await p.goto('http://127.0.0.1:8099/', { waitUntil: 'domcontentloaded' });
  await sleep(2400);
  await p.evaluate(() => document.querySelector('#torrents .t-poster').click());
  for (let i = 0; i < 14; i++) { await sleep(1200); if (await p.evaluate(() => document.getElementById('video').currentTime > 1)) break; }

  /* 1. painel aberto sem borda nenhuma em cima */
  await p.evaluate(() => { window.LPChrome.show(); window.LPStrip.open(); });
  await sleep(900);
  const strip = await p.evaluate(() => {
    const st = document.getElementById('seek-chapters');
    const cards = [...st.querySelectorAll('.seek-strip-card')];
    const cs = getComputedStyle(st);
    const borders = cards.map((c) => { const s = getComputedStyle(c); return { sel: c.classList.contains('is-selected'), w: s.borderTopWidth, col: s.borderTopColor }; });
    return { panelBorder: cs.borderTopWidth, shadow: cs.boxShadow, radius: cs.borderTopLeftRadius, borders };
  });
  const branca = strip.borders.filter((x) => !x.sel && x.col !== 'rgba(0, 0, 0, 0)');
  check('painel aberto sem borda e sem sombra no topo',
    strip.panelBorder === '0px' && strip.shadow === 'none', strip);
  check('cartões sem contorno em repouso', branca.length === 0, strip.borders);
  const sel = strip.borders.find((x) => x.sel);
  check('selecionado com borda azul', !!sel && /78, 161, 255/.test(sel.col), sel);
  await p.evaluate(() => window.LPStrip.close());
  await sleep(700);

  /* 2/3. reset na linha dos presets, presets subindo para o X */
  const linha = await p.evaluate(() => {
    if (!document.getElementById('cfg-presets')) return { erro: 'sem presets' };
    const box = document.getElementById('cfg-presets');
    const reset = document.getElementById('cfg-reset');
    const btns = [...box.querySelectorAll('.cfg-btn')];
    const br = box.getBoundingClientRect(), rr = reset.getBoundingClientRect();
    return { inPresets: reset.parentElement.id === 'cfg-presets', n: btns.length,
      gapRight: Math.round(br.right - rr.right), last: btns[btns.length - 1].id,
      foot: !!document.querySelector('.cfg-foot') };
  });
  check('reset mora na linha dos presets, na extrema direita',
    linha.inPresets === true && linha.gapRight <= 2 && linha.last === 'cfg-reset' && linha.foot === false, linha);

  await p.evaluate(() => { document.querySelector('#cfg-presets .cfg-btn[data-preset="classico"]').focus(); });
  await sleep(250);
  await p.keyboard.press('ArrowRight'); await sleep(300);   // contorno
  await p.keyboard.press('ArrowRight'); await sleep(300);   // cinema (aplica)
  await p.keyboard.press('ArrowUp'); await sleep(350);
  const subiu = await p.evaluate(() => document.activeElement.id);
  check('↑ nos presets vai para o X', subiu === 'cfg-close', { subiu });
  await p.keyboard.press('ArrowDown'); await sleep(350);
  const desceu = await p.evaluate(() => document.activeElement.getAttribute('data-preset') || document.activeElement.id);
  check('↓ no X volta para o preset aplicado', desceu === 'cinema', { desceu });

  // reset acessível pela linha (←/→ até ele) e por OK
  await p.evaluate(() => { document.querySelector('#cfg-presets .cfg-btn[data-preset="suave"]').focus(); });
  await sleep(200);
  await p.keyboard.press('ArrowRight'); await sleep(350);
  const parada = await p.evaluate(() => document.activeElement.id);
  check('→ do último preset para no reset', parada === 'cfg-reset', { parada });
  await p.keyboard.press('Enter'); await sleep(400);
  const resetou = await p.evaluate(() => ({
    size: document.querySelector('.cfg-row[data-key="size"] .cfg-value').textContent,
    on: (document.querySelector('#cfg-presets .cfg-btn.is-on') || {}).textContent || null }));
  check('OK no reset volta ao padrão', resetou.size === 'Automático' && resetou.on === 'Clássico', resetou);

  /* 4. na TV: sem X e sem título */
  const tv = await p.evaluate(() => {
    document.getElementById('player').classList.add('is-tv');
    const head = document.querySelector('.cfg-head');
    const x = document.getElementById('cfg-close');
    const title = document.querySelector('.cfg-title');
    const out = { head: getComputedStyle(head).display, x: x.offsetParent === null, title: title.offsetParent === null };
    document.getElementById('player').classList.remove('is-tv');
    return out;
  });
  check('na TV o modal não tem X nem título', tv.head === 'none' && tv.x === true && tv.title === true, tv);
  const foraTv = await p.evaluate(() => ({ head: getComputedStyle(document.querySelector('.cfg-head')).display,
    x: document.getElementById('cfg-close').offsetParent !== null }));
  check('fora da TV o X e o título continuam', foraTv.head !== 'none' && foraTv.x === true, foraTv);

  await p.screenshot({ path: OUT + '/cfg_v11.png' });
  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
