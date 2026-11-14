/* torrent-play-poc — retorno de progresso para quem abriu o player.
 *
 * O deep link do stack aceita `&report=<url absoluta>`: o player faz POST do
 * instante atual a cada 15 s de reprodução e em pause/ended/pagehide, com
 * `Content-Type: application/json`, corpo `{positionSeconds, durationSeconds}`
 * e `X-Player-Token`. Qualquer falha (rede, CORS, 4xx) é silenciosa: reportar é
 * acessório, o filme não pode parar por causa disso.
 *
 * A decisão mora aqui, sem DOM e sem rede reais — `create()` recebe `send` e
 * `clock` injetáveis para ser testada com `node --test`
 * (test/report.test.mjs). O app.js só alimenta posição/duração.
 *
 * Roda nos dois lados: no navegador vira window.LPReport, no Node vira
 * module.exports.
 */
(function (factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined') window.LPReport = api;
})(function () {
  'use strict';

  // Um POST a cada 15 s de reprodução, como o contrato pede.
  var EVERY_MS = 15000;

  // Um segundo de tolerância para o pause que chega logo depois de um POST
  // periódico: o mesmo corpo duas vezes seguidas não é informação nova.
  var DEDUPE_MS = 1000;

  function round(value) {
    return Math.round(value * 1000) / 1000;
  }

  /* Corpo do POST, ou null quando não há o que reportar.
     Duração desconhecida (0/NaN/Infinity) não vira corpo: a API recusa
     `durationSeconds: 0` com 400, então mandar seria só ruído.
     A posição é presa à duração — `video.currentTime` pode passar do total
     quando a playlist EVENT cresce e o probe ainda está lendo o arquivo. */
  function body(position, duration) {
    var p = Number(position);
    var d = Number(duration);
    if (!isFinite(p) || !isFinite(d)) return null;
    if (d <= 0) return null;
    if (p < 0) p = 0;
    if (p > d) p = d;
    return { positionSeconds: round(p), durationSeconds: round(d) };
  }

  function defaultSend(url, text, token) {
    var fn = null;
    if (typeof window !== 'undefined' && typeof window.fetch === 'function') fn = window.fetch;
    else if (typeof fetch === 'function') fn = fetch;
    if (!fn) return null;
    var headers = { 'Content-Type': 'application/json' };
    if (token) headers['X-Player-Token'] = String(token);
    // keepalive sobrevive ao pagehide; credentials omit porque o token viaja
    // no header, não em cookie.
    return fn(url, {
      method: 'POST',
      headers: headers,
      body: text,
      keepalive: true,
      cache: 'no-store',
      credentials: 'omit',
      mode: 'cors'
    });
  }

  /* `create({url, token, every, send, clock})` → controlador.
       tick(position, duration, playing)  chamado no timeupdate; posta quando a
                                          janela de 15 s de reprodução fechou
       checkpoint(position, duration)     pause/ended/pagehide: posta agora
       reset()                            começo de outro arquivo
       enabled()/sent()                   diagnóstico e teste */
  function create(options) {
    var opts = options || {};
    var url = String(opts.url || '').trim();
    var token = opts.token ? String(opts.token) : '';
    var every = typeof opts.every === 'number' && opts.every > 0 ? opts.every : EVERY_MS;
    var send = typeof opts.send === 'function' ? opts.send : defaultSend;
    var clock = typeof opts.clock === 'function' ? opts.clock : function () { return Date.now(); };

    var mark = 0;               // quando a janela atual começou
    var started = false;
    var lastText = '';
    var lastAt = 0;
    var count = 0;

    function post(position, duration, force) {
      var payload = body(position, duration);
      if (!payload) return false;
      var text = JSON.stringify(payload);
      var now = clock();
      if (!force && text === lastText && now - lastAt < DEDUPE_MS) return false;
      lastText = text;
      lastAt = now;
      count++;
      try {
        var pending = send(url, text, token);
        // AbortError/CORS/rede: nada disso pode subir para o player.
        if (pending && typeof pending.then === 'function') {
          pending.then(function () {}, function () {});
        }
      } catch (e) { /* silencioso de propósito */ }
      return true;
    }

    return {
      enabled: function () { return url !== ''; },
      sent: function () { return count; },
      reset: function () {
        started = false;
        mark = 0;
        lastText = '';
        lastAt = 0;
        count = 0;
      },
      tick: function (position, duration, playing) {
        if (!url) return false;
        var now = clock();
        if (!started) {
          // A janela conta do começo da reprodução, não do carregamento: um
          // deep link pausado não gera POST nenhum.
          started = true;
          mark = now;
          return false;
        }
        if (!playing) return false;
        if (now - mark < every) return false;
        mark = now;
        return post(position, duration, false);
      },
      checkpoint: function (position, duration) {
        if (!url) return false;
        started = true;
        mark = clock();
        return post(position, duration, false);
      }
    };
  }

  return {
    EVERY_MS: EVERY_MS,
    body: body,
    create: create
  };
});
