const puppeteer = require('puppeteer-core');
const OUT = require('os').tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };
const open = async (p) => {
  await p.evaluate(() => { const x = [...document.querySelectorAll('#torrents button, #torrents .t-poster')].find((e) => e.className.indexOf('t-poster') >= 0); if (x) x.click(); });
  for (let i = 0; i < 12; i++) { await sleep(1200); if (await p.evaluate(() => document.getElementById('video').currentTime > 1)) break; }
};
(async () => {
  const b = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: 'new', protocolTimeout: 40000,
    args: ['--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--hide-scrollbars','--autoplay-policy=no-user-gesture-required'] });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e.message)));
  await p.setViewport({ width: 1920, height: 1080 });
  await p.goto('http://127.0.0.1:8099/?tv=1', { waitUntil: 'domcontentloaded' });
  await sleep(2500);
  await open(p);
  await p.evaluate(() => window.LPChrome.show());
  await sleep(400);

  /* 1. ↑ de um botao: a selecao vai para a barra e ela ganha destaque */
  const seekFocus = await p.evaluate(async () => {
    document.getElementById('pl-play').focus();
    await new Promise(r => setTimeout(r, 200));
    return { start: document.activeElement.id };
  });
  const kick = async (k) => { await p.keyboard.press(k); await sleep(160); };
  await p.evaluate(() => document.getElementById('pl-play').focus());
  await sleep(200);
  await kick('ArrowUp');      // ↑ seleciona a barra
  const bar = await p.evaluate(() => {
    const el = document.getElementById('pl-seek');
    const tr = el.querySelector('.pl-seek-track');
    const th = el.querySelector('.pl-seek-thumb');
    const cs = getComputedStyle(tr); const ct = getComputedStyle(th);
    const es = getComputedStyle(el);
    return { active: document.activeElement.id, plate: es.boxShadow, h: Math.round(tr.getBoundingClientRect().height),
      shadow: cs.boxShadow, filter: cs.filter, thumb: Math.round(th.getBoundingClientRect().width),
      thumbShadow: ct.boxShadow, kbd: el.classList.contains('is-kbd-seek') };
  });
  check('↑ coloca a seleção na barra de progresso', bar.active === 'pl-seek', bar);
  // A seleção é o crescimento da barra (sem caixa/moldura ao redor).
  check('barra selecionada cresce (sem caixa)',
    bar.plate === 'none' && bar.h > 10, bar);
  check('o botão (thumb) cresce na seleção', bar.thumb >= 18, bar);
  await p.screenshot({ path: OUT + '/tv_seek_focus.png' });

  // (↓ da barra abre a faixa de capítulos; por isso o teste termina aqui o
  // trecho de navegação vertical — a faixa aberta engole as teclas seguintes.)
  await p.evaluate(() => { const s = document.getElementById('seek-chapters'); if (s) s.click(); });
  await sleep(300);

  /* 7. saltos seguidos acumulam */
  const burst = await p.evaluate(async () => {
    const v = document.getElementById('video');
    document.activeElement.blur();
    v.currentTime = 300;
    await new Promise(r => setTimeout(r, 500));
    return +v.currentTime.toFixed(1);
  });
  for (let i = 0; i < 4; i++) { await p.keyboard.press('ArrowRight'); await sleep(90); }
  await sleep(500);
  const fwd = await p.evaluate(() => ({ t: +document.getElementById('video').currentTime.toFixed(1),
    toast: document.getElementById('seek-toast').textContent, right: /is-right/.test(document.getElementById('seek-toast').className) }));
  for (let i = 0; i < 3; i++) { await p.keyboard.press('ArrowLeft'); await sleep(90); }
  await sleep(500);
  const back = await p.evaluate(() => ({ t: +document.getElementById('video').currentTime.toFixed(1),
    toast: document.getElementById('seek-toast').textContent }));
  check('4 avanços seguidos = 40 s', Math.abs((fwd.t - burst) - 40) < 4, { burst, fwd });
  check('o aviso mostra o total acumulado', /40/.test(fwd.toast), fwd.toast);
  check('3 retrocessos seguidos = 30 s', Math.abs((back.t - fwd.t) + 30) < 4, { fwd, back });
  check('aviso de retroceder mostra 30 s', /30/.test(back.toast), back.toast);

  /* 6. legenda maior na TV */
  const font = await p.evaluate(async () => {
    const sel = document.getElementById('subs-select');
    for (let i = 0; i < 20 && sel.options.length < 2; i++) await new Promise(r => setTimeout(r, 400));
    const pt = [...sel.options].find((o) => /Portugu/i.test(o.textContent));
    if (pt) { sel.value = pt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    const v = document.getElementById('video'); v.currentTime = 8; try { await v.play(); } catch (e) {}
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 400));
      const l = document.querySelector('.pl-captions');
      if (l && l.textContent.trim().length > 3) {
        return { px: parseFloat(getComputedStyle(l).fontSize), text: l.textContent.slice(0, 16),
          w: Math.round(l.getBoundingClientRect().width) };
      }
    }
    return null;
  });
  check('legenda na TV passa de 30 px', !!font && font.px >= 30, font);

  /* 2. HUD some em 5 s */
  const idle = await p.evaluate(async () => {
    window.LPChrome.show();
    document.getElementById('pl-play').focus();
    const at = (ms) => new Promise((r) => setTimeout(() => r(window.LPChrome.hidden()), ms));
    const at4200 = await at(4200);
    const at5600 = await at(1400);
    return { at4200, at5600, focus: document.activeElement.id || document.activeElement.tagName };
  });
  check('HUD ainda visível com 4,2 s', idle.at4200 === false, idle);
  check('HUD oculta depois de 5 s', idle.at5600 === true, idle);
  check('foco é solto ao ocultar (nada invisível armado)', idle.focus === 'BODY' || idle.focus === '', idle);

  /* 3. legenda: ↑ não abre a lista */
  const subs = await p.evaluate(async () => {
    window.LPChrome.show();
    await new Promise(r => setTimeout(r, 300));
    const btn = document.getElementById('subs-toggle');
    btn.focus();
    await new Promise(r => setTimeout(r, 200));
    return { expanded: btn.getAttribute('aria-expanded') };
  });
  await p.keyboard.press('ArrowUp');
  await sleep(400);
  const subsUp = await p.evaluate(() => ({
    menu: !document.getElementById('subs-menu').hidden,
    active: document.activeElement.id,
    expanded: document.getElementById('subs-toggle').getAttribute('aria-expanded') }));
  check('↑ com o botão de legenda não abre a lista', subsUp.menu === false, subsUp);
  // ↑ de qualquer botão leva a seleção para a barra de progresso.
  check('↑ leva a seleção para a barra', subsUp.active === 'pl-seek', subsUp);
  await p.evaluate(() => document.getElementById('subs-toggle').focus());
  await sleep(150);
  await p.keyboard.press('Enter');
  await sleep(400);
  const subsEnter = await p.evaluate(() => ({ menu: !document.getElementById('subs-menu').hidden,
    expanded: document.getElementById('subs-toggle').getAttribute('aria-expanded') }));
  check('OK abre a lista de legendas', subsEnter.menu === true, subsEnter);
  await p.keyboard.press('Escape');
  await sleep(300);

  /* 5. volume: setas só andam, OK muta */
  const vol = await p.evaluate(async () => {
    const v = document.getElementById('video');
    v.muted = false; v.volume = 0.5;
    document.getElementById('pl-mute').focus();
    await new Promise(r => setTimeout(r, 200));
    return { vol: v.volume, muted: v.muted };
  });
  await p.keyboard.press('ArrowRight');
  await sleep(300);
  const volAfter = await p.evaluate(() => ({
    vol: +document.getElementById('video').volume.toFixed(2),
    muted: document.getElementById('video').muted,
    active: document.activeElement.id }));
  check('→ no botão de volume não mexe no nível', Math.abs(volAfter.vol - vol.vol) < 0.01, { vol, volAfter });
  check('→ no botão de volume anda a seleção', volAfter.active !== 'pl-mute', volAfter);
  await p.evaluate(() => document.getElementById('pl-mute').focus());
  await sleep(150);
  await p.keyboard.press('Enter');
  await sleep(300);
  const muteOn = await p.evaluate(() => ({ muted: document.getElementById('video').muted, vol: +document.getElementById('video').volume.toFixed(2) }));
  check('OK no botão de volume muta', muteOn.muted === true, muteOn);

  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await p.close();

  /* 4. paisagem: legenda mais longe do pé */
  const l = await b.newPage();
  await l.setViewport({ width: 844, height: 390, isMobile: true, hasTouch: true });
  await l.goto('http://127.0.0.1:8099/?tv=1', { waitUntil: 'domcontentloaded' });
  await sleep(2400);
  await open(l);
  await l.evaluate(async () => {
    const sel = document.getElementById('subs-select');
    for (let i = 0; i < 20 && sel.options.length < 2; i++) await new Promise(r => setTimeout(r, 400));
    const pt = [...sel.options].find((o) => /Portugu/i.test(o.textContent));
    if (pt) { sel.value = pt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    const v = document.getElementById('video'); v.currentTime = 8; try { await v.play(); } catch (e) {}
  });
  let land = null;
  for (let i = 0; i < 30; i++) {
    await l.evaluate(() => window.LPChrome.hide());
    await sleep(500);
    land = await l.evaluate(() => {
      const c = document.querySelector('.pl-captions');
      if (!c || !c.textContent.trim()) return null;
      const r = c.getBoundingClientRect();
      return { bottom: Math.round(r.bottom), vh: window.innerHeight, gap: Math.round(window.innerHeight - r.bottom) };
    });
    if (land) break;
  }
  check('paisagem: legenda a ~26 px do pé (não colada)', !!land && land.gap >= 20 && land.gap <= 32, land);
  await l.screenshot({ path: OUT + '/tv_landscape_cap.png' });
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
