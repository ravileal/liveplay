/* Seek bar extras: chapter ticks, an image-only frame preview (hover and drag
   only), snap-to-chapter, skip-intro and next-episode pills, a
   download-progress ring around the centre play button and a Plex-style
   chapter strip. Presentation only; stream loading stays in app.js.

   Everything here is injected at runtime: this file never requires markup
   changes in index.html. It consumes window.LP defensively (the page may
   load this script before the player does) and degrades to a no-op when the
   player elements are absent. ES5 syntax only: this also runs on an LG TV
   browser. */
(function () {
  'use strict';

  var TORRENTS_MS = 2000;        // /api/torrents poll
  var PREVIEW_DELAY_MS = 150;    // hover/drag thumbnail debounce
  var PREVIEW_HIDE_MS = 600;     // preview lingers after the pointer is released
  var SNAP_RATIO = 0.025;        // snap window as a fraction of the duration...
  var SNAP_MIN_S = 5;            // ...clamped to this floor...
  var SNAP_MAX_S = 25;           // ...and this ceiling
  var SNAP_LOCK_MS = 1500;       // a corrected seek must not be corrected again
  var SNAP_TOLERANCE_S = 0.3;
  var SNAP_KEY_S = 2.5;          // ±10 s steps only snap when the mark is right there
  var SNAP_KEY_MS = 450;         // how long after a key/button press a seek counts as one
  var STRIP_REOPEN_MS = 400;     // wheel momentum must not reopen the strip
  var STRIP_EXIT_MS = 210;       // matches the CSS closing transition
  var STRIP_STAGGER_MS = 34;     // per-card entrance delay...
  var STRIP_STAGGER_MAX = 7;     // ...capped at seven steps (~240 ms)
  var STRIP_THUMB_BATCH = 2;     // thumbnails started per tick
  var STRIP_THUMB_GAP_MS = 90;
  var SWIPE_MIN_PX = 50;         // vertical travel that counts as a swipe
  var SWIPE_DOMINANCE = 1.4;     // |dy| must beat |dx| by this factor
  var SWIPE_COOLDOWN_MS = 300;   // one gesture, at most one toggle
  var SWIPE_TAP_GUARD_MS = 400;  // a swipe must not also land as a tap-to-play
  var LP_WAIT_MS = 5000;         // how long to wait for window.LP
  var LP_POLL_MS = 100;
  var RESOLVE_TRIES = 12;        // current() may lag the open event
  var RESOLVE_MS = 100;
  var COUNTDOWN_S = 10;
  var SUPPRESS_MS = 30000;
  var TAIL_S = 45;               // next-episode fallback window
  var RING_RADIUS = 54;          // circle r in the 120x120 viewBox
  var RING_CIRC = 2 * Math.PI * RING_RADIUS;
  var RING_MIN_S = 0.5;          // playhead range that makes a seek "loaded"
  var RING_DONE = 0.999;         // torrent percent that counts as finished
  var RING_FADE_MS = 240;        // matches the CSS opacity transition
  var NEXT_TEXT = 'Próximo episódio';

  function $(id) { return document.getElementById(id); }

  function q(sel) {
    try { return document.querySelector(sel); } catch (e) { return null; }
  }

  function el(tag, cls) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    return node;
  }

  function removeNode(node) {
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }

  /* Reading a layout property flushes style and layout synchronously, which
     is what lets a freshly inserted node settle in its pre-animation state
     before the class that starts the transition is dropped. */
  function readLayout(node) {
    if (!node) return 0;
    return node.offsetWidth || node.offsetHeight || 0;
  }

  function fmt(seconds) {
    if (!isFinite(seconds) || seconds < 0) seconds = 0;
    seconds = Math.floor(seconds);
    var h = Math.floor(seconds / 3600);
    var m = Math.floor((seconds % 3600) / 60);
    var s = seconds % 60;
    var mm = (h > 0 && m < 10 ? '0' : '') + m;
    var ss = (s < 10 ? '0' : '') + s;
    return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
  }

  function fetchJSON(url) {
    if (typeof window.fetch !== 'function') return Promise.resolve(null);
    return window.fetch(url, {
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    }).then(function (res) {
      if (!res || !res.ok) return null;
      return res.json();
    }).then(function (data) {
      return data || null;
    })['catch'](function () {
      return null;
    });
  }

  function thumbURL(file, t) {
    return '/thumb/' + encodeURIComponent(file.hash) + '/' +
      file.index + '?t=' + Math.floor(t);
  }

  var stage = null;
  var video = null;
  var seek = null;
  var center = null;
  var controls = null;

  var state = {
    open: false,
    file: null,
    token: 0,
    percent: null,
    buffering: false,
    playing: false,
    seeking: false,           // a seek is in flight (its data may be missing)
    markers: null,
    markersKey: '',
    markersCache: {},
    ring: null,
    arc: null,
    ringLabel: null,
    centerMarked: false,
    ringSettled: false,       // fading out, or already gone
    ringFadeTimer: null,
    preview: null,
    previewImg: null,
    previewTime: null,
    previewTimer: null,
    previewReq: 0,
    previewMode: '',          // '' | 'hover' | 'drag'
    thumbKey: null,
    hoverActive: false,
    dragActive: false,
    dragHideUntil: 0,
    dragHideTimer: null,
    snapTo: null,             // target of a correction we just applied
    snapAt: 0,
    keySeekUntil: 0,          // a ±10 s step is in flight: snap only if very close
    lastTime: 0,              // playhead before the current seek (snap origin)
    strip: null,
    stripRail: null,
    stripCards: null,
    stripIndex: -1,
    stripThumbTimer: null,
    stripOpener: null,
    stripClosedAt: 0,
    stripClosing: null,       // node fading out; a re-open cancels its hide
    stripClosingCards: null,
    stripCloseTimer: null,
    swipeId: null,            // identifier of the finger we are tracking
    swipeArmed: false,        // this touch started somewhere we may use
    swipeIdle: false,         // the chrome was hidden when the touch started
    swipeLive: false,         // recognised: a swipe, not a tap or a drag
    swipeX: 0,
    swipeY: 0,
    swipeCooldownUntil: 0,
    swipeTapUntil: 0,         // a swipe just fired: swallow its synthetic tap
    pills: null,
    btnSkip: null,
    btnNext: null,
    pollTimer: null,
    resolveTimer: null,
    countdownTimer: null,
    suppressTimer: null,
    countdownLeft: 0,
    countdownKey: '',
    cancelledKeys: {},
    advancedKeys: {},
    suppressUntil: 0,
    nextFile: null,
    nextVisible: false,
    nextShownKey: ''
  };

  /* ------------------------------------------------------------------ styles */

  function ensureStyles() {
    var links = document.querySelectorAll('link[rel="stylesheet"]');
    for (var i = 0; i < links.length; i++) {
      var href = links[i].getAttribute('href') || '';
      if (href.indexOf('seek-extras.css') >= 0) return;
    }
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/static/seek-extras.css';
    (document.head || document.documentElement).appendChild(link);
  }

  /* ------------------------------------------------------------------ nodes */

  function ensureNodes() {
    stage = $('pl-stage') || stage;
    video = $('video') || video;
    seek = $('pl-seek') || seek;
    center = q('.pl-center') || center;
    controls = q('.pl-controls') || controls;

    if (center && (!state.ring || !state.ring.parentNode)) buildRing();
    if (seek && (!state.preview || !state.preview.parentNode)) buildPreview();
    if (controls && (!state.pills || !state.pills.parentNode)) buildPills();
    if (stage && (!state.peek || !state.peek.parentNode)) buildPeek();

    bindMedia();
    bindSeek();
    bindStage();
    bindWheel();
    bindGestures();
  }

  function buildRing() {
    var ring = el('div', 'seek-ring');
    ring.id = 'seek-ring';
    ring.hidden = true;
    ring.setAttribute('aria-hidden', 'true');
    ring.innerHTML =
      '<svg viewBox="0 0 120 120" aria-hidden="true">' +
        '<circle class="seek-ring-track" cx="60" cy="60" r="' + RING_RADIUS + '"></circle>' +
        '<circle class="seek-ring-arc" cx="60" cy="60" r="' + RING_RADIUS + '"></circle>' +
      '</svg>' +
      '<span class="seek-ring-label">0%</span>';
    center.appendChild(ring);
    state.ring = ring;
    state.arc = ring.querySelector('.seek-ring-arc');
    state.ringLabel = ring.querySelector('.seek-ring-label');
    if (state.arc) {
      state.arc.style.strokeDasharray = String(RING_CIRC);
      state.arc.style.strokeDashoffset = String(RING_CIRC);
    }
  }

  /* The card is image only; the timecode is a separate node that sits under
     the slider (over the static times row) and follows the same x. */
  function buildPreview() {
    var card = el('div', 'seek-preview');
    card.id = 'seek-preview';
    card.hidden = true;
    card.setAttribute('aria-hidden', 'true');

    var img = el('img');
    img.id = 'seek-preview-img';
    img.alt = '';
    img.hidden = true;
    img.setAttribute('draggable', 'false');
    card.appendChild(img);

    var time = el('div', 'seek-preview-time');
    time.id = 'seek-preview-time';
    time.textContent = '0:00';
    time.hidden = true;
    time.setAttribute('aria-hidden', 'true');

    seek.appendChild(card);
    seek.appendChild(time);

    state.preview = card;
    state.previewImg = img;
    state.previewTime = time;
  }

  function buildPills() {
    var wrap = el('div', 'seek-pills');
    wrap.id = 'seek-pills';

    var skip = el('button', 'seek-pill');
    skip.type = 'button';
    skip.id = 'seek-skip-intro';
    skip.textContent = 'Pular abertura';
    skip.hidden = true;

    var next = el('button', 'seek-pill seek-pill-accent');
    next.type = 'button';
    next.id = 'seek-next-episode';
    next.textContent = NEXT_TEXT;
    next.hidden = true;

    skip.addEventListener('click', function (evt) {
      if (evt && evt.stopPropagation) evt.stopPropagation();
      doSkipIntro();
    });
    next.addEventListener('click', function (evt) {
      if (evt && evt.stopPropagation) evt.stopPropagation();
      advanceNext();
    });

    wrap.appendChild(skip);
    wrap.appendChild(next);
    // Outside .pl-bottom on purpose: the pill must stay visible while the
    // controls are idle (the outro countdown runs with the chrome hidden).
    (stage || controls).appendChild(wrap);

    state.pills = wrap;
    state.btnSkip = skip;
    state.btnNext = next;
    positionPills();
  }

  /* Right-aligned and 12px above the control row; measured instead of
     hard-coded so the mobile padding and any extra control rows fit. */
  function positionPills() {
    if (!state.pills || !stage || !controls) return;
    var sr = stage.getBoundingClientRect();
    var anchor = q('.pl-seek') || controls;
    var ar = anchor.getBoundingClientRect();
    var cr = controls.getBoundingClientRect();
    if (!sr.height || !ar.height) return;
    // Above the slider, not above the buttons: the progress bar and the pill
    // never share the same band.
    var bottom = Math.max(12, sr.bottom - ar.top + 12);
    var right = Math.max(0, sr.right - cr.right);
    state.pills.style.bottom = bottom + 'px';
    state.pills.style.right = right + 'px';
  }

  /* The chapter strip overlays the HUD (Plex style): it is a layer on top of
     the control bar, not a second row stacked above it. */
  function positionStrip() {
    var panel = state.strip;
    if (!panel) return;
    panel.style.bottom = '0px';
  }

  /* --------------------------------------------------------------- LP bridge */

  function currentFile() {
    var lp = window.LP;
    if (lp && typeof lp.current === 'function') {
      try {
        var cur = lp.current();
        if (cur && cur.hash) {
          return {
            hash: String(cur.hash),
            index: Number(cur.index) || 0,
            name: cur.name
          };
        }
      } catch (e) { /* fall through to the src probe */ }
    }
    // Fallback: app.js loads /hls|/stream/{hash}/{index}/…; hls.js uses a blob
    // URL, so this only helps in direct mode.
    var src = '';
    if (video) src = video.currentSrc || video.getAttribute('src') || '';
    var m = String(src).match(/\/(?:hls|stream)\/([0-9a-f]{32,40})\/(\d+)(?:[\/?]|$)/i);
    if (m) return { hash: m[1], index: Number(m[2]) || 0, name: '' };
    return null;
  }

  function getNext() {
    var lp = window.LP;
    if (!lp || typeof lp.next !== 'function') return null;
    try {
      var n = lp.next();
      if (n && n.hash) {
        return { hash: String(n.hash), index: Number(n.index) || 0, name: n.name };
      }
    } catch (e) { /* noop */ }
    return null;
  }

  function fileKey() {
    if (!state.file) return '';
    return state.file.hash + ':' + state.file.index;
  }

  function seekToNext() {
    var lp = window.LP;
    var next = state.nextFile;
    if (!next || !lp || typeof lp.open !== 'function') return;
    try { lp.open(next.hash, next.index, next.name); } catch (e) { /* noop */ }
  }

  /* ------------------------------------------------------------ chrome bridge */

  /* The chrome belongs to player-ui.js: it owns .is-idle and the 1.5 s timer
     that puts it back. There is no imperative hook on the window for it (only
     window.LPTime, the shared duration), so the reveal here is the player's
     own channel: the pointermove its stage listener feeds into activity().
     That removes .is-idle and restarts the auto-hide, exactly like a finger
     moving over the picture - nothing about the HUD is rebuilt or duplicated.
     The synthetic event carries no coordinates and no buttons: it cannot seek,
     focus, tap or reach the stage tap logic. */
  function chromeHidden() {
    if (!stage || !stage.classList) return false;
    try {
      if (!stage.classList.contains('is-idle')) return false;
      // The rail forces the bars back on while it is open: a rail-open stage
      // is a visible chrome even with .is-idle left on it.
      return !stage.classList.contains('is-strip-open');
    } catch (e) {
      return false;
    }
  }

  function revealChrome() {
    if (!stage) return false;
    if (!chromeHidden()) return true;      // already up: nothing to wake
    try {
      // player-ui owns the HUD: ask it through its own entry point.
      if (window.LPChrome && typeof window.LPChrome.show === 'function') {
        return window.LPChrome.show() !== false;
      }
    } catch (e) { /* noop */ }
    return false;
  }

  /* ------------------------------------------------------------- open/close */

  /* O topo do painel de capítulos espiando atrás da HUD: 12 px, que é 5 % de um
     cartão de ~240 px. É o convite para descer (↓) e abrir as sessões. */
  function buildPeek() {
    var box = el('div', 'seek-peek');
    box.id = 'seek-peek';
    box.setAttribute('aria-hidden', 'true');
    box.hidden = true;
    var rail = el('div', 'seek-peek-rail');
    rail.id = 'seek-peek-rail';
    box.appendChild(rail);
    stage.appendChild(box);
    state.peek = box;
    state.peekRail = rail;
    state.peekKey = '';
  }

  /* Uma tira por sessão, alinhada com os cartões da faixa (mesma largura e o
     mesmo vão): o pé do painel mostra o TOPO de cada thumb, como uma gaveta
     entreaberta. */
  function renderPeekCards() {
    var rail = state.peekRail;
    var file = state.file;
    var markers = state.markers;
    if (!rail || !file) return;
    var chapters = (markers && markers.chapters) || [];
    var key = (state.markersKey || '') + '|' + file.hash + '|' + file.index + '|' + chapters.length;
    if (key === state.peekKey) return;
    state.peekKey = key;
    rail.textContent = '';
    for (var i = 0; i < chapters.length; i++) {
      var ch = chapters[i];
      var card = el('div', 'seek-peek-card');
      card.style.backgroundImage = 'url("' + thumbURL(file, ch.start + 2) + '&w=320")';
      rail.appendChild(card);
    }
  }

  function positionPeek() {
    var box = state.peek;
    if (!box) return;
    // Colado na borda de baixo da tela: é o PÉ do painel de sessões aparecendo,
    // não uma faixa solta em cima do slider. A barra tem 30 px de padding no pé,
    // então o peek ocupa esse vazio sem cobrir botão nenhum.
    box.style.bottom = '0px';
  }

  function syncPeek() {
    var box = state.peek;
    if (!box) return;
    var chapters = state.markers && state.markers.chapters ? state.markers.chapters.length : 0;
    // Uma sessão só já justifica a faixa (o sanitize derruba o capítulo 0:00,
    // então "1" é o caso comum de um arquivo de duas marcações).
    var show = state.open && !state.strip && chapters >= 1;
    box.hidden = !show;
    if (show) {
      renderPeekCards();
      positionPeek();
    }
  }

  function watchPlayer() {
    var player = $('player');
    if (!player) {
      window.setTimeout(watchPlayer, 250);
      return;
    }
    if (typeof window.MutationObserver === 'function') {
      new window.MutationObserver(function () {
        if (player.hidden) handleClose();
        else handleOpen();
      }).observe(player, { attributes: true, attributeFilter: ['hidden'] });
    }
    if (!player.hidden) handleOpen();
  }

  function pollForLp() {
    var started = Date.now();
    var timer = window.setInterval(function () {
      var lp = window.LP;
      var found = lp && typeof lp.on === 'function';
      if (found) {
        window.clearInterval(timer);
        try {
          lp.on('open', handleOpen);
          lp.on('close', handleClose);
        } catch (e) { /* noop */ }
        var player = $('player');
        if (player && !player.hidden) handleOpen();
        return;
      }
      if (Date.now() - started > LP_WAIT_MS) window.clearInterval(timer);
    }, LP_POLL_MS);
  }

  function handleOpen() {
    ensureStyles();
    ensureNodes();
    positionPills();
    syncPeek();
    resetSwipe();
    state.swipeCooldownUntil = 0;
    state.swipeTapUntil = 0;
    if (!state.open) {
      state.open = true;
      state.token++;
      startRingPoll();
    }
    resolveFile(0);
  }

  function resolveFile(attempt) {
    if (!state.open) return;
    var file = currentFile();
    if (!file) {
      if (attempt < RESOLVE_TRIES) {
        if (state.resolveTimer) window.clearTimeout(state.resolveTimer);
        state.resolveTimer = window.setTimeout(function () {
          state.resolveTimer = null;
          resolveFile(attempt + 1);
        }, RESOLVE_MS);
      }
      return;
    }

    var key = file.hash + ':' + file.index;
    var prev = state.file ? (state.file.hash + ':' + state.file.index) : '';
    if (key === prev) return;

    closeStrip(false, true);
    hidePreview();
    hideNext();
    hideSkipIntro();
    clearCountdown();
    removeTicks();
    state.file = file;
    state.percent = null;
    state.seeking = false;
    state.ringSettled = false;
    resetSwipe();
    state.swipeCooldownUntil = 0;
    state.swipeTapUntil = 0;
    if (state.ringFadeTimer) {
      window.clearTimeout(state.ringFadeTimer);
      state.ringFadeTimer = null;
    }
    state.markers = null;
    state.markersKey = key;
    state.nextFile = getNext();
    state.nextVisible = false;
    state.nextShownKey = '';
    state.suppressUntil = 0;
    state.snapTo = null;
    state.lastTime = 0;
    if (state.suppressTimer) {
      window.clearTimeout(state.suppressTimer);
      state.suppressTimer = null;
    }
    if (state.btnNext) state.btnNext.textContent = NEXT_TEXT;
    renderRing();
    loadMarkers(file);
    pollTorrents();
    updateNext();
  }

  /* window.LP.open() on an already-open player keeps #player visible, so no
     hidden-attribute mutation fires. Compare current() against our file on
     every poll and on loadedmetadata so a next-episode switch is noticed. */
  function syncFile() {
    if (!state.open) return;
    var cur = currentFile();
    if (!cur) return;
    var curKey = cur.hash + ':' + cur.index;
    if (curKey !== fileKey()) resolveFile(0);
  }

  function handleClose() {
    if (!state.open && !state.ring && !state.preview && !state.pills &&
        !state.strip && !state.stripClosing) {
      return;
    }
    state.open = false;
    state.token++;
    state.file = null;
    state.markers = null;
    state.markersKey = '';
    state.percent = null;
    state.buffering = false;
    state.playing = false;
    state.seeking = false;
    state.ringSettled = false;
    resetSwipe();
    state.swipeCooldownUntil = 0;
    state.swipeTapUntil = 0;
    if (state.ringFadeTimer) {
      window.clearTimeout(state.ringFadeTimer);
      state.ringFadeTimer = null;
    }
    state.nextFile = null;
    state.nextVisible = false;
    state.nextShownKey = '';
    state.suppressUntil = 0;
    state.snapTo = null;

    if (state.suppressTimer) {
      window.clearTimeout(state.suppressTimer);
      state.suppressTimer = null;
    }

    stopRingPoll();
    clearCountdown();
    if (state.resolveTimer) {
      window.clearTimeout(state.resolveTimer);
      state.resolveTimer = null;
    }
    closeStrip(false, true);
    hidePreview();
    removeTicks();

    if (state.ring && center) center.classList.remove('seek-ring-on');
    state.centerMarked = false;
    removeNode(state.ring);
    removeNode(state.preview);
    removeNode(state.previewTime);
    removeNode(state.pills);
    state.ring = null;
    state.arc = null;
    state.ringLabel = null;
    state.preview = null;
    state.previewImg = null;
    state.previewTime = null;
    state.pills = null;
    state.btnSkip = null;
    state.btnNext = null;
  }

  /* --------------------------------------------------------------- markers */

  function loadMarkers(file) {
    var key = file.hash + ':' + file.index;
    if (Object.prototype.hasOwnProperty.call(state.markersCache, key)) {
      applyMarkers(state.markersCache[key]);
      return;
    }
    var token = state.token;
    var path = '/api/torrents/' + encodeURIComponent(file.hash) + '/' +
      file.index + '/markers';
    fetchJSON(path).then(function (data) {
      if (data) return data;
      // Tolerate the short route some server builds expose.
      return fetchJSON('/markers/' + encodeURIComponent(file.hash) + '/' + file.index);
    }).then(function (data) {
      var clean = sanitizeMarkers(data);
      var useful = !!(clean && (clean.duration > 0 || clean.chapters.length ||
        clean.intro || clean.outro));
      if (useful) state.markersCache[key] = clean;
      else delete state.markersCache[key];   // probe ran too early: retry next open
      if (!state.open || state.token !== token || state.markersKey !== key) return;
      applyMarkers(clean);
    });
  }

  function sanitizeMarkers(data) {
    if (!data || typeof data !== 'object') return null;
    var out = { duration: 0, chapters: [], intro: null, outro: null };
    var d = Number(data.duration);
    if (isFinite(d) && d > 0) out.duration = d;

    // Contract: "chapters". Some builds answer "markers" (same fields).
    var list = data.chapters;
    if ((!list || !list.length) && data.markers) list = data.markers;
    if (list && list.length) {
      for (var i = 0; i < list.length; i++) {
        var ch = list[i] || {};
        var start = Number(ch.start);
        if (!isFinite(start) || start < 0) continue;
        // Um capitulo que comeca no zero e' o proprio inicio do episodio: nao e'
        // uma secao para onde pular, entao nao entra na lista.
        if (start < 1) continue;
        out.chapters.push({ start: start, title: String(ch.title || '') });
      }
    }

    function span(raw) {
      if (!raw || typeof raw !== 'object') return null;
      var s = Number(raw.start);
      var e = Number(raw.end);
      if (!isFinite(s) || !isFinite(e) || e <= s) return null;
      return { start: s, end: e };
    }
    out.intro = span(data.intro);
    out.outro = span(data.outro);
    return out;
  }

  function applyMarkers(data) {
    state.markers = data;
    state.snapTo = null;
    if (data && data.duration > 0) publishDuration(data.duration, state.markersKey);
    if (state.strip) closeStrip(false, true);
    drawTicks();
    updateSkipIntro();
    updateNext();
    syncPeek();
  }

  /* The same number player-ui.js fetches for the times row: handing it over
     saves the second request and keeps both sides on one timeline. The key
     travels with it so a late answer cannot land on the next episode. */
  function publishDuration(seconds, key) {
    var api = window.LPTime;
    if (!api || typeof api.set !== 'function') return;
    try { api.set(seconds, key); } catch (e) { /* noop */ }
  }

  function seekTrack() {
    return q('.pl-seek-track');
  }

  function removeTicks() {
    var track = seekTrack();
    if (!track) return;
    var ticks = track.querySelectorAll('.seek-chapter-tick');
    for (var i = ticks.length - 1; i >= 0; i--) removeNode(ticks[i]);
  }

  function drawTicks() {
    var track = seekTrack();
    if (!track) return;
    removeTicks();
    var m = state.markers;
    if (!m || !m.chapters.length) return;

    var total = (m.duration > 0) ? m.duration : totalDuration();
    if (!total) return;   // durationchange redraws later

    for (var i = 0; i < m.chapters.length; i++) {
      var start = m.chapters[i].start;
      if (start <= 0.5 || start >= total) continue;   // skip the 0 s tick
      var tick = el('div', 'seek-chapter-tick');
      tick.style.left = ((start / total) * 100).toFixed(3) + '%';
      track.appendChild(tick);
    }
  }

  function chapterIndexAt(t) {
    var m = state.markers;
    if (!m || !m.chapters || !m.chapters.length) return 0;
    var idx = 0;
    for (var i = 0; i < m.chapters.length; i++) {
      if (m.chapters[i].start <= t + 0.001) idx = i;
      else break;
    }
    return idx;
  }

  function totalDuration() {
    var m = state.markers;
    if (m && m.duration > 0) return m.duration;
    // player-ui.js owns the authoritative total (same /markers probe): ask it
    // before trusting the growing EVENT playlist.
    var shared = sharedDuration();
    if (shared > 0) return shared;
    if (video) {
      var d = video.duration;
      if (isFinite(d) && d > 0) return d;
      try {
        if (video.buffered && video.buffered.length) {
          return video.buffered.end(video.buffered.length - 1);
        }
      } catch (e) { /* noop */ }
    }
    return 0;
  }

  function sharedDuration() {
    var api = window.LPTime;
    if (!api || typeof api.duration !== 'function') return 0;
    try {
      var d = Number(api.duration());
      if (isFinite(d) && d > 0) return d;
    } catch (e) { /* noop */ }
    return 0;
  }

  /* ------------------------------------------------------------------- ring */

  function startRingPoll() {
    stopRingPoll();
    pollTorrents();
    state.pollTimer = window.setInterval(pollTorrents, TORRENTS_MS);
  }

  function stopRingPoll() {
    if (state.pollTimer) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function pollTorrents() {
    if (!state.open) return;
    syncFile();
    var file = state.file;
    if (!file) return;
    var token = state.token;
    var hash = file.hash.toLowerCase();

    fetchJSON('/api/torrents').then(function (data) {
      if (!state.open || state.token !== token) return;
      if (!state.file || state.file.hash.toLowerCase() !== hash) return;
      var list = data && data.torrents;
      if (!list || !list.length) return;

      var hit = null;
      for (var i = 0; i < list.length; i++) {
        var t = list[i] || {};
        if (String(t.hash || '').toLowerCase() === hash) { hit = t; break; }
      }
      if (!hit) return;

      var pct = Number(hit.percentDone);
      if (!isFinite(pct)) return;
      state.percent = Math.max(0, Math.min(1, pct));

      if (!state.nextFile) state.nextFile = getNext();
      renderRing();
      updateNext();
    });
  }

  function renderRing() {
    if (!state.ring) return;
    if (!state.open) {
      hideRing();
      return;
    }
    // The ring means "carregando", never "baixando". A torrent at 40% that is
    // feeding the picture smoothly has nothing to report, so it fades out and
    // the next poll finds it already gone. Before the first poll lands there
    // is no percentage to draw, but a real wait still shows the track: the
    // buffer test decides on its own (see torrentPending).
    if (!ringLoading()) {
      fadeRing();
      return;
    }
    showRing();
  }

  /* Seconds of contiguous media already downloaded ahead of the playhead. A
     later range across a hole does not let the next seconds play, so only the
     range holding the playhead counts. */
  function forwardBuffer() {
    if (!video) return 0;
    var t = Number(video.currentTime) || 0;
    try {
      var ranges = video.buffered;
      if (!ranges || !ranges.length) return 0;
      for (var i = 0; i < ranges.length; i++) {
        var start = ranges.start(i);
        var end = ranges.end(i);
        if (start <= t + 0.5 && end > t) return end - t;
        if (start > t + 0.5) break;
      }
    } catch (e) { /* noop */ }
    return 0;
  }

  /* The single visibility rule: the ring is a loading indicator, so it may
     only exist while the player is really waiting for data.

       - waiting/stalled fired and playing has not resumed (a real stall)
       - a seek whose target range is not in the buffer yet
       - the video is paused on a spot the torrent still owes us
       - no decoded frame at the playhead (before the first frame)

     Smooth playback hides it at any torrent percent. Pausing is not a loading
     state by itself: while paused only a torrent with bytes still outstanding
     can make the ring appear. A stall is a different animal and always shows,
     whatever the torrent says. */
  function ringLoading() {
    if (!video) return false;
    if (state.buffering) return true;
    if (video.ended) return false;
    if (state.seeking && seekingNeedsData()) return true;
    if (video.paused) return pausedNeedsData();
    var rs = Number(video.readyState);
    if (!isFinite(rs) || rs < 2) return true;   // HAVE_METADATA: no frame yet
    return false;
  }

  /* True while the torrent still has bytes to fetch. An unknown percent must
     not silence the ring: the buffer test stands on its own then. */
  function torrentPending() {
    if (state.percent === null) return true;
    return state.percent < RING_DONE;
  }

  /* A seek in flight needs the target range. While paused that only counts on
     a torrent with bytes outstanding: a finished one serves the seek from
     disk, and a ring stuck at 100% would be a lie. */
  function seekingNeedsData() {
    if (forwardBuffer() >= RING_MIN_S) return false;
    if (video.paused && !torrentPending()) return false;
    return true;
  }

  /* Paused: the ring answers one question only - would pressing play need a
     load right here? So it needs a torrent that still has data to fetch AND a
     playhead whose next RING_MIN_S seconds are missing. A finished torrent
     never shows it, however the player reports its buffer; for a torrent
     still running, a playhead with no decoded frame yet counts as missing
     data too. */
  function pausedNeedsData() {
    if (!torrentPending()) return false;
    var rs = Number(video.readyState);
    if (!isFinite(rs) || rs < 2) return true;   // no frame decoded yet
    if (atMediaEnd()) return false;
    return forwardBuffer() < RING_MIN_S;
  }

  function atMediaEnd() {
    var d = Number(video.duration);
    if (!isFinite(d) || d <= 0) return false;
    var t = Number(video.currentTime) || 0;
    return t >= d - RING_MIN_S;
  }

  function showRing() {
    var ring = state.ring;
    if (!ring) return;
    if (state.ringFadeTimer) {
      window.clearTimeout(state.ringFadeTimer);
      state.ringFadeTimer = null;
    }
    state.ringSettled = false;
    ring.classList.remove('is-out');
    ring.hidden = false;
    if (center && !state.centerMarked) {
      center.classList.add('seek-ring-on');
      state.centerMarked = true;
    }
    // No percentage yet (the torrent list has not answered or has nothing for
    // this hash): draw the bare track and keep the number out of it instead
    // of inventing a 0%.
    var known = state.percent !== null;
    ring.classList.toggle('is-unknown', !known);
    if (state.arc) {
      state.arc.style.strokeDashoffset = known ?
        String(RING_CIRC * (1 - state.percent)) : String(RING_CIRC);
    }
    if (state.ringLabel) {
      var text = known ? Math.round(state.percent * 100) + '%' : '';
      if (state.ringLabel.textContent !== text) state.ringLabel.textContent = text;
      var title = known ? text + ' baixado' : 'carregando';
      if (state.ringLabel.title !== title) state.ringLabel.title = title;
    }
    ring.classList.toggle('is-slim', state.playing && !state.buffering);
    ring.classList.toggle('is-buffering', state.buffering);
  }

  /* Exit through the CSS opacity transition instead of display:none: the arc
     and the number leave together and nothing pops back for a stale poll. */
  function fadeRing() {
    var ring = state.ring;
    if (!ring) return;
    if (ring.hidden) {
      if (state.ringFadeTimer) {
        window.clearTimeout(state.ringFadeTimer);
        state.ringFadeTimer = null;
      }
      state.ringSettled = false;
      ring.classList.remove('is-out');
      return;
    }
    if (state.ringSettled) return;      // already on its way out
    state.ringSettled = true;
    ring.classList.add('is-out');
    if (state.ringFadeTimer) window.clearTimeout(state.ringFadeTimer);
    state.ringFadeTimer = window.setTimeout(function () {
      state.ringFadeTimer = null;
      var node = state.ring;
      if (!node || !state.ringSettled) return;
      node.hidden = true;
      node.classList.remove('is-out');
      if (center && state.centerMarked) {
        center.classList.remove('seek-ring-on');
        state.centerMarked = false;
      }
    }, RING_FADE_MS);
  }

  function hideRing() {
    if (state.ringFadeTimer) {
      window.clearTimeout(state.ringFadeTimer);
      state.ringFadeTimer = null;
    }
    state.ringSettled = false;
    if (state.ring) {
      state.ring.classList.remove('is-out');
      state.ring.hidden = true;
    }
    if (center && state.centerMarked) {
      center.classList.remove('seek-ring-on');
      state.centerMarked = false;
    }
  }

  /* timeupdate runs four times a second, ahead of the 2 s poll: the moment the
     picture moves again the ring is gone, whatever the torrent says. */
  function maybeHideRing() {
    if (!state.ring || state.ring.hidden || state.ringSettled) return;
    if (ringLoading()) return;
    fadeRing();
  }

  function setBuffering(on) {
    if (state.buffering === on) return;
    state.buffering = on;
    renderRing();
  }

  function setSeeking(on) {
    if (state.seeking === on) return;
    state.seeking = on;
    renderRing();
  }

  function setPlaying(on) {
    if (state.playing === on) return;
    state.playing = on;
    renderRing();
  }

  /* ---------------------------------------------------------------- preview */

  /* Two triggers share one card: hover and drag, both driven by a real pointer.
     There is no post-seek flash any more - a nudge, a keyboard/wheel seek, a
     chapter pick from the rail and a skip-intro all happen without the card.
     A drag suppresses the hover path of the same gesture (and the release
     window keeps it suppressed for PREVIEW_HIDE_MS), so at most one /thumb
     request is in flight per move. */

  /* No hover, no drag preview and no flash on a finger: matchMedia is read at
     call time because a phone can be handed a mouse and a desktop can be
     emulated. A device that reports no pointer at all (a TV remote) keeps the
     desktop path. */
  function coarsePointer() {
    if (typeof window.matchMedia !== 'function') return false;
    try {
      if (window.matchMedia('(pointer: none)').matches) return false;
      if (window.matchMedia('(pointer: coarse)').matches) return true;
      if (window.matchMedia('(hover: none)').matches) return true;
    } catch (e) { /* noop */ }
    return false;
  }

  function bindSeek() {
    if (!seek || seek.__seekExtras) return;
    seek.__seekExtras = true;

    seek.addEventListener('pointerenter', function (evt) {
      if (evt && evt.pointerType === 'touch') return;
      state.hoverActive = true;
    });
    seek.addEventListener('pointerleave', function () {
      state.hoverActive = false;
      if (state.dragActive) return;   // the drag keeps following off the bar
      hidePreview();
    });
    seek.addEventListener('pointermove', onSeekMove);
    seek.addEventListener('pointerdown', onSeekDown);

    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('pointermove', onWindowMove);
    window.addEventListener('blur', onPointerUp);

    /* Do not preventDefault anywhere: player-ui.js owns seeking from these
       same pointer events and must keep receiving them untouched. */
  }

  function onSeekDown(evt) {
    if (!state.open || !state.preview) return;
    if (evt && typeof evt.button === 'number' && evt.button > 0) return;
    state.dragActive = true;
    state.hoverActive = true;
    if (state.dragHideTimer) {
      window.clearTimeout(state.dragHideTimer);
      state.dragHideTimer = null;
    }
    // A finger keeps the drag (the snap on release needs it) but never gets
    // the card.
    if (coarsePointer()) { hidePreview(); return; }
    showAtClientX(evt ? evt.clientX : 0, 'drag');
  }

  function onSeekMove(evt) {
    if (!state.open || !state.preview || !seek) return;
    if (state.dragActive) return;   // window handler drives the drag
    if (evt && evt.pointerType === 'touch') return;
    if (coarsePointer()) return;
    if (Date.now() < state.dragHideUntil) return;
    showAtClientX(evt ? evt.clientX : 0, 'hover');
  }

  function onWindowMove(evt) {
    if (!state.open || !state.dragActive || !seek) return;
    var rect = seek.getBoundingClientRect();
    if (!rect.width) return;
    var x = Math.max(0, Math.min(rect.width, (evt.clientX || 0) - rect.left));
    var total = totalDuration();
    if (!total) return;
    previewAt(x, (x / rect.width) * total, 'drag');
  }

  function onPointerUp() {
    if (!state.dragActive) return;
    state.dragActive = false;
    releaseSnap();
    state.dragHideUntil = Date.now() + PREVIEW_HIDE_MS;
    if (state.dragHideTimer) window.clearTimeout(state.dragHideTimer);
    state.dragHideTimer = window.setTimeout(function () {
      state.dragHideTimer = null;
      if (state.dragActive) return;
      if (state.previewMode === 'drag') hidePreview();
    }, PREVIEW_HIDE_MS);
  }

  /* Mid-drag corrections would fight the pointer (player-ui.js seeks on every
     pointermove), so the snap runs once on release instead. */
  function releaseSnap() {
    if (!state.open || !video || state.snapTo !== null) return;
    var t = Number(video.currentTime);
    if (!isFinite(t)) return;
    var target = snapTarget(t, totalDuration());
    if (target === null) return;
    state.snapTo = target;
    state.snapAt = Date.now();
    try {
      video.currentTime = target;
    } catch (e) {
      state.snapTo = null;
      return;
    }
    if (state.previewMode === 'drag' && seek) {
      var rect = seek.getBoundingClientRect();
      var total = totalDuration();
      if (rect.width && total > 0) {
        previewAt((target / total) * rect.width, target, 'drag');
      }
    }
  }

  function showAtClientX(clientX, mode) {
    if (!seek) return;
    var rect = seek.getBoundingClientRect();
    if (!rect.width) { hidePreview(); return; }
    var x = Math.max(0, Math.min(rect.width, clientX - rect.left));
    var total = totalDuration();
    if (!total) { hidePreview(); return; }
    previewAt(x, (x / rect.width) * total, mode);
  }

  /* x and t are already resolved: the card and the timecode clamp together so
     they always share the same centre. */
  function previewAt(x, t, mode) {
    var card = state.preview;
    var label = state.previewTime;
    if (!state.open || !card || !label || !seek) return;
    // The card is a mouse-only affordance: on a finger (or anything without a
    // hover) no path may open it, whatever triggered the call.
    if (coarsePointer()) return;
    var total = totalDuration();
    if (!total) return;
    if (!isFinite(t)) t = 0;
    if (t < 0) t = 0;
    if (t > total) t = total;

    var rect = seek.getBoundingClientRect();
    if (!rect.width) return;

    state.previewMode = mode;

    var width = card.offsetWidth || 176;
    var edge = Math.min(width / 2, rect.width / 2);
    var left = Math.max(edge, Math.min(rect.width - edge, x));

    card.style.left = left + 'px';
    label.style.left = left + 'px';
    if (label.textContent !== fmt(t)) label.textContent = fmt(t);
    card.hidden = false;
    label.hidden = false;

    scheduleThumb(t);
  }

  /* A seek the user did not drive with the pointer (keyboard arrows, the
     on-screen -10/+10 buttons, skip-intro, a chapter picked from the rail)
     never opens the preview card: the card is a hover/drag affordance only. */

  function scheduleThumb(t) {
    if (state.previewTimer) window.clearTimeout(state.previewTimer);
    state.previewTimer = window.setTimeout(function () {
      state.previewTimer = null;
      loadThumb(t);
    }, PREVIEW_DELAY_MS);
  }

  function loadThumb(t) {
    var file = state.file;
    var img = state.previewImg;
    if (!state.open || !file || !img) return;

    var slot = Math.round(t);
    if (slot === state.thumbKey) return;   // no request storm while dragging
    state.thumbKey = slot;

    var card = state.preview;
    var req = ++state.previewReq;

    img.onload = function () {
      if (req !== state.previewReq || !state.open) return;
      img.hidden = false;
      if (card) card.classList.remove('is-no-thumb');
    };
    img.onerror = function () {
      if (req !== state.previewReq) return;
      // 503 (bytes not downloaded yet) and 404: the card stays a dark frame.
      img.hidden = true;
      if (card) card.classList.add('is-no-thumb');
    };
    img.src = thumbURL(file, t);
  }

  function hidePreview() {
    if (state.previewTimer) {
      window.clearTimeout(state.previewTimer);
      state.previewTimer = null;
    }
    if (state.dragHideTimer) {
      window.clearTimeout(state.dragHideTimer);
      state.dragHideTimer = null;
    }
    state.previewReq++;
    state.previewMode = '';
    state.thumbKey = null;
    if (state.preview) state.preview.hidden = true;
    if (state.previewTime) state.previewTime.hidden = true;
  }

  /* ----------------------------------------------------------- chapter snap */

  /* Threshold: 2.5% of the duration clamped to 5–25 s. Skipped when there are
     no chapters, when the duration is unknown and when the playhead already
     sits in a chapter's first second (otherwise it would re-snap forever). */
  function snapTarget(t, total, origin) {
    var m = state.markers;
    if (!m || !m.chapters || !m.chapters.length) return null;
    if (!(total > 0) || !isFinite(t) || t <= 0) return null;

    var window_s = total * SNAP_RATIO;
    if (window_s < SNAP_MIN_S) window_s = SNAP_MIN_S;
    if (window_s > SNAP_MAX_S) window_s = SNAP_MAX_S;
    // Discrete ±10 s steps keep their exact length: only a mark that is almost
    // under the playhead may capture them.
    if (Date.now() < state.keySeekUntil && window_s > SNAP_KEY_S) window_s = SNAP_KEY_S;

    var known = isFinite(origin) && origin > 0;
    var forward = known ? t > origin : true;

    var best = null;
    var bestDist = Infinity;
    for (var i = 0; i < m.chapters.length; i++) {
      var start = m.chapters[i].start;
      if (!isFinite(start) || start <= 0.5 || start >= total) continue;
      if (t >= start && t < start + 1) continue;   // already at its head
      // Never drag the playhead back to the chapter it is sitting on: that
      // makes +10/-10 impossible right after a snap.
      if (known && Math.abs(origin - start) < 1) continue;
      // Only marks ahead of (or behind) the current position count.
      if (known && forward && start <= origin + 0.75) continue;
      if (known && !forward && start >= origin - 0.75) continue;
      var dist = Math.abs(t - start);
      if (dist > window_s || dist >= bestDist) continue;
      bestDist = dist;
      best = start;
    }
    return best;
  }

  /* Returns the corrected time, or null when nothing changed. The one-shot
     lock is keyed on the target rather than on a sync flag because 'seeking'
     is dispatched asynchronously, after currentTime has been assigned. */
  function maybeSnap(t) {
    if (state.snapTo !== null) {
      var fresh = (Date.now() - state.snapAt) < SNAP_LOCK_MS;
      var near = Math.abs(t - state.snapTo) <= SNAP_TOLERANCE_S;
      state.snapTo = null;
      if (fresh && near) return t;   // this is our own corrected seek
    }
    var total = totalDuration();
    var target = snapTarget(t, total, state.lastTime);
    if (target === null) return null;

    state.snapTo = target;
    state.snapAt = Date.now();
    try {
      video.currentTime = target;
    } catch (e) {
      state.snapTo = null;
      return null;
    }
    return target;
  }

  function onSeeking() {
    if (!state.open || !video) return;
    var t = Number(video.currentTime);
    if (!isFinite(t)) return;

    // The drag path snaps on release instead (mid-drag corrections would
    // fight the pointer).
    if (!state.dragActive) maybeSnap(t);

    // No card here on purpose. A seek that the pointer did not drive (the
    // -10/+10 buttons, the arrow keys, a chapter jump, skip-intro, a wheel
    // scrub) used to flash the preview for 1.2 s; the card is now hover/drag
    // only, so nothing is painted - and a finger never shows it at all. The
    // snap above still runs, and so does the ring.
  }

  /* ------------------------------------------------------- skip / next pills */

  function hideSkipIntro() {
    if (state.btnSkip) state.btnSkip.hidden = true;
  }

  function updateSkipIntro() {
    if (!state.open || !state.btnSkip || !video) { hideSkipIntro(); return; }
    var m = state.markers;
    var intro = m && m.intro;
    if (!intro) { hideSkipIntro(); return; }
    var t = video.currentTime || 0;
    var show = t >= intro.start && t < intro.end - 0.2;
    var appeared = show && state.btnSkip.hidden;
    state.btnSkip.hidden = !show;
    if (show) {
      positionPills();
      // A pill apareceu: o foco vai para ela, então um OK já pula a abertura.
      if (appeared) claimFocus(state.btnSkip);
    }
  }

  /* Devolve o foco a uma pill recém-exibida. Só com a HUD na tela e sem o menu
     de legendas aberto — nesses casos o foco é do usuário, não da pill. */
  function claimFocus(pill) {
    if (!pill || pill.hidden) return false;
    if (!state.open || subsMenuOpen()) return false;
    try { if (chromeHidden()) return false; } catch (e) { /* noop */ }
    if (document.activeElement === pill) return true;
    try { pill.focus({ preventScroll: true }); } catch (e2) {
      try { pill.focus(); } catch (e3) { return false; }
    }
    return true;
  }

  function doSkipIntro() {
    var m = state.markers;
    if (!m || !m.intro || !video) return;
    var end = m.intro.end;
    var total = totalDuration();
    if (total > 0) end = Math.min(end, Math.max(0, total - 0.25));
    try { video.currentTime = end; } catch (e) { return; }
    hideSkipIntro();
    updateNext();
  }

  function hideNext() {
    clearCountdown();
    state.nextVisible = false;
    state.nextShownKey = '';
    if (state.btnNext) state.btnNext.hidden = true;
  }

  function showNext(mode, key) {
    if (!state.btnNext) return;
    var appeared = state.btnNext.hidden;
    state.nextVisible = true;
    state.nextShownKey = key;
    state.btnNext.hidden = false;
    state.btnNext.textContent = NEXT_TEXT;
    state.btnNext.setAttribute('aria-label', NEXT_TEXT);
    positionPills();
    // Mesma regra do "pular abertura": aparece, recebe o foco, Enter confirma.
    if (appeared) claimFocus(state.btnNext);
    if (mode === 'outro' && !state.cancelledKeys[key] &&
        !state.advancedKeys[key] && !state.countdownTimer) {
      startCountdown(key);
    }
  }

  function startCountdown(key) {
    clearCountdown();
    state.countdownKey = key;
    state.countdownLeft = COUNTDOWN_S;
    renderCountdown();
    state.countdownTimer = window.setInterval(function () {
      state.countdownLeft -= 1;
      if (state.countdownLeft <= 0) {
        clearCountdown();
        advanceNext();
        return;
      }
      renderCountdown();
    }, 1000);
  }

  function renderCountdown() {
    if (!state.btnNext) return;
    state.btnNext.textContent = NEXT_TEXT + ' em ' + state.countdownLeft + 's';
  }

  function clearCountdown() {
    if (state.countdownTimer) {
      window.clearInterval(state.countdownTimer);
      state.countdownTimer = null;
    }
    state.countdownKey = '';
    state.countdownLeft = 0;
    if (state.btnNext && !state.btnNext.hidden) {
      state.btnNext.textContent = NEXT_TEXT;
    }
  }

  /* A key/pointer interaction cancels the countdown and hides the pill for
     30 s. The auto-advance itself runs at most once per file. */
  function cancelCountdown() {
    if (!state.countdownTimer) return;
    var key = state.countdownKey;
    if (key) state.cancelledKeys[key] = true;
    state.suppressUntil = Date.now() + SUPPRESS_MS;
    hideNext();
    // Playback may be paused or ended, so no timeupdate will bring the pill
    // back: re-evaluate when the 30 s window closes.
    if (state.suppressTimer) window.clearTimeout(state.suppressTimer);
    state.suppressTimer = window.setTimeout(function () {
      state.suppressTimer = null;
      updateNext();
    }, SUPPRESS_MS);
  }

  function nextTrigger() {
    if (!video) return null;
    var total = totalDuration();
    var t = video.currentTime || 0;
    var m = state.markers;

    if (m && m.outro) {
      var outro = m.outro;
      var end = (total > 0) ? Math.min(outro.end, total) : outro.end;
      if (video.ended) return { mode: 'outro' };
      if (t >= outro.start && t < end + 0.25) return { mode: 'outro' };
      return null;
    }

    if (!total) return null;
    if (video.ended) return { mode: 'tail' };
    if (t >= total - TAIL_S) return { mode: 'tail' };
    return null;
  }

  function updateNext() {
    if (!state.open || !state.btnNext || !video) { hideNext(); return; }
    var key = fileKey();
    var trigger = nextTrigger();
    if (!state.nextFile || !trigger || !key || state.advancedKeys[key]) {
      hideNext();
      return;
    }
    if (Date.now() < state.suppressUntil) { hideNext(); return; }
    if (state.nextVisible && state.nextShownKey === key) return;
    showNext(trigger.mode, key);
  }

  function advanceNext() {
    var key = fileKey();
    var next = state.nextFile;
    if (!key || !next || state.advancedKeys[key]) { hideNext(); return; }
    state.advancedKeys[key] = true;
    hideNext();
    seekToNext();
  }

  /* ----------------------------------------------------------- chapter strip */

  function openStrip() {
    if (!state.open || !stage) return false;
    var m = state.markers;
    if (!m || !m.chapters || !m.chapters.length) return false;
    // A re-open during the exit cancels the pending hide instead of stacking a
    // second panel on top of the fading one.
    cancelStripClose();
    if (state.strip) return true;

    if (state.countdownTimer) cancelCountdown();
    hidePreview();
    if (state.peek) state.peek.hidden = true;   // a faixa aberta dispensa a dica

    var panel = el('div', 'seek-strip is-pre');
    panel.id = 'seek-chapters';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Chapters');

    var rail = el('div', 'seek-strip-rail');
    rail.id = 'seek-chapters-rail';
    rail.setAttribute('role', 'listbox');
    panel.appendChild(rail);

    var cards = [];
    for (var i = 0; i < m.chapters.length; i++) {
      var ch = m.chapters[i];
      var card = el('button', 'seek-strip-card');
      card.type = 'button';
      card.setAttribute('role', 'option');
      card.setAttribute('aria-selected', 'false');
      card.setAttribute('data-index', String(i));
      card.setAttribute('data-start', String(ch.start));
      // Slight stagger, capped so a long chapter list never feels slow.
      // The animation only decorates opacity/transform: the card is clickable
      // from the first frame.
      card.style.animationDelay =
        (Math.min(i, STRIP_STAGGER_MAX) * STRIP_STAGGER_MS) + 'ms';

      var img = el('img');
      img.alt = '';
      img.hidden = true;
      img.setAttribute('draggable', 'false');

      // Fixed-height box: the card keeps its size while the thumb is loading
      // and when it 503s, so the strip never jumps or overflows.
      var thumb = el('div', 'seek-strip-thumb');
      thumb.appendChild(img);
      card.appendChild(thumb);

      var meta = el('div', 'seek-strip-meta');
      var time = el('span', 'seek-strip-time');
      time.textContent = fmt(ch.start);
      meta.appendChild(time);

      if (ch.title) {
        var name = el('span', 'seek-strip-name');
        name.textContent = ch.title;
        meta.appendChild(name);
      }
      card.appendChild(meta);

      card.addEventListener('click', onStripCardClick);
      rail.appendChild(card);
      cards.push(card);
    }

    stage.appendChild(panel);

    // Force one layout read so the inserted node is committed in its .is-pre
    // state; dropping that class afterwards is what makes the entrance
    // transition run instead of the panel popping in at rest.
    readLayout(panel);
    panel.classList.remove('is-pre');
    panel.classList.add('is-in');

    state.strip = panel;
    state.stripRail = rail;
    state.stripCards = cards;
    state.stripOpener = document.activeElement;
    state.stripIndex = -1;
    if (stage) stage.classList.add('is-strip-open');
    positionStrip();

    var start = chapterIndexAt(video ? (video.currentTime || 0) : 0);
    selectStrip(start, true);
    pumpStripThumbs();
    return true;
  }

  function onStripCardClick(evt) {
    if (evt && evt.stopPropagation) evt.stopPropagation();
    var card = evt && evt.currentTarget;
    if (!card) return;
    // O salto sai do CARIMBO do proprio cartao, nao do indice: se a lista for
    // reordenada ou refiltrada entre a montagem e o clique, o indice aponta
    // para outra secao e o usuario cai num tempo que nao pediu.
    var start = Number(card.getAttribute('data-start'));
    if (isFinite(start) && start >= 0) { jumpToTime(start); return; }
    var idx = Number(card.getAttribute('data-index'));
    if (isFinite(idx)) jumpToChapter(idx);
  }

  function selectStrip(index, scroll) {
    var cards = state.stripCards;
    if (!cards || !cards.length) return;
    if (index < 0) index = 0;
    if (index > cards.length - 1) index = cards.length - 1;

    var prev = state.stripCards[state.stripIndex];
    if (prev) {
      prev.classList.remove('is-selected');
      prev.setAttribute('aria-selected', 'false');
    }
    var card = cards[index];
    state.stripIndex = index;
    card.classList.add('is-selected');
    card.setAttribute('aria-selected', 'true');

    if (scroll !== false) scrollStripTo(card);
    if (card.focus) {
      try {
        card.focus({ preventScroll: true });
      } catch (e) {
        try { card.focus(); } catch (e2) { /* noop */ }
      }
    }
  }

  function scrollStripTo(card) {
    var rail = state.stripRail;
    if (!rail || !card) return;
    var left = card.offsetLeft;
    var right = left + card.offsetWidth;
    var viewLeft = rail.scrollLeft;
    var viewRight = viewLeft + rail.clientWidth;
    if (left < viewLeft + 8) {
      rail.scrollLeft = Math.max(0, left - 24);
    } else if (right > viewRight - 8) {
      rail.scrollLeft = right - rail.clientWidth + 24;
    }
  }

  function pumpStripThumbs() {
    clearStripThumbTimer();
    var cards = state.stripCards || [];
    var i = 0;
    var step = function () {
      state.stripThumbTimer = null;
      if (!state.strip) return;
      var started = 0;
      while (i < cards.length && started < STRIP_THUMB_BATCH) {
        if (startStripThumb(cards[i])) started++;
        i++;
      }
      if (i < cards.length) {
        state.stripThumbTimer = window.setTimeout(step, STRIP_THUMB_GAP_MS);
      }
    };
    step();
  }

  function startStripThumb(card) {
    var file = state.file;
    var img = card && card.getElementsByTagName('img')[0];
    if (!img || !file || card.__thumbTried) return false;
    card.__thumbTried = true;

    img.onload = function () {
      if (!state.strip) return;
      img.hidden = false;
      card.classList.remove('is-no-thumb');
    };
    img.onerror = function () {
      // 503 (bytes not downloaded yet) and 404: the card keeps time + title.
      img.hidden = true;
      card.classList.add('is-no-thumb');
    };
    img.src = thumbURL(file, (Number(card.getAttribute('data-start')) || 0) + 2);
    return true;
  }

  function clearStripThumbTimer() {
    if (state.stripThumbTimer) {
      window.clearTimeout(state.stripThumbTimer);
      state.stripThumbTimer = null;
    }
  }

  /* Um clique no cartao basta: fecha a faixa e posiciona o playhead. */
  function jumpToTime(start) {
    if (!video) { closeStrip(true); return; }
    var t = Number(start);
    if (!isFinite(t) || t < 0) { closeStrip(true); return; }
    var total = totalDuration();
    if (total > 0) t = Math.min(t, Math.max(0, total - 0.5));
    closeStrip(true);
    try {
      video.currentTime = t;
    } catch (e) { /* noop */ }
  }

  function jumpToChapter(index) {
    var m = state.markers;
    if (!m || !m.chapters || !m.chapters[index]) { closeStrip(true); return; }
    jumpToTime(m.chapters[index].start);
  }

  function closeStrip(restoreFocus, instant) {
    var panel = state.strip;
    // One exit at a time: a pending fade is finished before this one starts.
    cancelStripClose();
    if (!panel && !state.stripCards) {
      if (restoreFocus) restoreStripFocus(null);
      return;
    }
    var hadFocus = !!(panel && document.activeElement && panel.contains &&
      panel.contains(document.activeElement));
    var cards = state.stripCards;
    var opener = state.stripOpener;

    clearStripThumbTimer();
    if (stage) stage.classList.remove('is-strip-open');
    state.strip = null;
    state.stripRail = null;
    state.stripCards = null;
    state.stripIndex = -1;
    state.stripOpener = null;
    state.stripClosedAt = Date.now();

    // Teardown (player closed, file switched) must not leave a timer behind.
    if (!panel || instant) {
      releaseStripThumbs(cards);
      removeNode(panel);
      syncPeek();
      if (restoreFocus && hadFocus) restoreStripFocus(opener);
      return;
    }

    // Focus leaves before the fade, not after: arrows and Escape belong to
    // whatever sits behind the panel from this moment on, and the opener is
    // back in charge even if the node is still on screen for 140 ms.
    if (restoreFocus && hadFocus) restoreStripFocus(opener);

    // The node only decorates the exit: it stops taking taps immediately, so
    // a press during the fade reaches the picture instead of dead land.
    panel.classList.remove('is-in');
    panel.classList.add('is-out');
    panel.setAttribute('aria-hidden', 'true');
    state.stripClosing = panel;
    state.stripClosingCards = cards;
    state.stripCloseTimer = window.setTimeout(function () {
      finishStripClose(panel, cards);
    }, STRIP_EXIT_MS);
  }

  /* Drop the exit node for good. Safe to call with a node a re-open already
     detached: removeNode tolerates it and the thumbs are released twice at
     most. */
  function finishStripClose(node, cards) {
    if (state.stripCloseTimer) {
      window.clearTimeout(state.stripCloseTimer);
      state.stripCloseTimer = null;
    }
    if (state.stripClosing === node) state.stripClosing = null;
    state.stripClosingCards = null;
    releaseStripThumbs(cards);
    removeNode(node);
    // O pé só nasce quando a gaveta terminou de sair: antes disso ele aparecia
    // por baixo do painel ainda animando e parecia estar "já lá".
    syncPeek();
  }

  /* A re-open during the exit wins: the pending hide is cancelled and the
     half-faded panel leaves at once, so the fresh one is the only rail. */
  function cancelStripClose() {
    var node = state.stripClosing;
    var cards = state.stripClosingCards;
    if (state.stripCloseTimer) {
      window.clearTimeout(state.stripCloseTimer);
      state.stripCloseTimer = null;
    }
    state.stripClosing = null;
    state.stripClosingCards = null;
    if (node) {
      releaseStripThumbs(cards);
      removeNode(node);
    }
  }

  function releaseStripThumbs(cards) {
    if (!cards) return;
    for (var i = 0; i < cards.length; i++) {
      var img = cards[i] && cards[i].getElementsByTagName('img')[0];
      if (!img) continue;
      img.onload = null;
      img.onerror = null;
      img.removeAttribute('src');
    }
  }

  /* Only hand focus back to something that still exists; when the strip was
     opened from the body, removing the card already returns focus to it. */
  function restoreStripFocus(opener) {
    if (!opener || opener === document.body || opener === document.documentElement) return;
    if (!opener.focus || !document.documentElement.contains(opener)) return;
    try { opener.focus(); } catch (e) { /* noop */ }
  }

  function subsMenuOpen() {
    var menu = $('subs-menu');
    if (menu && !menu.hidden) return true;
    return !!q('.pl-menu-wrap.is-open');
  }

  /* The stage owns the vertical axis on coarse pointers (touch-action: none in
     seek-extras.css). touch-action intersects down the tree, so while the
     subtitle list is open the stage has to hand pan-y back or a long track list
     could not be scrolled with a finger. The menu's own class belongs to
     player-ui.js: mirror it here instead of writing to it. */
  function watchSubsMenu() {
    if (stage && stage.__seekSubsWatch) return;
    if (!stage || typeof window.MutationObserver !== 'function') return;
    stage.__seekSubsWatch = true;

    var sync = function () {
      if (!stage) return;
      if (subsMenuOpen()) stage.classList.add('is-menu-open');
      else stage.classList.remove('is-menu-open');
    };

    var host = $('pl-subs') || q('.pl-menu-wrap');
    var obs = new window.MutationObserver(sync);
    if (host) {
      obs.observe(host, {
        attributes: true, attributeFilter: ['hidden', 'class'], subtree: true
      });
    }
    sync();
  }

  function canOpenStrip(anywhere) {
    if (!state.open || !stage) return false;
    var m = state.markers;
    if (!m || !m.chapters || !m.chapters.length) return false;
    if (subsMenuOpen()) return false;

    var active = document.activeElement;
    var tag = (active && active.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false;
    if (isInsidePills(active)) return false;   // ArrowDown there returns to play

    if (anywhere) return true;                 // wheel: the whole stage counts

    // A barra de progresso e o botao de volume tem dono na vertical
    // (player-ui.js): ↓ na barra desce para a HUD, e ↓ no volume abre esta
    // faixa por chamada direta (window.LPStrip.open()).
    if (seek && (active === seek || (seek.contains && seek.contains(active)))) return false;
    if (active && (active.id === 'pl-mute' || active.id === 'pl-volume')) return false;

    // Keys: only from the bottom row, so ArrowDown from the video still walks
    // into the chrome (player-ui.js focuses the play button).
    if (!active || active === document.body || active === document.documentElement) return false;
    if (active === stage) return false;
    if (stage.contains && stage.contains(active)) {
      if (controls && controls.contains(active)) return true;
      if (seek && seek.contains(active)) return true;
      return false;   // top-row buttons keep their own arrow behaviour
    }
    return false;
  }

  /* Porta para quem manda na navegacao (player-ui.js): abrir/fechar a faixa
     sem passar pelo teclado. */
  function exposeStrip() {
    window.LPStrip = {
      open: function () {
        if (state.strip) return true;
        return !!openStrip();
      },
      close: function () { closeStrip(true); },
      isOpen: function () { return !!state.strip; }
    };
  }

  function stripKey(evt) {
    var key = evt.key;
    var stop = function () {
      evt.preventDefault();
      if (evt.stopPropagation) evt.stopPropagation();
    };

    if (key === 'Escape' || key === 'ArrowUp' || evt.keyCode === 461) {
      stop();
      closeStrip(true);
      return;
    }
    if (key === 'ArrowLeft') {
      stop();
      selectStrip(state.stripIndex - 1, true);
      return;
    }
    if (key === 'ArrowRight') {
      stop();
      selectStrip(state.stripIndex + 1, true);
      return;
    }
    if (key === 'ArrowDown') { stop(); return; }   // swallowed on purpose
    if (key === 'Home') { stop(); selectStrip(0, true); return; }
    if (key === 'End') { stop(); selectStrip((state.stripCards || []).length - 1, true); return; }
    if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
      stop();
      jumpToChapter(state.stripIndex);
      return;
    }
    if (key === 'Tab') { stop(); return; }
  }

  function onKeyCapture(evt) {
    if (state.strip) {
      stripKey(evt);
      return;
    }
    if (!state.open) return;
    if (evt.key !== 'ArrowDown') return;
    // ArrowDown on a hidden chrome only brings it back: player-ui.js keeps its
    // own ArrowDown (show the bars, focus play), so this key is not swallowed.
    if (chromeHidden()) {
      revealChrome();
      return;
    }
    if (!canOpenStrip(false)) return;
    if (!openStrip()) return;
    // Capture phase: player-ui.js must never see the ArrowDown that opened it
    // (it would move focus to #pl-play behind the strip).
    evt.preventDefault();
    if (evt.stopPropagation) evt.stopPropagation();
  }

  /* ----------------------------------------------------------------- events */

  function bindMedia() {
    if (!video || video.__seekExtras) return;
    video.__seekExtras = true;

    video.addEventListener('play', function () { setPlaying(true); });
    video.addEventListener('pause', function () {
      setPlaying(false);
      setBuffering(false);
      renderRing();   // paused: only a playhead without data keeps the ring
    });
    video.addEventListener('ended', function () {
      setPlaying(false);
      updateSkipIntro();
      updateNext();
    });
    video.addEventListener('waiting', function () { setBuffering(true); });
    video.addEventListener('stalled', function () { setBuffering(true); });
    video.addEventListener('playing', function () {
      setSeeking(false);
      setBuffering(false);
      renderRing();   // the picture moves again: nothing is loading any more
    });
    video.addEventListener('canplay', function () { setBuffering(false); });
    video.addEventListener('canplaythrough', function () { setBuffering(false); });
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('seeking', function () {
      setSeeking(true);
      onSeeking();
      onTime();
    });
    video.addEventListener('seeked', function () {
      setSeeking(false);
      onTime();
    });
    video.addEventListener('loadedmetadata', function () {
      onTime();
      syncFile();
    });
    video.addEventListener('durationchange', function () {
      if (!state.open) return;
      drawTicks();
      onTime();
    });
  }

  function onTime() {
    if (!state.open) return;
    updateSkipIntro();
    updateNext();
    maybeHideRing();
    if (video) state.lastTime = video.currentTime || 0;
  }

  function bindStage() {
    if (!stage || stage.__seekExtras) return;
    stage.__seekExtras = true;
    stage.addEventListener('pointerdown', function (evt) {
      // Clicking the picture (or anywhere outside the panel) dismisses the
      // chapter strip, exactly like a click on a native overlay.
      if (state.strip && state.strip.contains && !state.strip.contains(evt.target)) {
        closeStrip(false);
      }
      if (!state.open || !state.countdownTimer) return;
      if (isInsidePills(evt.target)) return;
      cancelCountdown();
    });
  }

  /* Wheel down over the player opens the strip; while it is open the wheel
     scrolls the rail instead of the page. */
  function bindWheel() {
    if (!stage || stage.__seekWheel) return;
    stage.__seekWheel = true;
    var fn = function (evt) {
      if (!state.open) return;
      if (state.strip) {
        // Wheel up closes the strip; wheel down scrolls the rail.
        if (evt.deltaY < 0 && Math.abs(evt.deltaY) >= Math.abs(evt.deltaX)) {
          if (evt.preventDefault) evt.preventDefault();
          closeStrip(true);
          return;
        }
        if (state.stripRail && Math.abs(evt.deltaY) >= Math.abs(evt.deltaX)) {
          state.stripRail.scrollLeft += evt.deltaY;
          if (evt.preventDefault) evt.preventDefault();
        }
        return;
      }
      if (evt.deltaY <= 0) return;
      // Hidden chrome: the wheel wakes the HUD and stops there, same rule as
      // the swipe and the ArrowDown key.
      if (chromeHidden()) {
        revealChrome();
        if (evt.preventDefault) evt.preventDefault();
        return;
      }
      if (Date.now() - state.stripClosedAt < STRIP_REOPEN_MS) return;
      if (!canOpenStrip(true)) return;
      if (!openStrip()) return;
      if (evt.preventDefault) evt.preventDefault();
    };
    try {
      stage.addEventListener('wheel', fn, { passive: false });
    } catch (e) {
      stage.addEventListener('wheel', fn, false);
    }
  }

  function isInsidePills(node) {
    return !!(state.pills && node && state.pills.contains && state.pills.contains(node));
  }

  /* --------------------------------------------------------- swipe gesture */

  /* One finger up opens the chapter rail, one finger down closes it. Pointer
     events are the primary path: on a real phone the browser used to take the
     vertical drag as a scroll/overscroll, fire touchcancel and kill the
     gesture before touchend ever ran (synthetic TouchEvents never did that).
     touch-action on .pl-stage now keeps the axis for us, so pointerup arrives
     with the finger. Additive only: a tap, a horizontal drag and anything that
     starts on the chrome is left exactly as it was. The touch listeners stay
     as a fallback for engines without PointerEvent. */

  function bindGestures() {
    if (!stage || stage.__seekGestures) return;
    stage.__seekGestures = true;
    if (window.PointerEvent) bindPointerSwipe();
    else bindTouchSwipe();
  }

  function bindPointerSwipe() {
    try {
      stage.addEventListener('pointerdown', onSwipeDown, { passive: true });
      // Non-passive: a recognised swipe cancels the default on the move.
      stage.addEventListener('pointermove', onSwipeMove, { passive: false });
    } catch (e) {
      stage.addEventListener('pointerdown', onSwipeDown, false);
      stage.addEventListener('pointermove', onSwipeMove, false);
    }
    stage.addEventListener('pointerup', onSwipeUp, false);
    stage.addEventListener('pointercancel', onSwipeCancel, false);
    // Capture phase: the finger that swiped must not also count as the click
    // on the video that toggles playback.
    stage.addEventListener('click', onSwipeClick, true);
    // Um toque na faixa e' do cartao, nunca do video: sem isso o mesmo clique
    // chega na maquina de toque do player e alterna play/pause depois do salto.
    stage.addEventListener('pointerdown', function (evt) {
      if (!state.strip) return;
      var node = evt && evt.target;
      if (node && state.strip.contains && state.strip.contains(node)) {
        evt.stopPropagation();
      }
    }, true);
  }

  function bindTouchSwipe() {
    try {
      stage.addEventListener('touchstart', onTouchStart, { passive: true });
      stage.addEventListener('touchmove', onTouchMove, { passive: false });
    } catch (e) {
      // Engines that reject the options object: touchmove has to keep the
      // default (non-passive) listener there so preventDefault still works.
      stage.addEventListener('touchstart', onTouchStart, false);
      stage.addEventListener('touchmove', onTouchMove, false);
    }
    stage.addEventListener('touchend', onTouchEnd, false);
    stage.addEventListener('touchcancel', onTouchCancel, false);
  }

  function resetSwipe() {
    state.swipeId = null;
    state.swipeArmed = false;
    state.swipeIdle = false;
    state.swipeLive = false;
    state.swipeX = 0;
    state.swipeY = 0;
  }

  function findTouch(list, id) {
    if (!list || !list.length || id === null || id === undefined) return null;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].identifier === id) return list[i];
    }
    return null;
  }

  /* Chrome that owns the gesture keeps it: the slider drags, the rail scrolls
     sideways, the pills and the subtitle menu click. */
  function swipeBlocked(node) {
    if (!node) return true;
    if (seek && seek.contains && seek.contains(node)) return true;
    if (controls && controls.contains && controls.contains(node)) return true;
    if (isInsidePills(node)) return true;
    if (state.strip && state.strip.contains && state.strip.contains(node)) return true;
    if (subsMenuOpen()) return true;
    return false;
  }

  /* Shared arm test: the player is open, the last swipe is not still cooling
     down and the gesture did not start on chrome that owns it. */
  function canStartSwipe(node) {
    if (!state.open) return false;
    if (Date.now() < state.swipeCooldownUntil) return false;
    return !swipeBlocked(node);
  }

  function armSwipe(id, x, y) {
    state.swipeId = id;
    state.swipeArmed = true;
    // Captured at the press, never at the release: player-ui.js reveals the
    // chrome on the first pointermove of the very gesture, so by pointerup the
    // stage may already be out of .is-idle. The gesture is judged on what the
    // finger found, which is the state the user saw.
    state.swipeIdle = chromeHidden();
    state.swipeX = Number(x) || 0;
    state.swipeY = Number(y) || 0;
  }

  function swipeDelta(x, y) {
    return {
      dx: (Number(x) || 0) - state.swipeX,
      dy: (Number(y) || 0) - state.swipeY
    };
  }

  /* Recognition, shared by both paths. Returns true once the move is live. */
  function trackSwipe(dx, dy, evt) {
    var ax = Math.abs(dx);
    var ay = Math.abs(dy);

    // A clear horizontal drag is never a swipe, not even later in the same
    // gesture: the seek bar and the rail keep their own paths.
    if (ax >= SWIPE_MIN_PX && ax > SWIPE_DOMINANCE * ay) {
      state.swipeArmed = false;
      return false;
    }
    if (ay < SWIPE_MIN_PX || ay <= SWIPE_DOMINANCE * ax) return false;

    state.swipeLive = true;
    // Only now, once the gesture is recognised, is the default cancelled.
    if (evt && evt.cancelable !== false && evt.preventDefault) evt.preventDefault();
    return true;
  }

  function onSwipeDown(evt) {
    resetSwipe();
    if (!evt) return;
    if (evt.isPrimary === false) return;                   // a second finger
    if (evt.pointerType === 'mouse') return;               // desktop: the wheel
    if (typeof evt.button === 'number' && evt.button > 0) return;
    if (!canStartSwipe(evt.target)) return;
    armSwipe(evt.pointerId, evt.clientX, evt.clientY);
  }

  function onSwipeMove(evt) {
    if (!state.swipeArmed || !evt) return;
    if (evt.pointerId !== state.swipeId) return;
    var d = swipeDelta(evt.clientX, evt.clientY);
    trackSwipe(d.dx, d.dy, evt);
  }

  /* pointerup is the one moment a pointer swipe may act; pointercancel means
     the browser took the gesture back (a scroll, a second finger, the element
     going away) and must never toggle anything. */
  function onSwipeUp(evt) {
    if (!state.swipeArmed || !evt || evt.pointerId !== state.swipeId) {
      resetSwipe();
      return;
    }
    finishSwipe(evt.clientX, evt.clientY);
  }

  function onSwipeCancel() {
    resetSwipe();
  }

  /* Touch input still synthesises a click after the finger lifts: swallow the
     one that belongs to the swipe (the picture click that toggles playback) so
     the rail does not open and pause the video in the same gesture. A pill or
     a chapter card keeps its own tap. */
  function onSwipeClick(evt) {
    if (Date.now() >= state.swipeTapUntil) return;
    var node = evt && evt.target;
    if (node) {
      if (isInsidePills(node)) return;
      if (state.strip && state.strip.contains && state.strip.contains(node)) return;
    }
    state.swipeTapUntil = 0;
    if (evt.preventDefault) evt.preventDefault();
    if (evt.stopPropagation) evt.stopPropagation();
  }

  /* One evaluation for both paths: recognise the end of the gesture, then act
     at most once. */
  function finishSwipe(x, y) {
    var d = swipeDelta(x, y);
    var ax = Math.abs(d.dx);
    var ay = Math.abs(d.dy);
    var armed = state.swipeArmed;
    var startedIdle = state.swipeIdle;
    resetSwipe();

    if (!armed) return;
    if (ay < SWIPE_MIN_PX) return;               // a tap
    if (ay <= SWIPE_DOMINANCE * ax) return;      // a horizontal drag
    if (Date.now() < state.swipeCooldownUntil) return;

    state.swipeCooldownUntil = Date.now() + SWIPE_COOLDOWN_MS;
    if (swipeRail(d.dy < 0 ? -1 : 1, startedIdle)) {
      state.swipeTapUntil = Date.now() + SWIPE_TAP_GUARD_MS;
    }
  }

  function onTouchStart(evt) {
    resetSwipe();
    if (!evt) return;
    var list = evt.changedTouches;
    if (!list || list.length !== 1) return;            // no finger, or a pinch
    if (evt.touches && evt.touches.length > 1) return;
    if (!canStartSwipe(evt.target)) return;
    var t = list[0];
    armSwipe(t.identifier, t.clientX, t.clientY);
  }

  function onTouchMove(evt) {
    if (!state.swipeArmed || !evt) return;
    var t = findTouch(evt.touches, state.swipeId) ||
      findTouch(evt.changedTouches, state.swipeId);
    if (!t) return;
    var d = swipeDelta(t.clientX, t.clientY);
    trackSwipe(d.dx, d.dy, evt);
  }

  function onTouchEnd(evt) {
    if (!state.swipeArmed || !evt) {
      resetSwipe();
      return;
    }
    var t = findTouch(evt.changedTouches, state.swipeId);
    if (!t) { resetSwipe(); return; }
    finishSwipe(t.clientX, t.clientY);
  }

  function onTouchCancel() {
    resetSwipe();
  }

  /* One swipe, one action: an open rail ignores swipe-up (it is already there)
     and a closed one ignores swipe-down. Returns true when it did something.

     The chrome comes first. A swipe-up that starts with the HUD hidden spends
     itself on bringing the HUD back and never opens the rail: the rail is a
     layer on top of the chrome, so it only answers a gesture the user began
     with the chrome already on screen. */
  function swipeRail(dir, startedIdle) {
    if (!state.open) return false;
    if (dir < 0) {
      if (state.strip) return false;
      if (startedIdle) {
        revealChrome();
        return true;      // it still acted: the tap behind it must be swallowed
      }
      if (Date.now() - state.stripClosedAt < STRIP_REOPEN_MS) return false;
      if (!canOpenStrip(true)) return false;
      return openStrip();
    }
    if (!state.strip) return false;
    closeStrip(true);
    return true;
  }

  function bindKeys() {
    window.addEventListener('keydown', onKeyCapture, true);

    // The on-screen −10/+10 buttons are discrete steps too: give them the same
    // tight snap window as the arrow keys.
    document.addEventListener('click', function (evt) {
      var node = evt && evt.target;
      if (!node || !node.closest) return;
      if (node.closest('#pl-back') || node.closest('#pl-fwd')) {
        state.keySeekUntil = Date.now() + SNAP_KEY_MS;
      }
    }, true);

    document.addEventListener('keydown', function (evt) {
      if (!state.open || state.strip) return;
      var key = evt.key;

      if (state.countdownTimer) {
        var activation = key === 'Enter' || key === ' ' || key === 'Spacebar';
        // Enter/Space on a pill must reach its click handler.
        if (!(activation && isInsidePills(evt.target))) cancelCountdown();
      }

      var active = document.activeElement;
      var tag = (active && active.tagName) || '';
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

      if (key === 'ArrowLeft' || key === 'ArrowRight') state.keySeekUntil = Date.now() + SNAP_KEY_MS;

      // A coluna vertical da HUD é do player-ui.js: ↑ de um botão vai para a
      // barra, ↑ da barra vai para a pill (quando existe) e ↓ da pill desce
      // para a barra. Aqui só sobra o caso de ninguém estar no comando: aí ↑
      // entrega o foco à pill visível.
      var ownsVertical = tag === 'BUTTON' || (active && active.id === 'pl-seek');
      if (key === 'ArrowUp' && !isInsidePills(active) && !ownsVertical) {
        var pill = visiblePill();
        if (pill && pill.focus) pill.focus();
      }
    });
  }

  /* Porta para a coluna da HUD: qual pill está na tela agora (se alguma). */
  function exposePills() {
    window.LPPills = {
      top: function () { return visiblePill(); },
      hide: function () { hideSkipIntro(); hideNext(); }
    };
  }

  function visiblePill() {
    if (state.btnNext && !state.btnNext.hidden) return state.btnNext;
    if (state.btnSkip && !state.btnSkip.hidden) return state.btnSkip;
    return null;
  }

  /* -------------------------------------------------------------------- init */

  function init() {
    exposeStrip();
    exposePills();
    ensureStyles();
    ensureNodes();
    bindKeys();
    watchSubsMenu();
    watchPlayer();
    pollForLp();
    window.addEventListener('resize', function () {
      positionPills();
      positionStrip();
      hidePreview();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
