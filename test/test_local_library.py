#!/usr/bin/env python3
"""Playing a file that is already on disk — no torrent, no Transmission.

    pytest test/test_local_library.py -q

An episode the tracker imported sits in the library (`/animes/...`) and there is
no torrent to stream: the player serves it from the same HLS pipeline, with the
file itself as ffmpeg's input. These tests pin the whole route:

* `/hls/local/<ref>/master.m3u8`, `index.m3u8` and a real segment produced by
  ffmpeg from a real fixture file (the ref is the absolute path in base64url);
* `LIBRARY_ROOT` is the only reachable tree — a path outside it is a 403
  `outside_library`, a missing file is a 404 `not_found` (also through a symlink
  that points out of the library);
* the subtitle answers of the pair routes, addressed by `?ref=` instead of
  hash/index (`/api/local/subtitles`, `.vtt`, `subtitle-info`);
* the token gate covers the new routes like every other `/hls/*` path.

No Transmission daemon and no socket: the handler answers into a bytes buffer.
"""
import base64
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(os.path.dirname(HERE), "app")
sys.path.insert(0, APP)

# No model, no translator service: this file only plays a file.
os.environ.setdefault("SUB_TRANSLATE", "off")
os.environ.setdefault("TRANSLATOR_MODE", "local")

import main  # noqa: E402
import stream as stream_mod  # noqa: E402
from transmission import TransmissionError  # noqa: E402

FFMPEG = shutil.which("ffmpeg")
FIXTURE_SECONDS = 6


def ref_of(path):
    """base64url of an absolute path, no padding — the `<ref>` the routes take."""
    return base64.urlsafe_b64encode(path.encode("utf-8")).decode("ascii").rstrip("=")


def _handler(path):
    """A BaseHTTPRequestHandler wired to a bytes buffer instead of a socket."""
    handler = object.__new__(main.Handler)
    handler.path = path
    handler.headers = {}
    handler.wfile = io.BytesIO()
    handler.status = None
    handler.sent = []

    def send_response(code, message=None):
        handler.status = int(code)

    def send_header(name, value):
        handler.sent.append((str(name), str(value)))

    def end_headers():
        pass

    handler.send_response = send_response
    handler.send_header = send_header
    handler.end_headers = end_headers
    return handler


def _reply(handler):
    headers = {name.lower(): value for name, value in handler.sent}
    return handler.status, headers, handler.wfile.getvalue()


