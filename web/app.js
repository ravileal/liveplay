/* torrent-play-poc — POC page: the magnet form, the torrent shelf and the
   player mount.

   The player itself is the package in packages/player-ui
   (@ravileal/liveplay-player): this page imports its bundle and mounts it into
   #player-host. Everything below the "player" section is the page's own job —
   who opens, where the progress report goes, what "close" means here. */

import { mount as mountPlayerLib } from '/static/liveplay/player-ui.js';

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

  /* Every page request carries the session token, exactly like the library
     does inside its own api(). No fetch patch: the host document keeps its
     fetch untouched. */
  function pageFetch(path, init) {
    return window.fetch(withToken(path), init || {});
  }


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
  var POLL_MS = 1500;          // /api/torrents
  var PIECES_MS = 3000;        // /api/torrents/<hash>/pieces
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
    host: null   // #player-host, resolvido no boot (o player vem da lib)
  };

  var state = {
    timer: null,
    inflight: false,
    online: true,
    open: null,       // the file the library is playing: {hash, index, name} or {local, name}
    order: [],        // torrent hashes in the order the server listed them
    view: 'grid',     // 'grid' = big thumbnail (default), 'list' = data sheet
    highlight: '',    // hash just added, to bring the card into view
    piecesTimer: null,     // piece map polling, one timer for the whole list
    torrents: [],          // last /api/torrents, used by the player overlay poll
    // This player session was born from a link (?hash= / ?local=) — that is how
    // the tracker opens the whole page. Picking a card on the list clears the
    // flag: closing it then goes back to the list.
    fromLink: !!(DEEP.hash || DEEP.local),
    deepDone: !DEEP.hash && !DEEP.local, // deep link already resolved
    deepAt: 0             // first /api/torrents of this load: the 30 s clock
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

  function savedPct(hash, index) {
    var pct = Number(readStore(pctKey(hash, index)));
    if (!isFinite(pct) || pct <= 0.005 || pct >= RESUME_END) return 0;
    return pct;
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
    return withToken('/thumb/' + hashUrl(hash) + '/' + index + '?t=' + at + '&w=' + POSTER_W);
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
    return pageFetch('/api/torrents', { cache: 'no-store', headers: { Accept: 'application/json' } })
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
    pageFetch('/api/torrents/' + hashUrl(c.hash) + path, {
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

    pageFetch('/api/torrents/' + hashUrl(c.hash), {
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

    pageFetch('/api/torrents', {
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

  /* ------------------------------------------------- retorno de progresso */

  /* The report belongs to ONE episode: the address came in the deep link. If
     the viewer switches files on the shelf, that progress must not be sent to
     the previous episode's endpoint. */
  function reportApplies() {
    if (!REPORT || !DEEP.report || !state.open) return false;
    if (DEEP.local) {
      return isLocalOpen() && String(state.open.local) === String(DEEP.local);
    }
    if (!DEEP.hash) return false;
    return String(state.open.hash || '').toLowerCase() === String(DEEP.hash).toLowerCase();
  }

  /* The library calls this every 15 s of playback and on pause/ended; the
     cadence and the body are report.js's job (CONTRACT.md > `&report=`). */
  function playerReport(payload) {
    if (!payload || !reportApplies()) return;
    REPORT.checkpoint(Number(payload.position) || 0, Number(payload.duration) || 0);
  }

  function isLocalOpen() {
    return !!(state.open && state.open.local);
  }

  /* Embutido num iframe (o player do anime-tracker)? Fechar de dentro do
     iframe não fecha o overlay de quem embute, então o botão "Fechar" não
     existe ali: o modal do tracker é quem fecha. */
  function isEmbedded() {
    try {
      return window.self !== window.top;
    } catch (e) {
      return true;   // origem cruzada: daqui não dá para saber, então é iframe
    }
  }

  /* Nome legível de um `<ref>` (base64url do caminho absoluto). Só para o
     título e para o estado da página: quem valida o caminho é o servidor. */
  function localLabel(ref) {
    var text = String(ref || '');
    var base = text.replace(/-/g, '+').replace(/_/g, '/');
    while (base.length % 4) base += '=';
    var path = '';
    try { path = window.atob(base); } catch (e) { path = ''; }
    if (!path) return 'arquivo local';
    try {
      var bytes = new Uint8Array(path.length);
      for (var i = 0; i < path.length; i++) bytes[i] = path.charCodeAt(i) & 0xff;
      if (typeof window.TextDecoder === 'function') {
        path = new window.TextDecoder('utf-8').decode(bytes);
      }
    } catch (e2) { /* fica o latin1: um nome torto não impede de assistir */ }
    var parts = String(path).split(/[\\\\/]/);
    return parts[parts.length - 1] || 'arquivo local';
  }

  /* --------------------------------------------------------------- player */

  var player = null;

  function playerHost() { return document.getElementById('player-host'); }

  /* Mount the library into the page. One player at a time: the previous one is
     destroyed first, which takes its DOM, its listeners and its timers away. */
  function mountPlayer(target, options) {
    var opts = options || {};
    var host = playerHost();
    if (!host) return;
    closePlayer();

    state.open = target.kind === 'local'
      ? { hash: '', index: 0, name: opts.title || localLabel(target.ref), local: String(target.ref) }
      : { hash: target.hash, index: target.index, name: opts.title || '' };

    host.hidden = false;
    document.body.classList.add('pl-open');
    if (target.kind === 'local') document.body.classList.add('pl-local');
    // Same family as pl-open/pl-local: the markers a stylesheet or a test can
    // read. Inside a frame the host's modal owns closing, so there is no X.
    document.body.classList.toggle('pl-embedded', isEmbedded());
    stopPieces();

    player = mountPlayerLib(host, {
      baseUrl: window.location.origin,
      token: PLAYER_TOKEN,
      target: target,
      title: opts.title || '',
      autoplay: opts.autoplay !== false,
      translate: !!DEEP.translate,
      // A TV remote has no pointer: no close/fullscreen buttons, and the
      // arrows walk the HUD instead of touching the volume. The shelf's own
      // "Controle" mode is the same ten-foot surface, so it mounts the same
      // player — otherwise testing the TV look on the desktop shows a player
      // the TV never has.
      tv: isTvBox() || state.view === 'tv',
      // The page's own resume keys: the cards read the fraction saved here.
      storagePrefix: 'tp.',
      // In an iframe the host's modal owns closing; standalone, the back
      // verdict of backnav.js decides (list -> close, link -> go back).
      onClose: isEmbedded() ? undefined : playerCloseRequest,
      onReport: playerReport
    });
    try { if (window.LPTv) window.LPTv.refresh(); } catch (e) { /* noop */ }
  }

  /* `autoplay` só é false no deep link sem autoplay=1: aí o vídeo carrega
     pausado e espera o dedo. Clique em cartão/arquivo continua dando play. */
  function openPlayer(hash, file, name, autoplay) {
    mountPlayer({ kind: 'torrent', hash: hash, index: file.index }, {
      title: name || String(file.name || ''),
      autoplay: autoplay !== false
    });
  }

  /* Arquivo da biblioteca (?local=<ref>): a mesma pipeline HLS do torrent, com
     o arquivo como fonte. Sem cartão, sem progresso de download. */
  function openLocalPlayer(ref, autoplay) {
    mountPlayer({ kind: 'local', ref: String(ref) }, {
      title: localLabel(ref),
      autoplay: autoplay !== false
    });
  }

  function closePlayer() {
    if (player) {
      try { player.destroy(); } catch (e) { /* noop */ }
      player = null;
    }
    var host = playerHost();
    if (host) host.hidden = true;
    document.body.classList.remove('pl-open', 'pl-local');
    state.open = null;
    // Back on the list: the piece maps resume for whatever is still missing.
    syncPieces();
    try { if (window.LPTv) window.LPTv.refresh(); } catch (e) { /* noop */ }
  }

  /* O botão voltar do controle (461) e o Esc, fora de um menu. Em página
     inteira aberta por link (o tracker na TV) "fechar" deixaria a tela preta de
     uma lista que não é a de origem: o veredito de backnav.js decide voltar para
     quem abriu, e só fecha quando a lista do liveplay é o que está atrás. */
  function playerCloseRequest() {
    if (isEmbedded()) return;
    var verdict = window.LPBackNav
      ? window.LPBackNav.run(window, { openedByLink: state.fromLink })
      : { action: 'close' };
    if (verdict && verdict.action === 'close') closePlayer();
  }

  /* Keys are the host's: the page routes them to the player and only acts on
     the ones the player says it did not use. This is the same contract a TV
     consumer uses (the remote never crosses an iframe, so whoever owns the
     screen owns the keys). */
  function routeKey(evt) {
    if (!player) return;
    var target = evt.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' ||
        target.isContentEditable)) return;
    if (player.handleKey(evt.key)) {
      evt.preventDefault();
      if (evt.stopPropagation) evt.stopPropagation();
    }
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

  function firstVideoFile(card) {
    if (!card || !card.files) return null;
    for (var i = 0; i < card.files.length; i++) {
      var f = card.files[i];
      if (f && typeof f.index === 'number' && isVideoFile(f)) return f;
    }
    return null;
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
    pageFetch('/api/torrents/' + hashUrl(hash) + '/pieces', {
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

    // O teclado é do host: só entra no player pelo handleKey().
    document.addEventListener('keydown', routeKey, true);

    // Arquivo da biblioteca (?local=…): abre já, sem esperar /api/torrents, e a
    // página fica só com o player — o formulário e a estante não aparecem.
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

  /* Superfície da estante: quem navega por setas (tv.js) não conhece o DOM
     interno dos cartões, só a lista e o play. */
  window.LPHome = {
    list: function () { return (state.order || []).slice(); },
    count: function () { return (state.order || []).length; },
    card: function (hash) { var c = cards[hash]; return c ? c.root : null; },
    play: function (hash) { if (cards[hash]) playCard(cards[hash]); },
    ready: function () { return true; }
  };

  init();
})();
