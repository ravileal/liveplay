#!/usr/bin/env python3
"""Unit tests for the HLS subtitle renditions.

Run inside the app container (ffmpeg/ffprobe not needed here):

    docker exec torrent-play-app python -m unittest discover -s /app/test -v

The master playlist advertises a subtitle rendition whenever the probe found a
text track, because the subtitle segmenter is independent of the video remuxer
(which exits as soon as the file is covered). Both subtitle playlists must
answer with a legal empty EVENT playlist instead of a 404 while the segmenter
has not written its first segment: hls.js treats that 404 as fatal and drops
the whole rendition.
"""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app"))

import stream as stream_mod  # noqa: E402


def _engine(tmpdir):
    return stream_mod.StreamEngine(None, tmpdir, tmpdir, "http://127.0.0.1:8080")


def _plan(translate=True, duration=1420.0):
    return {"index": 2, "lang": "eng", "title": "English subs",
            "name": "Português (auto)", "translate": translate,
            "duration": duration}


def _write_segments(out_dir, rows):
    """Fake a subtitle segmenter's csv list (name,start,end)."""
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, stream_mod.SUBTITLE_SEGMENT_LIST), "w",
              encoding="utf-8") as fh:
        for name, start, end in rows:
            fh.write("%s,%.6f,%.6f\n" % (os.path.join(out_dir, name), start, end))


class MasterPlaylistTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.engine = _engine(self.tmp)
        self.key = ("abc123", 0)

    def test_advertises_source_and_translated_renditions(self):
        self.engine._subs[self.key] = _plan()

        master = self.engine.master_playlist(*self.key)

        self.assertIn('URI="index_vtt.m3u8"', master)
        self.assertIn('URI="index_vtt_pt.m3u8"', master)
        self.assertIn('SUBTITLES="subs"', master)
        self.assertIn('NAME="English subs"', master)

    def test_advertises_without_any_live_remuxer(self):
        # A complete file has no remuxer running; the probe alone decides.
        self.engine._subs[self.key] = _plan()
        self.engine._hls.pop(self.key, None)

        master = self.engine.master_playlist(*self.key)

        self.assertIn('URI="index_vtt.m3u8"', master)

    def test_hides_renditions_without_a_text_track(self):
        self.engine._subs.pop(self.key, None)
        self.engine._sub_plan = lambda *a, **k: None

        master = self.engine.master_playlist(*self.key)

        self.assertNotIn("EXT-X-MEDIA", master)
        self.assertNotIn('SUBTITLES="subs"', master)
        self.assertIn("index.m3u8", master)


class SubtitlePlaylistTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.engine = _engine(self.tmp)
        self.key = ("abc123", 0)
        self.out_dir = self.engine._hls_out_dir(*self.key)
        self.engine.ensure_subtitles = lambda *a, **k: None

    def test_empty_playlist_while_the_segmenter_has_no_output(self):
        self.engine._subs[self.key] = _plan()

        text = self.engine.subtitle_playlist(*self.key)

        self.assertTrue(text.startswith("#EXTM3U"))
        self.assertIn("#EXT-X-PLAYLIST-TYPE:EVENT", text)
        self.assertNotIn("#EXTINF", text)

    def test_rewrites_segments_to_translated_uris(self):
        self.engine._subs[self.key] = _plan()
        _write_segments(self.out_dir, [("vtt00000.vtt", 0.0, 4.0),
                                       ("vtt00001.vtt", 4.0, 8.0)])

        text = self.engine.subtitle_playlist(*self.key)

        self.assertIn("vtt00000.pt.vtt", text)
        self.assertIn("vtt00001.pt.vtt", text)
        self.assertNotIn("\nvtt00000.vtt", text)
        self.assertIn("#EXTINF:4.000000,", text)

    def test_source_playlist_keeps_original_uris(self):
        self.engine._subs[self.key] = _plan()
        _write_segments(self.out_dir, [("vtt00000.vtt", 0.0, 4.0)])

        text = self.engine.subtitle_playlist(*self.key, translated=False)

        self.assertIn("\nvtt00000.vtt", text)
        self.assertNotIn(".pt.vtt", text)

    def test_playlist_closes_once_the_track_is_fully_segmented(self):
        self.engine._subs[self.key] = _plan(duration=8.0)
        _write_segments(self.out_dir, [("vtt00000.vtt", 0.0, 4.0),
                                       ("vtt00001.vtt", 4.0, 8.0)])

        text = self.engine.subtitle_playlist(*self.key)

        self.assertIn("#EXT-X-ENDLIST", text)

    def test_no_text_track_means_no_playlist(self):
        self.engine._subs.pop(self.key, None)
        self.engine._sub_plan = lambda *a, **k: None

        with self.assertRaises(FileNotFoundError):
            self.engine.subtitle_playlist(*self.key, translated=False)


if __name__ == "__main__":
    unittest.main(verbosity=2)
