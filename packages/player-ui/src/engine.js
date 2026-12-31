/*
 * Playback engine: the stream, the clock, the waiting overlay, resume and the
 * progress callback. It knows the server's HTTP contract and nothing about the
 * page it is embedded in — `baseUrl`/`token` come from `mount()`.
 */

import Hls from '../vendor/hls.min.cjs';
import { waitingLabel, WAIT_MS, pct } from './waiting.js';
import { sanitizeMarkers } from './markers.js';
import { createSeekGuard, staleGapAt } from './seekguard.js';
import { resolveTotal } from './clock.js';
import { createStateEngineAdapter } from './state-engine-adapter.js';

function stateEngineEnabled(value) {
  return value === true || value === 1 || value === '1' || value === 'true' ||
    value === 'on' || value === 'yes';
}

const RETRY_MS = 2000;
const MAX_RETRIES = 60;
const POLL_MS = 2000;
const TICK_MS = 1000;
const SAVE_EVERY_MS = 5000;
const RESUME_MIN = 20;
const RESUME_END = 0.93;
const REPORT_EVERY_MS = 15000;
const RING_MIN_S = 0.5;
/* A seek sits in `seeking` until the target has data. Short seeks land in a
   frame or two and must not flash the ring; one that is still in flight after
   this long is a wait the user can see, and gets the ring even if the element
   never fires `waiting` for it (measured on the production HLS route: the seek
   to 900 s emitted `seeking` and nothing else for 14 s). */
const SLOW_SEEK_MS = 250;
// The first play of a library file can hit the probe while it is still running
// (the route answers 404 until ffprobe finishes): ask again a few times.
const MARKERS_TRIES = 4;
const MARKERS_RETRY_MS = 1500;
/* While the guard waits for production, the demand to produce further ahead is
   repeated at most once per window (lost request, session not registered yet). */
const SEEK_DEMAND_MS = 2000;
const SEEK_DEMAND_SLACK_S = 0.25;
/* Minimum gap between source reloads while a seek target sits on a stale gap
   flag (hls.js keeps `gap = old.gap || new.gap` when the playlist updates). */
const SEEK_RELOAD_MS = 2000;

export function targetKey(target) {
  if (!target) return '';
  return target.kind === 'local' ? 'local:' + String(target.ref) : String(target.hash);
}

export function localName(ref) {
  const text = String(ref || '');
  let base = text.replace(/-/g, '+').replace(/_/g, '/');
  while (base.length % 4) base += '=';
  let path = '';
  try { path = atob(base); } catch (e) { path = ''; }
  if (!path) return 'arquivo local';
  try {
    const bytes = new Uint8Array(path.length);
    for (let i = 0; i < path.length; i++) bytes[i] = path.charCodeAt(i) & 0xff;
    if (typeof TextDecoder === 'function') path = new TextDecoder('utf-8').decode(bytes);
  } catch (e) { /* latin1 fallback: a crooked name never blocks playback */ }
  const parts = String(path).split(/[\\/]/);
  return parts[parts.length - 1] || 'arquivo local';
}

