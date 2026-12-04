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

/* ------------------------------------------------- the subtitle track list */

/* The track list is empty while the probe has not read the head of the file.
   It used to be bounded by a count — 40 asks, 2.5 s apart, i.e. exactly 100 s
   of wall clock — and that number answered the wrong question in both
   directions: a torrent whose head took 150 s lost the subtitle menu for the
   rest of the mount (no message, no retry, even after the download finished),
   while a download that had stopped for an hour kept being asked as if time
   were progress.

   The budget is progress now. Waiting is justified while the download is
   moving — `percentDone` grew, or bytes are arriving (`rateDownload > 0`) —
   and the only thing that closes it is a download that has not moved for
   `LIST_STALL_MS`.

   `percentDone` alone is not enough, and that is measured: it advances per
   completed piece, so a 30 MB file arriving at 8 KB/s with 1 MiB pieces sits
   at 0.0 % for over two minutes while its head is being received. The rate
   covers that window; the counter covers the gaps between two pieces. */
export const LIST_RETRY_MS = 2500;
export const LIST_RETRY_MAX_MS = 10000;
export const LIST_STALL_MS = 120000;
/* 0.01 % of the file: below that, a difference is rounding, not progress. */
export const LIST_PROGRESS_EPSILON = 0.0001;

/* The wait as data, so the decision is testable without a clock or a torrent.
   `movedAt` is the last moment the download showed movement; `signal` says
   whether there is a download to watch at all (a local file has none). */
export function createListWait() {
  return { pct: null, movedAt: 0, signal: false, delay: LIST_RETRY_MS };
}

/* Fold one progress sample into the wait. Returns true when this sample showed
   movement. A first sample is not movement by itself: it only starts the
   stall clock, so a torrent that never moves gives up exactly once.

   `downloading: false` throws the rate away: Transmission keeps reporting the
   last rate on a stopped torrent (measured: 4096 B/s forever after a pause),
   and a paused download is precisely the case the stall window is for. A
   caller that does not say (no `downloading`) has its rate taken at face
   value. */
export function noteListProgress(wait, progress, now) {
  const p = progress || {};
  if (p.known !== true) return false;           // nothing to watch: local file
  const at = Number(now);
  const pct = Number(p.percentDone);
  const rate = p.downloading === false ? 0 : Number(p.rate);
  if (!wait.signal) {
    wait.signal = true;
    wait.movedAt = Number.isFinite(at) ? at : 0;
    if (Number.isFinite(pct)) wait.pct = pct;
    // Bytes already arriving when the player mounts are movement; the wait
    // that follows must not count from before it could see anything.
    return rate > 0;
  }
  let moved = false;
  if (Number.isFinite(pct)) {
    if (wait.pct === null) { wait.pct = pct; moved = true; }
    else if (pct < wait.pct || pct - wait.pct >= LIST_PROGRESS_EPSILON) {
      wait.pct = pct;
      moved = true;
    }
  }
  if (rate > 0) moved = true;
  if (moved) {
    wait.movedAt = at;
    // Data is moving: the head may land any moment, so ask at the fast
    // cadence again instead of serving out a backoff earned while stalled.
    wait.delay = LIST_RETRY_MS;
  }
  return moved;
}

/* True while the list is still worth asking for. With no download to watch
   (local file) nothing can be called stalled, so the wait stays open: the
   answer is then a cached probe, cheap to repeat. */
export function listWaitOpen(wait, now) {
  if (!wait.signal) return true;
  const at = Number(now);
  if (!Number.isFinite(at)) return true;
  return at - wait.movedAt < LIST_STALL_MS;
}

/* Read cadence for the list: fast while moving — `noteListProgress` already
   resets the delay when data arrives — backing off to a ceiling while the
   wait is idle, so a stalled download is asked every 10 s instead of every
   2.5 s. */
export function listCadence(delay, gained) {
  if (gained) return LIST_RETRY_MS;
  const base = Number(delay) > 0 ? Number(delay) : LIST_RETRY_MS;
  return Math.min(LIST_RETRY_MAX_MS, Math.round(base * 1.6));
}
