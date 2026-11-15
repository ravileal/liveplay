/*
 * Seek guard: while the server is still producing an episode, the EVENT
 * playlist only announces what has been produced, and hls.js clamps any seek
 * to that frontier. The guard remembers where the user asked to go and lets
 * the engine insist on that target until production reaches it. Pure: no DOM,
 * no network, no timer of its own (the caller passes `now`).
 */

const TOLERANCE_S = 3;
const RETRY_MS = 1200;
const GRACE_MS = 45000;

function ms(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function createSeekGuard({ tolerance = TOLERANCE_S, retryMs = RETRY_MS, graceMs = GRACE_MS } = {}) {
  const near = ms(tolerance, TOLERANCE_S);
  const every = ms(retryMs, RETRY_MS);
  const grace = ms(graceMs, GRACE_MS);

  let goal = null;
  let deadline = 0;
  let nextRetry = 0;

  function clear() {
    goal = null;
    deadline = 0;
    nextRetry = 0;
  }

  return {
    /* A new seek always wins over the one in flight: both the clock and the
       retry slot start over from `now`. */
    arm(target, now) {
      const to = Number(target);
      const at = Number(now);
      if (!Number.isFinite(to) || !Number.isFinite(at)) { clear(); return; }
      goal = to;
      deadline = at + grace;
      nextRetry = at;
    },

    cancel() {
      clear();
    },

    target() {
      return goal;
    },

    /* tick(position, now) -> 'idle' | 'retry' | 'landed' | 'expired'. */
    tick(position, now) {
      if (goal === null) return 'idle';
      const at = Number(now);
      if (!Number.isFinite(at)) return 'idle';
      const pos = Number(position);
      if (Number.isFinite(pos) && Math.abs(pos - goal) <= near) {
        clear();
        return 'landed';
      }
      if (at >= deadline) {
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