def _wait_for(predicate, timeout=90.0):
    """Poll until `predicate()` is true; False at the deadline (no sleeping race)."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.2)
    return False


class _NoTorrentRpc:
    """Any Transmission call is a bug here: the file has no torrent at all."""

    def torrent(self, hash_str):
        raise AssertionError("local playback must never ask Transmission: %r" % (hash_str,))

    def call(self, method, arguments):
        raise TransmissionError("no Transmission in this test")


class LocalLibraryTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if FFMPEG is None:
            raise unittest.SkipTest("ffmpeg is required to produce the fixture and the segments")
        cls.root = tempfile.mkdtemp(prefix="local-library-")
        cls.hls_dir = tempfile.mkdtemp(prefix="local-hls-")
        cls.outside = tempfile.mkdtemp(prefix="local-outside-")
        cls.addClassCleanup(shutil.rmtree, cls.root, True)
        cls.addClassCleanup(shutil.rmtree, cls.hls_dir, True)
        cls.addClassCleanup(shutil.rmtree, cls.outside, True)

        # A tiny real episode: H.264 8-bit + AAC (so the pipeline stream-copies
        # the video and still transcodes audio, exactly like a real release),
        # with one English SubRip track for the subtitle routes.
        cls.srt = os.path.join(cls.root, "episode.en.srt")
        with open(cls.srt, "w", encoding="utf-8") as fh:
            fh.write("1\n00:00:00,500 --> 00:00:02,500\nHello from the library.\n\n"
                     "2\n00:00:03,000 --> 00:00:05,000\nSecond line.\n")
        cls.fixture = os.path.join(cls.root, "Episode 01.mkv")
        subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=%d" % FIXTURE_SECONDS,
             "-f", "lavfi", "-i", "sine=frequency=440:duration=%d" % FIXTURE_SECONDS,
             "-i", cls.srt,
             "-map", "0:v:0", "-map", "1:a:0", "-map", "2:s:0",
             "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
             "-c:a", "aac", "-c:s", "srt", "-metadata:s:s:0", "language=eng",
             cls.fixture],
            check=True, capture_output=True, timeout=120,
        )

        cls.engine = stream_mod.StreamEngine(None, cls.hls_dir, cls.hls_dir,
                                             "http://127.0.0.1:8080")

        # The library this player may serve: one directory, nothing above it.
        cls.library = os.path.join(cls.root, "animes")
        os.makedirs(os.path.join(cls.library, "Series"), exist_ok=True)
        cls.movie = os.path.join(cls.library, "Series", os.path.basename(cls.fixture))
        shutil.copyfile(cls.fixture, cls.movie)
        # A symlink inside the library that points outside it must not be a way in.
        cls.escape_link = os.path.join(cls.library, "escape.mkv")
        os.symlink("/etc/passwd", cls.escape_link)
        with open(os.path.join(cls.outside, "secret.mkv"), "wb") as fh:
            fh.write(b"not a video, and not in the library")
        cls.outside_file = os.path.join(cls.outside, "secret.mkv")

    def setUp(self):
        self._patches = [
            mock.patch.object(main, "ENGINE", self.engine),
            mock.patch.object(main, "RPC", _NoTorrentRpc()),
            mock.patch.object(main, "LIBRARY_ROOT", self.library),
            mock.patch.object(main, "PLAYER_TOKEN", ""),
        ]
        for patch in self._patches:
            patch.start()
            self.addCleanup(patch.stop)

    # ------------------------------------------------------------------ routes
    def _get(self, path):
        handler = _handler(path)
        handler.do_GET()
        return _reply(handler)

    def test_master_playlist_of_a_library_file(self):
        status, headers, body = self._get(
            "/hls/local/%s/master.m3u8" % ref_of(self.movie))
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("content-type"), "application/vnd.apple.mpegurl")
        text = body.decode("utf-8")
        self.assertTrue(text.startswith("#EXTM3U"), text)
        self.assertIn("index.m3u8", text)

    def test_index_playlist_and_one_real_segment(self):
        ref = ref_of(self.movie)
        self._get("/hls/local/%s/master.m3u8" % ref)

        # ffmpeg was started by the master request: the segment appears when it
        # has produced it (503 + Retry-After until then, never a hard 404).
        seg = None

        def ready():
            nonlocal seg
            status, headers, body = self._get("/hls/local/%s/index.m3u8" % ref)
            if status != 200:
                self.assertEqual(status, 503, "index.m3u8 answered %s" % status)
                return False
            text = body.decode("utf-8")
            if "#EXTINF:" not in text:
                return False
            seg = [line for line in text.splitlines()
                   if line and not line.startswith("#")][0]
            return True

        self.assertTrue(_wait_for(ready), "ffmpeg produced no playlist in time")
        self.assertTrue(seg.endswith(".m4s"), seg)

        status, headers, body = self._get("/hls/local/%s/%s" % (ref, seg))
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("content-type"), "video/mp4")
        self.assertGreater(len(body), 1000)

    def test_init_segment_is_served(self):
        ref = ref_of(self.movie)
        self._get("/hls/local/%s/master.m3u8" % ref)

        def ready():
            status, _headers, payload = self._get("/hls/local/%s/init.mp4" % ref)
            return status == 200 and len(payload) > 0

        self.assertTrue(_wait_for(ready), "no fMP4 init segment")
        status, headers, body = self._get("/hls/local/%s/init.mp4" % ref)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("content-type"), "video/mp4")

    def test_outside_the_library_is_forbidden(self):
        status, _headers, body = self._get(
            "/hls/local/%s/master.m3u8" % ref_of(self.outside_file))
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(body)["error"], "outside_library")

    def test_parent_traversal_is_forbidden(self):
        sneaky = os.path.join(self.library, "..", "..", "etc", "passwd")
        status, _headers, body = self._get("/hls/local/%s/master.m3u8" % ref_of(sneaky))
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(body)["error"], "outside_library")

    def test_symlink_out_of_the_library_is_forbidden(self):
        status, _headers, body = self._get(
            "/hls/local/%s/master.m3u8" % ref_of(self.escape_link))
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(body)["error"], "outside_library")

    def test_missing_file_is_not_found(self):
        status, _headers, body = self._get(
            "/hls/local/%s/master.m3u8" % ref_of(os.path.join(self.library, "Series", "nope.mkv")))
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body)["error"], "not_found")

    def test_undecodable_ref_is_not_found(self):
        status, _headers, body = self._get("/hls/local/zzzzzzzz/master.m3u8")
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body)["error"], "not_found")

    # --------------------------------------------------------------- subtitles
    def test_local_subtitle_list(self):
        status, headers, body = self._get(
            "/api/local/subtitles?ref=%s" % ref_of(self.movie))
        self.assertEqual(status, 200)
        self.assertTrue(headers.get("content-type", "").startswith("application/json"))
        tracks = json.loads(body)["tracks"]
        self.assertEqual(len(tracks), 1, tracks)
        self.assertEqual(tracks[0]["lang"], "eng")

    def test_local_subtitle_document(self):
        ref = ref_of(self.movie)
        status, _headers, body = self._get("/api/local/subtitle-info?ref=%s" % ref)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["source"], "embedded")

        def ready():
            status, _headers, payload = self._get(
                "/api/local/subtitles.vtt?ref=%s&id=0" % ref)
            return status == 200 and b"WEBVTT" in payload

        self.assertTrue(_wait_for(ready), "no WebVTT document for the fixture track")
        status, headers, body = self._get("/api/local/subtitles.vtt?ref=%s&id=0" % ref)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("content-type"), "text/vtt; charset=utf-8")
        self.assertIn(b"Hello from the library.", body)

    def test_local_translate_answers_409_without_a_translator(self):
        handler = _handler("/api/local/translate")
        payload = json.dumps({"path": self.movie}).encode("utf-8")
        handler.headers = {"Content-Length": str(len(payload))}
        handler.rfile = io.BytesIO(payload)
        handler.wfile = io.BytesIO()
        handler.do_POST()
        status, _headers, body = _reply(handler)
        # SUB_TRANSLATE=off in this test module: the switch is refused, never a 500.
        self.assertEqual(status, 409, body)
        self.assertEqual(json.loads(body)["error"], "translator_unavailable")

    # ------------------------------------------------------------------- token
    def test_token_gate_covers_local_routes(self):
        ref = ref_of(self.movie)
        with mock.patch.object(main, "PLAYER_TOKEN", "s3cret"):
            status, _headers, body = self._get("/hls/local/%s/master.m3u8" % ref)
            self.assertEqual(status, 401)
            self.assertEqual(json.loads(body)["error"], "unauthorized")

        with mock.patch.object(main, "PLAYER_TOKEN", "s3cret"):
            status, _headers, _body = self._get(
                "/hls/local/%s/master.m3u8?token=s3cret" % ref)
            self.assertEqual(status, 200)

    # ------------------------------------------------------------------ engine
    def test_library_file_looks_like_a_finished_single_file_torrent(self):
        key = self.engine.register_local(self.movie)
        torrent = self.engine._torrent(key)
        entry = self.engine._file_entry(torrent, 0)
        self.assertEqual(entry["length"], os.path.getsize(self.movie))
        self.assertEqual(entry["bytesCompleted"], entry["length"])
        self.assertEqual(self.engine.file_path(key, 0), os.path.realpath(self.movie))
        self.assertTrue(self.engine._is_complete(key, 0))
        # ffmpeg reads the file itself: no HTTP hop, no token round trip.
        self.assertEqual(self.engine.source_input(key, 0), self.movie)

    def test_torrent_keys_still_go_to_transmission(self):
        with mock.patch.object(self.engine, "rpc", _NoTorrentRpc()):
            with self.assertRaises(AssertionError):
                self.engine._torrent("0123456789abcdef0123456789abcdef01234567")


if __name__ == "__main__":
    unittest.main(verbosity=2)
