/* test/test_waiting.mjs — texto do overlay "Aguardando dados…", sem DOM e sem rede.
 *
 *   node test/test_waiting.mjs        (ou: node --test test/test_waiting.mjs)
 *
 * O módulo testado é packages/player-ui/src/waiting.js — o overlay da lib.
 * A pílula carrega só o que o anel não diz (peers e velocidade); o percentual é
 * do anel (chrome.setLoading). O teste trava essa divisão: nenhum "%" no texto
 * da pílula, vírgula pt-BR na velocidade, singular de peer, status 0 e o estado
 * ausente — além do relógio de 4 s.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as waiting from '../packages/player-ui/src/waiting.js';

test('a pílula não repete o percentual: peers e velocidade são o texto dela', () => {
  const text = waiting.waitingLabel({ percentDone: 0.42, peers: 7, rate: 1200000, status: 4 });
  assert.equal(text, 'Aguardando dados… 7 peers · 1,2 MB/s');
  assert.ok(!/%/.test(text), `a pílula não pode ter "%": ${text}`);
});

test('só com percentual não há texto novo: o número é do anel', () => {
  assert.equal(waiting.waitingLabel({ percentDone: 0.42, status: 4 }), 'Aguardando dados…');
  assert.equal(waiting.waitingLabel({ percentDone: 0, status: 3 }), 'Aguardando dados…');
  assert.equal(waiting.waitingLabel({ percentDone: 0.994, peers: 0, status: 4 }),
    'Aguardando dados…');
});

test('sem peers, a velocidade aparece sozinha', () => {
  assert.equal(waiting.waitingLabel({ rate: 524288, status: 4 }),
    'Aguardando dados… 524,3 kB/s');
});

test('status 0 (parado): "Download parado", mesmo com peers na lista', () => {
  assert.equal(waiting.waitingLabel({ percentDone: 0, peers: 26, status: 0 }),
    'Download parado');
  assert.equal(waiting.waitingLabel({ status: 0 }), 'Download parado');
});

test('sem estado do torrent: aviso sem número inventado', () => {
  assert.equal(waiting.waitingLabel({}), 'Aguardando dados…');
  assert.equal(waiting.waitingLabel(null), 'Aguardando dados…');
  assert.equal(waiting.waitingLabel(undefined), 'Aguardando dados…');
  assert.equal(waiting.waitingLabel({ peers: 2, status: 3 }), 'Aguardando dados… 2 peers');
});

test('um peer no singular, números sujos não viram "NaN"', () => {
  assert.equal(waiting.waitingLabel({ peers: 1, status: 4 }),
    'Aguardando dados… 1 peer');
  assert.equal(waiting.waitingLabel({ peers: 'y', rate: 'x', status: 3 }),
    'Aguardando dados…');
  assert.equal(waiting.waitingLabel({ peers: NaN, rate: NaN, status: 3 }),
    'Aguardando dados…');
});

test('velocidade em pt-BR: vírgula, passo decimal e unidade certa', () => {
  assert.equal(waiting.rate(512), '512 B/s');
  assert.equal(waiting.rate(999), '999 B/s');
  assert.equal(waiting.rate(1200000), '1,2 MB/s');
  assert.equal(waiting.rate(524288), '524,3 kB/s');
  assert.equal(waiting.rate(1200000000), '1,2 GB/s');
  assert.equal(waiting.rate(0), null);
  assert.equal(waiting.rate(-5), null);
  assert.equal(waiting.rate('x'), null);
  assert.equal(waiting.rate(null), null);
});

test('pct() é a régua do anel: uma casa, vírgula, clampado em 0..100', () => {
  assert.equal(waiting.pct(0.42), '42,0');
  assert.equal(waiting.pct(0.994), '99,4');
  assert.equal(waiting.pct(1), '100,0');
  assert.equal(waiting.pct(1.5), '100,0');
  assert.equal(waiting.pct(-0.2), '0,0');
  assert.equal(waiting.pct(null), null);
  assert.equal(waiting.pct(undefined), null);
  assert.equal(waiting.pct(''), null);
  assert.equal(waiting.pct('x'), null);
  assert.equal(waiting.pct(NaN), null);
});

test('o relógio do overlay é de 4 s', () => {
  assert.equal(waiting.WAIT_MS, 4000);
  assert.equal(waiting.STATUS_STOPPED, 0);
});
