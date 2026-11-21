/*
 * The subtitle playlist reader, tested on its own: no DOM, no network.
 *
 * The fallback reads `index_vtt_pt.m3u8` to know which translated fragment to
 * ask for; the cue timecodes inside a fragment are absolute, so the only job
 * here is picking the right window out of the playlist and gluing the fragments
 * that come back.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseSubtitlePlaylist, segmentsFor, mergeCues } from '../packages/player-ui/src/subplaylist.js';

const PLAYLIST = '#EXTM3U\n' +
  '#EXT-X-VERSION:3\n' +
  '#EXT-X-TARGETDURATION:4\n' +
  '#EXT-X-MEDIA-SEQUENCE:0\n' +
  '#EXT-X-PLAYLIST-TYPE:EVENT\n' +
  '#EXTINF:4.000000,\nvtt00000.pt.vtt\n' +
  '#EXTINF:4.000000,\nvtt00001.pt.vtt\n' +
  '#EXTINF:2.500000,\nvtt00002.pt.vtt\n' +
  '#EXT-X-ENDLIST\n';

test('durations become the start of each fragment', () => {
  const rows = parseSubtitlePlaylist(PLAYLIST);
  assert.deepEqual(rows.map((row) => row.uri), ['vtt00000.pt.vtt', 'vtt00001.pt.vtt', 'vtt00002.pt.vtt']);
  assert.deepEqual(rows.map((row) => row.start), [0, 4, 8]);
  assert.deepEqual(rows.map((row) => row.duration), [4, 4, 2.5]);
  // `#EXT-X-ENDLIST` is a tag, not a fragment.
  assert.equal(rows.length, 3);
});

test('an empty playlist is an empty list, never a crash', () => {
  assert.deepEqual(parseSubtitlePlaylist(''), []);
  assert.deepEqual(parseSubtitlePlaylist('#EXTM3U\n'), []);
  assert.deepEqual(parseSubtitlePlaylist(null), []);
});

test('a fragment from another origin, or a parent hop, is not followed', () => {
  const rows = parseSubtitlePlaylist('#EXTM3U\n#EXTINF:4,\nhttps://elsewhere/x.pt.vtt\n' +
    '#EXTINF:4,\n../x.pt.vtt\n#EXTINF:4,\n/vtt00003.pt.vtt\n#EXTINF:4,\nvtt00004.pt.vtt\n');
  assert.deepEqual(rows.map((row) => row.uri), ['vtt00004.pt.vtt']);
});

test('the window follows the playhead and keeps reading forward', () => {
  const rows = parseSubtitlePlaylist(PLAYLIST);
  // A start undershoots the real position, so the fragment under the playhead
  // is never behind the last one whose start is at or before it.
  assert.deepEqual(segmentsFor(rows, 0, 2).map((row) => row.uri), ['vtt00000.pt.vtt', 'vtt00001.pt.vtt']);
  assert.deepEqual(segmentsFor(rows, 5.2, 2).map((row) => row.uri), ['vtt00001.pt.vtt', 'vtt00002.pt.vtt']);
  // Past the advertised grid there is nothing left to slice past the end.
  assert.deepEqual(segmentsFor(rows, 90, 3).map((row) => row.uri), ['vtt00002.pt.vtt']);
  assert.deepEqual(segmentsFor([], 10, 3), []);
});

test('fragments merge into one ordered list, without boundary duplicates', () => {
  const a = [
    { start: 0, end: 3.5, text: 'um' },
    { start: 3.5, end: 4, text: 'dois' },
  ];
  const b = [
    { start: 3.5, end: 4, text: 'dois' },
    { start: 8, end: 9, text: 'três' },
  ];
  const merged = mergeCues([a, b]);
  assert.deepEqual(merged.map((cue) => cue.text), ['um', 'dois', 'três']);
  assert.deepEqual(mergeCues([a, [], null]), a);
});
