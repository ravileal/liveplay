/*
 * Seek guard tests — pure module, no DOM, no browser: every tick gets an
 * explicit frontier and `now`, so nothing here waits on a real timer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSeekGuard } from '../src/seekguard.js';

test('a target the playlist already covers lands on the first tick', () => {
  const guard = createSeekGuard();
  guard.arm(120, 0);
  assert.equal(guard.tick(120.5, 200, 0), 'landed');
  // Landed clears itself: nothing is left to insist on.
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(120.5, 200, 10), 'idle');
});

test('tolerance decides what counts as reached', () => {
  const guard = createSeekGuard({ tolerance: 3 });
  guard.arm(900, 0);
  assert.equal(guard.tick(897, 900, 0), 'landed');

  guard.arm(900, 0);
  assert.equal(guard.tick(896.9, 900, 0), 'retry');
});

test('a position stuck at the frontier retries once per retryMs', () => {
  const guard = createSeekGuard({ retryMs: 1200 });
  guard.arm(900, 0);

  // The seek was clamped to the 4 s that exist: insist right away.
  assert.equal(guard.tick(4.1, 4, 0), 'retry');
  // A second tick in the same instant must not hammer the media element.
  assert.equal(guard.tick(4.1, 4, 0), 'idle');
  assert.equal(guard.target(), 900);
  // Only once retryMs has passed does the guard ask again.
  assert.equal(guard.tick(4.1, 4, 1300), 'retry');
  // The measured repro: production advanced to 16 s, still far from 900.
  assert.equal(guard.tick(16.1, 16, 2500), 'retry');
  assert.equal(guard.tick(16.1, 16, 2600), 'idle');
});

test('a frontier that stopped growing expires after stallMs', () => {
  const guard = createSeekGuard({ stallMs: 20000 });
  guard.arm(3600, 1000);
  assert.equal(guard.tick(4, 4, 1000), 'retry');
  assert.equal(guard.tick(4, 4, 1000 + 20000 - 1), 'retry');
  assert.equal(guard.target(), 3600);
  // Not "more than stallMs" yet: exactly at the edge the guard still insists.
  assert.equal(guard.tick(4, 4, 1000 + 20000), 'idle');
  assert.equal(guard.tick(4, 4, 1000 + 20000 + 1), 'expired');
  // Expired clears the guard: no more retries, no error of any kind.
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(4, 4, 1000 + 60000), 'idle');
});

test('a frontier that keeps growing keeps insisting past any wall-clock deadline', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  // The 0.3.8 repro: 60 % of an episode (881 s) clicked while production was
  // still at 4 s, and production kept crawling forward for the whole chase.
  guard.arm(881, 0);
  let frontier = 4;
  let now = 0;
  let retries = 0;
  while (now <= 46000) {
    if (guard.tick(frontier, frontier, now) === 'retry') retries += 1;
    now += 4000;
    frontier += 50;
  }
  // Well over the old 45 s grace: the target is still alive and was retried.
  assert.equal(guard.target(), 881);
  assert.ok(retries > 10, 'kept retrying the whole chase, got ' + retries);
});

test('growth under half a second does not count as production moving', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  guard.arm(881, 0);
  assert.equal(guard.tick(4, 4, 0), 'retry');
  // Creeping by 0.2 s never adds up to a growth step: the clock still runs.
  assert.equal(guard.tick(4, 4.2, 10000), 'retry');
  assert.equal(guard.tick(4, 4.4, 19000), 'retry');
  assert.equal(guard.tick(4, 4.4, 20001), 'expired');
});

test('reaching the target in the middle of a chase lands and clears it', () => {
  const guard = createSeekGuard();
  guard.arm(881, 0);
  assert.equal(guard.tick(4, 4, 0), 'retry');
  assert.equal(guard.tick(40, 40, 4000), 'retry');
  assert.equal(guard.tick(879, 880, 8000), 'landed');
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(879, 880, 12000), 'idle');
});

test('reaching the target while production is frozen is a landing, not an expiry', () => {
  const guard = createSeekGuard({ stallMs: 10000 });
  guard.arm(500, 0);
  assert.equal(guard.tick(500, 4, 10000), 'landed');
});

test('a new arm during a chase resets target, retry slot and the stall clock', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  guard.arm(900, 0);
  assert.equal(guard.tick(4, 4, 0), 'retry');

  // Second seek 18 s in, production frozen: it wins over the first one.
  guard.arm(600, 18000);
  assert.equal(guard.target(), 600);
  // The retry slot started over, so the same instant retries again.
  assert.equal(guard.tick(4, 4, 18000), 'retry');
  assert.equal(guard.tick(4, 4, 18500), 'idle');
  assert.equal(guard.tick(4, 4, 19200), 'retry');
  // 20 s after the FIRST arm the frozen frontier would already have expired
  // the old target; the new window runs from 18000 instead.
  assert.equal(guard.tick(4, 4, 20000), 'idle');
  assert.equal(guard.target(), 600);
  assert.equal(guard.tick(4, 4, 38001), 'expired');
});

test('cancel drops the target and the guard goes back to idle', () => {
  const guard = createSeekGuard();
  guard.arm(900, 0);
  assert.equal(guard.tick(4, 4, 0), 'retry');

  guard.cancel();
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(4, 400, 999999), 'idle');
});

test('an arm without a usable target leaves the guard idle', () => {
  const guard = createSeekGuard();
  guard.arm(Number.NaN, 0);
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(4, 4, 0), 'idle');
});

test('without an arm every tick is idle', () => {
  const guard = createSeekGuard();
  assert.equal(guard.tick(10, 100, 0), 'idle');
});

test('a missing frontier is treated as nothing produced yet', () => {
  const guard = createSeekGuard({ stallMs: 20000 });
  guard.arm(900, 0);
  assert.equal(guard.tick(0, 0, 0), 'retry');
  // Unknown/undefined frontier must not refresh the stall clock.
  assert.equal(guard.tick(0, undefined, 20001), 'expired');
});
