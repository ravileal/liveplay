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

  const st = () => p.evaluate(() => {
    const pill = document.getElementById('seek-skip-intro');
    return { active: document.activeElement.id,
      hidden: window.LPChrome.hidden(),
      pillVisible: !!(pill && !pill.hidden),
      pillCss: pill ? getComputedStyle(pill.parentNode).visibility : '',
      strip: !!document.getElementById('seek-chapters') };
  });

  // dentro da abertura: a pill existe
  await p.evaluate(async () => {
    const v = document.getElementById('video');
    v.currentTime = 20;
    await new Promise(r => setTimeout(r, 900));
    window.LPChrome.show();
    document.getElementById('pl-seek').focus();
  });
  await sleep(600);
  const s0 = await st();
  check('pill de pular abertura na tela com a barra selecionada', s0.pillVisible === true && s0.active === 'pl-seek', s0);

  /* 1. ↑ da barra vai para a pill */
  await p.keyboard.press('ArrowUp'); await sleep(350);
  const s1 = await st();
  check('↑ da barra seleciona a pill logo acima', s1.active === 'seek-skip-intro' && s1.hidden === false, s1);

  /* 2. ↑ da pill oculta a HUD inteira (inclusive a pill) */
  await p.keyboard.press('ArrowUp'); await sleep(500);
  const s2 = await st();
  check('↑ da pill oculta toda a HUD', s2.hidden === true && s2.pillCss === 'hidden', s2);

  /* C. ↓ com a HUD oculta devolve a pill */
  await p.keyboard.press('ArrowDown'); await sleep(500);
  const s3 = await st();
  check('↓ com a HUD oculta mostra e seleciona a pill', s3.hidden === false && s3.active === 'seek-skip-intro', s3);

  /* pill → ↓ → barra */
  await p.keyboard.press('ArrowDown'); await sleep(400);
  const s4 = await st();
  check('↓ da pill desce para a barra', s4.active === 'pl-seek', s4);

  /* sem pill: ↑ da barra oculta; ↓ de oculta devolve a barra */
  await p.evaluate(async () => {
    const v = document.getElementById('video');
    v.currentTime = 400;
    await new Promise(r => setTimeout(r, 900));
    window.LPChrome.show();
    document.getElementById('pl-seek').focus();
  });
  await sleep(700);
  const s5 = await st();
  check('fora da abertura não há pill', s5.pillVisible === false && s5.active === 'pl-seek', s5);

  await p.keyboard.press('ArrowUp'); await sleep(500);
  const s6 = await st();
  check('↑ no topo (sem pill) oculta a HUD', s6.hidden === true, s6);

  await p.keyboard.press('ArrowDown'); await sleep(500);
  const s7 = await st();
  check('↓ de HUD oculta sem pill seleciona a barra', s7.hidden === false && s7.active === 'pl-seek', s7);

  /* não pode abrir a faixa de seções em nenhum desses passos */
  check('navegação vertical nunca abriu a faixa de seções', !s1.strip && !s2.strip && !s3.strip && !s4.strip && !s7.strip,
    { s1: s1.strip, s2: s2.strip, s3: s3.strip, s4: s4.strip, s7: s7.strip });

  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
