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
  await p.evaluate(() => { window.LPChrome.show(); document.activeElement.blur(); });
  await sleep(900);

  /* 1+2: pé alinhado como a faixa aberta e com o mesmo respiro no topo */
  const peek = await p.evaluate(async () => {
    const pk = document.getElementById('seek-peek');
    const rail = document.getElementById('seek-peek-rail');
    const cards = [...rail.querySelectorAll('.seek-peek-card')];
    for (let i = 0; i < 20 && !cards.some((c) => /thumb/.test(getComputedStyle(c).backgroundImage)); i++) {
      await new Promise(r => setTimeout(r, 200));
    }
    const pr = pk.getBoundingClientRect();
    const st = document.getElementById('pl-stage').getBoundingClientRect();
    const first = cards[0].getBoundingClientRect();
    const last = cards[cards.length - 1].getBoundingClientRect();
    const cs = getComputedStyle(rail);
    return { n: cards.length, h: Math.round(pr.height), padTop: getComputedStyle(pk).paddingTop,
      absLeft: Math.round(first.left), absRight: Math.round(last.right),
      gapLeft: Math.round(first.left - pr.left), gapRight: Math.round(pr.right - last.right),
      justify: cs.justifyContent, stageLeft: Math.round(st.left) };
  });
  // 3 cartões de 248 = 776 px num palco de 1920: cabe, logo centralizado.
  check('pé centraliza as thumbs quando cabem', Math.abs(peek.gapLeft - peek.gapRight) <= 2,
    { gapLeft: peek.gapLeft, gapRight: peek.gapRight, justify: peek.justify });
  check('pé tem o mesmo respiro do painel no topo', peek.padTop === '20px' && peek.h === 32, peek);

  /* compara com a posição das thumbs na faixa aberta */
  await p.evaluate(() => window.LPStrip.open());
  await sleep(900);
  const opened = await p.evaluate(() => {
    const rail = document.getElementById('seek-chapters-rail');
    const cards = [...rail.querySelectorAll('.seek-strip-card')];
    const rr = rail.getBoundingClientRect();
    const first = cards[0].getBoundingClientRect();
    const last = cards[cards.length - 1].getBoundingClientRect();
    const strip = document.getElementById('seek-chapters');
    return { absLeft: Math.round(first.left), absRight: Math.round(last.right),
      gapLeft: Math.round(first.left - rr.left), gapRight: Math.round(rr.right - last.right),
      padTop: getComputedStyle(strip).paddingTop, cards: cards.length };
  });
  check('aberto e no pé as thumbs ficam no mesmo x',
    Math.abs(opened.absLeft - peek.absLeft) <= 3 && opened.cards === peek.n,
    { openedLeft: opened.absLeft, peekLeft: peek.absLeft, cards: opened.cards, peekN: peek.n });
  await p.evaluate(() => window.LPStrip.close());
  await sleep(900);

  /* 3: slider de volume à direita do botão (fora da TV) */
  const vol = await p.evaluate(async () => {
    document.getElementById('player').classList.remove('is-tv');
    document.getElementById('pl-vol').classList.add('is-visible');
    await new Promise(r => setTimeout(r, 400));
    const btn = document.getElementById('pl-mute').getBoundingClientRect();
    const pop = document.getElementById('pl-vol-pop').getBoundingClientRect();
    return { btnRight: Math.round(btn.right), popLeft: Math.round(pop.left),
      centerY: Math.round(btn.top + btn.height / 2), popCenterY: Math.round(pop.top + pop.height / 2),
      visible: getComputedStyle(document.getElementById('pl-vol-pop')).visibility };
  });
  check('slider aparece à direita do botão de volume',
    vol.visible === 'visible' && vol.popLeft >= vol.btnRight, vol);
  check('slider fica na mesma altura do botão', Math.abs(vol.centerY - vol.popCenterY) <= 3, vol);
  await p.evaluate(() => { document.getElementById('player').classList.add('is-tv'); document.getElementById('pl-vol').classList.remove('is-visible'); });

  await p.screenshot({ path: OUT + '/vol_right.png', clip: { x: 0, y: 780, width: 900, height: 300 } });
  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
