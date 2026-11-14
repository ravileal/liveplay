/* test/deeplink.test.mjs — decisão do deep link do liveplay, sem rede e sem DOM.
 *
 *   node --test test/deeplink.test.mjs
 *
 * O módulo testado é web/deeplink.js, o mesmo que o iframe do anime-tracker usa
 * via /static/app.js. Os quatro casos pedidos (hash completo, só hash, index
 * inválido, sem params) e o retry de ~30 s do torrent que ainda não chegou.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const deeplink = require('../web/deeplink.js');

const HASH = 'dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c';

const TORRENT = {
  hash: HASH,
  name: 'Big Buck Bunny',
  percentDone: 0.31,
  files: [
    { index: 0, name: 'sample.mkv', length: 5 * 1024 * 1024 },
    { index: 1, name: 'Big Buck Bunny.mp4', length: 276 * 1024 * 1024 },
    { index: 2, name: 'legenda.srt', length: 80 * 1024 }
  ]
};

/* --------------------------------------------------------------- target() */

test('completo: hash + index + autoplay=1', () => {
  const t = deeplink.target(`?token=abc&hash=${HASH}&index=1&autoplay=1`);
  assert.deepEqual(t, { hash: HASH, local: '', index: 1, autoplay: true, badIndex: false,
    translate: false, report: '' });
});

test('só hash: index fica nulo e o autoplay desligado', () => {
  const t = deeplink.target(`?token=abc&hash=${HASH}`);
  assert.deepEqual(t, { hash: HASH, local: '', index: null, autoplay: false, badIndex: false,
    translate: false, report: '' });
});

test('index inválido vira badIndex, nunca um NaN silencioso', () => {
  for (const raw of ['abc', '-1', '1.5', '']) {
    const t = deeplink.target(`?hash=${HASH}&index=${raw}`);
    assert.equal(t.badIndex, true, `index=${raw}`);
    assert.equal(t.index, null, `index=${raw}`);
  }
});

test('sem params: nada de deep link', () => {
  for (const search of ['', '?', '?token=abc']) {
    const t = deeplink.target(search);
    assert.equal(t.hash, '');
    assert.equal(t.index, null);
    assert.equal(t.autoplay, false);
    assert.equal(t.badIndex, false);
  }
});

test('lixo em volta não derruba o parse', () => {
  assert.equal(deeplink.target(undefined).hash, '');
  assert.equal(deeplink.target(null).hash, '');
  const t = deeplink.target(`?hash=%20${HASH}%20&autoplay=true&index=+2`);
  assert.equal(t.hash, HASH);
  assert.equal(t.index, 2);
  assert.equal(t.autoplay, true);
});

/* --------------------------------------------------------------- decide() */

test('sem hash: nenhuma ação, UI idêntica à de sempre', () => {
  const t = deeplink.target('?token=abc');
  assert.deepEqual(deeplink.decide(t, [TORRENT], 0), { action: 'none' });
  assert.deepEqual(deeplink.decide(t, [], 60000), { action: 'none' });
});

test('torrent na lista + index: abre exatamente aquele arquivo', () => {
  const t = deeplink.target(`?hash=${HASH}&index=1&autoplay=1`);
  const v = deeplink.decide(t, [TORRENT], 0);
  assert.equal(v.action, 'open');
  assert.equal(v.hash, HASH);
  assert.equal(v.index, 1);
  assert.equal(v.name, 'Big Buck Bunny.mp4');
  assert.equal(v.autoplay, true);
});

test('só hash: abre o vídeo principal, não o sample nem a legenda', () => {
  const t = deeplink.target(`?hash=${HASH}`);
  const withoutFirst = { ...TORRENT, files: TORRENT.files.slice(1) };
  const v = deeplink.decide(t, [withoutFirst], 0);
  assert.equal(v.action, 'open');
  assert.equal(v.index, 1);
  assert.equal(v.autoplay, false);
});

test('só hash: sample de 5 MB ou menos não conta como vídeo (regra do app.js)', () => {
  const sampleOnly = {
    ...TORRENT,
    files: [
      { index: 0, name: 'sample.mkv', length: 5 * 1024 * 1024 },
      { index: 1, name: 'legenda.srt', length: 4096 }
    ]
  };
  assert.deepEqual(deeplink.decide(deeplink.target(`?hash=${HASH}`), [sampleOnly], 0),
    { action: 'miss', reason: 'index' });
  // Um index explícito continua valendo: quem pede, sabe o que quer.
  assert.equal(deeplink.decide(deeplink.target(`?hash=${HASH}&index=0`), [sampleOnly], 0).action, 'open');
});

test('torrent ainda não listado: espera, e desiste só depois de ~30 s', () => {
  const t = deeplink.target(`?hash=${HASH}&index=1&autoplay=1`);
  assert.deepEqual(deeplink.decide(t, [], 0), { action: 'wait' });
  assert.deepEqual(deeplink.decide(t, [], deeplink.WAIT_MS - 1), { action: 'wait' });
  assert.deepEqual(deeplink.decide(t, [], deeplink.WAIT_MS), { action: 'miss', reason: 'torrent' });
  assert.equal(deeplink.WAIT_MS, 30000);
});

