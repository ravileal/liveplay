/* test/backnav.test.mjs — a volta do player aberto em página inteira, sem DOM e sem rede.
 *
 *   node --test test/backnav.test.mjs
 *
 * O módulo testado é web/backnav.js — o mesmo que web/app.js expõe como window.LPBack e que o
 * handler de 461/Escape de web/player-ui.js chama antes de fechar o player. O que se prova aqui é
 * exatamente a aceitação da F3 no repo do player: em página inteira aberta pelo tracker o voltar
 * volta para a origem (histórico → referrer → /tv) e nunca fecha para uma tela preta; na lista do
 * próprio liveplay ele continua fechando como sempre; dentro do iframe não faz nada.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const backnav = require('../web/backnav.js');

/** A browser-shaped object with just what `run()` touches, plus the calls it made. */
const fakeWindow = ({ historyLength = 1, referrer = '', embedded = false } = {}) => {
  const calls = [];
  const win = {
    history: {
      length: historyLength,
      back: () => calls.push('back')
    },
    document: { referrer },
    location: { replace: (url) => calls.push(`replace:${url}`) }
  };
  win.self = win;
  win.top = embedded ? {} : win;
  return { win, calls };
};

/* --------------------------------------------------------------- decide() */

test('página inteira aberta por link com histórico: volta', () => {
  const verdict = backnav.decide({ openedByLink: true, historyLength: 3, referrer: '' });
  assert.deepEqual(verdict, { action: 'back' });
});

test('sem histórico, usa o referrer de quem abriu', () => {
  const verdict = backnav.decide({
    openedByLink: true,
    historyLength: 1,
    referrer: 'http://192.168.1.12:8481/tv/series/2'
  });
  assert.deepEqual(verdict, { action: 'replace', url: 'http://192.168.1.12:8481/tv/series/2' });
});

test('sem histórico e sem referrer, cai na estante do tracker e nunca no preto', () => {
  const verdict = backnav.decide({ openedByLink: true, historyLength: 1, referrer: '   ' });
  assert.deepEqual(verdict, { action: 'replace', url: '/tv' });

  const custom = backnav.decide({
    openedByLink: true,
    historyLength: 0,
    referrer: '',
    fallback: 'http://192.168.1.12:8481/tv'
  });
  assert.deepEqual(custom, { action: 'replace', url: 'http://192.168.1.12:8481/tv' });
});

test('na lista do próprio liveplay o voltar continua fechando o player', () => {
  const verdict = backnav.decide({ openedByLink: false, historyLength: 4, referrer: 'http://x/tv' });
  assert.deepEqual(verdict, { action: 'close' });
});

test('dentro do iframe do tracker não faz nada: quem fecha é o modal', () => {
  const verdict = backnav.decide({ embedded: true, openedByLink: true, historyLength: 9 });
  assert.deepEqual(verdict, { action: 'ignore' });
});

test('lixo de entrada não derruba a decisão', () => {
  assert.deepEqual(backnav.decide(), { action: 'close' });
  assert.deepEqual(backnav.decide({ openedByLink: true, historyLength: 'x' }), {
    action: 'replace',
    url: '/tv'
  });
});

/* ------------------------------------------------------------------ run() */

test('461 em página inteira chama history.back e não fecha o player', () => {
  const { win, calls } = fakeWindow({ historyLength: 2, referrer: 'http://tracker/tv/series/2' });

  const verdict = backnav.run(win, { openedByLink: true });

  assert.equal(verdict.action, 'back');
  assert.deepEqual(calls, ['back']);
});

test('run() sem histórico troca a página pelo referrer que o tracker mandou', () => {
  const { win, calls } = fakeWindow({
    historyLength: 1,
    referrer: 'http://192.168.1.12:8481/tv/series/2'
  });

  backnav.run(win, { openedByLink: true });

  assert.deepEqual(calls, ['replace:http://192.168.1.12:8481/tv/series/2']);
});

test('run() sem histórico nem referrer cai em /tv em vez de fechar para o preto', () => {
  const { win, calls } = fakeWindow({ historyLength: 1 });

  backnav.run(win, { openedByLink: true });

  assert.deepEqual(calls, ['replace:/tv']);
});

test('run() no iframe não navega nem fecha', () => {
  const { win, calls } = fakeWindow({ historyLength: 3, referrer: 'http://tracker/tv', embedded: true });

  const verdict = backnav.run(win, { openedByLink: true });

  assert.equal(verdict.action, 'ignore');
  assert.deepEqual(calls, []);
});

test('run() devolve close quando a navegação é recusada', () => {
  const win = {
    history: {
      length: 3,
      back: () => {
        throw new Error('blocked');
      }
    },
    document: { referrer: '' },
    location: { replace: () => {} }
  };
  win.self = win;
  win.top = win;

  assert.deepEqual(backnav.run(win, { openedByLink: true }), { action: 'close' });
});
