const puppeteer = require('puppeteer-core');
const OUT = require('os').tmpdir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };
const HASH = 'f'.repeat(40);
const listPayload = () => [{ hash: HASH, id: 9, name: 'Novo Episodio - 01 [1080p].mkv', percentDone: 0.12,
  rateDownload: 1800000, rateUpload: 0, eta: 300, status: 4, sizeWhenDone: 1400000000, leftUntilDone: 1200000000,
  sequentialDownload: true, peersConnected: 12,
  files: [{ index: 0, name: 'Novo Episodio - 01 [1080p].mkv', length: 1400000000, bytesCompleted: 168000000 }] }];
(async () => {
  const b = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: 'new', protocolTimeout: 40000,
    args: ['--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--hide-scrollbars'] });
  const p = await b.newPage();
  let posted = null;
  let added = false;
  await p.setRequestInterception(true);
  p.on('request', (r) => {
    const u = r.url(); const m = r.method();
    if (m === 'POST' && /\/api\/torrents$/.test(u)) {
      posted = r.postData();
      added = true;
      return r.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ hash: HASH, id: 9, name: 'Novo' }) });
    }
    if (m === 'GET' && /\/api\/torrents$/.test(u)) {
      return r.respond({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ torrents: added ? listPayload() : [] }) });
    }
    if (/\/thumb\//.test(u)) return r.respond({ status: 404, contentType: 'application/json', body: '{"error":"no"}' });
    if (/\/pieces$/.test(u)) return r.respond({ status: 200, contentType: 'application/json', body: '{"pieces":[],"pieceCount":0}' });
    if (/\/markers/.test(u)) return r.respond({ status: 200, contentType: 'application/json', body: '{"duration":0,"chapters":[]}' });
    r.continue();
  });
  const reqs = [];
  p.on('request', (r) => { if (/\/api\/torrents/.test(r.url())) reqs.push(r.method() + ' ' + r.url().replace('http://127.0.0.1:8099', '')); });
  p.on('pageerror', (e) => console.log('PAGEERROR', e.message));
  p.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text()); });
  await p.setViewport({ width: 1280, height: 900 });
  await p.goto('http://127.0.0.1:8099/', { waitUntil: 'domcontentloaded' });
  await sleep(1200);
  const empty = await p.evaluate(() => ({ hidden: document.getElementById('torrents-empty').hidden, n: document.querySelectorAll('#torrents .torrent').length }));
  check('sem torrents mostra o convite', empty.hidden === false && empty.n === 0, empty);

  await p.type('#magnet-input', 'magnet:?xt=urn:btih:' + HASH + '&dn=Novo');
  await p.click('#add-btn');
  await sleep(2600);
  const after = await p.evaluate(() => {
    const c = document.querySelector('#torrents .torrent');
    if (!c) return { none: true };
    const cs = getComputedStyle(c);
    return { none: false, isNew: c.classList.contains('is-new'),
      hasPoster: !!c.querySelector('.t-poster'),
      badge: (c.querySelector('.t-badge') || {}).textContent,
      badgeDl: (c.querySelector('.t-badge') || {}).className,
      progressW: (c.querySelector('.t-progress-fill') || {}).style ? c.querySelector('.t-progress-fill').style.width : null,
      state: (c.querySelector('.t-state') || {}).textContent,
      title: (c.querySelector('.t-name') || {}).textContent,
      top: Math.round(c.getBoundingClientRect().top),
      inView: c.getBoundingClientRect().top >= 0 && c.getBoundingClientRect().top < window.innerHeight };
  });
  check('magnet enviado como POST /api/torrents', !!posted && /btih:/.test(posted), posted);
  check('o cartão aparece na grade, com miniatura e selo de download', !after.none && after.hasPoster && after.badgeDl.indexOf('is-dl') >= 0, after);
  check('o cartão novo é trazido para a vista', after.inView === true, after);
  // O navegador serializa 12.0% como 12%.
  check('barra de download aparece na miniatura', parseFloat(after.progressW) === 12, after.progressW);
  check('estado curto na vitrine', /12%/.test(String(after.state)), after.state);
  console.log('   reqs:', JSON.stringify(reqs.slice(-6)));
  console.log('   html:', (await p.evaluate(() => document.getElementById('torrents').innerHTML)).slice(0, 200));
  await p.screenshot({ path: OUT + '/home_added.png' });
  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
