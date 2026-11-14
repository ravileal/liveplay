/* Player skin: fullscreen overlay chrome around the existing <video>.
   Owns only presentation and player controls (play/pause, seek, +/-10s,
   volume and mute, fullscreen outside the TV, keyboard and TV remote,
   subtitle menu, touch hygiene). Stream loading stays in app.js. */
(function () {
  'use strict';

  var IDLE_MS = 5000;   // 5 s parado = HUD sai, inclusive com o foco num botao
  var HUSH_MS = 400;             // activity() stays quiet after a hiding tap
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
  var toastEl = $('seek-toast');

  if (!root || !video || !seek) return;

  var idleTimer = null;
  var dragging = false;
  var hushUntil = 0;             // ms until activity() may show the chrome again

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

  /* Salto curto com memoria: cinco toques em sequencia viram 50 s, nao cinco
     saltos de 10 s que o hls ainda nao aplicou (cada um partia de um
     currentTime atrasado e o total ficava menor do que o usuario pediu).
     A base e' o tempo de quando a rajada comecou. */
  var NUDGE_BURST_MS = 1500;
  var seekPulseTimer = null;
  var burst = { dir: 0, total: 0, until: 0, base: 0 };

  function pulseSeek() {
    if (!seek) return;
    seek.classList.add('is-kbd-seek');
    if (seekPulseTimer) window.clearTimeout(seekPulseTimer);
    seekPulseTimer = window.setTimeout(function () {
      seekPulseTimer = null;
      seek.classList.remove('is-kbd-seek');
    }, 1200);
  }

  function nudge(seconds) {
    var total = duration();
    var dir = seconds < 0 ? -1 : 1;
    var now = Date.now();
    if (burst.dir === dir && now < burst.until) {
      burst.total += Math.abs(seconds);
    } else {
      burst.dir = dir;
      burst.total = Math.abs(seconds);
      burst.base = video.currentTime || 0;
    }
    burst.until = now + NUDGE_BURST_MS;
    var target = burst.base + dir * burst.total;
    if (target < 0) target = 0;
    if (total && isFinite(total) && target > total) target = total;
    try { video.currentTime = target; } catch (e) { /* noop */ }
    renderProgress();
    pulseSeek();
    return dir * burst.total;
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

  // Tap guards: a phone fires pointerup and then a synthetic click for the
  // same finger, and both would toggle/choose twice.
  var tapToggleAt = 0;
  var tapChooseAt = 0;
  var swallowTap = false;        // the tap that closed the menu already did its job

  /* A finger, not a mouse. `pointer: coarse` is the direct answer and follows
     hasTouch in Chromium's emulation; `hover: none` catches engines that only
     report the hover side. The one exclusion is `pointer: none` — a browser
     with no pointing device at all (headless, a kiosk) reports hover: none
     without being a touch screen, and there a click is a mouse click.
     Evaluated at call time, never cached: a hybrid flips when its keyboard is
     detached. */
  function coarsePointer() {
    try {
      if (!window.matchMedia) return false;
      var mm = window.matchMedia;
      if (mm('(pointer: coarse)').matches) return true;
      if (mm('(hover: none)').matches && !mm('(pointer: none)').matches) return true;
    } catch (e) {
      return false;
    }
    return false;
  }

  function optionsKey() {
    if (!subsSel) return '';
    var parts = [];
    for (var i = 0; i < subsSel.options.length; i++) {
      parts.push(subsSel.options[i].value + '\u0001' + subsSel.options[i].textContent);
    }
    return parts.join('\u0002');
  }

  /* A caixa do menu rola para o item em foco: numa lista de 10 faixas o foco
     sairia da janela depois da quarta seta. Centrado, não "nearest": o item
     selecionado nunca fica colado na borda. */
  function centerInMenu(item) {
    if (!subsMenu || !item || !subsMenu.getBoundingClientRect) return;
    try {
      if (subsMenu.scrollHeight <= subsMenu.clientHeight + 1) return;
      var box = subsMenu.getBoundingClientRect();
      var it = item.getBoundingClientRect();
      var delta = (it.top + it.height / 2) - (box.top + box.height / 2);
      if (!delta) return;
      subsMenu.scrollTop = subsMenu.scrollTop + delta;
    } catch (e) { /* noop */ }
  }

  function markSelection() {
    if (!subsSel) return;
    var value = activeSubsValue();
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

    // Where the finger went down: a scroll of the list is not a pick.
    var tapX = 0;
    var tapY = 0;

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

      // Fingers need a real row, not the 10px padding a pointer design likes.
      if (coarsePointer()) li.style.minHeight = '44px';

      li.addEventListener('click', function (evt) {
        evt.stopPropagation();
        if (Date.now() - tapChooseAt < 700) return;   // the tap already chose
        choose(this.getAttribute('data-value'));
      });

      /* A tap must pick the track even where the engine is stingy with
         synthetic clicks (old TV browsers, some Android webviews). A drag
         longer than a thumb wobble is a scroll of the list, not a pick. */
      li.addEventListener('pointerdown', function (evt) {
        tapX = evt.clientX;
        tapY = evt.clientY;
      });

      li.addEventListener('pointerup', function (evt) {
        if (!evt || (evt.pointerType && evt.pointerType !== 'touch')) return;
        if (Math.abs(evt.clientX - tapX) > 12 || Math.abs(evt.clientY - tapY) > 12) return;
        evt.stopPropagation();
        tapChooseAt = Date.now();
        choose(this.getAttribute('data-value'));
      });

      if (!window.PointerEvent) {
        li.addEventListener('touchstart', function (evt) {
          var t = evt.touches && evt.touches[0];
          if (t) { tapX = t.clientX; tapY = t.clientY; }
        });
        li.addEventListener('touchend', function (evt) {
          var t = evt.changedTouches && evt.changedTouches[0];
          if (!t) return;
          if (Math.abs(t.clientX - tapX) > 12 || Math.abs(t.clientY - tapY) > 12) return;
          evt.preventDefault();
          evt.stopPropagation();
          tapChooseAt = Date.now();
          choose(this.getAttribute('data-value'));
        });
      }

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

  /* A faixa que o app.js está desenhando agora. O <select> pode estar defasado
     (faixa automática, troca por teclado no meio da abertura), e o menu tem de
     abrir na que o espectador está vendo. */
  function activeSubsValue() {
    try {
      if (window.LP && typeof window.LP.subtitle === 'function') {
        var live = String(window.LP.subtitle() || '');
        if (live) return live;
      }
    } catch (e) { /* noop */ }
    return subsSel ? String(subsSel.value || '') : '';
  }

  function selectedIndex() {
    if (!subsSel) return 0;
    var value = activeSubsValue();
    for (var i = 0; i < items.length; i++) {
      if (items[i].getAttribute('data-value') === value) return i;
    }
    return 0;
  }

  /* OK no botao de legenda: alterna original <-> PT-BR (o par que a traducao
     automatica publica). Sem esse par — arquivo sem legenda traduzida — cai no
     menu de sempre, que continua a fonte da verdade das faixas. */
  function toggleSubtitleTrack() {
    try {
      if (window.LP && typeof window.LP.toggleSubtitle === 'function') {
        if (window.LP.toggleSubtitle()) {
          activity();
          return true;
        }
      }
    } catch (e) { /* sem par: o menu abre */ }
    return false;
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
    centerInMenu(items[index]);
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
    // O menu precisa pintar acima de qualquer coisa da HUD — inclusive das pills
    // de pular abertura/próximo, que vivem em outro contexto de empilhamento.
    if (root) root.classList.add('is-menu-open');
    showControls();
    highlight(selectedIndex());
  }

  function closeMenu(focusButton) {
    if (!menuOpen) return;
    menuOpen = false;
    if (subsMenu) subsMenu.hidden = true;
    if (subsBtn) subsBtn.setAttribute('aria-expanded', 'false');
    if (subsWrap) subsWrap.classList.remove('is-open');
    if (root) root.classList.remove('is-menu-open');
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

  function toggleMenu() {
    if (menuOpen) closeMenu(true);
    else openMenu();
  }

  if (subsBtn) {
    subsBtn.addEventListener('click', function (evt) {
      evt.stopPropagation();
      if (Date.now() - tapToggleAt < 700) return;   // the tap already toggled
      toggleMenu();
    });

    /* The phone opens the menu on the tap itself: waiting for a synthetic
       click is exactly what fails in an embedded webview. */
    subsBtn.addEventListener('pointerup', function (evt) {
      if (!evt || (evt.pointerType && evt.pointerType !== 'touch')) return;
      evt.preventDefault();
      evt.stopPropagation();
      tapToggleAt = Date.now();
      toggleMenu();
    });

    if (!window.PointerEvent) {
      subsBtn.addEventListener('touchend', function (evt) {
        evt.preventDefault();
        evt.stopPropagation();
        tapToggleAt = Date.now();
        toggleMenu();
      });
    }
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

  /* Any press outside the menu (option list or its button) closes it. */
  function outsideDown(evt) {
    if (!menuOpen || !evt) return;
    var target = evt.target;
    if (subsWrap && subsWrap.contains(target)) return;
    closeMenu(false);
    // That same tap already did its job: it must not toggle the film, seek or
    // hide the chrome on the release that follows.
    if (target && root.contains(target)) {
      swallowTap = true;
      window.setTimeout(function () { swallowTap = false; }, 450);
    }
  }

  window.addEventListener('pointerdown', outsideDown, true);
  if (!window.PointerEvent) window.addEventListener('touchstart', outsideDown, true);

  /* ---------------------------------------------------------------- volume */

  /* Volume is the <video> element's own 0..1 value; "muted" stays a boolean
     beside it so restoring a level never mistakes silence for the mute flag.
     Only a non-zero level is persisted: reopening the player must not come
     back in silence with nothing on screen explaining why. */

  var VOL_KEY = 'tp.volume';
  var VOL_STEP = 5;

  var btnMute = $('pl-mute');
  var volGroup = $('pl-vol');
  var volPop = $('pl-vol-pop');
  var volSlider = $('pl-volume');
  var icoVol = btnMute && btnMute.querySelector ? btnMute.querySelector('.pl-ico-vol') : null;
  var icoVolMute = btnMute && btnMute.querySelector ? btnMute.querySelector('.pl-ico-vol-mute') : null;
  var icoVolZero = btnMute && btnMute.querySelector ? btnMute.querySelector('.pl-ico-vol-zero') : null;

  var vol = 1;              // 0..1: shared by the slider, the video and the label
  var lastVol = 1;          // last audible level, what unmuting restores
  var muted = false;        // the element's own flag, mirrored (silence is 0 %, not this)
  var volWriting = false;   // guards the volumechange echo of our own write
  var volWritable = true;   // iOS ignores video.volume: keep the label honest

  var VOL_POP_MS = 3000;    // how long a tap keeps the slider on screen
  var volPopTimer = null;

  var volTip = $('pl-vol-tip');
  var volTipTimer = null;
  var VOL_TIP_MS = 700;     // the bubble outlives the last step by this much

  function showIcon(svg, on) {
    if (!svg) return;
    // SVGElement has no 'hidden' IDL attribute: the attribute itself is the
    // switch, and the inline display beats a skin rule in either direction.
    if (on) svg.removeAttribute('hidden');
    else svg.setAttribute('hidden', '');
    svg.style.display = on ? 'inline' : 'none';
  }

  function clamp01(n) {
    n = Number(n);
    if (!isFinite(n)) return 0;
    if (n < 0) return 0;
    if (n > 1) return 1;
    return n;
  }

  function readStoredVolume() {
    var raw = null;
    try { raw = window.localStorage.getItem(VOL_KEY); } catch (e) { raw = null; }
    var n = parseFloat(raw);
    if (!isFinite(n)) return 1;                 // first visit
    n = clamp01(n);
    return n > 0 ? n : 1;                       // a stored 0 is not a mute flag
  }

  function storeVolume() {
    if (!(vol > 0)) return;                     // never persist silence
    try {
      window.localStorage.setItem(VOL_KEY, String(Math.round(vol * 100) / 100));
    } catch (e) { /* private mode: the level just does not survive a reload */ }
  }

  function writeVolume() {
    volWriting = true;
    try {
      video.volume = vol;
      // Silence is the level, not a flag beside it: 0 % must never leave a
      // video that still has gain, and a platform mute is re-asserted here.
      video.muted = (muted || vol <= 0);
    } catch (e) { /* some embedded engines refuse the write */ }
    volWriting = false;
    var actual = Number(video.volume);
    // A read-only volume (iOS Safari) leaves the element at 1: from then on
    // the chrome reports our own number instead of snapping back on us.
    volWritable = !(isFinite(actual) && Math.abs(actual - vol) > 0.01);
  }

  /* `Sem som` is the state a viewer reads; the percentage is the state a
     screen reader needs, so both live on the control (title/aria-label on the
     button, aria-valuetext on the slider). */
  function volumeLabel() {
    var pct = Math.round(vol * 100);
    if (pct === 0) return 'Sem som';
    if (muted) return 'Sem som — volume ' + pct + '%';
    return 'Volume ' + pct + '%';
  }

  function renderVolume() {
    var pct = Math.round(vol * 100);
    var want = String(pct);
    if (volSlider) {
      if (volSlider.value !== want) volSlider.value = want;
      var spoken = 'Volume ' + pct + '%';
      if (volSlider.getAttribute('aria-valuetext') !== spoken) {
        volSlider.setAttribute('aria-valuetext', spoken);
      }
      // The skin paints the filled part of the track from this one value.
      if (volSlider.style && volSlider.style.setProperty) {
        volSlider.style.setProperty('--vol', pct + '%');
      }
    }
    if (!btnMute) return;
    var label = volumeLabel();
    if (btnMute.getAttribute('aria-label') !== label) btnMute.setAttribute('aria-label', label);
    if (btnMute.title !== label) btnMute.title = label;
    btnMute.setAttribute('aria-pressed', (pct === 0 || muted) ? 'true' : 'false');
    showIcon(icoVol, pct > 0 && !muted);
    showIcon(icoVolMute, pct > 0 && muted);
    showIcon(icoVolZero, pct === 0);
  }

  /* The level is the whole model: 0 % means silent, anything above it is
     audible. `muted` only records a mute the engine did behind our back. */
  function setVolume(v) {
    vol = clamp01(v);
    if (vol > 0) lastVol = vol;
    muted = vol <= 0;
    writeVolume();
    renderVolume();
  }

  /* Every open starts from the stored level, audible, slider in step: the
     overlay is opened and closed many times in one session. */
  function restoreVolume() {
    var v = readStoredVolume();
    lastVol = v;
    setVolume(v);
  }

  /* The button is the mute key: it takes the LEVEL to 0 (slider at zero, video
     silent) and gives back the level it took, or 20 % when there was no
     audible level to remember. Nothing is persisted at 0, so the next open
     comes back at the last level the viewer actually chose. */
  function toggleMute() {
    if (Math.round(vol * 100) > 0) {
      lastVol = vol;
      setVolume(0);
    } else {
      setVolume(lastVol > 0 ? lastVol : 0.2);
    }
    storeVolume();
  }

  function stepVolume(delta) {
    var pct = Math.round(vol * 100) + delta;
    if (pct < 0) pct = 0;
    if (pct > 100) pct = 100;
    setVolume(pct / 100);        // stepping up from 0 raises the level
    if (pct > 0) storeVolume();
  }

  /* ------------------------------------------------------ volume tooltip

     The bar carries no number, so while the level is being moved the exact
     percentage rides above the thumb: a small bubble that follows it, clamps
     itself inside the viewport, and leaves 700 ms after the last step. It is
     aria-hidden and pointer-events:none — the slider's aria-valuetext is what
     a screen reader hears, and the bubble never becomes a target. */

  function hideVolTip() {
    if (volTipTimer) {
      window.clearTimeout(volTipTimer);
      volTipTimer = null;
    }
    if (volTip) volTip.classList.remove('is-on');
  }

  /* The thumb centre in the slider's own box: both engines inset the track by
     half a thumb at each end, so the travel is width - thumb. */
  function positionVolTip() {
    if (!volTip || !volSlider || !volPop) return;
    var sr = volSlider.getBoundingClientRect();
    if (!sr || !sr.width) return;
    var pr = volPop.getBoundingClientRect();
    var thumb = 14;                                   // thumb size in player.css
    var x = sr.left + thumb / 2 + clamp01(vol) * Math.max(0, sr.width - thumb);
    var w = volTip.offsetWidth || 0;
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var left = x - w / 2;
    if (left < 6) left = 6;
    if (vw && left + w > vw - 6) left = vw - 6 - w;   // never outside the screen
    if (left < 6) left = 6;
    volTip.style.left = (left - pr.left) + 'px';      // the bubble lives in the popover
  }

  function showVolTip() {
    if (!volTip || !volSlider || isTvBox()) return;
    // Moving the level keeps the bar up with it: a drag that outlives the 3 s
    // reveal window must not leave a lonely percentage floating over nothing.
    if (volGroup && !volGroup.classList.contains('is-visible')) revealVolPop();
    var text = Math.round(clamp01(vol) * 100) + '%';
    if (volTip.textContent !== text) volTip.textContent = text;
    volTip.classList.add('is-on');
    positionVolTip();
    if (volTipTimer) window.clearTimeout(volTipTimer);
    volTipTimer = window.setTimeout(function () {
      volTipTimer = null;
      if (volTip) volTip.classList.remove('is-on');
    }, VOL_TIP_MS);
  }

  /* The slider is a popover, not a row item. `:hover` and `:focus-within` are
     CSS; the class below is for the phone, where a hover is a leftover and a
     focused button can stay focused for the rest of the film. */
  function clearVolPopTimer() {
    if (volPopTimer) {
      window.clearTimeout(volPopTimer);
      volPopTimer = null;
    }
  }

  function hideVolPop() {
    clearVolPopTimer();
    hideVolTip();                // the bubble never outlives the bar it annotates
    if (volGroup) volGroup.classList.remove('is-visible');
  }

  function revealVolPop() {
    if (!volGroup || !volPop) return;
    // The TV has no pointer: its mute button owns the level, and the slider is
    // removed from the layout there (see the is-tv rule in player.css).
    if (isTvBox()) return;
    clearVolPopTimer();          // a second tap restarts the window, never stacks
    volGroup.classList.add('is-visible');
    volPopTimer = window.setTimeout(function () {
      volPopTimer = null;
      if (volGroup) volGroup.classList.remove('is-visible');
      // A tap also focuses the button, and a leftover focus is a second way to
      // pin the bar open: on a touch screen the timer is what ends the reveal.
      if (coarsePointer() && btnMute && document.activeElement === btnMute) {
        try { btnMute.blur(); } catch (e) { /* noop */ }
      }
    }, VOL_POP_MS);
  }

  /* Any press outside the group closes the revealed bar, and takes the focus
     with it so :focus-within cannot keep it on screen. */
  function volOutsideDown(evt) {
    if (!volGroup || !evt) return;
    var target = evt.target;
    if (target && volGroup.contains(target)) return;
    hideVolPop();
    var active = document.activeElement;
    if (active && volGroup.contains(active) && typeof active.blur === 'function') {
      try { active.blur(); } catch (e) { /* noop */ }
    }
  }

  if (btnMute) {
    btnMute.addEventListener('click', function (evt) {
      evt.stopPropagation();
      toggleMute();
      /* A click is an explicit request for the level, and the class is the one
         reveal path that needs no hover: a phone, a pen or a desktop engine
         that reports no hover-capable pointer all get the 3 s popover. It is a
         no-op where :hover already shows it, and isTvBox() keeps it off the
         television. */
      revealVolPop();
      showVolTip();              // the new level, where the eye already is
      activity();
    });
  }

  if (volGroup) {
    window.addEventListener('pointerdown', volOutsideDown, true);
    if (!window.PointerEvent) window.addEventListener('touchstart', volOutsideDown, true);
  }

  if (volSlider) {
    /* The bubble appears on the press, before the value moves: a drag that
       starts at the very edge still reads as a number. */
    volSlider.addEventListener('pointerdown', function () {
      showVolTip();
    });

    volSlider.addEventListener('input', function () {
      var pct = parseInt(volSlider.value, 10);
      if (!isFinite(pct)) pct = 100;
      if (pct < 0) pct = 0;
      if (pct > 100) pct = 100;
      setVolume(pct / 100);       // touching the slider asks for sound
      showVolTip();               // and it follows the thumb while dragging
    });

    volSlider.addEventListener('change', function () {
      storeVolume();
      showVolTip();
    });

    /* ←/→ belong to the slider: 5% a press, and the event dies here so the
       document handler never turns it into a ±10 s seek. At either end the
       key walks the focus ring instead, so a D-pad is never trapped on it. */
    volSlider.addEventListener('keydown', function (evt) {
      var key = evt.key;
      // Vertical keys leave the slider: a D-pad must always be able to walk on
      // to the subtitle, fullscreen and close buttons.
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        evt.preventDefault();
        evt.stopPropagation();
        moveFocus(key === 'ArrowDown' ? 1 : -1);
        activity();
        return;
      }
      if (key !== 'ArrowLeft' && key !== 'ArrowRight') return;
      evt.preventDefault();
      evt.stopPropagation();
      var delta = key === 'ArrowRight' ? VOL_STEP : -VOL_STEP;
      var pct = Math.round(vol * 100);
      if ((delta < 0 && pct <= 0) || (delta > 0 && pct >= 100)) {
        moveFocus(delta > 0 ? 1 : -1);
        return;
      }
      stepVolume(delta);
      showVolTip();               // 5 % a press, and the bubble keeps up
      activity();
    });
  }

  /* The platform, a headset button or the OS can move the level too: mirror it
     into the chrome without echoing our own write back at the element. A mute
     that arrives with a level above 0 (the OS, a remote) keeps the level and
     only marks the sound as off — the button then takes that level to 0 like
     any other mute press. */
  video.addEventListener('volumechange', function () {
    if (volWriting) return;
    muted = !!video.muted;
    var actual = clamp01(video.volume);
    if (volWritable && Math.abs(actual - vol) > 0.001) vol = actual;
    if (vol > 0) lastVol = vol;
    renderVolume();
    storeVolume();
  });

  // A file switch (window.LP.open without closing) swaps the source, not the
  // element: re-assert the level so the new stream never starts at full blast,
  // drop any bar a tap had left open on the previous episode, and cancel a tap
  // that was still waiting for its partner so it cannot fire on the new file.
  video.addEventListener('loadedmetadata', function () {
    cancelPendingTap();
    lastTapAt = 0;
    lastTapWasHidden = false;
    lastSingleAt = 0;
    revealMuteUntil = 0;
    hideVolPop();
    writeVolume();
    renderVolume();
  });

  /* ------------------------------------------------------------ fullscreen */

  var btnFull = $('pl-full');
  var btnCfg = $('pl-cfg');
  var icoExpand = btnFull && btnFull.querySelector ? btnFull.querySelector('.pl-ico-expand') : null;
  var icoCompress = btnFull && btnFull.querySelector ? btnFull.querySelector('.pl-ico-compress') : null;

  var fsRequested = false;   // we asked for the document API, so we may leave it
  var videoFs = false;       // iOS keeps its fullscreen on the <video> element
  var videoFsSeen = false;   // webkitbeginfullscreen confirmed it

  /* The TV box owns the screen and answers its own fullscreen handshake; an
     engine without any of the paths below cannot do it either. In both cases
     the control must not be there at all. */
  function isTvBox() {
    var search = '';
    var ua = '';
    try { search = String(window.location.search || ''); } catch (e) { search = ''; }
    try { ua = String((window.navigator && window.navigator.userAgent) || ''); } catch (e2) { ua = ''; }
    if (search.indexOf('tv=1') !== -1) return true;
    return /Web0S|webOS|NetCast/i.test(ua);
  }

  function userAgent() {
    try { return String((window.navigator && window.navigator.userAgent) || ''); } catch (e) { return ''; }
  }

  /* iPhone/iPad/iPod, plus the iPad that lies and calls itself a Mac: on those
     the element-level API either does not exist (Safari before 16.4) or does
     not give video fullscreen, so the <video> path is the one that works. */
  function isAppleMobile() {
    var ua = userAgent();
    if (/iPhone|iPad|iPod/i.test(ua)) return true;
    var points = 0;
    try { points = Number((window.navigator && window.navigator.maxTouchPoints) || 0); } catch (e) { points = 0; }
    return /Macintosh/i.test(ua) && points > 1;
  }

  /* Path 1: the standard element API and its prefixes. */
  function elementFsRequest() {
    var el = document.documentElement;
    if (!el) return null;
    return el.requestFullscreen || el.webkitRequestFullscreen ||
           el.mozRequestFullScreen || el.msRequestFullscreen || null;
  }

  /* Path 2: WebKit's video-only fullscreen (iOS/iPadOS). */
  function videoFsSupported() {
    return !!(video && typeof video.webkitEnterFullscreen === 'function');
  }

  function fsElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  /* Never trust a flag we set: iOS leaves its video fullscreen through its own
     controls, and the ESC key leaves the document one, so ask the engine. */
  function isFull() {
    if (fsElement()) return true;
    if (videoFs) return true;
    try {
      if (video && video.webkitDisplayingFullscreen) return true;
    } catch (e) { /* engine has no such property */ }
    return false;
  }

  function syncFull(on) {
    if (!btnFull) return;
    var label = on ? 'Sair da tela cheia' : 'Tela cheia';
    if (btnFull.getAttribute('aria-label') !== label) btnFull.setAttribute('aria-label', label);
    if (btnFull.title !== label) btnFull.title = label;
    showIcon(icoExpand, !on);
    showIcon(icoCompress, on);
  }

  /* A phone in real fullscreen gets one more size step down (is-fs-mobile in
     player.css). Only the combination matters: a coarse pointer inside real
     fullscreen, never the television. The skin hangs on this class alone — a
     width fence there would hand a 844-932 px landscape phone the 1080p sizes
     — so the television is kept out by this predicate, and by is-tv. */
  function syncFsMobile() {
    if (!root) return;
    var on = isFull() && coarsePointer() && !isTvBox();
    root.classList.toggle('is-fs-mobile', on);
  }

  function fsChanged() {
    var on = isFull();
    if (!on) fsRequested = false;
    syncFull(on);
    syncFsMobile();
  }

  function enterVideoFull() {
    if (!videoFsSupported()) return;
    videoFs = true;
    syncFull(true);
    try {
      video.webkitEnterFullscreen();
    } catch (e) {
      videoFs = false;
      syncFull(!!fsElement());
      return;
    }
    // An engine that refuses silently leaves neither the event nor the flag:
    // after a beat, put the icon back instead of lying about the state.
    window.setTimeout(function () {
      if (!videoFs || videoFsSeen) return;
      var shown = null;
      try {
        if (typeof video.webkitDisplayingFullscreen === 'boolean') shown = video.webkitDisplayingFullscreen;
      } catch (e2) { shown = null; }
      if (shown === false) {
        videoFs = false;
        syncFull(!!fsElement());
        syncFsMobile();
      }
    }, 1200);
  }

  function leaveVideoFull() {
    try {
      if (typeof video.webkitExitFullscreen === 'function') video.webkitExitFullscreen();
    } catch (e) { /* noop */ }
  }

  /* Everything here runs straight from the click: a mobile browser drops the
     user gesture at the first await, and both APIs need it. */
  function enterFull() {
    var el = document.documentElement;
    var fn = elementFsRequest();
    if (isAppleMobile() && videoFsSupported()) {   // element API lies there
      enterVideoFull();
      return;
    }
    if (!fn) {
      enterVideoFull();                            // the only path left
      return;
    }
    fsRequested = true;
    try {
      var p = fn.call(el);
      if (p && typeof p['catch'] === 'function') {
        p['catch'](function () {
          fsRequested = false;
          // Refused element request (iframe policy, odd engine): the video
          // path is the last resort. By now the gesture may be gone, in which
          // case the click simply does nothing visible.
          if (!fsElement()) enterVideoFull();
        });
      }
    } catch (e) {
      fsRequested = false;
      enterVideoFull();
    }
  }

  function leaveFull() {
    if (videoFs) {
      leaveVideoFull();
      return;
    }
    var fn = document.exitFullscreen || document.webkitExitFullscreen ||
             document.mozCancelFullScreen || document.msExitFullscreen;
    if (!fn) return;
    try {
      var p = fn.call(document);
      if (p && typeof p['catch'] === 'function') p['catch'](function () { /* noop */ });
    } catch (e) { /* noop */ }
  }

  function setupFullscreen() {
    if (!btnFull) return;
    var can = !!(elementFsRequest() || videoFsSupported());
    var hide = isTvBox() || !can;

    btnFull.hidden = hide;
    btnFull.setAttribute('aria-hidden', hide ? 'true' : 'false');
    // .pl-icon sets display:flex, which beats the [hidden] rule from the UA
    // sheet: the inline style is what actually takes it out of the row.
    btnFull.style.display = hide ? 'none' : '';
    if (hide) return;

    syncFull(isFull());
    btnFull.addEventListener('click', function (evt) {
      evt.stopPropagation();
      if (isFull()) leaveFull();
      else enterFull();
      activity();
    });

    // Path 1 events: the document element entered or left.
    document.addEventListener('fullscreenchange', fsChanged);
    document.addEventListener('webkitfullscreenchange', fsChanged);

    // Path 2 events: iOS video fullscreen, entered by us or by its own
    // controls. These are what keep the icon and the label honest there.
    video.addEventListener('webkitbeginfullscreen', function () {
      videoFs = true;
      videoFsSeen = true;
      syncFull(true);
      syncFsMobile();
    });
    video.addEventListener('webkitendfullscreen', function () {
      videoFs = false;
      videoFsSeen = false;
      syncFull(!!fsElement());
      syncFsMobile();
    });
  }

  /* ------------------------------------------------------ per-open lifecycle */

  /* LP can switch files without closing, and the overlay is opened many times
     a session: every open rebuilds its state instead of inheriting it. */
  function onPlayerOpen() {
    closeMenu(false);
    menuIndex = 0;
    resetTapState();           // a tap from the last session never lands here
    hideSeekToast();
    hushUntil = 0;             // a fresh open owes the viewer its chrome
    hideVolPop();              // a fresh open never inherits a revealed slider
    restoreVolume();
    if (btnFull && !btnFull.hidden) syncFull(isFull());
    syncFsMobile();            // a fullscreen that survived the reopen keeps the size
  }

  function onPlayerClose() {
    closeMenu(false);
    menuIndex = 0;
    resetTapState();
    hideSeekToast();
    hushUntil = 0;
    hideVolPop();
    if (videoFs) leaveVideoFull();               // iOS fullscreen covers the app
    if (fsRequested && fsElement()) leaveFull();
    syncFsMobile();
    var active = document.activeElement;
    if (active && root.contains(active) && typeof active.blur === 'function') {
      try { active.blur(); } catch (e) { /* noop */ }
    }
  }

  /* ------------------------------------------- touch hygiene / no selection */

  function nodeOf(node) {
    if (!node) return null;
    return node.nodeType === 3 ? node.parentNode : node;
  }

  /* The native <select> behind the subtitle menu and any real text field keep
     their own gestures: only the chrome around them is silenced. */
  function keepsGestures(node) {
    var el = nodeOf(node);
    while (el && el !== document) {
      var tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (el.isContentEditable) return true;
      el = el.parentNode;
    }
    return false;
  }

  /* A long press or a double tap otherwise paints the overlay's text blue and
     throws the OS context menu over the picture. */
  function shieldGesture(evt) {
    if (!evt || !isOpen()) return;
    var target = evt.target;
    if (!target || !root.contains(target)) return;
    if (keepsGestures(target)) return;
    evt.preventDefault();
  }

  function installShield() {
    document.addEventListener('selectstart', shieldGesture, true);
    document.addEventListener('contextmenu', shieldGesture, true);
    document.addEventListener('dragstart', shieldGesture, true);
  }

  /* -------------------------------------------------------- idle / visibility */

  /* A legenda mora abaixo da barra e desce até quase a borda quando a HUD sai;
     app.js expõe o reposicionamento, e quem sabe que a HUD mudou é este
     arquivo — nada de evento sintético no meio. */
  var capsTimer = null;

  function placeCaptionsSoon() {
    if (typeof window.LPPlaceCaptions !== 'function') return;
    var run = function () {
      try { window.LPPlaceCaptions(); } catch (e) { /* noop */ }
    };
    run();
    // A barra entra com transição: medir no meio dela devolve a altura compacta
    // e a legenda para 6 px DENTRO do respiro da barra. Remede no fim.
    if (capsTimer) window.clearTimeout(capsTimer);
    capsTimer = window.setTimeout(function () { capsTimer = null; run(); }, 260);
  }

  function showControls() {
    // Com o modal de configurações aberto a HUD não tem vez: ele é o assunto e
    // qualquer coisa reabrindo a barra por baixo aparecia como fantasma.
    try {
      if (window.LPSettings && window.LPSettings.isOpen()) return;
    } catch (e) { /* noop */ }
    // Quem volta de uma HUD oculta é a coluna (↓) que decide o destino.
    stage.classList.remove('is-idle');
    placeCaptionsSoon();
    if (idleTimer) window.clearTimeout(idleTimer);
    idleTimer = null;
    if (video.paused || video.ended) return;      // paused: keep them up
    if (menuOpen || dragging) return;             // interaction in progress
    idleTimer = window.setTimeout(function () {
      idleTimer = null;
      if (!isOpen() || dragging || menuOpen) return;
      if (video.paused || video.ended) return;
      // Com o controle na mao o foco fica num botao — e mesmo assim a HUD sai
      // depois de 5 s parada. Soltar o foco evita que o proximo OK acione um
      // botao invisivel: a primeira tecla so' traz a HUD de volta.
      if (focusInsideChrome()) {
        try { document.activeElement.blur(); } catch (e) { /* noop */ }
      }
      stage.classList.add('is-idle');
    }, IDLE_MS);
  }

  /* Was the last interaction a key press? Only then is a lingering focus a
     deliberate D-pad position instead of a side effect of a click. */
  var lastKeyAt = 0;
  document.addEventListener('keydown', function () { lastKeyAt = Date.now(); }, true);
  document.addEventListener('pointerdown', function () { lastKeyAt = 0; }, true);

  function keyboardActive() {
    return lastKeyAt > 0 && Date.now() - lastKeyAt < 15000;
  }

  function focusInsideChrome() {
    var a = document.activeElement;
    if (!a || a === document.body || a === stage || !root.contains(a)) return false;
    return a.tagName === 'BUTTON' || a.tagName === 'INPUT' || a.tagName === 'SELECT' || a.tagName === 'TEXTAREA';
  }

  /* True when the chrome is down for real: the chapter rail forces the bars
     visible with .is-strip-open, so that state is not hidden. */
  /* A pill de "pular abertura"/"próximo episódio" é a linha ACIMA da barra de
     progresso na coluna do controle remoto. */
  function topPill() {
    try {
      if (window.LPPills && typeof window.LPPills.top === 'function') {
        var pill = window.LPPills.top();
        if (pill && !pill.hidden) return pill;
      }
    } catch (e) { /* noop */ }
    return null;
  }

  function chromeHidden() {
    return stage.classList.contains('is-idle') && !stage.classList.contains('is-strip-open');
  }

  /* The clean picture, asked for explicitly by a tap. The idle timer is
     dropped, and every activity() the rest of this same gesture fires
     (pointerup, click, touchend, a stray mousemove) is ignored for a beat, or
     the chrome would come straight back and the tap would look broken. */
  var lastChromeFocus = null;   // último botão da HUD que teve o foco
  var seekFromReveal = false;   // a barra foi alcançada DESDENDO (pill/HUD oculta)

  function hideControls() {
    if (idleTimer) {
      window.clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (!isOpen() || menuOpen || dragging) return;
    stage.classList.add('is-idle');
    // HUD oculta = nada selecionado. Sem isto o foco fica preso num botão (ou
    // na barra) invisível e a próxima seta parte de um lugar que a pessoa não
    // está vendo.
    try {
      var act = document.activeElement;
      if (act && act !== document.body && stage.contains(act)) act.blur();
    } catch (e) { /* noop */ }
    placeCaptionsSoon();
    hushUntil = Date.now() + HUSH_MS;
  }

  function activity() {
    if (Date.now() < hushUntil) return;           // that was the hiding tap
    if (Date.now() < revealMuteUntil) return;     // that gesture asked for picture only
    showControls();
  }

  /* ---------------------------------------------------------- seek feedback

     One pill, one node, reused by every gesture that moves the film without a
     visible trace on the bar: a double tap on either side of the picture and
     the on-screen -10/+10 buttons. It says what moved and by how much, in the
     same direction the film went (an arrow pointing the way the time
     travelled), then gets out of the way. Pointer events stay off it: it is
     feedback, never a control, so it cannot eat the next tap or the thumb. */

  var TOAST_MS = 900;
  var toastTimer = null;

  function hideSeekToast() {
    if (toastTimer) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (toastEl) toastEl.classList.remove('is-on');
  }

  function showSeekToast(seconds) {
    if (!toastEl) return;
    var n = Math.abs(Number(seconds) || 0);
    if (!n) { hideSeekToast(); return; }
    var text = seconds < 0 ? '\u00ab ' + n + ' s' : n + ' s \u00bb';
    if (toastEl.textContent !== text) toastEl.textContent = text;
    // O aviso nasce do lado do gesto: retroceder a' esquerda, avancar a' direita.
    toastEl.classList.toggle('is-right', !(seconds < 0));
    toastEl.classList.add('is-on');
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      toastTimer = null;
      if (toastEl) toastEl.classList.remove('is-on');
    }, TOAST_MS);
  }

  /* ------------------------------------------------------------------ events */

  btnPlay.addEventListener('click', function (e) { e.stopPropagation(); toggle(); });
  btnBig.addEventListener('click', function (e) { e.stopPropagation(); toggle(); });
  if (btnBack) btnBack.addEventListener('click', function (e) {
    e.stopPropagation();
    showSeekToast(nudge(-SEEK_STEP));
    activity();
  });
  if (btnFwd) btnFwd.addEventListener('click', function (e) {
    e.stopPropagation();
    showSeekToast(nudge(SEEK_STEP));
    activity();
  });
  /* Na TV o X não existe: sai-se pelo botão voltar do controle (461), que
     chama exatamente este clique. */
  if (btnClose && isTvBox()) btnClose.hidden = true;
  if (btnClose) btnClose.addEventListener('click', function () { if (idleTimer) window.clearTimeout(idleTimer); });

  /* Play/pause that came from a tap on the clean picture must not put the bars
     back on screen: the viewer asked the film to start or stop, not for the
     chrome. Windows opened by other sources (the controls, the keyboard, the
     platform) reveal as always. */
  function revealAfterMedia() {
    if (Date.now() < revealMuteUntil) return;
    showControls();
  }

  video.addEventListener('play', function () { syncPlayState(); revealAfterMedia(); });
  video.addEventListener('pause', function () { syncPlayState(); revealAfterMedia(); });
  video.addEventListener('ended', function () { syncPlayState(); revealAfterMedia(); });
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

  /* ------------------------------------------------------ touch tap behaviour

     One finger, three jobs — decided by where the finger went DOWN, not by what
     the release happens to land on: a press on the clean picture reveals
     nothing, so the chrome is not there when the finger leaves.

     Chrome surface (the bar background of .pl-top / .pl-bottom, the strip of
     picture they cover, the gaps between buttons): the tap dismisses the
     chrome and does nothing else. Never a play/pause, never a seek. This is
     the only way to hide the chrome by hand.
     Picture: play/pause, whatever the chrome is doing — the middle of the
     screen around the centre button included, which is why that button is a
     real <button> and keeps its own click.
     Picture, lowest fifth of the stage: reveal the chrome and nothing else —
     that band is where the bars come from when they are hidden, so a thumb
     there is asking for them. It never plays, pauses or seeks, and with the
     chrome already up the surface rule above owns that band instead.
     Double tap: the second release of the same gesture brings the chrome back
     unconditionally, even when the first tap has already played or paused the
     film (it fires at TAP_WAIT_MS, so on a hidden chrome the pair usually
     arrives after it). The second tap itself never toggles playback. In the
     middle third it only reveals; on the side thirds, when the pair is tight
     enough that the first tap has not acted yet, it also seeks -10/+10 s with
     the toast. A double tap never hides anything.
     Because the same finger can still start a double tap, the lone-tap job
     waits out the double-tap window before it runs (see coarseTap). Desktop
     keeps today's mapping: the picture is the play/pause surface and a click
     on a bar background is inert.

     A tap that lands on a control keeps the control's own job: no tap handler
     of ours ever sees it. */

  var TAP_GUARD_MS = 500;    // one finger, one action: pointerup + click
  var TAP_SLOP = 12;         // a wobble, not a drag
  var TAP_WAIT_MS = 300;     // a lone tap waits this long for a partner
  var DOUBLE_TAP_MS = 520;   // two releases inside this window are one gesture
  var REVEAL_MUTE_MS = 700;  // the tap's own play/pause must not flash the chrome
  var REVEAL_TAP_MS = 2000;   // a second tap this soon after a hidden-chrome tap
                             // brings the chrome back (it also covers the lone
                             // tap that already fired at TAP_WAIT_MS)
  var BOTTOM_BAND = 0.35;    // lowest 35 % of the stage: reveal, never play/pause
  var TOP_BAND = 0.20;       // ... and the top 20 %: the title band, also a reveal strip

  var lastSingleAt = 0;      // when the lone-tap job last ran (for a late pair)
  var tapWasHidden = false;  // chrome state when the finger went down
  var tapOnChrome = false;   // the press landed on the bar surface
  var tapDownX = 0;
  var tapDownY = 0;
  var tapDownAt = 0;
  var tapAt = 0;

  var pendingTap = null;     // { timer, wasHidden }: a tap that may still pair
  var lastTapAt = 0;         // release time of the tap before the current one
  var lastTapWasHidden = false;  // ... and whether it came off a hidden chrome
  var revealMuteUntil = 0;   // play/pause events of a tap stay off the chrome

  /* Anything with a job of its own. Matched by class on a div/svg target and
     by tag for real controls; a click on a bar, a scrim or the picture matches
     nothing and is therefore a tap on the chrome. */
  var OWNS_TAP = /(^|\s)(pl-icon|pl-seek|pl-menu|pl-menu-item|pl-menu-wrap|pl-subs|pl-subs-btn|pl-vol|pl-vol-pop|pl-vol-slider|seek-pills|seek-strip|seek-strip-card|seek-strip-rail|seek-preview)(\s|$)/;

  /* The chrome's own surface: the two bars, plus every box they own that is
     not a control (the title, the row containers, the empty spacer). */
  var CHROME_SURFACE = /(^|\s)(pl-top|pl-bottom)(\s|$)/;

  function ownsTap(node) {
    var el = nodeOf(node);
    while (el && el !== root && el !== document) {
      var tag = el.tagName;
      if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return true;
      if (typeof el.className === 'string' && OWNS_TAP.test(el.className)) return true;
      el = el.parentNode;
    }
    return false;
  }

  function onChromeSurface(node) {
    var el = nodeOf(node);
    while (el && el !== root && el !== document) {
      if (typeof el.className === 'string' && CHROME_SURFACE.test(el.className)) return true;
      el = el.parentNode;
    }
    return false;
  }

  /* Which third of the picture a tap landed in: -1 is the back step, +1 the
     forward step, 0 the middle (a double tap there only reveals the chrome). */
  function tapThird(x) {
    var rect = stage.getBoundingClientRect();
    if (!rect || !rect.width) return 0;
    var rel = (Number(x) || 0) - rect.left;
    if (rel < rect.width / 3) return -1;
    if (rel > (rect.width * 2) / 3) return 1;
    return 0;
  }

  /* Is the chrome actually off the screen? The chapter rail forces the bars
     back on while it is open, so a rail-open stage is a visible chrome even
     with .is-idle still on it. */
  function chromeHidden() {
    if (!stage.classList.contains('is-idle')) return false;
    return !stage.classList.contains('is-strip-open');
  }

  /* The lowest fifth of the stage, where the seek row and the bottom bar live.
     With the chrome hidden that band is bare picture, so a finger landing there
     is asking for the chrome back, not for a play/pause. */
  function inBottomBand(y) {
    var rect = stage.getBoundingClientRect();
    if (!rect || !rect.height) return false;
    var rel = (Number(y) || 0) - rect.top;
    return rel >= rect.height * (1 - BOTTOM_BAND);
  }

  /* The top strip is where the title and the close button come from, so a
     finger landing up there is asking for the chrome too. Between the two
     bands the picture keeps its play/pause. */
  function inRevealBand(y) {
    var rect = stage.getBoundingClientRect();
    if (!rect || !rect.height) return false;
    var rel = (Number(y) || 0) - rect.top;
    if (rel <= rect.height * TOP_BAND) return true;
    return rel >= rect.height * (1 - BOTTOM_BAND);
  }

  /* The press coordinates are what the tap is judged on; a scripted click has
     no press of its own and falls back to the release. */
  function pressY(evt) {
    if (tapDownAt && Date.now() - tapDownAt <= 900) return tapDownY;
    return Number(evt && evt.clientY) || 0;
  }

  /* The one path that puts the chrome back from a tap. It is unconditional:
     the mute window of the tap before it must not swallow it, which is exactly
     what kept the HUD away when the second tap of a pair followed a play/pause
     it had just caused. */
  function revealChrome() {
    revealMuteUntil = 0;
    // ...and the hush window left by a tap that just hid it: a gesture that
    // starts right after that tap still means "bring the chrome back".
    hushUntil = 0;
    showControls();
  }

  /* Cancels the toggle the lone tap already performed, so the second tap of a
     late pair seeks without leaving the film paused. */
  function undoSingle() {
    lastSingleAt = 0;
    toggle();
  }

  function cancelPendingTap() {
    if (!pendingTap) return;
    if (pendingTap.timer) window.clearTimeout(pendingTap.timer);
    pendingTap = null;
  }

  /* Every open, close and file switch starts from a clean slate: a tap from
     the last session must never land on the next file. */
  function resetTapState() {
    swallowTap = false;
    tapWasHidden = false;
    tapOnChrome = false;
    tapDownX = 0;
    tapDownY = 0;
    tapDownAt = 0;
    tapAt = 0;
    lastTapAt = 0;
    lastTapWasHidden = false;
    revealMuteUntil = 0;
    cancelPendingTap();
  }

  /* Which surface did the PRESS land on? The headless/atypical case with no
     pointerdown at all (a scripted click) falls back to the release target. */
  function pressWasOnChrome(evt) {
    if (tapDownAt && Date.now() - tapDownAt <= 900) return tapOnChrome;
    return onChromeSurface(evt && evt.target);
  }

  /* The lone-tap job: play/pause, whatever the chrome was doing. When the
     chrome was already hidden the play/pause it triggers must not put the bars
     back on screen — a second tap is what reveals them. */
  function singleTap(wasHidden) {
    if (!isOpen()) return;
    if (wasHidden) revealMuteUntil = Date.now() + REVEAL_MUTE_MS;
    toggle();
  }

  /* Two taps are one gesture only if the second release lands inside
     DOUBLE_TAP_MS of the first, and the first never acts on its own: its timer
     is dropped here (or by the player closing) instead of firing. The second
     tap's third picks the job, so a double tap in the middle reveals the
     chrome instead of pausing the film by accident. */
  function coarseTap(x) {
    var now = Date.now();
    var wasHidden = tapWasHidden;
    tapWasHidden = false;
    var gap = lastTapAt > 0 ? now - lastTapAt : -1;

    /* Two releases inside DOUBLE_TAP_MS are one gesture whose partner is still
       waiting (pendingTap alive): the pair seeks on the sides, and the middle
       only reveals. */
    var pair = !!pendingTap && gap >= 0 && gap <= DOUBLE_TAP_MS;

    /* Um duplo toque de celular de verdade cai entre 250 e 500 ms, mas o toque
       solitario age em 300 ms (latencia que o usuario nao aceita perder). Quando
       o segundo toque chega DEPOIS disso, o primeiro ja' alternou o video: o par
       continua valendo e o toggle e' desfeito, senao um duplo toque lento viraria
       play/pause + seek. */
    // A janela conta do PRIMEIRO toque (gap), nao do momento em que o toque
    // solitario agiu: senao o par se esticaria por 300 + 520 ms.
    var late = !pair && lastSingleAt > 0 && gap >= 0 && gap <= DOUBLE_TAP_MS;
    if (late) pair = true;

    /* The gesture the viewer actually makes on a hidden chrome: tap, see the
       film stop or start, tap again because the HUD never came back. The lone
       tap has already run by then (it fires at TAP_WAIT_MS, before this
       window closes), so a pending-tap test alone would read this as a brand
       new tap and toggle playback a second time instead of revealing. The
       second tap of such a pair only ever reveals — never plays, never
       pauses, whatever the first one did. */
    var reveal = wasHidden && lastTapWasHidden && gap >= 0 && gap <= REVEAL_TAP_MS;

    if (reveal) {
      cancelPendingTap();                     // ... and no second toggle
      lastTapAt = now;
      lastTapWasHidden = false;
      revealChrome();
      // The side seek belongs to the tight pair, where the first tap never
      // acted; after that the lone tap already played or paused the film and
      // jumping it as well would be two jobs from one finger.
      if (!pair) return;
      var dir = tapThird(x);
      // Um par LONGO so' vale se ele busca: no meio, o toggle do primeiro toque
      // fica como esta' (o segundo toque so' traz a HUD, sem dar play de novo).
      if (!dir) return;                       // middle third: reveal only
      if (late) undoSingle();
      showSeekToast(nudge(dir * SEEK_STEP));
      return;
    }

    /* The mirror of the reveal: with the chrome on screen, a second tap inside
       the same window takes it away. The tight pair (a side double tap) is not
       this gesture — it seeks and keeps the bars. */
    var hidePair = !wasHidden && !lastTapWasHidden && gap > DOUBLE_TAP_MS &&
      gap <= REVEAL_TAP_MS;
    if (hidePair) {
      cancelPendingTap();                     // ... and no second toggle
      lastTapAt = now;
      lastTapWasHidden = false;
      hideControls();
      return;
    }

    if (pair) {
      cancelPendingTap();
      lastTapAt = now;
      lastTapWasHidden = false;
      showControls();                         // a double tap always reveals
      var third = tapThird(x);
      if (!third) return;                     // middle third: reveal only
      if (late) undoSingle();                 // ... e desfaz o toggle do 1o toque
      showSeekToast(nudge(third * SEEK_STEP));
      return;
    }

    cancelPendingTap();
    lastTapAt = now;
    lastTapWasHidden = wasHidden;
    pendingTap = {
      timer: window.setTimeout(function () {
        pendingTap = null;
        lastSingleAt = Date.now();
        singleTap(wasHidden);
      }, TAP_WAIT_MS)
    };
  }

  function stageTap(evt) {
    if (!isOpen() || !evt) return;
    if (evt.button && evt.button > 0) return;         // right / middle click
    if (ownsTap(evt.target)) return;

    // The press that just closed the subtitle menu already did its job.
    if (swallowTap) {
      swallowTap = false;
      cancelPendingTap();
      tapAt = Date.now();
      lastTapWasHidden = false;
      showControls();
      return;
    }

    tapAt = Date.now();

    if (!coarsePointer()) {
      // The mouse keeps exactly the surface it had: the picture. A click on a
      // bar background was inert on the desktop and stays inert.
      if (evt.target !== video && evt.target !== stage) return;
      toggle();                                       // desktop: play/pause
      activity();
      return;
    }

    /* The chrome surface dismisses the chrome: a finger that came down on the
       bars hides them, and no seek or play/pause rides along. */
    if (pressWasOnChrome(evt)) {
      cancelPendingTap();                             // a pending toggle dies here
      lastTapAt = tapAt;
      lastTapWasHidden = false;
      hideControls();
      return;
    }

    /* With the chrome hidden, the lowest fifth of the picture is a reveal
       strip, not a play/pause button: that is where the seek row and the
       bottom bar come from, so the finger there is asking for the chrome. It
       only applies while the chrome is hidden — with the bars on screen the
       surface rule above already owns that band. */
    if (tapWasHidden && inRevealBand(pressY(evt))) {
      cancelPendingTap();                             // a pending toggle dies here
      lastTapAt = tapAt;
      lastTapWasHidden = false;
      revealChrome();
      return;
    }

    coarseTap(evt.clientX);
  }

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

  /* The press captures everything the tap is judged on, before anything else
     in this gesture can change it: the chrome state and the surface under the
     finger. A press on the clean picture does NOT reveal the chrome — that
     tap's job is play/pause, and only a double tap (or a press on the bars,
     which cannot happen while they are hidden) brings them back. */
  stage.addEventListener('pointerdown', function (evt) {
    if (coarsePointer() && evt) {
      tapWasHidden = chromeHidden();
      tapOnChrome = onChromeSurface(evt.target);
      tapDownX = evt.clientX;
      tapDownY = evt.clientY;
      tapDownAt = Date.now();
      if (!tapWasHidden) {
        activity();                       // touching a visible chrome keeps it up
      } else {
        // Held down on a clean picture: this gesture is play/pause, and the
        // pointermove/touchend/click that follow it are the same gesture — a
        // trailing synthetic move must not be what puts the bars back.
        revealMuteUntil = Date.now() + REVEAL_MUTE_MS;
      }
      return;
    }
    activity();
  });

  /* A thumb never lands dead still: the jitter is a pointermove, and on a
     hidden chrome it must not be what brings the bars back. Only a real move
     over a visible chrome wakes it. */
  stage.addEventListener('pointermove', function (evt) {
    if (evt && evt.pointerType === 'touch' && (tapWasHidden || Date.now() < revealMuteUntil)) return;
    activity();
  });

  stage.addEventListener('mouseenter', activity);

  stage.addEventListener('touchstart', function (evt) {
    var t = evt.touches && evt.touches[0];
    if (t) {
      // pointerdown already ran (it precedes touchstart wherever PointerEvent
      // exists) and captured the state the finger saw; an engine without it is
      // the only one that reads here.
      if (!window.PointerEvent) {
        tapWasHidden = chromeHidden();
        tapOnChrome = onChromeSurface(evt.target);
        tapDownAt = Date.now();
      }
      tapDownX = t.clientX;
      tapDownY = t.clientY;
    }
    if (!stage.classList.contains('is-idle')) activity();
  }, { passive: true });

  /* Touch acts on the release: a webview that never synthesises a click still
     answers, and the click that follows is swallowed by the guard. A press that
     wandered more than a thumb wobble is a swipe, not a tap. No time guard
     here: the second release of a double tap is a legitimate second tap, and
     the click that each release synthesises is the one that must be dropped. */
  stage.addEventListener('pointerup', function (evt) {
    if (!evt || !coarsePointer()) return;
    if (evt.pointerType && evt.pointerType !== 'touch' && evt.pointerType !== 'pen') return;
    if (dragging) return;
    if (Math.abs(evt.clientX - tapDownX) > TAP_SLOP || Math.abs(evt.clientY - tapDownY) > TAP_SLOP) return;
    stageTap(evt);
  });

  if (!window.PointerEvent) {
    stage.addEventListener('touchend', function (evt) {
      var t = evt.changedTouches && evt.changedTouches[0];
      if (!t || !coarsePointer()) return;
      if (Math.abs(t.clientX - tapDownX) > TAP_SLOP || Math.abs(t.clientY - tapDownY) > TAP_SLOP) return;
      stageTap({ target: evt.target, clientX: t.clientX });
    }, false);
  }

  /* Mouse path (and any engine that fires it): the picture toggles playback.
     The tap that already acted on pointerup is not counted twice. */
  stage.addEventListener('click', function (evt) {
    if (coarsePointer() && Date.now() - tapAt < TAP_GUARD_MS) return;
    stageTap(evt);
  });

  /* ------------------------------------------------- remote / keyboard mapping */

  /* Order matters: the D-pad walks the row exactly as it is laid out. A
     hidden or disabled control (fullscreen on the TV, subtitles where the
     stream has none) drops out of the ring. The volume slider is never in it:
     the mute button owns the level on a remote, and the bar is a mouse/touch
     popover. */
  function focusRing() {
    return [btnBack, btnPlay, btnFwd, btnMute, subsBtn, btnCfg, btnFull, btnClose].filter(function (el) {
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
    // O modal de configurações tem o teclado (e já pausou o filme): nada aqui
    // pode reagir a setas nem ao voltar.
    try { if (window.LPSettings && window.LPSettings.isOpen()) return; } catch (e) { /* noop */ }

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
      /* Em página inteira aberta por link (o tracker na TV) o voltar tem de voltar para a tela de
         origem, não fechar o player para a lista do liveplay — que ali não existe e deixa a tela
         preta. Quem decide é web/backnav.js, via window.LPBack (app.js); sem ele, o X é o caminho. */
      if (window.LPBack && typeof window.LPBack.fromKey === 'function') {
        window.LPBack.fromKey();
        return;
      }
      btnClose.click();
      return;
    }

    // OK no botao de legenda alterna original <-> PT-BR; sem esse par abre o
    // menu. As setas andam pela HUD como em qualquer outro botao: passar por
    // cima dele nao abre nada.
    if (active === subsBtn && (key === 'Enter' || key === ' ')) {
      evt.preventDefault();
      if (!toggleSubtitleTrack()) openMenu();
      return;
    }

    // The volume slider owns ←/→ in its own handler (5% a press). If one ever
    // reaches here it must neither seek ±10 s nor hop the focus.
    if (active === volSlider && (key === 'ArrowLeft' || key === 'ArrowRight')) {
      evt.preventDefault();
      return;
    }

    /* The mute button *is* the volume control on a remote: 5 % a press, mute
       on OK, and ←/→ at the ends walks the row so the D-pad still reaches the
       subtitle button instead of being trapped on the level. The slider never
       takes a focus stop there. */
    if (active === btnMute) {
      // No controle remoto o botao de volume e' so' um interruptor de mudo: OK
      // cala/descala. Na vertical ele e' a porta da coluna: para cima a barra
      // de progresso, para baixo a faixa de secoes.
      if (key === 'ArrowUp') {
        evt.preventDefault();
        showControls();
        if (seek) { try { seek.focus(); } catch (e) { /* noop */ } }
        return;
      }
      if (key === 'ArrowDown') {
        evt.preventDefault();
        showControls();
        if (window.LPStrip && window.LPStrip.open()) return;
        moveFocus(1);            // sem seções no arquivo: anda a fileira
        return;
      }
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        evt.preventDefault();
        moveFocus(key === 'ArrowRight' ? 1 : -1);
        activity();
        return;
      }
      return;   // Enter/Space keep their native activation: the click mutes
    }

    // A barra de progresso e' o topo da coluna: ↓ desce para a HUD (nunca para
    // a faixa de secoes) e, voltando de uma HUD oculta, cai no play.
    if (seek && (active === seek || (seek.contains && seek.contains(active)))) {
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        evt.preventDefault();
        showSeekToast(nudge(key === 'ArrowRight' ? SEEK_STEP : -SEEK_STEP));
        activity();
        return;
      }
      if (key === 'ArrowDown') {
        evt.preventDefault();
        showControls();
        // Quem chegou à barra descendo (a partir da pill ou de uma HUD oculta)
        // continua descendo para o play; quem subiu de um botão volta para ele.
        if (seekFromReveal) {
          seekFromReveal = false;
          if (btnPlay) btnPlay.focus();
          return;
        }
        // Volta para o item de onde o usuário saiu; sem memória, o fim da fila.
        if (lastChromeFocus && lastChromeFocus.offsetParent !== null
            && !lastChromeFocus.disabled) {
          lastChromeFocus.focus();
        } else {
          var ringEnd = focusRing();
          if (ringEnd.length) ringEnd[ringEnd.length - 1].focus();
        }
        activity();
        return;
      }
      if (key === 'ArrowUp') {
        evt.preventDefault();
        // Acima da barra está a pill, quando existe; sem pill, ↑ no topo da
        // coluna recolhe a HUD inteira (inclusive as pills).
        var aboveSeek = topPill();
        if (aboveSeek) {
          showControls();
          try { aboveSeek.focus({ preventScroll: true }); } catch (e2) {
            try { aboveSeek.focus(); } catch (e3) { /* noop */ }
          }
          return;
        }
        hideControls();
        return;
      }
      if (key === ' ' || key === 'Enter') {
        evt.preventDefault();
        toggle();
        activity();
        return;
      }
    }

    // A pill tem a sua própria coluna: ↑ recolhe a HUD, ↓ desce para a barra.
    if (active && (active.id === 'seek-skip-intro' || active.id === 'seek-next')) {
      if (key === 'ArrowUp') {
        evt.preventDefault();
        hideControls();
        return;
      }
      if (key === 'ArrowDown') {
        evt.preventDefault();
        showControls();
        seekFromReveal = true;
        if (seek) { try { seek.focus(); } catch (e4) { /* noop */ } }
        return;
      }
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        evt.preventDefault();      // não pula 10 s sem querer estando na pill
        return;
      }
      return;                      // Enter/Space: clique nativo da pill
    }

    // A focused control owns the arrows, so a D-pad can walk the chrome.
    if (onControl) {
      if (key === 'ArrowRight') { evt.preventDefault(); moveFocus(1); return; }
      if (key === 'ArrowLeft') { evt.preventDefault(); moveFocus(-1); return; }
      if (key === 'ArrowUp') {
        evt.preventDefault();
        showControls();
        // A seta ↑ seleciona a barra de progresso — e' o unico jeito de o
        // usuario VER que as laterais agora mexem no tempo do filme. Guarda de
        // onde veio, para ↓ devolver o foco ao mesmo botão.
        lastChromeFocus = active;
        seekFromReveal = false;
        if (seek) { try { seek.focus(); } catch (e) { /* noop */ } }
        return;
      }
      if (key === 'ArrowDown') { evt.preventDefault(); showControls(); return; }
      return;   // Enter/Space keep their native activation
    }

    if (key === 'ArrowLeft') {
      evt.preventDefault(); showSeekToast(nudge(-SEEK_STEP)); activity(); return;
    }

    if (key === 'ArrowRight') {
      evt.preventDefault(); showSeekToast(nudge(SEEK_STEP)); activity(); return;
    }

    if (key === 'ArrowDown') {
      evt.preventDefault();
      showControls();
      // De HUD oculta, ↓ desce para o topo da coluna: a pill quando ela está na
      // tela, senão a barra de progresso.
      var downPill = topPill();
      seekFromReveal = !downPill;
      if (downPill) {
        try { downPill.focus({ preventScroll: true }); } catch (e5) {
          try { downPill.focus(); } catch (e6) { /* noop */ }
        }
      } else if (seek) {
        try { seek.focus(); } catch (e7) { /* noop */ }
      } else if (btnPlay) {
        btnPlay.focus();
      }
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
      onPlayerClose();
      return;
    }
    onPlayerOpen();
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
  restoreVolume();     // first paint of the slider and the stored level
  /* The TV has no pointer: the volume popover is taken out of the layout there
     (one rule in player.css) and the mute button stays the whole control. */
  if (isTvBox()) root.classList.add('is-tv');
  setupFullscreen();   // gone on the TV box and where the API is missing
  syncFsMobile();      // the page may already be fullscreen when this runs
  installShield();
  /* Chrome control for the siblings: seek-extras needs to bring the HUD back
     when a gesture starts with it hidden. A real entry point, not a synthetic
     event — poking pointermove to trigger activity() made the reveal depend on
     that listener surviving. */
  window.LPChrome = {
    show: function () { revealChrome(); return true; },
    hide: function () { if (!isOpen()) return false; hideControls(); return true; },
    hidden: function () { return isOpen() && chromeHidden(); }
  };

  if (isOpen()) onPlayerOpen();   // the player may already be open right now
  resolveAuth(0);     // the player may already be open when this script runs
  renderProgress();
})();
