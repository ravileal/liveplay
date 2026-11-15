/*
 * Seek guard: while the server is still producing an episode, the EVENT
 * playlist only announces what has been produced, and hls.js clamps any seek
 * to that frontier. The guard remembers where the user asked to go and lets
 * the engine insist on that target until production reaches it. Pure: no DOM,
 * no network, no timer of its own (the caller passes `now`).
 *
 * The deadline is not wall-clock time but the frontier itself: as long as the
 * produced frontier keeps growing, the target is still reachable and the guard
 * keeps insisting. Only a frontier that stopped growing for `stallMs` counts
 * as a real stall.
 */

const TOLERANCE_S = 3;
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
  let lastGrow = 0;
  let seenFrontier = 0;
  let nextRetry = 0;

  function clear() {
    goal = null;
    lastGrow = 0;
    seenFrontier = 0;
    nextRetry = 0;
  }

  return {
    /* A new seek always wins over the one in flight: the target, the retry
       slot and the stall clock all start over from `now`. */
    arm(target, now) {
      const to = Number(target);
      const at = Number(now);
      if (!Number.isFinite(to) || !Number.isFinite(at)) { clear(); return; }
      goal = to;
      lastGrow = at;
      seenFrontier = 0;
      nextRetry = at;
    },

    cancel() {
      clear();
    },

    target() {
      return goal;
    },

    /* tick(position, frontier, now) -> 'idle' | 'retry' | 'landed' | 'expired'.
       `frontier` is what production has announced so far (0 when nothing is
       seekable). Every tick that grows it by more than GROWTH_S restarts the
       stall clock. */
    tick(position, frontier, now) {
      if (goal === null) return 'idle';
      const at = Number(now);
      if (!Number.isFinite(at)) return 'idle';
      const pos = Number(position);
      if (Number.isFinite(pos) && Math.abs(pos - goal) <= near) {
        clear();
        return 'landed';
      }
      const edge = Number(frontier);
      if (Number.isFinite(edge) && edge > 0 && edge - seenFrontier > GROWTH_S) {
        seenFrontier = edge;
        lastGrow = at;
      }
      if (at - lastGrow > stall) {
        clear();
        return 'expired';
      }
      if (at < nextRetry) return 'idle';
      nextRetry = at + every;
      return 'retry';
    },
  };
}

export default { createSeekGuard };