export function createEngine(ctx) {
  const api = ctx.api;
  const opts = ctx.opts;
  const HlsImpl = (opts && opts.__hls) || Hls;
  const target = ctx.target;
  const video = ctx.nodes.video;
  const isLocal = target.kind === 'local';
  const key = targetKey(target);
  const enc = encodeURIComponent;
  const storePrefix = typeof opts.storagePrefix === 'string' ? opts.storagePrefix : 'liveplay.';

  const state = {
    gen: 0,
    hls: null,
    retries: 0,
    retryTimer: null,
    resumeAt: 0,
    duration: 0,
    localDuration: 0,
    torrent: null,
    markers: sanitizeMarkers(null),
    pollTimer: null,
    waitTimer: null,
    waitPos: 0,
    waitAt: 0,
    markersTimer: null,
    waiting: false,
    loading: false,
    downloadPct: 0,
    autoplay: opts.autoplay !== false,
    reportAt: 0,
    lastSaveAt: 0,
    destroyed: false,
    seekPending: false,
    seekSlow: false,
    seekTimer: null,
    seekDemandAt: 0,
    seekReloadAt: 0,
    tickPos: null,
    /* The element said it has nothing to paint: `waiting`/`stalled` set it,
       `playing`/`canplay`/`seeked` clear it. readyState alone is not enough
       (a starved HLS stream often sits at 2, HAVE_CURRENT_DATA). */
    mediaGap: false,
    // The seek in flight is a promise the viewer asked for (opening pill),
    // not an incidental seek: it must not be dropped silently.
    seekHold: false,
  };

  /* Keeps insisting on a seek the growing playlist has not covered yet. */
  const guard = createSeekGuard();

  /* State-engine integration (flag `stateEngine`, default off): the isolated
     chart owns playback transitions; effects delegate to the legacy engine
     functions below. With the flag off no adapter exists and nothing changes. */
  const useStateEngine = stateEngineEnabled(opts.stateEngine);
  let stateEngine = null;
  let pendingSeekIntent = null;

  function emitEngine(type, payload, epochId) {
    if (!stateEngine || state.destroyed) return;
    const event = { type };
    if (payload !== undefined) event.payload = payload;
    if (epochId !== undefined) event.epochId = epochId;
    stateEngine.dispatch(event);
  }

  function currentEpoch() {
    return stateEngine ? stateEngine.getState().epochId : undefined;
  }

  function waitForAbort(signal, onAbort) {
    return new Promise((resolve, reject) => {
      const abort = () => {
        try {
          if (onAbort) onAbort();
        } catch (e) { /* teardown hook never throws */ }
        const error = new Error('state-engine channel aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (!signal) {
        reject(new Error('state-engine effect has no signal'));
        return;
      }
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  /* Listeners are tracked so `destroy()` can take every one of them back. */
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

  /* ------------------------------------------------------------------ paths */

  function streamPath() {
    return isLocal
      ? '/hls/local/' + enc(target.ref) + '/master.m3u8'
      : '/hls/' + enc(target.hash) + '/' + target.index + '/master.m3u8';
  }

  function streamFallbackPath() {
    return isLocal ? '' : '/stream/' + enc(target.hash) + '/' + target.index;
  }

  function markersPath() {
    return isLocal
      ? '/markers/local/' + enc(target.ref)
      : '/markers/' + enc(target.hash) + '/' + target.index;
  }

  /* The stop of this playback session on the server (item 4): closing the
     player kills its ffmpeg now instead of at the 600 s idle timeout. A
     plain video pause does NOT stop: the player is still open, and killing
     the remuxer would restart the remux from segment zero on resume. */
  function sessionStopPath() {
    return isLocal
      ? '/api/local/hls?ref=' + enc(target.ref)
      : '/api/torrents/' + enc(target.hash) + '/' + target.index + '/hls';
  }

  function stopSession() {
    try {
      const answer = api.request(sessionStopPath(), { method: 'DELETE', keepalive: true });
      if (answer && typeof answer.catch === 'function') answer.catch(() => {});
    } catch (e) { /* a stop that never lands is the idle timeout's problem */ }
  }

  /* Ask the server to produce past what the playlist has announced: with the
     throttle paused, a seek clamped to the frontier alone never requests a
     segment, so production would stay frozen forever. */
  function seekDemandPath() {
    return isLocal
      ? '/api/local/hls/seek?ref=' + enc(target.ref)
      : '/api/torrents/' + enc(target.hash) + '/' + target.index + '/hls/seek';
  }

  /* Is the target inside a range the element already has in memory? A gap in
     an EVENT playlist is seekable (the timeline includes it) but not buffered,
     so seekable alone cannot tell a covered seek from one that still needs the
     server to produce the segment. 0.5 s at the start / 0.25 s at the end
     absorbs the rounding between playlist positions and media timestamps. */
  function isBuffered(seconds) {
    const at = Number(seconds);
    if (!Number.isFinite(at) || at < 0) return false;
    try {
      const ranges = video.buffered;
      if (!ranges || !ranges.length) return false;
      for (let i = 0; i < ranges.length; i++) {
        const start = Number(ranges.start(i));
        const end = Number(ranges.end(i));
        if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
        if (at >= start - 0.5 && at <= end + 0.25) return true;
      }
    } catch (e) { /* no buffer ranges available */ }
    return false;
  }

  /* The guard's `opts.buffered` view: only a real buffered timeline can prove
     a gap. An element with no buffered ranges at all (before metadata, or a
     media stub that never models buffering) has no information to call the
     target a hole, so `undefined` preserves the old landing behavior while
     `isBuffered` still asks for the production demand. */
  function bufferedState(seconds) {
    const ranges = video.buffered;
    if (!ranges || !ranges.length) return undefined;
    return isBuffered(seconds);
  }

  function seekNeedsDemand(seconds) {
    const next = Number(seconds);
    if (!Number.isFinite(next) || next <= 0) return false;
    const frontier = producedFrontier();
    if (!(frontier > 0) || next > frontier + SEEK_DEMAND_SLACK_S) return true;
    return !isBuffered(next);
  }

  function sendSeekDemand(seconds, signal) {
    const next = Number(seconds);
    if (!Number.isFinite(next) || next < 0) return;
    state.seekDemandAt = Date.now();
    try {
      const options = signal ? { signal } : undefined;
      const answer = api.post(seekDemandPath(), { seconds: next }, options);
      if (answer && typeof answer.catch === 'function') answer.catch(() => {});
    } catch (e) { /* best effort: a lost demand must never break playback */ }
  }

  const thumbs = {
    url(seconds, width) {
      const t = Math.max(0, Math.round(Number(seconds) || 0));
      const w = width || 240;
      return api.url(isLocal
        ? '/thumb/local/' + enc(target.ref) + '?t=' + t + '&w=' + w
        : '/thumb/' + enc(target.hash) + '/' + target.index + '?t=' + t + '&w=' + w);
    },
  };

  /* ------------------------------------------------------------- resume/pos */

  function store(action, k, value) {
    if (opts.storage === false) return value === undefined ? null : undefined;
    // Reading `localStorage` itself throws in a third-party iframe (SecurityError,
    // not an exception from getItem): the whole access has to be inside the
    // guard, or resume would take the player down.
    try {
      const storage = ctx.win && ctx.win.localStorage;
      if (!storage) return null;
      if (action === 'get') return storage.getItem(k);
      if (action === 'remove') storage.removeItem(k);
      else storage.setItem(k, String(value));
    } catch (e) { /* private mode, quota, cross-origin frame: resume is a nicety */ }
    return null;
  }

  function posKey() { return storePrefix + 'pos.' + key + ':' + (target.index || 0); }
  function pctKey() { return storePrefix + 'pct.' + key + ':' + (target.index || 0); }

  function savedPosition() {
    const pos = Number(store('get', posKey()));
    if (!Number.isFinite(pos) || pos < RESUME_MIN) return 0;
    const pct = Number(store('get', pctKey()));
    if (Number.isFinite(pct) && pct >= RESUME_END) return 0;
    return pos;
  }

  /* Resume is a position, and a fraction only when the total is final: the sum
     of a playlist that is still being written would make the middle of a
     download look like the end of the episode (`RESUME_END`) and throw the saved
     position away. */
  function savePosition() {
    if (opts.storage === false) return;
    const t = Number(video.currentTime) || 0;
    if (!Number.isFinite(t) || t <= 0) return;
    const total = clockTotal();
    if (total.seconds > 0 && !total.live && t >= total.seconds * RESUME_END) {
      store('remove', posKey());
      store('remove', pctKey());
      return;
    }
    store('set', posKey(), Math.round(t));
    if (total.seconds > 0 && !total.live) store('set', pctKey(), (t / total.seconds).toFixed(4));
    else store('remove', pctKey());
  }

  /* ----------------------------------------------------------------- report */

  /* The total this engine works with, resolved the same way the bar resolves
     it: the probe's duration, a finite `video.duration`, or the produced sum of
     a playlist that is still being written (`clock.js`). `state.duration` stays
     the probe's own answer — monotonic, never the growing number. */
  function clockTotal() {
    return resolveTotal(video, state.duration, 0);
  }

  function reportSnapshot() {
    if (typeof opts.onReport !== 'function') return;
    const position = Number(video.currentTime) || 0;
    const total = clockTotal();
    // A growing playlist has no honest length yet, and a report is a fraction
    // somebody will act on ("watched"): the producer total would mark a half
    // downloaded episode as finished. No total, no report.
    if (!(total.seconds > 0) || total.live) return;
    try {
      opts.onReport({ position, duration: total.seconds });
    } catch (e) { /* a broken consumer must not stop the film */ }
  }

  function reportTick() {
    if (typeof opts.onReport !== 'function') return;
    if (video.paused || video.ended) return;
    const now = Date.now();
    if (!state.reportAt) state.reportAt = now;
    if (now - state.reportAt < REPORT_EVERY_MS) return;
    state.reportAt = now;
    reportSnapshot();
  }

  /* --------------------------------------------------------- waiting overlay */

  function showWaiting() {
    if (isLocal) return;
    state.waiting = true;
    const text = waitingLabel(torrentState());
    if (ctx.nodes.waiting.textContent !== text) ctx.nodes.waiting.textContent = text;
    ctx.nodes.waiting.hidden = false;
    ctx.nodes.root.classList.add('is-waiting');
    /* Through refreshLoading, never straight to setLoading: that function owns
       `state.loading`, and a direct call left it thinking the ring was still
       off — so the ring that showWaiting turned on had nothing to turn it off
       when the picture moved again, and the overlay sat over the film for the
       rest of the session (measured: 28 s of playback with the ring up). */
    refreshLoading();
  }

  function hideWaiting() {
    if (!state.waiting && ctx.nodes.waiting.hidden) return;
    state.waiting = false;
    ctx.nodes.waiting.hidden = true;
    ctx.nodes.waiting.textContent = '';
    ctx.nodes.root.classList.remove('is-waiting');
    refreshLoading();
  }

  function resetWaitingClock() {
    state.waitPos = Number(video.currentTime) || 0;
    state.waitAt = Date.now();
    hideWaiting();
  }

  function tickWaiting() {
    if (state.destroyed || !state.gen) return;
    tickSeekGuard();
    const pos = Number(video.currentTime) || 0;
    /* A frame that advanced between ticks proves the picture is playing: stale
       `mediaGap`/`seekSlow` latches from a lost event do not survive it. */
    if (state.tickPos !== null && pos > state.tickPos + 0.05) clearStaleLatches();
    state.tickPos = pos;
    /* Recompute the ring every tick, whatever the events did or did not say:
       the element is the source of truth, and a stream that goes quiet without
       emitting anything (the shape of a held seek) must not leave a frozen
       picture with no animation on top of it. */
    refreshLoading();
    // A library file waits for nothing: "aguardando dados" is torrent
    // vocabulary and would be a lie there.
    if (isLocal) { hideWaiting(); return; }
    if (video.paused || video.ended) {
      state.waitPos = pos;
      state.waitAt = Date.now();
      hideWaiting();
      return;
    }
    const now = Date.now();
    if (pos > state.waitPos + 0.05) {
      state.waitPos = pos;
      state.waitAt = now;
      hideWaiting();
      return;
    }
    if (!state.waitAt) state.waitAt = now;
    if (now - state.waitAt >= WAIT_MS) showWaiting();
    else hideWaiting();
  }

  /* A seek the EVENT playlist does not cover yet is clamped by hls.js to the
     frontier. The guard keeps the target alive so this tick can put the
     playhead back there once production has moved. */
  /* How far production has announced itself: the end of the last seekable
     range, 0 when there is none yet. The guard uses it to tell a slow
     conversion (frontier still growing) from a stalled one. */
  function producedFrontier() {
    try {
      const ranges = video.seekable;
      if (!ranges || !ranges.length) return 0;
      const end = Number(ranges.end(ranges.length - 1));
      return Number.isFinite(end) && end > 0 ? end : 0;
    } catch (e) { return 0; }
  }

  /* Can the source still produce more? A frozen frontier means two different
     things depending on this: a torrent waiting 25 s for the pieces of the next
     fragment (normal, the jump must keep waiting) or a download the viewer
     stopped (nothing will ever come, say so instead of waiting forever).
     A missing snapshot is not proof of death, and a local remux has no torrent
     to ask about. */
  function sourceAlive() {
    if (isLocal) return true;
    const t = state.torrent;
    if (!t) return true;
    const status = Number(t.status);
    if (!Number.isFinite(status)) return true;
    return status !== 0;    // Transmission: 0 = stopped
  }

  function maybeSeekDemand(goal, now) {
    if (goal === null || !seekNeedsDemand(goal)) return;
    if (state.seekDemandAt && now - state.seekDemandAt < SEEK_DEMAND_MS) return;
    sendSeekDemand(goal);
  }

  function hlsDetails() {
    const hls = state.hls;
    if (!hls || !Array.isArray(hls.levels)) return null;
    const list = [];
    for (let i = 0; i < hls.levels.length; i++) {
      const level = hls.levels[i];
      if (level && level.details) list.push(level.details);
    }
    return list.length ? list : null;
  }

  /* hls.js keeps a filled gap flagged behind the playlist end (`gap = old.gap
     || new.gap`), so fragment selection skips the now-real segment and the
     seek never lands. Reloading the source rebuilds details and fragment
     tracker without stale gap flags; the guard keeps the target armed and
     re-applies it when the fresh manifest parses. */
  function maybeReloadStaleGap(goal, buffered, now) {
    if (goal === null || buffered !== false) return;
    if (state.seekReloadAt && now - state.seekReloadAt < SEEK_RELOAD_MS) return;
    if (state.seekReloadGoal === goal) return;
    const details = hlsDetails();
    if (!details || !staleGapAt(details, goal)) return;
    const hls = state.hls;
    if (!hls || typeof hls.loadSource !== 'function') return;
    state.seekReloadAt = now;
    state.seekReloadGoal = goal;
    try {
      hls.loadSource(api.url(streamPath()));
    } catch (e) {
      return;
    }
    try { video.currentTime = goal; } catch (e) { /* seek before metadata */ }
  }

  function tickSeekGuard() {
    const now = Date.now();
    const goal = guard.target();
    const buffered = goal === null ? undefined : bufferedState(goal);
    maybeReloadStaleGap(goal, buffered, now);
    const verdict = guard.tick(Number(video.currentTime) || 0, producedFrontier(), now,
      { alive: sourceAlive(), buffered });
    if (verdict === 'retry') {
      state.seekPending = true;
      const target = guard.target();
      try { video.currentTime = target; } catch (e) { /* seek before metadata */ }
      maybeSeekDemand(target, now);
      const hls = state.hls;
      if (hls && typeof hls.startLoad === 'function') {
        try { hls.startLoad(target); } catch (e) { /* keep seeking */ }
      }
      refreshLoading();
      // The pills repaint from here: a committed jump keeps its own waiting
      // state on screen until this lands.
      ctx.ui.paintProgress();
      return;
    }
    if (verdict === 'wait') {
      // The target is ahead of production: the guard keeps it and re-applies
      // it when the playlist covers it. Seeking now would clamp back to the
      // frontier and reset the buffer, so the element is left alone and only
      // the ring says a seek is still in flight.
      state.seekPending = true;
      const target = guard.target();
      maybeSeekDemand(target, now);
      if (stateEngine && target !== null &&
          stateEngine.getState().value === 'seeking.requesting') {
        emitEngine('SEGMENT_PENDING', { position: target }, currentEpoch());
      }
      refreshLoading();
      ctx.ui.paintProgress();
      return;
    }
    if (verdict === 'landed' || verdict === 'expired') {
      // A committed jump that cannot be completed is not silent: the pill goes
      // back to its normal label and the hint says why the playhead stayed.
      if (verdict === 'expired' && state.seekHold) {
        ctx.ui.setHint('a abertura ainda não baixou. toque na pill para esperar de novo.');
      }
      state.seekPending = false;
      state.seekHold = false;
      if (verdict === 'landed' && goal !== null) {
        emitEngine('SEGMENT_READY', { position: goal }, currentEpoch());
      }
      refreshLoading();
      ctx.ui.paintProgress();
      return;
    }
    // The guard is still armed but its retry backoff has not elapsed yet (a
    // gap target keeps ticking between retries): the demand cadence is owned
    // by SEEK_DEMAND_MS, not by the guard backoff, so the server keeps being
    // asked for the segment until it is buffered.
    maybeSeekDemand(guard.target(), now);
  }

  function torrentState() {
    const t = state.torrent || {};
    return {
      peers: t.peersConnected !== undefined ? t.peersConnected : t.peers,
      rate: t.rateDownload,
      status: t.status,
    };
  }

  /* The ring is the only node that paints the percentage, so it gets the same
     pt-BR formatter the old pill used ("42,0%"), not a second, coarser one. */
  function labelFromTorrent() {
    const percent = pct(state.torrent && state.torrent.percentDone);
    return percent === null ? '' : percent + '%';
  }

  /* Torrent-side numbers for the overlay and the ring. One request every 2 s
     while the player is mounted; a failure is silent (the film is the point). */
  function pollTorrents() {
    if (isLocal || state.destroyed) return;
    api.json('/api/torrents').then((data) => {
      if (state.destroyed) return;
      const list = data && Array.isArray(data.torrents) ? data.torrents : [];
      const want = String(target.hash || '').toLowerCase();
      let found = null;
      for (let i = 0; i < list.length; i++) {
        const t = list[i] || {};
        const h = String(t.hash || t.hashString || '').toLowerCase();
        if (h === want) { found = t; break; }
      }
      state.torrent = found;
      // The piece map needs the file's offset inside the torrent: hand the
      // whole entry over instead of making the extras fetch it again.
      if (ctx.extras) ctx.extras.setTorrent(found);
      const pct = Number(found && found.percentDone);
      state.downloadPct = Number.isFinite(pct) ? pct * 100 : 0;
      // Subtitles: "the download is over" is the fact that closes the window
      // of automatic translation (a finished file has nothing left to
      // translate). A torrent missing from the snapshot is not "complete".
      // `rate` is the movement the subtitle list waits on: percentDone only
      // moves when a piece completes, so a slow head can sit at 0 % for
      // minutes while bytes are clearly arriving. It only counts while the
      // torrent is actually downloading: Transmission keeps reporting the last
      // rate on a stopped torrent (measured: 4096 B/s forever after a pause),
      // and that leftover is not progress.
      if (ctx.subs && ctx.subs.setProgress) {
        const rate = Number(found && found.rateDownload);
        const downloading = Number(found && found.status) === 4; // STATUS_DOWNLOADING
        ctx.subs.setProgress({
          known: !!found && Number.isFinite(pct),
          complete: Number.isFinite(pct) ? pct >= 0.999 : false,
          percentDone: Number.isFinite(pct) ? pct : 0,
          rate: Number.isFinite(rate) && rate > 0 ? rate : 0,
          downloading,
        });
      }
      if (state.waiting) showWaiting();
      else refreshLoading();
    }).catch(() => { /* offline is not an error here */ });
  }

  /* ---------------------------------------------------------------- loading */

  /* Drop the wait latches (and the slow-seek timer) without touching the seek
     target: `retry()`/`scheduleRetry()` rebuild the stream from scratch and
     must not inherit a latch from the old one. */
  function clearSeekLatches() {
    state.mediaGap = false;
    state.seekSlow = false;
    if (state.seekTimer) { clearTimeout(state.seekTimer); state.seekTimer = null; }
  }

  /* A frame that moved means the picture is not waiting for data; a seek still
     in flight is the one case where the latch is not stale. */
  function clearStaleLatches() {
    if (video.seeking) return;
    clearSeekLatches();
  }

  /* The ring means "the player is waiting for data", decided from the video,
     never from percentDone alone: a 40%-downloaded torrent that plays smoothly
     must show nothing. With the video actually playing (not paused, not
     ended, readyState >= 2, no gap/slow-seek latch and no pending seek stuck in
     a seeking element) the ring is hidden even while `seekPending` is true:
     the guard target and the production demand keep working without a ring
     over a picture that is moving. `state.waiting` is the overlay opened
     because the frame did not advance, so it keeps the ring up alongside it. */
  function refreshLoading() {
    if (state.destroyed) return;
    /* The gap is a latch, not a memory: it is armed by `waiting`/`stalled` and
       released by the facts that mean "there is data again" — a played frame,
       a landed seek, or a buffer with something ahead of the playhead. Events
       missed (a stream that resumes without a `playing` of its own) cannot
       leave the ring on screen for good. */
    if (state.mediaGap && !video.seeking && video.readyState >= 3) state.mediaGap = false;
    let loading = false;
    let label = '';

    const playing = !video.paused && !video.ended;
    const stalled = state.mediaGap || state.seekSlow || video.readyState < 2;
    const pendingSeek = (state.seekPending || state.waiting) && !!video.seeking;
    if (playing) {
      /* Two readings of the same fact: the event (`waiting`, and whatever sent
         it) and the property. The event is the one that fires while an HLS
         stream is starved with readyState at 2, which is the common shape of
         a buffering episode — the property alone missed it, and nothing
         re-evaluated the ring during the wait, so the screen sat frozen with
         no animation at all. A pending seek alone does not light it: only the
         frame being stopped/stalled, the element actually seeking, or the
         waiting overlay (frame did not advance for WAIT_MS) does. */
      if (stalled || pendingSeek || state.waiting) { loading = true; label = labelFromTorrent(); }
    } else if (video.paused) {
      // Base semantics: paused only shows the ring with no data ahead AND
      // something still to download. Stale mediaGap/seekSlow latches must not
      // light it over a paused picture with a complete buffer.
      const ahead = bufferedAhead();
      const done = state.downloadPct >= 99.9 || isLocal;
      if (!done && ahead < RING_MIN_S) { loading = true; label = labelFromTorrent(); }
    }

    if (loading === state.loading && !loading) return;
    state.loading = loading;
    ctx.ui.setLoading(loading, label);
  }

  function bufferedAhead() {
    const at = Number(video.currentTime) || 0;
    let ahead = 0;
    try {
      const ranges = video.buffered;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= at + 0.1 && ranges.end(i) > at) {
          ahead = Math.max(ahead, ranges.end(i) - at);
        }
      }
    } catch (e) { ahead = 0; }
    return ahead;
  }

  /* --------------------------------------------------------------- playback */

  function toggle() {
    if (!video) return;
    if (video.paused) {
      const p = video.play();
      if (p && typeof p.catch === 'function') p.catch(() => { /* autoplay policy */ });
    } else {
      video.pause();
    }
    ctx.ui.reveal();
  }

  /* Apply a seek target and, when the produced playlist does not cover it,
     send the production demand and restart hls loading. This is the legacy
     body used directly when the flag is off and by the adapter's
     `send-seek-demand` effect when the flag is on. */
  function applySeekTarget(next, hold, signal) {
    // The playlist may still be growing: remember where the user wants to be,
    // so the periodic tick can insist on it while hls.js clamps to the
    // frontier of what has already been produced. `now` and the position we
    // are leaving are the guard's clock and its direction.
    guard.arm(next, Date.now(), Number(video.currentTime) || 0, { hold });
    state.seekHold = hold;
    state.seekReloadAt = 0;
    state.seekReloadGoal = null;
    try { video.currentTime = next; } catch (e) { /* seek before metadata */ }
    if (seekNeedsDemand(next)) {
      sendSeekDemand(next, signal);
      const hls = state.hls;
      if (hls && typeof hls.startLoad === 'function') {
        try { hls.startLoad(next); } catch (e) { /* keep seeking */ }
      }
    }
    resetWaitingClock();
    /* A seek the user asked for re-evaluates the ring on the spot: if the
       element is already starved, the wait starts here and not on the next
       event; the `seeking` listener arms the slow-seek grace either way. */
    refreshLoading();
    ctx.ui.paintProgress();
  }

  /* `opts.hold` marks a committed jump (the opening pill): the target is a
     promise, so it is bounded by the probe's real length and not by what the
     playlist has produced so far. Clamping the TARGET to the produced prefix
     would make the seek land exactly on the frontier and look successful —
     the silent half of the "it only jumps as far as the download got" report. */
  function seekTo(seconds, seekOpts) {
    const requestedHold = !!(seekOpts && seekOpts.hold);
    const total = clockTotal();
    const producedIsALimit = !requestedHold && total.seconds > 0 && !total.live;
    const limit = requestedHold
      ? (state.duration > 0 ? state.duration : Number.MAX_SAFE_INTEGER)
      : (producedIsALimit ? total.seconds : Number.MAX_SAFE_INTEGER);
    const next = Math.min(limit, Math.max(0, Number(seconds) || 0));
    // A manual seek into a not-yet-produced or unbuffered HLS range must behave
    // like a committed jump: arm the guard and demand the target so the playhead
    // is not trapped at the frontier or in a gap.
    const hold = requestedHold || (!isLocal && seekNeedsDemand(next));
    if (stateEngine) {
      pendingSeekIntent = { key: String(next), position: next, hold };
      stateEngine.dispatch({ type: 'SEEK', payload: { position: next } });
      pendingSeekIntent = null;
      return;
    }
    applySeekTarget(next, hold);
  }

  /* What the pills need to know about a seek in flight: the guard's target,
     whether it is a committed jump, and whether it is still pending. */
  function seekState() {
    const goal = guard.target();
    return { pending: goal !== null && state.seekPending, target: goal, hold: goal !== null && state.seekHold };
  }

  /* Drop the seek in flight (a second press on a waiting pill): the playhead
     stays where it is and nothing is remembered. */
  function cancelSeek() {
    guard.cancel();
    state.seekPending = false;
    state.seekHold = false;
    state.seekDemandAt = 0;
    state.seekReloadAt = 0;
    refreshLoading();
    ctx.ui.paintProgress();
  }

  function seekBy(delta, side) {
    const from = Number(video.currentTime) || 0;
    const total = clockTotal();
    const limit = total.seconds > 0 && !total.live ? total.seconds : Number.MAX_SAFE_INTEGER;
    const next = Math.min(limit, Math.max(0, from + delta));
    seekTo(next);
    const sign = delta < 0 ? '-' : '+';
    ctx.ui.toast(sign + Math.abs(delta) + 's', side || (delta < 0 ? 'left' : 'right'));
    ctx.ui.reveal();
  }

  function destroyHls() {
    if (state.hls) {
      try { state.hls.destroy(); } catch (e) { /* noop */ }
      state.hls = null;
    }
  }

  function clearTimers() {
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    if (state.waitTimer) clearInterval(state.waitTimer);
    state.waitTimer = null;
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
    if (state.markersTimer) clearTimeout(state.markersTimer);
    state.markersTimer = null;
    if (state.seekTimer) clearTimeout(state.seekTimer);
    state.seekTimer = null;
  }

  /* The probe answers the duration AND the timeline (chapters, intro, credits):
     one request feeds the times row, the chapter bar and the pills. A crooked
     or missing answer leaves the extras hidden instead of raising. */
  function loadMarkers(token, attempt) {
    const tries = Number(attempt) || 0;
    api.json(markersPath()).then((data) => {
      if (token !== state.gen) return;
      const clean = sanitizeMarkers(data);
      state.markers = clean;
      const d = clean.duration;
      if (d > 0) {
        state.duration = d;
        ctx.ui.setDuration(d);
      }
      if (ctx.extras) ctx.extras.setMarkers(clean);
    }).catch(() => {
      if (token !== state.gen) return;
      // A torrent still waiting for data, or a library file whose ffprobe has
      // not finished: ask again before giving up on the chapter bar. The
      // video's own duration is the fallback meanwhile.
      if (tries + 1 < MARKERS_TRIES) {
        if (state.markersTimer) clearTimeout(state.markersTimer);
        state.markersTimer = setTimeout(() => loadMarkers(token, tries + 1), MARKERS_RETRY_MS);
        return;
      }
      if (ctx.extras) ctx.extras.setMarkers(null);
    });
  }

  /* A library file has no torrent UI, but its real duration still has to come
     from the probe: `video.duration` grows with an EVENT playlist. */
  function startHls(token) {
    const supported = HlsImpl && typeof HlsImpl.isSupported === 'function' && HlsImpl.isSupported();
    if (!supported) {
      if (isLocal) {
        ctx.ui.setHint('este navegador não reproduz HLS.');
        return;
      }
      startDirect(token);
      return;
    }
    const url = api.url(streamPath());
    const hls = new HlsImpl({
      enableWorker: true,
      lowLatencyMode: false,
      // With a token every playlist and segment needs it: hls.js resolves the
      // master's URIs and drops the query.
      xhrSetup: (xhr, xhrUrl) => {
        const withToken = api.url(xhrUrl);
        if (withToken !== xhrUrl) xhr.open('GET', withToken, true);
      },
      subtitleDisplay: false,
      startPosition: state.resumeAt > 0 ? state.resumeAt : 0,
      backBufferLength: 30,
      manifestLoadingTimeOut: 20000,
      fragLoadingTimeOut: 30000,
    });
    state.hls = hls;

    hls.on(HlsImpl.Events.ERROR, (_evt, data) => {
      if (token !== state.gen) return;
      if (!data || !data.fatal) return;
      // A broken subtitle rendition must never take the video down.
      if (String(data.details || '').toLowerCase().indexOf('subtitle') >= 0) return;
      if (stateEngine) {
        const transient = state.retries < MAX_RETRIES;
        if (!transient) {
          ctx.ui.setHint('não foi possível carregar o vídeo. toque em “Tentar de novo”.');
        }
        emitEngine('FAILED', {
          transient,
          position: Number(video.currentTime) || 0,
        });
        return;
      }
      scheduleRetry(token);
    });
    hls.on(HlsImpl.Events.MANIFEST_PARSED, () => {
      if (token !== state.gen) return;
      ctx.ui.setHint('');
      const goal = guard.target();
      if (goal !== null) {
        try { video.currentTime = goal; } catch (e) { /* seek before metadata */ }
      }
      emitEngine('MANIFEST_READY', { position: Number(video.currentTime) || 0 }, currentEpoch());
      tryPlay();
    });
    hls.on(HlsImpl.Events.FRAG_LOADED, () => {
      if (token !== state.gen) return;
      ctx.ui.setHint('');
      emitEngine('BUFFER_READY');
      refreshLoading();
    });

    hls.loadSource(url);
    hls.attachMedia(video);
    tryPlay();
  }

  function startDirect(token) {
    if (token !== state.gen) return;
    ctx.ui.setHint('HLS não é suportado neste navegador — usando o fluxo direto.');
    video.src = api.url(streamFallbackPath());
    try { video.load(); } catch (e) { /* noop */ }
    emitEngine('MANIFEST_READY', { position: 0 }, currentEpoch());
    tryPlay();
  }

  function scheduleRetry(token) {
    if (token !== state.gen) return;
    clearSeekLatches();
    if (state.retries >= MAX_RETRIES) {
      ctx.ui.setHint('não foi possível carregar o vídeo. toque em “Tentar de novo”.');
      return;
    }
    state.retries++;
    // The rebuilt player must not rewind.
    if (Number(video.currentTime) > 0) state.resumeAt = Number(video.currentTime);
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = setTimeout(() => {
      if (token !== state.gen) return;
      destroyHls();
      startHls(token);
    }, RETRY_MS);
  }

  function tryPlay() {
    if (!state.autoplay) return;
    const p = video.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        // In an iframe without a gesture the browser only allows muted
        // playback: play muted and give the sound back on the first input.
        if (!err || err.name !== 'NotAllowedError' || video.muted) return;
        video.muted = true;
        const again = video.play();
        if (again && typeof again.catch === 'function') again.catch(() => {});
        const unmute = () => {
          video.muted = false;
          state.autoplay = true;
        };
        listen(ctx.nodes.stage, 'pointerdown', unmute, { once: true });
        listen(ctx.nodes.stage, 'keydown', unmute, { once: true });
      });
    }
  }

  function retry() {
    clearSeekLatches();
    state.retries = 0;
    state.gen++;
    const token = state.gen;
    destroyHls();
    ctx.ui.setHint('');
    if (stateEngine) {
      const before = stateEngine.getState().value;
      stateEngine.dispatch({ type: 'LOAD' });
      if (stateEngine.getState().value === before) startHls(token);
      return;
    }
    startHls(token);
  }

  /* ------------------------------------------------------------------- boot */

  function start() {
    state.gen++;
    const token = state.gen;
    state.resumeAt = savedPosition();
    loadMarkers(token);
    // The name was painted by `mount()`: the host's title wins over the file
    // name, which is only the fallback (T55). Painting it again here is what
    // used to throw the host's label away.
    if (ctx.paintTitle) ctx.paintTitle();
    ctx.nodes.root.hidden = false;
    if (!isLocal) {
      pollTorrents();
      state.pollTimer = setInterval(pollTorrents, POLL_MS);
      resetWaitingClock();
    }
    // The tick runs for library files too: besides the waiting overlay it
    // drives the seek guard, and a local conversion grows the playlist the
    // same way a torrent one does.
    state.waitTimer = setInterval(tickWaiting, TICK_MS);
    // Subtitles: the derivation is the library's (the file's own pt-BR track
    // wins, otherwise the auto rendition; `translate` is not a host option any
    // more). The download state is what ends the automatic window.
    if (ctx.subs && ctx.subs.setProgress) {
      ctx.subs.setProgress({ known: false, complete: false, percentDone: 0 });
    }
    ctx.subs.load();
    if (stateEngine) stateEngine.dispatch({ type: 'LOAD' });
    else startHls(token);
  }

  /* Media wiring, once per mount. */
  function bindMedia() {
    /* `waiting`/`stalled` are the element saying "the picture stopped for lack
       of data". They used to reach only tickWaiting, which waits 4 s before
       showing the torrent overlay and returns early for a library file — so
       the ring never came up during a real buffer, and nothing on screen
       moved. The ring is refreshed from the event itself, no clock involved. */
    const mediaGap = () => {
      state.mediaGap = true;
      emitEngine('BUFFER_EMPTY');
      tickWaiting();
      refreshLoading();
    };
    listen(video, 'waiting', mediaGap);
    listen(video, 'stalled', mediaGap);
    /* Data is back: the ring goes with the same event. A seek in flight keeps
       its own slow-seek state; once the frame moves the latches are stale. */
    const gapOver = () => {
      clearStaleLatches();
      emitEngine('BUFFER_READY');
      refreshLoading();
    };
    const seekOver = () => {
      const goal = guard.target();
      clearSeekLatches();
      refreshLoading();
      const position = Number(video.currentTime) || 0;
      if (stateEngine && goal !== null && Math.abs(position - goal) <= 0.5) {
        emitEngine('SEGMENT_READY', { position: goal }, currentEpoch());
      }
    };
    listen(video, 'play', () => emitEngine('PLAY'));
    listen(video, 'playing', () => {
      clearStaleLatches();
      resetWaitingClock();
      emitEngine('PLAY');
      emitEngine('BUFFER_READY');
      refreshLoading();
    });
    /* A seek is the other way into a wait, and it does not always announce
       itself as `waiting`: the element goes to `seeking` and sits there while
       the target has no data (measured: 14 s of `seeking` with a frozen
       picture and not one `waiting`). Enter on the event, with a short grace
       so an instant seek does not flash the ring. */
    listen(video, 'seeking', () => {
      resetWaitingClock();
      if (state.seekTimer) clearTimeout(state.seekTimer);
      state.seekSlow = false;
      state.seekTimer = setTimeout(() => {
        state.seekTimer = null;
        if (state.destroyed || !video.seeking) return;
        state.seekSlow = true;
        refreshLoading();
      }, SLOW_SEEK_MS);
      refreshLoading();
    });
    listen(video, 'seeked', seekOver);
    listen(video, 'canplay', gapOver);
    listen(video, 'loadedmetadata', () => {
      const live = Number(video.duration);
      if (!state.duration && Number.isFinite(live) && live > 0 && live !== Infinity) {
        ctx.ui.setDuration(live);
      }
    });
    listen(video, 'pause', () => {
      emitEngine('PAUSE');
      savePosition();
      reportSnapshot();
      refreshLoading();
    });
    listen(video, 'ended', () => {
      emitEngine('ENDED', { position: Number(video.currentTime) || 0 });
      savePosition();
      reportSnapshot();
      refreshLoading();
    });
    listen(video, 'timeupdate', () => {
      reportTick();
      const now = Date.now();
      if (now - state.lastSaveAt < SAVE_EVERY_MS) return;
      state.lastSaveAt = now;
      savePosition();
    });
    listen(video, 'error', () => {
      const err = video.error;
      const code = err && typeof err.code === 'number' ? err.code : 0;
      if (code === 3 || code === 4) {
        ctx.ui.setHint('erro ao carregar o stream.');
        emitEngine('FAILED', {
          transient: false,
          position: Number(video.currentTime) || 0,
        });
      }
    });
  }

  function createEngineStateAdapter() {
    return createStateEngineAdapter({
      id: 'liveplay-player-' + key,
      actions: {
        loadSource(effect, context) {
          startHls(state.gen);
          return waitForAbort(context.signal, () => {
            const hls = state.hls;
            if (hls && typeof hls.stopLoad === 'function') {
              try { hls.stopLoad(); } catch (e) { /* noop */ }
            }
          });
        },
        startLoad(effect, context) {
          const current = stateEngine ? stateEngine.getState().value : '';
          const retryingLoading = typeof current === 'string' &&
            current.indexOf('loading') === 0;
          if (current === 'stalled' || retryingLoading) {
            scheduleRetry(state.gen);
          } else {
            const hls = state.hls;
            const goal = guard.target();
            if (hls && typeof hls.startLoad === 'function') {
              try {
                if (goal !== null) hls.startLoad(goal);
                else hls.startLoad();
              } catch (e) { /* keep going */ }
            }
          }
          return waitForAbort(context.signal, () => {
            const hls = state.hls;
            if (hls && typeof hls.stopLoad === 'function') {
              try { hls.stopLoad(); } catch (e) { /* noop */ }
            }
          });
        },
        sendSeekDemand(effect, context) {
          const keyName = String(effect.key);
          let next = Number(keyName);
          let hold = false;
          if (pendingSeekIntent && pendingSeekIntent.key === keyName) {
            next = pendingSeekIntent.position;
            hold = pendingSeekIntent.hold;
            pendingSeekIntent = null;
          }
          if (!Number.isFinite(next)) return undefined;
          applySeekTarget(next, hold, context.signal);
          return waitForAbort(context.signal, () => { cancelSeek(); });
        },
        refreshLoading() {
          refreshLoading();
          return undefined;
        },
        stopSession() {
          stopSession();
          return undefined;
        },
      },
    });
  }

  function destroy() {
    state.destroyed = true;
    state.gen++;
    guard.cancel();
    state.seekPending = false;
    state.seekHold = false;
    state.seekDemandAt = 0;
    savePosition();
    reportSnapshot();
    if (stateEngine) stateEngine.dispose();
    else stopSession();
    clearTimers();
    destroyHls();
    unlistenAll();
    try { video.pause(); } catch (e) { /* noop */ }
    try {
      video.removeAttribute('src');
      video.load();
    } catch (e) { /* noop */ }
  }

  if (useStateEngine) stateEngine = createEngineStateAdapter();
  bindMedia();

  return {
    state, stateEngine, thumbs, streamPath, markersPath, posKey, pctKey,
    start, destroy, toggle, seekTo, seekBy, seekState, cancelSeek, retry, tryPlay, refreshLoading,
    downloadPct: () => state.downloadPct,
    setAutoplay: (value) => { state.autoplay = value !== false; },
  };
}
