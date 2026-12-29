/*
 * Seek guard: while the server is still producing an episode, the EVENT
 * playlist only announces what has been produced, and hls.js clamps any seek
 * to that frontier. The guard remembers where the user asked to go and lets
 * the engine insist on that target until production reaches it. Pure: no DOM,
 * no network, no timer of its own (the caller passes `now`).
 *
 * Two rules keep the memory useful instead of noisy:
 *
 *  - `landed` means the playhead is at the target, not merely near it. A seek
 *    the media element clamped to the produced frontier of a download is 1-3 s
 *    short of the target by construction; calling that a landing dropped the
 *    request and left the viewer at the end of the opening (or wherever the
 *    release point happened to be).
 *  - a seek is re-issued only once the frontier can cover the target. Setting
 *    `currentTime` past the produced end clamps straight back and throws away
 *    the buffer hls.js just built, so a guard that re-seeks on every retryMs
 *    freezes the film instead of advancing it — measured: 9 forced seeks in
 *    15 s with the playhead parked on the frontier.
 *
 * The deadline is not wall-clock time but the frontier itself: as long as the
 * produced frontier keeps growing, the target is still reachable and the guard
 * keeps waiting. A frontier that stopped growing for `stallMs` counts as a
 * real stall, and the guard gives up instead of waiting forever on a download
 * that stopped.
 *
 * There is one exception, and it is the opening pill: a `hold` target is a
 * promise the viewer just asked for, so a frozen frontier does not expire it
 * while the source can still produce. A torrent's remux stands still for up to
 * 25 s waiting for the pieces of the next fragment — measured — so the plain
 * stall clock dropped a perfectly reachable jump and parked the playhead on
 * the frontier, which is exactly the "it only jumps as far as the download
 * got" report. A hold target is dropped only when the source itself is gone
 * (`alive: false`).
 */

const TOLERANCE_S = 0.5;
const RETRY_MS = 1200;
const STALL_MS = 20000;
const GROWTH_S = 0.5;

