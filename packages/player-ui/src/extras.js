/*
 * The seek extras that the standalone player had and the first extraction left
 * behind: the "skip intro" / "next episode" pills, the chapter bar with the
 * title under the pointer, the sessions drawer with its foot, and the torrent
 * piece map.
 *
 * Every bit of data comes from the engine's own routes:
 *   - `/markers/<hash>/<index>` and `/markers/local/<ref>` → chapters/intro/outro
 *   - `/api/torrents` → where the file starts inside the torrent
 *   - `/thumb/...` → the drawer cards, always through `ctx.eng.thumbs.url()`
 *
 * The module owns only its own nodes (`#pl-pills`, `#pl-chapters`,
 * plus the drawer and the foot it creates and appends to the
 * stage): no listener on `window` or `document`, keys arrive through
 * `handleKey()`, and every timer this module starts is taken back on
 * `destroy()`.
 */

import { sanitizeMarkers, spanHas, chapterAt, chapterIndexAt } from './markers.js';
import { resolveTotal } from './clock.js';

/* The sessions drawer, ported from web/seek-extras.js (7e19e35). The exit
   number is the CSS one: the node is only removed when the animation is over. */
const STRIP_EXIT_MS = 210;      // matches the closing transition in extras.css
const STRIP_STAGGER_MS = 34;    // per-card entrance delay...
const STRIP_STAGGER_MAX = 7;    // ...capped at seven steps (~240 ms)
const STRIP_THUMB_BATCH = 2;    // thumbnails started per tick
const STRIP_THUMB_GAP_MS = 90;
const STRIP_THUMB_W = 320;      // the width the approved drawer asked for

const SKIP_TEXT = 'Pular abertura';
const WAIT_TEXT = 'Aguardando abertura…';
const NEXT_TEXT = 'Próximo episódio';

