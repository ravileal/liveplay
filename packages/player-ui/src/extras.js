/*
 * The seek extras that the standalone player had and the first extraction left
 * behind: the "skip intro" / "next episode" pills, the chapter bar with the
 * title under the pointer, and the torrent piece map.
 *
 * Every bit of data comes from the engine's own routes:
 *   - `/markers/<hash>/<index>` and `/markers/local/<ref>` → chapters/intro/outro
 *   - `/api/torrents` → where the file starts inside the torrent
 *   - `/api/torrents/<hash>/pieces` → the base64 bitfield
 *
 * The module owns only its own nodes (`#pl-pills`, `#pl-chapters`,
 * `#pl-pieces`): no listener on `window` or `document`, keys arrive through
 * `handleKey()`, and the pieces poll is a timer this module takes back on
 * `destroy()`.
 */

import { sanitizeMarkers, spanHas, chapterAt, chapterIndexAt } from './markers.js';
import { pieceMap } from './pieces.js';

const PIECES_CELLS = 200;

const SKIP_TEXT = 'Pular abertura';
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
    torrent: null,
    pieces: null,
    cells: 0,
    pending: false,
    peeking: false,
    destroyed: false,
  };

  /* --------------------------------------------------------------- helpers */

  function duration() {
    if (state.markers && state.markers.duration > 0) return state.markers.duration;
    const live = Number(video && video.duration);
    return Number.isFinite(live) && live > 0 ? live : 0;
  }

  function at() {
    return Number(video && video.currentTime) || 0;
  }

  function canNext() {
    return typeof ctx.opts.onNext === 'function';
  }

  /* A pill that just appeared takes the focus, so a single OK press does what
     the pill says — the same rule the standalone player used. It never steals
     the focus from an open menu or a modal, and never touches a hidden HUD. */
  function claim(pill) {
    if (!pill || pill.hidden) return false;
    if (state.destroyed) return false;
    if (ctx.ui.hidden()) return false;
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

  function setPill(pill, key, show) {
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
      // host decides what "next" means.
      const text = key === 'next' ? NEXT_TEXT : SKIP_TEXT;
      if (pill.textContent !== text) pill.textContent = text;
      pill.setAttribute('aria-label', text);
    }
  }

  function tick(position) {
    if (state.destroyed) return;
    const t = Number(position == null ? at() : position) || 0;
    const markers = state.markers;

    const introOn = !!markers.intro && spanHas(markers.intro, t) && !video.ended;
    setPill(nodes.skipIntro, 'intro', introOn);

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
    const total = duration();
    let to = intro.end;
    if (total > 0) to = Math.min(to, Math.max(0, total - 0.25));
    ctx.eng.seekTo(to);
    state.shown.intro = false;
    if (nodes.skipIntro) nodes.skipIntro.hidden = true;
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
    if (!peek || nodes.chapters.hidden || !state.chapters.length) {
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

  /* -------------------------------------------------------------- markers */

  function setMarkers(data) {
    if (state.destroyed) return;
    state.markers = data && data.chapters ? data : sanitizeMarkers(data);
    state.chapters = state.markers.chapters || [];
    renderChapters();
    renderTicks();
    tick();
  }

  /* --------------------------------------------------------------- pieces */

  function renderPieces(cells) {
    const box = nodes.pieces;
    if (!box) return;
    if (!cells || !cells.length) {
      box.textContent = '';
      box.hidden = true;
      state.cells = 0;
      return;
    }
    if (state.cells !== cells.length) {
      box.textContent = '';
      for (let i = 0; i < cells.length; i++) {
        const dot = doc.createElement('span');
        dot.className = 'pl-piece';
        box.appendChild(dot);
      }
      state.cells = cells.length;
    }
    const kids = box.children;
    for (let i = 0; i < cells.length; i++) {
      const dot = kids[i];
      if (!dot) continue;
      dot.classList.toggle('is-on', cells[i] === 2);
      dot.classList.toggle('is-part', cells[i] === 1);
    }
    box.hidden = false;
  }

  function pollPieces() {
    if (state.destroyed || isLocal || !state.torrent || state.pending) return;
    state.pending = true;
    ctx.api.json('/api/torrents/' + enc(target.hash) + '/pieces').then((data) => {
      state.pending = false;
      if (state.destroyed || !state.torrent) return;
      const cells = pieceMap(state.torrent, target.index, data, PIECES_CELLS);
      state.pieces = cells;
      renderPieces(cells);
    }).catch(() => {
      // The torrent is gone or the poll lost the race: keep the last map
      // instead of blanking it (a stale map beats a flicker).
      state.pending = false;
    });
  }

  /* The engine polls `/api/torrents` every 2 s and hands the entry over, so the
     map follows the same clock as the waiting overlay: one poll owner, one
     interval, and nothing left running when the player unmounts. */
  function setTorrent(torrent) {
    if (state.destroyed || isLocal) return;
    state.torrent = torrent || null;
    if (!state.torrent) {
      renderPieces(null);
      return;
    }
    pollPieces();
  }

  /* ----------------------------------------------------------------- boot */

  function destroy() {
    state.destroyed = true;
    hidePeek();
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
    renderPieces,
    destroy,
    focusRing,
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
