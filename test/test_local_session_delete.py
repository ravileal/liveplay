#!/usr/bin/env python3
"""`DELETE /api/local/session` — a deleted library file's transcode really stops.

    pytest test/test_local_session_delete.py -q

The tracker deletes an episode's file and then asks the player to forget the
session it was serving (`DELETE /api/local/session?ref=<base64url path>`, with
the same `x-player-token` as every other local route). This is what that route
has to guarantee:

* 204 when the file had a running session — the remuxer and the subtitle
  segmenter are killed, `{hash}_0` and `{hash}_0_thumbs` leave `HLS_DIR`, and
  every cached answer about the file (`_local`, duration, video plan, markers,
  thumbnails, subtitle probe, translation, warm-up marks) is dropped;
* 204 when the ref is unknown, and nothing on disk is touched — a delete must
  never fail because the file was already gone (the tracker removes the file
  *before* calling, so this is the normal case, not an edge one);
* 400 for a missing or undecodable `ref`;
* 401 for a bad token, with the session left alone.

No ffmpeg here: the fixture file is a few bytes and the "transcode" is a
`sleep` subprocess, which is enough to prove that the process is terminated and
that its directory is gone. The real remux path is covered by
`test/test_local_library.py`.
"""
import base64
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(os.path.dirname(HERE), "app")
sys.path.insert(0, APP)

os.environ.setdefault("SUB_TRANSLATE", "off")
os.environ.setdefault("TRANSLATOR_MODE", "local")

import main  # noqa: E402
import stream as stream_mod  # noqa: E402
from transmission import TransmissionError  # noqa: E402


def ref_of(path):
    """base64url of an absolute path, no padding — the `<ref>` the routes take."""
    return base64.urlsafe_b64encode(path.encode("utf-8")).decode("ascii").rstrip("=")


def _handler(path, headers=None):
    """A BaseHTTPRequestHandler wired to a bytes buffer instead of a socket."""
    handler = object.__new__(main.Handler)
    handler.path = path
    handler.headers = dict(headers or {})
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
    return handler.status, {name.lower(): value for name, value in handler.sent}, \
        handler.wfile.getvalue()


class _NoTorrentRpc:
    """Any Transmission call is a bug here: a library file has no torrent."""

    def torrent(self, hash_str):
        raise AssertionError("local sessions must never ask Transmission: %r" % (hash_str,))

    def call(self, method, arguments):
        raise TransmissionError("no Transmission in this test")


class LocalSessionDeleteTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="local-session-")
        cls.hls_dir = tempfile.mkdtemp(prefix="local-session-hls-")
        cls.addClassCleanup(shutil.rmtree, cls.root, True)
        cls.addClassCleanup(shutil.rmtree, cls.hls_dir, True)

        cls.library = os.path.join(cls.root, "animes")
        os.makedirs(os.path.join(cls.library, "Series"), exist_ok=True)
        # The bytes never reach ffmpeg: the engine keys a session by path only.
        cls.episode = os.path.join(cls.library, "Series", "Episode 01.mkv")
        cls.other = os.path.join(cls.library, "Series", "Episode 02.mkv")
        for path, fill in ((cls.episode, b"\x00"), (cls.other, b"\x01")):
            with open(path, "wb") as fh:
                fh.write(fill * 4096)
        cls.real_episode = os.path.realpath(cls.episode)
        cls.real_other = os.path.realpath(cls.other)

        cls.engine = stream_mod.StreamEngine(None, cls.hls_dir, cls.hls_dir,
                                            "http://127.0.0.1:8080")

    def setUp(self):
        patches = [
            mock.patch.object(main, "ENGINE", self.engine),
            mock.patch.object(main, "RPC", _NoTorrentRpc()),
            mock.patch.object(main, "LIBRARY_ROOT", self.library),
            mock.patch.object(main, "PLAYER_TOKEN", ""),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        # A failed assertion must not leave a `sleep` behind.
        self._procs = []
        self.addCleanup(self._kill_leftovers)

    def _kill_leftovers(self):
        for proc in self._procs:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)

    # ---------------------------------------------------------------- helpers
    def _session_dir(self, key):
        directory = os.path.join(self.hls_dir, "%s_0" % key)
        os.makedirs(directory, exist_ok=True)
        for name in ("master.m3u8", "index.m3u8", "init.mp4", "seg00000.m4s",
                     "subs.csv", "vtt00000.vtt"):
            with open(os.path.join(directory, name), "wb") as fh:
                fh.write(b"#EXTM3U\n" if name.endswith(".m3u8") else b"x" * 32)
        thumb_dir = os.path.join(self.hls_dir, "%s_0_thumbs" % key)
        os.makedirs(thumb_dir, exist_ok=True)
        with open(os.path.join(thumb_dir, "t000000000_w320.jpg"), "wb") as fh:
            fh.write(b"\xff\xd8\xff\xe0frame")
        return directory, thumb_dir

    def _running(self, key):
        """A stand-in for the remuxer and the subtitle segmenter of one file."""
        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        self._procs.append(proc)
        list_path = os.path.join(self.hls_dir, "%s_0" % key, "subs.csv")
        hls = stream_mod._HlsProc(proc, os.path.join(self.hls_dir, "%s_0" % key),
                                  os.path.join(self.hls_dir, "%s_0" % key, "index.m3u8"))
        segmenter = stream_mod._SubProc(proc, list_path)
        with self.engine._lock:
            self.engine._hls[(key, 0)] = hls
            self.engine._vtt[(key, 0)] = segmenter
        return proc

    def _seed_caches(self, key, path):
        with self.engine._lock:
            self.engine._durations[(key, 0)] = 6.0
            self.engine._plans[(key, 0)] = "copy-video"
            self.engine._subs[(key, 0)] = {"plan": "x"}
            self.engine._sub_probe[(key, 0)] = ([{"index": 2, "lang": "eng"}], 0.0)
            self.engine._translated[(key, 0, "0")] = b"WEBVTT\n"
            self.engine._forced.add((key, 0))
            self.engine._warm_done.add((key, 0))
            self.engine._frontier[(key, 0)] = 4096
            self.engine._markers[path] = {"duration": 6.0, "source": "none"}
            self.engine._thumbs[(path, 0.0, 320)] = b"\xff\xd8\xff\xe0frame"

    def _delete(self, query, headers=None):
        handler = _handler("/api/local/session" + query, headers)
        handler.do_DELETE()
        return _reply(handler)

    def _get(self, path):
        handler = _handler(path)
        handler.do_GET()
        return _reply(handler)

    # ------------------------------------------------------------------ tests
    def test_delete_stops_the_session_and_removes_its_cache(self):
        key = self.engine.register_local(self.episode)
        directory, thumb_dir = self._session_dir(key)
        proc = self._running(key)
        self._seed_caches(key, self.real_episode)

        status, _headers, body = self._delete("?ref=%s" % ref_of(self.episode))

        self.assertEqual(status, 204, body)
        self.assertEqual(body, b"", "204 carries no body")
        self.assertIsNotNone(proc.poll(), "the remuxer must be terminated")
        self.assertFalse(os.path.exists(directory), "the HLS session dir must be gone")
        self.assertFalse(os.path.exists(thumb_dir), "the thumbnail cache must be gone")
        self.assertNotIn(key, self.engine._local)
        self.assertNotIn((key, 0), self.engine._hls)
        self.assertNotIn((key, 0), self.engine._vtt)
        with self.engine._lock:
            self.assertNotIn((key, 0), self.engine._durations)
            self.assertNotIn((key, 0), self.engine._plans)
            self.assertNotIn((key, 0), self.engine._subs)
            self.assertNotIn((key, 0), self.engine._sub_probe)
            self.assertNotIn((key, 0, "0"), self.engine._translated)
            self.assertNotIn((key, 0), self.engine._forced)
            self.assertNotIn((key, 0), self.engine._warm_done)
            self.assertNotIn((key, 0), self.engine._frontier)
        self.assertNotIn(self.real_episode, self.engine._markers)
        self.assertNotIn((self.real_episode, 0.0, 320), self.engine._thumbs)

    def test_delete_after_the_file_is_already_gone_is_still_204(self):
        # The real order: the tracker unlinks the episode, then asks the player
        # to stop. Nothing about the session may depend on the file existing.
        path = os.path.join(self.library, "Series", "Episode 03.mkv")
        shutil.copyfile(self.episode, path)
        key = self.engine.register_local(path)
        directory, _thumb_dir = self._session_dir(key)
        self._seed_caches(key, os.path.realpath(path))
        os.unlink(path)

        status, _headers, body = self._delete("?ref=%s" % ref_of(path))

        self.assertEqual(status, 204, body)
        self.assertEqual(body, b"")
        self.assertFalse(os.path.exists(directory))
        self.assertNotIn(key, self.engine._local)
        # And the playlist of a file that is no longer on disk is a plain 404.
        status, _headers, payload = self._get("/hls/local/%s/master.m3u8" % ref_of(path))
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(payload)["error"], "not_found")

    def test_delete_unknown_ref_is_204_and_touches_nothing(self):
        key = self.engine.register_local(self.other)
        directory, thumb_dir = self._session_dir(key)
        marker = os.path.join(directory, "seg00000.m4s")
        before = os.path.getsize(marker)

        status, _headers, body = self._delete("?ref=%s" % ref_of(
            os.path.join(self.library, "Series", "never-played.mkv")))

        self.assertEqual(status, 204, body)
        self.assertEqual(body, b"")
        self.assertTrue(os.path.isdir(directory), "another session must survive")
        self.assertTrue(os.path.isdir(thumb_dir))
        self.assertEqual(os.path.getsize(marker), before)
        self.assertIn(key, self.engine._local)

        # Idempotent: the same delete answered 204 twice in a row.
        status, _headers, _body = self._delete("?ref=%s" % ref_of(
            os.path.join(self.library, "Series", "never-played.mkv")))
        self.assertEqual(status, 204)

    def test_missing_ref_is_400(self):
        for query in ("", "?ref=", "?ref=%20"):
            status, _headers, body = self._delete(query)
            self.assertEqual(status, 400, query)
            self.assertEqual(json.loads(body)["error"], "ref required")

    def test_undecodable_ref_is_400(self):
        # 'zzzzzzzz' is valid base64 that is not valid UTF-8: no path comes out.
        status, _headers, body = self._delete("?ref=zzzzzzzz")
        self.assertEqual(status, 400, body)
        self.assertEqual(json.loads(body)["error"], "invalid ref")

    def test_bad_token_is_refused_and_nothing_stops(self):
        key = self.engine.register_local(self.episode)
        directory, _thumb_dir = self._session_dir(key)
        proc = self._running(key)

        with mock.patch.object(main, "PLAYER_TOKEN", "s3cret"):
            status, _headers, body = self._delete("?ref=%s" % ref_of(self.episode))
            self.assertEqual(status, 401)
            self.assertEqual(json.loads(body)["error"], "unauthorized")
            self.assertIsNone(proc.poll(), "a refused call must not kill anything")
            self.assertTrue(os.path.isdir(directory))
            self.assertIn(key, self.engine._local)

            status, _headers, body = self._delete(
                "?ref=%s" % ref_of(self.episode), {"X-Player-Token": "s3cret"})
            self.assertEqual(status, 204, body)
            self.assertIsNotNone(proc.poll())
            self.assertFalse(os.path.exists(directory))


if __name__ == "__main__":
    unittest.main(verbosity=2)
