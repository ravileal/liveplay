/* Rede de segurança do player: um arquivo, os invariantes que o produto não
   pode perder. Roda contra o app real em http://127.0.0.1:8099 com o torrent
   completo; /markers é mockado para ter capítulos previsíveis. */
const puppeteer = require('puppeteer-core');
const OUT = require('os').tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };
const CH = [{ start: 0, end: 90, title: 'Inicio' }, { start: 600, end: 1200, title: 'Parte B' }, { start: 1330, end: 1400, title: 'Encerramento' }];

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
  await p.setViewport({ width: 844, height: 390, isMobile: true, hasTouch: true });
  await p.goto('http://127.0.0.1:8099/', { waitUntil: 'domcontentloaded' });
  await sleep(2500);

  /* 1. da grade para o vídeo, com um toque na miniatura */
  const at = await p.evaluate(() => { const r = document.querySelector('.t-poster').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }; });
  await p.touchscreen.tap(at.x, at.y);
  for (let i = 0; i < 12; i++) { await sleep(1200); if (await p.evaluate(() => document.getElementById('video').currentTime > 1)) break; }
  const st = await p.evaluate(() => ({ open: !document.getElementById('player').hidden, t: +document.getElementById('video').currentTime.toFixed(1), paused: document.getElementById('video').paused }));
  check('toque na miniatura abre e reproduz', st.open && st.t > 1, st);

  /* 2. pausa: botão central na tela, legenda abaixo dele */
  await p.evaluate(async () => { document.getElementById('video').pause(); await new Promise(r=>setTimeout(r,300)); window.LPChrome.hide(); await new Promise(r=>setTimeout(r,500)); });
  const pz = await p.evaluate(() => {
    const big = document.getElementById('pl-big-play').getBoundingClientRect();
    const cap = document.querySelector('.pl-captions');
    const cr = cap && cap.getBoundingClientRect();
    return { bigVisible: getComputedStyle(document.getElementById('pl-big-play')).opacity > 0.5,
      big: { top: Math.round(big.top), bottom: Math.round(big.bottom) },
      cap: cr && cr.width ? { top: Math.round(cr.top), bottom: Math.round(cr.bottom) } : null,
      overlap: !!(cr && cr.width && !(cr.bottom <= big.top || cr.top >= big.bottom)) };
  });
  check('pausado mostra o botão central', pz.bigVisible, pz);
  check('legenda nunca cobre o botão central', pz.overlap === false, pz);

  /* 3. duplo toque nas laterais: ±10 s e aviso do lado do gesto */
  const pairs = [];
  for (const [x, side] of [[140, 'left'], [700, 'right']]) {
    await p.evaluate(async () => { const v = document.getElementById('video'); v.currentTime = 300; try { await v.play(); } catch(e){} await new Promise(r=>setTimeout(r,300)); window.LPChrome.hide(); await new Promise(r=>setTimeout(r,300)); });
    const before = await p.evaluate(() => +document.getElementById('video').currentTime.toFixed(1));
    await p.touchscreen.tap(x, 195); await sleep(150); await p.touchscreen.tap(x, 195); await sleep(500);
    const after = await p.evaluate(() => { const r = document.getElementById('seek-toast').getBoundingClientRect();
      return { t: +document.getElementById('video').currentTime.toFixed(1), paused: document.getElementById('video').paused,
        cls: document.getElementById('seek-toast').className, center: Math.round(r.left + r.width/2), vw: window.innerWidth }; });
    pairs.push({ side, delta: +(after.t - before).toFixed(1), paused: after.paused, right: /is-right/.test(after.cls), center: after.center, vw: after.vw });
    await sleep(1400);
  }
  check('duplo toque esquerdo volta 10 s', Math.abs(pairs[0].delta + 10) < 2 && pairs[0].paused === false, pairs[0]);
  check('duplo toque direito avança 10 s', Math.abs(pairs[1].delta - 10) < 2 && pairs[1].paused === false, pairs[1]);
  check('aviso fica do lado do gesto', pairs[0].center < pairs[0].vw / 2 && pairs[1].center > pairs[1].vw / 2, pairs);

  /* 4. faixa de capítulos: sem o 0:00, abre com ↓ e um clique salta pelo carimbo */
  await p.evaluate(async () => { window.LPChrome.show(); document.getElementById('pl-play').focus(); await new Promise(r=>setTimeout(r,300)); });
  await p.keyboard.press('ArrowDown'); await sleep(800);
  await p.keyboard.press('ArrowDown'); await sleep(1200);
  const rail = await p.evaluate(() => {
    const s = document.getElementById('seek-chapters');
    if (!s) return { open: false };
    const cards = [...s.querySelectorAll('.seek-strip-card')];
    const last = cards[cards.length - 1];
    const r = last.getBoundingClientRect();
    return { open: true, n: cards.length,
      times: cards.map((c) => c.querySelector('.seek-strip-time').textContent),
      starts: cards.map((c) => c.getAttribute('data-start')),
      last: { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) } };
  });
  check('faixa lista as seções, sem 0:00', rail.open && rail.n === 2 && rail.times.indexOf('0:00') < 0, rail);
  let jump = null;
  if (rail.open) {
    await p.evaluate(() => { document.getElementById('video').currentTime = 100; });
    await sleep(300);
    await p.touchscreen.tap(rail.last.x, rail.last.y);
    await sleep(900);
    jump = await p.evaluate(() => ({ t: +document.getElementById('video').currentTime.toFixed(1), strip: !!document.getElementById('seek-chapters') }));
  }
  check('um toque na miniatura da seção salta para ela', !!jump && Math.abs(jump.t - 1330) < 90 && jump.strip === false, { rail, jump });

  /* 5. legenda: camada própria, acima da barra */
  const cap = await p.evaluate(async () => {
    const sel = document.getElementById('subs-select');
    for (let i = 0; i < 20 && sel.options.length < 2; i++) await new Promise(r=>setTimeout(r,400));
    const pt = [...sel.options].find((o) => /Portugu/i.test(o.textContent));
    if (pt) { sel.value = pt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    const v = document.getElementById('video'); v.currentTime = 8; try { await v.play(); } catch(e){}
    return !!pt;
  });
  let capOk = null;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    capOk = await p.evaluate(() => {
      const l = document.querySelector('.pl-captions');
      const bar = document.querySelector('.pl-bottom').getBoundingClientRect();
      const r = l && l.getBoundingClientRect();
      return { text: l ? l.textContent.trim().slice(0, 20) : '', shown: !!(r && r.width && getComputedStyle(l).display !== 'none'),
        bottom: r ? Math.round(r.bottom) : 0, barTop: Math.round(bar.top) };
    });
    if (capOk.shown) break;
  }
  check('legenda é desenhada na camada própria', cap && capOk.shown, capOk);
  // Com a HUD oculta a legenda desce até o pé; com a HUD visível ela sobe e
  // para alguns pixels acima da borda da barra.
  await p.evaluate(async () => { window.LPChrome.show(); await new Promise(r=>setTimeout(r,700)); });
  const capUp = await p.evaluate(() => {
    const l = document.querySelector('.pl-captions');
    const bar = document.querySelector('.pl-bottom').getBoundingClientRect();
    const r = l.getBoundingClientRect();
    return { bottom: Math.round(r.bottom), barTop: Math.round(bar.top) };
  });
  check('com a HUD visível a legenda fica acima da barra', capUp.bottom <= capUp.barTop + 2, capUp);

  /* 6. faixas de revelação da HUD */
  const bands = [];
  for (const [y, label] of [[40, 'topo'], [195, 'meio'], [350, 'baixo']]) {
    await p.evaluate(async () => { window.LPChrome.hide(); await new Promise(r=>setTimeout(r,400)); });
    await p.touchscreen.tap(420, y);
    await sleep(400);
    bands.push({ label, visible: await p.evaluate(() => window.LPChrome.hidden() === false) });
  }
  check('topo revela a HUD', bands[0].visible === true, bands);
  check('meio é play/pause, não revela', bands[1].visible === false, bands);
  check('faixa de baixo revela a HUD', bands[2].visible === true, bands);

  /* 7. tela cheia muda a roupa */
  const fs = await p.evaluate(async () => {
    document.getElementById('pl-full').click();
    await new Promise(r=>setTimeout(r,1200));
    const pl = document.querySelector('.pl');
    const btn = document.querySelector('#pl-play').getBoundingClientRect();
    return { cls: pl.className, h: Math.round(btn.height), vh: window.innerHeight, vw: window.innerWidth };
  });
  check('tela cheia aplica a HUD compacta no celular', /is-fs-mobile/.test(fs.cls) && fs.h >= 30, fs);
  await p.screenshot({ path: OUT + '/smoke_fs.png' });

  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
