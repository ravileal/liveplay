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
import translate as translate_mod  # noqa: E402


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

PT_SOURCE_FRAGMENT = (
    "WEBVTT\n"
    "\n"
    "00:00:44.000 --> 00:00:48.000\n"
    "<i>Você não vai acreditar nisso!</i>\n"
    "\n"
    "00:00:48.000 --> 00:00:52.000\n"
    "Amanhã de manhã, tudo bem?\n"
)

LYRIC_FRAGMENT = (
    "WEBVTT\n"
    "\n"
    "00:00:44.000 --> 00:00:48.000\n"
    "CHA-LA HEAD-CHA-LA\n"
)


class _FragmentTranslator:
    """Only the two methods ``translated_vtt`` uses (legacy stub signature)."""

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


class PortugueseDetectionTest(unittest.TestCase):
    """The pt-BR helper looks only at cue text; common English stays English."""

    def test_portuguese_cue_text_is_detected(self):
        self.assertTrue(translate_mod.is_portuguese_vtt(PT_SOURCE_FRAGMENT))

    def test_common_english_is_not_classified_as_portuguese(self):
        english = [
            SOURCE_FRAGMENT,
            LYRIC_FRAGMENT,
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n"
            "I don't know what you are talking about.\n",
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n"
            "The quick brown fox jumps over the lazy dog.\n",
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nNo, do it now.\n",
        ]
        for body in english:
            with self.subTest(body=body):
                self.assertFalse(translate_mod.is_portuguese_vtt(body))

    def test_headers_notes_timings_and_tags_are_not_cue_text(self):
        note_only = ("WEBVTT\n"
                     "NOTE Vocês não vão acreditar nisso\n\n"
                     "00:00:01.000 --> 00:00:02.000\n"
                     "Hello there\n")
        tagged = ("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n"
                  "<i>Olá</i>\n")

        self.assertFalse(translate_mod.is_portuguese_vtt(note_only))
        self.assertTrue(translate_mod.is_portuguese_vtt(tagged))
        self.assertFalse(translate_mod.is_portuguese_vtt(""))


