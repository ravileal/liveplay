/* torrent-play-poc — deep link do stack: ?hash=<info_hash>&index=<file_index>&autoplay=1
 *
 * O iframe do anime-tracker já sabe qual torrent e qual arquivo quer abrir: não
 * faz sentido obrigar o usuário a procurar o cartão. A decisão inteira mora
 * aqui, sem DOM e sem rede, para poder ser testada com `node --test`
 * (test/deeplink.test.mjs) — o app.js só executa o veredito.
 *
 * Sem o parâmetro `hash` a função `target()` devolve hash vazio e `decide()`
 * devolve `{action:'none'}`: o app não muda em nada.
 *
 * Roda nos dois lados: no navegador vira window.LPDeepLink, no Node vira
 * module.exports.
 */
(function (factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (typeof window !== 'undefined') window.LPDeepLink = api;
})(function () {
  'use strict';

  // Quanto tempo o poll insiste antes de desistir: o download pode ter sido
  // adicionado agora e ainda não apareceu em /api/torrents.
  var WAIT_MS = 30000;

  // Espelho de isVideoFile/VIDEO_EXT/MIN_VIDEO_BYTES de web/app.js: o módulo não
  // importa o app, e o teste não pode carregar o front inteiro. Um "sample" de
  // 5 MB não é o vídeo principal; mudou lá, muda aqui.
  var VIDEO_EXT = { mkv: 1, mp4: 1, avi: 1, webm: 1, ts: 1, m4v: 1 };
  var MIN_VIDEO_BYTES = 5 * 1024 * 1024;

  function isVideo(file) {
    if (!file || typeof file.length !== 'number' || file.length <= MIN_VIDEO_BYTES) return false;
    var base = String(file.name || '').split(/[\\/]/).pop();
    var dot = base.lastIndexOf('.');
    if (dot < 0) return false;
    var ext = base.slice(dot + 1).toLowerCase();
    return Object.prototype.hasOwnProperty.call(VIDEO_EXT, ext);
  }

  function hashOf(torrent) {
    if (!torrent || typeof torrent !== 'object') return '';
    return String(torrent.hash || torrent.hashString || '');
  }

  function flag(value) {
    var text = String(value || '').trim().toLowerCase();
    return text === '1' || text === 'true' || text === 'yes';
  }

  /* Where the progress has to be POSTed. Only an absolute http(s) URL is
     accepted: a relative or javascript: value would turn the deep link into a
     write into the player's own origin, and the API lives elsewhere. */
  function reportUrl(raw) {
    var text = String(raw || '').trim();
    if (!/^https?:\/\/[^\s]+$/i.test(text)) return '';
    return text;
  }

  /* Lê a query string e devolve o alvo do deep link.
     - `hash` ausente/vazio  -> {hash:'', ...}, nada a fazer
     - `local` presente      -> arquivo da biblioteca (base64url do caminho), sem torrent
     - `index` ausente       -> {index:null}, abre o vídeo principal
     - `index` inválido      -> {badIndex:true}, não abre nada
     - `autoplay`            -> true com 1/true/yes
     - `translate`           -> true com 1/true/yes: liga a tradução ao abrir
     - `report`              -> URL absoluta que recebe o progresso ('' = não reporta) */
  function target(search) {
    var params = null;
    try {
      params = new URLSearchParams(String(search || ''));
    } catch (e) {
      params = null;
    }

    if (!params) {
      return { hash: '', local: '', index: null, autoplay: false, badIndex: false,
               translate: false, report: '' };
    }

    var hash = String(params.get('hash') || '').trim();
    var local = String(params.get('local') || '').trim();
    var autoplay = flag(params.get('autoplay'));
    var translate = flag(params.get('translate'));
    var report = reportUrl(params.get('report'));

    var raw = params.get('index');
    var index = null;
    var badIndex = false;
    if (raw !== null && raw !== undefined) {
      var text = String(raw).trim();
      if (/^\d+$/.test(text)) index = parseInt(text, 10);
      else badIndex = true;
    }

    return { hash: hash, local: local, index: index, autoplay: autoplay,
             badIndex: badIndex, translate: translate, report: report };
  }

  function findFile(files, index) {
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (f && String(f.index) === String(index)) return f;
    }
    return null;
  }

  function firstVideo(files) {
    for (var i = 0; i < files.length; i++) {
      if (isVideo(files[i]) && files[i].index !== undefined) return files[i];
    }
    return null;
  }

  function openVerdict(torrent, file, target_) {
    var index = file && file.index !== undefined ? file.index : target_.index;
    var name = String((file && file.name) || (torrent && torrent.name) || ('arquivo ' + index));
    return {
      action: 'open',
      hash: hashOf(torrent),
      index: index,
      name: name,
      file: file,
      autoplay: !!target_.autoplay
    };
  }

  /* Decide o que fazer numa leitura de /api/torrents.
     `elapsedMs` é o tempo desde que o deep link começou a esperar.
       {action:'none'}                  sem hash: comportamento normal
       {action:'open-local', local}     arquivo da biblioteca: abre já, nada a esperar
       {action:'wait'}                  torrent (ou metadados) ainda não chegou
       {action:'open', hash, index, name, file, autoplay}
       {action:'miss', reason:'torrent'|'index'}  desistiu: só a linha discreta */
  function decide(target_, list, elapsedMs) {
    if (!target_ || (!target_.hash && !target_.local)) return { action: 'none' };
    // A library file needs no torrent and no metadata: there is nothing to wait
    // for, so it opens on the first call whatever /api/torrents says.
    if (target_.local) {
      return {
        action: 'open-local',
        local: String(target_.local),
        autoplay: !!target_.autoplay
      };
    }
    if (target_.badIndex) return { action: 'miss', reason: 'index' };

    var ms = Number(elapsedMs);
    var waited = ms === ms && ms >= WAIT_MS;   // ms === ms descarta NaN

    var torrents = Array.isArray(list) ? list : [];
    var wanted = String(target_.hash).toLowerCase();
    var torrent = null;
    for (var i = 0; i < torrents.length; i++) {
      if (hashOf(torrents[i]).toLowerCase() === wanted) { torrent = torrents[i]; break; }
    }
    if (!torrent) return waited ? { action: 'miss', reason: 'torrent' } : { action: 'wait' };

    var files = Array.isArray(torrent.files) ? torrent.files : [];

    if (target_.index !== null && target_.index !== undefined) {
      var file = findFile(files, target_.index);
      if (file) return openVerdict(torrent, file, target_);
      // Metadados ainda vazios: não é "índice inválido", é "espere mais um pouco".
      if (!files.length) return waited ? { action: 'miss', reason: 'torrent' } : { action: 'wait' };
      return { action: 'miss', reason: 'index' };
    }

    var main = firstVideo(files);
    if (main) return openVerdict(torrent, main, target_);
    if (!files.length) return waited ? { action: 'miss', reason: 'torrent' } : { action: 'wait' };
    return { action: 'miss', reason: 'index' };
  }

  return {
    WAIT_MS: WAIT_MS,
    target: target,
    decide: decide,
    isVideo: isVideo
  };
});
