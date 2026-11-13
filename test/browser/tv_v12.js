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
  await p.goto('http://127.0.0.1:8099/?tv=1', { waitUntil: 'domcontentloaded' });
  await sleep(2600);
  // estante em modo TV: entra no primeiro cartão
  await p.evaluate(() => { const c = document.querySelector('#torrents .t-poster'); if (c) c.click(); });
  for (let i = 0; i < 16; i++) { await sleep(1200); if (await p.evaluate(() => { const v = document.getElementById('video'); return v && v.currentTime > 1; })) break; }
  const tvMode = await p.evaluate(() => document.getElementById('player').classList.contains('is-tv'));
  check('player está em modo TV', tvMode === true, { tvMode });

  await p.evaluate(() => { window.LPChrome.show(); document.getElementById('pl-cfg').click(); });
  await sleep(800);
  const aberto = await p.evaluate(() => ({
    open: !document.getElementById('cfg-scrim').hidden,
    head: getComputedStyle(document.querySelector('.cfg-head')).display,
    focus: document.activeElement.getAttribute('data-preset') || document.activeElement.getAttribute('data-key') || document.activeElement.tagName,
    visiveis: [...document.querySelectorAll('#cfg-modal .cfg-row, #cfg-modal .cfg-btn')].filter((n) => n.offsetParent !== null).length
  }));
  check('modal abre na TV sem cabeçalho', aberto.open === true && aberto.head === 'none', aberto);
  check('foco inicial cai num controle visível', aberto.focus === 'classico', aberto);

  await p.keyboard.press('ArrowDown'); await sleep(300);
  check('↓ leva ao primeiro item da lista', (await p.evaluate(() => document.activeElement.getAttribute('data-key'))) === 'size', null);
  await p.keyboard.press('ArrowRight'); await sleep(300);
  const tam = await p.evaluate(() => document.querySelector('.cfg-row[data-key="size"] .cfg-value').textContent);
  check('→ muda o tamanho na TV', /px/.test(tam), { tam });
  await p.keyboard.press('ArrowRight'); await sleep(200);
  await p.keyboard.press('ArrowDown'); await sleep(200);
  await p.keyboard.press('ArrowRight'); await sleep(300);
  const cor = await p.evaluate(() => ({ key: document.activeElement.getAttribute('data-key'),
    val: document.querySelector('.cfg-row[data-key="color"] .cfg-value').textContent }));
  check('↓ desce de linha e → muda o valor', cor.key === 'color' && cor.val !== 'Branco', cor);

  // volta ao carrossel e confirma que o OK aplica
  for (let i = 0; i < 8; i++) {
    if ((await p.evaluate(() => !!document.activeElement.getAttribute('data-preset'))) === true) break;
    await p.keyboard.press('ArrowUp'); await sleep(180);
  }
  const noPreset = await p.evaluate(() => document.activeElement.getAttribute('data-preset'));
  await p.keyboard.press('ArrowRight'); await sleep(400);
  const aplicado = await p.evaluate(() => (document.querySelector('#cfg-presets .cfg-btn.is-on') || {}).textContent || null);
  check('↑ volta aos presets e → aplica', !!noPreset && !!aplicado && aplicado !== 'Clássico', { noPreset, aplicado });

  const xOculto = await p.evaluate(() => document.getElementById('cfg-close').offsetParent === null);
  check('X segue fora da tela na TV', xOculto === true, null);

  await p.screenshot({ path: OUT + '/cfg_tv.png' });
  check('sem erros de página', errs.length === 0, errs.slice(0, 3));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
