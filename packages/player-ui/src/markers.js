/*
 * Markers: what the engine's probe says about the timeline of one file.
 *
 * `/markers/<hash>/<index>` and `/markers/local/<ref>` answer the same payload
 * ({duration, source, markers, chapters, intro, outro}), so the parser here is
 * shared by the torrent and the library routes and by every consumer that needs
 * a chapter bar, a skip-intro span or a credits span.
 *
 * Rules carried over from the standalone player, because they are what makes
 * the bar readable on a TV:
 *   - a chapter at 0 s is the start of the file, not a place to jump to — it
 *     still gets a segment (so the bar covers the whole timeline) but it is
 *     never offered as a jump target;
 *   - a span is only valid with a real end (end > start); a span with a crooked
 *     end is dropped instead of painted as a zero-width pill;
 *   - `credits` is the name this UI uses; the server spells it `outro`, and
 *     some builds answer `credits` directly. Both are accepted.
 *
 * Pure module: no DOM, no timers, no fetch.
 */

/* A span as the server means it: {start, end}, both finite, end > start. */
export function span(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const start = Number(raw.start);
  const end = Number(raw.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || end <= start) return null;
  return { start, end };
}

/* Chapters, sorted, with the end of every one filled from the next start (and
   the last one from the duration) — a segment of the bar needs a width even
   when the server only sent starts. */
export function chapters(data, duration) {
  const raw = data && typeof data === 'object' ? data : {};
  let list = Array.isArray(raw.chapters) && raw.chapters.length ? raw.chapters : raw.markers;
  if (!Array.isArray(list)) list = [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const ch = list[i] || {};
    const start = Number(ch.start);
    if (!Number.isFinite(start) || start < 0) continue;
    const end = Number(ch.end);
    out.push({
      start,
      end: Number.isFinite(end) && end > start ? end : 0,
      title: String(ch.title || ch.name || ''),
    });
  }
  out.sort((a, b) => a.start - b.start);
  for (let i = 0; i < out.length; i++) {
    const next = out[i + 1];
    if (!out[i].end) out[i].end = next ? next.start : (duration > 0 ? duration : out[i].start);
    if (out[i].end <= out[i].start) out[i].end = out[i].start;
  }
  return out;
}

/* The normalized payload. Never throws: a missing or crooked answer becomes an
   empty timeline, and the UI hides its extras instead of erroring. */
export function sanitizeMarkers(data) {
  const out = { duration: 0, chapters: [], intro: null, credits: null, source: '' };
  if (!data || typeof data !== 'object') return out;
  const duration = Number(data.duration);
  if (Number.isFinite(duration) && duration > 0) out.duration = duration;
  out.source = String(data.source || '');
  out.chapters = chapters(data, out.duration);
  out.intro = span(data.intro);
  // The contract says `outro`; the player's vocabulary is `credits`.
  out.credits = span(data.credits) || span(data.outro);
  return out;
}

/* Is `t` inside a span? The tail is trimmed by 0.2 s so a pill does not stay
   on screen for the frame where the span has already ended. */
export function spanHas(spanValue, t) {
  if (!spanValue) return false;
  const at = Number(t) || 0;
  return at >= spanValue.start && at < spanValue.end - 0.2;
}

/* Index of the chapter under `t` (-1 when the timeline has none). */
export function chapterIndexAt(list, t) {
  if (!Array.isArray(list) || !list.length) return -1;
  const at = Number(t) || 0;
  let found = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i].start <= at + 0.001) found = i;
    else break;
  }
  return found;
}

/* The chapter under `t`, or null. */
export function chapterAt(list, t) {
  const index = chapterIndexAt(list, t);
  return index < 0 ? null : list[index];
}
