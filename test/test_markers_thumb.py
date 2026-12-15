#!/usr/bin/env python3
"""Unit and HTTP tests for the chapter marker and seek thumbnail endpoints.

Run inside the app container (ffmpeg/ffprobe baked into the image):

    docker exec torrent-play-app python -m unittest discover -s /app/test -v

The marker list comes from ffprobe chapters, which are immutable container
metadata: a positive probe is cached by path, while an unreadable/partial file
is retried on the next request. Thumbnails are single JPEG frames produced by
ffmpeg at ``?t=`` seconds, cached in memory and under the HLS dir so a scrub on
the TV does not re-encode the same frame twice. Both endpoints are read-only
and must answer a JSON 404 instead of a traceback for unknown torrents/files.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app"))

import main as main_mod  # noqa: E402
import stream as stream_mod  # noqa: E402

HASH = "0123456789abcdef0123456789abcdef01234567"
OTHER_HASH = "fedcba9876543210fedcba9876543210fedcba98"
HAS_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def _make_sample(dirpath, chapters=True):
    """Generate a 3 s H.264/AAC MP4, optionally with two ffmpeg chapters."""
    path = os.path.join(dirpath, "sample.mp4")
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=10",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
    ]
    if chapters:
        meta = os.path.join(dirpath, "meta.txt")
        with open(meta, "w", encoding="utf-8") as fh:
            fh.write(
                ";FFMETADATA1\n"
                "[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1500\ntitle=Opening\n"
                "[CHAPTER]\nTIMEBASE=1/1000\nSTART=1500\nEND=3000\ntitle=Ending\n"
            )
        cmd += ["-f", "ffmetadata", "-i", meta,
                "-map", "0:v", "-map", "1:a",
                "-map_metadata", "2", "-map_chapters", "2"]
    else:
        cmd += ["-map", "0:v", "-map", "1:a"]
    cmd += ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-shortest", path]
    subprocess.run(cmd, check=True, capture_output=True, timeout=60)
    return path


def _engine(tmpdir):
    """StreamEngine with the Transmission side pointed at *tmpdir*."""
    engine = stream_mod.StreamEngine(None, tmpdir, os.path.join(tmpdir, "hls"),
                                     "http://127.0.0.1:8080")
    engine._torrent = lambda hash_str: {"downloadDir": tmpdir}
    engine._file_entry = lambda torrent, index: {"name": "episode.mkv", "length": 1}
    engine._path_from_entry = (lambda entry, torrent, hash_str, index:
                               os.path.join(tmpdir, "episode.mkv"))
    return engine


def _probe(stdout=None, returncode=0, side_effect=None):
    if side_effect is not None:
        return mock.Mock(side_effect=side_effect)
    return mock.Mock(return_value=subprocess.CompletedProcess(
        args=[], returncode=returncode, stdout=stdout or "", stderr=""))


class MarkersProbeTest(unittest.TestCase):
    """ffprobe parsing and caching, no ffmpeg needed."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        with open(os.path.join(self.tmp, "episode.mkv"), "wb") as fh:
            fh.write(b"\0")
        self.engine = _engine(self.tmp)

    def _markers(self, probe):
        with mock.patch.object(stream_mod.subprocess, "run", probe):
            return self.engine.markers(HASH, 0)

    def test_parses_chapters_sorts_them_and_rounds_times(self):
        payload = {
            "format": {"duration": "1420.4567"},
            "chapters": [
                {"start_time": "90.123456", "end_time": "180.5",
                 "tags": {"title": "Part 2"}},
                {"start_time": "0.0", "end_time": "90.0", "tags": {}},
            ],
        }
        info = self._markers(_probe(json.dumps(payload)))

        self.assertEqual(info["duration"], 1420.457)
        self.assertEqual(info["source"], "chapters")
        self.assertEqual([m["start"] for m in info["markers"]], [0.0, 90.123])
        self.assertEqual(info["markers"][0]["title"], "Capítulo 1")
        self.assertEqual(info["markers"][1]["title"], "Part 2")

    def test_positive_probe_is_cached_per_path(self):
        payload = {"format": {"duration": "10.0"}, "chapters": []}
        probe = _probe(json.dumps(payload))

        first = self._markers(probe)
        second = self._markers(_probe(side_effect=AssertionError("must not re-probe")))

        self.assertEqual(probe.call_count, 1)
        self.assertIs(first, second)
        self.assertEqual(first["source"], "none")

    def test_failed_probe_is_not_cached(self):
        probe = _probe(returncode=1)

        info = self._markers(probe)
        self._markers(probe)

        self.assertEqual(info, {"duration": 0.0, "source": "unavailable",
                                "markers": [], "chapters": [],
                                "intro": None, "outro": None})
        self.assertEqual(probe.call_count, 2, "a partial file must be retried")

    def test_garbage_output_is_unavailable_not_an_exception(self):
        info = self._markers(_probe("this is not json"))
        self.assertEqual(info["source"], "unavailable")

    def test_chapters_without_times_are_skipped(self):
        payload = {
            "format": {"duration": "30"},
            "chapters": [
                {"start_time": "abc", "end_time": "5", "tags": {"title": "bad"}},
                {"start_time": "5", "end_time": "5", "tags": {"title": "empty"}},
                {"start_time": "5", "end_time": "10", "tags": {"title": "ok"}},
            ],
        }
        info = self._markers(_probe(json.dumps(payload)))
        self.assertEqual([m["title"] for m in info["markers"]], ["ok"])


