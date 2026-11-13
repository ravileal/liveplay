/* test/test_waiting.mjs — texto do overlay "Aguardando dados…", sem DOM e sem rede.
 *
 *   node test/test_waiting.mjs        (ou: node --test test/test_waiting.mjs)
 *
 * O módulo testado é web/waiting.js, o mesmo que o app.js usa via
 * /static/waiting.js. Cobre os quatro casos pedidos: torrent em zero, quase
 * pronto com peers, download parado (status 0) e o estado ausente — além do
 * relógio de 4 s, que a UI conta e o teste trava.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const waiting = require('../web/waiting.js');

test('torrent em zero: aviso com 0,0% e sem peers', () => {
  assert.equal(
    waiting.waitingLabel({ percentDone: 0, peers: 0, status: 3 }),
    'Aguardando dados… 0,0%'
  );
});

test('quase pronto com peers: uma casa decimal, vírgula e "· N peers"', () => {
  assert.equal(
    waiting.waitingLabel({ percentDone: 0.994, peers: 3, status: 4 }),
    'Aguardando dados… 99,4% · 3 peers'
  );
  assert.equal(
    waiting.waitingLabel({ percentDone: 0.1234, peers: 26, status: 3 }),
    'Aguardando dados… 12,3% · 26 peers'
  );
});

test('status 0 (parado): "Download parado", mesmo com peers na lista', () => {
  assert.equal(waiting.waitingLabel({ percentDone: 0, peers: 26, status: 0 }),
    'Download parado');
  assert.equal(waiting.waitingLabel({ status: 0 }), 'Download parado');
});

test('sem estado do torrent: aviso sem porcentagem inventada', () => {
  assert.equal(waiting.waitingLabel({}), 'Aguardando dados…');
  assert.equal(waiting.waitingLabel(null), 'Aguardando dados…');
  assert.equal(waiting.waitingLabel(undefined), 'Aguardando dados…');
  assert.equal(waiting.waitingLabel({ peers: 2, status: 3 }),
    'Aguardando dados… · 2 peers');
});

test('um peer no singular, números sujos não viram "NaN%"', () => {
  assert.equal(waiting.waitingLabel({ percentDone: 0.5, peers: 1, status: 4 }),
    'Aguardando dados… 50,0% · 1 peer');
  assert.equal(waiting.waitingLabel({ percentDone: 'x', peers: 'y', status: 3 }),
    'Aguardando dados…');
  assert.equal(waiting.waitingLabel({ percentDone: NaN, status: 3 }),
    'Aguardando dados…');
});

test('porcentagem é clampada em 0..100 (fração do Transmission)', () => {
  assert.equal(waiting.waitingLabel({ percentDone: 1, status: 4 }),
    'Aguardando dados… 100,0%');
  assert.equal(waiting.waitingLabel({ percentDone: 1.5, status: 4 }),
    'Aguardando dados… 100,0%');
  assert.equal(waiting.waitingLabel({ percentDone: -0.2, status: 4 }),
    'Aguardando dados… 0,0%');
});

test('o relógio do overlay é de 4 s', () => {
  assert.equal(waiting.WAIT_MS, 4000);
  assert.equal(waiting.STATUS_STOPPED, 0);
});