export function createExtras(ctx) {
  const nodes = ctx.nodes;
  const doc = ctx.doc;
  const video = nodes.video;
  const target = ctx.target;
  const isLocal = target.kind === 'local';
  const enc = encodeURIComponent;

  const state = {
    markers: sanitizeMarkers(null),
    chapters: [],
    shown: { intro: false, next: false },
    // A press on the opening pill whose bytes have not arrived yet: the jump is
    // committed and the pill stays on screen, saying so, until it lands.
    introWait: false,
    torrent: null,
    peeking: false,
    // Sessions drawer (the panel) and its foot (the sliver behind the HUD).
    strip: null,
    stripRail: null,
    stripCards: null,
    stripIndex: -1,
    stripThumbTimer: null,
    stripOpener: null,
    stripClosing: null,       // node fading out; a re-open cancels its hide
    stripClosingCards: null,
    stripCloseTimer: null,
    peek: null,
    peekRail: null,
    peekKey: '',
    stripTried: null,         // WeakSet of drawer cards whose thumb was asked
    destroyed: false,
  };

  /* --------------------------------------------------------------- helpers */

  function duration() {
    if (state.markers && state.markers.duration > 0) return state.markers.duration;
    // A growing playlist reports `duration === Infinity` through hls.js: the
    // pills and the chapter bar would vanish. `clock.js` answers the produced
    // sum instead, the same total the time row shows.
    return resolveTotal(video, 0, 0).seconds;
  }

  function at() {
    return Number(video && video.currentTime) || 0;
  }

  function canNext() {
    return typeof ctx.opts.onNext === 'function';
  }

  /* A pill that just appeared only takes the focus while the HUD is away.
     With the bar on screen the viewer is already standing somewhere on it —
     the row, the slider, another pill — and moving the selection under their
     hands is worse than one extra arrow press: the new pill is still there,
     reachable the normal way. With the HUD hidden nobody holds a control, so
     the pill that turns up (the one press that skips or advances) can be the
     selection without taking anything from anybody. An open menu or modal
     always wins. */
  function claim(pill) {
    if (!pill || pill.hidden) return false;
    if (state.destroyed) return false;
    if (!ctx.ui.hidden()) return false;
    if (ctx.ui.state && ctx.ui.state.menuOpen) return false;
    if (ctx.settings && ctx.settings.isOpen()) return false;
    const focused = doc.activeElement;
    if (focused && pill === focused) return true;
    // Only take the focus when nobody else in the player holds it.
    if (focused && focused !== doc.body && nodes.root.contains(focused)) {
      const tag = String(focused.tagName || '');
      if (tag === 'INPUT' || tag === 'SELECT') return false;
    }
    try { pill.focus({ preventScroll: true }); } catch (e) {
      try { pill.focus(); } catch (e2) { return false; }
    }
    return true;
  }

  /* ---------------------------------------------------------------- pills */

  function setPill(pill, key, show, text) {
    if (!pill) return;
    const was = state.shown[key];
    if (!show && doc.activeElement === pill) {
      // The pill is leaving: the focus cannot stay on a node nobody sees, or
      // the next OK press would click a hidden button.
      try { pill.blur(); } catch (e) { /* noop */ }
    }
    pill.hidden = !show;
    state.shown[key] = !!show;
    if (show && !was) claim(pill);
    if (show) {
      // The label is fixed text: the OSD never counts down on its own, the
      // host decides what "next" means. A pill waiting for the bytes of the
      // opening says so instead of pretending the press did nothing.
      const base = key === 'next' ? NEXT_TEXT : SKIP_TEXT;
      const label = text || base;
      if (pill.textContent !== label) pill.textContent = label;
      pill.setAttribute('aria-label', label);
      pill.classList.toggle('is-waiting', label !== base);
    }
  }

  function tick(position) {
    if (state.destroyed) return;
    const t = Number(position == null ? at() : position) || 0;
    const markers = state.markers;

    // The opening jump is a commitment, not a request: while the engine is
    // still holding that target the pill stays on screen and says it is
    // waiting, instead of hiding (or going back to "Pular abertura") as if
    // the playhead had already moved.
    const seek = typeof ctx.eng.seekState === 'function'
      ? ctx.eng.seekState()
      : { pending: false, target: null, hold: false };
    if (state.introWait && (!seek.hold || !markers.intro)) state.introWait = false;
    const introTarget = markers.intro ? markers.intro.end : 0;
    const waitingIntro = state.introWait && t < introTarget - 1;

    const introOn = !!markers.intro && (waitingIntro || spanHas(markers.intro, t)) && !video.ended;
    setPill(nodes.skipIntro, 'intro', introOn, waitingIntro ? WAIT_TEXT : SKIP_TEXT);

    // No `onNext`, no pill: this UI never navigates by itself.
    const end = !!(video && video.ended);
    const creditsOn = canNext() && !!markers.credits &&
      (spanHas(markers.credits, t) || (end && t >= markers.credits.start));
    setPill(nodes.nextEpisode, 'next', creditsOn);

    paintCurrentChapter(t);
  }

  function skipIntro() {
    const intro = state.markers.intro;
    if (!intro) return false;
    // A second press while the jump is still waiting is the way out: the
    // commitment is dropped and the playhead stays where it is, with the pill
    // back to its normal label (there is nothing to pretend).
    if (state.introWait && typeof ctx.eng.cancelSeek === 'function') {
      ctx.eng.cancelSeek();
      state.introWait = false;
      tick();
      return true;
    }
    const total = duration();
    let to = intro.end;
    if (total > 0) to = Math.min(to, Math.max(0, total - 0.25));
    // `hold`: the end of the opening is where the viewer asked to be. The
    // engine keeps that target while production catches up and lands on it;
    // the pill owns the visible waiting state until then.
    ctx.eng.seekTo(to, { hold: true });
    state.introWait = true;
    tick();
    return true;
  }

  function nextEpisode() {
    if (!canNext()) return false;
    const opts = ctx.opts;
    try { opts.onNext(); } catch (e) { /* a broken consumer must not stop the film */ }
    state.shown.next = false;
    if (nodes.nextEpisode) nodes.nextEpisode.hidden = true;
    return true;
  }

  /* The focus ring while a pill owns the focus: the pills first, then the
     buttons of the OSD. Arrow keys inside it move the focus and are consumed —
     they never fall through to the host, and they never seek while a pill is
     the thing on screen. */
  function focusRing() {
    const ring = [];
    [nodes.skipIntro, nodes.nextEpisode].forEach((pill) => {
      if (pill && !pill.hidden) ring.push(pill);
    });
    [nodes.play, nodes.back, nodes.fwd, nodes.mute, nodes.subsToggle, nodes.cfg, nodes.seek].forEach((node) => {
      if (node && !node.hidden) ring.push(node);
    });
    return ring;
  }

  function isPill(node) {
    return node === nodes.skipIntro || node === nodes.nextEpisode;
  }

  function handleKey(name) {
    if (state.destroyed) return false;
    // The drawer is a layer over the chrome: while it is open every key is
    // its, so nothing behind it seeks, plays or changes the volume.
    if (state.strip && stripKey(name)) return true;
    // The chapter bar, when it owns the focus, opens the drawer.
    if (nodes.chapters && doc.activeElement === nodes.chapters) {
      if (name === 'Enter' || name === 'Space' || name === 'ArrowDown') return openStrip();
    }
    if (name !== 'ArrowLeft' && name !== 'ArrowRight') return false;
    const focused = doc.activeElement;
    if (!isPill(focused) || focused.hidden) return false;
    const ring = focusRing();
    const current = ring.indexOf(focused);
    if (current < 0) return false;
    const delta = name === 'ArrowRight' ? 1 : -1;
    const next = ring[(current + delta + ring.length) % ring.length];
    if (!next) return false;
    try { next.focus({ preventScroll: true }); } catch (e) { try { next.focus(); } catch (e2) { return false; } }
    return true;
  }

  /* ------------------------------------------------------------- chapters */

  function renderChapters() {
    const bar = nodes.chapters;
    const rail = nodes.chaptersRail;
    if (!bar || !rail) return;
    const list = state.chapters;
    rail.textContent = '';
    if (!list.length) {
      bar.hidden = true;
      return;
    }
    const total = duration();
    for (let i = 0; i < list.length; i++) {
      const chapter = list[i];
      const cell = doc.createElement('div');
      cell.className = 'pl-chapter';
      cell.setAttribute('data-index', String(i));
      cell.setAttribute('data-start', String(chapter.start));
      // Width proportional to the chapter length; the last one is closed by
      // the duration, so the bar always covers the whole timeline.
      const span = Math.max(0.001, (chapter.end > chapter.start ? chapter.end : chapter.start + 1) - chapter.start);
      cell.style.flexGrow = String(span);
      const label = doc.createElement('span');
      label.className = 'pl-chapter-name';
      label.textContent = chapter.title || 'Capítulo ' + (i + 1);
      cell.appendChild(label);
      cell.title = (chapter.title || 'Capítulo ' + (i + 1)) + ' · ' + fmt(chapter.start);
      rail.appendChild(cell);
    }
    bar.hidden = false;
    if (total > 0) paintCurrentChapter(at());
  }

  function paintCurrentChapter(t) {
    const rail = nodes.chaptersRail;
    if (!rail || nodes.chapters.hidden) return;
    const index = chapterIndexAt(state.chapters, t);
    const kids = rail.children;
    for (let i = 0; i < kids.length; i++) {
      kids[i].classList.toggle('is-current', i === index);
    }
  }

  /* The title under the pointer: the chapter the cursor is over, spelled out
     above the bar. On the TV the bar is only visible with the HUD up, so this
     is decoration for the pointer, never the only way to read a chapter. */
  function peekAtRatio(ratio) {
    const peek = nodes.chapterPeek;
    if (!peek || !nodes.chapters || nodes.chapters.hidden || !state.chapters.length) {
      hidePeek();
      return;
    }
    const value = Math.min(1, Math.max(0, Number(ratio) || 0));
    const chapter = chapterAt(state.chapters, duration() * value);
    if (!chapter) { hidePeek(); return; }
    const text = chapter.title || 'Capítulo';
    if (peek.textContent !== text) peek.textContent = text;
    peek.hidden = false;
    state.peeking = true;
    const index = state.chapters.indexOf(chapter);
    const kids = nodes.chaptersRail ? nodes.chaptersRail.children : [];
    for (let i = 0; i < kids.length; i++) kids[i].classList.toggle('is-peek', i === index);
  }

  function hidePeek() {
    const peek = nodes.chapterPeek;
    if (!peek) return;
    peek.hidden = true;
    state.peeking = false;
    const kids = nodes.chaptersRail ? nodes.chaptersRail.children : [];
    for (let i = 0; i < kids.length; i++) kids[i].classList.remove('is-peek');
  }

  function renderTicks() {
    const track = nodes.seekTrack;
    if (!track) return;
    const older = track.querySelectorAll('.seek-chapter-tick');
    for (let i = older.length - 1; i >= 0; i--) {
      if (older[i].parentNode) older[i].parentNode.removeChild(older[i]);
    }
    const total = duration();
    if (!total) return;
    for (let i = 0; i < state.chapters.length; i++) {
      const start = state.chapters[i].start;
      if (start <= 0.5 || start >= total) continue;
      const tickNode = doc.createElement('div');
      tickNode.className = 'seek-chapter-tick';
      tickNode.style.left = ((start / total) * 100).toFixed(3) + '%';
      track.appendChild(tickNode);
    }
  }

  /* --------------------------------------------------- sessions drawer */

  /* One card per chapter, and the foot that peeks from under the HUD. Ported
     from the approved standalone player: the panel slides up from the bottom,
     the cards cascade, and the foot is the top of the same thumbnails waiting
     behind the chrome. */

  /* Thumbnails are the engine's: it knows the target (torrent hash or library
     ref) and already builds the `/thumb/...&w=` route. This module never
     assembles that URL by hand. */
  function thumbUrl(seconds) {
    return ctx.eng.thumbs.url(Number(seconds) || 0, STRIP_THUMB_W);
  }

  function removeNode(node) {
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }

  /* Reading a layout property flushes style and layout synchronously, which is
     what lets a freshly inserted node settle in its pre-animation state before
     the class that starts the transition is dropped. */
  function readLayout(node) {
    if (!node) return 0;
    return node.offsetWidth || node.offsetHeight || 0;
  }

  /* A chapter that starts at 0 s is the start of the file, not a section to
     jump to: the bar keeps it (it covers the timeline), the drawer does not. */
  function drawerChapters() {
    const list = state.chapters || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
      if (!list[i] || !(list[i].start >= 1)) continue;
      out.push(list[i]);
    }
    return out;
  }

  /* The top of the panel, left behind under the HUD. 32 px tall, 20 px of
     padding and the first 12 px of the cards — an invitation, not a control. */
  function buildPeek() {
    if (!nodes.stage) return;
    if (state.peek && state.peek.parentNode === nodes.stage) return;
    const box = doc.createElement('div');
    box.className = 'seek-peek';
    box.setAttribute('aria-hidden', 'true');
    box.hidden = true;
    // The foot is the pointer's door to the drawer: without the chapter bar
    // there has to be something on screen that answers a click.
    box.addEventListener('click', (evt) => {
      if (evt && evt.stopPropagation) evt.stopPropagation();
      openStrip();
    });
    const rail = doc.createElement('div');
    rail.className = 'seek-peek-rail';
    box.appendChild(rail);
    nodes.stage.appendChild(box);
    state.peek = box;
    state.peekRail = rail;
    state.peekKey = '';
  }

  /* One strip per chapter, aligned with the cards of the open panel (same
     width, same gap), so nothing jumps when the drawer comes down. */
  function renderPeekCards() {
    const rail = state.peekRail;
    if (!rail) return;
    const list = drawerChapters();
    const first = list.length ? list[0].start : 0;
    const key = list.length + '|' + first + '|' + (list.length ? list[list.length - 1].start : 0);
    if (key === state.peekKey) return;
    state.peekKey = key;
    rail.textContent = '';
    for (let i = 0; i < list.length; i++) {
      const card = doc.createElement('div');
      card.className = 'seek-peek-card';
      card.style.backgroundImage = 'url("' + thumbUrl(list[i].start + 2) + '")';
      rail.appendChild(card);
    }
  }

  function positionPeek() {
    const box = state.peek;
    if (!box) return;
    /* Pinned to the bottom edge of the stage: it is the foot of the drawer, not
       a loose band over the slider. */
    box.style.bottom = '0px';
  }

  /* The drawer overlays the HUD (Plex style): a layer on top of the control
     bar, rising from the bottom edge of the stage. */
  function positionStrip() {
    const panel = state.strip;
    if (!panel) return;
    panel.style.bottom = '0px';
  }

  /* The foot only exists when there is a chapter to show AND the drawer is
     closed. While the chrome is idle the stylesheet fades it out (the stage
     carries .is-idle), so it needs no timer of its own. */
  function syncPeek() {
    if (state.destroyed) return;
    const list = drawerChapters();
    if (!list.length || state.strip || !nodes.stage) {
      if (state.peek) state.peek.hidden = true;
      return;
    }
    buildPeek();
    const box = state.peek;
    if (!box) return;
    box.hidden = false;
    renderPeekCards();
    positionPeek();
  }

  /* ------------------------------------------------------- drawer open/close */

  function openStrip() {
    if (state.destroyed || !nodes.stage) return false;
    const list = drawerChapters();
    if (!list.length) return false;
    // The subtitle list owns the stage while it is open, and so does the
    // settings modal: the drawer is not allowed to open behind either.
    if (ctx.ui.state && ctx.ui.state.menuOpen) return false;
    if (ctx.settings && ctx.settings.isOpen && ctx.settings.isOpen()) return false;

    // A re-open during the exit cancels the pending hide instead of stacking a
    // second panel on top of the fading one.
    cancelStripClose();
    if (state.strip) return true;

    // Opening the drawer is user activity: the chrome stays up behind it.
    if (ctx.ui && typeof ctx.ui.reveal === 'function') ctx.ui.reveal();

    hidePeek();                                  // the title under the pointer
    if (state.peek) state.peek.hidden = true;    // the open panel needs no hint

    const panel = doc.createElement('div');
    panel.className = 'seek-strip is-pre';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Capítulos');

    const rail = doc.createElement('div');
    rail.className = 'seek-strip-rail';
    rail.setAttribute('role', 'listbox');
    panel.appendChild(rail);

    const cards = [];
    for (let i = 0; i < list.length; i++) {
      const chapter = list[i];
      const card = doc.createElement('button');
      card.type = 'button';
      card.className = 'seek-strip-card';
      card.setAttribute('role', 'option');
      card.setAttribute('aria-selected', 'false');
      card.setAttribute('data-index', String(i));
      card.setAttribute('data-start', String(chapter.start));
      // Slight stagger, capped so a long chapter list never feels slow. The
      // animation only decorates opacity/transform: the card is clickable from
      // the first frame.
      card.style.animationDelay = (Math.min(i, STRIP_STAGGER_MAX) * STRIP_STAGGER_MS) + 'ms';

      const img = doc.createElement('img');
      img.alt = '';
      img.hidden = true;
      img.setAttribute('draggable', 'false');

      // Fixed-height box: the card keeps its size while the thumb is loading
      // and when it 503s, so the strip never jumps or overflows.
      const thumb = doc.createElement('div');
      thumb.className = 'seek-strip-thumb';
      thumb.appendChild(img);
      card.appendChild(thumb);

      const meta = doc.createElement('div');
      meta.className = 'seek-strip-meta';
      const time = doc.createElement('span');
      time.className = 'seek-strip-time';
      time.textContent = fmt(chapter.start);
      meta.appendChild(time);
      if (chapter.title) {
        const name = doc.createElement('span');
        name.className = 'seek-strip-name';
        name.textContent = chapter.title;
        meta.appendChild(name);
      }
      card.appendChild(meta);

      card.addEventListener('click', onStripCardClick);
      rail.appendChild(card);
      cards.push(card);
    }

    // A click on the panel itself is the panel's, never the film's: the stage
    // listener in the chrome would otherwise toggle playback behind the drawer.
    panel.addEventListener('click', (evt) => {
      if (evt && evt.stopPropagation) evt.stopPropagation();
    });

    bindStripWheel(rail);
    nodes.stage.appendChild(panel);

    // One forced layout read commits the node in its .is-pre state; dropping
    // that class afterwards is what makes the entrance transition run instead
    // of the panel popping in at rest.
    readLayout(panel);
    panel.classList.remove('is-pre');
    panel.classList.add('is-in');

    state.strip = panel;
    state.stripRail = rail;
    state.stripCards = cards;
    state.stripOpener = doc.activeElement;
    state.stripIndex = -1;
    if (state.stripTried == null) state.stripTried = new WeakSet();
    nodes.stage.classList.add('is-strip-open');
    if (nodes.chapters) nodes.chapters.setAttribute('aria-expanded', 'true');
    positionStrip();

    selectStrip(currentStripIndex(), true);
    pumpStripThumbs();
    return true;
  }

  /* The card of the chapter the playhead is in (the list the cards were
     built from, not the bar's, which still carries the 0 s segment). */
  function currentStripIndex() {
    const list = drawerChapters();
    const t = at();
    let index = 0;
    for (let i = 0; i < list.length; i++) {
      if (list[i].start <= t + 0.001) index = i;
    }
    return index;
  }

  function onStripCardClick(evt) {
    if (evt && evt.stopPropagation) evt.stopPropagation();
    const card = evt && evt.currentTarget;
    if (!card) return;
    /* The jump comes from the STAMP of the card, never from the index: if the
       list is reordered or refiltered between the build and the click, the
       index points at another section and the user lands on a time they never
       asked for. */
    const start = Number(card.getAttribute('data-start'));
    if (Number.isFinite(start) && start >= 0) { jumpToTime(start); return; }
    const idx = Number(card.getAttribute('data-index'));
    if (Number.isFinite(idx)) jumpToChapter(idx);
  }

  function selectStrip(index, scroll) {
    const cards = state.stripCards;
    if (!cards || !cards.length) return;
    let i = Math.round(Number(index));
    if (!Number.isFinite(i)) i = 0;
    i = Math.max(0, Math.min(cards.length - 1, i));

    const prev = cards[state.stripIndex];
    if (prev) {
      prev.classList.remove('is-selected');
      prev.setAttribute('aria-selected', 'false');
    }
    const card = cards[i];
    state.stripIndex = i;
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
    const rail = state.stripRail;
    if (!rail || !card) return;
    const left = card.offsetLeft;
    const right = left + card.offsetWidth;
    const viewLeft = rail.scrollLeft;
    const viewRight = viewLeft + rail.clientWidth;
    if (left < viewLeft + 8) {
      rail.scrollLeft = Math.max(0, left - 24);
    } else if (right > viewRight - 8) {
      rail.scrollLeft = right - rail.clientWidth + 24;
    }
  }

  /* Two thumbs per tick: a long list must not fire twenty requests at once
     while the panel is still sliding. */
  function pumpStripThumbs() {
    clearStripThumbTimer();
    const cards = state.stripCards || [];
    let i = 0;
    const step = () => {
      state.stripThumbTimer = null;
      if (!state.strip) return;
      let started = 0;
      while (i < cards.length && started < STRIP_THUMB_BATCH) {
        if (startStripThumb(cards[i])) started++;
        i++;
      }
      if (i < cards.length) {
        state.stripThumbTimer = setTimeout(step, STRIP_THUMB_GAP_MS);
      }
    };
    step();
  }

  function startStripThumb(card) {
    const img = card && card.querySelector('img');
    if (!img || !state.strip) return false;
    if (state.stripTried && state.stripTried.has(card)) return false;
    const start = Number(card.getAttribute('data-start'));
    if (!Number.isFinite(start)) return false;
    if (state.stripTried) state.stripTried.add(card);

    img.onload = () => {
      if (!state.strip) return;
      img.hidden = false;
      card.classList.remove('is-no-thumb');
    };
    img.onerror = () => {
      // 503 (bytes not downloaded yet) and 404: the card keeps time + title.
      img.hidden = true;
      card.classList.add('is-no-thumb');
    };
    // +2 s: the very first frame of a chapter is often black.
    img.src = thumbUrl(start + 2);
    return true;
  }

  function clearStripThumbTimer() {
    if (state.stripThumbTimer) {
      clearTimeout(state.stripThumbTimer);
      state.stripThumbTimer = null;
    }
  }

  /* The wheel belongs to the rail while it is open: vertical wheel travel
     scrolls the cards sideways instead of reaching the page. */
  function bindStripWheel(rail) {
    if (!rail || typeof rail.addEventListener !== 'function') return;
    const onWheel = (evt) => {
      if (!state.strip || !evt) return;
      if (Math.abs(evt.deltaY) < Math.abs(evt.deltaX)) return;
      rail.scrollLeft += evt.deltaY;
      if (evt.preventDefault) evt.preventDefault();
    };
    // The options object is not understood by every TV browser; the fallback
    // still scrolls, it only loses preventDefault.
    try {
      rail.addEventListener('wheel', onWheel, { passive: false });
    } catch (e) {
      rail.addEventListener('wheel', onWheel, false);
    }
  }

  /* One click on a card is enough: close the drawer and move the playhead. */
  function jumpToTime(start) {
    const value = Number(start);
    if (!Number.isFinite(value) || value < 0) { closeStrip(true); return; }
    closeStrip(true);
    const total = duration();
    const t = total > 0 ? Math.min(value, Math.max(0, total - 0.5)) : value;
    ctx.eng.seekTo(t);
    tick();
  }

  function jumpToChapter(index) {
    const list = drawerChapters();
    if (!list[index]) { closeStrip(true); return; }
    jumpToTime(list[index].start);
  }

  function closeStrip(restoreFocus, instant) {
    const panel = state.strip;
    // One exit at a time: a pending fade is finished before this one starts.
    cancelStripClose();
    if (!panel && !state.stripCards) {
      // A fade was in flight and cancelStripClose just dropped its node: the
      // foot has to come back, or it would stay hidden until the next probe.
      if (restoreFocus) restoreStripFocus(null);
      syncPeek();
      return;
    }
    const hadFocus = !!(panel && doc.activeElement && panel.contains && panel.contains(doc.activeElement));
    const cards = state.stripCards;
    const opener = state.stripOpener;

    clearStripThumbTimer();
    if (nodes.stage) nodes.stage.classList.remove('is-strip-open');
    if (nodes.chapters) nodes.chapters.setAttribute('aria-expanded', 'false');
    state.strip = null;
    state.stripRail = null;
    state.stripCards = null;
    state.stripIndex = -1;
    state.stripOpener = null;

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
    // back in charge even while the node is still on screen.
    if (restoreFocus && hadFocus) restoreStripFocus(opener);

    // The node only decorates the exit: it stops taking taps immediately, so a
    // press during the fade reaches the picture instead of dead land.
    panel.classList.remove('is-in');
    panel.classList.add('is-out');
    panel.setAttribute('aria-hidden', 'true');
    state.stripClosing = panel;
    state.stripClosingCards = cards;
    state.stripCloseTimer = setTimeout(() => {
      finishStripClose(panel, cards);
    }, STRIP_EXIT_MS);
  }

  /* Drop the exit node for good. Safe to call with a node a re-open already
     detached: removeNode tolerates it. */
  function finishStripClose(node, cards) {
    if (state.stripCloseTimer) {
      clearTimeout(state.stripCloseTimer);
      state.stripCloseTimer = null;
    }
    if (state.stripClosing === node) state.stripClosing = null;
    state.stripClosingCards = null;
    releaseStripThumbs(cards);
    removeNode(node);
    // The foot only comes back when the drawer has finished leaving: before
    // that it showed up under the still-animating panel and looked "already
    // there".
    syncPeek();
  }

  /* A re-open during the exit wins: the pending hide is cancelled and the
     half-faded panel leaves at once, so the fresh one is the only rail. */
  function cancelStripClose() {
    const node = state.stripClosing;
    const cards = state.stripClosingCards;
    if (state.stripCloseTimer) {
      clearTimeout(state.stripCloseTimer);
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
    for (let i = 0; i < cards.length; i++) {
      const img = cards[i] && cards[i].getElementsByTagName('img')[0];
      if (!img) continue;
      img.onload = null;
      img.onerror = null;
      img.removeAttribute('src');
    }
  }

  /* Only hand focus back to something that still exists; when the drawer was
     opened from the body, removing the card already returns focus to it. */
  function restoreStripFocus(opener) {
    if (!opener || opener === doc.body || opener === doc.documentElement) return;
    if (typeof opener.focus !== 'function') return;
    if (doc.documentElement && doc.documentElement.contains && !doc.documentElement.contains(opener)) return;
    try { opener.focus(); } catch (e) { /* noop */ }
  }

  /* While the drawer is open every key is its: the panel is a layer over the
     film, so nothing behind it may seek, play or change volume. */
  function stripKey(name) {
    if (!state.strip) return false;
    if (name === 'ArrowLeft') { selectStrip(state.stripIndex - 1, true); return true; }
    if (name === 'ArrowRight') { selectStrip(state.stripIndex + 1, true); return true; }
    if (name === 'Home') { selectStrip(0, true); return true; }
    if (name === 'End') { selectStrip((state.stripCards || []).length - 1, true); return true; }
    if (name === 'ArrowUp' || name === 'Escape' || name === 'Back') { closeStrip(true); return true; }
    if (name === 'Enter' || name === 'Space') { jumpToChapter(state.stripIndex); return true; }
    // ArrowDown, Tab and anything else are swallowed on purpose.
    return true;
  }

  /* Clicking the picture (or anywhere outside the panel) dismisses the drawer,
     exactly like a native overlay — and without playing/pausing the film, so
     the click is taken in the capture phase, before the stage's own toggle. */
  function onStageClickCapture(evt) {
    const panel = state.strip;
    if (!panel) return;
    const target = evt && evt.target;
    if (target && panel.contains && panel.contains(target)) return;
    if (evt.preventDefault) evt.preventDefault();
    if (evt.stopPropagation) evt.stopPropagation();
    closeStrip(false);
  }

  /* -------------------------------------------------------------- markers */

  function setMarkers(data) {
    if (state.destroyed) return;
    // A new timeline under an open drawer: drop it instantly, the cards belong
    // to the chapters that were on screen.
    if (state.strip) closeStrip(false, true);
    state.markers = data && data.chapters ? data : sanitizeMarkers(data);
    state.chapters = state.markers.chapters || [];
    renderChapters();
    renderTicks();
    tick();
    syncPeek();
  }

  /* The engine polls `/api/torrents` every 2 s and hands the entry over. The
     piece map that used to read it was dropped: a row of green dots above the
     seek read as a download bar on top of a fully downloaded file. */
  function setTorrent(torrent) {
    if (state.destroyed || isLocal) return;
    state.torrent = torrent || null;
  }

  /* ----------------------------------------------------------------- boot */

  function destroy() {
    state.destroyed = true;
    hidePeek();
    clearStripThumbTimer();
    cancelStripClose();
    releaseStripThumbs(state.stripCards);
    removeNode(state.strip);
    state.strip = null;
    state.stripRail = null;
    state.stripCards = null;
    state.stripIndex = -1;
    removeNode(state.peek);
    state.peek = null;
    state.peekRail = null;
    if (nodes.stage) nodes.stage.classList.remove('is-strip-open');
  }

  if (nodes.skipIntro) {
    nodes.skipIntro.addEventListener('click', (evt) => {
      if (evt && evt.stopPropagation) evt.stopPropagation();
      skipIntro();
    });
  }
  if (nodes.nextEpisode) {
    nodes.nextEpisode.addEventListener('click', (evt) => {
      if (evt && evt.stopPropagation) evt.stopPropagation();
      nextEpisode();
    });
  }

  /* The chapter bar is the door of the drawer: a click on it opens the panel,
     and it never starts a seek drag on the slider the bar sits in (the seek's
     pointerdown is on #pl-seek, an ancestor, so this stops it there). */
  if (nodes.chapters) {
    // Focusable, so a keyboard or a TV remote can reach the door: Enter, Space
    // and Down open it *while the bar has the focus* — the arrow keeps its
    // volume meaning everywhere else.
    nodes.chapters.setAttribute('tabindex', '0');
    nodes.chapters.setAttribute('role', 'button');
    nodes.chapters.setAttribute('aria-haspopup', 'dialog');
    nodes.chapters.setAttribute('aria-expanded', 'false');
    nodes.chapters.addEventListener('pointerdown', (evt) => {
      if (evt && evt.stopPropagation) evt.stopPropagation();
    });
    nodes.chapters.addEventListener('click', (evt) => {
      if (evt && evt.stopPropagation) evt.stopPropagation();
      openStrip();
    });
  }

  /* Captured on the stage, before the chrome's own click-to-play: a press
     outside the open drawer dismisses it instead of pausing the film. */
  if (nodes.stage) nodes.stage.addEventListener('click', onStageClickCapture, true);

  /* Wheel down over the picture opens the drawer, the way the standalone
     player did; a wheel with the HUD hidden only brings the HUD back. */
  function onStageWheel(evt) {
    if (!evt) return;
    // Up closes what down opened: the wheel is one gesture, not a one-way door.
    if (evt.deltaY < 0 && state.strip) {
      closeStrip(true);
      if (evt.preventDefault) evt.preventDefault();
      return;
    }
    if (evt.deltaY <= 0 || state.strip) return;
    if (ctx.ui.hidden()) { ctx.ui.reveal(); if (evt.preventDefault) evt.preventDefault(); return; }
    if (!openStrip()) return;
    if (evt.preventDefault) evt.preventDefault();
  }
  if (nodes.stage) {
    try { nodes.stage.addEventListener('wheel', onStageWheel, { passive: false }); }
    catch (e) { nodes.stage.addEventListener('wheel', onStageWheel, false); }
  }

  /* The phone's own door to the drawer: a swipe up over the picture opens it,
     a swipe down closes it. A swipe has travel, so taps and the double-tap
     seek never reach here, and a gesture that starts on a control belongs to
     that control (the slider drag is not a swipe either). */
  const SWIPE_MIN = 56;
  let gesture = null;

  function swipeIsOurs(target) {
    if (!target || typeof target.closest !== 'function') return false;
    return !target.closest('.pl-bottom, .pl-pills, .pl-menu-wrap, .seek-strip, .pl-settings, .pl-captions');
  }

  function onSwipeDown(evt) {
    if (!evt || evt.pointerType === 'mouse') return;
    gesture = swipeIsOurs(evt.target)
      ? { x: evt.clientX, y: evt.clientY, t: Date.now() }
      : null;
  }

  function onSwipeUp(evt) {
    if (!gesture || !evt) return;
    const dx = evt.clientX - gesture.x;
    const dy = evt.clientY - gesture.y;
    const elapsed = Date.now() - gesture.t;
    gesture = null;
    if (elapsed > 900) return;                                   // a slow drag, not a flick
    if (Math.abs(dy) < SWIPE_MIN || Math.abs(dy) < Math.abs(dx) * 1.4) return;
    if (dy < 0) {
      if (state.strip) return;
      openStrip();
    } else if (state.strip) {
      closeStrip(true);
    }
  }

  if (nodes.stage) {
    nodes.stage.addEventListener('pointerdown', onSwipeDown, false);
    doc.addEventListener('pointerup', onSwipeUp, false);
    doc.addEventListener('pointercancel', () => { gesture = null; }, false);
  }

  /* The drawer, for the host/chrome: open it on a wheel or a D-pad press
     without this module ever owning a global key listener. */
  function toggleStrip() {
    if (state.strip) { closeStrip(true); return false; }
    return openStrip();
  }

  function isStripOpen() {
    return !!state.strip;
  }

  return {
    state,
    setMarkers,
    setTorrent,
    tick,
    skipIntro,
    nextEpisode,
    handleKey,
    peekAtRatio,
    hidePeek,
    renderChapters,
    destroy,
    focusRing,
    // The drawer, for the host/chrome: open it on a wheel or a D-pad press
    // without this module ever owning a global key listener.
    openStrip,
    closeStrip,
    toggleStrip,
    isStripOpen,
    syncPeek,
  };
}

/* Seconds as the times row spells them (kept local: extras must not depend on
   the chrome's formatter). */
function fmt(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return (h > 0 ? h + ':' + (m < 10 ? '0' + m : m) : String(m)) + ':' + (s < 10 ? '0' + s : s);
}
