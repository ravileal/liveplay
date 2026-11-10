/* Seek bar extras: chapter ticks, hover frame preview, skip-intro and
   next-episode pills, and a download-progress ring around the centre play
   button. Presentation only; stream loading stays in app.js.

   Everything here is injected at runtime: this file never requires markup
   changes in index.html. It consumes window.LP defensively (the page may
   load this script before the player does) and degrades to a no-op when the
   player elements are absent. ES5 syntax only: this also runs on an LG TV
   browser. */
(function () {
  'use strict';

  var TORRENTS_MS = 2000;       // /api/torrents poll
  var PREVIEW_DELAY_MS = 150;   // hover thumbnail debounce
  var LP_WAIT_MS = 5000;        // how long to wait for window.LP
  var LP_POLL_MS = 100;
  var RESOLVE_TRIES = 12;       // current() may lag the open event
  var RESOLVE_MS = 100;
  var COUNTDOWN_S = 10;
  var SUPPRESS_MS = 30000;
  var TAIL_S = 45;              // next-episode fallback window
  var RING_RADIUS = 54;         // circle r in the 120x120 viewBox
  var RING_CIRC = 2 * Math.PI * RING_RADIUS;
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
    markers: null,
    markersKey: '',
    markersCache: {},
    ring: null,
    arc: null,
    ringLabel: null,
    centerMarked: false,
    preview: null,
    previewImg: null,
    previewTime: null,
    previewChapter: null,
    previewTimer: null,
    previewReq: 0,
    previewDragging: false,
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

    bindMedia();
    bindSeek();
    bindStage();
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

  function buildPreview() {
    var card = el('div', 'seek-preview');
    card.id = 'seek-preview';
    card.hidden = true;

    var img = el('img');
    img.id = 'seek-preview-img';
    img.alt = '';
    img.hidden = true;
    img.setAttribute('draggable', 'false');

    var meta = el('div', 'seek-preview-meta');
    var time = el('span', 'seek-preview-time');
    time.textContent = '0:00';
    var chapter = el('span', 'seek-preview-chapter');
    chapter.hidden = true;
    meta.appendChild(time);
    meta.appendChild(chapter);

    card.appendChild(img);
    card.appendChild(meta);
    seek.appendChild(card);

    state.preview = card;
    state.previewImg = img;
    state.previewTime = time;
    state.previewChapter = chapter;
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
    var cr = controls.getBoundingClientRect();
    if (!sr.height || !cr.height) return;
    var bottom = Math.max(12, sr.bottom - cr.top + 12);
    var right = Math.max(0, sr.right - cr.right);
    state.pills.style.bottom = bottom + 'px';
    state.pills.style.right = right + 'px';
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

  /* ------------------------------------------------------------- open/close */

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

    hidePreview();
    hideNext();
    hideSkipIntro();
    clearCountdown();
    removeTicks();
    state.file = file;
    state.percent = null;
    state.markers = null;
    state.markersKey = key;
    state.nextFile = getNext();
    state.nextVisible = false;
    state.nextShownKey = '';
    state.suppressUntil = 0;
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
    if (!state.open && !state.ring && !state.preview && !state.pills) return;
    state.open = false;
    state.token++;
    state.file = null;
    state.markers = null;
    state.markersKey = '';
    state.percent = null;
    state.buffering = false;
    state.playing = false;
    state.nextFile = null;
    state.nextVisible = false;
    state.nextShownKey = '';
    state.suppressUntil = 0;
    state.previewDragging = false;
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
    hidePreview();
    removeTicks();

    if (state.ring && center) center.classList.remove('seek-ring-on');
    state.centerMarked = false;
    removeNode(state.ring);
    removeNode(state.preview);
    removeNode(state.pills);
    state.ring = null;
    state.arc = null;
    state.ringLabel = null;
    state.preview = null;
    state.previewImg = null;
    state.previewTime = null;
    state.previewChapter = null;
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
    drawTicks();
    updateSkipIntro();
    updateNext();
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

  function chapterAt(t) {
    var m = state.markers;
    if (!m || !m.chapters.length) return '';
    var found = '';
    for (var i = 0; i < m.chapters.length; i++) {
      if (m.chapters[i].start <= t + 0.001) found = m.chapters[i].title;
      else break;
    }
    return found;
  }

  function totalDuration() {
    var m = state.markers;
    if (m && m.duration > 0) return m.duration;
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
    if (!state.open || state.percent === null) {
      hideRing();
      return;
    }
    var complete = state.percent >= 0.999;
    if (complete && !state.buffering) {   // done and healthy: ring is noise
      hideRing();
      return;
    }

    state.ring.hidden = false;
    if (center && !state.centerMarked) {
      center.classList.add('seek-ring-on');
      state.centerMarked = true;
    }
    if (state.arc) {
      state.arc.style.strokeDashoffset = String(RING_CIRC * (1 - state.percent));
    }
    if (state.ringLabel) {
      var text = Math.round(state.percent * 100) + '%';
      if (state.ringLabel.textContent !== text) state.ringLabel.textContent = text;
      state.ringLabel.title = text + ' baixado';
    }
    state.ring.classList.toggle('is-slim', state.playing && !state.buffering);
    state.ring.classList.toggle('is-buffering', state.buffering);
  }

  function hideRing() {
    if (state.ring) state.ring.hidden = true;
    if (center && state.centerMarked) {
      center.classList.remove('seek-ring-on');
      state.centerMarked = false;
    }
  }

  function setBuffering(on) {
    if (state.buffering === on) return;
    state.buffering = on;
    renderRing();
  }

  function setPlaying(on) {
    if (state.playing === on) return;
    state.playing = on;
    renderRing();
  }

  /* ---------------------------------------------------------------- preview */

  function bindSeek() {
    if (!seek || seek.__seekExtras) return;
    seek.__seekExtras = true;

    seek.addEventListener('pointermove', onSeekMove);
    seek.addEventListener('pointerleave', hidePreview);
    seek.addEventListener('pointerdown', function () {
      state.previewDragging = true;
      hidePreview();
    });
    seek.addEventListener('pointerup', function () {
      state.previewDragging = false;
    });
    seek.addEventListener('pointercancel', function () {
      state.previewDragging = false;
      hidePreview();
    });
    window.addEventListener('pointerup', function () {
      state.previewDragging = false;
    });

    /* Do not preventDefault anywhere: player-ui.js owns seeking from these
       same pointer events and must keep receiving them untouched. */
  }

  function onSeekMove(evt) {
    if (!state.open || !state.preview || !seek || !video) return;
    if (state.previewDragging) { hidePreview(); return; }
    if (evt.pointerType === 'touch') return;

    var rect = seek.getBoundingClientRect();
    if (!rect.width) { hidePreview(); return; }
    var total = totalDuration();
    if (!total) { hidePreview(); return; }

    var x = evt.clientX - rect.left;
    var ratio = Math.max(0, Math.min(1, x / rect.width));
    var t = ratio * total;

    var width = state.preview.offsetWidth || 176;
    var edge = Math.min(width / 2, rect.width / 2);
    var left = Math.max(edge, Math.min(rect.width - edge, x));
    state.preview.style.left = left + 'px';

    if (state.previewTime) state.previewTime.textContent = fmt(t);
    var title = chapterAt(t);
    if (state.previewChapter) {
      if (title) {
        if (state.previewChapter.textContent !== title) {
          state.previewChapter.textContent = title;
        }
        state.previewChapter.hidden = false;
      } else {
        state.previewChapter.hidden = true;
      }
    }
    state.preview.hidden = false;
    scheduleThumb(t);
  }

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

    var card = state.preview;
    var req = ++state.previewReq;

    img.onload = function () {
      if (req !== state.previewReq || !state.open) return;
      img.hidden = false;
      if (card) card.classList.remove('is-no-thumb');
    };
    img.onerror = function () {
      if (req !== state.previewReq) return;
      // 503 (bytes not downloaded yet) and 404: card keeps time + chapter.
      img.hidden = true;
      if (card) card.classList.add('is-no-thumb');
    };
    img.src = '/thumb/' + encodeURIComponent(file.hash) + '/' +
      file.index + '?t=' + Math.floor(t);
  }

  function hidePreview() {
    if (state.previewTimer) {
      window.clearTimeout(state.previewTimer);
      state.previewTimer = null;
    }
    state.previewReq++;
    if (state.preview) state.preview.hidden = true;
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
    state.btnSkip.hidden = !show;
    if (show) positionPills();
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
    state.nextVisible = true;
    state.nextShownKey = key;
    state.btnNext.hidden = false;
    state.btnNext.textContent = NEXT_TEXT;
    state.btnNext.setAttribute('aria-label', NEXT_TEXT);
    positionPills();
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

  /* ----------------------------------------------------------------- events */

  function bindMedia() {
    if (!video || video.__seekExtras) return;
    video.__seekExtras = true;

    video.addEventListener('play', function () { setPlaying(true); });
    video.addEventListener('pause', function () {
      setPlaying(false);
      setBuffering(false);
    });
    video.addEventListener('ended', function () {
      setPlaying(false);
      updateSkipIntro();
      updateNext();
    });
    video.addEventListener('waiting', function () { setBuffering(true); });
    video.addEventListener('stalled', function () { setBuffering(true); });
    video.addEventListener('playing', function () { setBuffering(false); });
    video.addEventListener('canplay', function () { setBuffering(false); });
    video.addEventListener('canplaythrough', function () { setBuffering(false); });
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('seeking', onTime);
    video.addEventListener('seeked', onTime);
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
  }

  function bindStage() {
    if (!stage || stage.__seekExtras) return;
    stage.__seekExtras = true;
    stage.addEventListener('pointerdown', function (evt) {
      if (!state.open || !state.countdownTimer) return;
      if (isInsidePills(evt.target)) return;
      cancelCountdown();
    });
  }

  function isInsidePills(node) {
    return !!(state.pills && node && state.pills.contains && state.pills.contains(node));
  }

  function bindKeys() {
    document.addEventListener('keydown', function (evt) {
      if (!state.open) return;
      var key = evt.key;

      if (state.countdownTimer) {
        var activation = key === 'Enter' || key === ' ' || key === 'Spacebar';
        // Enter/Space on a pill must reach its click handler.
        if (!(activation && isInsidePills(evt.target))) cancelCountdown();
      }

      var active = document.activeElement;
      var tag = (active && active.tagName) || '';
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

      if (key === 'ArrowUp' && !isInsidePills(active)) {
        var pill = visiblePill();
        if (pill && pill.focus) pill.focus();
      } else if (key === 'ArrowDown' && isInsidePills(active)) {
        var play = $('pl-play');
        if (play && play.focus) play.focus();
      }
    });
  }

  function visiblePill() {
    if (state.btnNext && !state.btnNext.hidden) return state.btnNext;
    if (state.btnSkip && !state.btnSkip.hidden) return state.btnSkip;
    return null;
  }

  /* -------------------------------------------------------------------- init */

  function init() {
    ensureStyles();
    ensureNodes();
    bindKeys();
    watchPlayer();
    pollForLp();
    window.addEventListener('resize', positionPills);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
