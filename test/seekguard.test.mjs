/*
 * Seek guard tests — pure module, no DOM, no browser: every tick gets an
 * explicit frontier and `now`, so nothing here waits on a real timer.
 *
 * The two measured regressions of the skip-intro pill and of the seek-bar
 * drag live here, because both were the same defect in the same module: a seek
 * the produced playlist cannot cover yet.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSeekGuard, staleGapAt } from '../packages/player-ui/src/seekguard.js';

test('a target the playlist already covers lands on the first tick', () => {
  const guard = createSeekGuard();
  guard.arm(120, 0, 40);
  assert.equal(guard.tick(120.5, 200, 0), 'landed');
  // Landed clears itself: nothing is left to insist on.
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(120.5, 200, 10), 'idle');
});

test('tolerance decides what counts as reached', () => {
  const guard = createSeekGuard({ tolerance: 0.5 });
  guard.arm(900, 0, 4);
  assert.equal(guard.tick(899.6, 900, 0), 'landed');

  guard.arm(900, 0, 4);
  assert.equal(guard.tick(899.4, 900, 0), 'retry');
});

/* The drag symptom, measured: the release point was 2.5 s past what the
   playlist had produced, the media element clamped the seek to the frontier,
   and the old 3 s tolerance called that a landing — the viewer stayed 2.5 s
   short of where the finger/mouse let go. */
test('a seek clamped to the frontier is not a landing, even 2.5 s short', () => {
  const guard = createSeekGuard();
  guard.arm(900, 0, 4);
  assert.equal(guard.tick(897.5, 897.5, 0), 'wait');
  assert.equal(guard.target(), 900, 'the requested target survives the clamp');
  // Still short and production still behind: the guard holds, it does not
  // re-seek and it does not declare victory.
  assert.equal(guard.tick(897.5, 897.6, 1300), 'wait');
  // Production reached the target now: re-apply it.
  assert.equal(guard.tick(897.5, 900.2, 2600), 'retry');
  assert.equal(guard.target(), 900);
  // ...and the re-applied seek really lands.
  assert.equal(guard.tick(900.05, 900.4, 3200), 'landed');
  assert.equal(guard.target(), null);
});

/* The pill symptom, measured on a downloading file: with the end of the
   opening 44 s ahead of production the old guard issued a seek every retryMs
   (9 forced seeks in 15 s), each one flushing the buffer hls.js had just
   built, so the film froze on the frontier until the stall deadline dropped
   the target. */
test('waiting for production issues no seek at all', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  guard.arm(100, 0, 32);
  let seeks = 0;
  let waits = 0;
  for (let t = 0; t <= 15000; t += 1000) {
    const verdict = guard.tick(56.08, 56.08, t); // clamped, frontier frozen
    if (verdict === 'retry') seeks += 1;
    if (verdict === 'wait') waits += 1;
  }
  assert.equal(seeks, 0, 'a seek that cannot be covered must not be re-issued');
  assert.ok(waits >= 15, 'every tick while parked is a wait, got ' + waits);
  assert.equal(guard.target(), 100, 'and the request is still remembered');
});

test('the remembered target is applied the moment production covers it', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  guard.arm(100, 0, 32);
  // Production crawls: 56 -> 78 -> 96 -> 100, one step every 6 s.
  assert.equal(guard.tick(56.08, 56.08, 0), 'wait');
  assert.equal(guard.tick(56.08, 78, 6000), 'wait');
  assert.equal(guard.tick(56.08, 96, 12000), 'wait');
  assert.equal(guard.tick(56.08, 100.4, 18000), 'retry');
  assert.equal(guard.tick(100.02, 100.6, 18200), 'landed');
});

test('a position stuck at the frontier retries once per retryMs once covered', () => {
  const guard = createSeekGuard({ retryMs: 1200 });
  guard.arm(900, 0, 4);
  // The playlist covers 900 now, but the element has not moved yet.
  assert.equal(guard.tick(4.1, 900, 0), 'retry');
  // A second tick in the same instant must not hammer the media element.
  assert.equal(guard.tick(4.1, 900, 0), 'idle');
  assert.equal(guard.target(), 900);
  assert.equal(guard.tick(4.1, 900, 1300), 'retry');
});