function ms(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function createSeekGuard({ tolerance = TOLERANCE_S, retryMs = RETRY_MS, stallMs = STALL_MS } = {}) {
  const near = ms(tolerance, TOLERANCE_S);
  const every = ms(retryMs, RETRY_MS);
  const stall = ms(stallMs, STALL_MS);

  let goal = null;
  let forward = true;
  let pinned = false;
  let lastGrow = 0;
  let lastEdge = 0;
  let nextRetry = 0;
  let tries = 0;
  let retried = false;
  let retryAt = 0;

  function clear() {
    goal = null;
    forward = true;
    pinned = false;
    lastGrow = 0;
    lastEdge = 0;
    nextRetry = 0;
    tries = 0;
    retried = false;
    retryAt = 0;
  }

  /* At the target — or past it, which for a forward seek is the same thing:
     the film played into the target while the guard waited on production.
     The exception is a gap target that is not buffered: the element can sit on
     `currentTime === goal` for an instant before hls.js skips the hole to the
     next real chunk, and that skip is not a landing either. So
     `opts.buffered === false` never lands, whatever the position; omitting it
     keeps the old behavior. A backward seek cannot be won before the retry,
     but once the engine has applied `currentTime = goal` the film plays on
     from the target: a later tick inside normal playback drift (up to 1.5x the
     elapsed time) is a landing, not a reason to rewind every tick. An element
     that ignored the seek and stayed far ahead is still retried. */
  function reached(pos, at, buffered) {
    if (buffered === false) return false;
    if (Math.abs(pos - goal) <= near) return true;
    if (forward) return pos > goal + near;
    if (!retried) return false;
    if (pos < goal - near) return false;
    const elapsed = Math.max(0, at - retryAt) / 1000;
    const drift = Math.min(3, elapsed * 1.5);
    return pos <= goal + near + drift;
  }

  return {
    /* A new seek always wins over the one in flight: the target, the retry
       slot and the stall clock all start over from `now`. `from` is where the
       playhead was when the user asked; it fixes the direction, because a
       forward seek can be won by playing into the target and a backward one
       cannot. `opts.hold` marks a target the viewer committed to (the opening
       pill): it survives a frozen frontier while the source is alive. */
    arm(target, now, from, opts) {
      const to = Number(target);
      const at = Number(now);
      if (!Number.isFinite(to) || !Number.isFinite(at)) { clear(); return; }
      const start = Number(from);
      goal = to;
      forward = !Number.isFinite(start) || to >= start;
      pinned = !!(opts && opts.hold);
      lastGrow = at;
      lastEdge = 0;
      nextRetry = at;
      tries = 0;
      retried = false;
      retryAt = 0;
    },

    cancel() {
      clear();
    },

    target() {
      return goal;
    },

    /* True while the remembered target is a committed jump (opening pill). */
    held() {
      return pinned && goal !== null;
    },

    /* tick(position, frontier, now, opts) -> 'idle' | 'wait' | 'retry' | 'landed' | 'expired'.
       `frontier` is what production has announced so far (0 when nothing is
       seekable). Every tick that grows it by more than GROWTH_S restarts the
       stall clock.

       'wait' is the answer of a guard whose target the playlist cannot cover
       yet: the caller keeps the target and leaves the media element alone.

       `opts.alive === false` is the source saying it cannot produce any more
       (a stopped torrent): then even a hold target expires on the stall
       clock, and the caller is expected to say so instead of waiting forever.

       `opts.buffered === false` says the target is not in the element's
       buffered ranges (a gap in the EVENT playlist): it never lands and a
       covered gap target keeps retrying, renewing the stall clock because the
       frontier stops growing while the server still produces the segment.
       Omitting it keeps the old behavior. */
    tick(position, frontier, now, opts) {
      if (goal === null) return 'idle';
      const at = Number(now);
      if (!Number.isFinite(at)) return 'idle';
      const pos = Number(position);
      const gap = !!(opts && opts.buffered === false);
      if (Number.isFinite(pos) && reached(pos, at, opts && opts.buffered)) {
        clear();
        return 'landed';
      }
      const edge = Number(frontier);
      const known = Number.isFinite(edge) && edge > 0 ? edge : 0;
      if (known - lastEdge > GROWTH_S) {
        lastEdge = known;
        lastGrow = at;
      }
      const covered = known > 0 && known >= goal - near;
      // A gap behind the frontier is announced by the playlist but its
      // segment is not buffered yet: production is still working on it while
      // the frontier stays flat, so renew the stall clock on the gap retry.
      if (gap && covered) lastGrow = at;
      if (at - lastGrow > stall) {
        const alive = !(opts && opts.alive === false);
        // A committed jump waits for the bytes; only a source that cannot
        // produce any more is allowed to drop it.
        if (!(pinned && alive)) {
          clear();
          return 'expired';
        }
      }
      // The playlist does not cover the target yet: a seek now would clamp
      // right back to the frontier and reset the buffer.
      if (!covered) return 'wait';
      if (at < nextRetry) return 'idle';
      // A seek that keeps not landing on a covered target is a broken element,
      // not a slow producer: back off instead of hammering it every retryMs
      // until the stall clock runs out.
      tries += 1;
      retried = true;
      retryAt = at;
      nextRetry = at + every * Math.min(tries, 5);
      return 'retry';
    },
  };
}

/* hls.js merges a refreshed EVENT playlist onto the previous details with
   `gap = old.gap || new.gap`. A hole filled behind the playlist end therefore
   keeps `gap === true` even though its new tag list no longer carries GAP, and
   fragment selection skips the now-real segment. Detect that mismatch so the
   engine can reload the source and get fresh details. Pure: `detailsList` is
   an array of hls.js level details (each with `fragments`). */
export function staleGapAt(detailsList, seconds) {
  const at = Number(seconds);
  if (!Number.isFinite(at) || at < 0) return false;
  if (!Array.isArray(detailsList)) return false;
  for (let d = 0; d < detailsList.length; d++) {
    const details = detailsList[d];
    const frags = details && details.fragments;
    if (!Array.isArray(frags)) continue;
    for (let i = 0; i < frags.length; i++) {
      const frag = frags[i];
      if (!frag || !frag.gap) continue;
      const start = Number(frag.start);
      const duration = Number(frag.duration);
      if (!Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0) continue;
      if (at < start - 0.01 || at > start + duration + 0.01) continue;
      const tags = frag.tagList;
      if (!Array.isArray(tags)) continue;
      let gapTagged = false;
      for (let k = 0; k < tags.length; k++) {
        if (tags[k] && String(tags[k][0]) === 'GAP') { gapTagged = true; break; }
      }
      if (!gapTagged) return true;
    }
  }
  return false;
}

export default { createSeekGuard, staleGapAt };
