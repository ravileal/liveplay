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
from unittest import mock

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


class PlaylistReuseTest(unittest.TestCase):
    """What ``ensure_hls`` may reuse instead of starting a new remuxer.

    Measured on a complete episode: ``index.m3u8`` held 203 segments (~13 of
    24 minutes) with no ENDLIST and no ffmpeg alive — the leftover of a restart
    in the middle of the conversion. It was served as if it were live, and the
    video stalled where those segments ended. An open playlist next to a
    complete file is therefore garbage, not output.
    """

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.engine = _engine(self.tmp)
        self.key = ("abc123", 0)
        self.out_dir = self.engine._hls_out_dir(*self.key)
        os.makedirs(self.out_dir, exist_ok=True)
        self.playlist = os.path.join(self.out_dir, "index.m3u8")

    def _file(self, complete, duration=1420.0):
        size = 1024
        self.engine._torrent = lambda hash_str: {"downloadDir": self.tmp}
        self.engine._file_entry = lambda torrent, index: {
            "name": "episode.mkv", "length": size,
            "bytesCompleted": size if complete else size // 2,
        }
        self.engine._expected_duration = lambda hash_str, index: duration

    def _write_playlist(self, segments, endlist):
        body = ["#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n"
                "#EXT-X-PLAYLIST-TYPE:EVENT\n"]
        body.extend("#EXTINF:4.000000,\nseg%05d.m4s\n" % i for i in range(segments))
        if endlist:
            body.append("#EXT-X-ENDLIST\n")
        with open(self.playlist, "w", encoding="utf-8") as fh:
            fh.write("".join(body))

    def _register(self, returncode=0, live=False):
        proc = mock.Mock()
        proc.poll.return_value = None if live else returncode
        proc.returncode = returncode
        self.engine._hls[self.key] = stream_mod._HlsProc(
            proc, self.out_dir, self.playlist)

    def _stub_spawn(self):
        fresh = stream_mod._HlsProc(mock.Mock(), self.out_dir, self.playlist)
        self.engine._spawn_locked = mock.Mock(return_value=fresh)
        return self.engine._spawn_locked

    def test_complete_file_without_endlist_is_remuxed(self):
        """A dead remuxer's open playlist must not be served forever."""
        self._file(complete=True)
        self._write_playlist(segments=203, endlist=False)
        self._register(returncode=0)
        spawn = self._stub_spawn()

        path = self.engine.ensure_hls(*self.key)

        self.assertTrue(spawn.called, "the leftover must give way to a new remuxer")
        self.assertEqual(path, self.playlist)
        self.assertFalse(os.path.exists(self.playlist), "the leftover was discarded")

    def test_complete_file_without_any_entry_is_remuxed(self):
        self._file(complete=True)
        self._write_playlist(segments=203, endlist=False)
        spawn = self._stub_spawn()

        self.engine.ensure_hls(*self.key)

        self.assertTrue(spawn.called)
        self.assertFalse(os.path.exists(self.playlist))

    def test_complete_file_with_endlist_covering_it_is_reused(self):
        self._file(complete=True)
        self._write_playlist(segments=360, endlist=True)      # 1440 s >= 1420 s
        spawn = self._stub_spawn()

        path = self.engine.ensure_hls(*self.key)

        self.assertFalse(spawn.called, "a closed playlist needs no re-encode")
        self.assertEqual(path, self.playlist)
        self.assertTrue(os.path.exists(self.playlist))

    def test_incomplete_file_keeps_serving_the_open_playlist(self):
        """Watch-while-downloading must not regress into a remux loop."""
        self._file(complete=False)
        self._write_playlist(segments=60, endlist=False)
        self._register(returncode=0)
        spawn = self._stub_spawn()

        path = self.engine.ensure_hls(*self.key)

        self.assertFalse(spawn.called)
        self.assertEqual(path, self.playlist)
        self.assertTrue(os.path.exists(self.playlist))

    def test_live_remuxer_returns_its_playlist_untouched(self):
        self._file(complete=True)
        self._write_playlist(segments=60, endlist=False)
        self._register(live=True)
        spawn = self._stub_spawn()

        path = self.engine.ensure_hls(*self.key)

        self.assertFalse(spawn.called, "a running conversion keeps its own output")
        self.assertEqual(path, self.playlist)
        self.assertTrue(os.path.exists(self.playlist))


SOURCE_FRAGMENT = (
    "WEBVTT\n"
    "\n"
    "00:00:44.000 --> 00:00:48.000\n"
    "{translator note}Hello there\n"
)


class _FragmentTranslator:
    """Only the two methods ``translated_vtt`` uses."""

    def __init__(self, answer):
        self.answer = answer
        self.calls = 0

    def available(self):
        return True

    def translate_vtt(self, body, batch_cues=None, strict=False):
        self.calls += 1
        if isinstance(self.answer, BaseException):
            raise self.answer
        return self.answer


class TranslatedFragmentTest(unittest.TestCase):
    """One ``*.pt.vtt`` fragment: a translation that changed nothing is refused.

    Measured live: ``vtt00011.pt.vtt`` was served with the ORIGINAL English text
    and HTTP 200 (the cue still carried the translator's own
    ``{translator note}`` braces), so the caption layer painted English while
    the "traduzindo" notice was hidden, and the untranslated body was cached in
    memory for the rest of the session. The whole-document path already refused
    a document equal to its source; the fragment path has to apply the same
    rule — and never store the refusal in the per-version cache.
    """

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.engine = _engine(self.tmp)
        self.key = ("abc123", 0)
        self.engine._subs[self.key] = _plan()
        out_dir = self.engine._hls_out_dir(*self.key)
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, "vtt00011.vtt"), "w",
                  encoding="utf-8") as fh:
            fh.write(SOURCE_FRAGMENT)
        self.name = "vtt00011.pt.vtt"

    def _serve(self, answer):
        translator = _FragmentTranslator(answer)
        self.engine._translator = translator
        return translator

    def test_a_fragment_that_equals_its_source_is_refused_not_cached(self):
        translator = self._serve(SOURCE_FRAGMENT)

        with self.assertRaises(FileNotFoundError):
            self.engine.translated_vtt(*self.key, self.name)

        self.assertEqual({}, self.engine._translated,
                         "English must never be cached as the translated version")
        self.assertEqual(2, translator.calls,
                         "the fragment was re-translated once before refusing it")

    def test_the_refusal_does_not_depend_on_line_endings(self):
        self._serve(SOURCE_FRAGMENT.replace("\n", "\r\n") + "\n")

        with self.assertRaises(FileNotFoundError):
            self.engine.translated_vtt(*self.key, self.name)

        self.assertEqual({}, self.engine._translated)

    def test_a_failed_translation_is_refused_not_answered_with_the_source(self):
        translator = self._serve(RuntimeError("translator failed: 503"))

        with self.assertRaises(FileNotFoundError):
            self.engine.translated_vtt(*self.key, self.name)

        self.assertEqual({}, self.engine._translated)
        self.assertEqual(2, translator.calls)

    def test_a_real_translation_is_served_and_cached(self):
        translated = ("WEBVTT\n"
                      "\n"
                      "00:00:44.000 --> 00:00:48.000\n"
                      "Olá\n")
        translator = self._serve(translated)

        data = self.engine.translated_vtt(*self.key, self.name)

        self.assertEqual(translated.encode("utf-8"), data)
        self.assertEqual(1, len(self.engine._translated))
        self.assertEqual(data, self.engine.translated_vtt(*self.key, self.name))
        self.assertEqual(1, translator.calls, "the second read comes from the cache")


if __name__ == "__main__":
    unittest.main(verbosity=2)
