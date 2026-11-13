/* torrent-play-poc — volta do player quando ele foi aberto em página inteira por outro app.
 *
 * Contexto: o anime-tracker (na TV) abre este player com `location.href`, numa página inteira, sem
 * iframe. Aí o 461 do controle remoto não pode "fechar o player": atrás dele não existe a lista do
 * liveplay, só a tela preta de uma página que ninguém pediu. O que o botão voltar significa nesse
 * caso é *voltar para quem abriu* — o histórico do navegador, senão o `referrer`, senão a estante
 * do tracker (`/tv`).
 *
 * A decisão inteira mora aqui, sem DOM e sem rede, para poder ser testada com `node --test`
 * (test/backnav.test.mjs): `decide()` é pura e `run()` é a única parte que toca no navegador.
 *
 * Roda nos dois lados: no navegador vira window.LPBackNav, no Node vira module.exports.
 */
(function (factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined') window.LPBackNav = api;
})(function () {
  'use strict';

  // Para onde voltar quando não há histórico nem referrer: a estante do tracker, que é a raiz
  // da experiência de TV. Um player aberto por link sem origem conhecida cai ali, nunca no preto.
  var DEFAULT_FALLBACK = '/tv';

  /* `window.self === window.top` é a mesma regra de web/app.js (isEmbedded): um frame cross-origin
     joga na comparação, e aí a resposta é "estou embutido", porque de dentro do iframe não dá para
     saber — e quem fecha um player embutido é o modal do tracker, não ele. */
  function isEmbedded(win) {
    try {
      return win.self !== win.top;
    } catch (e) {
      return true;
    }
  }

  /* O veredito, sem efeito colateral:
     - `embedded`       -> {action:'ignore'}  (o modal do tracker tem o seu próprio fechar)
     - `openedByLink` e há histórico -> {action:'back'}
     - `openedByLink` e há referrer  -> {action:'replace', url:<referrer>}
     - `openedByLink`                -> {action:'replace', url:<fallback|/tv>}
     - qualquer outro caso           -> {action:'close'}  (a lista do liveplay está atrás)
     `openedByLink` é "esta sessão de player nasceu de um link" (?hash= / ?local=), que é exatamente
     como o tracker abre a página inteira; quem escolheu um cartão na lista do liveplay limpa a flag,
     porque aí fechar volta para a lista e isso é o certo. */
  function decide(input) {
    var o = input || {};
    if (o.embedded) return { action: 'ignore' };
    if (!o.openedByLink) return { action: 'close' };

    var historyLength = Number(o.historyLength);
    if (isFinite(historyLength) && historyLength > 1) return { action: 'back' };

    var referrer = typeof o.referrer === 'string' ? o.referrer.trim() : '';
    if (referrer !== '') return { action: 'replace', url: referrer };

    var fallback = typeof o.fallback === 'string' && o.fallback.trim() !== ''
      ? o.fallback.trim() : DEFAULT_FALLBACK;
    return { action: 'replace', url: fallback };
  }

  /* Executa o veredito no navegador e devolve o que decidiu, para o chamador fechar o player
     quando for o caso. `back`/`replace` nunca voltam daqui: a página está indo embora. */
  function run(win, options) {
    var w = win || (typeof window !== 'undefined' ? window : null);
    if (!w) return { action: 'ignore' };

    var verdict = decide({
      embedded: isEmbedded(w),
      openedByLink: !!(options && options.openedByLink),
      historyLength: w.history ? w.history.length : 0,
      referrer: w.document ? w.document.referrer : '',
      fallback: options && options.fallback
    });

    try {
      if (verdict.action === 'back') w.history.back();
      else if (verdict.action === 'replace') w.location.replace(verdict.url);
    } catch (e) {
      // Um navegador que recusa a navegação (frame sandbox, política do host): o chamador ainda
      // pode fechar o player, que é melhor do que não responder à tecla.
      return { action: 'close' };
    }

    return verdict;
  }

  return { decide: decide, run: run, isEmbedded: isEmbedded, DEFAULT_FALLBACK: DEFAULT_FALLBACK };
});
