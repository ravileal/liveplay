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
  await p.evaluate(() => { window.LPChrome.show(); document.activeElement.blur(); });
  await sleep(800);

  // 1. pé atrás da HUD
  const zs = await p.evaluate(() => {
    const peek = document.getElementById('seek-peek');
    const bar = document.querySelector('.pl-bottom');
    const caption = document.querySelector('.pl-captions');
    return { peek: Number(getComputedStyle(peek).zIndex), bar: Number(getComputedStyle(bar).zIndex),
      caption: caption ? Number(getComputedStyle(caption).zIndex) : null, hidden: peek.hidden };
  });
  check('pé fica atrás da barra da HUD', zs.hidden === false && zs.peek < zs.bar, zs);
  check('pé continua à frente da legenda', zs.caption === null || zs.peek > zs.caption, zs);

  // 2. painel aberto passa na frente da HUD
  await p.evaluate(() => window.LPStrip.open());
  await sleep(900);
  const aberto = await p.evaluate(() => {
    const strip = document.getElementById('seek-chapters');
    const bar = document.querySelector('.pl-bottom');
    const r = strip.getBoundingClientRect();
    // um ponto dentro do painel, sobre a area da barra, tem que devolver o painel
    const el = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.bottom - 10));
    return { strip: Number(getComputedStyle(strip).zIndex), bar: Number(getComputedStyle(bar).zIndex),
      hit: el && String(el.className).slice(0, 22), peekHidden: document.getElementById('seek-peek').hidden };
  });
  check('painel aberto fica acima da HUD', aberto.strip > aberto.bar && /seek-strip/.test(aberto.hit), aberto);
  check('com o painel aberto o pé sai de cena', aberto.peekHidden === true, aberto);

  await p.evaluate(() => window.LPStrip.close());
  await sleep(800);
  const voltou = await p.evaluate(() => {
    const n = document.getElementById('seek-peek');
    return { hidden: n ? n.hidden : 'sem no', z: n ? Number(getComputedStyle(n).zIndex) : null };
  });
  check('fechado, o pé volta atrás da HUD', voltou.hidden === false && voltou.z === 2, voltou);

  await p.screenshot({ path: OUT + '/peek_atras.png', clip: { x: 0, y: 860, width: 1920, height: 220 } });
  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
