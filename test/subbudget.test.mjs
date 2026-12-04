/*
 * The two waiting budgets of the subtitle fallback, tested without a DOM.
 *
 * Both used to be try counts, and both counts were wrong in the same way: a
 * count answers "how many times did we ask", while the question is "is the
 * thing we are waiting for still being written". A cold translation answers
 * fragments for tens of minutes (the measured pass took 22 m 43 s), so a fixed
 * 40 fragment reads ran out while the fragments were still arriving, and a
 * fixed 120 document reads left no room for a pass that ended near the cap.
 *
 * The fragment bridge is therefore paced by coverage: a read that brings new
 * cues resets the cadence to the fast one, a read that brings nothing backs it
 * off up to a ceiling — it never closes the bridge. The whole-document wait is
 * a wall-clock deadline, and the last read is scheduled at the deadline itself
 * so a document that lands just inside it is still adopted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  SEGMENT_READ_MS,
  SEGMENT_READ_MAX_MS,
  DOC_RETRY_DEADLINE_MS,
  LIST_RETRY_MS,
  LIST_RETRY_MAX_MS,
  LIST_STALL_MS,
  segmentCadence,
  documentRetryOpen,
  documentRetryRemaining,
  createListWait,
  noteListProgress,
  listWaitOpen,
  listCadence,
} from '../packages/player-ui/src/subbudget.js';

test('a read that brings coverage keeps the bridge on the fast cadence', () => {
  assert.equal(segmentCadence(SEGMENT_READ_MS, true), SEGMENT_READ_MS);
  // A miss-heavy stretch followed by a fragment that lands: back to fast, not
  // to a smaller budget.
  assert.equal(segmentCadence(SEGMENT_READ_MAX_MS, true), SEGMENT_READ_MS);
  assert.equal(segmentCadence(4200, true), SEGMENT_READ_MS);
});

test('the bridge backs off on misses instead of running out of reads', () => {
  let delay = SEGMENT_READ_MS;
  const steps = [];
  for (let i = 0; i < 120; i++) {
    delay = segmentCadence(delay, false);
    steps.push(delay);
  }
  assert.ok(steps[0] > SEGMENT_READ_MS, 'the first miss slows the bridge down');
  assert.equal(delay, SEGMENT_READ_MAX_MS, 'and the cadence settles at the ceiling');
  assert.ok(delay > 0, 'still asking: a miss never closes the bridge');
  // 40 reads — the old cap — is a few minutes at the ceiling, and the bridge is
  // still open after the 120th miss.
  assert.ok(steps.length > 40);
  assert.ok(delay <= SEGMENT_READ_MAX_MS);
});

test('the whole-document wait is a deadline, not a try count', () => {
  const start = 1_000_000_000;
  const observedPass = (22 * 60 + 43) * 1000; // the measured 22 m 43 s pass
  assert.equal(documentRetryOpen(start, start + observedPass), true,
    'the pass that was measured is inside the budget');
  assert.equal(documentRetryOpen(start, start + DOC_RETRY_DEADLINE_MS - 1), true);
  assert.equal(documentRetryOpen(start, start + DOC_RETRY_DEADLINE_MS), false);
  assert.equal(documentRetryOpen(start, start + DOC_RETRY_DEADLINE_MS + 30000), false);
  // An unknown start is "still waiting": the deadline can never close a wait
  // that has not begun.
  assert.equal(documentRetryOpen(0, start), true);
});

test('the remaining time is what the next read is scheduled at', () => {
  const start = 2_000_000_000;
  assert.equal(documentRetryRemaining(start, start + 20 * 60 * 1000),
    DOC_RETRY_DEADLINE_MS - 20 * 60 * 1000);
  // Never negative: a timer cannot be scheduled in the past, and the final
  // read lands exactly at the deadline.
  assert.equal(documentRetryRemaining(start, start + DOC_RETRY_DEADLINE_MS), 0);
  assert.equal(documentRetryRemaining(start, start + DOC_RETRY_DEADLINE_MS + 60000), 0);
});

/* ------------------------------------------- the subtitle track-list wait */

/* The old budget was 40 asks × 2.5 s: a 100 s wall clock. Measured on a
   torrent whose head took longer than that, the menu disappeared for good —
   no message, no retry, and not even the completion of the download brought
   it back. These tests pin the replacement: the wait is open while the
   download moves, whatever the clock says, and only a download that stopped
   moving closes it. */

