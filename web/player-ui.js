/* Player skin: fullscreen overlay chrome around the existing <video>.
   Owns only presentation and player controls (play/pause, seek, +/-10s,
   keyboard and TV remote). Stream loading stays in app.js. */
(function () {
  'use strict';

  var IDLE_MS = 3500;
  var SEEK_STEP = 10;

  function $(id) { return document.getElementById(id); }

  var root = $('player');
  var stage = $('pl-stage');
  var video = $('video');
  var seek = $('pl-seek');
  var played = $('pl-seek-played');
  var bufferedEl = $('pl-seek-buffer');
  var thumb = $('pl-seek-thumb');
  var timeNow = $('pl-time-now');
  var timeTotal = $('pl-time-total');
  var btnPlay = $('pl-play');
  var btnBig = $('pl-big-play');
  var btnBack = $('pl-back');
  var btnFwd = $('pl-fwd');
  var btnClose = $('player-close');
  var titleEl = $('player-title');
  var hintEl = $('player-hint');
  var retryBtn = $('player-retry');

  if (!root || !video || !seek) return;

  var idleTimer = null;
  var dragging = false;

  var TECHNICAL = /(2160p|1080p|720p|480p|hevc|h\.?26[45]|x26[45]|avc|aac|ac3|eac3|flac|opus|10bit|8bit|web-?dl|bluray|bdrip|remux|hdr|repack)/i;

  /* Filenames are not titles: drop the extension and the technical brackets,
     keep the release group and the readable words. */
  function prettyName(raw) {
    var name = String(raw || '').trim();
    if (!name) return name;
    var groups = name.match(/\[[^\]]*\]/g) || [];
    groups.forEach(function (g) {
      var inner = g.slice(1, -1);
      if (TECHNICAL.test(inner) || /^[0-9a-f]{8}$/i.test(inner)) {
        name = name.replace(g, ' ');
      }
    });
    name = name.replace(/\.[a-z0-9]{2,4}$/i, '');
    name = name.replace(/\s{2,}/g, ' ').replace(/[\s\-–]+$/, '').trim();
    return name || String(raw).trim();
  }

  function applyTitle() {
    if (!titleEl) return;
    var raw = titleEl.getAttribute('data-raw');
    if (raw === null || titleEl.textContent !== prettyName(raw)) {
      raw = titleEl.textContent;
      titleEl.setAttribute('data-raw', raw);
    }
    var pretty = prettyName(titleEl.getAttribute('data-raw'));
    if (titleEl.textContent !== pretty) titleEl.textContent = pretty;
    titleEl.title = titleEl.getAttribute('data-raw');
  }

  function syncRetry() {
    if (!retryBtn || !hintEl) return;
    var show = !hintEl.hidden && /tentar de novo/i.test(hintEl.textContent);
    retryBtn.hidden = !show;
  }

  /* --------------------------------------------------------------- helpers */

  function isOpen() { return !root.hidden; }

  function duration() {
    var d = video.duration;
    if (isFinite(d) && d > 0) return d;
    // Growing EVENT playlist: duration is Infinity until the remuxer ends it,
    // so fall back to the furthest buffered point the viewer can reach.
    try {
      if (video.buffered && video.buffered.length) {
        return video.buffered.end(video.buffered.length - 1);
      }
    } catch (e) { /* noop */ }
    return 0;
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

  // Writing the same text back into the DOM re-creates the text node, which
  // wakes the MutationObserver below and loops forever. Compare first.
  function setText(node, value) {
    if (node && node.textContent !== value) node.textContent = value;
  }

  function syncPlayState() {
    var playing = !video.paused && !video.ended;
    root.classList.toggle('is-playing', playing);
    btnPlay.setAttribute('aria-label', playing ? 'Pausar' : 'Reproduzir');
  }

  function renderProgress() {
    var total = duration();
    var now = video.currentTime || 0;
    var pct = total > 0 ? Math.min(100, (now / total) * 100) : 0;
    played.style.width = pct + '%';
    thumb.style.left = pct + '%';
    setText(timeNow, fmt(now));
    setText(timeTotal, total > 0 ? (isFinite(video.duration) ? fmt(total) : fmt(total) + '+') : '--:--');
    seek.setAttribute('aria-valuenow', String(Math.round(pct)));
    seek.setAttribute('aria-valuetext', fmt(now) + ' de ' + (timeTotal.textContent || ''));

    var bufEnd = 0;
    try {
      for (var i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= now + 0.5 && video.buffered.end(i) >= now) {
          bufEnd = video.buffered.end(i);
          break;
        }
      }
      if (!bufEnd && video.buffered.length) {
        bufEnd = video.buffered.end(video.buffered.length - 1);
      }
    } catch (e) { /* noop */ }
    bufferedEl.style.width = (total > 0 ? Math.min(100, (bufEnd / total) * 100) : 0) + '%';
  }

  function seekToRatio(ratio) {
    var total = duration();
    if (!total || !isFinite(total)) return;
    var target = Math.max(0, Math.min(total, ratio * total));
    try { video.currentTime = target; } catch (e) { /* noop */ }
    renderProgress();
  }

  function toggle() {
    if (video.paused || video.ended) {
      var p = video.play();
      if (p && typeof p.catch === 'function') p.catch(function () { /* noop */ });
    } else {
      video.pause();
    }
  }

  function nudge(seconds) {
    var total = duration();
    var target = (video.currentTime || 0) + seconds;
    if (target < 0) target = 0;
    if (total && isFinite(total) && target > total) target = total;
    try { video.currentTime = target; } catch (e) { /* noop */ }
    renderProgress();
  }

  /* -------------------------------------------------------- idle / visibility */

  function showControls() {
    stage.classList.remove('is-idle');
    if (idleTimer) window.clearTimeout(idleTimer);
    idleTimer = null;
    if (video.paused || video.ended) return;      // paused: keep them up
    idleTimer = window.setTimeout(function () {
      if (!isOpen() || dragging) return;
      if (video.paused || video.ended) return;
      if (document.activeElement === btnPlay) return;
      stage.classList.add('is-idle');
    }, IDLE_MS);
  }

  function activity() { showControls(); }

  /* ------------------------------------------------------------------ events */

  btnPlay.addEventListener('click', function (e) { e.stopPropagation(); toggle(); });
  btnBig.addEventListener('click', function (e) { e.stopPropagation(); toggle(); });
  btnBack.addEventListener('click', function (e) { e.stopPropagation(); nudge(-SEEK_STEP); activity(); });
  btnFwd.addEventListener('click', function (e) { e.stopPropagation(); nudge(SEEK_STEP); activity(); });
  btnClose.addEventListener('click', function () { if (idleTimer) window.clearTimeout(idleTimer); });

  video.addEventListener('play', function () { syncPlayState(); showControls(); });
  video.addEventListener('pause', function () { syncPlayState(); showControls(); });
  video.addEventListener('ended', function () { syncPlayState(); showControls(); });
  video.addEventListener('timeupdate', renderProgress);
  video.addEventListener('progress', renderProgress);
  video.addEventListener('loadedmetadata', renderProgress);
  video.addEventListener('durationchange', renderProgress);
  video.addEventListener('seeking', renderProgress);
  video.addEventListener('click', function () { activity(); });

  function ratioFromEvent(evt) {
    var rect = seek.getBoundingClientRect();
    if (!rect.width) return 0;
    var x = (evt.touches && evt.touches[0] ? evt.touches[0].clientX : evt.clientX) - rect.left;
    return Math.max(0, Math.min(1, x / rect.width));
  }

  seek.addEventListener('pointerdown', function (evt) {
    dragging = true;
    seek.setPointerCapture && seek.setPointerCapture(evt.pointerId);
    seekToRatio(ratioFromEvent(evt));
  });

  seek.addEventListener('pointermove', function (evt) {
    if (!dragging) return;
    seekToRatio(ratioFromEvent(evt));
  });

  seek.addEventListener('pointerup', function () {
    dragging = false;
    showControls();
  });

  stage.addEventListener('pointermove', activity);
  stage.addEventListener('pointerdown', activity);
  stage.addEventListener('touchstart', activity, { passive: true });

  /* ------------------------------------------------- remote / keyboard mapping */

  var subsSel = $('subs-select');
  var modeHls = $('mode-hls');
  var modeDirect = $('mode-direct');

  function focusRing() {
    return [btnBack, btnPlay, btnFwd, subsSel, modeHls, modeDirect, btnClose].filter(function (el) {
      return el && !el.hidden && !el.disabled && el.offsetParent !== null;
    });
  }

  function moveFocus(delta) {
    var ring = focusRing();
    if (!ring.length) return;
    var i = ring.indexOf(document.activeElement);
    var next = i < 0 ? (delta > 0 ? 0 : ring.length - 1) : (i + delta + ring.length) % ring.length;
    ring[next].focus();
  }

  document.addEventListener('keydown', function (evt) {
    if (!isOpen()) return;

    var key = evt.key;
    var code = evt.keyCode;
    var active = document.activeElement;
    var tag = (active && active.tagName) || '';
    var typing = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
    var onControl = tag === 'BUTTON' || typing;

    // webOS back button.
    if (code === 461 || key === 'Escape') {
      evt.preventDefault();
      btnClose.click();
      return;
    }

    // A focused control owns the arrows, so a D-pad can walk the chrome.
    if (onControl) {
      if (key === 'ArrowRight') { evt.preventDefault(); moveFocus(1); return; }
      if (key === 'ArrowLeft') { evt.preventDefault(); moveFocus(-1); return; }
      if (key === 'ArrowUp') {
        evt.preventDefault();
        if (active && active.blur) active.blur();   // arrows go back to seeking
        showControls();
        return;
      }
      if (key === 'ArrowDown') { evt.preventDefault(); showControls(); return; }
      return;   // Enter/Space keep their native activation
    }

    if (key === 'ArrowLeft') {
      evt.preventDefault(); nudge(-SEEK_STEP); activity(); return;
    }

    if (key === 'ArrowRight') {
      evt.preventDefault(); nudge(SEEK_STEP); activity(); return;
    }

    if (key === 'ArrowDown') {
      evt.preventDefault();
      showControls();
      btnPlay.focus();
      return;
    }

    if (key === 'ArrowUp') {
      evt.preventDefault();
      showControls();
      return;
    }

    if (key === ' ' || key === 'Enter') {
      evt.preventDefault();
      toggle();
      activity();
    }
  });

  /* Narrow observers only: a subtree-wide observer plus unconditional DOM
     writes is what turns a progress tick into an infinite mutation loop. */
  new MutationObserver(function () {
    if (!isOpen()) {
      stage.classList.add('is-idle');
      return;
    }
    syncPlayState();
    renderProgress();
    showControls();
  }).observe(root, { attributes: true, attributeFilter: ['hidden'] });

  if (titleEl) {
    new MutationObserver(applyTitle).observe(titleEl, {
      childList: true,
      characterData: true,
      subtree: true
    });
  }

  if (hintEl) {
    new MutationObserver(syncRetry).observe(hintEl, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden']
    });
  }

  applyTitle();
  syncRetry();
  syncPlayState();
  renderProgress();
})();
