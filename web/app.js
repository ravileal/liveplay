/* torrent-play-poc — front sem build, sem framework.
   Todo texto vindo do servidor entra no DOM via textContent/createElement;
   nada de innerHTML com dados da API. */
(function () {
  'use strict';

  var POLL_MS = 1500;          // /api/torrents
  var PIECES_MS = 2000;        // /api/torrents/{hash}/pieces
  var CELL_COUNT = 200;        // mapa de peças
  var RETRY_MS = 2000;         // retry do hls.js
  var MAX_RETRIES = 60;
  var MIN_VIDEO_BYTES = 5 * 1024 * 1024;
  var VIDEO_EXT = { mkv: 1, mp4: 1, avi: 1, webm: 1, ts: 1, m4v: 1 };
  var BUFFERING = 'aguardando dados do torrent…';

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
    player: $('player'),
    playerTitle: $('player-title'),
    playerClose: $('player-close'),
    modeHls: $('mode-hls'),
    modeDirect: $('mode-direct'),
    video: $('video'),
    hint: $('player-hint'),
    subsSelect: $('subs-select'),
    retry: $('player-retry'),
    bufferMap: $('buffer-map'),
    bufferLabel: $('buffer-label')
  };

  var state = {
    timer: null,
    inflight: false,
    online: true,
    open: null,       // {hash, index, name}
    mode: 'hls',
    token: 0,         // invalida callbacks de reprodução antigos
    hls: null,
    retries: 0,
    retryTimer: null,
    resumeAt: 0,      // posição a retomar depois de um retry fatal
    subsChoice: null, // faixa escolhida à mão; sobrevive a SUBTITLE_TRACKS_UPDATED
    piecesTimer: null,
    cells: [],
    hint: '',
    notice: ''
  };

  var cards = {};     // hash -> refs do card

  var hlsSupported = !!(window.Hls && typeof window.Hls.isSupported === 'function' && window.Hls.isSupported());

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
        renderTorrents(list);
        setOffline(false);
      })
      .catch(function () {
        setOffline(true);
      })
      .then(function () {
        state.inflight = false;
      });
  }

  /* ---------------------------------------------------------- lista/cards */

  function renderTorrents(list) {
    var seen = {};
    var i;

    for (i = 0; i < list.length; i++) {
      var t = list[i] || {};
      var hash = t.hash || t.hashString || '';
      if (!hash) continue;
      seen[hash] = true;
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

    dom.empty.hidden = list.length > 0;
    dom.count.textContent = list.length === 1 ? '1 torrent' : list.length + ' torrents';
  }

  function buildCard(hash) {
    var root = el('article', 'card torrent');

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
    var pctEl = el('span', 't-pct');
    var metaRight = el('span', 't-meta-right');
    var seqEl = el('span', 'tag t-seq');
    seqEl.textContent = 'sequencial';
    seqEl.title = 'peças baixadas em ordem, do começo para o fim';
    seqEl.hidden = true;
    var sizeEl = el('span', 'muted small');
    metaRight.appendChild(seqEl);
    metaRight.appendChild(sizeEl);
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

    root.appendChild(head);
    root.appendChild(bar);
    root.appendChild(meta);
    root.appendChild(stats);
    root.appendChild(details);

    var c = {
      hash: hash,
      root: root,
      name: name,
      toggle: btn,
      remove: removeBtn,
      error: null,
      removing: false,
      paused: false,
      fill: fill,
      pct: pctEl,
      seq: seqEl,
      size: sizeEl,
      down: downEl,
      up: upEl,
      peers: peersEl,
      eta: etaEl,
      summaryText: summaryText,
      body: body,
      rows: [],
      filesKey: '',
      open: false
    };

    details.addEventListener('toggle', function () { c.open = details.open; });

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
    c.name.textContent = t.name || c.hash;
    c.name.title = t.name || c.hash;

    c.paused = isPaused(t);
    c.toggle.textContent = c.paused ? 'Retomar' : 'Pausar';
    c.toggle.disabled = false;
    c.seq.hidden = !t.sequentialDownload;

    var pct = clampPct((typeof t.percentDone === 'number' ? t.percentDone : 0) * 100);
    c.fill.style.width = pct.toFixed(1) + '%';
    c.pct.textContent = pct.toFixed(1) + '%';

    var total = typeof t.sizeWhenDone === 'number' ? t.sizeWhenDone : 0;
    var left = typeof t.leftUntilDone === 'number' ? t.leftUntilDone : 0;
    c.size.textContent = total ? fmtSize(Math.max(0, total - left)) + ' de ' + fmtSize(total) : '—';

    c.down.textContent = fmtRate(t.rateDownload);
    c.up.textContent = fmtRate(t.rateUpload);
    c.peers.textContent = typeof t.peersConnected === 'number' ? String(t.peersConnected) : '—';
    c.eta.textContent = fmtEta(t.eta);

    var files = Array.isArray(t.files) ? t.files : [];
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
      .then(function () {
        dom.input.value = '';
        setOffline(false);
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

  function renderHint() {
    var msg = state.hint || state.notice || '';
    dom.hint.textContent = msg;
    dom.hint.hidden = !msg;
  }

  function setHint(msg) { state.hint = msg || ''; renderHint(); }
  function setNotice(msg) { state.notice = msg || ''; renderHint(); }
  function clearHint() { state.hint = ''; renderHint(); }

  function setModeButtons() {
    var hls = state.mode === 'hls';
    dom.modeHls.classList.toggle('is-active', hls);
    dom.modeDirect.classList.toggle('is-active', !hls);
    dom.modeHls.setAttribute('aria-pressed', hls ? 'true' : 'false');
    dom.modeDirect.setAttribute('aria-pressed', hls ? 'false' : 'true');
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

  function openPlayer(hash, file, name) {
    state.open = { hash: hash, index: file.index, name: name };
    state.notice = '';
    state.hint = '';

    dom.playerTitle.textContent = name;
    dom.playerTitle.title = name;
    dom.player.hidden = false;

    state.mode = hlsSupported ? 'hls' : 'direct';
    setModeButtons();
    if (!hlsSupported) {
      setNotice('HLS não é suportado neste navegador — usando o modo direto.');
    }

    startBufferMap(true);
    loadPlayer();

    if (dom.player.scrollIntoView) {
      try { dom.player.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* noop */ }
    }
  }

  function closePlayer() {
    state.token++;
    state.open = null;
    clearRetryTimer();
    destroyHls();
    stopBufferMap();
    clearHint();
    state.notice = '';
    state.hint = '';
    try { dom.video.pause(); } catch (e) { /* noop */ }
    dom.video.removeAttribute('src');
    try { dom.video.load(); } catch (e) { /* noop */ }
    dom.player.hidden = true;
    dom.playerTitle.textContent = '—';
    dom.bufferLabel.textContent = '';
    resetSubtitleSelect();
  }

  function resetSubtitleSelect() {
    dom.subsSelect.textContent = '';
    dom.subsSelect.hidden = true;
  }

  function pickDefaultSubtitle(tracks) {
    var i;
    for (i = 0; i < tracks.length; i++) {
      var lang = String(tracks[i] && tracks[i].lang || '').toLowerCase();
      var name = String(tracks[i] && tracks[i].name || '').toLowerCase();
      if (lang.indexOf('pt') === 0 || name.indexOf('portug') >= 0) return i;
    }
    return 0;
  }

  function renderSubtitleTracks(hls, token) {
    if (!hls || token !== state.token) return;
    var tracks = hls.subtitleTracks || [];
    dom.subsSelect.textContent = '';
    if (!tracks.length) {
      dom.subsSelect.hidden = true;
      return;
    }
    var off = document.createElement('option');
    off.value = '-1';
    off.textContent = 'Desligada';
    dom.subsSelect.appendChild(off);
    for (var i = 0; i < tracks.length; i++) {
      var track = tracks[i] || {};
      var opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = track.name || track.lang || ('Faixa ' + (i + 1));
      dom.subsSelect.appendChild(opt);
    }
    var chosen = (typeof state.subsChoice === 'number' && state.subsChoice < tracks.length)
      ? state.subsChoice
      : pickDefaultSubtitle(tracks);
    hls.subtitleTrack = chosen;
    hls.subtitleDisplay = true;
    dom.subsSelect.value = String(chosen);
    dom.subsSelect.hidden = false;
  }

  function nativeSubtitleTracks() {
    var all = dom.video.textTracks || [];
    var usable = [];
    for (var i = 0; i < all.length; i++) {
      var t = all[i];
      if (t && (t.kind === 'subtitles' || t.kind === 'captions')) usable.push(t);
    }
    return usable;
  }

  function applyNativeSubtitleTrack(n) {
    var usable = nativeSubtitleTracks();
    for (var i = 0; i < usable.length; i++) {
      usable[i].mode = (i === n) ? 'showing' : 'disabled';
    }
  }

  function renderNativeSubtitleTracks() {
    var usable = nativeSubtitleTracks();
    dom.subsSelect.textContent = '';
    if (!usable.length) {
      dom.subsSelect.hidden = true;
      return;
    }
    var off = document.createElement('option');
    off.value = '-1';
    off.textContent = 'Desligada';
    dom.subsSelect.appendChild(off);
    for (var i = 0; i < usable.length; i++) {
      var t = usable[i];
      var opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = t.label || t.language || ('Faixa ' + (i + 1));
      dom.subsSelect.appendChild(opt);
    }
    var meta = [];
    for (i = 0; i < usable.length; i++) {
      meta.push({ lang: usable[i].language, name: usable[i].label });
    }
    var chosen = pickDefaultSubtitle(meta);
    applyNativeSubtitleTrack(chosen);
    dom.subsSelect.value = String(chosen);
    dom.subsSelect.hidden = false;
  }

  function loadPlayer() {
    if (!state.open) return;
    state.token++;
    var token = state.token;

    clearRetryTimer();
    clearHint();
    destroyHls();
    state.retries = 0;
    state.resumeAt = 0;
    state.subsChoice = null;

    try { dom.video.pause(); } catch (e) { /* noop */ }
    dom.video.removeAttribute('src');
    try { dom.video.load(); } catch (e) { /* noop */ }

    if (state.mode === 'hls' && hlsSupported) {
      startHls(token);
    } else {
      startDirect(token);
    }
  }

  function startHls(token) {
    var Hls = window.Hls;
    if (!Hls || typeof Hls.isSupported !== 'function' || !Hls.isSupported()) {
      state.mode = 'direct';
      setModeButtons();
      setNotice('HLS não é suportado neste navegador — usando o modo direto.');
      startDirect(token);
      return;
    }

    var url = '/hls/' + hashUrl(state.open.hash) + '/' + state.open.index + '/master.m3u8';
    var hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      // Always start at the beginning of the file: the playlist is a growing
      // EVENT list, so hls.js would otherwise start at the live edge. A retry
      // after a fatal error resumes where the viewer was instead of rewinding.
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

    hls.on(Hls.Events.MANIFEST_PARSED, function () {
      if (token !== state.token) return;
      renderSubtitleTracks(hls, token);
      clearHint();
      tryPlay();
    });

    hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, function () {
      if (token !== state.token) return;
      renderSubtitleTracks(hls, token);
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

    state.retries++;
    setHint(BUFFERING);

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
    var p = dom.video.play();
    if (p && typeof p.catch === 'function') {
      p.catch(function () { /* autoplay pode ser bloqueado */ });
    }
  }

  function startDirect(token) {
    if (token !== state.token || !state.open) return;
    resetSubtitleSelect();
    dom.video.src = '/stream/' + hashUrl(state.open.hash) + '/' + state.open.index;
    try { dom.video.load(); } catch (e) { /* noop */ }
    dom.video.addEventListener('loadedmetadata', function () {
      if (token !== state.token) return;
      try { renderNativeSubtitleTracks(); } catch (e) { /* noop */ }
    }, { once: true });
    tryPlay();
  }

  function onBuffering() {
    if (!state.open) return;
    if (state.mode !== 'direct') return;
    setHint(BUFFERING);
  }

  function onPlayable() {
    if (!state.open) return;
    clearHint();
  }

  /* -------------------------------------------------------- mapa de peças */

  function buildCells() {
    dom.bufferMap.textContent = '';
    state.cells = [];
    for (var i = 0; i < CELL_COUNT; i++) {
      var cell = el('div', 'cell');
      dom.bufferMap.appendChild(cell);
      state.cells.push(cell);
    }
  }

  function startBufferMap(rebuild) {
    stopBufferMap();
    if (!state.open) return;
    if (rebuild || state.cells.length !== CELL_COUNT) buildCells();
    fetchPieces();
    state.piecesTimer = window.setInterval(fetchPieces, PIECES_MS);
  }

  function stopBufferMap() {
    if (state.piecesTimer) window.clearInterval(state.piecesTimer);
    state.piecesTimer = null;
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

  function fetchPieces() {
    if (!state.open) return;
    var hash = state.open.hash;
    fetch('/api/torrents/' + hashUrl(hash) + '/pieces', {
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    })
      .then(function (res) {
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json();
      })
      .then(function (data) {
        if (!state.open || state.open.hash !== hash) return;
        var count = data && typeof data.pieceCount === 'number' ? data.pieceCount : 0;
        if (count <= 0) return;
        paintPieces(decodeBitfield(data.bitfield, count), count);
      })
      .catch(function () { /* mapa é acessório: falha silenciosa */ });
  }

  function paintPieces(bits, pieceCount) {
    var cells = state.cells;
    var n = cells.length;
    var done = 0;

    for (var i = 0; i < pieceCount; i++) if (bits[i]) done++;

    for (var c = 0; c < n; c++) {
      var start = Math.floor((c * pieceCount) / n);
      var end = Math.floor(((c + 1) * pieceCount) / n);
      var full = false;
      if (start < pieceCount) {
        if (end <= start) end = start + 1;
        full = true;
        for (var p = start; p < end; p++) {
          if (!bits[p]) { full = false; break; }
        }
      }
      var cell = cells[c];
      if (cell.classList.contains('on') !== full) cell.classList.toggle('on', full);
    }

    dom.bufferLabel.textContent = done + ' de ' + pieceCount + ' peças';
  }

  /* --------------------------------------------------------------- boot */

  function init() {
    if (!hlsSupported) {
      dom.modeHls.disabled = true;
      dom.modeHls.title = 'HLS indisponível neste navegador';
    }

    dom.form.addEventListener('submit', onSubmit);

    dom.modeHls.addEventListener('click', function () {
      if (!hlsSupported) return;
      state.mode = 'hls';
      setModeButtons();
      loadPlayer();
    });

    dom.modeDirect.addEventListener('click', function () {
      state.mode = 'direct';
      setModeButtons();
      loadPlayer();
    });

    dom.retry.addEventListener('click', function () {
      if (!state.open) return;
      state.retries = 0;
      loadPlayer();
    });

    dom.playerClose.addEventListener('click', closePlayer);

    dom.subsSelect.addEventListener('change', function () {
      var n = parseInt(dom.subsSelect.value, 10);
      if (isNaN(n)) return;
      state.subsChoice = n;
      if (state.hls) {
        state.hls.subtitleTrack = n;
        state.hls.subtitleDisplay = n >= 0;
        return;
      }
      if (state.mode === 'direct') {
        try { applyNativeSubtitleTrack(n); } catch (e) { /* noop */ }
      }
    });

    dom.video.addEventListener('stalled', onBuffering);
    dom.video.addEventListener('waiting', onBuffering);
    dom.video.addEventListener('playing', onPlayable);
    dom.video.addEventListener('canplay', onPlayable);
    dom.video.addEventListener('error', function () {
      if (!state.open) return;
      if (state.mode === 'direct') setHint(BUFFERING);
    });

    setModeButtons();
    startPolling();

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        stopPolling();
        stopBufferMap();
      } else {
        startPolling();
        if (state.open) startBufferMap(false);
      }
    });
  }

  init();
})();
