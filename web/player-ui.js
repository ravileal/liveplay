/* Player skin: fullscreen overlay chrome around the existing <video>.
   Owns only presentation and player controls (play/pause, seek, +/-10s,
   keyboard and TV remote, subtitle menu). Stream loading stays in app.js. */
(function () {
  'use strict';

  var IDLE_MS = 1500;
  var SEEK_STEP = 10;
  var AUTH_KEY_TRIES = 12;       // window.LP.current() may lag the open event
  var AUTH_KEY_MS = 250;
  var AUTH_TRIES = 8;            // the server probes the file lazily: retry
  var AUTH_RETRY_MS = 400;
  var AUTH_RETRY_MAX_MS = 2000;
  var AUTH_SLACK_S = 2;          // hls.js may report the true duration late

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

  /* ---------------------------------------------------- authoritative length
     The HLS playlist is an EVENT list that keeps growing while ffmpeg produces
     segments, so video.duration is Infinity (or a few seconds) for most of the
     download. The server already knows the real length: /markers/<hash>/<index>
     probes the file once and answers {duration: seconds}. Fetch it when a file
     opens and use it as the total for the label, the bar and every clamp, so
     the bar is the episode's timeline from the first frame instead of a total
     that climbs under the viewer. */

  var auth = {
    key: '',            // 'hash:index' the duration below belongs to
    duration: 0,        // authoritative total in seconds; 0 = unknown
    timer: null
  };

  function clearAuthTimer() {
    if (auth.timer) {
      window.clearTimeout(auth.timer);
      auth.timer = null;
    }
  }

  function resetAuth() {
    clearAuthTimer();
    auth.key = '';
    auth.duration = 0;
  }

  function currentKey() {
    var lp = window.LP;
    if (lp && typeof lp.current === 'function') {
      try {
        var cur = lp.current();
        if (cur && cur.hash) {
          return String(cur.hash) + ':' + (Number(cur.index) || 0);
        }
      } catch (e) { /* fall through to the src probe */ }
    }
    // Fallback: app.js loads /hls|/stream/{hash}/{index}/… (hls.js uses a blob
    // URL, so this only helps in direct mode).
    var src = video ? (video.currentSrc || video.getAttribute('src') || '') : '';
    var m = String(src).match(/\/(?:hls|stream)\/([0-9a-f]{32,40})\/(\d+)(?:[\/?]|$)/i);
    if (m) return m[1] + ':' + (Number(m[2]) || 0);
    return '';
  }

  function knownTotal() {
    var key = currentKey();
    if (key && key === auth.key && auth.duration > 0) return auth.duration;
    return 0;
  }

  function fetchJSON(url) {
    if (typeof window.fetch !== 'function' || typeof window.Promise !== 'function') return null;
    try {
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
    } catch (e) {
      return null;
    }
  }

  /* One request per opened file (plus bounded retries while the server is
     still probing), never a poll: the duration of a file cannot change. */
  function loadAuth(key, attempt) {
    var parts = key.split(':');
    var hash = parts[0];
    var index = parts[1] || '0';
    var p = fetchJSON('/markers/' + encodeURIComponent(hash) + '/' + index);
    if (!p) return;      // no fetch here: keep today's behaviour
    p.then(function (data) {
      if (data) return data;
      // Tolerate the long route some server builds expose.
      return fetchJSON('/api/torrents/' + encodeURIComponent(hash) + '/' + index +
        '/markers');
    }).then(function (data) {
      if (auth.key !== key) return;              // switched away meanwhile
      var d = data ? Number(data.duration) : 0;
      if (isFinite(d) && d > 0) {
        auth.duration = d;
        renderProgress();
        return;
      }
      // 404 or duration 0: the probe ran before the file head arrived.
      if (attempt + 1 >= AUTH_TRIES) return;
      clearAuthTimer();
      auth.timer = window.setTimeout(function () {
        auth.timer = null;
        if (auth.key === key) loadAuth(key, attempt + 1);
      }, Math.min(AUTH_RETRY_MAX_MS, AUTH_RETRY_MS * (attempt + 1)));
    });
  }

  /* The key is the file identity: an open resets it, and a next-episode switch
     (window.LP.open() keeps #player visible, so only loadedmetadata reports it)
     changes it, which triggers exactly one new fetch. */
  function resolveAuth(attempt) {
    var key = currentKey();
    if (!key) {
      if (!isOpen() || attempt >= AUTH_KEY_TRIES) return;
      clearAuthTimer();
      auth.timer = window.setTimeout(function () {
        auth.timer = null;
        resolveAuth(attempt + 1);
      }, AUTH_KEY_MS);
      return;
    }
    if (key === auth.key) return;   // known file: loadAuth owns any retry
    clearAuthTimer();
    auth.key = key;
    auth.duration = 0;
    loadAuth(key, 0);
    renderProgress();
  }

  /* seek-extras.js reads the same endpoint for chapters; when its answer lands
     first we take it instead of asking the server again. The key is checked
     against the live file so a late answer never lands on the next episode. */
  window.LPTime = {
    duration: function () { return knownTotal(); },
    set: function (seconds, key) {
      var live = currentKey();
      var d = Number(seconds);
      if (!live || !isFinite(d) || d <= 0) return;
      if (key && String(key) !== live) return;
      if (live === auth.key && auth.duration > 0) return;
      clearAuthTimer();
      auth.key = live;
      auth.duration = d;
      renderProgress();
    }
  };

  function exactTotal() {
    if (knownTotal() > 0) return true;
    return isFinite(video.duration) && video.duration > 0;
  }

  function duration() {
    var total = knownTotal();
    var d = video.duration;
    var finite = isFinite(d) && d > 0;
    if (total > 0) {
      // hls.js sometimes learns the real length once the remuxer has the whole
      // timeline; trust it only when it agrees with the probe.
      if (finite && d > total && d - total <= AUTH_SLACK_S) return d;
      return total;
    }
    if (finite) return d;
    // Growing EVENT playlist and no authoritative value yet: the furthest
    // buffered point is the best the viewer can reach.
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
    if (btnPlay) btnPlay.setAttribute('aria-label', playing ? 'Pausar' : 'Reproduzir');
  }

  function renderProgress() {
    var total = duration();
    var now = video.currentTime || 0;
    var pct = total > 0 ? Math.min(100, (now / total) * 100) : 0;
    played.style.width = pct + '%';
    thumb.style.left = pct + '%';
    setText(timeNow, fmt(now));
    setText(timeTotal, total > 0 ? fmt(total) + (exactTotal() ? '' : '+') : '--:--');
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

  /* ------------------------------------------------------ subtitle dropdown */

  var subsSel = $('subs-select');
  var subsWrap = $('pl-subs');
  var subsBtn = $('subs-toggle');
  var subsMenu = $('subs-menu');
  var subsCurrent = $('subs-current');

  var menuOpen = false;
  var menuIndex = 0;
  var items = [];
  var subsKey = '';

  function optionsKey() {
    if (!subsSel) return '';
    var parts = [];
    for (var i = 0; i < subsSel.options.length; i++) {
      parts.push(subsSel.options[i].value + '\u0001' + subsSel.options[i].textContent);
    }
    return parts.join('\u0002');
  }

  function markSelection() {
    if (!subsSel) return;
    var value = subsSel.value;
    var label = '';
    var found = false;
    for (var i = 0; i < items.length; i++) {
      var isOn = items[i].getAttribute('data-value') === value;
      items[i].classList.toggle('is-selected', isOn);
      items[i].setAttribute('aria-selected', isOn ? 'true' : 'false');
      if (isOn) {
        label = items[i].getAttribute('data-label') || '';
        found = true;
      }
    }
    if (!found && items.length) {
      label = items[0].getAttribute('data-label') || '';
      items[0].classList.add('is-selected');
      items[0].setAttribute('aria-selected', 'true');
    }
    // '-1' is app.js' "Desligada" option: the icon goes muted for it.
    if (subsWrap) subsWrap.classList.toggle('is-on', found && value !== '-1');
    if (subsCurrent) subsCurrent.textContent = label || 'Legendas';
    if (subsBtn) subsBtn.title = label || '';
  }

  function buildMenu() {
    if (!subsMenu || !subsSel) return;
    subsMenu.textContent = '';
    items = [];

    for (var i = 0; i < subsSel.options.length; i++) {
      var opt = subsSel.options[i];
      var li = document.createElement('li');
      li.className = 'pl-menu-item';
      li.id = 'pl-sub-opt-' + i;
      li.setAttribute('role', 'option');
      li.setAttribute('tabindex', '-1');
      li.setAttribute('data-value', opt.value);
      li.setAttribute('data-label', opt.textContent || '');
      li.setAttribute('aria-selected', 'false');

      var span = document.createElement('span');
      span.className = 'pl-menu-text';
      span.textContent = opt.textContent || '';
      li.appendChild(span);

      li.addEventListener('click', function (evt) {
        evt.stopPropagation();
        choose(this.getAttribute('data-value'));
      });

      subsMenu.appendChild(li);
      items.push(li);
    }
  }

  function syncSubs() {
    if (!subsSel || !subsWrap) return;
    var visible = !subsSel.hidden && subsSel.options.length > 0;
    subsWrap.hidden = !visible;
    if (!visible) {
      closeMenu(false);
      return;
    }
    var key = optionsKey();
    if (key !== subsKey) {
      subsKey = key;
      buildMenu();
      if (menuOpen) {
        if (items.length) highlight(Math.min(menuIndex, items.length - 1));
        else closeMenu(true);
      }
    }
    markSelection();
  }

  function selectedIndex() {
    if (!subsSel) return 0;
    var value = subsSel.value;
    for (var i = 0; i < items.length; i++) {
      if (items[i].getAttribute('data-value') === value) return i;
    }
    return 0;
  }

  function highlight(index) {
    if (!items.length) return;
    if (index < 0) index = items.length - 1;
    if (index >= items.length) index = 0;
    menuIndex = index;
    for (var i = 0; i < items.length; i++) {
      items[i].classList.toggle('is-focus', i === index);
    }
    if (subsMenu) subsMenu.setAttribute('aria-activedescendant', items[index].id);
    try { items[index].focus({ preventScroll: true }); } catch (e) {
      try { items[index].focus(); } catch (e2) { /* noop */ }
    }
  }

  function openMenu() {
    if (!subsBtn || !subsMenu || !items.length) return;
    menuOpen = true;
    subsMenu.hidden = false;
    subsBtn.setAttribute('aria-expanded', 'true');
    if (subsWrap) subsWrap.classList.add('is-open');
    showControls();
    highlight(selectedIndex());
  }

  function closeMenu(focusButton) {
    if (!menuOpen) return;
    menuOpen = false;
    if (subsMenu) subsMenu.hidden = true;
    if (subsBtn) subsBtn.setAttribute('aria-expanded', 'false');
    if (subsWrap) subsWrap.classList.remove('is-open');
    if (focusButton && subsBtn) {
      try { subsBtn.focus(); } catch (e) { /* noop */ }
    }
    if (isOpen()) showControls();
  }

  /* The native <select> is the source of truth for app.js; the custom menu
     mirrors the choice back into it and fires a bubbling 'change'. */
  function choose(value) {
    if (!subsSel) return;
    if (subsSel.value !== value) {
      subsSel.value = value;
      var sent = false;
      try {
        subsSel.dispatchEvent(new Event('change', { bubbles: true }));
        sent = true;
      } catch (e) { sent = false; }
      if (!sent) {
        var evt = document.createEvent('HTMLEvents');
        evt.initEvent('change', true, false);
        subsSel.dispatchEvent(evt);
      }
    }
    closeMenu(true);
    syncSubs();
  }

  function chooseHighlighted() {
    if (!items.length) return;
    var li = items[menuIndex] || items[0];
    if (li) choose(li.getAttribute('data-value'));
  }

  if (subsBtn) {
    subsBtn.addEventListener('click', function (evt) {
      evt.stopPropagation();
      if (menuOpen) closeMenu(true);
      else openMenu();
    });
  }

  if (subsSel) {
    subsSel.addEventListener('change', syncSubs);
    if (window.MutationObserver) {
      new MutationObserver(syncSubs).observe(subsSel, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['hidden']
      });
    }
  }

  window.addEventListener('pointerdown', function (evt) {
    if (!menuOpen) return;
    if (subsWrap && subsWrap.contains(evt.target)) return;
    closeMenu(false);
  }, true);

  /* -------------------------------------------------------- idle / visibility */

  function showControls() {
    stage.classList.remove('is-idle');
    if (idleTimer) window.clearTimeout(idleTimer);
    idleTimer = null;
    if (video.paused || video.ended) return;      // paused: keep them up
    if (menuOpen || dragging) return;             // interaction in progress
    idleTimer = window.setTimeout(function () {
      if (!isOpen() || dragging || menuOpen) return;
      if (video.paused || video.ended) return;
      stage.classList.add('is-idle');
    }, IDLE_MS);
  }

  function activity() { showControls(); }

  /* ------------------------------------------------------------------ events */

  btnPlay.addEventListener('click', function (e) { e.stopPropagation(); toggle(); });
  btnBig.addEventListener('click', function (e) { e.stopPropagation(); toggle(); });
  if (btnBack) btnBack.addEventListener('click', function (e) { e.stopPropagation(); nudge(-SEEK_STEP); activity(); });
  if (btnFwd) btnFwd.addEventListener('click', function (e) { e.stopPropagation(); nudge(SEEK_STEP); activity(); });
  if (btnClose) btnClose.addEventListener('click', function () { if (idleTimer) window.clearTimeout(idleTimer); });

  video.addEventListener('play', function () { syncPlayState(); showControls(); });
  video.addEventListener('pause', function () { syncPlayState(); showControls(); });
  video.addEventListener('ended', function () { syncPlayState(); showControls(); });
  video.addEventListener('timeupdate', renderProgress);
  video.addEventListener('progress', renderProgress);
  video.addEventListener('loadedmetadata', function () {
    resolveAuth(0);      // an episode switch keeps #player visible
    renderProgress();
  });
  video.addEventListener('durationchange', function () {
    resolveAuth(0);
    renderProgress();
  });
  video.addEventListener('seeking', renderProgress);

  // A click on the picture surface (never on the chrome) toggles playback.
  video.addEventListener('click', function () { toggle(); activity(); });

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
  stage.addEventListener('mouseenter', activity);
  stage.addEventListener('touchstart', activity, { passive: true });

  /* ------------------------------------------------- remote / keyboard mapping */

  function focusRing() {
    return [btnBack, btnPlay, btnFwd, subsBtn, btnClose].filter(function (el) {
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

  function menuKey(evt, key, code) {
    if (code === 461 || key === 'Escape') { evt.preventDefault(); closeMenu(true); return; }
    if (key === 'ArrowDown') { evt.preventDefault(); highlight(menuIndex + 1); return; }
    if (key === 'ArrowUp') { evt.preventDefault(); highlight(menuIndex - 1); return; }
    if (key === 'Home') { evt.preventDefault(); highlight(0); return; }
    if (key === 'End') { evt.preventDefault(); highlight(items.length - 1); return; }
    if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
      evt.preventDefault();
      chooseHighlighted();
      return;
    }
    if (key === 'ArrowLeft' || key === 'ArrowRight') { evt.preventDefault(); return; }
    if (key === 'Tab') { closeMenu(false); }
  }

  document.addEventListener('keydown', function (evt) {
    if (!isOpen()) return;

    var key = evt.key;
    var code = evt.keyCode;

    if (menuOpen) { menuKey(evt, key, code); return; }

    var active = document.activeElement;
    var tag = (active && active.tagName) || '';
    var typing = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
    var onControl = tag === 'BUTTON' || typing;

    activity();          // any key brings the chrome back

    // webOS back button.
    if (code === 461 || key === 'Escape') {
      evt.preventDefault();
      btnClose.click();
      return;
    }

    // The subtitle button opens the menu with OK / down / up.
    if (active === subsBtn && (key === 'Enter' || key === ' ' || key === 'ArrowDown' || key === 'ArrowUp')) {
      evt.preventDefault();
      openMenu();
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
      closeMenu(false);
      stage.classList.add('is-idle');
      resetAuth();          // next open resolves its own file
      return;
    }
    syncPlayState();
    resolveAuth(0);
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
  syncSubs();
  resolveAuth(0);     // the player may already be open when this script runs
  renderProgress();
})();
