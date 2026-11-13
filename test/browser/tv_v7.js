const puppeteer = require('puppeteer-core');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };
const CH = [{ start: 0, end: 90, title: 'Abertura' }, { start: 300, end: 900, title: 'B' }, { start: 900, end: 1300, title: 'C' }, { start: 1300, end: 1400, title: 'D' }];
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

  /* 3. pé com o topo das thumbs das sessões */
  const peekInfo = await p.evaluate(async () => {
    const pk = document.getElementById('seek-peek');
    const rail = document.getElementById('seek-peek-rail');
    const cards = [...rail.querySelectorAll('.seek-peek-card')];
    for (let i = 0; i < 20 && !cards.some((c) => /thumb/.test(getComputedStyle(c).backgroundImage)); i++) {
      await new Promise(r => setTimeout(r, 200));
    }
    const first = cards[0];
    return { hidden: pk.hidden, n: cards.length,
      w: Math.round(first.getBoundingClientRect().width),
      h: Math.round(first.getBoundingClientRect().height),
      bg: /thumb\//.test(getComputedStyle(first).backgroundImage),
      imgs: cards.map((c) => (getComputedStyle(c).backgroundImage.match(/t=(\d+)/) || [])[1]) };
  });
  check('pé mostra uma tira por sessão', peekInfo.hidden === false && peekInfo.n === 3, peekInfo);
  check('cada tira usa a thumb da sessão', peekInfo.bg === true && peekInfo.imgs.filter(Boolean).length === 3, peekInfo);
  check('tira tem a largura do cartão da faixa', peekInfo.w === 248 && peekInfo.h > 4, peekInfo);

  /* 2. abrir/fechar animados (gaveta) */
  const anim = await p.evaluate(async () => {
    const snap = () => {
      const el = document.getElementById('seek-chapters');
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { o: +(+cs.opacity).toFixed(2), ty: Math.round(new DOMMatrix(cs.transform).f) };
    };
    const open = [];
    window.LPStrip.open();
    for (let i = 0; i < 8; i++) { open.push(snap()); await new Promise(r => setTimeout(r, 45)); }
    await new Promise(r => setTimeout(r, 500));
    open.push(snap());                    // repouso, depois da transicao
    const close = [];
    window.LPStrip.close();
    for (let i = 0; i < 5; i++) { close.push(snap()); await new Promise(r => setTimeout(r, 45)); }
    return { open, close };
  });
  const openMoves = anim.open.filter(Boolean);
  const settle = openMoves[openMoves.length - 1];
  const mid = openMoves.slice(0, -1);
  const desce = mid.every((v, i) => i === 0 || v.ty <= mid[i - 1].ty);
  check('abertura sobe animando (translateY desce até 0)',
    mid.length >= 4 && mid[0].ty > 100 && desce && settle.ty === 0, anim.open);
  check('abertura aparece com fade', mid[0].o < 0.2 && settle.o === 1, anim.open);
  const closeMoves = anim.close.filter((x) => x && typeof x !== 'string');
  check('fechamento desce animando', closeMoves.length >= 2 && closeMoves[closeMoves.length - 1].ty > 40, anim.close);

  /* 1. o pé volta depois de abrir e fechar */
  await sleep(700);
  const back = await p.evaluate(() => {
    const pk = document.getElementById('seek-peek');
    const st = document.getElementById('pl-stage');
    if (!pk) return { missing: true };
    const pr = pk.getBoundingClientRect(), sr = st.getBoundingClientRect();
    return { hidden: pk.hidden, h: Math.round(pr.height), gapBottom: Math.round(sr.bottom - pr.bottom),
      cards: pk.querySelectorAll('.seek-peek-card').length };
  });
  check('o pé volta depois de abrir e fechar a faixa',
    back.hidden === false && back.h === 32 && Math.abs(back.gapBottom) <= 1 && back.cards === 3, back);

  /* e volta também na segunda vez */
  await p.evaluate(() => { window.LPStrip.open(); });
  await sleep(600);
  await p.evaluate(() => { window.LPStrip.close(); });
  await sleep(900);
  check('o pé volta na segunda abertura/fechamento',
    (await p.evaluate(() => !document.getElementById('seek-peek').hidden)) === true, null);

  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
