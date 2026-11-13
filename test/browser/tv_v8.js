const puppeteer = require('puppeteer-core');
const OUT = require('os').tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };
(async () => {
  const b = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: 'new', protocolTimeout: 40000,
    args: ['--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--hide-scrollbars','--autoplay-policy=no-user-gesture-required'] });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e.message)));
  await p.setViewport({ width: 1920, height: 1080 });
  await p.goto('http://127.0.0.1:8099/', { waitUntil: 'domcontentloaded' });
  await sleep(2400);
  await p.evaluate(() => document.querySelector('#torrents .t-poster').click());
  for (let i = 0; i < 14; i++) { await sleep(1200); if (await p.evaluate(() => document.getElementById('video').currentTime > 1)) break; }

  const cfgState = () => p.evaluate(() => {
    const scrim = document.getElementById('cfg-scrim');
    const layer = document.querySelector('.pl-captions');
    const rows = [...document.querySelectorAll('#cfg-rows .cfg-row')].map((r) => ({
      key: r.getAttribute('data-key'), value: (r.querySelector('.cfg-value') || {}).textContent }));
    const pv = document.getElementById('cfg-preview-text');
    const cs = layer ? getComputedStyle(layer) : null;
    return {
      open: !!(scrim && !scrim.hidden), paused: document.getElementById('video').paused,
      active: document.activeElement.id || document.activeElement.getAttribute('data-key') || document.activeElement.className,
      rows, n: rows.length,
      z: scrim ? getComputedStyle(scrim).zIndex : null,
      layer: cs ? { color: cs.color, font: cs.fontSize, family: cs.fontFamily.split(',')[0], shadow: cs.textShadow.slice(0, 40), bottom: layer.style.bottom } : null,
      preview: pv ? { color: getComputedStyle(pv).color, size: getComputedStyle(pv).fontSize, family: getComputedStyle(pv).fontFamily.split(',')[0] } : null,
      stored: localStorage.getItem('tp.subsStyle')
    };
  });

  // 0. o botão faz parte do anel do controle remoto
  await p.evaluate(() => {
    const sel = document.getElementById('subs-select');
    window.LPChrome.show();
    document.getElementById('subs-toggle').focus();
  });
  await sleep(300);
  await p.keyboard.press('ArrowRight'); await sleep(300);
  const ring = await p.evaluate(() => document.activeElement.id);
  check('setas alcançam o botão de configurações', ring === 'pl-cfg', { ring });

  // 1. botão de configurações abre o modal e pausa
  const hasGear = await p.evaluate(() => !!document.getElementById('pl-cfg'));
  check('botão de configurações existe na HUD', hasGear === true, null);
  await p.keyboard.press('Enter');   // abre pelo controle, com o botão em foco
  await sleep(600);
  const s0 = await cfgState();
  check('modal abre pausando o filme', s0.open === true && s0.paused === true, { open: s0.open, paused: s0.paused });
  check('modal fica acima de toda a HUD', Number(s0.z) >= 60, { z: s0.z });
  check('tem as sete opções de legenda', s0.n === 7, s0.rows);
  check('foco inicial dentro do modal', /cfg|preset/.test(String(s0.active)), { active: s0.active });

  // 2. navegação por setas muda valor e aplica de verdade
  const rowIndex = (k) => p.evaluate((key) => [...document.querySelectorAll('#cfg-rows .cfg-row')]
    .findIndex((r) => r.getAttribute('data-key') === key), k);
  const focusRow = async (k) => {
    const list = await p.evaluate(() => [...document.querySelectorAll('.cfg-modal .cfg-row, .cfg-modal .cfg-btn')].length);
    for (let i = 0; i < list + 2; i++) {
      const cur = await p.evaluate(() => document.activeElement.getAttribute('data-key'));
      if (cur === k) return true;
      await p.keyboard.press('ArrowDown'); await sleep(120);
    }
    return false;
  };
  await focusRow('size');
  await p.keyboard.press('ArrowRight'); await sleep(300);
  await p.keyboard.press('ArrowRight'); await sleep(300);
  const s1 = await cfgState();
  const sizeVal = s1.rows.find((r) => r.key === 'size').value;
  check('←/→ muda o tamanho e aplica na legenda', /px/.test(sizeVal) && parseFloat(s1.layer.font) > 20, { sizeVal, layer: s1.layer });

  await focusRow('color');
  await p.keyboard.press('ArrowRight'); await sleep(300);
  const s2 = await cfgState();
  check('cor muda na camada e no preview',
    s2.layer.color !== s1.layer.color && s2.preview.color === s2.layer.color, { before: s1.layer.color, after: s2.layer.color, pv: s2.preview.color });

  await focusRow('shadow');
  await p.keyboard.press('ArrowRight'); await sleep(300);
  const s3 = await cfgState();
  check('sombra muda o text-shadow', s3.layer.shadow !== s2.layer.shadow, { before: s2.layer.shadow, after: s3.layer.shadow });

  await focusRow('bottomPct');
  await p.keyboard.press('ArrowRight'); await sleep(300);
  const s4 = await cfgState();
  check('posição na tela muda o bottom da legenda', s4.layer.bottom !== s3.layer.bottom, { before: s3.layer.bottom, after: s4.layer.bottom });

  await focusRow('font');
  await p.keyboard.press('ArrowRight'); await sleep(300);
  const s5 = await cfgState();
  check('fonte muda na camada', s5.layer.family !== s4.layer.family, { before: s4.layer.family, after: s5.layer.family });

  // 3. presets
  const presetClick = await p.evaluate(() => {
    const btn = [...document.querySelectorAll('#cfg-presets .cfg-btn')].find((b) => /Cinema/.test(b.textContent));
    if (!btn) return false;
    btn.click();
    return true;
  });
  await sleep(400);
  const s6 = await cfgState();
  check('preset Cinema aplica tamanho/cor/fonte',
    presetClick === true && s6.rows.find((r) => r.key === 'size').value === '36 px' &&
    /255, 230, 128/.test(s6.layer.color) && /Georgia|serif/i.test(s6.layer.family), s6.rows);
  const presetOn = await p.evaluate(() => {
    const on = document.querySelector('#cfg-presets .cfg-btn.is-on');
    return on ? on.textContent : null;
  });
  check('preset aplicado fica marcado', presetOn === 'Cinema', { presetOn });

  // 4. gravação + persistência no reload
  const stored = JSON.parse((await cfgState()).stored || '{}');
  check('configuração é gravada', stored.size === 36 && stored.font === 'serif', stored);

  // 5. fechar com voltar e devolver o foco ao botão
  await p.keyboard.press('Escape'); await sleep(400);
  const closed = await p.evaluate(() => ({ open: !document.getElementById('cfg-scrim').hidden,
    active: document.activeElement.id }));
  check('Esc fecha o modal e devolve o foco ao botão', closed.open === false && closed.active === 'pl-cfg', closed);

  // 6. depois de fechar, as setas voltam a ser do player
  const beforeSeek = await p.evaluate(() => document.getElementById('video').currentTime);
  await p.evaluate(() => document.getElementById('pl-seek').focus());
  await sleep(200);
  await p.keyboard.press('ArrowRight');
  await sleep(700);
  const afterSeek = await p.evaluate(() => document.getElementById('video').currentTime);
  check('fechado, as setas voltam a buscar no player', afterSeek > beforeSeek + 3, { beforeSeek, afterSeek });

  // 7. reload mantém o estilo
  await p.reload({ waitUntil: 'domcontentloaded' });
  await sleep(2600);
  const persisted = await p.evaluate(() => JSON.parse(localStorage.getItem('tp.subsStyle') || '{}'));
  check('estilo persiste no reload', persisted.size === 36, persisted);

  await p.screenshot({ path: OUT + '/cfg_modal.png' });
  await p.keyboard.press('Enter');   // abre pelo controle, com o botão em foco
  await sleep(700);
  await p.screenshot({ path: OUT + '/cfg_modal_open.png' });

  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
