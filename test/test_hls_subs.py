#!/usr/bin/env python3
"""Unit tests for the HLS subtitle renditions.

Run inside the app container (ffmpeg/ffprobe not needed here):

    docker exec torrent-play-app python -m unittest discover -s /app/test -v

The master playlist must never advertise a subtitle rendition the live
remuxer cannot produce, and the translated playlist must answer with a legal
empty playlist instead of a 404 while ffmpeg has not written its first
subtitle segment: hls.js treats that 404 as fatal and drops the whole video.
"""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app"))

import stream as stream_mod  # noqa: E402


class _FakeProc:
    """A remuxer that is still running."""

    def poll(self):
        return None


def _engine(tmpdir):
    return stream_mod.StreamEngine(None, tmpdir, tmpdir, "http://127.0.0.1:8080")


def _plan(translate=True):
    return {"index": 2, "lang": "eng", "title": "English subs",
            "name": "Português (auto)", "translate": translate}


class MasterPlaylistTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.engine = _engine(self.tmp)
        self.key = ("abc123", 0)

    def test_advertises_translated_rendition_when_remuxer_has_subs(self):
        self.engine._subs[self.key] = _plan()
        self.engine._hls[self.key] = stream_mod._HlsProc(
            _FakeProc(), self.tmp, os.path.join(self.tmp, "index.m3u8"), sub=True)

        master = self.engine.master_playlist(*self.key)

        self.assertIn('URI="index_vtt.m3u8"', master)
        self.assertIn('URI="index_vtt_pt.m3u8"', master)
        self.assertIn('SUBTITLES="subs"', master)

    def test_hides_renditions_when_remuxer_runs_without_subs(self):
        self.engine._subs[self.key] = _plan()
        self.engine._hls[self.key] = stream_mod._HlsProc(
            _FakeProc(), self.tmp, os.path.join(self.tmp, "index.m3u8"), sub=False)

        master = self.engine.master_playlist(*self.key)

        self.assertNotIn("EXT-X-MEDIA", master)
        self.assertNotIn('SUBTITLES="subs"', master)
        self.assertIn("index.m3u8", master)

    def test_advertises_when_no_remuxer_is_running(self):
        # The next spawn honours the plan, so the plan decides.
        self.engine._subs[self.key] = _plan()
        self.engine._hls.pop(self.key, None)

        master = self.engine.master_playlist(*self.key)

        self.assertIn('URI="index_vtt_pt.m3u8"', master)


class SubtitlePlaylistTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.engine = _engine(self.tmp)
        self.key = ("abc123", 0)

    def test_empty_playlist_while_ffmpeg_has_not_written_it(self):
        self.engine._subs[self.key] = _plan()

        text = self.engine.subtitle_playlist(*self.key)

        self.assertTrue(text.startswith("#EXTM3U"))
        self.assertIn("#EXT-X-PLAYLIST-TYPE:EVENT", text)
        self.assertNotIn("#EXTINF", text)

    def test_rewrites_segments_to_translated_uris(self):
        self.engine._subs[self.key] = _plan()
        out_dir = self.engine._hls_out_dir(*self.key)
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, "index_vtt.m3u8"), "w", encoding="utf-8") as fh:
            fh.write("#EXTM3U\n#EXT-X-TARGETDURATION:4\n"
                     "#EXTINF:4.004000,\nindex0.vtt\n#EXTINF:4.004000,\nindex1.vtt\n")

        text = self.engine.subtitle_playlist(*self.key)

        self.assertIn("index0.pt.vtt", text)
        self.assertIn("index1.pt.vtt", text)
        self.assertNotIn("\nindex0.vtt", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
