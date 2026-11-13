/* torrent-play-poc — o que o overlay diz enquanto o vídeo espera peças.
 *
 * Um torrent recém-adicionado responde 503 no /hls (falta a primeira peça) e o
 * <video> fica parado em zero, sem uma palavra: parece travamento. A UI já
 * recebe `percentDone`, `peersConnected` e `status` em /api/torrents, então o
 * texto do aviso é uma conta sem DOM e sem rede — mora aqui para poder ser
 * testada com `node test/test_waiting.mjs`.
 *
 * Roda nos dois lados: no navegador vira window.LPWaiting, no Node vira
 * module.exports (mesmo padrão de web/deeplink.js).
 */
(function (factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined') window.LPWaiting = api;
})(function () {
  'use strict';

  // Quanto tempo o vídeo pode ficar parado antes do aviso aparecer. O app.js
  // usa este número; o teste trava o valor.
  var WAIT_MS = 4000;

  // Transmission: 0 = parado. 1/2 = verificando, 3..6 = baixando/semeando.
  var STATUS_STOPPED = 0;

  /* Fração (0..1, como o Transmission entrega) -> "12,3". Devolve null quando
     não há número para mostrar: melhor um aviso sem porcentagem do que um
     "0,0%" inventado. */
  function pct(fraction) {
    if (fraction === null || fraction === undefined || fraction === '') return null;
    var value = Number(fraction);
    if (!isFinite(value)) return null;
    var percent = value * 100;
    if (!isFinite(percent)) return null;
    if (percent < 0) percent = 0;
    if (percent > 100) percent = 100;
    // Uma casa decimal, vírgula pt-BR.
    return percent.toFixed(1).replace('.', ',');
  }

  /* waitingLabel({percentDone, peers, status}) -> string pronta para o overlay.
       {percentDone: 0}                        -> "Aguardando dados… 0,0%"
       {percentDone: 0.994, peers: 3}          -> "Aguardando dados… 99,4% · 3 peers"
       {status: 0}                             -> "Download parado"
       {}                                      -> "Aguardando dados…"  (sem estado) */
  function waitingLabel(torrent) {
    var t = torrent && typeof torrent === 'object' ? torrent : {};

    if (Number(t.status) === STATUS_STOPPED) return 'Download parado';

    var text = 'Aguardando dados…';
    var percent = pct(t.percentDone);
    if (percent !== null) text += ' ' + percent + '%';

    var peers = Number(t.peers);
    if (isFinite(peers) && peers > 0) {
      peers = Math.floor(peers);
      text += ' · ' + peers + (peers === 1 ? ' peer' : ' peers');
    }

    return text;
  }

  return {
    WAIT_MS: WAIT_MS,
    STATUS_STOPPED: STATUS_STOPPED,
    waitingLabel: waitingLabel
  };
});
