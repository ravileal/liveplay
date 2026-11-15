/*
 * Seek guard tests — pure module, no DOM, no browser: every tick gets an
 * explicit `now`, so nothing here waits on a real timer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSeekGuard } from '../src/seekguard.js';

test('a target the playlist already covers lands on the first tick', () => {
  const guard = createSeekGuard();
  guard.arm(120, 0);
  assert.equal(guard.tick(120.5, 0), 'landed');
  // Landed clears itself: nothing is left to insist on.
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(120.5, 10), 'idle');
});

test('tolerance decides what counts as reached', () => {
  const guard = createSeekGuard({ tolerance: 3 });
  guard.arm(900, 0);
  assert.equal(guard.tick(897, 0), 'landed');

  guard.arm(900, 0);
  assert.equal(guard.tick(896.9, 0), 'retry');
});

test('a position stuck at the frontier retries once per retryMs', () => {
  const guard = createSeekGuard({ retryMs: 1200 });
  guard.arm(900, 0);

  // The seek was clamped to the 4 s that exist: insist right away.
  assert.equal(guard.tick(4.1, 0), 'retry');
  // A second tick in the same instant must not hammer the media element.
  assert.equal(guard.tick(4.1, 0), 'idle');
  assert.equal(guard.target(), 900);
  // Only once retryMs has passed does the guard ask again.
  assert.equal(guard.tick(4.1, 1300), 'retry');
  // The measured repro: production advanced to 16 s, still far from 900.
  assert.equal(guard.tick(16.1, 2500), 'retry');
  assert.equal(guard.tick(16.1, 2600), 'idle');
});

test('a target production never reaches expires after graceMs', () => {
  const guard = createSeekGuard({ graceMs: 45000 });
  guard.arm(3600, 1000);
  assert.equal(guard.tick(4, 1000), 'retry');
  assert.equal(guard.tick(4, 1000 + 45000 - 1), 'retry');
  assert.equal(guard.target(), 3600);
  assert.equal(guard.tick(4, 1000 + 45000), 'expired');
  // Expired clears the guard: no more retries, no error of any kind.
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(4, 1000 + 45000 + 5000), 'idle');
});

test('reaching the target at the deadline is a landing, not an expiry', () => {
  const guard = createSeekGuard({ graceMs: 10000 });
  guard.arm(500, 0);
  assert.equal(guard.tick(500, 10000), 'landed');
});

test('a new arm during a wait resets both the target and the deadline', () => {
  const guard = createSeekGuard({ graceMs: 45000 });
  guard.arm(900, 0);
  assert.equal(guard.tick(4, 0), 'retry');

  // Second seek, 5 s in: it wins over the first one.
  guard.arm(600, 5000);
  assert.equal(guard.target(), 600);
  // The retry slot started over, so the same instant retries again.
  assert.equal(guard.tick(4, 5000), 'retry');
  // The old deadline (45000) would have expired by now; the new one is 50000.
  assert.equal(guard.tick(4, 49500), 'retry');
  assert.equal(guard.target(), 600);
  assert.equal(guard.tick(4, 50000), 'expired');
});

test('cancel drops the target and the guard goes back to idle', () => {
  const guard = createSeekGuard();
  guard.arm(900, 0);
  assert.equal(guard.tick(4, 0), 'retry');

  guard.cancel();
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(4, 999999), 'idle');
});

test('an arm without a usable target leaves the guard idle', () => {
  const guard = createSeekGuard();
  guard.arm(Number.NaN, 0);
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(4, 0), 'idle');
});

test('without an arm every tick is idle', () => {
  const guard = createSeekGuard();
  assert.equal(guard.tick(10, 0), 'idle');
});
