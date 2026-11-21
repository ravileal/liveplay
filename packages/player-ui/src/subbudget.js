/*
 * The two waiting budgets of the subtitle fallback, kept pure and testable.
 *
 * Both used to be try counts, and both were wrong for the same reason: a count
 * answers "how many times did we ask", while the real question is "is what we
 * are waiting for still being written". A cold whole-file translation answers
 * `*.pt.vtt` fragments for tens of minutes (the measured pass took 22 m 43 s):
 *
 *  - the fragment bridge (the translated cues read straight from the
 *    rendition, minutes before the document exists) had 40 reads. At the 1.5 s
 *    read interval that is ~3.6 minutes, so the bridge closed while the
 *    translation was still going, and a seek after that showed the original
 *    with the notice even though the translated fragment was 5 ms away. It is
 *    paced by coverage now: a read that brings new cues goes back to the fast
 *    cadence, a read that brings nothing backs off to a ceiling — it never
 *    closes;
 *  - the whole-document wait had 120 tries, which covered the observed pass by
 *    a slim margin and could end between two reads. It is a wall-clock
 *    deadline now, and the caller schedules the next read at the deadline
 *    itself, so a pass that ends just inside the window is still adopted.
 */

/* Fragment read cadence: fast while the rendition keeps covering the playhead,
   slower after reads that bring nothing. The ceiling is ~1 request per 15 s,
   which is cheap enough for the host and still catches a fragment that lands
   minutes after the seek. */
export const SEGMENT_READ_MS = 1500;
export const SEGMENT_READ_MAX_MS = 15000;
/* The translated document is one strict pass over the whole file. Measured at
   22 m 43 s on the live file; 60 minutes leaves room for the pass restarting
   once (a recorded error and a 30 s backoff) without ever leaving the viewer
   on the original for good. */
export const DOC_RETRY_DEADLINE_MS = 60 * 60 * 1000;

/* The next read cadence. `gained`: did the last read bring cues the bridge did
   not have yet? Returns a delay in ms, never 0 and never a "closed" sentinel:
   only the document deadline closes the bridge. */
export function segmentCadence(delay, gained) {
  if (gained) return SEGMENT_READ_MS;
  const current = Number(delay);
  const base = Number.isFinite(current) && current > 0 ? current : SEGMENT_READ_MS;
  return Math.min(SEGMENT_READ_MAX_MS, Math.round(base * 1.6));
}

/* True while the translated document may still be waited for. An unknown
   start (0/NaN) is an open wait: a deadline can never close a wait that has
   not begun. */
export function documentRetryOpen(startedAt, now) {
  const start = Number(startedAt);
  const at = Number(now);
  if (!Number.isFinite(start) || start <= 0) return true;
  if (!Number.isFinite(at)) return true;
  return at - start < DOC_RETRY_DEADLINE_MS;
}

/* Milliseconds left before the deadline, clamped at 0 so a timer is never
   scheduled in the past. When it reaches 0 the next read happens at the
   deadline and only the read *after* it gives up. */
export function documentRetryRemaining(startedAt, now) {
  const start = Number(startedAt);
  const at = Number(now);
  if (!Number.isFinite(start) || start <= 0) return DOC_RETRY_DEADLINE_MS;
  if (!Number.isFinite(at)) return DOC_RETRY_DEADLINE_MS;
  return Math.max(0, DOC_RETRY_DEADLINE_MS - (at - start));
}
