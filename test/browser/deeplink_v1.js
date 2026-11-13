/* test/browser/deeplink_v1.js — deep link do stack (?hash=&index=&autoplay=1).
 *
 *   cd test/browser && node deeplink_v1.js
 *
 * Roda contra o app de verdade (http://127.0.0.1:8099) com /api/torrents
 * mockado: nenhum magnet é adicionado e a lista é sempre a mesma. Prova o que
 * o teste de unidade (test/deeplink.test.mjs) não alcança: o player abrindo no
 * arquivo certo, o autoplay sendo chamado, a espera de ~30 s e a tela normal
 * sem `hash`.
 */
const puppeteer = require('puppeteer-core');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const check = (n, ok, i) => { if (!ok) fails.push({ n, i }); console.log((ok ? 'ok   ' : 'FAIL ') + n + (ok ? '' : ' :: ' + JSON.stringify(i))); };

const BASE = 'http://127.0.0.1:8099';
const HASH = '1f'.repeat(20);          // 40 hex, nunca existe no Transmission
const OTHER = '2e'.repeat(20);
const MAIN = 'Episodio 01 [1080p].mkv';

const torrent = () => ({
  hash: HASH, id: 42, name: 'Episodio 01 pack', percentDone: 0.4, rateDownload: 900000, rateUpload: 0,
  eta: 600, status: 4, sizeWhenDone: 1400000000, leftUntilDone: 800000000, sequentialDownload: true,
  peersConnected: 7,
  files: [
    { index: 0, name: 'sample.mkv', length: 5 * 1024 * 1024, bytesCompleted: 5 * 1024 * 1024 },
    { index: 1, name: MAIN, length: 1350000000, bytesCompleted: 560000000 },
    { index: 2, name: 'Episodio 01.srt', length: 60000, bytesCompleted: 60000 }
  ]
});
const other = () => ({ hash: OTHER, id: 43, name: 'Outro', percentDone: 1, files: [{ index: 0, name: 'outro.mp4', length: 1000 }] });