@unittest.skipUnless(HAS_FFMPEG, "ffmpeg/ffprobe not installed")
class RealFileTest(unittest.TestCase):
    """End-to-end probe of a locally generated sample with real ffmpeg."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.sample = _make_sample(cls.tmp, chapters=True)
        cls.size = os.path.getsize(cls.sample)
        cls.engine = stream_mod.StreamEngine(
            None, cls.tmp, os.path.join(cls.tmp, "hls"), "http://127.0.0.1:8080")
        cls.engine._torrent = lambda hash_str: {"downloadDir": cls.tmp}
        cls.engine._file_entry = lambda torrent, index: {
            "name": "sample.mp4", "length": cls.size,
            "bytesCompleted": cls.size}
        cls.engine._path_from_entry = (
            lambda entry, torrent, hash_str, index: cls.sample)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, True)

    def test_reads_real_embedded_chapters(self):
        info = self.engine.markers(HASH, 0)

        self.assertEqual(info["source"], "chapters")
        self.assertAlmostEqual(info["duration"], 3.0, places=1)
        self.assertEqual([m["title"] for m in info["markers"]],
                         ["Opening", "Ending"])
        self.assertAlmostEqual(info["markers"][1]["start"], 1.5, places=2)

    def test_thumbnail_is_a_scaled_jpeg_and_is_cached(self):
        data = self.engine.thumbnail(HASH, 0, 1.2, 160)

        self.assertTrue(data.startswith(stream_mod.JPEG_MAGIC))
        self.assertTrue(data.endswith(b"\xff\xd9"))
        thumb_dir = self.engine._thumb_dir(HASH, 0)
        self.assertEqual(os.listdir(thumb_dir), ["t000001200_w160.jpg"])
        written = os.path.join(self.tmp, "thumb.jpg")
        with open(written, "wb") as fh:
            fh.write(data)
        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=width,height", "-of", "csv=p=0", written],
            capture_output=True, text=True, timeout=30)
        width, height = [int(v) for v in probe.stdout.strip().split(",")]
        self.assertEqual(width, 160)
        self.assertEqual(height % 2, 0)

        with mock.patch.object(stream_mod.subprocess, "run",
                               side_effect=AssertionError("memory cache missed")):
            self.assertEqual(self.engine.thumbnail(HASH, 0, 1.2, 160), data)

    def test_width_is_clamped_and_seek_is_capped_at_the_end(self):
        self.engine.thumbnail(HASH, 0, 999, 99999)

        names = os.listdir(self.engine._thumb_dir(HASH, 0))
        self.assertIn("t000002500_w1280.jpg", names)

    def test_negative_position_is_rejected(self):
        with self.assertRaises(ValueError):
            self.engine.thumbnail(HASH, 0, -1, 160)
        with self.assertRaises(ValueError):
            self.engine.thumbnail(HASH, 0, float("nan"), 160)


class _Rpc:
    """Minimal Transmission stand-in for the HTTP layer."""

    def __init__(self, path):
        self.path = path

    def torrent(self, hash_str):
        if str(hash_str).lower() != HASH:
            raise KeyError(hash_str)
        return {
            "downloadDir": os.path.dirname(self.path),
            "files": [{"index": 0, "name": "sample.mp4",
                       "length": os.path.getsize(self.path),
                       "bytesCompleted": os.path.getsize(self.path)}],
        }


@unittest.skipUnless(HAS_FFMPEG, "ffmpeg/ffprobe not installed")
class HttpRoutesTest(unittest.TestCase):
    """Routes, query validation and response shapes over a real socket."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.sample = _make_sample(cls.tmp, chapters=True)
        cls.size = os.path.getsize(cls.sample)
        cls.engine = stream_mod.StreamEngine(
            None, cls.tmp, os.path.join(cls.tmp, "hls"), "http://127.0.0.1:8080")
        cls.engine._torrent = lambda hash_str: {"downloadDir": cls.tmp}
        cls.engine._file_entry = lambda torrent, index: {
            "name": "sample.mp4", "length": cls.size,
            "bytesCompleted": cls.size}
        cls.engine._path_from_entry = (
            lambda entry, torrent, hash_str, index: cls.sample)

        cls.saved_rpc, cls.saved_engine = main_mod.RPC, main_mod.ENGINE
        main_mod.RPC = _Rpc(cls.sample)
        main_mod.ENGINE = cls.engine

        class Quiet(main_mod.Handler):
            def log_request(self, code="-", size="-"):
                pass

        cls.server = main_mod.Server(("127.0.0.1", 0), Quiet)
        cls.base = "http://127.0.0.1:%d" % cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)
        main_mod.RPC, main_mod.ENGINE = cls.saved_rpc, cls.saved_engine
        shutil.rmtree(cls.tmp, True)

    def _get(self, path):
        try:
            with urllib.request.urlopen(self.base + path, timeout=30) as resp:
                return resp.status, resp.headers, resp.read()
        except urllib.error.HTTPError as exc:
            try:
                return exc.code, exc.headers, exc.read()
            finally:
                exc.close()

    def test_markers_json_shape(self):
        status, headers, raw = self._get("/markers/%s/0" % HASH)

        self.assertEqual(status, 200)
        self.assertIn("application/json", headers.get("Content-Type", ""))
        body = json.loads(raw)
        self.assertEqual(body["hash"], HASH)
        self.assertEqual(body["index"], 0)
        self.assertEqual(body["name"], "sample.mp4")
        self.assertAlmostEqual(body["duration"], 3.0, places=1)
        self.assertEqual(body["source"], "chapters")
        self.assertEqual([m["title"] for m in body["markers"]],
                         ["Opening", "Ending"])

    def test_thumbnail_is_jpeg_and_cacheable(self):
        status, headers, raw = self._get("/thumb/%s/0?t=1.2&w=160" % HASH)

        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "image/jpeg")
        self.assertIn("max-age=86400", headers.get("Cache-Control", ""))
        self.assertTrue(raw.startswith(stream_mod.JPEG_MAGIC))
        self.assertTrue(raw.endswith(b"\xff\xd9"))

    def test_repeat_thumbnail_is_served_from_cache(self):
        first = self._get("/thumb/%s/0?t=1.4&w=160" % HASH)[2]

        with mock.patch.object(stream_mod.subprocess, "run",
                               side_effect=AssertionError("cache miss")):
            status, _headers, second = self._get("/thumb/%s/0?t=1.4&w=160" % HASH)

        self.assertEqual(status, 200)
        self.assertEqual(second, first)

    def test_oversized_width_is_clamped(self):
        status, _headers, raw = self._get("/thumb/%s/0?t=2&w=99999" % HASH)

        self.assertEqual(status, 200)
        self.assertTrue(raw.startswith(stream_mod.JPEG_MAGIC))
        names = os.listdir(self.engine._thumb_dir(HASH, 0))
        self.assertIn("t000002000_w1280.jpg", names)

    def test_invalid_query_values_are_400(self):
        for query in ("t=abc", "t=-1", "t=nan", "w=abc"):
            with self.subTest(query=query):
                status, _headers, raw = self._get("/thumb/%s/0?%s" % (HASH, query))
                self.assertEqual(status, 400)
                self.assertEqual(json.loads(raw)["error"],
                                 "invalid w" if query.startswith("w=") else "invalid t")

    def test_unknown_torrent_or_file_is_404(self):
        for path in ("/markers/%s/0" % OTHER_HASH,
                     "/markers/%s/9" % HASH,
                     "/thumb/%s/0" % OTHER_HASH,
                     "/thumb/%s/9" % HASH):
            with self.subTest(path=path):
                status, _headers, raw = self._get(path)
                self.assertEqual(status, 404)
                self.assertIn("error", json.loads(raw))


