/*
 * The clock of the bar: what `atual / total` means while the playlist is still
 * growing.
 *
 * An EVENT playlist without `#EXT-X-ENDLIST` — every episode that is still
 * being downloaded or remuxed — is reported by hls.js as `duration ===
 * Infinity`. The chrome read that as "no duration": the total fell to `--:--`,
 * the played width went to 0 and the viewer saw only the elapsed time, which is
 * exactly the complaint this module answers. The rules:
 *
 *   1. the probe's duration (`/markers`) is the real length of the file and
 *      wins — unless more has already been produced than it announced, which is
 *      a head read from a file that was still arriving; then the produced sum is
 *      the better floor;
 *   2. a finite `video.duration` is the total (a plain file, or a playlist that
 *      already closed);
 *   3. otherwise the end of the last seekable range — the sum of the segments
 *      that exist — is the total, and it is marked as growing;
 *   4. with nothing known the total is 0 and the bar keeps `--:--`.
 *
 * The total never moves backwards: `floor` is the highest value a mount has
 * shown so far, so a playlist reload that drops a range cannot shrink the bar
 * under the playhead. The position is never part of this arithmetic — it is read
 * from `video.currentTime` on every paint — which is what keeps a
 * `durationchange` from moving or zeroing it.
 *
 * Pure module: no DOM, no timers, no fetch.
 */

function positive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/* How far the produced timeline reaches: the end of the last seekable range,
   0 when the element reports none. For a growing EVENT playlist this is the sum
   of the segments that exist, i.e. the only total that exists before the probe
   answers. */
export function seekableEnd(video) {
  try {
    const ranges = video && video.seekable;
    if (!ranges || !ranges.length) return 0;
    const end = Number(ranges.end(ranges.length - 1));
    return Number.isFinite(end) && end > 0 ? end : 0;
  } catch (e) {
    return 0;
  }
}

/* The total the bar shows. `probed` is the duration the engine read from
   `/markers` (0 when unknown), `floor` the highest total this mount has
   displayed (0 on the first paint).

   Returns `{ seconds, live }`; `live` means the number is a floor that grows as
   production advances, not the length of the film — the bar marks it. */
export function resolveTotal(video, probed, floor) {
  const known = positive(probed);
  const produced = Math.max(seekableEnd(video), positive(floor));

  if (known > 0) {
    if (known >= produced) return { seconds: known, live: false };
    return { seconds: produced, live: true };
  }

  const media = positive(video && video.duration);
  if (media > 0) return { seconds: media, live: false };
  if (produced > 0) return { seconds: produced, live: true };
  return { seconds: 0, live: false };
}
