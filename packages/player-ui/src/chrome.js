/*
 * The chrome: everything the viewer sees over the picture and can touch.
 *
 * Rules this module follows (they came from the standalone player and are the
 * reason the library can be mounted on a TV):
 *   - no listener on `window` or `document`: keys arrive from the host through
 *     `handleKey()`, and the only keydown listener lives on the root element so
 *     a desktop user gets the same behaviour without the host doing anything;
 *   - the HUD auto-hides while playing and comes back on any input;
 *   - selection is a background step + scale, never an outline ring.
 */

import { resolveTotal } from './clock.js';

const IDLE_MS = 5000;
const HUSH_MS = 400;
const TOAST_MS = 900;
const PREVIEW_DELAY_MS = 150;
const PREVIEW_HIDE_MS = 600;
const PREVIEW_W = 240;
const SEEK_STEP = 10;
const VOL_STEP = 10;

export function fmtTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 && m < 10 ? '0' + m : String(m);
  const ss = s < 10 ? '0' + s : String(s);
  return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
}

const TECHNICAL = /(2160p|1080p|720p|480p|hevc|h\.?26[45]|x26[45]|avc|aac|ac3|eac3|flac|opus|10bit|8bit|web-?dl|bluray|bdrip|remux|hdr|repack)/i;

/* A filename is not a title: drop the extension and the technical brackets,
   keep the release group and the readable words. The raw name stays in the
   element's `title`, so hovering still tells which file is playing. */
export function prettyName(raw) {
  let name = String(raw || '').trim();
  if (!name) return name;
  const groups = name.match(/\[[^\]]*\]/g) || [];
  groups.forEach((group) => {
    const inner = group.slice(1, -1);
    if (TECHNICAL.test(inner) || /^[0-9a-f]{8}$/i.test(inner)) name = name.replace(group, ' ');
  });
  name = name.replace(/\.[a-z0-9]{2,4}$/i, '');
  name = name.replace(/\s{2,}/g, ' ').replace(/[\s\-–]+$/, '').trim();
  return name || String(raw).trim();
}

/* The label the bar carries has two runs (T55): the episode, which outweighs
   the rest, and the series name after it. A host that composes the string
   itself separates the runs with ` · ` — "T4 · EP06 · Tokyo Revengers" — so the
   leading segments that read as a season/episode mark are the episode run and
   everything after them is the series. A string with no such mark stays one
   run: no hierarchy is invented out of a file name. */
const TITLE_SEP = ' · ';
const EPISODE_MARK = /^(?:T\d{1,2}|S\d{1,2}\s*E\d{1,3}|E\d{1,4}|EP\.?\s*\d{1,4}|(?:Season|Temporada)\s*\d{1,2})$/i;

export function titleParts(value) {
  if (value && typeof value === 'object') {
    const episode = String(value.episode == null ? '' : value.episode).trim();
    const series = String(value.series == null ? '' : value.series).trim();
    return { episode, series };
  }
  const text = String(value == null ? '' : value).trim();
  if (!text) return { episode: '', series: '' };
  const segments = text.split(TITLE_SEP);
  let cut = 0;
  while (cut < segments.length && EPISODE_MARK.test(segments[cut].trim())) cut++;
  if (cut === 0) return { episode: '', series: text };
  return {
    episode: segments.slice(0, cut).join(TITLE_SEP).trim(),
    series: segments.slice(cut).join(TITLE_SEP).trim(),
  };
}

