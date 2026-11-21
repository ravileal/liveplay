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
  segmentCadence,
  documentRetryOpen,
  documentRetryRemaining,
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
