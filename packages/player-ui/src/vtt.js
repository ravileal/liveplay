/*
 * Small, deterministic WebVTT reader.
 *
 * The player paints subtitles itself (from `video.currentTime`) instead of
 * relying on the native cue box: in mobile portrait the browser draws the cue
 * at the bottom of the letterboxed <video> element, behind the chrome, and the
 * user simply does not see the subtitle. Parsing here keeps that decision
 * testable without a DOM.
 */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(text) {
  return String(text || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, name) => {
    const key = String(name).toLowerCase();
    if (key.charAt(0) === '#') {
      const code = key.charAt(1) === 'x'
        ? parseInt(key.slice(2), 16)
        : parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : all;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, key) ? ENTITIES[key] : all;
  });
}

/* Cues in translated documents arrive with <i>, <b>, <font …>, <v …>: the text
   is what matters, so tags are dropped after the entities are decoded. */
export function stripTags(text) {
  return decodeEntities(String(text || '').replace(/<[^>]*>/g, '')).replace(/\u00a0/g, ' ');
}

/* "HH:MM:SS.mmm", "MM:SS.mmm" and the comma variant (SRT) -> seconds. */
export function parseTimestamp(value) {
  const text = String(value || '').trim().replace(',', '.');
  if (!text) return NaN;
  const parts = text.split(':');
  if (parts.length < 2 || parts.length > 3) return NaN;
  let seconds = 0;
  for (let i = 0; i < parts.length; i++) {
    const n = Number(parts[i]);
    if (!Number.isFinite(n)) return NaN;
    seconds = seconds * 60 + n;
  }
  return seconds;
}

/* Text -> [{start, end, text}], ordered, with empty blocks dropped. */
export function parseVtt(source) {
  const body = String(source || '').replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const blocks = body.split(/\n{2,}/);
  const cues = [];
  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split('\n').filter((line) => line.trim() !== '');
    if (!lines.length) continue;
    let at = 0;
    if (lines[0].indexOf('-->') < 0) {
      // "WEBVTT", "NOTE …" or a cue identifier: skip the line.
      if (/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(lines[0]) && lines.length === 1) continue;
      at = 1;
    }
    const timing = lines[at];
    if (!timing || timing.indexOf('-->') < 0) continue;
    const halves = timing.split('-->');
    const start = parseTimestamp(halves[0]);
    // The right side may carry settings ("align:start position:10%").
    const end = parseTimestamp(String(halves[1] || '').trim().split(/\s+/)[0]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const text = stripTags(lines.slice(at + 1).join('\n')).replace(/[ \t]+\n/g, '\n').trim();
    if (!text) continue;
    cues.push({ start, end, text });
  }
  cues.sort((a, b) => a.start - b.start);
  return cues;
}

/* Cue active at `time`, or null. Cues never overlap in a well formed document;
   when they do, the last one wins (that is what the browser paints on top). */
export function cueAt(cues, time) {
  if (!Array.isArray(cues) || !cues.length) return null;
  const t = Number(time);
  if (!Number.isFinite(t)) return null;
  let found = null;
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (cue.start <= t && t < cue.end) found = cue;
    if (cue.start > t) break;
  }
  return found;
}