class TranslatedFragmentTest(unittest.TestCase):
    """One ``*.pt.vtt`` fragment: transient failures retry, non-translatable text
    is a 200 passthrough cached by source version.

    B1: a source already in pt-BR never reaches the translator.
    B2: a translation that normalises equal to its source (lyrics, proper noun,
        interjection) is served from the source cache after at most 2 attempts,
        and the second read comes from the cache.
    B3: a real translator failure still refuses with FileNotFoundError (503)
        and caches nothing.
    B4: a real translation is served and cached as before.
    """

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.engine = _engine(self.tmp)
        self.key = ("abc123", 0)
        self.engine._subs[self.key] = _plan()
        self.out_dir = self.engine._hls_out_dir(*self.key)
        os.makedirs(self.out_dir, exist_ok=True)
        self.name = "vtt00011.pt.vtt"
        self._write_source(SOURCE_FRAGMENT)

    def _write_source(self, body):
        with open(os.path.join(self.out_dir, "vtt00011.vtt"), "w",
                  encoding="utf-8", newline="") as fh:
            fh.write(body)

    def _cache_key(self):
        path = os.path.join(self.out_dir, "vtt00011.vtt")
        stat = os.stat(path)
        return (path, stat.st_mtime_ns, stat.st_size)

    def _serve(self, answer):
        translator = _FragmentTranslator(answer)
        self.engine._translator = translator
        return translator

    def test_pt_br_fragment_is_served_and_cached_without_the_translator(self):
        self._write_source(PT_SOURCE_FRAGMENT)
        translator = self._serve(PT_SOURCE_FRAGMENT)
        key = self._cache_key()
        # ANTES: nothing cached, translator never called, no refusal logged.
        self.assertEqual({}, self.engine._translated)
        self.assertEqual(0, translator.calls)

        with mock.patch.object(stream_mod.log, "warning") as warning:
            # DURANTE: the call resolves from the cue-text pt-BR detector.
            data = self.engine.translated_vtt(*self.key, self.name)

        # DEPOIS: positive (source body, cached) and negative (no translator call,
        # no refusal warning).
        self.assertEqual(PT_SOURCE_FRAGMENT.encode("utf-8"), data)
        self.assertEqual(1, len(self.engine._translated))
        self.assertEqual(data, self.engine._translated[key])
        self.assertEqual(0, translator.calls,
                         "a pt-BR source must not reach the translator")
        warning.assert_not_called()

        # A second read comes from the cache: same bytes, still zero calls.
        self.assertEqual(data, self.engine.translated_vtt(*self.key, self.name))
        self.assertEqual(0, translator.calls)
        self.assertEqual(1, len(self.engine._translated))

    def test_fragment_equal_to_its_source_is_served_cached_after_two_calls(self):
        translator = self._serve(SOURCE_FRAGMENT)
        key = self._cache_key()
        # ANTES
        self.assertEqual({}, self.engine._translated)
        self.assertEqual(0, translator.calls)

        with mock.patch.object(stream_mod.log, "warning") as warning:
            # DURANTE: one successful attempt returns the unchanged text, retried
            # up to 2 times and then accepted as non-translatable.
            data = self.engine.translated_vtt(*self.key, self.name)

        # DEPOIS: positive (source cached, 200 path returns source) and negative
        # (no more than 2 translator calls, no refusal warning).
        self.assertEqual(SOURCE_FRAGMENT.encode("utf-8"), data)
        self.assertEqual(2, translator.calls,
                         "at most two attempts before accepting the source")
        self.assertEqual(1, len(self.engine._translated))
        self.assertEqual(data, self.engine._translated[key])
        warning.assert_not_called()

        # Second read is cache-only: same bytes and calls stay at 2.
        self.assertEqual(data, self.engine.translated_vtt(*self.key, self.name))
        self.assertEqual(2, translator.calls,
                         "the cached passthrough is not re-translated")
        self.assertEqual(1, len(self.engine._translated))

    def test_lyric_fragment_is_a_cached_passthrough(self):
        self._write_source(LYRIC_FRAGMENT)
        translator = self._serve(LYRIC_FRAGMENT)

        data = self.engine.translated_vtt(*self.key, self.name)

        self.assertEqual(LYRIC_FRAGMENT.encode("utf-8"), data)
        self.assertIn(self._cache_key(), self.engine._translated)
        self.assertLessEqual(translator.calls, 2)

    def test_passthrough_does_not_depend_on_line_endings(self):
        crlf = SOURCE_FRAGMENT.replace("\n", "\r\n")
        self._write_source(crlf)
        translator = self._serve(SOURCE_FRAGMENT)  # LF, equal after normalizing

        data = self.engine.translated_vtt(*self.key, self.name)

        self.assertEqual(SOURCE_FRAGMENT.encode("utf-8"), data)
        self.assertIn(self._cache_key(), self.engine._translated)
        self.assertEqual(2, translator.calls)

    def test_a_failed_translation_is_refused_not_answered_with_the_source(self):
        translator = self._serve(RuntimeError("translator failed: 503"))
        key = self._cache_key()
        # ANTES
        self.assertEqual({}, self.engine._translated)
        self.assertEqual(0, translator.calls)

        # DURANTE: both attempts fail with the real exception.
        with mock.patch.object(stream_mod.log, "warning") as warning:
            with self.assertRaises(FileNotFoundError):
                self.engine.translated_vtt(*self.key, self.name)

        # DEPOIS: positive (failure logged) and negative (nothing cached, source
        # is never answered as a translated 200, exactly two attempts).
        self.assertNotIn(key, self.engine._translated)
        self.assertEqual({}, self.engine._translated)
        self.assertEqual(2, translator.calls)
        self.assertTrue(warning.called)

    def test_a_real_translation_is_served_and_cached(self):
        translated = ("WEBVTT\n"
                      "\n"
                      "00:00:44.000 --> 00:00:48.000\n"
                      "Olá\n")
        translator = self._serve(translated)
        key = self._cache_key()

        data = self.engine.translated_vtt(*self.key, self.name)

        self.assertEqual(translated.encode("utf-8"), data)
        self.assertEqual(1, len(self.engine._translated))
        self.assertEqual(data, self.engine._translated[key])
        self.assertEqual(data, self.engine.translated_vtt(*self.key, self.name))
        self.assertEqual(1, translator.calls, "the second read comes from the cache")


if __name__ == "__main__":
    unittest.main(verbosity=2)