test('a frontier that stopped growing expires after stallMs and drops the target', () => {
  const guard = createSeekGuard({ stallMs: 20000 });
  guard.arm(3600, 1000, 4);
  assert.equal(guard.tick(4, 4, 1000), 'wait');
  assert.equal(guard.tick(4, 4, 1000 + 20000 - 1), 'wait');
  assert.equal(guard.target(), 3600);
  // Not "more than stallMs" yet: exactly at the edge the guard still waits.
  assert.equal(guard.tick(4, 4, 1000 + 20000), 'wait');
  assert.equal(guard.tick(4, 4, 1000 + 20000 + 1), 'expired');
  // Expired clears the guard: no more seeks, no error of any kind.
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(4, 4, 1000 + 60000), 'idle');
});

/* A committed jump (the opening pill) is a promise, and the freeze it has to
   survive is the NORMAL state of a downloading file: the remuxer waits up to
   25 s for the pieces of the next fragment, so the produced frontier stands
   still for longer than the stall clock. Dropping the target there is the
   "the button only jumps as far as the download got" report: the playhead
   parks on the frontier and nobody ever reopens the request. */
test('a held target outlives a production freeze that is longer than the stall clock', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  guard.arm(162, 0, 80, { hold: true });
  assert.equal(guard.tick(120, 120, 0), 'wait');
  assert.equal(guard.held(), true);
  // 40 s and then two minutes of frozen production, torrent still alive.
  assert.equal(guard.tick(120, 120, 40000), 'wait');
  assert.equal(guard.tick(120, 120, 120000), 'wait');
  assert.equal(guard.target(), 162, 'the requested end of the opening survives');
  assert.equal(guard.held(), true);
  // The bytes arrive: the jump is re-applied and lands by itself.
  assert.equal(guard.tick(120, 163, 121000), 'retry');
  assert.equal(guard.tick(162.1, 163, 121400), 'landed');
  assert.equal(guard.target(), null);
});

test('a held target is dropped only when the source can no longer produce', () => {
  const guard = createSeekGuard({ stallMs: 20000 });
  guard.arm(162, 0, 80, { hold: true });
  assert.equal(guard.tick(120, 120, 0), 'wait');
  // Stopped torrent: waiting forever would be a lie, so the hold expires.
  assert.equal(guard.tick(120, 120, 20001, { alive: false }), 'expired');
  assert.equal(guard.target(), null);
  assert.equal(guard.held(), false);
});

test('a plain seek keeps the stall deadline the hold was carved out for', () => {
  const guard = createSeekGuard({ stallMs: 20000 });
  guard.arm(900, 0, 4);
  assert.equal(guard.tick(4, 4, 0), 'wait');
  assert.equal(guard.tick(4, 4, 20001), 'expired', 'a drag is not a promise');
});

test('a frontier that keeps growing keeps the target alive past any wall-clock deadline', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  // The 0.3.8 repro: 60 % of an episode (881 s) clicked while production was
  // still at 4 s, and production kept crawling forward for the whole chase.
  guard.arm(881, 0, 4);
  let frontier = 4;
  let now = 0;
  let waits = 0;
  while (now <= 46000) {
    if (guard.tick(frontier, frontier, now) === 'wait') waits += 1;
    now += 4000;
    frontier += 50;
  }
  assert.equal(guard.target(), 881, 'well over the old 45 s grace, still armed');
  assert.ok(waits > 5, 'parked instead of thrashing, got ' + waits);
});

