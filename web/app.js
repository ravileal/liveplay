/* torrent-play-poc — front sem build, sem framework.
   Todo texto vindo do servidor entra no DOM via textContent/createElement;
   nada de innerHTML com dados da API. */
(function () {
  'use strict';

  // Token de sessão (PLAYER_TOKEN no servidor). O iframe do stack chega como
  // /?token=...; sem token a variável fica vazia e toda URL sai exatamente como
  // antes (o POC standalone não muda em nada). Com token, `/api/*`, `/hls/*` e
  // `/stream/*` precisam levá-lo — o fetch abaixo e o xhrSetup do hls.js cuidam
  // disso num lugar só.
  var PLAYER_TOKEN = (function () {
    try {
      return new window.URLSearchParams(window.location.search).get('token') || '';
    } catch (e) {
      return '';
    }
  })();

  function withToken(url) {
    if (!PLAYER_TOKEN || !url) return url;
    // O hls.js entrega URLs absolutas (http://host/hls/...); o resto do front
    // usa caminho puro. A comparação é feita sobre o caminho nos dois casos.
    var path = url;
    try {
      var origin = window.location.origin;
      if (origin && url.indexOf(origin) === 0) path = url.slice(origin.length);
    } catch (e) { path = url; }
    if (!/^\/(?:api|hls|stream|markers|thumb)\//.test(path)) return url;
    if (/[?&]token=/.test(url)) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' +
      encodeURIComponent(PLAYER_TOKEN);
  }

  (function () {
    if (!PLAYER_TOKEN || typeof window.fetch !== 'function') return;
    var rawFetch = window.fetch;
    window.fetch = function (input, init) {
      if (typeof input === 'string') return rawFetch.call(window, withToken(input), init);
      if (input && typeof input.url === 'string') {
        return rawFetch.call(window, withToken(input.url), init);
      }
      return rawFetch.call(window, input, init);
    };
  })();

  /* Deep link do stack: o iframe do anime-tracker abre
     /?token=...&hash=<info_hash>&index=<file_index>&autoplay=1 e o player vai
     direto no arquivo pedido. A decisão fica em web/deeplink.js (testável com
     node --test); aqui a gente só executa o veredito. Sem `hash` nada muda:
     DEEP.hash vazio e o resto do arquivo é o de sempre. */
  var DEEP = (window.LPDeepLink && typeof window.LPDeepLink.target === 'function')
    ? window.LPDeepLink.target(window.location.search)
    : { hash: '', local: '', index: null, autoplay: false, badIndex: false,
        translate: false, report: '' };

  /* Progresso para quem abriu o player (`&report=<url absoluta>`): o módulo
     web/report.js monta e manda o POST, aqui só alimentamos posição/duração.
     O token do header é o da própria query — o mesmo segredo das rotas. */
  var REPORT = (window.LPReport && DEEP.report)
    ? window.LPReport.create({ url: DEEP.report, token: PLAYER_TOKEN })
    : null;

  /* Overlay "Aguardando dados…": o texto vem de web/waiting.js (testado com
     node, sem DOM). Aqui só entregamos o estado do torrent e pintamos a string. */
  var WAITING = (window.LPWaiting && typeof window.LPWaiting.waitingLabel === 'function')
    ? window.LPWaiting : null;
  var WAIT_MS = (WAITING && typeof WAITING.WAIT_MS === 'number' && WAITING.WAIT_MS > 0)
    ? WAITING.WAIT_MS : 4000;

  var POLL_MS = 1500;          // /api/torrents
  var WAIT_TICK_MS = 1000;     // relógio do overlay de espera
  var PIECES_MS = 3000;        // /api/torrents/<hash>/pieces
  var RETRY_MS = 2000;         // hls.js retry
  var MAX_RETRIES = 60;
  var MIN_VIDEO_BYTES = 5 * 1024 * 1024;
  var VIDEO_EXT = { mkv: 1, mp4: 1, avi: 1, webm: 1, ts: 1, m4v: 1 };
  var CELLS_SMALL = 10;        // piece map cells on phones
  var CELLS_WIDE = 20;         // piece map cells from 560px on
  var WIDE_MQ = '(min-width: 560px)';
  // Torrent-side status, shown on the card. The player has its own overlay for
  // "waiting for data" (see tickWaiting) and keeps #player-hint for fatal errors.
  var BUFFERING = 'aguardando dados do torrent…';
  // Miniatura do cartao: um quadro extraido do proprio arquivo. Tres tentativas
  // cobrem o caso de o trecho pedido ainda nao ter chegado; o resultado fica em
  // cache no navegador, entao o custo e' um ffmpeg por torrent por dia.
  var POSTER_TIMES = [45, 12, 3];
  var POSTER_W = 560;
  var POSTER_RETRY_PCT = 15;   // % baixado a mais antes de tentar de novo

  function $(id) { return document.getElementById(id); }

  var dom = {
    form: $('magnet-form'),
    input: $('magnet-input'),
    addBtn: $('add-btn'),
    addLabel: $('add-label'),
    spinner: $('add-spinner'),
    formError: $('form-error'),
    status: $('status-line'),
    list: $('torrents'),
    empty: $('torrents-empty'),
    count: $('torrent-count'),
    viewGrid: $('view-grid'),
    viewList: $('view-list'),
    viewTv: $('view-tv'),
    'switch': document.querySelector('.view-switch'),
    player: $('player'),
    playerTitle: $('player-title'),
    playerClose: $('player-close'),
    video: $('video'),
    hint: $('player-hint'),
    waiting: $('pl-waiting'),
    subsSelect: $('subs-select'),
    retry: $('player-retry')
  };

  var state = {
    timer: null,
    inflight: false,
    online: true,
    open: null,       // {hash, index, name} — plus `local` (ref) for a library file
    order: [],        // torrent hashes in the order the server listed them
    view: 'grid',     // 'grid' = miniatura grande (padrao), 'list' = ficha tecnica
    highlight: '',    // hash recem-adicionado, para trazer o cartao a' vista
    fallback: false,  // true only while the direct stream replaced HLS
    token: 0,         // invalidates callbacks from an older playback
    hls: null,
    retries: 0,
    retryTimer: null,
    resumeAt: 0,      // position to resume after a fatal retry
    piecesTimer: null,     // piece map polling, one timer for the whole list
    subsChoice: null,      // track id picked by hand; survives a relisted menu
    subsChoiceKey: null,   // label+lang of that pickup, so it follows the list
    subsTracks: [],        // last /subtitles list for the open file
    subsCache: {},         // track id -> parsed cues, one document per track
    subsDoc: null,         // {id, cues} currently painted from video.currentTime
    subsTimer: null,       // 250 ms paint clock while the video is playing
    subsGen: 0,            // invalidates in-flight list/VTT fetches
    subsAbort: null,       // AbortController of the current VTT fetch
    subsRetry: null,       // pending 503 retry timer
    subsRetryCount: 0,
    translation: false,    // `&translate=1` aceito pelo servidor nesta abertura
    localDuration: 0,      // duração real de um arquivo da biblioteca (/markers/local)
    hint: '',
    notice: '',
    autoplay: true,       // false só num deep link sem autoplay=1
    // Esta sessão de player nasceu de um link (?hash= / ?local=) — é assim que o tracker abre a
    // página inteira. Quem escolhe um cartão na lista limpa a flag: aí fechar volta para a lista.
    fromLink: !!(DEEP.hash || DEEP.local),
    deepDone: !DEEP.hash && !DEEP.local, // deep link já resolvido (abriu ou desistiu)
    deepAt: 0,            // primeiro /api/torrents deste load: o relógio dos 30 s
    torrents: [],         // último /api/torrents, fonte do overlay de espera
    waitTimer: null,      // relógio de 1 s do overlay (só com player aberto)
    waitPos: 0,           // último currentTime visto com progresso
    waitAt: 0,            // desde quando a posição não anda
    waiting: false        // overlay "Aguardando dados…" visível
  };

  var cards = {};     // hash -> card refs

  /* ------------------------------------------------------------------ utils */

  function el(tag, cls) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    return node;
  }

  function fmtNum(v) {
    if (!isFinite(v)) return '0';
    return v >= 100 ? String(Math.round(v)) : v.toFixed(1);
  }

  function fmtSize(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return Math.round(bytes) + ' B';
    var kb = bytes / 1024;
    if (kb < 1024) return fmtNum(kb) + ' KB';
    var mb = kb / 1024;
    if (mb < 1024) return fmtNum(mb) + ' MB';
    var gb = mb / 1024;
    if (gb < 1024) return fmtNum(gb) + ' GB';
    return fmtNum(gb / 1024) + ' TB';
  }

  function fmtRate(bps) {
    if (typeof bps !== 'number' || !isFinite(bps) || bps <= 0) return '0 KB/s';
    if (bps < 1024 * 1024) return fmtNum(bps / 1024) + ' KB/s';
    if (bps < 1024 * 1024 * 1024) return fmtNum(bps / (1024 * 1024)) + ' MB/s';
    return fmtNum(bps / (1024 * 1024 * 1024)) + ' GB/s';
  }

  function fmtEta(eta) {
    // Transmission: -1 = indisponível, -2 = desconhecido
    if (typeof eta !== 'number' || !isFinite(eta) || eta <= 0) return '—';
    var s = Math.floor(eta);
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60), rs = s % 60;
    if (m < 60) return m + 'm ' + rs + 's';
    var h = Math.floor(m / 60), rm = m % 60;
    if (h < 24) return h + 'h ' + rm + 'm';
    return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
  }

  function clampPct(v) {
    if (typeof v !== 'number' || !isFinite(v) || v < 0) return 0;
    return v > 100 ? 100 : v;
  }

  function filePct(file) {
    var len = file && typeof file.length === 'number' ? file.length : 0;
    var done = file && typeof file.bytesCompleted === 'number' ? file.bytesCompleted : 0;
    if (!len) return 0;
    return clampPct((done / len) * 100);
  }

  function isPaused(t) { return t && t.status === 0; }

  function isVideoFile(file) {
    if (!file || typeof file.length !== 'number' || file.length <= MIN_VIDEO_BYTES) return false;
    var name = String(file.name || '');
    var base = name.split(/[\\/]/).pop();
    var dot = base.lastIndexOf('.');
    if (dot < 0) return false;
    var ext = base.slice(dot + 1).toLowerCase();
    return Object.prototype.hasOwnProperty.call(VIDEO_EXT, ext);
  }

  function hashUrl(hash) { return encodeURIComponent(String(hash || '')); }

  /* A TV não escolhe interface: ela É a estante navegável pelo controle. */
  /* Retomada por episódio: o segundo em que o espectador parou, com a fração
     já assistida (a fração é o que a barra da miniatura mostra, sem precisar da
     duração do arquivo no cartão). Episódio assistido até o fim é apagado. */
  var RESUME_MIN = 20;            // menos que isso não vale a pena retomar
  var RESUME_END = 0.93;          // daqui para cima conta como concluído
  var SAVE_EVERY_MS = 5000;

  function posKey(hash, index) { return 'tp.pos.' + hash + ':' + index; }
  function pctKey(hash, index) { return 'tp.pct.' + hash + ':' + index; }

  /* Identidade da retomada: o ref do arquivo local, senão o hash do torrent. Sem
     isso todo arquivo da biblioteca cairia na mesma chave ":0" e um episódio
     retomaria na posição de outro. */
  function posHash() {
    if (!state.open) return '';
    return state.open.local ? 'local:' + state.open.local : state.open.hash;
  }

  function readStore(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }

  function writeStore(key, value) {
    try {
      if (value === null || value === undefined) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, String(value));
    } catch (e) { /* noop */ }
  }

  function savedPosition(hash, index) {
    var raw = readStore(posKey(hash, index));
    var pos = Number(raw);
    if (!isFinite(pos) || pos < RESUME_MIN) return 0;
    var pct = Number(readStore(pctKey(hash, index)));
    if (isFinite(pct) && pct >= RESUME_END) return 0;   // concluído: do começo
    return pos;
  }

  function savedPct(hash, index) {
    var pct = Number(readStore(pctKey(hash, index)));
    if (!isFinite(pct) || pct <= 0.005 || pct >= RESUME_END) return 0;
    return pct;
  }

  function savePosition() {
    if (!state.open || !dom.video) return;
    var v = dom.video;
    var t = Number(v.currentTime) || 0;
    if (!isFinite(t) || t <= 0) return;
    var d = Number(v.duration);
    if (isFinite(d) && d > 0) {
      if (t >= d * RESUME_END) {                         // chegou ao fim
        writeStore(posKey(posHash(), state.open.index), null);
        writeStore(pctKey(posHash(), state.open.index), null);
        return;
      }
      writeStore(posKey(posHash(), state.open.index), Math.round(t));
      writeStore(pctKey(posHash(), state.open.index), (t / d).toFixed(4));
      return;
    }
    // Duração infinita (EVENT crescendo): guarda o segundo e mantém a fração
    // que já existia, para a barra do cartão não regredir.
    writeStore(posKey(posHash(), state.open.index), Math.round(t));
  }

  function clearPosition(hash, index) {
    writeStore(posKey(hash, index), null);
    writeStore(pctKey(hash, index), null);
  }

  /* ------------------------------------------------- retorno de progresso */

  /* Duração total para o report. A playlist EVENT informa Infinity e
     `video.duration` só acompanha o buffer produzido: o número bom é o do
     probe em `/markers` (publicado em window.LPTime por player-ui.js); o
     `video.duration` entra só quando é finito e o probe não respondeu. */
  function totalSeconds() {
    var d = 0;
    try {
      if (window.LPTime && typeof window.LPTime.duration === 'function') {
        d = Number(window.LPTime.duration()) || 0;
      }
    } catch (e) { d = 0; }
    if (d > 0) return d;
    // Arquivo da biblioteca: `LPTime` só conhece o par <hash>/<index>, então o
    // total vem de /markers/local/<ref> (o mesmo probe do ffprobe).
    if (isFinite(state.localDuration) && state.localDuration > 0) return state.localDuration;
    var live = Number(dom.video && dom.video.duration);
    return isFinite(live) && live > 0 ? live : 0;
  }

  /* Duração real de um arquivo da biblioteca, uma vez por abertura. Sem isso o
     report mandaria a duração do BUFFER (`video.duration` cresce com a playlist
     EVENT) e um episódio de 24 min reportaria 15 min no primeiro POST. */
  function loadLocalDuration(token) {
    if (!state.open || !state.open.local) return;
    state.localDuration = 0;
    fetch(withToken('/markers/local/' + encodeURIComponent(state.open.local)),
      { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (token !== state.token || !state.open) return;
        var d = data ? Number(data.duration) : 0;
        if (isFinite(d) && d > 0) state.localDuration = d;
      })
      .catch(function () { /* sem probe: cai no video.duration */ });
  }

  /* O report é de UM episódio: o endereço veio no deep link. Se o espectador
     trocar de arquivo pela estante, o progresso dele não pode ser mandado para
     o endpoint do episódio anterior. */
  function reportApplies() {
    if (!REPORT || !DEEP.report || !state.open) return false;
    if (DEEP.local) {
      return isLocalOpen() && String(state.open.local) === String(DEEP.local);
    }
    if (!DEEP.hash) return false;
    return String(state.open.hash || '').toLowerCase() === String(DEEP.hash).toLowerCase();
  }

  function reportTick() {
    if (!reportApplies()) return;
    var playing = false;
    try { playing = !dom.video.paused && !dom.video.ended; } catch (e) { playing = false; }
    REPORT.tick(Number(dom.video.currentTime) || 0, totalSeconds(), playing);
  }

  /* pause / ended / pagehide: o retrato do instante, mesmo sem 15 s fechados. */
  function reportCheckpoint() {
    if (!reportApplies()) return;
    REPORT.checkpoint(Number(dom.video.currentTime) || 0, totalSeconds());
  }

  function isTvBox() {
    var search = '';
    var ua = '';
    try { search = String(window.location.search || ''); } catch (e) { search = ''; }
    try { ua = String((window.navigator && window.navigator.userAgent) || ''); } catch (e2) { ua = ''; }
    if (search.indexOf('tv=1') !== -1) return true;
    return /Web0S|webOS|NetCast/i.test(ua);
  }

  function posterUrl(hash, index, at) {
    return '/thumb/' + hashUrl(hash) + '/' + index + '?t=' + at + '&w=' + POSTER_W;
  }

  /* Triangulo de play em SVG, criado por DOM (nada de innerHTML). */
  function svgPlay() {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    var path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M8 5l11 7-11 7z');
    path.setAttribute('fill', 'currentColor');
    svg.appendChild(path);
    return svg;
  }

  /* Pede a miniatura uma vez por torrent; se o quadro nao sair, recua para um
     tempo menor e desiste no fim (o cartao fica com o fundo do gradiente). */
  function ensurePoster(c) {
    if (!c || c.posterAsked) return;
    var f = firstVideoFile(c);
    if (!f) { c.root.classList.add('t-nothumb'); return; }
    c.posterAsked = true;
    c.posterIndex = f.index;
    c.posterTry = 0;
    c.thumb.setAttribute('src', posterUrl(c.hash, f.index, POSTER_TIMES[0]));
  }

  function retryPoster(c) {
    if (!c || !c.posterGaveUp) return;
    c.posterGaveUp = false;
    c.posterAsked = false;
    ensurePoster(c);
  }

  /* Um clique na miniatura ja' da' play: e' o arquivo de video principal do
     torrent, o mesmo que o botao "Assistir" da ficha usa. */
  function playCard(c) {
    if (!c) return;
    var f = firstVideoFile(c);
    if (!f) {
      c.root.classList.add('t-open');   // sem video: mostra a lista de arquivos
      return;
    }
    state.fromLink = false;   // escolha na lista do liveplay: fechar volta para ela
    openPlayer(c.hash, f, String(c.title || ''));
  }

  /* --------------------------------------------------------- estado global */

  function setOffline(offline) {
    state.online = !offline;
    dom.status.hidden = !offline;
    dom.status.textContent = offline ? 'backend offline' : '';
  }

  function showError(msg) {
    dom.formError.textContent = msg;
    dom.formError.hidden = false;
  }

  function hideError() {
    dom.formError.textContent = '';
    dom.formError.hidden = true;
  }

  function setSubmitting(busy) {
    dom.addBtn.disabled = busy;
    dom.addBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
    dom.spinner.hidden = !busy;
    dom.addLabel.textContent = busy ? 'Adicionando' : 'Adicionar';
  }

  /* -------------------------------------------------------------- polling */

  function startPolling() {
    if (state.timer) return;
    pollTorrents();
    state.timer = window.setInterval(pollTorrents, POLL_MS);
  }

  function stopPolling() {
    if (state.timer) window.clearInterval(state.timer);
    state.timer = null;
  }

  function pollTorrents() {
    if (state.inflight) return Promise.resolve();
    state.inflight = true;
    return fetch('/api/torrents', { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (res) {
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json();
      })
      .then(function (data) {
        var list = data && Array.isArray(data.torrents) ? data.torrents : [];
        // O overlay "Aguardando dados…" lê daqui: é o mesmo retrato que os
        // cartões já recebem, sem uma requisição extra para o player.
        state.torrents = list;
        renderTorrents(list);
        repaintWaiting();
        setOffline(false);
        resolveDeepLink(list);
      })
      .catch(function () {
        setOffline(true);
      })
      .then(function () {
        state.inflight = false;
      });
  }

  /* Deep link: o torrent pode não estar na lista ainda (o stack acabou de
     adicionar o magnet), então cada poll reavalia a decisão — a UI continua
     normal e utilizável o tempo todo. Passados ~30 s sem o torrent (ou sem os
     metadados), desiste com uma linha discreta e devolve a tela ao estado de
     sempre. O veredito vem de web/deeplink.js. */
  function resolveDeepLink(list) {
    if (state.deepDone || !DEEP.hash) return;
    var api = window.LPDeepLink;
    if (!api || typeof api.decide !== 'function') { state.deepDone = true; return; }
    if (!state.deepAt) state.deepAt = Date.now();

    var verdict = api.decide(DEEP, list, Date.now() - state.deepAt);
    if (verdict.action === 'wait') return;

    state.deepDone = true;
    if (verdict.action === 'open-local') {
      openLocalPlayer(verdict.local, verdict.autoplay);
      return;
    }
    if (verdict.action === 'open') {
      openPlayer(verdict.hash, verdict.file, String(verdict.name || ''),
        verdict.autoplay);
      return;
    }
    missDeepLink();
  }

  /* Aviso discreto sob o formulário: nada de diálogo nem de bloquear a lista. */
  function missDeepLink() {
    dom.formError.textContent = 'torrent não encontrado nesta sessão';
    dom.formError.hidden = false;
  }

  /* ---------------------------------------------------------- lista/cards */

  function renderTorrents(list) {
    var seen = {};
    var order = [];
    var i;

    for (i = 0; i < list.length; i++) {
      var t = list[i] || {};
      var hash = t.hash || t.hashString || '';
      if (!hash) continue;
      seen[hash] = true;
      order.push(hash);
      var c = cards[hash] || buildCard(hash);
      updateCard(c, t);
      dom.list.appendChild(c.root); // mantém a ordem do servidor
    }

    Object.keys(cards).forEach(function (hash) {
      if (!seen[hash]) {
        var dead = cards[hash];
        if (dead.root.parentNode) dead.root.parentNode.removeChild(dead.root);
        delete cards[hash];
        if (state.open && state.open.hash === hash) closePlayer();
      }
    });

    state.order = order;

    if (state.highlight) {
      var fresh = cards[state.highlight];
      state.highlight = '';
      if (fresh) {
        fresh.root.classList.add('is-new');
        try { fresh.root.scrollIntoView({ block: 'center' }); } catch (e) { /* noop */ }
      }
    }

    dom.empty.hidden = list.length > 0;
    dom.count.textContent = list.length === 1 ? '1 torrent' : list.length + ' torrents';

    try { if (window.LPTv) window.LPTv.refresh(); } catch (e) { /* noop */ }

    // Start the piece poller for the first incomplete card, stop it when the
    // last one completes, and keep it off while the player is open.
    syncPieces();
  }

  function buildCard(hash) {
    var root = el('article', 'card torrent');

    // Vitrine: a miniatura e' o cartao. Tudo o que e' ficha tecnica continua no
    // DOM e aparece no modo lista ou no "⋯" — o mesmo dado, duas roupas.
    var poster = el('figure', 't-poster');
    var thumb = el('img', 't-thumb');
    thumb.alt = '';
    thumb.setAttribute('loading', 'lazy');
    thumb.setAttribute('decoding', 'async');
    var playBtn = el('button', 't-play');
    playBtn.type = 'button';
    playBtn.setAttribute('aria-label', 'Assistir');
    playBtn.appendChild(svgPlay());
    var badge = el('span', 't-badge');
    // Progresso de visualização (YouTube): faixa fina acima da barra de download.
    var watch = el('div', 't-watch');
    var watchFill = el('i', 't-watch-fill');
    watch.appendChild(watchFill);
    watch.hidden = true;
    var prog = el('div', 't-progress');
    var progFill = el('i', 't-progress-fill');
    prog.appendChild(progFill);
    var more = el('button', 't-more');
    more.type = 'button';
    more.setAttribute('aria-label', 'Detalhes do torrent');
    more.textContent = '\u22ef';
    poster.appendChild(thumb);
    poster.appendChild(playBtn);
    poster.appendChild(badge);
    poster.appendChild(watch);
    poster.appendChild(prog);
    poster.appendChild(more);
    poster.setAttribute('data-hash', hash);

    var head = el('div', 't-head');
    var name = el('h3', 't-name');
    var actions = el('div', 't-actions');
    var btn = el('button', 'btn small t-toggle');
    btn.type = 'button';
    var removeBtn = el('button', 'btn small danger t-remove');
    removeBtn.type = 'button';
    removeBtn.textContent = 'Remover';
    actions.appendChild(btn);
    actions.appendChild(removeBtn);
    head.appendChild(name);
    head.appendChild(actions);

    var bar = el('div', 'bar');
    var fill = el('div', 'bar-fill');
    bar.appendChild(fill);

    var meta = el('div', 't-meta');
    // Linha curta da vitrine ("completo" / "42% · ↓ 1,2 MB/s"); na ficha ela
    // cede lugar aos numeros completos.
    var stateEl = el('span', 't-state');
    var pctEl = el('span', 't-pct');
    var metaRight = el('span', 't-meta-right');
    var seqEl = el('span', 'tag t-seq');
    seqEl.textContent = 'sequencial';
    seqEl.title = 'peças baixadas em ordem, do começo para o fim';
    seqEl.hidden = true;
    var sizeEl = el('span', 'muted small');
    metaRight.appendChild(seqEl);
    metaRight.appendChild(sizeEl);
    meta.appendChild(stateEl);
    meta.appendChild(pctEl);
    meta.appendChild(metaRight);

    var stats = el('div', 'stats');
    function stat(label) {
      var box = el('div', 'stat');
      var k = el('span', 'stat-k');
      k.textContent = label;
      var v = el('span', 'stat-v');
      box.appendChild(k);
      box.appendChild(v);
      stats.appendChild(box);
      return v;
    }
    var downEl = stat('↓ download');
    var upEl = stat('↑ upload');
    var peersEl = stat('peers');
    var etaEl = stat('restante');

    var details = document.createElement('details');
    details.className = 'files';
    var summary = document.createElement('summary');
    summary.className = 'files-summary';
    var summaryText = el('span', 'files-summary-text');
    summaryText.textContent = 'arquivos';
    summary.appendChild(summaryText);
    var body = el('div', 'files-body');
    details.appendChild(summary);
    details.appendChild(body);

    // Piece map + torrent-side status live on the card, never over the video.
    var buffer = el('div', 'buffer');
    var bufferHead = el('div', 'buffer-head');
    var waitEl = el('span', 't-wait small');
    waitEl.textContent = BUFFERING;
    var piecesLabel = el('span', 'buffer-label muted small');
    var map = el('div', 'buffer-map');
    map.id = 'pieces-' + hash;
    map.setAttribute('aria-hidden', 'true');
    bufferHead.appendChild(waitEl);
    bufferHead.appendChild(piecesLabel);
    buffer.appendChild(bufferHead);
    buffer.appendChild(map);
    buffer.hidden = true;

    root.appendChild(poster);
    root.appendChild(head);
    root.appendChild(bar);
    root.appendChild(meta);
    root.appendChild(buffer);
    root.appendChild(stats);
    root.appendChild(details);

    var c = {
      hash: hash,
      root: root,
      poster: poster,
      thumb: thumb,
      playBtn: playBtn,
      badge: badge,
      watch: watch,
      watchFill: watchFill,
      prog: prog,
      progFill: progFill,
      more: more,
      name: name,
      toggle: btn,
      remove: removeBtn,
      error: null,
      removing: false,
      paused: false,
      fill: fill,
      stateText: stateEl,
      pct: pctEl,
      seq: seqEl,
      size: sizeEl,
      down: downEl,
      up: upEl,
      peers: peersEl,
      eta: etaEl,
      buffer: buffer,
      waitEl: waitEl,
      map: map,
      piecesLabel: piecesLabel,
      cells: [],
      bits: null,
      pieceCount: 0,
      piecesInflight: false,
      piecesTried: false,
      complete: true,
      summaryText: summaryText,
      body: body,
      rows: [],
      files: [],
      filesKey: '',
      open: false
    };

    details.addEventListener('toggle', function () { c.open = details.open; });

    // Miniatura = play. O "⋯" no canto e' a unica coisa que nao leva ao video.
    poster.addEventListener('click', function (evt) {
      if (evt && evt.target === more) return;
      playCard(c);
    });
    playBtn.addEventListener('click', function (evt) {
      evt.stopPropagation();
      playCard(c);
    });
    more.addEventListener('click', function (evt) {
      evt.preventDefault();
      evt.stopPropagation();
      c.root.classList.toggle('t-open');
    });

    // Nome tambem da' play, como no YouTube (so' no modo grade).
    name.addEventListener('click', function () {
      if (state.view === 'grid') playCard(c);
    });

    thumb.addEventListener('load', function () {
      if (thumb.getAttribute('src')) root.classList.add('t-hasthumb');
    });

    // Sem quadro nesse tempo (trecho ainda nao baixado): recua, e no fim desiste
    // ate o torrent avancar POSTER_RETRY_PCT.
    thumb.addEventListener('error', function () {
      if (!c.posterAsked || c.posterGaveUp) return;
      var f = firstVideoFile(c);
      if (!f) { c.posterGaveUp = true; return; }
      if (c.posterTry + 1 < POSTER_TIMES.length) {
        c.posterTry++;
        thumb.setAttribute('src', posterUrl(c.hash, f.index, POSTER_TIMES[c.posterTry]));
        return;
      }
      c.posterGaveUp = true;
      c.posterTriedAt = c.lastPct || 0;
      thumb.removeAttribute('src');
      root.classList.remove('t-hasthumb');
      root.classList.add('t-nothumb');
    });

    btn.addEventListener('click', function () {
      togglePause(c);
    });

    removeBtn.addEventListener('click', function () {
      removeTorrent(c);
    });

    cards[hash] = c;
    dom.list.appendChild(root);
    return c;
  }

  function updateCard(c, t) {
    c.title = String(t.name || c.hash);
    c.name.textContent = t.name || c.hash;
    c.name.title = t.name || c.hash;

    c.paused = isPaused(t);
    c.toggle.textContent = c.paused ? 'Retomar' : 'Pausar';
    c.toggle.disabled = false;
    c.seq.hidden = !t.sequentialDownload;

    var pct = clampPct((typeof t.percentDone === 'number' ? t.percentDone : 0) * 100);
    c.lastPct = pct;
    c.fill.style.width = pct.toFixed(1) + '%';
    c.pct.textContent = pct.toFixed(1) + '%';

    // The piece map is informational, so it stays on screen even for a finished
    // torrent ("N de N peças"); only the "aguardando dados do torrent…" line is
    // tied to work in flight, and a paused torrent is not waiting for anything.
    var complete = pct >= 99.999;
    c.complete = complete;
    c.buffer.hidden = false;
    c.waitEl.hidden = complete || c.paused;
    ensureCells(c);
    if (complete) {
      // One last reading paints the full map, then polling stops for this card.
      if (!c.bits && !c.piecesTried) fetchPieces(c);
      else if (c.bits) paintPieces(c);
    } else {
      // First paint right away; the shared timer refreshes it every PIECES_MS.
      // A failing endpoint is not retried faster than that.
      if (!state.open && !c.bits && !c.piecesTried) fetchPieces(c);
    }

    var total = typeof t.sizeWhenDone === 'number' ? t.sizeWhenDone : 0;
    var left = typeof t.leftUntilDone === 'number' ? t.leftUntilDone : 0;
    c.size.textContent = total ? fmtSize(Math.max(0, total - left)) + ' de ' + fmtSize(total) : '—';

    c.down.textContent = fmtRate(t.rateDownload);
    c.up.textContent = fmtRate(t.rateUpload);
    c.peers.textContent = typeof t.peersConnected === 'number' ? String(t.peersConnected) : '—';
    c.eta.textContent = fmtEta(t.eta);

    var files = Array.isArray(t.files) ? t.files : [];
    c.files = files;

    // Barra de visualização: fração assistida do arquivo principal do torrent.
    try {
      var mainFile = firstVideoFile(c);
      var seen = mainFile ? savedPct(c.hash, mainFile.index) : 0;
      c.watch.hidden = !(seen > 0);
      if (seen > 0) c.watchFill.style.width = (seen * 100).toFixed(1) + '%';
    } catch (e) { /* noop */ }

    // Miniatura: o selo mostra o tamanho quando esta' completo e a porcentagem
    // enquanto baixa; a barrinha do pe' so' existe enquanto ha download.
    ensurePoster(c);
    if (c.posterGaveUp && pct - (c.posterTriedAt || 0) >= POSTER_RETRY_PCT) retryPoster(c);
    if (c.stateText) {
      c.stateText.textContent = complete
        ? 'completo'
        : Math.floor(pct) + '% · ' + fmtRate(t.rateDownload);
    }
    if (c.badge) {
      if (complete) {
        c.badge.textContent = total ? fmtSize(total) : '';
        c.badge.classList.remove('is-dl');
        c.prog.hidden = true;
      } else {
        c.badge.textContent = Math.floor(pct) + '%';
        c.badge.classList.add('is-dl');
        c.prog.hidden = false;
        c.progFill.style.width = pct.toFixed(1) + '%';
      }
    }
    c.summaryText.textContent = files.length
      ? 'arquivos (' + files.length + ')'
      : 'arquivos';

    var key = files.map(function (f) {
      return String(f && f.index) + ':' + String(f && f.length) + ':' + String(f && f.name);
    }).join('|');

    if (key !== c.filesKey) {
      c.filesKey = key;
      renderFiles(c, files);
    } else {
      updateFileRows(c, files);
    }
  }

  function groupTitle(text) {
    var h = el('h4', 'files-group-title');
    h.textContent = text;
    return h;
  }

  function renderFiles(c, files) {
    c.body.textContent = '';
    c.rows = [];

    if (!files.length) {
      var note = el('p', 'muted small pending');
      note.textContent = 'aguardando metadados…';
      c.body.appendChild(note);
      return;
    }

    var videos = [];
    var others = [];
    files.forEach(function (f) {
      if (!f) return;
      (isVideoFile(f) ? videos : others).push(f);
    });

    if (videos.length) {
      c.body.appendChild(groupTitle('vídeos'));
      videos.forEach(function (f) { c.body.appendChild(fileRow(c, f, true)); });
    }
    if (others.length) {
      c.body.appendChild(groupTitle('outros arquivos'));
      others.forEach(function (f) { c.body.appendChild(fileRow(c, f, false)); });
    }
  }

  function fileRow(c, f, playable) {
    var row = el('div', 'file' + (playable ? '' : ' file-static'));

    var top = el('div', 'file-top');
    var nameEl = el('span', 'file-name');
    nameEl.textContent = String(f.name || ('arquivo ' + f.index));
    nameEl.title = nameEl.textContent;
    var pctEl = el('span', 'file-pct');
    var pct = filePct(f);
    pctEl.textContent = pct.toFixed(0) + '%';
    top.appendChild(nameEl);
    top.appendChild(pctEl);

    var sub = el('div', 'file-sub');
    var sizeEl = el('span', 'muted small');
    sizeEl.textContent = fmtSize(typeof f.length === 'number' ? f.length : 0);
    sub.appendChild(sizeEl);
    if (!playable) {
      var tagEl = el('span', 'tag');
      tagEl.textContent = 'não reproduzível';
      sub.appendChild(tagEl);
    }

    var entry = { el: row, pct: pctEl, index: f.index, file: f };
    c.rows.push(entry);

    if (playable) {
      var playBtn = el('button', 'btn small primary file-play');
      playBtn.type = 'button';
      playBtn.textContent = '▶ Assistir';
      playBtn.addEventListener('click', function () {
        state.fromLink = false;   // idem: o arquivo foi escolhido aqui, não por um link
        openPlayer(c.hash, entry.file,
          String(entry.file.name || ('arquivo ' + entry.file.index)));
      });
      top.appendChild(playBtn);
    }

    row.appendChild(top);
    row.appendChild(sub);

    return row;
  }

  function updateFileRows(c, files) {
    for (var i = 0; i < c.rows.length; i++) {
      var entry = c.rows[i];
      var match = null;
      for (var j = 0; j < files.length; j++) {
        if (files[j] && files[j].index === entry.index) { match = files[j]; break; }
      }
      if (!match) continue;
      entry.file = match;
      entry.pct.textContent = filePct(match).toFixed(0) + '%';
    }
  }

  /* ------------------------------------------------------------- pausar */

  function togglePause(c) {
    var wasPaused = c.paused;
    c.toggle.disabled = true;
    var path = wasPaused ? '/resume' : '/pause';
    fetch('/api/torrents/' + hashUrl(c.hash) + path, {
      method: 'POST',
      headers: { Accept: 'application/json' }
    })
      .catch(function () { /* falha de rede: a próxima poll corrige a UI */ })
      .then(function () {
        return pollTorrents();
      });
  }

  /* ------------------------------------------------------------- remover */

  function showCardError(c, msg) {
    if (!c.error) {
      c.error = el('p', 'error small');
      c.error.hidden = true;
      c.root.insertBefore(c.error, c.root.children[1] || null);
    }
    c.error.textContent = msg || '';
    c.error.hidden = !msg;
    if (msg && !c.error.parentNode) {
      c.root.insertBefore(c.error, c.root.children[1] || null);
    }
  }

  function removeTorrent(c) {
    if (c.removing) return;
    var name = c.name.textContent || c.hash;
    if (!window.confirm('Remover "' + name + '" e apagar os arquivos baixados do disco?')) {
      return;
    }

    c.removing = true;
    showCardError(c, '');
    c.remove.disabled = true;
    c.remove.textContent = 'Removendo…';

    fetch('/api/torrents/' + hashUrl(c.hash), {
      method: 'DELETE',
      headers: { Accept: 'application/json' }
    })
      .then(function (res) {
        return res.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
          if (!res.ok) {
            var msg = data && data.error ? String(data.error)
              : 'falha ao remover torrent (' + res.status + ')';
            throw new Error(msg);
          }
          return data;
        });
      })
      .then(function () {
        if (state.open && state.open.hash === c.hash) closePlayer();
        return pollTorrents();
      })
      .catch(function (err) {
        var msg = err && err.message ? err.message : 'falha ao remover torrent.';
        if (err instanceof TypeError) msg = 'não foi possível falar com o backend.';
        showCardError(c, msg);
      })
      .then(function () {
        c.removing = false;
        c.remove.disabled = false;
        c.remove.textContent = 'Remover';
      });
  }

  /* ---------------------------------------------------------- formulário */

  function onSubmit(ev) {
    ev.preventDefault();
    var magnet = (dom.input.value || '').trim();
    hideError();

    if (!magnet) {
      showError('cole um link magnet antes de adicionar.');
      dom.input.focus();
      return;
    }
    if (!/^magnet:\?/i.test(magnet)) {
      showError('o link precisa começar com magnet:?');
      dom.input.focus();
      return;
    }

    setSubmitting(true);

    fetch('/api/torrents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ magnet: magnet })
    })
      .then(function (res) {
        return res.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
          if (!res.ok) {
            var msg = data && data.error ? String(data.error) : 'falha ao adicionar torrent (' + res.status + ')';
            throw new Error(msg);
          }
          return data;
        });
      })
      .then(function (data) {
        dom.input.value = '';
        setOffline(false);
        state.highlight = data && data.hash ? String(data.hash) : '';
        return pollTorrents();
      })
      .catch(function (err) {
        var msg = err && err.message ? err.message : 'falha ao adicionar torrent.';
        if (err instanceof TypeError) msg = 'não foi possível falar com o backend.';
        showError(msg);
      })
      .then(function () {
        setSubmitting(false);
      });
  }

  /* ------------------------------------------------------------- player */

  /* #player-hint carries fatal playback errors only ("HLS não é suportado…",
     "erro ao carregar o stream", "tente de novo"). A torrent still fetching data
     is not an error: that one rides the #pl-waiting overlay, which shows the
     progress and goes away on its own (see tickWaiting). */
  function renderHint() {
    var msg = state.hint || state.notice || '';
    dom.hint.textContent = msg;
    dom.hint.hidden = !msg;
  }

  function setHint(msg) { state.hint = msg || ''; renderHint(); }
  function setNotice(msg) { state.notice = msg || ''; renderHint(); }
  function clearHint() { state.hint = ''; renderHint(); }

  /* ---------------------------------------------- overlay "aguardando dados" */

  /* O vídeo parado em zero sem uma palavra parece travamento — e no começo de
     um torrent é exatamente isso: 0% baixado, 26 peers e nenhuma peça para o
     ffmpeg. O relógio é o próprio currentTime: `waiting`, `stalled` e um quadro
     simplesmente congelado caem no mesmo caso (4 s sem a posição andar). O texto
     é montado por web/waiting.js; aqui só escolhemos quando mostrar. */

  function torrentEntry(hash) {
    var list = state.torrents || [];
    var want = String(hash || '').toLowerCase();
    if (!want) return null;
    for (var i = 0; i < list.length; i++) {
      var t = list[i] || {};
      var h = String(t.hash || t.hashString || '').toLowerCase();
      if (h === want) return t;
    }
    return null;
  }

  /* O /api/torrents chama de `peersConnected`; o rótulo (waiting.js) espera
     `peers`, como o /hls 503. Sem o torrent na lista o aviso sai sem número. */
  function waitingText() {
    if (!WAITING) return 'Aguardando dados…';
    var t = torrentEntry(state.open && state.open.hash);
    return WAITING.waitingLabel({
      percentDone: t ? t.percentDone : null,
      peers: t ? (t.peersConnected !== undefined ? t.peersConnected : t.peers) : 0,
      status: t ? t.status : undefined
    });
  }

  function repaintWaiting() {
    if (!state.waiting || !dom.waiting) return;
    dom.waiting.textContent = waitingText();
  }

  function showWaiting() {
    if (!state.open || !dom.waiting) return;
    state.waiting = true;
    dom.waiting.textContent = waitingText();
    dom.waiting.hidden = false;
    if (dom.player) dom.player.classList.add('is-waiting');
  }

  function hideWaiting() {
    // Chamado a cada segundo pelo relógio: sai cedo quando nada mudou, para não
    // escrever no DOM à toa.
    if (!state.waiting && (!dom.waiting || dom.waiting.hidden)) return;
    state.waiting = false;
    if (dom.waiting) {
      dom.waiting.hidden = true;
      dom.waiting.textContent = '';
    }
    if (dom.player) dom.player.classList.remove('is-waiting');
  }

  /* Zera o relógio: abrir, buscar, trocar de faixa ou voltar a tocar dão outros
     4 s antes do aviso. */
  function resetWaitingClock() {
    var pos = 0;
    try { pos = Number(dom.video.currentTime) || 0; } catch (e) { pos = 0; }
    state.waitPos = pos;
    state.waitAt = Date.now();
    hideWaiting();
  }

  /* Uma leitura por segundo: andou = tem dado, o aviso some; parado com
     `paused == false` por mais de WAIT_MS = esperando peça, o aviso aparece.
     Pausa manual e fim do vídeo nunca mostram overlay. */
  function tickWaiting() {
    if (!state.open) { hideWaiting(); return; }
    // Arquivo local não espera peça nenhuma: o aviso "Aguardando dados" é
    // vocabulário de torrent e não aparece aqui.
    if (isLocalOpen()) { hideWaiting(); return; }
    var video = dom.video;
    var now = Date.now();
    var pos = 0;
    try { pos = Number(video.currentTime) || 0; } catch (e) { pos = 0; }

    if (video.paused || video.ended) {
      state.waitPos = pos;
      state.waitAt = now;
      hideWaiting();
      return;
    }
    if (pos > state.waitPos + 0.05) {
      state.waitPos = pos;
      state.waitAt = now;
      hideWaiting();
      return;
    }
    if (!state.waitAt) state.waitAt = now;
    if (now - state.waitAt >= WAIT_MS) showWaiting();
    else hideWaiting();
  }

  function startWaitingClock() {
    if (state.waitTimer || isLocalOpen()) return;
    resetWaitingClock();
    state.waitTimer = window.setInterval(tickWaiting, WAIT_TICK_MS);
  }

  function stopWaitingClock() {
    if (state.waitTimer) window.clearInterval(state.waitTimer);
    state.waitTimer = null;
    state.waitAt = 0;
    state.waitPos = 0;
    hideWaiting();
  }

  function destroyHls() {
    if (state.hls) {
      try { state.hls.destroy(); } catch (e) { /* noop */ }
      state.hls = null;
    }
  }

  function clearRetryTimer() {
    if (state.retryTimer) window.clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }

  /* ---------------------------------------------------------- public hook */

  // window.LP is the small surface a second client script uses to drive the
  // player. It is defined unconditionally at load, before init() runs.
  var listeners = { open: [], close: [] };

  function currentFile() {
    if (!state.open) return null;
    return { hash: state.open.hash, index: state.open.index, name: state.open.name };
  }

  function emit(event, payload) {
    var list = listeners[event];
    if (!list) return;
    for (var i = 0; i < list.length; i++) {
      try { list[i](payload); } catch (e) { /* a broken consumer must not kill playback */ }
    }
  }

  function findFile(hash, index) {
    var c = cards[hash];
    if (!c || !c.files) return null;
    for (var i = 0; i < c.files.length; i++) {
      if (c.files[i] && String(c.files[i].index) === String(index)) return c.files[i];
    }
    return null;
  }

  /* ------------------------------------------------------------ view mode */

  function applyView() {
    var tv = state.view === 'tv';
    var grid = state.view === 'grid' || tv;   // a estante é a grade em tamanho de sala
    var list = state.view === 'list';
    document.body.classList.toggle('view-grid', grid);
    document.body.classList.toggle('view-list', list);
    document.body.classList.toggle('view-tv', tv);
    var pair = [[dom.viewGrid, grid], [dom.viewList, list], [dom.viewTv, tv]];
    for (var i = 0; i < pair.length; i++) {
      var btn = pair[i][0];
      if (!btn) continue;
      btn.setAttribute('aria-pressed', pair[i][1] ? 'true' : 'false');
      btn.classList.toggle('is-on', pair[i][1]);
    }
    // A estante do controle não tem campo de magnet nem seletor de modo: ela é
    // só mídia para dar play.
    if (tv) {
      try { dom.form.hidden = true; } catch (e2) { /* noop */ }
      try { if (dom.switch) dom.switch.hidden = true; } catch (e3) { /* noop */ }
    } else {
      try { dom.form.hidden = false; } catch (e4) { /* noop */ }
      try { if (dom.switch && !isTvBox()) dom.switch.hidden = false; } catch (e5) { /* noop */ }
    }
    document.body.classList.toggle('tv-box', isTvBox());
    try {
      if (window.LPTv) window.LPTv.refresh();
    } catch (e6) { /* noop */ }
  }

  function setView(view) {
    if (isTvBox()) view = 'tv';      // a TV não troca de interface
    state.view = (view === 'list' || view === 'tv') ? view : 'grid';
    try { window.localStorage.setItem('tp.view', state.view); } catch (e) { /* noop */ }
    applyView();
  }

  /* "[Chihiro] Show Season 2 - 12 [1080p].mkv" -> key "chihiro show season 2", ep 12.
     Used to find the next episode when each episode is its own torrent. */
  function seriesOf(name) {
    var clean = String(name || '')
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/\.[a-z0-9]{2,4}\s*$/i, ' ');
    var m = clean.match(/^(.*?)(\d{1,4})(?:v\d)?\s*$/);
    if (!m) return null;
    var key = m[1].replace(/[^a-z0-9]+/gi, ' ').trim().toLowerCase();
    var ep = parseInt(m[2], 10);
    if (!key || !isFinite(ep)) return null;
    return { key: key, ep: ep };
  }

  function firstVideoFile(card) {
    if (!card || !card.files) return null;
    for (var i = 0; i < card.files.length; i++) {
      var f = card.files[i];
      if (f && typeof f.index === 'number' && isVideoFile(f)) return f;
    }
    return null;
  }

  /* Next playable file: the next file inside the same torrent, else the next
     episode of the same series living in another torrent, if there is one. */
  function nextAcrossTorrents() {
    var c = cards[state.open.hash];
    var mine = seriesOf(c && c.title);
    if (!mine) return null;

    var order = state.order || [];
    var after = order.indexOf(state.open.hash);
    if (after < 0) return null;

    var best = null;
    var bestEp = Infinity;
    for (var i = after + 1; i < order.length; i++) {
      var other = cards[order[i]];
      var info = seriesOf(other && other.title);
      if (!info || info.key !== mine.key || info.ep <= mine.ep) continue;
      var file = firstVideoFile(other);
      if (!file || info.ep >= bestEp) continue;
      bestEp = info.ep;
      best = { hash: order[i], index: file.index, name: String(other.title) };
    }
    return best;
  }

  function nextFile() {
    if (!state.open) return null;
    var c = cards[state.open.hash];
    if (!c || !c.files || !c.files.length) return null;

    var after = typeof state.open.index === 'number' ? state.open.index : -1;
    var best = null;
    for (var i = 0; i < c.files.length; i++) {
      var f = c.files[i];
      if (!f || typeof f.index !== 'number') continue;
      if (f.index <= after) continue;
      if (!isVideoFile(f)) continue;
      if (!best || f.index < best.index) best = f;
    }
    if (!best) return nextAcrossTorrents();
    return {
      hash: state.open.hash,
      index: best.index,
      name: String(best.name || ('arquivo ' + best.index))
    };
  }

  /* Embutido num iframe (o player do anime-tracker)? Fechar de dentro do
     iframe não fecha o overlay de quem embute, então o botão "Fechar" só existe
     em página cheia — em iframe quem fecha é o modal do tracker. */
  function isEmbedded() {
    try {
      return window.self !== window.top;
    } catch (e) {
      return true;   // origem cruzada: daqui não dá para saber, então é iframe
    }
  }

  function isLocalOpen() {
    return !!(state.open && state.open.local);
  }

  /* Nome legível de um `<ref>` (base64url do caminho absoluto). Só para o
     título: quem valida o caminho é o servidor, contra LIBRARY_ROOT. */
  function localName(ref) {
    var text = String(ref || '');
    var base = text.replace(/-/g, '+').replace(/_/g, '/');
    while (base.length % 4) base += '=';
    var path = '';
    try { path = window.atob(base); } catch (e) { path = ''; }
    if (!path) return 'arquivo local';
    try {
      // atob entrega latin1: redecodifica os bytes como UTF-8 quando há acento.
      var bytes = new Uint8Array(path.length);
      for (var i = 0; i < path.length; i++) bytes[i] = path.charCodeAt(i) & 0xff;
      if (typeof window.TextDecoder === 'function') {
        path = new window.TextDecoder('utf-8').decode(bytes);
      }
    } catch (e2) { /* fica o latin1: um nome torto não impede de assistir */ }
    var parts = String(path).split(/[\\/]/);
    return parts[parts.length - 1] || 'arquivo local';
  }

  /* Arquivo da biblioteca que já está no disco (?local=<ref>): a mesma pipeline
     HLS do torrent, com o arquivo como fonte. Sem cartão, sem progresso de
     download e sem o aviso "Aguardando dados", que só faz sentido para peça
     faltando. */
  function openLocalPlayer(ref, autoplay) {
    var label = localName(ref);
    state.autoplay = autoplay !== false;
    state.open = { hash: '', index: 0, name: label, local: String(ref) };
    state.notice = '';
    state.hint = '';

    dom.playerTitle.textContent = label;
    dom.playerTitle.title = label;
    dom.player.hidden = false;
    document.body.classList.add('pl-open', 'pl-local');

    placeCaptions();
    clearCaptions();
    stopPieces();

    emit('open', currentFile());
    loadPlayer();
  }

  /* `autoplay` só é false no deep link sem autoplay=1: aí o vídeo carrega
     pausado e espera o dedo. Clique em cartão/arquivo continua dando play. */
  function openPlayer(hash, file, name, autoplay) {
    state.autoplay = autoplay !== false;
    state.open = { hash: hash, index: file.index, name: name };
    state.notice = '';
    state.hint = '';

    dom.playerTitle.textContent = name;
    dom.playerTitle.title = name;
    dom.player.hidden = false;
    document.body.classList.add('pl-open');

    // O player estava em display:none, então a altura da barra só existe
    // agora: daqui sai o pé da legenda.
    placeCaptions();
    clearCaptions();

    // The player has its own download ring: the cards stop asking for pieces.
    stopPieces();

    // O overlay "Aguardando dados…" conta a partir daqui: um torrent que ainda
    // não entregou a primeira peça deixa o vídeo em zero.
    startWaitingClock();

    emit('open', currentFile());

    loadPlayer();
  }

  function closePlayer() {
    savePosition();
    var was = currentFile();

    state.token++;
    state.open = null;
    clearRetryTimer();
    destroyHls();
    stopWaitingClock();
    clearHint();
    state.notice = '';
    state.hint = '';
    state.fallback = false;
    try { dom.video.pause(); } catch (e) { /* noop */ }
    dom.video.removeAttribute('src');
    try { dom.video.load(); } catch (e) { /* noop */ }
    dom.player.hidden = true;
    document.body.classList.remove('pl-open', 'pl-local');
    dom.playerTitle.textContent = '—';
    resetSubtitleSelect();
    state.subsTracks = [];
    state.subsCache = {};

    // Back on the list: the piece maps resume for whatever is still missing.
    syncPieces();

    if (was) emit('close', was);
  }

  /* O botão voltar do controle (461) e o Esc, fora de um menu. Em página inteira aberta por link
     (o tracker na TV) "fechar" deixaria a tela preta de uma lista que não é a de origem: o veredito
     de web/backnav.js decide voltar para quem abriu, e só fecha quando a lista do liveplay é o que
     está atrás. player-ui.js chama isto antes de cair no clique do X. */
  function backFromKey() {
    var verdict = window.LPBackNav
      ? window.LPBackNav.run(window, { openedByLink: state.fromLink })
      : { action: 'close' };
    if (verdict.action === 'close') closePlayer();
    return true;
  }

  window.LPBack = { fromKey: backFromKey };

  function resetSubtitleSelect() {
    stopCaptions();
    dom.subsSelect.textContent = '';
    dom.subsSelect.hidden = true;
  }

  /* As faixas vêm prontas do servidor (/subtitles): id estável, rótulo em
     PT-BR e a marca de tradução. A escolha manual guarda o id e também
     rótulo+idioma, para sobreviver a uma lista reordenada. */

  function subsBase() {
    if (!state.open) return '';
    return '/api/torrents/' + hashUrl(state.open.hash) + '/' +
      state.open.index + '/subtitles';
  }

  /* A lista e o documento da legenda do arquivo local: mesmo formato do par
     torrent, endereçado pelo `<ref>` do caminho. */
  function localSubsUrl(suffix) {
    return '/api/local/subtitles' + suffix +
      '?ref=' + encodeURIComponent(String(state.open.local || ''));
  }

  function subsListUrl() {
    if (!state.open) return '';
    return isLocalOpen() ? localSubsUrl('') : subsBase();
  }

  function subsDocUrl(id) {
    var base = isLocalOpen() ? localSubsUrl('.vtt') : subsBase() + '.vtt';
    return base + (base.indexOf('?') >= 0 ? '&' : '?') + 'id=' + encodeURIComponent(id);
  }

  function subsKey(track) {
    if (!track) return '';
    return String(track.label || '') + '\u0001' + String(track.lang || '');
  }

  function findTrackById(id) {
    var tracks = state.subsTracks || [];
    for (var i = 0; i < tracks.length; i++) {
      if (String(tracks[i] && tracks[i].id) === String(id)) return tracks[i];
    }
    return null;
  }

  /* Preferência: a tradução automática em PT-BR, depois uma faixa em
     português, depois a primeira da lista. */
  function pickDefaultSubtitle(tracks) {
    var i;
    for (i = 0; i < tracks.length; i++) {
      if (tracks[i] && tracks[i].translated) return String(tracks[i].id);
    }
    for (i = 0; i < tracks.length; i++) {
      var lang = String(tracks[i] && tracks[i].lang || '').toLowerCase();
      if (lang.indexOf('pt') === 0 || lang.indexOf('por') === 0) {
        return String(tracks[i].id);
      }
    }
    return tracks.length ? String(tracks[0].id) : '-1';
  }

  /* A escolha manual manda; o id exato vence, o par rótulo+idioma é o
     plano B quando a lista mudou de posições. */
  function resolveSubsChoice(tracks) {
    var want = state.subsChoice;
    var i;
    if (want === '-1') return '-1';   // "Desligada" é uma escolha de verdade
    if (want !== null && want !== undefined && want !== '') {
      for (i = 0; i < tracks.length; i++) {
        if (String(tracks[i].id) === String(want)) return String(tracks[i].id);
      }
      if (state.subsChoiceKey) {
        for (i = 0; i < tracks.length; i++) {
          if (subsKey(tracks[i]) === state.subsChoiceKey) return String(tracks[i].id);
        }
      }
    }
    return pickDefaultSubtitle(tracks);
  }

  function renderSubtitleTracks(token) {
    if (token !== state.token || !dom.subsSelect) return;
    var tracks = state.subsTracks || [];

    dom.subsSelect.textContent = '';
    if (!tracks.length) {
      dom.subsSelect.hidden = true;
      stopCaptions();
      return;
    }

    var off = document.createElement('option');
    off.value = '-1';
    off.textContent = 'Desligada';
    dom.subsSelect.appendChild(off);

    for (var i = 0; i < tracks.length; i++) {
      var opt = document.createElement('option');
      opt.value = String(tracks[i].id);
      opt.textContent = String(tracks[i].label || ('Faixa ' + (i + 1)));
      dom.subsSelect.appendChild(opt);
    }

    var chosen = resolveSubsChoice(tracks);
    dom.subsSelect.value = chosen;
    dom.subsSelect.hidden = false;
    placeCaptions();
    applySubtitleChoice(chosen, token);
  }

  /* Busca a lista uma vez por abertura. O servidor devolve [] quando o probe
     falha, então uma falha aqui nunca esconde o vídeo. */
  function loadSubtitleTracks(token) {
    if (!state.open) return;
    var url = subsListUrl();
    fetch(url, {
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    })
      .then(function (res) {
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json();
      })
      .then(function (data) {
        if (token !== state.token || !state.open) return;
        var tracks = data && data.tracks;
        state.subsTracks = (tracks && tracks.length) ? tracks : [];
        state.subsCache = {};
        renderSubtitleTracks(token);
      })
      .catch(function () {
        if (token !== state.token || !state.open) return;
        state.subsTracks = [];
        state.subsCache = {};
        renderSubtitleTracks(token);
      });
  }

  /* `&translate=1`: liga a tradução automática ao abrir, ANTES de listar as
     faixas — com a rendition publicada o `pickDefaultSubtitle` já escolhe o
     PT-BR. O probe pode ainda estar lendo o começo do arquivo (409
     no_text_track / translator_unavailable): tenta de novo algumas vezes e
     desiste calado, porque legenda traduzida é enfeite e o vídeo não. */
  function translateEndpoint() {
    if (!state.open) return null;
    if (isLocalOpen()) {
      return {
        url: '/api/local/translate',
        body: { ref: String(state.open.local || '') }
      };
    }
    return {
      url: '/api/torrents/' + hashUrl(state.open.hash) + '/' + state.open.index + '/translate',
      body: null
    };
  }

  function startTranslation(token, attempt) {
    if (!DEEP.translate || !state.open) return;
    var endpoint = translateEndpoint();
    if (!endpoint) return;
    var init = { method: 'POST', cache: 'no-store' };
    if (endpoint.body) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(endpoint.body);
    }
    fetch(endpoint.url, init)
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (token !== state.token || !state.open) return;
        if (!data || data.enabled !== true) throw new Error('translation refused');
        state.translation = true;
        // A lista já veio sem a rendition traduzida: pede de novo agora que o
        // servidor publicou o PT-BR.
        loadSubtitleTracks(token);
      })
      .catch(function () {
        if (token !== state.token || !state.open) return;
        var next = (attempt || 0) + 1;
        if (next > 2) return;
        window.setTimeout(function () {
          if (token === state.token && state.open) startTranslation(token, next);
        }, 4000);
      });
  }

  /* O par que o botão de legenda alterna: a faixa original e a tradução
     automática em PT-BR que o servidor publica junto dela. O "original" segue a
     MESMA escolha do servidor para traduzir (`_translation_source`): inglês sem
     "forced"/"SDH", depois qualquer faixa comum — o toggle tem de voltar para a
     faixa que gerou o PT-BR, não para uma faixa forçada de diálogo estrangeiro. */
  function subtitlePair() {
    var tracks = state.subsTracks || [];
    var translated = null;
    var originals = [];
    var i, track, label;
    for (i = 0; i < tracks.length; i++) {
      track = tracks[i];
      if (!track || track.id === undefined) continue;
      if (track.translated) {
        if (!translated) translated = track;
      } else {
        originals.push(track);
      }
    }
    if (!translated || !originals.length) return null;

    var pick = null;
    for (i = 0; i < originals.length; i++) {
      track = originals[i];
      label = String(track.title || track.label || '').toLowerCase();
      if (label.indexOf('forced') >= 0 || label.indexOf('sdh') >= 0) continue;
      if (String(track.lang || '').toLowerCase().indexOf('en') === 0) { pick = track; break; }
      if (!pick) pick = track;
    }
    if (!pick) {
      for (i = 0; i < originals.length; i++) {
        label = String(originals[i].title || originals[i].label || '').toLowerCase();
        if (label.indexOf('forced') < 0) { pick = originals[i]; break; }
      }
    }
    if (!pick) pick = originals[0];

    return { translated: String(translated.id), original: String(pick.id) };
  }

  function currentSubtitleId() {
    if (state.subsDoc && state.subsDoc.id !== undefined && state.subsDoc.id !== null) {
      return String(state.subsDoc.id);
    }
    return String((dom.subsSelect && dom.subsSelect.value) || '');
  }

  /* OK no botão de legenda do controle: original ↔ PT-BR. Devolve o id em que
     ficou, ou '' quando não há esse par (aí quem abre o menu é o player-ui). */
  function toggleSubtitle() {
    if (!state.open) return '';
    var pair = subtitlePair();
    if (!pair) return '';
    var next = currentSubtitleId() === pair.translated ? pair.original : pair.translated;
    var track = findTrackById(next);
    if (!track) return '';
    state.subsChoice = next;
    state.subsChoiceKey = subsKey(track);
    try { dom.subsSelect.value = next; } catch (e) { /* opção pode não existir */ }
    applySubtitleChoice(next, state.token);
    return next;
  }

  /* -------------------------------------------------- legenda na tela */

  /* A caixa de cue nativa do WebKit nasce no pé do elemento <video>: no
     celular em retrato o vídeo é letterboxed dentro de um elemento de altura
     inteira, então o texto cai na borda da tela, atrás do chrome. A faixa
     escolhida fica em 'hidden' — os cues continuam existindo e o hls.js
     continua carregando a rendition — e o texto é desenhado num layer nosso,
     dentro do palco, sobre o vídeo e abaixo do HUD. */

  var captionEl = null;      // layer único, criado na primeira abertura
  var captionFontSaved = null; // maior fonte usada (o guarda do botao central encolhe)
  // clamp() acompanha a altura da tela: ~20 px no celular em retrato, ~26 px
  // numa TV 1080p. O px de cima e' o piso de quem nao tem clamp(), e a constante
  // e' o que o guarda de colisao restaura depois de encolher.
  var CAPTION_FONT = 'clamp(17px, 2.4vh, 34px)';
  // Numa TV (1920x1080, assistida de longe) o corpo do celular some: ali a
  // legenda ganha um degrau. Medido pela area do palco, nao pela janela.
  var CAPTION_FONT_BIG = 'clamp(24px, 3.4vh, 52px)';

  /* Estilo escolhido em Configurações > Legendas (settings.js). O app.js é o
     dono do estilo inline da camada, então lê a config por aqui. */
  function subsCfg() {
    try {
      if (window.LPSubs && typeof window.LPSubs.config === 'function') return window.LPSubs.config();
    } catch (e) { /* noop */ }
    return null;
  }

  function captionFont() {
    var cfg = subsCfg();
    if (cfg && cfg.size > 0) return cfg.size + 'px';
    var h = stageProbeH();
    var w = window.innerWidth || 0;
    if (w >= 1200 || h >= 700) return CAPTION_FONT_BIG;
    return CAPTION_FONT;
  }
  var captionKey = '';       // texto já pintado, para pular quadros iguais
  var SUBS_TICK_MS = 250;    // relógio da legenda enquanto o vídeo toca

  var CUE_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

  /* Todo o visual vem em estilo inline: player.css é de outro dono e a legenda
     não pode depender de folha de estilo nenhuma. */
  function ensureCaptions() {
    if (captionEl && captionEl.parentNode) return captionEl;
    var stage = dom.video && dom.video.parentNode;
    if (!stage) return null;

    var layer = document.createElement('div');
    layer.className = 'pl-captions';
    layer.setAttribute('role', 'region');
    layer.setAttribute('aria-label', 'Legendas');

    var s = layer.style;
    s.position = 'absolute';
    s.left = '0';
    s.right = '0';
    // Piso para quando a barra ainda não tem altura medida; placeCaptions()
    // troca por um valor tirado da própria barra assim que o player abre.
    s.bottom = 'calc(env(safe-area-inset-bottom, 0px) + 96px)';
    s.maxWidth = '88%';
    s.margin = '0 auto';
    s.padding = '0 8px';
    s.boxSizing = 'border-box';
    s.pointerEvents = 'none';
    s.zIndex = '1';
    // Desliza em vez de pular quando a HUD entra ou sai: a legenda acompanha
    // a barra em vez de reaparecer noutro lugar.
    s.transition = 'bottom 180ms ease-out';
    s.textAlign = 'center';
    s.color = '#fff';
    s.fontFamily = 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
    s.fontWeight = '600';
    s.lineHeight = '1.3';
    s.whiteSpace = 'pre-line';
    s.wordWrap = 'break-word';
    // clamp() acompanha a altura da tela: ~20 px no celular em retrato, ~26 px
    // numa TV 1080p. O px de cima é o que sobra para quem não tem clamp().
    s.fontSize = captionFont();
    if (!s.fontSize) s.fontSize = '20px';
    s.textShadow = '0 0 3px #000, 0 0 7px rgba(0, 0, 0, 0.85), ' +
      '2px 2px 3px #000, -2px 2px 3px #000, 2px -2px 3px #000, -2px -2px 3px #000';
    s.display = 'none';

    // Antes do chrome: pinta sobre o vídeo e embaixo de .pl-top/.pl-bottom,
    // então o menu de faixas abre por cima da legenda, não o contrário.
    var hud = null;
    try { hud = stage.querySelector('.pl-top'); } catch (e) { hud = null; }
    if (hud && hud.parentNode === stage) stage.insertBefore(layer, hud);
    else stage.appendChild(layer);

    captionEl = layer;
    return layer;
  }

  /* A barra de baixo cresce no celular (safe area, alvos maiores): o pé da
     legenda é medido nela em vez de ser um número fixo, com 14 px de sobra
     entre o texto e os controles.
     Em tela baixa (paisagem de celular) a pill de pular abertura divide a
     faixa vertical com a legenda: a legenda não sobe por cima dela (isso a
     jogava no meio da imagem), ela fica logo acima da barra e estreita para
     passar ao lado. */
  function stageProbeH() {
    try {
      var el = dom.video && dom.video.parentNode;
      var r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (r && r.height > 0) return r.height;
    } catch (e) { /* noop */ }
    return window.innerHeight || 0;
  }

  // A HUD (player-ui.js) avisa quando entra ou sai; sem isso a legenda ficaria
  // no lugar antigo até o próximo repaint de texto.
  try { window.LPPlaceCaptions = function () { placeCaptions(); }; } catch (e) { /* noop */ }

  try { window.LPApplyCaptionStyle = function () { applyCaptionStyle(); }; } catch (e) { /* noop */ }

  /* Reaplica o estilo (cor/fonte/sombra) e volta a medir a posição. Chamado pelo
     settings.js sempre que algo muda no modal. */
  function applyCaptionStyle() {
    var layer = ensureCaptions();
    if (!layer) return;
    var cfg = subsCfg();
    if (cfg) {
      layer.style.color = cfg.color || '#ffffff';
      if (cfg.font) layer.style.fontFamily = cfg.font;
      layer.style.textShadow = cfg.textShadow || 'none';
    }
    captionFontSaved = null;          // volta ao tamanho da config/tela
    layer.style.fontSize = captionFont();
    placeCaptions();
  }

  function placeCaptions() {
    if (!state.open) return;
    var layer = ensureCaptions();
    if (!layer || !dom.player) return;

    var bar = null;
    try { bar = dom.player.querySelector('.pl-bottom'); } catch (e) { bar = null; }
    var h = bar && bar.offsetHeight ? bar.offsetHeight : 0;

    // Folga até a barra: pequena de propósito — a legenda deve ficar colada
    // embaixo, na faixa onde os olhos já estão lendo o filme. A referência é a
    // borda VISÍVEL da barra, não o offsetHeight: a caixa dela inclui um
    // respiro que a tela não mostra e a legenda subia por causa dele.
    var gap = (stageProbeH() < 480) ? 2 : 4;
    var bottom = h + gap < 60 ? 60 : h + gap;

    // Uma passada pelas pills serve aos dois ajustes: quanto subir e quanto
    // estreitar. Sem pill na tela (ou sem DOM), nada muda.
    var pillTop = 0;
    var pillLeft = 0;
    try {
      var pills = dom.player.querySelectorAll('.seek-pill');
      for (var i = 0; i < pills.length; i++) {
        var r = pills[i].getBoundingClientRect();
        if (!r || !(r.height > 0)) continue;
        if (pillTop === 0 || r.top < pillTop) pillTop = r.top;
        if (r.left > 0 && (pillLeft === 0 || r.left < pillLeft)) pillLeft = r.left;
      }
    } catch (e) { /* noop */ }

    // O palco é a referência (não a janela): a legenda mora dentro dele.
    var stageH = 0;
    var stageLeft = 0;
    var stageW = 0;
    try {
      var stageEl = dom.video && dom.video.parentNode;
      var sr = stageEl && stageEl.getBoundingClientRect ? stageEl.getBoundingClientRect() : null;
      if (sr && sr.height > 0) {
        stageH = sr.height;
        stageLeft = sr.left;
        stageW = sr.width;
      }
    } catch (e) { /* noop */ }
    if (!stageH) stageH = window.innerHeight || 0;
    if (!stageW) stageW = window.innerWidth || 0;

    // Mede a partir do topo real da barra dentro do palco.
    if (bar && bar.getBoundingClientRect && sr) {
      var br = bar.getBoundingClientRect();
      var visible = Math.round(sr.bottom - br.top);
      if (visible > 0 && visible < stageH) bottom = Math.max(visible + gap, 60);
    }

    var maxWidth = '88%';

    // Com a HUD oculta não há barra para desviar: a legenda desce até quase a
    // borda (é o estado em que o filme é assistido). A HUD volta, ela sobe.
    var chromeIdle = false;
    try {
      chromeIdle = !!(dom.player.querySelector('.pl-stage.is-idle'));
    } catch (e) { chromeIdle = false; }
    if (chromeIdle) {
      // Paisagem no celular: 6 px deixava a legenda colada na borda (e o
      // próprio aparelho come a última linha).
      if (stageH > 0 && stageH < 480) bottom = 26;
      // Numa TV a legenda sobe para ~7,5 % da altura: no pé da tela, a 3 m de
      // distância, ela some no rodapé do aparelho.
      else if (stageW >= 1200 || stageH >= 700) bottom = Math.max(6, Math.round(stageH * 0.075));
      else bottom = 6;
    }

    var manual = subsCfg();
    if (manual && manual.bottomPct !== null && manual.bottomPct !== undefined && stageH > 0) {
      bottom = Math.round((stageH * Number(manual.bottomPct)) / 100);
    }

    if (pillTop > 0 && pillLeft > 0 && stageW > 0) {
      // Largura que faz a legenda caber AO LADO da pill: metade do espaço
      // livre à esquerda dela, dos dois lados do centro.
      var half = 2 * (pillLeft - 8 - (stageLeft + stageW / 2));
      var pct = Math.round((half / stageW) * 100);
      if (pct >= 50) {
        // Cabe ao lado: nada de subir. Estreitar e ficar baixo é melhor do que
        // subir para o meio do quadro para desviar do botão.
        maxWidth = (pct > 88 ? 88 : pct) + '%';
      } else if (stageH > 0 && !chromeIdle) {
        // Não cabe ao lado (retrato, pill larga e centrada): sobe o mínimo
        // para passar por cima dela, com teto de ~32% do palco. Só com a HUD
        // à mostra — oculta, a legenda já está abaixo da pill.
        var above = stageH - pillTop + 4;
        var cap = Math.round(stageH * 0.32);
        if (cap < bottom) cap = bottom;
        if (above > bottom) bottom = above > cap ? cap : above;
      }
    }

    if (h > 0) {
      // A altura medida já inclui o padding com safe-area: nada de somar duas.
      layer.style.bottom = bottom + 'px';
    } else {
      layer.style.bottom = 'calc(env(safe-area-inset-bottom, 0px) + 96px)';
    }
    layer.style.maxWidth = maxWidth;
    if (captionFontSaved === null) layer.style.fontSize = captionFont();

    // O botão central (que fica visível com o vídeo pausado) e a legenda dividem
    // a tela. A legenda já está no ponto mais baixo; se ainda assim encostar no
    // botão, ela encolhe até caber no espaço que sobra abaixo dele — sobrepor o
    // play nunca é aceitável.
    try {
      var big = dom.player.querySelector('.pl-big-play');
      var bigBox = big && big.getBoundingClientRect ? big.getBoundingClientRect() : null;
      var bigOn = bigBox && bigBox.width > 0 &&
        parseFloat(window.getComputedStyle(big).opacity) > 0.05;
      if (bigOn && sr) {
        var room = Math.round((sr.bottom - bottom) - bigBox.bottom - 8);
        var capH = Math.round(layer.getBoundingClientRect().height);
        if (room > 0 && capH > room) {
          var cur = parseFloat(window.getComputedStyle(layer).fontSize) || 20;
          var next = Math.max(13, Math.floor(cur * (room / capH)));
          if (next < cur) {
            captionFontSaved = cur;                 // tamanho natural, para voltar
            layer.style.fontSize = next + 'px';
          }
          // Ultimo recurso: se nem a 13 px couber, a camada para no limite do
          // botao — a legenda pode perder a ultima linha, nunca cobrir o play.
          var h2 = Math.round(layer.getBoundingClientRect().height);
          layer.style.maxHeight = h2 > room ? room + 'px' : '';
          layer.style.overflow = h2 > room ? 'hidden' : '';
        } else if (captionFontSaved !== null) {
          layer.style.fontSize = captionFont();     // sem colisão: tamanho natural
          layer.style.maxHeight = '';
          layer.style.overflow = '';
          captionFontSaved = null;
        }
      } else if (captionFontSaved !== null) {
        layer.style.fontSize = captionFont();
        layer.style.maxHeight = '';
        layer.style.overflow = '';
        captionFontSaved = null;
      }
    } catch (e) { /* noop */ }
  }

  /* O hls.js marca a rendition padrão como 'showing' e o navegador desenha a
     legenda nativa dele — que na TV do celular cai no rodapé e duplica o texto
     que já pintamos. Enquanto a nossa camada é a dona da legenda, todo
     TextTrack fica 'disabled'. */
  function silenceNativeCues() {
    var video = dom.video;
    if (!video) return;
    var tracks = video.textTracks || [];
    for (var i = 0; i < tracks.length; i++) {
      if (tracks[i] && tracks[i].mode !== 'disabled') {
        try { tracks[i].mode = 'disabled'; } catch (e) { /* noop */ }
      }
    }
  }

  function clearCaptions() {
    captionKey = '';
    var layer = captionEl;
    if (!layer) return;
    while (layer.firstChild) layer.removeChild(layer.firstChild);
    layer.hidden = true;
    layer.style.display = 'none';
  }

  /* As cues traduzidas chegam com <i>, <b>, <font …> e entidades. O texto entra
     no DOM por textContent, então as marcas saem antes e as entidades são
     desfeitas na mão — innerHTML com dado do fluxo está fora de questão. */
  function decodeCueEntities(text) {
    return String(text).replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z]+);/g, function (whole, body) {
      var low = body.toLowerCase();
      if (low.charAt(0) === '#') {
        var code = low.charAt(1) === 'x' ? parseInt(low.slice(2), 16) : parseInt(low.slice(1), 10);
        if (!isFinite(code) || code < 1 || code > 0x10ffff) return whole;
        try {
          if (String.fromCodePoint) return String.fromCodePoint(code);
          if (code <= 0xffff) return String.fromCharCode(code);
          return whole;
        } catch (e) { return whole; }
      }
      return Object.prototype.hasOwnProperty.call(CUE_ENTITIES, low) ? CUE_ENTITIES[low] : whole;
    });
  }

  function cleanCueText(raw) {
    var text = String(raw == null ? '' : raw);
    // Só tag de verdade ( "<" seguido de letra ): um "5 < 10" no meio da fala
    // não perde pedaço.
    text = text.replace(/<\/?[a-zA-Z][^>]*>/g, '');
    text = decodeCueEntities(text);
    text = text.replace(/\r\n?/g, '\n');

    var lines = text.split('\n');
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].replace(/[ \t\u00a0]+/g, ' ').replace(/^ +| +$/g, '');
      if (line) out.push(line);
    }
    return out.join('\n');
  }

  /* Uma <p> por bloco ativo; sem texto, o layer sai da tela. O texto pintado
     fica em captionKey para o relógio não reconstruir o DOM à toa. */
  function paintCaptionTexts(texts) {
    var layer = ensureCaptions();
    if (!layer) return;
    if (!texts || !texts.length) { clearCaptions(); return; }

    var key = texts.join('\u0001');
    if (key === captionKey && !layer.hidden) return;

    // A barra de baixo muda de altura com a tela (e o resize nem sempre
    // chega, ex.: rotação, barra do navegador): reposiciona a cada troca de
    // cue, antes de escrever no DOM.
    placeCaptions();
    silenceNativeCues();

    while (layer.firstChild) layer.removeChild(layer.firstChild);
    for (var j = 0; j < texts.length; j++) {
      var p = document.createElement('p');
      p.textContent = texts[j];
      p.style.margin = '0 0 4px';
      p.style.padding = '0';
      layer.appendChild(p);
    }
    if (layer.lastChild) layer.lastChild.style.marginBottom = '0';

    captionKey = key;
    layer.hidden = false;
    layer.style.display = 'block';
  }

  /* ------------------------------------------------ WebVTT sem TextTrack */

  /* "HH:MM:SS.mmm", "MM:SS.mmm" e a variante com vírgula (SRT). ffmpeg
     escreve o documento inteiro com tempos absolutos, então cada cue é
     comparado direto com video.currentTime. */
  function parseTimestamp(raw) {
    var s = String(raw == null ? '' : raw).trim().replace(',', '.');
    var m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2}(?:\.\d{1,3})?)$/.exec(s);
    if (!m) return NaN;
    var h = m[1] ? parseInt(m[1], 10) : 0;
    var min = parseInt(m[2], 10);
    var sec = parseFloat(m[3]);
    if (!isFinite(h) || !isFinite(min) || !isFinite(sec)) return NaN;
    return h * 3600 + min * 60 + sec;
  }

  function parseCueTiming(line) {
    var at = String(line || '').indexOf('-->');
    if (at < 0) return null;
    var start = parseTimestamp(String(line).slice(0, at));
    var rest = String(line).slice(at + 3).replace(/^\s+/, '').split(/\s+/)[0] || '';
    var end = parseTimestamp(rest);
    if (!isFinite(start) || !isFinite(end) || end <= start) return null;
    return [start, end];
  }

  /* Um parser WebVTT pequeno e determinístico: cabeçalho WEBVTT, blocos
     NOTE/STYLE/REGION ignorados, id de cue opcional, timing com settings
     opcionais e payload de várias linhas. O texto passa pelo mesmo limpador
     de antes (tags e entidades). */
  function parseVttDocument(text) {
    var cues = [];
    var lines = String(text == null ? '' : text)
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .split('\n');
    var i = 0;
    var blank = function (line) { return !String(line || '').replace(/\s/g, ''); };

    while (i < lines.length) {
      while (i < lines.length && blank(lines[i])) i++;
      if (i >= lines.length) break;

      var head = String(lines[i]).replace(/^\s+|\s+$/g, '');
      var upper = head.toUpperCase();
      if (upper.indexOf('WEBVTT') === 0 || upper.indexOf('NOTE') === 0 ||
          upper.indexOf('STYLE') === 0 || upper.indexOf('REGION') === 0) {
        while (i < lines.length && !blank(lines[i])) i++;
        continue;
      }

      var block = [];
      while (i < lines.length && !blank(lines[i])) {
        block.push(lines[i]);
        i++;
      }
      if (!block.length) continue;

      var ti = -1;
      for (var k = 0; k < block.length && k < 2; k++) {
        if (String(block[k]).indexOf('-->') >= 0) { ti = k; break; }
      }
      if (ti < 0) continue;
      var times = parseCueTiming(block[ti]);
      if (!times) continue;

      var payload = cleanCueText(block.slice(ti + 1).join('\n'));
      if (payload) cues.push({ start: times[0], end: times[1], text: payload });
    }

    cues.sort(function (a, b) {
      return (a.start - b.start) || (a.end - b.end);
    });
    return cues;
  }

  /* Pinta a partir do relógio do vídeo: sem TextTrack, sem cuechange, sem
     activeCues. Roda no timeupdate, num intervalo de 250 ms enquanto toca e
     na hora de cada busca. */
  function paintAtTime() {
    if (!state.open) return;
    var doc = state.subsDoc;
    if (!doc) return;                 // nenhuma faixa escolhida: layer já limpo
    if (!doc.cues || !doc.cues.length) { clearCaptions(); return; }

    var t = 0;
    try { t = Number(dom.video.currentTime) || 0; } catch (e) { t = 0; }

    var cues = doc.cues;
    var texts = [];
    for (var i = 0; i < cues.length; i++) {
      var cue = cues[i];
      if (cue.start > t) break;          // lista ordenada por início
      if (t >= cue.start && t < cue.end && cue.text) texts.push(cue.text);
    }
    paintCaptionTexts(texts);
  }

  function startSubsClock() {
    if (state.subsTimer) return;
    var paused = true;
    try { paused = dom.video.paused; } catch (e) { paused = true; }
    if (paused) return;                  // pausado: só o seek/timeupdate pinta
    state.subsTimer = window.setInterval(paintAtTime, SUBS_TICK_MS);
  }

  function stopSubsClock() {
    if (state.subsTimer) window.clearInterval(state.subsTimer);
    state.subsTimer = null;
  }

  function releaseSubsDoc() {
    state.subsGen++;
    stopSubsClock();
    if (state.subsRetry) { window.clearTimeout(state.subsRetry); state.subsRetry = null; }
    state.subsRetryCount = 0;
    if (state.subsAbort) {
      try { state.subsAbort.abort(); } catch (e) { /* noop */ }
      state.subsAbort = null;
    }
    state.subsDoc = null;
  }

  function stopCaptions() {
    releaseSubsDoc();
    clearCaptions();
  }

  /* Troca de faixa: os cues antigos saem da tela imediatamente, o fetch e o
     relógio antigos morrem, e só então a nova faixa é buscada. */
  function applySubtitleChoice(id, token) {
    if (token !== state.token || !state.open) return;
    id = String(id);
    var track = findTrackById(id);
    state.subsChoice = id;
    state.subsChoiceKey = track ? subsKey(track) : (id === '-1' ? '-1' : null);
    clearCaptions();
    releaseSubsDoc();
    if (id === '-1' || !track) return;
    loadSubtitleDoc(id, token, false);
  }

  function scheduleSubsRetry(id, token, gen, delay) {
    if (token !== state.token || !state.open) return;
    state.subsRetryCount = (state.subsRetryCount || 0) + 1;
    // ~80 s de tentativas: o ffmpeg extrai a faixa enquanto o vídeo já toca.
    if (state.subsRetryCount > 40) { state.subsDoc = null; clearCaptions(); return; }
    var wait = isFinite(delay) && delay > 0 ? delay : 2000;
    state.subsRetry = window.setTimeout(function () {
      state.subsRetry = null;
      if (token !== state.token || gen !== state.subsGen || !state.open) return;
      loadSubtitleDoc(id, token, true);
    }, wait);
  }

  /* O documento é buscado uma vez por faixa e fica em subsCache até o
     arquivo mudar. Qualquer fetch que chegue atrasado é descartado pelo par
     token/geração — nunca pinta num player fechado. */
  function loadSubtitleDoc(id, token, isRetry) {
    if (!state.open || token !== state.token) return;
    var gen = ++state.subsGen;
    stopSubsClock();
    if (state.subsAbort) {
      try { state.subsAbort.abort(); } catch (e) { /* noop */ }
      state.subsAbort = null;
    }
    if (!isRetry) state.subsRetryCount = 0;

    var cached = state.subsCache[id];
    if (cached) {
      state.subsDoc = { id: id, cues: cached };
      paintAtTime();
      startSubsClock();
      return;
    }

    state.subsDoc = null;
    var ac = null;
    try {
      if (typeof window.AbortController === 'function') ac = new window.AbortController();
    } catch (e) { ac = null; }
    state.subsAbort = ac;

    var opts = { cache: 'no-store' };
    if (ac) opts.signal = ac.signal;

    fetch(subsDocUrl(id), opts)
      .then(function (res) {
        if (res.status === 503) {
          var ra = parseInt(res.headers.get('Retry-After'), 10);
          throw { retryAfter: isFinite(ra) && ra > 0 ? ra * 1000 : 2000 };
        }
        if (!res.ok) throw new Error('status ' + res.status);
        return res.text();
      })
      .then(function (text) {
        if (token !== state.token || gen !== state.subsGen || !state.open) return;
        var cues = parseVttDocument(text);
        state.subsCache[id] = cues;
        state.subsDoc = { id: id, cues: cues };
        paintAtTime();
        startSubsClock();
      })
      .catch(function (err) {
        if (token !== state.token || gen !== state.subsGen || !state.open) return;
        if (err && err.retryAfter) {
          scheduleSubsRetry(id, token, gen, err.retryAfter);
          return;
        }
        state.subsDoc = null;
        clearCaptions();
      });
  }

  function loadPlayer() {
    if (!state.open) return;
    state.token++;
    var token = state.token;

    clearRetryTimer();
    clearHint();
    destroyHls();
    stopCaptions();       // a faixa antiga morre junto com a abertura anterior
    state.retries = 0;
    state.resumeAt = 0;
    try {
      var saved = savedPosition(posHash(), state.open.index);
      if (saved > 0) state.resumeAt = saved;
    } catch (e) { state.resumeAt = 0; }
    state.subsChoice = null;
    state.subsChoiceKey = null;
    state.subsTracks = [];
    state.subsCache = {};
    state.fallback = false;

    try { dom.video.pause(); } catch (e) { /* noop */ }
    dom.video.removeAttribute('src');
    try { dom.video.load(); } catch (e) { /* noop */ }

    // `&translate=1` liga a tradução antes da lista: assim a rendition PT-BR
    // já aparece e vira a faixa escolhida. A lista de legendas não depende do
    // hls.js — o endpoint lê o container inteiro, então o menu já pode ser
    // montado antes do primeiro fragmento.
    if (REPORT) REPORT.reset();
    if (isLocalOpen()) loadLocalDuration(token);
    startTranslation(token);
    loadSubtitleTracks(token);

    // HLS is the only playback mode; startHls degrades to the direct stream
    // by itself when the browser cannot play HLS at all.
    startHls(token);
  }

  function startHls(token) {
    var Hls = window.Hls;
    if (!Hls || typeof Hls.isSupported !== 'function' || !Hls.isSupported()) {
      state.fallback = true;
      setNotice('HLS não é suportado neste navegador — usando o fluxo direto.');
      startDirect(token);
      return;
    }

    var url = isLocalOpen()
      ? withToken('/hls/local/' + encodeURIComponent(state.open.local) + '/master.m3u8')
      : withToken('/hls/' + hashUrl(state.open.hash) + '/' +
        state.open.index + '/master.m3u8');
    var hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      // Com PLAYER_TOKEN cada playlist e cada segmento precisa carregar o token
      // também: o hls.js resolve as URIs do master e perde a query.
      xhrSetup: function (xhr, xhrUrl) {
        if (PLAYER_TOKEN) xhr.open('GET', withToken(xhrUrl), true);
      },
      // A legenda é desenhada por nós a partir de video.currentTime: o hls.js
      // não deve pedir nem mostrar a rendition nativa por conta própria.
      subtitleDisplay: false,
      // Always start at the beginning of the file: the playlist is a growing
      // EVENT list, so hls.js would otherwise start at the live edge. A retry
      // after a fatal error resumes where the viewer was instead of rewinding.
      // startPosition pode ser > 0: retomada do episódio (ou de um retry).
      startPosition: state.resumeAt > 0 ? state.resumeAt : 0,
      backBufferLength: 30,
      manifestLoadingTimeOut: 20000,
      fragLoadingTimeOut: 30000
    });
    state.hls = hls;

    hls.on(Hls.Events.ERROR, function (_evt, data) {
      if (token !== state.token) return;
      if (!data || !data.fatal) return;
      // A broken subtitle rendition must never take the video down: hls.js
      // retries those on its own and the track shows up once the remuxer
      // writes its first subtitle segment.
      if (String(data.details || '').toLowerCase().indexOf('subtitle') >= 0) return;
      scheduleRetry(token);
    });

    hls.on(Hls.Events.MANIFEST_PARSED, function (_evt, _data) {
      if (token !== state.token) return;
      clearHint();
      tryPlay();
    });

    hls.on(Hls.Events.FRAG_LOADED, function () {
      if (token !== state.token) return;
      clearHint();
    });

    hls.loadSource(url);
    hls.attachMedia(dom.video);
    tryPlay();
  }

  function scheduleRetry(token) {
    if (token !== state.token) return;

    if (state.retries >= MAX_RETRIES) {
      clearHint();
      setHint('não foi possível carregar o vídeo. toque em "Tentar de novo".');
      return;
    }

    // No hint here: a retry while the torrent still feeds the stream is normal.
    // The #pl-waiting overlay already says "Aguardando dados… X%" over the
    // picture, so #player-hint stays free for fatal errors.
    state.retries++;

    // Remember where the viewer was: the rebuilt player must not rewind.
    if (dom.video.currentTime > 0) state.resumeAt = dom.video.currentTime;

    clearRetryTimer();
    state.retryTimer = window.setTimeout(function () {
      if (token !== state.token) return;
      destroyHls();
      startHls(token);
    }, RETRY_MS);
  }

  function tryPlay() {
    if (!state.autoplay) return;   // deep link sem autoplay=1: espera o dedo
    var p = dom.video.play();
    if (p && typeof p.catch === 'function') {
      p.catch(function (err) {
        // Iframe sem gesto nem allow="autoplay": o navegador só libera mudo.
        // Toca mudo e devolve o som no primeiro toque/tecla — melhor que uma
        // tela parada num deep link que prometeu autoplay.
        if (!err || err.name !== 'NotAllowedError' || dom.video.muted) return;
        dom.video.muted = true;
        var again = dom.video.play();
        if (again && typeof again.catch === 'function') again.catch(function () { /* noop */ });
        try { window.addEventListener('pointerdown', unmuteOnce, { once: true }); } catch (e) { /* noop */ }
        try { window.addEventListener('keydown', unmuteOnce, { once: true }); } catch (e) { /* noop */ }
      });
    }
  }

  function unmuteOnce() {
    dom.video.muted = false;
    state.autoplay = true;
  }

  function startDirect(token) {
    if (token !== state.token || !state.open) return;
    // Um arquivo da biblioteca só é servido por HLS: não há /stream para ele.
    if (isLocalOpen()) {
      setHint('este navegador não reproduz HLS.');
      return;
    }
    state.fallback = true;
    dom.video.src = withToken('/stream/' + hashUrl(state.open.hash) + '/' + state.open.index);
    try { dom.video.load(); } catch (e) { /* noop */ }
    // A lista já veio do /subtitles: nada de TextTrack nativo nem de hls.js
    // neste caminho, a legenda continua sendo desenhada pelo relógio.
    tryPlay();
  }

  /* Buffering under load is normal while the torrent fills the cache: the card
     says it, so the player shows nothing (its own ring covers downloads). */

  function onPlayable() {
    if (!state.open) return;
    clearHint();
  }

  /* -------------------------------------------------------- mapa de peças */

  function wideEnough() {
    try {
      if (window.matchMedia) return window.matchMedia(WIDE_MQ).matches;
    } catch (e) { /* noop */ }
    return false;
  }

  function visibleCells() {
    return wideEnough() ? CELLS_WIDE : CELLS_SMALL;
  }

  /* Cells are always built at the wide count; CSS hides the tail on phones and
     paintPieces() buckets the bitfield over the visible count only. */
  function ensureCells(c) {
    if (!c || !c.map || c.cells.length === CELLS_WIDE) return;
    c.map.textContent = '';
    c.cells = [];
    for (var i = 0; i < CELLS_WIDE; i++) {
      var cell = el('div', 'cell');
      c.map.appendChild(cell);
      c.cells.push(cell);
    }
    paintPieces(c);
  }

  function needsPieces() {
    var hashes = Object.keys(cards);
    for (var i = 0; i < hashes.length; i++) {
      var c = cards[hashes[i]];
      if (c && !c.complete) return true;
    }
    return false;
  }

  function startPieces() {
    if (state.piecesTimer || state.open || !needsPieces()) return;
    tickPieces();
    state.piecesTimer = window.setInterval(tickPieces, PIECES_MS);
  }

  function stopPieces() {
    if (state.piecesTimer) window.clearInterval(state.piecesTimer);
    state.piecesTimer = null;
  }

  /* Single timer for the whole list. Paused on open (the player draws its own
     download ring) and resumed on close. */
  function syncPieces() {
    if (state.open || !needsPieces()) {
      stopPieces();
      return;
    }
    startPieces();
  }

  function tickPieces() {
    if (state.open) { stopPieces(); return; }
    var hashes = Object.keys(cards);
    for (var i = 0; i < hashes.length; i++) {
      var c = cards[hashes[i]];
      if (!c || c.complete) continue;
      fetchPieces(c);
    }
  }

  function decodeBitfield(b64, pieceCount) {
    var bits = new Uint8Array(pieceCount);
    if (!b64 || typeof atob !== 'function') return bits;
    var bin;
    try { bin = atob(b64); } catch (e) { return bits; }
    for (var i = 0; i < pieceCount; i++) {
      var byteIndex = i >> 3;
      if (byteIndex >= bin.length) break;
      var byte = bin.charCodeAt(byteIndex);
      bits[i] = (byte >> (7 - (i & 7))) & 1;
    }
    return bits;
  }

  function fetchPieces(c) {
    if (!c || c.piecesInflight || !c.hash) return;
    var hash = c.hash;
    c.piecesInflight = true;
    c.piecesTried = true;
    fetch('/api/torrents/' + hashUrl(hash) + '/pieces', {
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    })
      .then(function (res) {
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json();
      })
      .then(function (data) {
        if (cards[hash] !== c) return;   // card was rebuilt or removed meanwhile
        var count = data && typeof data.pieceCount === 'number' ? data.pieceCount : 0;
        if (count <= 0) return;
        c.pieceCount = count;
        c.bits = decodeBitfield(data.bitfield, count);
        paintPieces(c);
      })
      .catch(function () { /* mapa é acessório: falha silenciosa */ })
      .then(function () { c.piecesInflight = false; });
  }

  function paintPieces(c) {
    if (!c || !c.bits || !c.pieceCount || !c.cells.length) return;
    var cells = c.cells;
    var bits = c.bits;
    var pieceCount = c.pieceCount;
    var n = visibleCells();
    if (n > cells.length) n = cells.length;
    var done = 0;
    var i, p;

    for (i = 0; i < pieceCount; i++) if (bits[i]) done++;

    for (i = 0; i < cells.length; i++) {
      var on = false;
      if (i < n) {
        var start = Math.floor((i * pieceCount) / n);
        var end = Math.floor(((i + 1) * pieceCount) / n);
        if (start < pieceCount) {
          if (end <= start) end = start + 1;
          on = true;
          for (p = start; p < end && p < pieceCount; p++) {
            if (!bits[p]) { on = false; break; }
          }
        }
      }
      if (cells[i].classList.contains('on') !== on) cells[i].classList.toggle('on', on);
    }

    c.piecesLabel.textContent = done + ' de ' + pieceCount + ' peças';
  }

  function repaintPieces() {
    var hashes = Object.keys(cards);
    for (var i = 0; i < hashes.length; i++) paintPieces(cards[hashes[i]]);
  }

  /* --------------------------------------------------------------- boot */

  function init() {
    if (isTvBox()) {
      state.view = 'tv';
    } else {
      try {
        var saved = window.localStorage.getItem('tp.view');
        if (saved === 'list' || saved === 'grid' || saved === 'tv') state.view = saved;
      } catch (e) { /* noop */ }
    }
    applyView();
    if (dom.viewGrid) dom.viewGrid.addEventListener('click', function () { setView('grid'); });
    if (dom.viewList) dom.viewList.addEventListener('click', function () { setView('list'); });
    if (dom.viewTv) dom.viewTv.addEventListener('click', function () { setView('tv'); });

    dom.form.addEventListener('submit', onSubmit);

    dom.retry.addEventListener('click', function () {
      if (!state.open) return;
      state.retries = 0;
      loadPlayer();
    });

    // Embutido o botão "Fechar" não tem efeito (quem fecha é o modal do
    // tracker), então ele não aparece — nem por teclado, nem por CSS.
    if (isEmbedded()) {
      document.body.classList.add('pl-embedded');
      if (dom.playerClose) dom.playerClose.hidden = true;
    } else {
      dom.playerClose.addEventListener('click', closePlayer);
    }

    dom.subsSelect.addEventListener('change', function () {
      var id = String(dom.subsSelect.value || '');
      if (!id) return;
      applySubtitleChoice(id, state.token);
    });

    // A legenda é desenhada por nós a partir de video.currentTime: busca,
    // retomada e o relógio do vídeo passam pelo mesmo repaint, então um cue
    // nunca fica preso na tela.
    dom.video.addEventListener('seeking', paintAtTime);
    dom.video.addEventListener('seeked', paintAtTime);
    dom.video.addEventListener('timeupdate', paintAtTime);
    dom.video.addEventListener('play', startSubsClock);
    dom.video.addEventListener('playing', startSubsClock);
    dom.video.addEventListener('pause', stopSubsClock);
    dom.video.addEventListener('ended', stopSubsClock);

    // Retomada: grava a cada 5 s, no pause, ao fechar a página e some quando o
    // episódio chega ao fim.
    var lastSaveAt = 0;
    dom.video.addEventListener('timeupdate', function () {
      var now = Date.now();
      if (now - lastSaveAt < SAVE_EVERY_MS) return;
      lastSaveAt = now;
      savePosition();
    });
    dom.video.addEventListener('pause', savePosition);
    dom.video.addEventListener('ended', function () {
      if (state.open) clearPosition(posHash(), state.open.index);
    });
    window.addEventListener('pagehide', savePosition);
    window.addEventListener('beforeunload', savePosition);

    // Progresso para o stack (`&report=`): a cada 15 s de reprodução e no
    // pause/ended/pagehide, com o retrato do instante. Falha é silenciosa.
    dom.video.addEventListener('timeupdate', reportTick);
    dom.video.addEventListener('pause', reportCheckpoint);
    dom.video.addEventListener('ended', reportCheckpoint);
    window.addEventListener('pagehide', reportCheckpoint);

    // A barra de baixo muda de altura com a orientação e com a largura.
    window.addEventListener('resize', placeCaptions);
    window.addEventListener('orientationchange', placeCaptions);

    dom.video.addEventListener('playing', onPlayable);
    dom.video.addEventListener('canplay', onPlayable);

    // Relógio do overlay de espera: `waiting`/`stalled` só adiantam a leitura de
    // 1 s (o `stalled` do Chrome chega depois de ~3 s parado, tarde demais), e
    // `playing`/`seeking`/troca de mídia devolvem os 4 s inteiros.
    dom.video.addEventListener('waiting', tickWaiting);
    dom.video.addEventListener('stalled', tickWaiting);
    dom.video.addEventListener('playing', resetWaitingClock);
    dom.video.addEventListener('seeking', resetWaitingClock);
    dom.video.addEventListener('loadedmetadata', resetWaitingClock);
    dom.video.addEventListener('error', function () {
      if (!state.open || !state.fallback) return;
      var err = dom.video.error;
      var code = err && typeof err.code === 'number' ? err.code : 0;
      // 3 = decode failure, 4 = source not supported. Those are fatal; a plain
      // network stumble is retried by the browser and must not cover the video.
      if (code === 3 || code === 4) setHint('erro ao carregar o stream.');
    });

    // Arquivo da biblioteca (?local=…): abre já, sem esperar /api/torrents, e a
    // página fica só com o player — o formulário de magnet e a estante de
    // torrents não aparecem.
    if (DEEP.local) openLocalPlayer(DEEP.local, DEEP.autoplay);

    startPolling();

    // Crossing the 560px breakpoint changes how many cells are visible, so the
    // bitfield has to be bucketed again over the new count.
    if (window.matchMedia) {
      try {
        var mq = window.matchMedia(WIDE_MQ);
        if (mq.addEventListener) mq.addEventListener('change', repaintPieces);
        else if (mq.addListener) mq.addListener(repaintPieces);
      } catch (e) { /* noop */ }
    }

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        stopPolling();
        stopPieces();
      } else {
        startPolling();
        syncPieces();
      }
    });
  }

  /* The hook lives on the window for the whole page life, whatever the DOM
     state is: a missing element never prevents it from being defined. */
  /* Superfície da estante: quem navega por setas (tv.js) não conhece o DOM
     interno dos cartões, só a lista e o play. */
  window.LPHome = {
    list: function () { return (state.order || []).slice(); },
    count: function () { return (state.order || []).length; },
    card: function (hash) { var c = cards[hash]; return c ? c.root : null; },
    play: function (hash) { if (cards[hash]) playCard(cards[hash]); },
    ready: function () { return !!window.LP; }
  };

  window.LP = {
    subtitle: function () {
      return state.subsDoc && state.subsDoc.id !== undefined && state.subsDoc.id !== null
        ? String(state.subsDoc.id) : '';
    },
    /* OK no botão de legenda: original ↔ PT-BR. '' quando o par não existe
       (o player-ui então abre o menu, como sempre). */
    toggleSubtitle: function () { return toggleSubtitle(); },
    subtitleTracks: function () { return (state.subsTracks || []).slice(); },
    current: function () { return currentFile(); },
    next: function () { return nextFile(); },
    open: function (hash, index, name) {
      if (!hash) return;
      var idx = parseInt(index, 10);
      if (!isNaN(idx)) index = idx;
      var file = findFile(hash, index);
      var label = name || (file && file.name) || ('arquivo ' + index);
      if (!file) file = { index: index, name: label };
      state.fromLink = false;   // chamada da própria UI (menu/HUD), não de um link externo
      openPlayer(hash, file, String(label));
    },
    close: function () {
      if (state.open) closePlayer();
    },
    on: function (event, cb) {
      if (typeof cb !== 'function' || !listeners[event]) return function () {};
      listeners[event].push(cb);
      return function () {
        var i = listeners[event].indexOf(cb);
        if (i >= 0) listeners[event].splice(i, 1);
      };
    }
  };

  init();
})();