export function createChrome(ctx) {
  const nodes = ctx.nodes;
  const video = nodes.video;
  const doc = ctx.doc;
  const root = nodes.root;
  const stage = nodes.stage;

  const state = {
    idleTimer: null,
    hushUntil: 0,
    menuOpen: false,
    dragging: false,
    dragMoved: false,
    dragRatio: -1,
    previewTimer: null,
    previewHideTimer: null,
    toastTimer: null,
    touchVolTimer: null,
    duration: 0,
    // The highest total this mount has shown: the bar may grow, never shrink.
    floor: 0,
    lastVolume: 1,
    fullscreenTarget: root,
    // A TV has no pointer: the arrows walk the column instead of the volume.
    isTv: !!(ctx.opts && ctx.opts.tv === true),
    lastControl: null,
  };

  /* --------------------------------------------------------------- helpers */

  /* Every listener the chrome registers goes through here so `destroy()` can
     take them all back: the host may mount and unmount the player many times
     inside one document. */
  const bound = [];
  function listen(el, type, fn, opts) {
    if (!el || typeof el.addEventListener !== 'function') return;
    el.addEventListener(type, fn, opts);
    bound.push([el, type, fn, opts]);
  }
  function unlistenAll() {
    for (let i = 0; i < bound.length; i++) {
      const [el, type, fn, opts] = bound[i];
      try { el.removeEventListener(type, fn, opts); } catch (e) { /* noop */ }
    }
    bound.length = 0;
  }

  function setPlayingUI(playing) {
    root.classList.toggle('is-playing', !!playing);
    nodes.play.setAttribute('aria-label', playing ? 'Pausar' : 'Reproduzir');
  }

  /* Any user input brings the chrome back and restarts the idle clock. A
     hiding tap can ask for a quiet window so the synthetic events it triggers
     do not bring the bar straight back. */
  function activity() {
    if (Date.now() < state.hushUntil) return;
    stage.classList.remove('is-idle');
    scheduleIdle();
  }

  function scheduleIdle() {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      // A paused video keeps the controls up: there is nothing to watch.
      if (video && video.paused) return;
      if (state.menuOpen || state.dragging) return;
      stage.classList.add('is-idle');
      hidePreview();
      closeMenu();
      if (ctx.extras) ctx.extras.hidePeek();
      // A control nobody can see must not keep the focus: left on a hidden
      // pill, the next arrow moves the selection instead of doing its job.
      const focused = doc.activeElement;
      if (focused && nodes.root.contains(focused) && typeof focused.blur === 'function') {
        try { focused.blur(); } catch (e) { /* noop */ }
      }
    }, IDLE_MS);
  }

  function reveal() {
    state.hushUntil = 0;
    stage.classList.remove('is-idle');
    scheduleIdle();
  }

  function hidden() {
    return stage.classList.contains('is-idle');
  }

  function setHint(message) {
    const text = String(message || '');
    if (nodes.hint.textContent !== text) nodes.hint.textContent = text;
    nodes.hint.hidden = !text;
  }

  function toast(text, side) {
    nodes.toast.textContent = text;
    nodes.toast.classList.toggle('is-right', side === 'right');
    nodes.toast.classList.add('is-on');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      nodes.toast.classList.remove('is-on');
    }, TOAST_MS);
  }

  function span(className, text) {
    const el = doc.createElement('span');
    el.className = className;
    el.textContent = text;
    return el;
  }

  function setName(name, options) {
    const pretty = !!(options && options.pretty);
    const parts = titleParts(name);
    const episode = pretty ? prettyName(parts.episode) : parts.episode;
    const series = pretty ? prettyName(parts.series) : parts.series;
    const text = [episode, series].filter(Boolean).join(TITLE_SEP);
    // The host's own string is kept whole for the tooltip; a pretty-printed
    // file name keeps its raw form there ("movie.mp4" under "movie").
    const raw = name && typeof name === 'object' ? text : String(name == null ? '' : name).trim();

    nodes.title.textContent = '';
    if (episode) nodes.title.appendChild(span('pl-title-ep', episode));
    if (episode && series) nodes.title.appendChild(span('pl-title-sep', TITLE_SEP));
    if (series) nodes.title.appendChild(span('pl-title-series', series));
    if (!episode && !series) nodes.title.textContent = '—';
    nodes.title.title = raw || text || '—';
    ctx.titleText = text || '—';
  }

  /* ------------------------------------------------------------ progress */

  /* The bar's clock. `state.duration` is what the probe said (the real length
     of the file); when it is not known yet the total comes from the produced
     playlist and is marked as growing (`clock.js`). Every paint raises the
     floor, so the total can only move forward. */
  function clock() {
    const resolved = resolveTotal(video, state.duration, state.floor);
    if (resolved.seconds > state.floor) state.floor = resolved.seconds;
    return resolved;
  }

  function total() {
    return clock().seconds;
  }

  function setDuration(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return;
    // The probe is the truth for an EVENT playlist; hls.js may refine it later
    // by a second or two once the last fragment is parsed.
    if (value > state.duration) state.duration = value;
    paintProgress();
  }

  function paintProgress() {
    const { seconds: duration, live } = clock();
    const known = duration > 0;
    // While the pointer is down the bar follows the pointer, not the media
    // element: a drag is visual until release (spec 53). Media events arriving
    // mid-drag must not pull the thumb back to the old playhead.
    const dragging = state.dragging && Number.isFinite(state.dragRatio) && state.dragRatio >= 0;
    const now = dragging
      ? duration * state.dragRatio
      : Math.max(0, Number(video.currentTime) || 0);
    const pct = known ? Math.min(100, (now / duration) * 100) : 0;

    nodes.played.style.width = pct.toFixed(2) + '%';
    const shownNow = fmtTime(now);
    if (nodes.timeNow.textContent !== shownNow) nodes.timeNow.textContent = shownNow;
    // A total that is still growing is shown as a floor ("+"), never as
    // `--:--`: the elapsed time alone is the bug this replaces.
    const shownTotal = known ? fmtTime(duration) : '--:--';
    if (nodes.timeTotal.textContent !== shownTotal) nodes.timeTotal.textContent = shownTotal;
    if (nodes.timeTotal.classList) nodes.timeTotal.classList.toggle('is-growing', known && live);
    nodes.seek.setAttribute('aria-valuenow', pct.toFixed(0));
    nodes.seek.setAttribute('aria-valuetext',
      shownNow + ' de ' + shownTotal + (known && live ? ' (em andamento)' : ''));

    // Buffer shading: how far the downloaded/remuxed part reaches.
    let reach = now;
    try {
      const ranges = video.buffered;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= now + 0.25 && ranges.end(i) > reach) reach = ranges.end(i);
      }
    } catch (e) { /* no buffer information: the shaded part just stays put */ }
    const bufferPct = duration > 0 ? Math.min(100, (reach / duration) * 100) : 0;
    nodes.buffer.style.width = bufferPct.toFixed(2) + '%';

    nodes.thumb.style.left = pct.toFixed(3) + '%';

    // The pills live on the timeline (intro span, credits span): every repaint
    // of the position is also a re-evaluation of what the viewer can skip.
    if (ctx.extras) ctx.extras.tick(now);
  }

  function ratioFromEvent(evt) {
    const rect = nodes.seek.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (evt.clientX - rect.left) / rect.width));
  }

  function seekToRatio(ratio) {
    const duration = total();
    if (!(duration > 0)) return;
    ctx.eng.seekTo(duration * ratio);
  }

  /* ---------------------------------------------------- seek preview (thumb) */

  function hidePreview() {
    nodes.preview.hidden = true;
    nodes.previewTime.hidden = true;
  }

  function placePreview(ratio) {
    const rect = nodes.seek.getBoundingClientRect();
    if (!rect || !rect.width) return;
    const width = nodes.preview.getBoundingClientRect().width || 160;
    const half = width / 2;
    let x = ratio * rect.width;
    x = Math.min(rect.width - half, Math.max(half, x));
    nodes.preview.style.left = x + 'px';
    nodes.previewTime.style.left = x + 'px';
  }

  function showPreviewAt(ratio, immediate) {
    const duration = total();
    if (!(duration > 0)) return;
    const seconds = duration * ratio;
    if (state.previewTimer) clearTimeout(state.previewTimer);
    if (state.previewHideTimer) clearTimeout(state.previewHideTimer);

    const run = () => {
      nodes.previewTime.textContent = fmtTime(seconds);
      nodes.previewTime.hidden = false;
      placePreview(ratio);
      const url = ctx.thumbs.url(seconds, PREVIEW_W);
      if (url && nodes.previewImg.getAttribute('src') !== url) {
        nodes.previewImg.hidden = false;
        nodes.previewImg.setAttribute('src', url);
      }
      nodes.preview.hidden = false;
    };
    if (immediate) run();
    else state.previewTimer = setTimeout(run, PREVIEW_DELAY_MS);
  }

  function schedulePreviewHide() {
    if (state.previewTimer) clearTimeout(state.previewTimer);
    state.previewHideTimer = setTimeout(hidePreview, PREVIEW_HIDE_MS);
  }

  /* -------------------------------------------------------------- loading */

  /* The ring means "the player is waiting", never "the torrent is at 40%": a
     download ring tied to percentDone hangs on screen forever while the film
     plays smoothly. */
  function setLoading(loading, label) {
    const on = !!loading;
    nodes.ring.hidden = !on;
    /* The ring turns exactly while it is up: `is-spinning` is the whole state
       of the motion, so "it stopped" is one class check, and the CSS can swap
       the turn for a pulse under prefers-reduced-motion without JS reading a
       media query. Waiting for data, a seek chasing an unproduced range and a
       buffer stall all arrive here through the same call. */
    nodes.ring.classList.toggle('is-spinning', on);
    nodes.center.classList.toggle('seek-ring-on', on);
    if (!on) {
      // A hidden ring must not keep the stale "unknown percentage" class from
      // its last visible frame: flag-on's refresh-loading can hide it at boot
      // before the legacy path ever shows it, which otherwise leaks a class
      // difference between the two modes.
      nodes.ring.classList.remove('is-unknown');
      return;
    }
    /* The ring is the only node that paints the percentage now — the pill
       below it carries peers and speed (waiting.js). So it shows a number
       whenever the torrent has one, a real 0 % included, and goes `is-unknown`
       (arc only, no label) only when the snapshot has no torrent to read. */
    const hasNumber = label === undefined ? true : !!label;
    if (label !== undefined && nodes.ringLabel) {
      nodes.ringLabel.textContent = String(label || '');
    }
    nodes.ring.classList.toggle('is-unknown', !hasNumber);
    if (nodes.ringArc) {
      const pct = ctx.eng.downloadPct();
      const CIRC = 2 * Math.PI * 54;
      // A known 0 % is an empty arc, not the 18 % "no idea" sweep.
      const arc = hasNumber && Number.isFinite(pct) && pct >= 0;
      nodes.ringArc.style.strokeDashoffset = String(CIRC - (arc ? CIRC * (pct / 100) : CIRC * 0.18));
    }
  }

  /* --------------------------------------------------------------- volume */

  function volumeState() {
    const level = video.muted ? 0 : Number(video.volume);
    return { level: Number.isFinite(level) ? level : 0, muted: !!video.muted };
  }

  function paintVolume() {
    const { level } = volumeState();
    const pct = Math.round(level * 100);
    nodes.volSlider.value = String(pct);
    nodes.volSlider.setAttribute('aria-valuetext', 'Volume ' + pct + '%');
    nodes.volTip.textContent = pct + '%';
    /* One glyph at a time. The state lives in a class on the button because
       `hidden` on an <svg> is not a UA rule — two icons would paint on top of
       each other. */
    const muted = !!video.muted || level === 0;
    nodes.mute.classList.toggle('is-zero', level === 0);
    nodes.mute.setAttribute('aria-pressed', muted ? 'true' : 'false');
    nodes.mute.setAttribute('aria-label', muted ? 'Restaurar som' : 'Silenciar');
    if (ctx.subs) nodes.subsToggle.classList.toggle('is-on', !!ctx.subs.activeId());
  }

  function setVolume(level) {
    const clamped = Math.min(1, Math.max(0, Number(level) || 0));
    video.volume = clamped;
    video.muted = clamped === 0;
    if (clamped > 0) state.lastVolume = clamped;
    paintVolume();
  }

  /* Mute means level zero, not a flag on top of the slider: the click zeroes
     the volume, the next click restores the previous level (or 20%). */
  function toggleMute() {
    const { level } = volumeState();
    if (level === 0) {
      const restore = state.lastVolume > 0 ? state.lastVolume : 0.2;
      video.muted = false;
      setVolume(restore);
    } else {
      state.lastVolume = level;
      setVolume(0);
    }
    revealVolumePopover();
  }

  function revealVolumePopover() {
    nodes.vol.classList.add('is-touch');
    if (state.touchVolTimer) clearTimeout(state.touchVolTimer);
    state.touchVolTimer = setTimeout(() => nodes.vol.classList.remove('is-touch'), 3000);
  }

  function nudgeVolume(delta) {
    const { level } = volumeState();
    if (video.muted && delta > 0) video.muted = false;
    setVolume(level + delta / 100);
    toast(Math.round(volumeState().level * 100) + '%', 'right');
    revealVolumePopover();
  }

  /* ----------------------------------------------------------- fullscreen */

  function fullscreenElement() {
    return doc.fullscreenElement || doc.webkitFullscreenElement || null;
  }

  function paintFullscreen() {
    if (!nodes.full) return;
    const on = !!fullscreenElement();
    nodes.full.classList.toggle('is-fs', on);
    nodes.full.setAttribute('aria-label', on ? 'Sair da tela cheia' : 'Tela cheia');
  }

  function toggleFullscreen() {
    if (state.isTv || !nodes.full) return;
    if (fullscreenElement()) {
      const exit = doc.exitFullscreen || doc.webkitExitFullscreen;
      if (exit) exit.call(doc);
      return;
    }
    const target = state.fullscreenTarget;
    const request = target.requestFullscreen || target.webkitRequestFullscreen;
    if (request) {
      const result = request.call(target);
      if (result && typeof result.catch === 'function') result.catch(() => { /* denied */ });
      return;
    }
    // iOS has no element fullscreen, only the video one.
    if (video && typeof video.webkitEnterFullscreen === 'function') video.webkitEnterFullscreen();
  }

  /* ------------------------------------------------------------ subtitle menu */

  function menuItems() {
    return Array.prototype.slice.call(nodes.subsMenu.querySelectorAll('.pl-menu-item'));
  }

  function markSelection() {
    const active = String(ctx.subs.activeId() || '');
    const pending = String(ctx.subs.pendingId ? ctx.subs.pendingId() : '');
    const items = menuItems();
    for (let i = 0; i < items.length; i++) {
      const id = String(items[i].getAttribute('data-id') || '');
      const isOn = id === active;
      const isPending = !!pending && id === pending;
      items[i].classList.toggle('is-selected', isOn);
      items[i].setAttribute('aria-selected', isOn ? 'true' : 'false');
      // The row of a switch that is still loading: its dots are on, the row
      // says "busy" to a screen reader, and nothing changes size.
      items[i].classList.toggle('is-pending', isPending);
      items[i].setAttribute('aria-busy', isPending ? 'true' : 'false');
      if (isOn) nodes.subsCurrent.textContent = items[i].textContent;
    }
    if (nodes.subsToggle) nodes.subsToggle.classList.toggle('is-on', !!active);
  }

  function openMenu() {
    if (!menuItems().length) return;
    nodes.subsMenu.hidden = false;
    nodes.subsToggle.setAttribute('aria-expanded', 'true');
    root.classList.add('is-menu-open');
    stage.classList.add('is-menu-open');
    state.menuOpen = true;
    markSelection();
    const active = nodes.subsMenu.querySelector('.pl-menu-item.is-selected') || menuItems()[0];
    if (active && typeof active.focus === 'function') {
      try { active.focus({ preventScroll: true }); } catch (e) { active.focus(); }
      // A long track list can have the chosen row below the fold: the focus is
      // only useful if the viewer can see where it landed.
      if (typeof active.scrollIntoView === 'function') {
        try { active.scrollIntoView({ block: 'nearest' }); } catch (e2) { /* noop */ }
      }
    }
    reveal();
  }

  function closeMenu() {
    if (nodes.subsMenu.hidden) { state.menuOpen = false; return; }
    nodes.subsMenu.hidden = true;
    nodes.subsToggle.setAttribute('aria-expanded', 'false');
    root.classList.remove('is-menu-open');
    stage.classList.remove('is-menu-open');
    state.menuOpen = false;
  }

  function toggleMenu() {
    if (state.menuOpen) closeMenu();
    else openMenu();
  }

  function moveMenuFocus(delta) {
    const items = menuItems();
    if (!items.length) return;
    const current = items.indexOf(doc.activeElement);
    const next = current < 0 ? 0 : (current + delta + items.length) % items.length;
    items[next].focus();
  }

  /* ------------------------------------------------------ remote (is-tv) */

  /* On a TV the arrows have to walk the column — pill -> seek -> buttons — and
     up from the pill puts the HUD away. Volume is one of the buttons on that
     row, not a meaning given to up/down, which is what makes the OSD usable
     with a D-pad at all. */

  function tvControls() {
    return [nodes.back, nodes.play, nodes.fwd, nodes.mute, nodes.subsToggle, nodes.cfg]
      .filter((node) => node && !node.hidden && node.offsetParent !== null);
  }

  function tvPills() {
    return [nodes.skipIntro, nodes.nextEpisode]
      .filter((pill) => pill && !pill.hidden && pill.offsetParent !== null);
  }

  function focusNode(node) {
    if (!node || typeof node.focus !== 'function') return false;
    try { node.focus({ preventScroll: true }); } catch (e) {
      try { node.focus(); } catch (e2) { return false; }
    }
    return true;
  }

  /* The HUD goes away on demand (up from the pill) instead of waiting for the
     idle clock, and it lets the focus go with it: a focused control nobody
     sees would take the next OK press. */
  function hideNow() {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    const focused = doc.activeElement;
    if (focused && nodes.root.contains(focused) && typeof focused.blur === 'function') {
      try { focused.blur(); } catch (e) { /* noop */ }
    }
    stage.classList.add('is-idle');
    hidePreview();
    closeMenu();
    if (ctx.extras) ctx.extras.hidePeek();
  }

  function tvUp() {
    const focused = doc.activeElement;
    const pills = tvPills();
    if (pills.indexOf(focused) !== -1) { hideNow(); return true; }
    if (focused === nodes.seek) {
      if (pills.length) return focusNode(pills[pills.length - 1]);
      hideNow();
      return true;
    }
    if (focused && tvControls().indexOf(focused) !== -1) return focusNode(nodes.seek);
    return focusNode(nodes.seek);
  }

  function tvDown() {
    if (hidden()) {
      reveal();
      const pills = tvPills();
      if (pills.length) return focusNode(pills[pills.length - 1]);
      return focusNode(nodes.seek);
    }
    const focused = doc.activeElement;
    const pills = tvPills();
    if (pills.indexOf(focused) !== -1) return focusNode(nodes.seek);
    if (focused === nodes.seek) {
      const row = tvControls();
      const back = row.indexOf(state.lastControl) !== -1 ? state.lastControl : row[0];
      return focusNode(back);
    }
    // Down from the bottom row is the drawer: the row is the end of the
    // column, and the sessions live below it.
    if (focused && tvControls().indexOf(focused) !== -1) {
      return !!(ctx.extras && ctx.extras.openStrip());
    }
    // Nothing focused — a player that just opened, or a HUD whose control was
    // blurred — lands on the slider on the first press, like a sleeping HUD.
    return focusNode(nodes.seek);
  }

  function tvSideways(dir) {
    const focused = doc.activeElement;
    // The seek keeps left/right for itself: they are the 10 s step.
    if (focused === nodes.seek) return false;
    const row = tvControls();
    const index = row.indexOf(focused);
    if (index < 0) return false;
    return focusNode(row[(index + dir + row.length) % row.length]);
  }

  /* ------------------------------------------------------------------ keys */

  /* `key` is a KeyboardEvent.key value ("ArrowDown", " ", "Escape"…). Returns
     true when the player consumed it, so the host can stop routing it. Every
     consumed key is also activity: the HUD comes back and the idle clock
     restarts, whether the host or the stage's own listener asked. */
  function handleKey(key) {
    const consumed = route(key);
    if (consumed) activity();
    return consumed;
  }

  function route(key) {
    const name = normalizeKey(key);

    // The caption settings are a screen of their own: while it is open every
    // key is its, and `Escape` closes it instead of the player.
    if (ctx.settings && ctx.settings.handleKey(name)) return true;

    if (state.menuOpen) {
      if (name === 'ArrowDown') { moveMenuFocus(1); reveal(); return true; }
      if (name === 'ArrowUp') { moveMenuFocus(-1); reveal(); return true; }
      if (name === 'Enter' || name === ' ') {
        const focused = doc.activeElement;
        if (focused && focused.classList && focused.classList.contains('pl-menu-item')) {
          focused.click();
          return true;
        }
      }
      if (name === 'Escape' || name === 'Back') {
        closeMenu();
        nodes.subsToggle.focus();
        return true;
      }
    }

    // A pill that has the focus owns the arrows (pill <-> OSD), so the keys
    // never fall through to the host while the shortcuts are on screen.
    if (ctx.extras && ctx.extras.handleKey(name)) return true;

    if (name === 'Space' || name === 'Enter' || name === 'k') {
      // Enter on a focused button belongs to that button — which is also how
      // Enter activates a pill on the TV.
      const focused = doc.activeElement;
      if (name === 'Enter' && focused && root.contains(focused) && focused.tagName === 'BUTTON') {
        // A hidden button (the retry pill before an error) is not a target.
        if (!focused.hidden) {
          focused.click();
          return true;
        }
      }
      ctx.eng.toggle();
      return true;
    }
    // The arrows are navigation on every surface: up/down walk the column
    // (pill -> seek -> buttons, and down from the row opens the drawer), and
    // left/right walk the row — the seek keeps them for the ±10 s step. Volume
    // lives on its own button, its slider and `m`, never on a bare arrow: a
    // viewer reaching for the D-pad should never change the loudness by accident.
    if (name === 'ArrowUp') return tvUp();
    if (name === 'ArrowDown') return tvDown();
    if (name === 'ArrowLeft' && tvSideways(-1)) return true;
    if (name === 'ArrowRight' && tvSideways(1)) return true;
    if (name === 'ArrowLeft') { ctx.eng.seekBy(-SEEK_STEP, 'left'); return true; }
    if (name === 'ArrowRight') { ctx.eng.seekBy(SEEK_STEP, 'right'); return true; }
    if (name === 'm') { toggleMute(); return true; }
    if (name === 'f') { toggleFullscreen(); return true; }
    if (name === 's') { if (ctx.settings) ctx.settings.toggle(); return true; }
    if (name === 'c') { ctx.subs.cycle(); return true; }
    if (name === 'Escape' || name === 'Back') {
      if (typeof ctx.opts.onClose === 'function') {
        ctx.opts.onClose();
        return true;
      }
      return false;
    }
    return false;
  }

  function normalizeKey(key) {
    const raw = String(key == null ? '' : key);
    if (raw === ' ' || raw === 'Spacebar' || raw === 'Space') return 'Space';
    if (raw === 'Esc' || raw === 'Escape') return 'Escape';
    if (raw === 'Left') return 'ArrowLeft';
    if (raw === 'Right') return 'ArrowRight';
    if (raw === 'Up') return 'ArrowUp';
    if (raw === 'Down') return 'ArrowDown';
    if (raw === 'GoBack' || raw === 'BrowserBack' || raw === 'Backspace') return 'Back';
    if (raw.length === 1) return raw.toLowerCase();
    return raw;
  }

  /* ---------------------------------------------------------------- wiring */

  function onSeekPointerDown(evt) {
    if (evt.button !== undefined && evt.button !== 0) return;
    state.dragging = true;
    state.dragMoved = false;
    nodes.seek.setPointerCapture && nodes.seek.setPointerCapture(evt.pointerId);
    // Starting a drag drops any seek in flight: the guard must not reapply its
    // old target while the viewer is choosing a new one.
    ctx.eng.cancelSeek();
    const ratio = ratioFromEvent(evt);
    state.dragRatio = ratio;
    paintProgress();
    showPreviewAt(ratio, true);
    activity();
  }

  function onSeekPointerMove(evt) {
    const ratio = ratioFromEvent(evt);
    // The chapter the pointer is over, spelled out above the bar.
    if (ctx.extras) ctx.extras.peekAtRatio(ratio);
    if (state.dragging) {
      state.dragMoved = true;
      state.dragRatio = ratio;
      paintProgress();
      showPreviewAt(ratio, false);
      return;
    }
    if (evt.pointerType === 'touch') return;
    showPreviewAt(ratio, false);
  }

  /* A drag is visual: no seek is issued until the pointer is released, and
     the release commits exactly one seek at the point where the finger let
     go (even a click with no movement). Pointer cancel has no meaningful
     position, so it only ends the drag and the bar returns to currentTime. */
  function onSeekPointerUp(evt) {
    if (!state.dragging) return;
    const isRelease = !evt || evt.type === undefined || evt.type === 'pointerup';
    const ratio = isRelease
      ? (evt && typeof evt.clientX === 'number' ? ratioFromEvent(evt) : state.dragRatio)
      : state.dragRatio;
    state.dragging = false;
    state.dragRatio = -1;
    paintProgress();
    if (isRelease && ratio >= 0) seekToRatio(ratio);
    schedulePreviewHide();
    scheduleIdle();
  }

  function onClickVideo(evt) {
    // Buttons, the menu and the slider handle their own clicks.
    let node = evt.target;
    while (node && node !== stage) {
      if (node.tagName === 'BUTTON' || node.tagName === 'INPUT' || node.tagName === 'SELECT' ||
          (node.classList && (node.classList.contains('pl-bottom') || node.classList.contains('pl-menu') ||
            node.classList.contains('pl-seek') || node.classList.contains('pl-top')))) {
        return;
      }
      node = node.parentNode;
    }
    ctx.eng.toggle();
  }

  function bind() {
    listen(nodes.play, 'click', () => { ctx.eng.toggle(); });
    listen(nodes.bigPlay, 'click', () => { ctx.eng.toggle(); });
    listen(nodes.back, 'click', () => { ctx.eng.seekBy(-SEEK_STEP, 'left'); });
    listen(nodes.fwd, 'click', () => { ctx.eng.seekBy(SEEK_STEP, 'right'); });
    listen(nodes.full, 'click', toggleFullscreen);
    if (nodes.close) listen(nodes.close, 'click', () => {
      if (typeof ctx.opts.onClose === 'function') ctx.opts.onClose();
    });
    listen(nodes.retry, 'click', () => { ctx.eng.retry(); });
    listen(nodes.mute, 'click', toggleMute);
    listen(stage, 'focusin', (evt) => {
      const target = evt.target;
      if (target && tvControls().indexOf(target) !== -1) state.lastControl = target;
    });
    listen(nodes.volSlider, 'input', () => {
      revealVolumePopover();
      const value = Number(nodes.volSlider.value);
      video.muted = value === 0;
      video.volume = Math.min(1, Math.max(0, value / 100));
      if (value > 0) state.lastVolume = video.volume;
      paintVolume();
    });
    listen(nodes.subsToggle, 'click', toggleMenu);
    listen(nodes.subsSelect, 'change', () => {
      ctx.subs.choose(String(nodes.subsSelect.value || ''));
    });
    listen(nodes.video, 'webkitexitfullscreen', paintFullscreen, true);
    listen(root, 'fullscreenchange', paintFullscreen);
    listen(root, 'webkitfullscreenchange', paintFullscreen);

    // Touch and mouse activity live on the stage, never on the window.
    listen(stage, 'pointerdown', () => activity());
    listen(stage, 'pointermove', () => activity());
    listen(stage, 'click', onClickVideo);
    // The keys are heard on the ROOT, not the stage: the caption settings live
    // beside the stage (that is what lets the modal outlive the HUD), and a
    // viewer with the focus on a settings row must still get there with the
    // D-pad. Still the player's own element — nothing on `document`.
    listen(root, 'keydown', (evt) => {
      if (handleKey(evt.key)) {
        evt.preventDefault();
        evt.stopPropagation();
      }
    }, true);

    listen(nodes.seek, 'pointerdown', onSeekPointerDown);
    listen(nodes.seek, 'pointermove', onSeekPointerMove);
    listen(nodes.seek, 'pointerup', onSeekPointerUp);
    listen(nodes.seek, 'pointercancel', onSeekPointerUp);
    listen(nodes.seek, 'pointerleave', () => {
      if (!state.dragging) schedulePreviewHide();
      if (ctx.extras) ctx.extras.hidePeek();
    });

    // Media state -> chrome
    listen(video, 'play', () => { setPlayingUI(true); activity(); });
    listen(video, 'playing', () => { setPlayingUI(true); activity(); });
    listen(video, 'pause', () => { setPlayingUI(false); reveal(); });
    listen(video, 'ended', () => { setPlayingUI(false); reveal(); });
    listen(video, 'timeupdate', paintProgress);
    listen(video, 'progress', paintProgress);
    listen(video, 'durationchange', paintProgress);
    // A seek moves the playhead before any `timeupdate` arrives, and a playlist
    // that grew under a paused picture fires no `timeupdate` at all: both are
    // moments the bar has to be right in.
    listen(video, 'seeking', paintProgress);
    listen(video, 'seeked', paintProgress);
    listen(video, 'loadeddata', paintProgress);
    listen(video, 'volumechange', paintVolume);
    listen(video, 'loadedmetadata', () => {
      paintProgress();
      paintVolume();
    });

    paintVolume();
    setPlayingUI(false);
    scheduleIdle();
  }

  function destroy() {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    if (state.previewTimer) clearTimeout(state.previewTimer);
    if (state.previewHideTimer) clearTimeout(state.previewHideTimer);
    if (state.toastTimer) clearTimeout(state.toastTimer);
    if (state.touchVolTimer) clearTimeout(state.touchVolTimer);
    unlistenAll();
  }

  bind();

  return {
    handleKey, normalizeKey,
    activity, reveal, hidden, hideNow, scheduleIdle,
    setHint, toast, setName, setDuration, paintProgress, setLoading, setPlayingUI,
    paintVolume, nudgeVolume, toggleMute, toggleFullscreen,
    openMenu, closeMenu, markSelection, hidePreview,
    state, destroy,
  };
}