test('growth under half a second does not count as production moving', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  guard.arm(881, 0, 4);
  assert.equal(guard.tick(4, 4, 0), 'wait');
  // Creeping by 0.2 s never adds up to a growth step: the clock still runs.
  assert.equal(guard.tick(4, 4.2, 10000), 'wait');
  assert.equal(guard.tick(4, 4.4, 19000), 'wait');
  assert.equal(guard.tick(4, 4.4, 20001), 'expired');
});

test('reaching the target in the middle of a chase lands and clears it', () => {
  const guard = createSeekGuard();
  guard.arm(881, 0, 4);
  assert.equal(guard.tick(4, 4, 0), 'wait');
  assert.equal(guard.tick(40, 40, 4000), 'wait');
  assert.equal(guard.tick(879, 880, 8000), 'wait');
  assert.equal(guard.tick(880.8, 881, 8400), 'landed');
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(881, 881, 12000), 'idle');
});

test('a forward seek is won by playing into the target', () => {
  const guard = createSeekGuard();
  guard.arm(100, 0, 32);
  // The film played through the opening while production was behind: the
  // viewer is past the target, so the jump is moot and must not rewind.
  assert.equal(guard.tick(101.2, 90, 2000), 'landed');
  assert.equal(guard.target(), null);
});

test('a backward seek is not won by the playhead being past the target', () => {
  const guard = createSeekGuard();
  guard.arm(600, 0, 900);
  // 700 is past 600 but the user asked to go back: the guard keeps insisting.
  assert.equal(guard.tick(700, 2000, 0), 'retry');
  assert.equal(guard.target(), 600);
});

/* G1 (spec 49): after the engine applied `video.currentTime = goal` on that
   retry, the film plays on from 600 and the next tick (~1.3 s later) sees
   ~601.3. That is normal playback drift, not a failed seek: it must land
   instead of re-applying the seek and rewinding the film every tick. */
test('G1: a backward seek lands after a retry once playback resumes', () => {
  const guard = createSeekGuard();
  guard.arm(600, 0, 900);
  assert.equal(guard.tick(700, 2000, 0), 'retry');
  assert.equal(guard.target(), 600);
  assert.equal(guard.tick(601.3, 2000, 1300), 'landed');
  assert.equal(guard.target(), null);
});

/* G2 (negative): if the element ignored the retry and is still at 700, the
   guard keeps insisting — it must not call that a landing. */
test('G2: a backward seek the element ignored keeps retrying, never lands', () => {
  const guard = createSeekGuard();
  guard.arm(600, 0, 900);
  assert.equal(guard.tick(700, 2000, 0), 'retry');
  assert.equal(guard.tick(700, 2000, 1300), 'retry');
  assert.equal(guard.target(), 600);
});

/* G3 (negative, spec 49 review): the drift window after a retry is normal
   playback (1.5x elapsed), not 4x. An element that ignored the seek and kept
   running 10 s past the target must never land as the seconds pass. A long
   retryMs keeps an intervening retry from resetting the drift clock mid-loop;
   with 4x the tick at 3 s (612 <= 600.5 + 3*4 = 612.5) would land falsely. */
test('G3: an ignored backward seek far ahead never lands inside the drift window', () => {
  const guard = createSeekGuard({ retryMs: 5000 });
  guard.arm(600, 0, 900);
  assert.equal(guard.tick(700, 2000, 0), 'retry');
  const positions = [610, 611, 612, 613, 614];
  let retries = 0;
  for (let i = 0; i < positions.length; i++) {
    const verdict = guard.tick(positions[i], 2000, (i + 1) * 1000);
    assert.notEqual(verdict, 'landed', 'position ' + positions[i] + ' must not land');
    if (verdict === 'retry') retries += 1;
    assert.equal(guard.target(), 600, 'the target stays armed at ' + positions[i]);
  }
  assert.ok(retries >= 1, 'the guard keeps retrying instead of landing, got ' + retries);
});

