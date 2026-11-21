/*
 * The HLS subtitle playlist, read on the player's own side.
 *
 * `index_vtt_pt.m3u8` lists the segmented rendition with every URI already
 * pointing at the translated fragment (`vtt00042.pt.vtt`). The engine writes
 * each fragment on demand and caches it, so the segments of a file being
 * translated exist long before the whole-file document the caption layer used
 * to wait for — that gap is exactly what the fallback uses.
 *
 * Cue timecodes inside those fragments are absolute (the segmenter keeps the
 * source timestamps, it does not reset them), so a fragment parses with the
 * same WebVTT reader as a complete document and no offset arithmetic belongs
 * here: this module only answers "which fragments sit around this instant".
 */

/* Playlist text -> `[{ uri, duration, start }]`, in playlist order. `start` is
   the running sum of the durations, which is a *lower bound* on where the
   fragment really begins (a fragment starts at its first cue, so a silent gap
   is not counted) — good enough to pick a window, never used as a cue time. */
export function parseSubtitlePlaylist(source) {
  const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
  const rows = [];
  let duration = NaN;
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.charAt(0) === '#') {
      const match = /^#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(line);
      if (match) duration = Number(match[1]);
      continue;
    }
    // Only the playlist's own file names: a fragment URI is a bare name next
    // to the playlist, and anything else (an absolute URL, a parent hop) is
    // not something this player would ever ask for.
    if (line.charAt(0) === '/' || line.indexOf('..') >= 0 || /^[a-z][a-z0-9+.-]*:/i.test(line)) continue;
    const seconds = Number.isFinite(duration) ? duration : 0;
    rows.push({ uri: line, duration: seconds, start });
    start += seconds;
    duration = NaN;
  }
  return rows;
}

/* The `count` fragments to read for `time`: the one the playhead is on (or the
   last whose start is at or before it) and the ones right after it. Later
   fragments are never skipped past, because `start` undershoots the real
   position. */
export function segmentsFor(rows, time, count) {
  const size = Number(count) > 0 ? Math.floor(Number(count)) : 1;
  if (!Array.isArray(rows) || !rows.length) return [];
  const t = Number(time);
  if (!Number.isFinite(t) || t <= 0) return rows.slice(0, size);
  let at = 0;
  for (let i = 0; i < rows.length; i++) if (rows[i].start <= t) at = i;
  return rows.slice(at, at + size);
}

/* One cue list out of the fragments read: ordered, without the duplicate a
   fragment boundary can produce. */
export function mergeCues(lists) {
  const out = [];
  const seen = {};
  const groups = Array.isArray(lists) ? lists : [];
  for (let i = 0; i < groups.length; i++) {
    const list = Array.isArray(groups[i]) ? groups[i] : [];
    for (let j = 0; j < list.length; j++) {
      const cue = list[j];
      if (!cue) continue;
      const key = cue.start + '|' + cue.end + '|' + cue.text;
      if (seen[key]) continue;
      seen[key] = true;
      out.push({ start: cue.start, end: cue.end, text: cue.text });
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}