class ChapterSpanTest(unittest.TestCase):
    """The intro/outro spans come from named chapters that also look like one."""

    def test_opening_and_credits_are_mapped(self):
        chapters = [
            {"start": 0.0, "end": 90.5, "title": "Opening"},
            {"start": 90.5, "end": 1300.0, "title": "Part A"},
            {"start": 1300.0, "end": 1420.0, "title": "Ending"},
        ]
        intro, outro = stream_mod.StreamEngine._chapter_spans(chapters, 1420.0)
        self.assertEqual(intro, {"start": 0.0, "end": 90.5})
        self.assertEqual(outro, {"start": 1300.0, "end": 1420.0})

    def test_untitled_chapters_yield_nothing(self):
        chapters = [
            {"start": 0.0, "end": 700.0, "title": "Capítulo 1"},
            {"start": 700.0, "end": 1400.0, "title": "Capítulo 2"},
        ]
        self.assertEqual(
            stream_mod.StreamEngine._chapter_spans(chapters, 1400.0), (None, None))

    def test_short_and_abbreviated_titles(self):
        chapters = [
            {"start": 0.0, "end": 2.0, "title": "OP1"},        # too short
            {"start": 2.0, "end": 95.0, "title": "OP1"},
            {"start": 95.0, "end": 1300.0, "title": "Episode"},
            {"start": 1300.0, "end": 1410.0, "title": "ED2"},
        ]
        intro, outro = stream_mod.StreamEngine._chapter_spans(chapters, 1410.0)
        self.assertEqual(intro, {"start": 2.0, "end": 95.0})
        self.assertEqual(outro, {"start": 1300.0, "end": 1410.0})

    def test_last_credits_chapter_wins(self):
        chapters = [
            {"start": 0.0, "end": 88.0, "title": "Intro"},
            {"start": 88.0, "end": 1300.0, "title": "Episode"},
            {"start": 1300.0, "end": 1380.0, "title": "Ending"},
            {"start": 1380.0, "end": 1420.0, "title": "End credits"},
        ]
        _intro, outro = stream_mod.StreamEngine._chapter_spans(chapters, 1420.0)
        self.assertEqual(outro, {"start": 1380.0, "end": 1420.0})

    def test_missing_end_falls_back_to_next_start(self):
        chapters = [{"start": 0.0, "title": "Opening"},
                    {"start": 88.0, "end": 1400.0, "title": "Body"}]
        intro, _outro = stream_mod.StreamEngine._chapter_spans(chapters, 1400.0)
        self.assertEqual(intro, {"start": 0.0, "end": 88.0})

    def test_opening_longer_than_fifteen_percent_is_rejected(self):
        # 400 s of a 1400 s episode is 28 %: that is a part, not an opening.
        chapters = [{"start": 0.0, "end": 400.0, "title": "Opening"},
                    {"start": 400.0, "end": 1400.0, "title": "Body"}]
        self.assertEqual(
            stream_mod.StreamEngine._chapter_spans(chapters, 1400.0), (None, None))

    def test_opening_in_the_second_half_is_rejected(self):
        chapters = [{"start": 900.0, "end": 980.0, "title": "Opening"}]
        self.assertEqual(
            stream_mod.StreamEngine._chapter_spans(chapters, 1400.0), (None, None))

    def test_ending_in_the_first_half_is_rejected(self):
        chapters = [{"start": 300.0, "end": 380.0, "title": "Ending"}]
        self.assertEqual(
            stream_mod.StreamEngine._chapter_spans(chapters, 1400.0), (None, None))

    def test_chapter_before_the_ending_is_allowed(self):
        # A "Preview" chapter between the episode and the credit roll must not
        # stop the roll from being found.
        chapters = [
            {"start": 0.0, "end": 88.0, "title": "Intro"},
            {"start": 88.0, "end": 1200.0, "title": "Episode"},
            {"start": 1200.0, "end": 1290.0, "title": "Preview"},
            {"start": 1290.0, "end": 1380.0, "title": "Ending"},
        ]
        _intro, outro = stream_mod.StreamEngine._chapter_spans(chapters, 1400.0)
        self.assertEqual(outro, {"start": 1290.0, "end": 1380.0})

    def test_unknown_duration_yields_nothing(self):
        chapters = [{"start": 0.0, "end": 90.0, "title": "Opening"}]
        self.assertEqual(
            stream_mod.StreamEngine._chapter_spans(chapters, 0.0), (None, None))


if __name__ == "__main__":
    unittest.main(verbosity=2)