test('a new arm during a chase resets target, retry slot and the stall clock', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  guard.arm(900, 0, 4);
  assert.equal(guard.tick(4, 4, 0), 'wait');

  // Second seek 18 s in, production frozen: it wins over the first one.
  guard.arm(600, 18000, 4);
  assert.equal(guard.target(), 600);
  // The retry slot started over, so an already covered target retries again.
  assert.equal(guard.tick(4, 2000, 18000), 'retry');
  assert.equal(guard.tick(4, 2000, 18500), 'idle');
  assert.equal(guard.tick(4, 2000, 19200), 'retry');
  // 20 s after the FIRST arm the frozen frontier would already have expired
  // the old target; the new window runs from 18000 instead.
  assert.equal(guard.tick(4, 2000, 20000), 'idle');
  assert.equal(guard.target(), 600);
  assert.equal(guard.tick(4, 2000, 38001), 'expired');
});

test('cancel drops the target and the guard goes back to idle', () => {
  const guard = createSeekGuard();
  guard.arm(900, 0, 4);
  assert.equal(guard.tick(4, 4, 0), 'wait');

  guard.cancel();
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(4, 400, 999999), 'idle');
});

test('an arm without a usable target leaves the guard idle', () => {
  const guard = createSeekGuard();
  guard.arm(Number.NaN, 0, 0);
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(4, 4, 0), 'idle');
});

test('PL3 guard: a forward skip over a hole is not a landing when the target is not buffered', () => {
  const guard = createSeekGuard();
  guard.arm(40, 0, 0);
  assert.equal(guard.tick(82, 120, 0, { buffered: false }), 'retry');
  assert.equal(guard.target(), 40, 'the gap target survives the forward skip');
});

test('PL3 guard: a forward skip with the target neither buffered nor covered waits', () => {
  const guard = createSeekGuard();
  guard.arm(40, 0, 0);
  assert.equal(guard.tick(82, 30, 0, { buffered: false }), 'wait');
  assert.equal(guard.target(), 40);
});

test('PL3 guard regression: without opts.buffered a forward pass still lands', () => {
  const guard = createSeekGuard();
  guard.arm(40, 0, 0);
  assert.equal(guard.tick(82, 120, 0), 'landed');
  assert.equal(guard.target(), null);
});

test('PL4 guard: a forward target covered by the buffer lands on the first tick', () => {
  const guard = createSeekGuard();
  guard.arm(40, 0, 0);
  assert.equal(guard.tick(40.2, 120, 0, { buffered: true }), 'landed');
  assert.equal(guard.target(), null);

  guard.arm(40, 0, 0);
  assert.equal(guard.tick(82, 120, 0, { buffered: true }), 'landed');
  assert.equal(guard.target(), null);
});

test('a forward gap skip keeps retrying until the target buffer lands', () => {
  const guard = createSeekGuard({ retryMs: 1200 });
  guard.arm(40, 0, 0);
  assert.equal(guard.tick(82, 120, 0, { buffered: false }), 'retry');
  assert.equal(guard.tick(82, 120, 500, { buffered: false }), 'idle');
  assert.equal(guard.tick(82, 120, 1200, { buffered: false }), 'retry');
  assert.equal(guard.target(), 40);
  assert.equal(guard.tick(40.2, 120, 1300, { buffered: true }), 'landed');
  assert.equal(guard.target(), null);
});

test('without an arm every tick is idle', () => {
  const guard = createSeekGuard();
  assert.equal(guard.tick(10, 100, 0), 'idle');
});

test('a missing frontier is nothing produced yet, never a seek into nothing', () => {
  const guard = createSeekGuard({ stallMs: 20000 });
  guard.arm(900, 0, 4);
  assert.equal(guard.tick(0, 0, 0), 'wait');
  // Unknown/undefined frontier must not refresh the stall clock.
  assert.equal(guard.tick(0, undefined, 20001), 'expired');
});

/* SR5 (spec 51 real proof): a gap target behind the produced frontier has the
   frontier frozen at the end of the playlist. The element briefly reports
   currentTime === goal while the target is still a gap (buffered false) and
   then hls.js skips the hole to the next real chunk. That instant must not be
   a landing, and gap retries must keep the target armed past the stall clock
   while the server is still producing the segment. */
