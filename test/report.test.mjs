/* test/report.test.mjs — retorno de progresso do player, sem rede e sem DOM.
 *
 *   node --test test/report.test.mjs
 *
 * O módulo é web/report.js (o mesmo que /static/report.js entrega ao iframe):
 * POST a cada 15 s de reprodução e no pause/ended/pagehide, corpo
 * {positionSeconds, durationSeconds}, header X-Player-Token, falha silenciosa.
 * `create()` recebe `send` e `clock` injetados, então o teste mede o relógio e
 * guarda o que sairia na rede.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const report = require('../web/report.js');

const URL_REPORT = 'http://127.0.0.1:8481/api/v1/episodes/7/progress';

/* Relógio e rede de mentira: nada dorme, nada sai da máquina. */
function harness(options = {}) {
  let now = 0;
  const sent = [];
  const control = report.create({
    url: URL_REPORT,
    token: 'tok-123',
    clock: () => now,
    send: (url, text, token) => {
      sent.push({ url, text, token, body: JSON.parse(text) });
      return options.send ? options.send(url, text, token) : null;
    }
  });
  return {
    control,
    sent,
    advance(ms) { now += ms; },
    get now() { return now; }
  };
}

/* ------------------------------------------------------------- body() */

test('body: durações inválidas não viram corpo', () => {
  for (const duration of [0, -3, NaN, Infinity, undefined, null, 'x']) {
    assert.equal(report.body(10, duration), null, String(duration));
  }
  assert.equal(report.body(NaN, 100), null);
});

test('body: posição é presa à duração e arredondada a 3 casas', () => {
  assert.deepEqual(report.body(10.123456, 1400), { positionSeconds: 10.123, durationSeconds: 1400 });
  assert.deepEqual(report.body(-5, 100), { positionSeconds: 0, durationSeconds: 100 });
  assert.deepEqual(report.body(200, 100), { positionSeconds: 100, durationSeconds: 100 });
  assert.deepEqual(report.body(0, 1440.5), { positionSeconds: 0, durationSeconds: 1440.5 });
});

/* ---------------------------------------------------------- primeira vez */

test('sem url: o controlador existe e nunca posta', () => {
  const control = report.create({ url: '', token: 't', clock: () => 0, send: () => {} });
  assert.equal(control.enabled(), false);
  assert.equal(control.tick(10, 100, true), false);
  assert.equal(control.checkpoint(10, 100), false);
  assert.equal(control.sent(), 0);
});

test('janela de 15 s começa na reprodução, não no carregamento', () => {
  const h = harness();
  assert.equal(h.control.enabled(), true);
  // primeiro tick só abre a janela
  assert.equal(h.control.tick(0, 1400, true), false);
  h.advance(report.EVERY_MS - 1);
  assert.equal(h.control.tick(14, 1400, true), false);
  assert.equal(h.sent.length, 0);

  h.advance(1);
  assert.equal(h.control.tick(15.5, 1400, true), true);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].body, { positionSeconds: 15.5, durationSeconds: 1400 });
  assert.equal(h.sent[0].url, URL_REPORT);
  assert.equal(h.sent[0].token, 'tok-123');
});

test('pausado não fecha janela: o POST só sai quando o vídeo anda', () => {
  const h = harness();
  h.control.tick(0, 1400, true);
  h.advance(report.EVERY_MS * 2);
  assert.equal(h.control.tick(0, 1400, false), false);
  assert.equal(h.sent.length, 0);
  // voltou a tocar: a janela vencida dispara no primeiro tick com playing
  assert.equal(h.control.tick(1, 1400, true), true);
  assert.equal(h.sent.length, 1);
});

test('checkpoint posta na hora, mesmo sem 15 s (pause/ended/pagehide)', () => {
  const h = harness();
  h.control.tick(3, 1400, true);
  h.advance(2000);
  assert.equal(h.control.checkpoint(5, 1400), true);
  assert.deepEqual(h.sent[0].body, { positionSeconds: 5, durationSeconds: 1400 });
});

test('o mesmo instante duas vezes seguidas não vira dois POSTs', () => {
  const h = harness();
  h.control.checkpoint(5, 1400);
  h.advance(200);            // pause + pagehide no mesmo gesto
  h.control.checkpoint(5, 1400);
  assert.equal(h.sent.length, 1);

  h.advance(5000);           // bem depois, o mesmo segundo ainda é informação
  h.control.checkpoint(5, 1400);
  assert.equal(h.sent.length, 2);
});

test('duração desconhecida: nada sai, nem no pause', () => {
  const h = harness();
  h.control.tick(0, 0, true);
  h.advance(report.EVERY_MS);
  assert.equal(h.control.tick(15, 0, true), false);
  assert.equal(h.control.checkpoint(15, Infinity), false);
  assert.equal(h.sent.length, 0);
});

test('falha de rede é silenciosa: send que estoura não sobe para o player', () => {
  const h = harness({ send: () => { throw new Error('rede caiu'); } });
  h.control.checkpoint(1, 100);   // não pode lançar
  assert.equal(h.sent.length, 1);
});

test('promise rejeitada não vira unhandledRejection', async () => {
  const seen = [];
  const onRejection = (reason) => { seen.push(reason); };
  process.on('unhandledRejection', onRejection);
  try {
    const h = harness({ send: () => Promise.reject(new Error('CORS')) });
    h.control.checkpoint(1, 100);
    h.advance(report.EVERY_MS);
    h.control.tick(2, 100, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(seen, []);
  } finally {
    process.removeListener('unhandledRejection', onRejection);
  }
});

test('reset zera a janela e a contagem de um arquivo para o outro', () => {
  const h = harness();
  h.control.tick(0, 1400, true);
  h.advance(report.EVERY_MS);
  h.control.tick(15, 1400, true);
  assert.equal(h.control.sent(), 1);

  h.control.reset();
  assert.equal(h.control.sent(), 0);
  // depois do reset o primeiro tick volta a só abrir a janela
  assert.equal(h.control.tick(0, 700, true), false);
  assert.equal(h.sent.length, 1);
});

test('EVERY_MS é o 15 s do contrato', () => {
  assert.equal(report.EVERY_MS, 15000);
});