(async () => {
  const b = await puppeteer.launch({
    executablePath: '/usr/bin/chromium', headless: 'new', protocolTimeout: 40000,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars', '--autoplay-policy=no-user-gesture-required']
  });

  /* Abre uma página nova com a lista mockada. `emptyPolls` = quantas leituras de
     /api/torrents devolvem lista vazia antes da lista real (torrent que ainda
     não chegou). Devolve também o que a página pediu. */
  async function openPage(search, opts) {
    const o = opts || {};
    const p = await b.newPage();
    const seen = { hls: [], polls: 0 };
    let polls = 0;
    await p.setRequestInterception(true);
    p.on('request', (r) => {
      const u = r.url(); const m = r.method();
      if (m === 'GET' && /\/api\/torrents$/.test(u)) {
        polls++; seen.polls = polls;
        const ready = polls > (o.emptyPolls || 0);
        return r.respond({ status: 200, contentType: 'application/json',
          body: JSON.stringify({ torrents: ready ? [torrent(), other()] : [] }) });
      }
      if (/\/pieces$/.test(u)) return r.respond({ status: 200, contentType: 'application/json', body: '{"pieces":[],"pieceCount":0}' });
      if (/\/subtitles/.test(u)) return r.respond({ status: 200, contentType: 'application/json', body: '{"tracks":[]}' });
      if (/\/markers/.test(u)) return r.respond({ status: 200, contentType: 'application/json', body: '{"duration":0,"chapters":[]}' });
      if (/\/thumb\//.test(u)) return r.respond({ status: 404, contentType: 'application/json', body: '{"error":"no"}' });
      if (/\/hls\//.test(u)) { seen.hls.push(u.replace(BASE, '')); return r.abort(); }
      r.continue();
    });
    p.on('pageerror', (e) => console.log('   PAGEERROR', e.message));
    // play() contado: o autoplay é decisão pura, não depende de o ffmpeg responder.
    await p.evaluateOnNewDocument(() => {
      window.__plays = 0;
      const raw = window.HTMLMediaElement.prototype.play;
      window.HTMLMediaElement.prototype.play = function () { window.__plays++; return Promise.resolve(); };
      void raw;
    });
    await p.setViewport({ width: 1280, height: 900 });
    await p.goto(BASE + '/' + search, { waitUntil: 'domcontentloaded' });
    return { p, seen };
  }

  const probe = (p) => p.evaluate(() => {
    const v = document.getElementById('video');
    const fe = document.getElementById('form-error');
    return {
      plays: window.__plays || 0,
      playerHidden: document.getElementById('player').hidden,
      title: document.getElementById('player-title').textContent,
      plOpen: document.body.classList.contains('pl-open'),
      current: window.LP && window.LP.current ? window.LP.current() : null,
      notice: fe.hidden ? '' : fe.textContent,
      cards: document.querySelectorAll('#torrents .card').length
    };
  });

  /* 1. sem params: a UI é a de sempre */
  {
    const { p, seen } = await openPage('');
    await sleep(1600);
    const s = await probe(p);
    check('sem params: player fechado', s.playerHidden === true && s.plOpen === false, s);
    check('sem params: a lista aparece normalmente', s.cards === 2, s);
    check('sem params: nenhum aviso e nenhum play', s.notice === '' && s.plays === 0, s);
    check('sem params: nada de /hls', seen.hls.length === 0, seen.hls);
    await p.close();
  }

  /* 2. deep link completo: abre o index pedido e chama play() */
  {
    const { p, seen } = await openPage(`?token=&hash=${HASH}&index=1&autoplay=1`);
    await sleep(2000);
    const s = await probe(p);
    check('completo: player abre', s.playerHidden === false && s.plOpen === true, s);
    check('completo: índice do arquivo pedido', s.current && s.current.index === 1 && s.current.name === MAIN, s);
    check('completo: título no painel', !!s.title && s.title !== '\u2014', s);
    check('completo: autoplay=1 chama play()', s.plays >= 1, s);
    check('completo: HLS pedido para o hash/index certo',
      seen.hls.some((u) => u.indexOf('/hls/' + HASH + '/1/') === 0), seen.hls.slice(0, 3));
    await p.close();
  }

  /* 3. só hash: abre o mesmo arquivo que o botão "▶ Assistir" do cartão abriria */
  let clickIndex = null;
  {
    const { p } = await openPage('');
    await sleep(1500);
    await p.evaluate(() => {
      const card = document.querySelector('#torrents .card .t-poster');
      if (card) card.click();
    });
    await sleep(1200);
    const s = await probe(p);
    clickIndex = s.current ? s.current.index : null;
    check('clique no cartão abre o vídeo principal (referência)', clickIndex !== null, s);
    await p.close();
  }
  {
    const { p, seen } = await openPage(`?hash=${HASH}`);
    await sleep(2000);
    const s = await probe(p);
    check('só hash: abre o vídeo principal', s.playerHidden === false && s.current && s.current.index === clickIndex, { s, clickIndex });
    check('só hash: sem autoplay o vídeo espera o dedo', s.plays === 0, s);
    check('só hash: HLS do índice principal',
      seen.hls.some((u) => u.indexOf('/hls/' + HASH + '/' + clickIndex + '/') === 0), seen.hls.slice(0, 3));
    await p.close();
  }

  /* 4. índice que não existe / inválido: nada abre, uma linha discreta */
  for (const raw of ['9', 'abc']) {
    const { p } = await openPage(`?hash=${HASH}&index=${raw}&autoplay=1`);
    await sleep(2000);
    const s = await probe(p);
    check(`index=${raw}: player fechado e linha discreta`,
      s.playerHidden === true && s.notice === 'torrent não encontrado nesta sessão' && s.plays === 0, s);
    check(`index=${raw}: a lista continua lá`, s.cards === 2, s);
    await p.close();
  }

  /* 5. torrent que ainda não chegou na lista: espera e abre sozinho */
  {
    const { p, seen } = await openPage(`?hash=${HASH}&index=1&autoplay=1`, { emptyPolls: 3 });
    await sleep(1200);
    const early = await probe(p);
    check('ainda não listado: player fechado, sem aviso, UI usável',
      early.playerHidden === true && early.notice === '', early);
    await sleep(5200);
    const late = await probe(p);
    check('torrent chegou: abre sozinho no arquivo pedido',
      late.playerHidden === false && late.current && late.current.index === 1, late);
    check('torrent chegou: autoplay rodou', late.plays >= 1, late);
    console.log('   polls observados:', seen.polls);
    await p.close();
  }

  /* 6. hash que nunca aparece: ~30 s de paciência e depois a linha discreta */
  {
    const { p } = await openPage('?hash=' + 'ab'.repeat(20) + '&index=0&autoplay=1');
    await sleep(28000);
    const before = await probe(p);
    check('hash desconhecido: nada abre e nenhum aviso antes dos 30 s',
      before.playerHidden === true && before.notice === '' && before.cards === 2, before);
    await sleep(5000);
    const after = await probe(p);
    check('hash desconhecido: desiste com a linha discreta depois dos 30 s',
      after.playerHidden === true && after.notice === 'torrent não encontrado nesta sessão', after);
    await p.close();
  }

  await b.close();
  console.log(fails.length ? 'FALHAS: ' + fails.length : 'TODOS OS CHECKS OK');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