test('SR5 guard: a momentary currentTime on an unbuffered gap target never lands', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  guard.arm(711.59, 0, 2000);
  assert.equal(guard.tick(711.59, 1000, 0, { buffered: false }), 'retry');
  assert.equal(guard.target(), 711.59, 'the gap target stays armed');
  // hls.js skipped the hole to a real chunk far ahead, still unbuffered.
  assert.equal(guard.tick(1278.2, 1000, 1300, { buffered: false }), 'retry');
  assert.equal(guard.target(), 711.59);
});

test('SR5 guard: a gap skip far past the target never lands while unbuffered', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  guard.arm(40, 0, 0);
  assert.equal(guard.tick(1278, 1300, 0, { buffered: false }), 'retry');
  assert.equal(guard.target(), 40);
  // Omitting opts.buffered keeps the old landing behavior.
  guard.arm(40, 0, 0);
  assert.equal(guard.tick(1278, 1300, 0), 'landed');
  assert.equal(guard.target(), null);
});

test('SR5 guard: gap retries keep the target armed past the stall clock', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  guard.arm(40, 0, 0);
  let retries = 0;
  for (let t = 0; t <= 45000; t += 1000) {
    const verdict = guard.tick(82, 120, t, { buffered: false });
    assert.notEqual(verdict, 'expired', 'gap retry must not expire at ' + t);
    if (verdict === 'retry') retries += 1;
    assert.equal(guard.target(), 40, 'target stays armed at ' + t);
  }
  assert.ok(retries >= 5, 'kept retrying the gap, got ' + retries);
});

test('SR5 guard: once the gap is buffered the target lands and clears', () => {
  const guard = createSeekGuard({ retryMs: 1200, stallMs: 20000 });
  guard.arm(40, 0, 0);
  assert.equal(guard.tick(82, 120, 0, { buffered: false }), 'retry');
  assert.equal(guard.tick(40.2, 120, 1300, { buffered: true }), 'landed');
  assert.equal(guard.target(), null);
  assert.equal(guard.tick(40.2, 120, 2600, { buffered: true }), 'idle');
});

/* SR6 (spec 51 item 2): hls.js merges a refreshed EVENT playlist onto the old
   details with `gap = old.gap || new.gap`, so a hole filled behind the
   playlist end stays flagged as a gap even though its new tag list no longer
   carries GAP. Fragment selection then skips the now-real segment and the
   seek target behind the frontier never lands. The engine must detect that
   exact stale flag and reload the source to get fresh details. */
test('SR6 staleGapAt: a gap flag without a GAP tag is stale and needs a reload', () => {
  const details = [{
    fragments: [
      { start: 36, duration: 4, gap: true, tagList: [['INF', '4.000000']] },
      { start: 40, duration: 4, gap: true, tagList: [['INF', '4.000000'], ['GAP']] },
    ],
  }];
  assert.equal(staleGapAt(details, 38), true, 'filled behind the end: gap flag stale');
  assert.equal(staleGapAt(details, 42), false, 'still a GAP tag: production has not reached it');
  assert.equal(staleGapAt(details, 100), false, 'target outside the playlist needs no reload');
});

test('SR6 staleGapAt: fresh real and fresh gap fragments are not stale', () => {
  const details = [{
    fragments: [
      { start: 40, duration: 4, gap: false, tagList: [['INF', '4.000000']] },
      { start: 44, duration: 4, gap: true, tagList: [['INF', '4.000000'], ['GAP']] },
    ],
  }];
  assert.equal(staleGapAt(details, 41), false, 'real segment with gap=false is fine');
  assert.equal(staleGapAt(details, 45), false, 'untouched gap keeps its GAP tag');
  assert.equal(staleGapAt(null, 41), false, 'no details yet');
  assert.equal(staleGapAt([{ fragments: null }], 41), false, 'details without fragments');
});