test('a head slower than 100 s is still waited for while the download moves', () => {
  const wait = createListWait();
  let now = 0;
  // A torrent advancing 0.1 % every 2 s sample, for ten minutes.
  let pct = 0;
  for (let i = 0; i < 301; i++) {
    now += 2000;
    pct += 0.001;
    noteListProgress(wait, { known: true, percentDone: pct, rate: 0 }, now);
  }
  assert.ok(now > 10 * 60 * 1000);
  assert.equal(listWaitOpen(wait, now), true, 'progress, not a clock, decides');
  assert.equal(listWaitOpen(wait, now + LIST_STALL_MS - 1), true,
    'and it stays open right up to the stall window');
});

test('a download that stops moving closes the wait after the stall window', () => {
  const wait = createListWait();
  noteListProgress(wait, { known: true, percentDone: 0.2, rate: 5000 }, 1000);
  assert.equal(listWaitOpen(wait, 1000 + LIST_STALL_MS - 1), true);
  assert.equal(listWaitOpen(wait, 1000 + LIST_STALL_MS), false);
  assert.equal(listWaitOpen(wait, 1000 + LIST_STALL_MS + 60000), false);
});

test('bytes arriving keep the wait open even while percentDone sits at 0', () => {
  // Measured: 1 MiB pieces at 8 KB/s mean the counter stays at 0.0 % for over
  // two minutes while the head is being received. A rule that only read the
  // counter would give up on a download that is working.
  const wait = createListWait();
  let now = 0;
  for (let i = 0; i < 90; i++) {           // 180 s at 0 %
    now += 2000;
    noteListProgress(wait, { known: true, percentDone: 0, rate: 8192 }, now);
  }
  assert.equal(wait.pct, 0);
  assert.equal(listWaitOpen(wait, now), true, 'rate is movement too');
  // The pieces finish and the rate drops to zero: now the stall clock runs.
  noteListProgress(wait, { known: true, percentDone: 0.25, rate: 0 }, now);
  assert.equal(listWaitOpen(wait, now + LIST_STALL_MS - 1), true);
  assert.equal(listWaitOpen(wait, now + LIST_STALL_MS), false);
});

test('progress returning re-opens a wait that had closed', () => {
  const wait = createListWait();
  noteListProgress(wait, { known: true, percentDone: 0.1, rate: 0 }, 1000);
  const closedAt = 1000 + LIST_STALL_MS;
  assert.equal(listWaitOpen(wait, closedAt), false);
  assert.equal(noteListProgress(wait, { known: true, percentDone: 0.1005, rate: 0 }, closedAt + 2000), true);
  assert.equal(listWaitOpen(wait, closedAt + 2000), true, 'the reason to wait is back');
  // Below the epsilon a difference is rounding, not progress.
  assert.equal(noteListProgress(wait, { known: true, percentDone: 0.10051, rate: 0 }, closedAt + 4000), false);
});

test('a local file has no download to stall: the wait never closes by itself', () => {
  const wait = createListWait();
  for (let i = 0; i < 100; i++) {
    noteListProgress(wait, { known: false, percentDone: 0, rate: 0 }, i * 2500);
  }
  assert.equal(listWaitOpen(wait, 100 * 2500 + LIST_STALL_MS * 10), true);
});

test('the list cadence backs off while idle and resets when data arrives', () => {
  let delay = LIST_RETRY_MS;
  for (let i = 0; i < 20; i++) delay = listCadence(delay, false);
  assert.equal(delay, LIST_RETRY_MAX_MS, 'a stalled wait asks every 10 s, not every 2.5 s');
  assert.equal(listCadence(LIST_RETRY_MAX_MS, true), LIST_RETRY_MS);
  const wait = createListWait();
  noteListProgress(wait, { known: true, percentDone: 0.5, rate: 0 }, 1000);
  wait.delay = LIST_RETRY_MAX_MS;
  noteListProgress(wait, { known: true, percentDone: 0.6, rate: 0 }, 3000);
  assert.equal(wait.delay, LIST_RETRY_MS, 'progress buys the fast cadence back');
});

test('the rate Transmission keeps on a stopped torrent is not movement', () => {
  // Measured on a paused torrent: status 0 and rateDownload 4096 B/s forever.
  // Trusting the number would keep the wait open on a download that is doing
  // nothing, i.e. the exact "waiting in vain" the stall window exists to end.
  const wait = createListWait();
  const sample = { known: true, percentDone: 0.2, rate: 4096, downloading: false };
  assert.equal(noteListProgress(wait, sample, 1000), false, 'no movement');
  assert.equal(listWaitOpen(wait, 1000 + LIST_STALL_MS - 1), true);
  assert.equal(listWaitOpen(wait, 1000 + LIST_STALL_MS), false, 'the stall clock runs');
  // Same numbers, torrent downloading: that is movement.
  const live = createListWait();
  noteListProgress(live, { known: true, percentDone: 0.2, rate: 4096 }, 1000);
  assert.equal(noteListProgress(live, { known: true, percentDone: 0.2, rate: 4096 }, 4000), true);
});
