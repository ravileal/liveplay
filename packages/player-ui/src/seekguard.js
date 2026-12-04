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
 * keeps waiting. Only a frontier that stopped growing for `stallMs` counts as
 * a real stall, and then the guard gives up (silently) instead of waiting
 * forever on a download that stopped.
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
  let lastGrow = 0;
  let lastEdge = 0;
  let nextRetry = 0;
  let tries = 0;

  function clear() {
    goal = null;
    forward = true;
    lastGrow = 0;
    lastEdge = 0;
    nextRetry = 0;
    tries = 0;
  }

  /* At the target — or past it, which for a forward seek is the same thing:
     the film played into the target while the guard waited on production. */
  function reached(pos) {
    if (Math.abs(pos - goal) <= near) return true;
    return forward && pos > goal + near;
  }

  return {
    /* A new seek always wins over the one in flight: the target, the retry
       slot and the stall clock all start over from `now`. `from` is where the
       playhead was when the user asked; it fixes the direction, because a
       forward seek can be won by playing into the target and a backward one
       cannot. */
    arm(target, now, from) {
      const to = Number(target);
      const at = Number(now);
      if (!Number.isFinite(to) || !Number.isFinite(at)) { clear(); return; }
      const start = Number(from);
      goal = to;
      forward = !Number.isFinite(start) || to >= start;
      lastGrow = at;
      lastEdge = 0;
      nextRetry = at;
      tries = 0;
    },

    cancel() {
      clear();
    },

    target() {
      return goal;
    },

    /* tick(position, frontier, now) -> 'idle' | 'wait' | 'retry' | 'landed' | 'expired'.
       `frontier` is what production has announced so far (0 when nothing is
       seekable). Every tick that grows it by more than GROWTH_S restarts the
       stall clock.

       'wait' is the answer of a guard whose target the playlist cannot cover
       yet: the caller keeps the target and leaves the media element alone. */
    tick(position, frontier, now) {
      if (goal === null) return 'idle';
      const at = Number(now);
      if (!Number.isFinite(at)) return 'idle';
      const pos = Number(position);
      if (Number.isFinite(pos) && reached(pos)) {
        clear();
        return 'landed';
      }
      const edge = Number(frontier);
      const known = Number.isFinite(edge) && edge > 0 ? edge : 0;
      if (known - lastEdge > GROWTH_S) {
        lastEdge = known;
        lastGrow = at;
      }
      if (at - lastGrow > stall) {
        clear();
        return 'expired';
      }
      // The playlist does not cover the target yet: a seek now would clamp
      // right back to the frontier and reset the buffer.
      if (known <= 0 || known < goal - near) return 'wait';
      if (at < nextRetry) return 'idle';
      // A seek that keeps not landing on a covered target is a broken element,
      // not a slow producer: back off instead of hammering it every retryMs
      // until the stall clock runs out.
      tries += 1;
      nextRetry = at + every * Math.min(tries, 5);
      return 'retry';
    },
  };
}

export default { createSeekGuard };
