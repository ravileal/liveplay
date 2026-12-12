#!/usr/bin/env python3
"""Item 4 — the ffmpeg lifecycle is tied to the playback session.

    pytest test/test_session_lifecycle.py -q

The proof targets, measured before/during/after each transition:

* trocar de episodio: opening EP B kills EP A's ffmpeg (video remuxer and
  subtitle segmenter) — exactly one session's ffmpeg stays alive;
* fechar o player: the explicit stop of a session kills its ffmpeg in
  seconds (not the 600 s idle timeout) and keeps the session output on disk,
  so reopening the same episode does not start from zero — it only stops
  the processes, it does not purge like `DELETE /api/local/session`;
* stop is idempotent: an unknown session answers 204 and touches nothing;
* a bad token answers 401 and nothing dies.

No ffmpeg here: the "transcode" is a `sleep` subprocess standing in for the
remuxer/segmenter, which is enough to prove the process is terminated and
the bookkeeping is dropped. The real remux path is covered elsewhere.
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

os.environ.setdefault("SUB_TRANSLATE", "off")
os.environ.setdefault("TRANSLATOR_MODE", "local")

import main  # noqa: E402
import stream as stream_mod  # noqa: E402

TORRENT_HASH = "a" * 40
OTHER_HASH = "b" * 40
_REAL_POPEN = subprocess.Popen


def ref_of(path):
    return base64.urlsafe_b64encode(path.encode("utf-8")).decode("ascii").rstrip("=")


def _handler(path, headers=None):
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
    return handler.status, handler.wfile.getvalue()


class SessionLifecycleTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="session-lifecycle-")
        cls.hls_dir = tempfile.mkdtemp(prefix="session-lifecycle-hls-")
        cls.addClassCleanup(shutil.rmtree, cls.root, True)
        cls.addClassCleanup(shutil.rmtree, cls.hls_dir, True)

        cls.library = os.path.join(cls.root, "animes")
        os.makedirs(os.path.join(cls.library, "Series"), exist_ok=True)
        cls.ep_a = os.path.join(cls.library, "Series", "Episode 01.mkv")
        cls.ep_b = os.path.join(cls.library, "Series", "Episode 02.mkv")
        for path, fill in ((cls.ep_a, b"\x00"), (cls.ep_b, b"\x01")):
            with open(path, "wb") as fh:
                fh.write(fill * 4096)

        cls.engine = stream_mod.StreamEngine(None, cls.hls_dir, cls.hls_dir,
                                             "http://127.0.0.1:8080")
        cls.key_a = cls.engine.register_local(cls.ep_a)
        cls.key_b = cls.engine.register_local(cls.ep_b)

    def setUp(self):
        patches = [
            mock.patch.object(main, "ENGINE", self.engine),
            mock.patch.object(main, "PLAYER_TOKEN", ""),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self._procs = []
        self.addCleanup(self._kill_leftovers)
        self.addCleanup(self._clear_engine)

    def _clear_engine(self):
        with self.engine._lock:
            self.engine._hls.clear()
            self.engine._vtt.clear()

    def _kill_leftovers(self):
        for proc in self._procs:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)

    # ---------------------------------------------------------------- helpers
    def _sleep_proc(self):
        proc = _REAL_POPEN([sys.executable, "-c", "import time; time.sleep(60)"])
        self._procs.append(proc)
        return proc

    def _running(self, key, index=0):
        """Seed a live remuxer + subtitle segmenter stand-in for one session."""
        out_dir = os.path.join(self.hls_dir, "%s_%d" % (key, index))
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, "index.m3u8"), "w", encoding="utf-8") as fh:
            fh.write("#EXTM3U\n#EXT-X-ENDLIST\n")
        video = self._sleep_proc()
        subs = self._sleep_proc()
        with self.engine._lock:
            self.engine._hls[(key, index)] = stream_mod._HlsProc(
                video, out_dir, os.path.join(out_dir, "index.m3u8"))
            self.engine._vtt[(key, index)] = stream_mod._SubProc(
                subs, os.path.join(out_dir, "subs.csv"))
        return video, subs

    def _alive(self):
        with self.engine._lock:
            return {key for key, entry in self.engine._hls.items()
                    if entry.proc is not None and entry.proc.poll() is None}

    def _stop(self, path, headers=None):
        handler = _handler(path, headers)
        handler.do_DELETE()
        return _reply(handler)

    # ------------------------------------------------------------------ tests
    def test_opening_a_new_episode_kills_the_previous_one(self):
        # ANTES: EP A is the one alive session.
        video_a, subs_a = self._running(self.key_a)
        self.assertEqual(self._alive(), {(self.key_a, 0)})

        # DURANTE/DEPOIS: the player opens EP B (the real opening path).
        spawned = []

        def fake_popen(*args, **kwargs):
            proc = self._sleep_proc()
            spawned.append(proc)
            return proc

        with mock.patch.object(self.engine, "_video_plan", return_value="copy"), \
                mock.patch.object(stream_mod.subprocess, "Popen", fake_popen):
            self.engine.ensure_hls(self.key_b, 0)

        # Exactly one ffmpeg alive: B's. A is dead and forgotten, subs included.
        self.assertEqual(self._alive(), {(self.key_b, 0)})
        self.assertIsNotNone(video_a.poll(), "previous episode remuxer must die")
        self.assertIsNotNone(subs_a.poll(), "previous episode segmenter must die")
        with self.engine._lock:
            self.assertNotIn((self.key_a, 0), self.engine._hls)
            self.assertNotIn((self.key_a, 0), self.engine._vtt)

    def test_opening_an_already_converted_episode_also_kills_the_previous_one(self):
        # Reviewer catch: the reusable-playlist path must obey the same rule —
        # reopening a converted EP B cannot leave EP A's ffmpeg alive behind it.
        video_a, _subs_a = self._running(self.key_a)
        out_dir_b = os.path.join(self.hls_dir, "%s_0" % self.key_b)
        os.makedirs(out_dir_b, exist_ok=True)
        with open(os.path.join(out_dir_b, "index.m3u8"), "w", encoding="utf-8") as fh:
            fh.write("#EXTM3U\n#EXTINF:60.000,\nseg00000.m4s\n#EXT-X-ENDLIST\n")
        with self.engine._lock:
            self.engine._durations[(self.key_b, 0)] = 60.0

        playlist = self.engine.ensure_hls(self.key_b, 0)

        self.assertEqual(playlist, os.path.join(out_dir_b, "index.m3u8"))
        self.assertIsNotNone(video_a.poll(), "reopening a converted EP must kill the previous ffmpeg")
        with self.engine._lock:
            self.assertNotIn((self.key_a, 0), self.engine._hls)

    def test_backoff_return_also_kills_the_previous_session(self):
        # Re-review catch: the restart-backoff return must obey the same rule.
        video_a, _subs_a = self._running(self.key_a)
        dead = _REAL_POPEN(["/bin/true"])
        dead.wait(timeout=5)
        self._procs.append(dead)
        out_dir_b = os.path.join(self.hls_dir, "%s_0" % self.key_b)
        with self.engine._lock:
            entry_b = stream_mod._HlsProc(dead, out_dir_b,
                                          os.path.join(out_dir_b, "index.m3u8"))
            entry_b.next_try = time.monotonic() + 60.0
            self.engine._hls[(self.key_b, 0)] = entry_b
            self.engine._durations[(self.key_b, 0)] = 60.0

        self.engine.ensure_hls(self.key_b, 0)

        self.assertIsNotNone(video_a.poll(),
                             "even the backoff return must drop the previous session")
        with self.engine._lock:
            self.assertNotIn((self.key_a, 0), self.engine._hls)

    def test_missing_metadata_return_also_kills_the_previous_session(self):
        # Final reviewer catch: asking for EP B before its metadata arrived
        # is still opening B — the previous session must drop.
        video_a, _subs_a = self._running(self.key_a)

        class _NoMetadata:
            def torrent(self, hash_str):
                raise KeyError(hash_str)

        with mock.patch.object(self.engine, "rpc", _NoMetadata()):
            self.engine.ensure_hls(OTHER_HASH, 0)

        self.assertIsNotNone(video_a.poll(),
                             "the metadata-missing return must drop the previous session")
        with self.engine._lock:
            self.assertNotIn((self.key_a, 0), self.engine._hls)

    def test_stopping_a_session_kills_it_in_seconds_and_keeps_its_output(self):
        video, subs = self._running(TORRENT_HASH)
        out_dir = os.path.join(self.hls_dir, "%s_0" % TORRENT_HASH)

        started = time.monotonic()
        status, body = self._stop("/api/torrents/%s/0/hls" % TORRENT_HASH)
        elapsed = time.monotonic() - started

        self.assertEqual(status, 204, body)
        self.assertEqual(body, b"")
        self.assertIsNotNone(video.poll(), "closing the player must kill the remuxer")
        self.assertIsNotNone(subs.poll(), "closing the player must kill the segmenter")
        self.assertLess(elapsed, 3.0, "stop must land in seconds, not the 600 s idle timeout")
        self.assertEqual(self._alive(), set())
        # Stop is not purge: the output stays for a fast reopen of the same EP.
        self.assertTrue(os.path.isdir(out_dir))
        self.assertTrue(os.path.isfile(os.path.join(out_dir, "index.m3u8")))

    def test_stopping_an_unknown_session_touches_nothing(self):
        video, subs = self._running(TORRENT_HASH)

        status, body = self._stop("/api/torrents/%s/0/hls" % OTHER_HASH)

        self.assertEqual(status, 204, body)
        self.assertIsNone(video.poll(), "another session must survive an unknown stop")
        self.assertIsNone(subs.poll())
        self.assertEqual(self._alive(), {(TORRENT_HASH, 0)})

        # Idempotent: stopping what is already stopped is still 204.
        status, _body = self._stop("/api/torrents/%s/0/hls" % TORRENT_HASH)
        self.assertEqual(status, 204)
        self.assertIsNotNone(video.poll())
        status, _body = self._stop("/api/torrents/%s/0/hls" % TORRENT_HASH)
        self.assertEqual(status, 204)

    def test_bad_token_is_refused_and_nothing_dies(self):
        video, _subs = self._running(TORRENT_HASH)
        with mock.patch.object(main, "PLAYER_TOKEN", "s3cret"):
            status, body = self._stop("/api/torrents/%s/0/hls" % TORRENT_HASH)
            self.assertEqual(status, 401)
            self.assertEqual(json.loads(body)["error"], "unauthorized")
            self.assertIsNone(video.poll(), "a refused call must not kill anything")
            self.assertEqual(self._alive(), {(TORRENT_HASH, 0)})

            status, _body = self._stop("/api/torrents/%s/0/hls" % TORRENT_HASH,
                                       {"X-Player-Token": "s3cret"})
            self.assertEqual(status, 204)
            self.assertIsNotNone(video.poll())

    def test_stopping_a_local_session_kills_it_without_purging(self):
        video, subs = self._running(self.key_b)
        out_dir = os.path.join(self.hls_dir, "%s_0" % self.key_b)

        status, body = self._stop("/api/local/hls?ref=%s" % ref_of(self.ep_b))

        self.assertEqual(status, 204, body)
        self.assertIsNotNone(video.poll())
        self.assertIsNotNone(subs.poll())
        self.assertEqual(self._alive(), set())
        # Unlike DELETE /api/local/session: no purge — registration and output stay.
        self.assertIn(self.key_b, self.engine._local)
        self.assertTrue(os.path.isdir(out_dir))

    def test_local_stop_validates_the_ref(self):
        status, body = self._stop("/api/local/hls")
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"], "ref required")

        status, body = self._stop("/api/local/hls?ref=zzzzzzzz")
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"], "invalid ref")


if __name__ == "__main__":
    unittest.main(verbosity=2)