test('metadata pendente: espera em vez de acusar índice inexistente', () => {
  const pending = { hash: HASH, files: [] };
  const t = deeplink.target(`?hash=${HASH}&index=1`);
  assert.deepEqual(deeplink.decide(t, [pending], 1000), { action: 'wait' });
  assert.deepEqual(deeplink.decide(t, [pending], 40000), { action: 'miss', reason: 'torrent' });
});

test('index inexistente num torrent com arquivos: desiste na hora', () => {
  const t = deeplink.target(`?hash=${HASH}&index=9`);
  assert.deepEqual(deeplink.decide(t, [TORRENT], 0), { action: 'miss', reason: 'index' });
});

test('index inválido nem olha a lista', () => {
  const t = deeplink.target(`?hash=${HASH}&index=abc`);
  assert.deepEqual(deeplink.decide(t, [TORRENT], 0), { action: 'miss', reason: 'index' });
});

test('hash em maiúsculas e hashString do servidor casam', () => {
  const upper = { hashString: HASH.toUpperCase(), files: TORRENT.files };
  const v = deeplink.decide(deeplink.target(`?hash=${HASH}&index=1`), [upper], 0);
  assert.equal(v.action, 'open');
  assert.equal(v.index, 1);
});

test('elapsedMs inválido não desiste cedo', () => {
  const t = deeplink.target(`?hash=${HASH}&index=1`);
  assert.equal(deeplink.decide(t, [], NaN).action, 'wait');
  assert.equal(deeplink.decide(t, [], undefined).action, 'wait');
});

/* -------------------------------------------------------- arquivo local */

const REF = Buffer.from('/animes/Show/Season 4/Ep 06.mkv', 'utf8').toString('base64url');

test('local: o ref chega inteiro e não vira hash', () => {
  const t = deeplink.target(`?token=abc&local=${REF}&autoplay=1`);
  assert.equal(t.local, REF);
  assert.equal(t.hash, '');
  assert.equal(t.autoplay, true);
});

test('local: abre na hora, sem esperar /api/torrents', () => {
  assert.deepEqual(deeplink.decide(deeplink.target(`?local=${REF}&autoplay=1`), [], 0),
    { action: 'open-local', local: REF, autoplay: true });
  // lista vazia, passado o prazo, ainda abre: arquivo local não depende de torrent
  assert.deepEqual(deeplink.decide(deeplink.target(`?local=${REF}`), [], 60000),
    { action: 'open-local', local: REF, autoplay: false });
});

test('local vence hash se os dois vierem na mesma URL', () => {
  const verdict = deeplink.decide(deeplink.target(`?hash=${HASH}&local=${REF}`), [TORRENT], 0);
  assert.equal(verdict.action, 'open-local');
  assert.equal(verdict.local, REF);
});

/* ------------------------------------------ retorno de progresso e traducao */

test('report: só URL absoluta http(s) é aceita', () => {
  const ok = deeplink.target(`?hash=${HASH}&report=${encodeURIComponent('http://127.0.0.1:8481/api/v1/episodes/7/progress')}`);
  assert.equal(ok.report, 'http://127.0.0.1:8481/api/v1/episodes/7/progress');
  assert.equal(deeplink.target(`?hash=${HASH}&report=${encodeURIComponent('https://api.example.com/p')}`).report,
    'https://api.example.com/p');

  for (const raw of ['/api/v1/progress', 'javascript:alert(1)', 'ftp://x/y', 'api/v1/progress', '']) {
    assert.equal(deeplink.target(`?hash=${HASH}&report=${encodeURIComponent(raw)}`).report, '', raw);
  }
});

test('report sem hash nem local continua parseado (quem decide é o app.js)', () => {
  const t = deeplink.target('?report=http%3A%2F%2F127.0.0.1%3A1%2Fp');
  assert.equal(t.report, 'http://127.0.0.1:1/p');
  assert.equal(t.hash, '');
  assert.equal(deeplink.decide(t, [], 0).action, 'none');
});

test('translate: 1/true/yes ligam, o resto não', () => {
  for (const raw of ['1', 'true', 'YES', ' True ']) {
    assert.equal(deeplink.target(`?hash=${HASH}&translate=${encodeURIComponent(raw)}`).translate, true, raw);
  }
  for (const raw of ['', '0', 'false', 'nao', '2']) {
    assert.equal(deeplink.target(`?hash=${HASH}&translate=${encodeURIComponent(raw)}`).translate, false, raw);
  }
  assert.equal(deeplink.target(`?hash=${HASH}`).translate, false);
});

test('translate e report convivem com autoplay e index', () => {
  const t = deeplink.target(`?token=t&hash=${HASH}&index=2&autoplay=1&translate=1&report=${encodeURIComponent('http://h:1/k')}`);
  assert.equal(t.autoplay, true);
  assert.equal(t.translate, true);
  assert.equal(t.report, 'http://h:1/k');
  assert.equal(t.index, 2);
});
