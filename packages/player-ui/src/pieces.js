/*
 * The torrent's piece map: which parts of the file on screen are already on
 * disk. `/api/torrents/<hash>/pieces` answers `{pieceCount, pieceSize,
 * bitfield}` with the bitfield as base64 (1 bit per piece, MSB first — BEP 3),
 * and `/api/torrents` says where the file starts inside the torrent.
 *
 * A 1400-piece episode drawn as 1400 dots is noise on a TV and a lot of DOM, so
 * the map is aggregated into a fixed number of cells (200, the same count the
 * standalone player used): a cell is "done" when every piece under it is done,
 * "partial" when only some are.
 *
 * Pure module: no DOM, no fetch.
 */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/* base64 → bytes. Two paths: `atob` in a browser, a table in Node (Buffer is a
   global there, but this module is also bundled for the browser, so the decode
   cannot depend on either). */
export function bitfieldBytes(bitfield) {
  const text = String(bitfield == null ? '' : bitfield).replace(/[^A-Za-z0-9+/]/g, '');
  if (!text) return new Uint8Array(0);
  if (typeof atob === 'function') {
    try {
      const raw = atob(text);
      const out = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i) & 0xff;
      return out;
    } catch (e) { /* fall through to the table */ }
  }
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let at = 0;
  for (let i = 0; i < text.length; i += 4) {
    const a = B64.indexOf(text.charAt(i));
    const b = B64.indexOf(text.charAt(i + 1));
    const c = B64.indexOf(text.charAt(i + 2));
    const d = B64.indexOf(text.charAt(i + 3));
    if (a < 0 || b < 0) continue;
    const triple = (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);
    if (at < out.length) out[at++] = (triple >> 16) & 0xff;
    if (c >= 0 && at < out.length) out[at++] = (triple >> 8) & 0xff;
    if (d >= 0 && at < out.length) out[at++] = triple & 0xff;
  }
  return out;
}

/* Is piece `index` present? Bit 0 of piece 0 is the MSB of the first byte. */
export function pieceOn(bytes, index) {
  if (!bytes || !bytes.length) return false;
  const at = Math.floor(index / 8);
  if (at < 0 || at >= bytes.length) return false;
  return (bytes[at] & (0x80 >> (index % 8))) !== 0;
}

/* Where the file sits in the torrent, in pieces. `file` is one entry of
   `/api/torrents` `files[]` (offset + length). */
export function filePieceRange(file, pieceSize, pieceCount) {
  const size = Number(pieceSize);
  const total = Number(pieceCount);
  if (!file || !Number.isFinite(size) || size <= 0 || !Number.isFinite(total) || total <= 0) {
    return null;
  }
  const offset = Math.max(0, Number(file.offset) || 0);
  const length = Math.max(0, Number(file.length) || 0);
  if (!length) return null;
  const first = Math.min(total - 1, Math.floor(offset / size));
  const last = Math.min(total - 1, Math.max(first, Math.ceil((offset + length) / size) - 1));
  return { first, last, count: last - first + 1 };
}

/* Aggregate the file's pieces into `cells` buckets. Returns 0 (missing), 1
   (partially downloaded) or 2 (complete) per cell — an array, so the caller can
   paint it and a test can assert it. */
export function buildCells(options = {}) {
  const cells = Math.max(1, Math.floor(Number(options.cells) || 200));
  const bytes = options.bytes || new Uint8Array(0);
  const range = { first: Math.max(0, Number(options.first) || 0), last: Number(options.last) };
  const last = Number.isFinite(range.last) ? range.last : -1;
  if (last < range.first) return [];
  const span = last - range.first + 1;
  const out = new Array(cells);
  for (let c = 0; c < cells; c++) {
    const from = range.first + Math.floor((c * span) / cells);
    const to = range.first + Math.max(from, Math.floor(((c + 1) * span) / cells) - 1);
    let on = 0;
    let seen = 0;
    for (let p = from; p <= to; p++) {
      seen++;
      if (pieceOn(bytes, p)) on++;
    }
    out[c] = seen === 0 || on === 0 ? 0 : (on === seen ? 2 : 1);
  }
  return out;
}

/* Convenience: the whole map for one file of one torrent, or null when the
   answer cannot describe it (a local target has no pieces at all). */
export function pieceMap(torrent, index, pieces, cells) {
  const file = (torrent && Array.isArray(torrent.files) ? torrent.files : [])
    .find((entry) => Number(entry && entry.index) === Number(index));
  if (!file || !pieces) return null;
  const range = filePieceRange(file, pieces.pieceSize, pieces.pieceCount);
  if (!range) return null;
  const bytes = bitfieldBytes(pieces.bitfield);
  return buildCells({ bytes, first: range.first, last: range.last, cells });
}
