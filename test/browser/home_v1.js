const puppeteer = require('puppeteer-core');
const OUT = require('os').tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (name, ok, info) => { if (!ok) fails.push({ name, info }); console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' :: ' + JSON.stringify(info))); };
(async () => {
  const b = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: 'new', protocolTimeout: 40000,
    args: ['--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--hide-scrollbars'] });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e.message)));
  p.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text()); });
  await p.setViewport({ width: 1280, height: 900 });
  await p.goto('http://127.0.0.1:8099/', { waitUntil: 'networkidle2' });
  await sleep(3000);

  const grid = await p.evaluate(() => {
    const cards = [...document.querySelectorAll('#torrents .torrent')];
    return { view: document.body.className, n: cards.length,
      cols: getComputedStyle(document.getElementById('torrents')).gridTemplateColumns,
      posters: cards.map((c) => {
        const po = c.querySelector('.t-poster'); const img = c.querySelector('.t-thumb');
        const r = po ? po.getBoundingClientRect() : null;
        return { w: r ? Math.round(r.width) : 0, h: r ? Math.round(r.height) : 0,
          ratio: r && r.width ? +(r.width / r.height).toFixed(2) : 0,
          src: img ? String(img.getAttribute('src') || '') : '',
          nat: img ? img.naturalWidth : 0,
          badge: (c.querySelector('.t-badge') || {}).textContent,
          title: (c.querySelector('.t-name') || {}).textContent };
      }) };
  });
  check('home abre em modo grade', /view-grid/.test(grid.view), grid.view);
  check('grade tem colunas', grid.cols.split(' ').length >= 2, grid.cols);
  check('cada cartão tem miniatura 16:9', grid.posters.length > 0 && grid.posters.every((x) => x.ratio > 1.7 && x.ratio < 1.85), grid.posters);
  check('miniatura é um quadro do vídeo (jpg servido)', grid.posters.some((x) => x.nat > 100) || grid.posters.some((x) => /\/thumb\//.test(x.src)), grid.posters);
  console.log('   posters:', JSON.stringify(grid.posters));
  await p.screenshot({ path: OUT + '/home_grid.png' });

  // clicar na miniatura abre o player no maior vídeo do torrent
  const box = await p.evaluate(() => {
    const po = document.querySelector('#torrents .torrent .t-poster');
    const r = po.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  });
  await p.mouse.click(box.x, box.y);
  await sleep(3500);
  const play = await p.evaluate(() => {
    const pv = document.getElementById('player');
    const v = document.getElementById('video');
    return { open: !pv.hidden, src: (v.currentSrc || v.src || '').slice(0, 80), t: +v.currentTime.toFixed(1),
      title: document.getElementById('player-title').textContent };
  });
  check('um clique na miniatura abre o player', play.open === true, play);
  // HLS via hls.js entra como blob: (MediaSource), nao como m3u8 na URL.
  check('o player carrega um vídeo', /^(blob:|https?:)/.test(play.src) && play.src.length > 10, play);
  check('o vídeo avança', play.t > 0.5, play);
  await p.evaluate(() => document.getElementById('player-close').click());
  await sleep(600);

  // ⋯ abre a ficha técnica
  await p.evaluate(() => document.querySelector('#torrents .torrent .t-more').click());
  await sleep(400);
  const openDet = await p.evaluate(() => {
    const c = document.querySelector('#torrents .torrent');
    const st = c.querySelector('.stats'); const fl = c.querySelector('.files');
    return { open: c.classList.contains('t-open'), statsVisible: !!st && getComputedStyle(st).display !== 'none',
      filesVisible: !!fl && getComputedStyle(fl).display !== 'none' };
  });
  check('"⋯" abre a ficha técnica do cartão', openDet.open && openDet.statsVisible, openDet);
  await p.evaluate(() => document.querySelector('#torrents .torrent .t-more').click());
  await sleep(300);

  // modo lista
  await p.click('#view-list');
  await sleep(500);
  const list = await p.evaluate(() => {
    const po = document.querySelector('#torrents .torrent .t-poster');
    const st = document.querySelector('#torrents .torrent .stats');
    return { view: document.body.className, posterHidden: getComputedStyle(po).display === 'none',
      statsVisible: getComputedStyle(st).display !== 'none',
      col: getComputedStyle(document.getElementById('torrents')).display };
  });
  check('modo lista esconde a miniatura e volta a ficha', list.posterHidden && list.statsVisible && list.col === 'flex', list);
  await p.screenshot({ path: OUT + '/home_list.png' });

  // a escolha sobrevive ao recarregar
  await p.reload({ waitUntil: 'networkidle2' });
  await sleep(1800);
  const kept = await p.evaluate(() => document.body.className);
  check('modo escolhido é lembrado no reload', /view-list/.test(kept), kept);
  await p.click('#view-grid');
  await sleep(400);
  check('volta para a grade', /view-grid/.test(await p.evaluate(() => document.body.className)), '');

  // celular
  const m = await b.newPage();
  await m.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await m.goto('http://127.0.0.1:8099/', { waitUntil: 'networkidle2' });
  await sleep(2600);
  const mob = await m.evaluate(() => {
    const cs = document.getElementById('torrents');
    const po = document.querySelector('#torrents .torrent .t-poster');
    const r = po.getBoundingClientRect();
    const btn = document.querySelector('#torrents .torrent .t-play');
    return { cols: getComputedStyle(cs).gridTemplateColumns, w: Math.round(r.width), h: Math.round(r.height),
      playOpacity: getComputedStyle(btn).opacity, overflow: document.documentElement.scrollWidth > window.innerWidth };
  });
  check('celular: uma coluna, poster cheio, sem overflow', mob.cols.split(' ').length === 1 && mob.w > 340 && !mob.overflow, mob);
  check('celular: botão de play visível (sem hover)', parseFloat(mob.playOpacity) > 0.5, mob);
  await m.screenshot({ path: OUT + '/home_mobile.png' });
  check('sem erros de página', errs.length === 0, errs.slice(0, 4));
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
