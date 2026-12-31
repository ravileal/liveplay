#!/usr/bin/env python3
"""Real-server E2E for the state engine: app/main.py + real ffmpeg + local file.

    python3 -m pytest test/test_state_engine_server_e2e.py -q

Task 5.3 proves the server integration (`LIVEPLAY_STATE_ENGINE=1`) end to end
over HTTP and real processes/files, with no browser UI:

* the real `app/main.py` subprocess boots with the flag, real external
  ffmpeg/ffprobe wrappers (logging every spawn) and a generated library file;
* initial play: master/index playlist, real fMP4 segment from ffmpeg, one
  remuxer, no duplicate spawn on reload, stop kills the process keeping output;
* seek forward inside the produced prefix keeps the worker and serves the
  target (no restart/spawn);
* seek forward beyond the frontier restarts ffmpeg at the target (`-ss` +
  `-start_number`, run-1 playlist/init), playlist shows gaps up to the target
  and the target segment answers 200;
* seek backward into a gap restarts at the target (run-2), the target segment
  answers 200 and the playlist marks it real while old runs/segments stay
  intact; repeating the demand does not spawn again;
* throttle pauses the real ffmpeg child (state T, frozen output) and resumes
  on segment demand (state S/R, same pid, no restart);
* a pending HTTP wait is cancelled by the client's disconnect/cancel stop
  (DELETE /api/local/hls): waiters answer 503 promptly, the remuxer dies,
  single-flight/adapter stats return to zero, and close() clears everything.

A second in-process real-HTTP class exercises the same engine + handler with
the adapter observable, asserting before/during/after counts of
`ServerBridge.stats()`, adapter resource maps and shared single-flight waiters.

Every transition measures before/during/after with positive and negative
assertions (AGENTS-DEVELOPMENT.md). Waits poll with deadlines; no fixed sleep
is needed except a short frozen-output window while the real process is
SIGSTOPed.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
APP = os.path.join(ROOT, "app")
for _path in (HERE, APP):
    if _path not in sys.path:
        sys.path.insert(0, _path)

os.environ.setdefault("SUB_TRANSLATE", "off")
os.environ.setdefault("TRANSLATOR_MODE", "local")

import main  # noqa: E402
import stream as stream_mod  # noqa: E402
import test_player_smoke as smoke  # noqa: E402

REAL_FFMPEG = smoke.REAL_FFMPEG
REAL_FFPROBE = smoke.REAL_FFPROBE
FIXTURE_SECONDS = int(os.environ.get("SE_STATE_E2E_FIXTURE_SECONDS", "120"))
HLS_SEGMENT_SECONDS = 4.0
ZERO_STATS = {"active_keys": 0, "active_work": 0, "waiters": 0, "cancelled": 0}
ZERO_RESOURCES = {
    "targets": 0, "results": 0, "errors": 0, "terminal": 0,
    "emitted": 0, "sessions": 0, "session_keys": 0, "segment_locks": 0,
    "states": 0,
}
FFMPEG_TAG = "se-ffmpeg"
FFPROBE_TAG = "se-ffprobe"


def _local_hash(path: str) -> str:
    digest = hashlib.sha1(os.path.abspath(path).encode("utf-8")).hexdigest()
    return "local" + digest[:24]


def _wait(predicate, timeout=15.0, interval=0.02):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(interval)
    return predicate()


def _proc_state(pid: int) -> str:
    return smoke._proc_state(pid)


def _alive(pid: int) -> bool:
    return smoke._alive(pid)


def _parse_playlist(text: str):
    """Parse a served EVENT playlist into entries with gap/map metadata."""
    entries = []
    pending = None
    gap = False
    current_map = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXT-X-MAP:"):
            current_map = line.split('URI="', 1)[1].split('"', 1)[0]
        elif line.startswith("#EXTINF:"):
            pending = line
            gap = False
        elif line == "#EXT-X-GAP":
            gap = True
        elif line.startswith("#"):
            continue
        elif pending is not None:
            entries.append({
                "uri": line,
                "extinf": pending,
                "gap": gap,
                "map": current_map,
            })
            pending = None
            gap = False
    return entries


def _generate_fixture(path: str, seconds: int) -> None:
    subprocess.run(
        [REAL_FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
         "-f", "lavfi", "-i",
         "testsrc2=size=640x360:rate=24:duration=%d" % seconds,
         "-f", "lavfi", "-i", "sine=frequency=440:duration=%d" % seconds,
         "-map", "0:v:0", "-map", "1:a:0",
         "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
         "-c:a", "aac", path],
        check=True, capture_output=True, timeout=180,
    )


def _afmp4_body(testcase: unittest.TestCase, body: bytes) -> None:
    testcase.assertGreater(len(body), 1000, "segment body too small")
    testcase.assertIn(b"moof", body[:4096], "not an fMP4 fragment")
    testcase.assertIn(b"mdat", body[:8192], "not an fMP4 fragment")


def _spawn_lines(log_path: str):
    """Every external ffmpeg remux spawn line (wrapper log) in call order."""
    try:
        with open(log_path, encoding="utf-8", errors="replace") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return []
    return [
        line for line in lines
        if line.startswith(FFMPEG_TAG + " ") and " -f hls " in line
    ]


def _spawn_line_fields(line: str) -> dict:
    """Extract the fields the E2E pins, regardless of shell quoting loss."""
    fields = {"raw": line}
    if " -ss " in line:
        fields["ss"] = line.split(" -ss ", 1)[1].split(" ", 1)[0]
    else:
        fields["ss"] = None
    if " -start_number " in line:
        fields["start_number"] = line.split(" -start_number ", 1)[1].split(" ", 1)[0]
    else:
        fields["start_number"] = None
    fields["init"] = None
    if " -hls_fmp4_init_filename " in line:
        fields["init"] = line.split(" -hls_fmp4_init_filename ", 1)[1].split(" ", 1)[0]
    match = re.search(r"run-(\d+)\.m3u8", line)
    if match:
        fields["run_playlist"] = match.group(0)
    else:
        fields["run_playlist"] = "index.m3u8" if "index.m3u8" in line else None
    return fields


class _HttpServerMixin:
    """Shared helpers for subprocess and in-process real HTTP tests."""

    def request(self, method: str, path: str, data: bytes | None = None,
                timeout: float = 20.0):
        req = urllib.request.Request(
            "http://127.0.0.1:%d%s" % (self.port, path),
            method=method, data=data, headers={},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, dict(resp.headers.items()), resp.read()
        except urllib.error.HTTPError as exc:
            try:
                return exc.code, dict(exc.headers.items()), exc.read()
            finally:
                exc.close()

    def _segments_on_disk(self, out_dir: str):
        try:
            names = os.listdir(out_dir)
        except OSError:
            return []
        found = []
        for name in names:
            if name.startswith("seg") and name.endswith(".m4s"):
                path = os.path.join(out_dir, name)
                if os.path.getsize(path) > 0:
                    found.append(int(name[3:8]))
        return sorted(found)

    def _playlist(self, ref: str):
        status, _headers, raw = self.request(
            "GET", "/hls/local/%s/index.m3u8" % ref)
        self.assertEqual(status, 200, raw[:200])
        text = raw.decode("utf-8", "replace")
        return text, _parse_playlist(text)

    def _wait_segment_ready(self, ref: str, index: int, timeout: float = 15.0):
        name = "seg%05d.m4s" % index

        def probe():
            status, headers, body = self.request(
                "GET", "/hls/local/%s/%s" % (ref, name), timeout=15)
            if status == 200:
                return status, headers, body
            self.assertEqual(status, 503, body[:200])
            return None

        result = _wait(probe, timeout=timeout)
        self.assertIsNotNone(result, "segment %s never became 200" % name)
        return result

    def _wait_paused(self, ref: str, pid: int, timeout: float = 12.0):
        def probe():
            # Reloading the playlist evaluates the throttle from the real
            # request path (and keeps the state-engine throttle key in sync).
            self._playlist(ref)
            return _proc_state(pid) == "T"

        self.assertTrue(
            _wait(probe, timeout=timeout),
            "ffmpeg pid %d never reached SIGSTOP state T" % pid,
        )

    def _wait_ffmpeg_child(self, timeout: float = 10.0):
        children = _wait(self._ffmpeg_children, timeout=timeout, interval=0.02)
        self.assertTrue(children, "no real ffmpeg child appeared")
        return children


@unittest.skipUnless(REAL_FFMPEG and REAL_FFPROBE,
                     "external ffmpeg/ffprobe are required for the server E2E")
class StateEngineServerE2ETest(_HttpServerMixin, unittest.TestCase):
    """Real app/main.py subprocess with LIVEPLAY_STATE_ENGINE=1."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="se-server-e2e-")
        cls.addClassCleanup(shutil.rmtree, cls.tmp, True)
        cls.library = os.path.join(cls.tmp, "library", "Series")
        os.makedirs(cls.library)
        cls.fixture = os.path.join(cls.tmp, "fixture.mkv")
        _generate_fixture(cls.fixture, FIXTURE_SECONDS)

        cls.ffmpeg_log = os.path.join(cls.tmp, "external.log")
        cls.ffmpeg_wrap = smoke._wrap_binary(
            os.path.join(cls.tmp, "ffmpeg-wrap"), REAL_FFMPEG,
            cls.ffmpeg_log, FFMPEG_TAG)
        cls.ffprobe_wrap = smoke._wrap_binary(
            os.path.join(cls.tmp, "ffprobe-wrap"), REAL_FFPROBE,
            cls.ffmpeg_log, FFPROBE_TAG)

        cls.server = smoke._Server(cls.tmp, {
            "FFMPEG_BIN": cls.ffmpeg_wrap,
            "FFPROBE_BIN": cls.ffprobe_wrap,
            "LIVEPLAY_STATE_ENGINE": "1",
            "HLS_VIDEO_TRANSCODE": "force",
            "HLS_TRANSCODE_PRESET": os.environ.get(
                "SE_STATE_E2E_PRESET", "medium"),
            "HLS_THROTTLE": "1",
            "HLS_THROTTLE_AHEAD": os.environ.get("SE_STATE_E2E_AHEAD", "1"),
            "HLS_THROTTLE_RESUME": "0",
            "HLS_WARM": "0",
            "SEGMENT_WAIT_TIMEOUT": os.environ.get("SE_STATE_E2E_WAIT", "6"),
            "SEGMENT_POLL_INTERVAL": os.environ.get("SE_STATE_E2E_POLL", "0.05"),
        }).start()
        cls.addClassCleanup(cls.server.stop)
        cls.tmp_env = cls.server.proc.pid
        with open("/proc/%d/environ" % cls.tmp_env, "rb") as fh:
            environ = fh.read()
        assert b"LIVEPLAY_STATE_ENGINE=1" in environ, \
            "server subprocess was not started with LIVEPLAY_STATE_ENGINE=1"

    def setUp(self):
        self.port = self.server.port
        self.movie = os.path.join(self.library, self._testMethodName + ".mkv")
        os.link(self.fixture, self.movie)
        self.ref = smoke.ref_of(self.movie)
        self.key = _local_hash(self.movie)
        self.session = "%s:0" % self.key
        self.out_dir = os.path.join(self.tmp, "hls", self.key + "_0")
        self.addCleanup(self._cleanup_session)
        self.assertEqual(
            self._ffmpeg_children(), [],
            "previous test left an ffmpeg child alive",
        )

    def _cleanup_session(self):
        try:
            self.request("DELETE", "/api/local/hls?ref=%s" % self.ref,
                         timeout=10)
        except OSError:
            pass

    def _ffmpeg_children(self):
        return smoke._ffmpeg_children(self.server.proc.pid)

    def _start_playing_with_pause(self):
        """Initial play, wait for one real segment and pause the remuxer."""
        status, headers, raw = self.request(
            "GET", "/hls/local/%s/master.m3u8" % self.ref)
        self.assertEqual(status, 200, raw[:200])
        self.assertIn("application/vnd.apple.mpegurl",
                      headers.get("Content-Type", ""))
        self.assertIn(b"index.m3u8", raw)
        status, headers, body = self._wait_segment_ready(self.ref, 0)
        self.assertEqual(headers.get("Content-Type"), "video/mp4")
        _afmp4_body(self, body)
        children = self._wait_ffmpeg_child()
        pid = children[0][0]
        self._wait_paused(self.ref, pid)
        self.assertTrue(_alive(pid), "paused ffmpeg must stay alive")
        return pid, children

    def _spawns(self):
        # Filter to this test's library file so tests can share one server log.
        return [
            line for line in _spawn_lines(self.ffmpeg_log)
            if self.movie in line
        ]

    # ------------------------------------------------------------- scenarios
    def test_initial_play_serves_real_media_and_stop_keeps_output(self):
        # ANTES: no session dir, no ffmpeg child, no external spawn.
        self.assertFalse(os.path.exists(self.out_dir),
                         "session output existed before playback")
        self.assertEqual(self._ffmpeg_children(), [])
        spawns_before = len(self._spawns())

        status, headers, raw = self.request(
            "GET", "/hls/local/%s/master.m3u8" % self.ref)
        self.assertEqual(status, 200, raw[:200])
        self.assertEqual(headers.get("Content-Type"),
                         "application/vnd.apple.mpegurl")
        self.assertIn(b"#EXTM3U", raw)
        self.assertIn(b"index.m3u8", raw)
        self.assertTrue(os.path.isdir(self.out_dir),
                        "ensure_hls did not create the session dir")

        # DURANTE: real ffmpeg writes an EVENT playlist and a real fragment.
        text, entries = _wait(
            lambda: _first_segment(self, self.ref), timeout=10.0)
        self.assertTrue(entries, "no video segments in playlist:\n%s" % text)
        status, headers, body = self._wait_segment_ready(self.ref, 0)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "video/mp4")
        _afmp4_body(self, body)
        self.assertEqual(body[:4], b"\x00\x00\x00\x18")
        self.assertEqual(body[4:8], b"styp")
        self.assertTrue(os.path.isfile(os.path.join(self.out_dir, "seg00000.m4s")))
        self.assertTrue(os.path.isfile(os.path.join(self.out_dir, "index.m3u8")))
        children = self._wait_ffmpeg_child()
        self.assertEqual(len(children), 1,
                         "expected exactly one remuxer for one session")
        pid = children[0][0]
        self.assertTrue(_alive(pid))

        spawns = self._spawns()
        self.assertEqual(len(spawns), spawns_before + 1)
        line = _spawn_line_fields(spawns[-1])
        self.assertIsNone(line["ss"], "run 0 must not seek with -ss")
        self.assertEqual(line["start_number"], "0")
        self.assertEqual(line["run_playlist"], "index.m3u8")
        self.assertIn(self.movie, spawns[-1])

        # Negative: reloading master/playlist/segment does not spawn a second
        # remuxer nor fabricate a far segment.
        for path in ("master.m3u8", "index.m3u8", "seg00000.m4s"):
            status, _headers, _raw = self.request(
                "GET", "/hls/local/%s/%s" % (self.ref, path))
            self.assertEqual(status, 200, path)
        self.assertEqual(len(self._spawns()), spawns_before + 1,
                         "reload spawned a duplicate remuxer")
        self.assertEqual([c[0] for c in self._ffmpeg_children()], [pid])
        self.assertFalse(os.path.exists(
            os.path.join(self.out_dir, "seg00099.m4s")))

        # DEPOIS: closing the player stops ffmpeg in seconds and keeps output.
        before_stop = time.monotonic()
        status, _headers, raw = self.request(
            "DELETE", "/api/local/hls?ref=%s" % self.ref)
        elapsed = time.monotonic() - before_stop
        self.assertEqual(status, 204, raw)
        self.assertEqual(raw, b"")
        self.assertLess(elapsed, 3.0, "stop must land in seconds")
        self.assertFalse(_alive(pid), "ffmpeg survived DELETE stop")
        self.assertEqual(self._ffmpeg_children(), [])
        self.assertTrue(os.path.isfile(
            os.path.join(self.out_dir, "index.m3u8")),
            "stop purged the playlist; it must keep output")
        self.assertTrue(os.path.isfile(
            os.path.join(self.out_dir, "seg00000.m4s")))
        self.assertEqual(len(self._spawns()), spawns_before + 1)
        # Idempotent stop: still 204, nothing respawns.
        status, _headers, raw = self.request(
            "DELETE", "/api/local/hls?ref=%s" % self.ref)
        self.assertEqual(status, 204)
        self.assertEqual(self._ffmpeg_children(), [])

    def test_seek_forward_inside_produced_keeps_worker_and_serves_target(self):
        pid, _children = self._start_playing_with_pause()
        segments = self._segments_on_disk(self.out_dir)
        self.assertGreaterEqual(len(segments), 2,
                                "expected at least two produced segments")
        target = max(segments)
        self.assertGreater(target, 0)
        before_spawns = self._spawns()
        _text, before_entries = self._playlist(self.ref)
        self.assertTrue(any(e["uri"] == "seg%05d.m4s" % target
                            for e in before_entries))

        status, _headers, raw = self.request(
            "POST", "/api/local/hls/seek?ref=%s" % self.ref,
            data=json.dumps({"seconds": target * HLS_SEGMENT_SECONDS}).encode())
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw), {"ok": True})
        status, headers, body = self._wait_segment_ready(self.ref, target)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "video/mp4")
        _afmp4_body(self, body)
        text, entries = self._playlist(self.ref)
        self.assertTrue(any(e["uri"] == "seg%05d.m4s" % target and not e["gap"]
                            for e in entries))

        # AFTER: same process, same spawn count, no restart artifacts.
        self.assertEqual(len(self._spawns()), len(before_spawns),
                         "ready-target seek restarted the remuxer")
        self.assertTrue(_alive(pid), "ready-target seek killed the remuxer")
        self.assertEqual([c[0] for c in self._ffmpeg_children()], [pid])
        self.assertFalse(os.path.exists(os.path.join(self.out_dir, "run-1.m3u8")))
        self.assertNotIn("hls seek restart: %s/0" % self.key,
                         self.server.log_text())
        self.assertNotIn("#EXT-X-GAP", text)

    def test_seek_forward_beyond_frontier_restarts_and_serves_target(self):
        old_pid, _children = self._start_playing_with_pause()
        produced_before = self._segments_on_disk(self.out_dir)
        max_before = max(produced_before)
        target = min(max(max_before + 6, 18), 25)
        self.assertGreater(target, max_before + stream_mod.HLS_RESTART_AHEAD)

        # ANTES: old paused run, target absent, only index playlist exists.
        self.assertFalse(os.path.exists(
            os.path.join(self.out_dir, "seg%05d.m4s" % target)))
        self.assertFalse(os.path.exists(
            os.path.join(self.out_dir, "run-1.m3u8")))
        self.assertEqual(len(self._spawns()), 1)

        status, _headers, raw = self.request(
            "POST", "/api/local/hls/seek?ref=%s" % self.ref,
            data=json.dumps({"seconds": target * HLS_SEGMENT_SECONDS}).encode())
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw), {"ok": True})

        # DURANTE: restart replaces the real process at the target offset.
        self.assertTrue(_wait(lambda: len(self._spawns()) == 2, timeout=5.0),
                        "seek beyond frontier did not restart ffmpeg")
        self.assertTrue(_wait(lambda: not _alive(old_pid), timeout=5.0),
                        "old ffmpeg survived the restart")
        line = _spawn_line_fields(self._spawns()[-1])
        self.assertEqual(line["ss"], "%s" % (target * HLS_SEGMENT_SECONDS))
        self.assertEqual(line["start_number"], str(target))
        self.assertEqual(line["run_playlist"], "run-1.m3u8")
        self.assertEqual(line["init"], "init-1.mp4")
        self.assertTrue(_wait(
            lambda: os.path.isfile(os.path.join(self.out_dir, "run-1.m3u8")),
            timeout=5.0), "ffmpeg did not write run-1.m3u8")
        children = self._ffmpeg_children()
        self.assertEqual(len(children), 1)
        new_pid = children[0][0]
        self.assertNotEqual(new_pid, old_pid)
        self.assertTrue(_alive(new_pid))

        status, headers, body = self._wait_segment_ready(self.ref, target)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "video/mp4")
        _afmp4_body(self, body)
        self.assertTrue(os.path.isfile(
            os.path.join(self.out_dir, "seg%05d.m4s" % target)))
        text, entries = self._playlist(self.ref)
        by_uri = {entry["uri"]: entry for entry in entries}
        target_uri = "seg%05d.m4s" % target
        self.assertIn(target_uri, by_uri)
        self.assertFalse(by_uri[target_uri]["gap"],
                         "target must be a real segment, not a gap")
        self.assertEqual(by_uri[target_uri]["map"], "init-1.mp4")
        self.assertIn('#EXT-X-MAP:URI="init-1.mp4"', text)
        gap_uris = [entry["uri"] for entry in entries if entry["gap"]]
        self.assertTrue(gap_uris, "expected #EXT-X-GAP entries up to the target")
        self.assertTrue(
            any(int(uri[3:8]) < target for uri in gap_uris),
            "expected holes before the restart target: %r" % gap_uris)
        self.assertNotIn(target_uri, gap_uris)
        self.assertEqual(by_uri["seg00000.m4s"]["uri"], "seg00000.m4s")
        self.assertFalse(by_uri["seg00000.m4s"]["gap"])
        # Negative: old segments kept, target was not fabricated pre-restart.
        for index in produced_before:
            self.assertTrue(os.path.isfile(
                os.path.join(self.out_dir, "seg%05d.m4s" % index)))
        self.assertNotEqual(old_pid, new_pid)

        # Repeating the same demand is idempotent: no second restart/spawn.
        status, _headers, raw = self.request(
            "POST", "/api/local/hls/seek?ref=%s" % self.ref,
            data=json.dumps({"seconds": target * HLS_SEGMENT_SECONDS}).encode())
        self.assertEqual(status, 200)
        status, _headers, _body = self.request(
            "GET", "/hls/local/%s/%s" % (self.ref, target_uri))
        self.assertEqual(status, 200)
        self.assertEqual(len(self._spawns()), 2,
                         "repeated demand spawned another ffmpeg")
        self.assertFalse(os.path.exists(
            os.path.join(self.out_dir, "run-2.m3u8")))

    def test_seek_backward_into_gap_restarts_at_target_preserves_old_runs(self):
        _old_pid, _children = self._start_playing_with_pause()
        produced_run0 = self._segments_on_disk(self.out_dir)
        max_run0 = max(produced_run0)
        forward_target = min(max(max_run0 + 6, 18), 25)
        status, _headers, raw = self.request(
            "POST", "/api/local/hls/seek?ref=%s" % self.ref,
            data=json.dumps(
                {"seconds": forward_target * HLS_SEGMENT_SECONDS}).encode())
        self.assertEqual(status, 200, raw)
        self.assertTrue(_wait(lambda: len(self._spawns()) == 2, timeout=5.0))
        self._wait_segment_ready(self.ref, forward_target)
        children = self._wait_ffmpeg_child()
        forward_pid = children[0][0]
        self._wait_paused(self.ref, forward_pid)

        disk_now = set(self._segments_on_disk(self.out_dir))
        candidates = [
            index for index in range(max_run0 + 1, forward_target)
            if index not in disk_now
        ]
        self.assertTrue(candidates,
                        "no missing segment between run0 and forward target")
        gap_target = candidates[len(candidates) // 2]
        gap_uri = "seg%05d.m4s" % gap_target
        self.assertFalse(os.path.exists(os.path.join(self.out_dir, gap_uri)))
        _before_text, before_entries = self._playlist(self.ref)
        by_uri = {entry["uri"]: entry for entry in before_entries}
        self.assertIn(gap_uri, by_uri)
        self.assertTrue(by_uri[gap_uri]["gap"],
                        "backward target must start as a gap")
        self.assertEqual(len(self._spawns()), 2)

        status, _headers, raw = self.request(
            "POST", "/api/local/hls/seek?ref=%s" % self.ref,
            data=json.dumps({"seconds": gap_target * HLS_SEGMENT_SECONDS}).encode())
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw), {"ok": True})

        # DURANTE: run-2 starts at the gap target; run-1 is terminated.
        self.assertTrue(_wait(lambda: len(self._spawns()) == 3, timeout=5.0),
                        "backward gap seek did not restart ffmpeg")
        self.assertTrue(_wait(lambda: not _alive(forward_pid), timeout=5.0),
                        "forward run survived the backward restart")
        line = _spawn_line_fields(self._spawns()[-1])
        self.assertEqual(line["ss"], "%s" % (gap_target * HLS_SEGMENT_SECONDS))
        self.assertEqual(line["start_number"], str(gap_target))
        self.assertEqual(line["run_playlist"], "run-2.m3u8")
        self.assertEqual(line["init"], "init-2.mp4")
        self.assertTrue(_wait(
            lambda: os.path.isfile(os.path.join(self.out_dir, "run-2.m3u8")),
            timeout=5.0), "ffmpeg did not write run-2.m3u8")
        children = self._ffmpeg_children()
        self.assertEqual(len(children), 1)
        backward_pid = children[0][0]
        self.assertNotEqual(backward_pid, forward_pid)

        status, headers, body = self._wait_segment_ready(self.ref, gap_target)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "video/mp4")
        _afmp4_body(self, body)
        self.assertTrue(os.path.isfile(os.path.join(self.out_dir, gap_uri)))
        text, entries = self._playlist(self.ref)
        by_uri = {entry["uri"]: entry for entry in entries}
        self.assertIn(gap_uri, by_uri)
        self.assertFalse(by_uri[gap_uri]["gap"],
                         "target gap must become a real segment")
        self.assertEqual(by_uri[gap_uri]["map"], "init-2.mp4")
        self.assertIn('#EXT-X-MAP:URI="init-2.mp4"', text)
        # Old runs survive: run-1 target still real with its own map, run-0
        # first segment real, other holes still gaps.
        forward_uri = "seg%05d.m4s" % forward_target
        self.assertIn(forward_uri, by_uri)
        self.assertFalse(by_uri[forward_uri]["gap"])
        self.assertEqual(by_uri[forward_uri]["map"], "init-1.mp4")
        self.assertFalse(by_uri["seg00000.m4s"]["gap"])
        self.assertTrue(any(e["gap"] for e in entries),
                        "unrelated gaps must stay gaps")
        for index in produced_run0:
            self.assertTrue(os.path.isfile(
                os.path.join(self.out_dir, "seg%05d.m4s" % index)))
        self.assertTrue(os.path.isfile(
            os.path.join(self.out_dir, forward_uri)))

        # AFTER: old segment requests and repeated demand do not respawn.
        spawns_after = len(self._spawns())
        for index in (0, forward_target, gap_target):
            status, _headers, _body = self.request(
                "GET", "/hls/local/%s/seg%05d.m4s" % (self.ref, index),
                timeout=15)
            self.assertEqual(status, 200, "segment %d" % index)
        status, _headers, _raw = self.request(
            "POST", "/api/local/hls/seek?ref=%s" % self.ref,
            data=json.dumps({"seconds": gap_target * HLS_SEGMENT_SECONDS}).encode())
        self.assertEqual(status, 200)
        self.assertEqual(len(self._spawns()), spawns_after,
                         "old/repeated requests spawned another ffmpeg")
        self.assertFalse(os.path.exists(
            os.path.join(self.out_dir, "run-3.m3u8")))
        self.assertEqual(
            self.server.log_text().count(
                "hls seek restart: %s/0" % self.key), 2,
            "expected exactly two restarts for this session",
        )

    def test_throttle_pauses_real_process_and_resumes_on_demand(self):
        status, headers, raw = self.request(
            "GET", "/hls/local/%s/master.m3u8" % self.ref)
        self.assertEqual(status, 200, raw[:200])
        status, _headers, body = self._wait_segment_ready(self.ref, 0)
        self.assertEqual(status, 200)
        _afmp4_body(self, body)
        children = self._wait_ffmpeg_child()
        pid = children[0][0]
        self.assertTrue(_alive(pid))
        pause_marker = "hls throttle: pausing ffmpeg pid %d" % pid
        resume_marker = "hls throttle: resuming ffmpeg pid %d" % pid

        # ANTES: running, no pause logged yet for this pid, no resume.
        self.assertNotIn(pause_marker, self.server.log_text())
        self.assertNotIn(resume_marker, self.server.log_text())
        self.assertEqual(len(self._spawns()), 1)

        # DURANTE: buffer ahead freezes the real child (SIGSTOP, state T).
        self._wait_paused(self.ref, pid)
        self.assertIn(pause_marker, self.server.log_text())
        self.assertNotIn(resume_marker, self.server.log_text())
        self.assertTrue(_alive(pid), "paused ffmpeg must stay alive")
        frozen = self._segments_on_disk(self.out_dir)
        self.assertTrue(frozen)
        time.sleep(0.4)  # short window proving a SIGSTOPed process writes nothing
        self.assertEqual(self._segments_on_disk(self.out_dir), frozen,
                         "output advanced while ffmpeg was paused")
        self.assertEqual(_proc_state(pid), "T")
        self.assertEqual(len(self._spawns()), 1)

        # DEPOIS: demand for an unproduced segment resumes the same process.
        next_index = max(frozen) + 1
        next_name = "seg%05d.m4s" % next_index
        self.assertFalse(os.path.exists(os.path.join(self.out_dir, next_name)))
        status, headers, body = self._wait_segment_ready(self.ref, next_index)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "video/mp4")
        _afmp4_body(self, body)
        self.assertIn(resume_marker, self.server.log_text())
        self.assertNotEqual(_proc_state(pid), "T")
        self.assertTrue(_alive(pid), "resumed ffmpeg must stay alive")
        self.assertEqual([c[0] for c in self._ffmpeg_children()], [pid])
        self.assertEqual(len(self._spawns()), 1,
                         "throttle resume must not restart ffmpeg")
        self.assertTrue(os.path.isfile(os.path.join(self.out_dir, next_name)))
        _text, entries = self._playlist(self.ref)
        self.assertTrue(any(e["uri"] == next_name and not e["gap"]
                            for e in entries))

    def test_pending_http_wait_cancelled_by_stop_cleans_worker(self):
        pid, _children = self._start_playing_with_pause()
        # Forward restart to create a real gap behind the new run, then pause
        # the new run so an in-gap request blocks instead of producing.
        max_before = max(self._segments_on_disk(self.out_dir))
        forward_target = min(max(max_before + 6, 18), 25)
        status, _headers, raw = self.request(
            "POST", "/api/local/hls/seek?ref=%s" % self.ref,
            data=json.dumps(
                {"seconds": forward_target * HLS_SEGMENT_SECONDS}).encode())
        self.assertEqual(status, 200, raw)
        self.assertTrue(_wait(lambda: len(self._spawns()) == 2, timeout=5.0))
        self._wait_segment_ready(self.ref, forward_target)
        run_pid = self._wait_ffmpeg_child()[0][0]
        self._wait_paused(self.ref, run_pid)
        disk_now = set(self._segments_on_disk(self.out_dir))
        candidates = [
            index for index in range(max_before + 1, forward_target)
            if index not in disk_now
        ]
        self.assertTrue(candidates, "no missing gap segment for wait")
        missing = candidates[len(candidates) // 2]
        missing_uri = "seg%05d.m4s" % missing
        self.assertFalse(os.path.exists(os.path.join(self.out_dir, missing_uri)))

        outcome = {}

        def waiter():
            started = time.monotonic()
            status, headers, body = self.request(
                "GET", "/hls/local/%s/%s" % (self.ref, missing_uri),
                timeout=15)
            outcome.update({
                "status": status,
                "headers": headers,
                "body": body,
                "elapsed": time.monotonic() - started,
            })

        thread = threading.Thread(target=waiter, daemon=True)
        thread.start()
        # DURING: the HTTP request blocks on the real absent segment while
        # ffmpeg stays alive and paused; nothing is fabricated.
        self.assertTrue(thread.is_alive() or outcome,
                        "missing segment request did not wait")
        time.sleep(0.2)
        self.assertTrue(thread.is_alive(), "wait returned too early: %r" % outcome)
        self.assertTrue(_alive(run_pid))
        self.assertFalse(os.path.exists(os.path.join(self.out_dir, missing_uri)))

        before = time.monotonic()
        status, _headers, raw = self.request(
            "DELETE", "/api/local/hls?ref=%s" % self.ref)
        elapsed = time.monotonic() - before
        self.assertEqual(status, 204, raw)
        thread.join(8.0)
        self.assertFalse(thread.is_alive(), "waiter survived session stop")
        self.assertLess(elapsed, 3.0, "stop must land in seconds")
        self.assertEqual(outcome.get("status"), 503, outcome)
        self.assertIn("segment not ready", outcome["body"].decode("utf-8", "replace"))
        self.assertEqual(outcome["headers"].get("Retry-After"), "2")
        self.assertLess(outcome["elapsed"], 5.0)
        self.assertFalse(_alive(run_pid), "ffmpeg survived cancel stop")
        self.assertEqual(self._ffmpeg_children(), [])
        # Output kept, missing target not fabricated.
        self.assertTrue(os.path.isfile(
            os.path.join(self.out_dir, "index.m3u8")))
        self.assertFalse(os.path.exists(os.path.join(self.out_dir, missing_uri)))


def _first_segment(testcase, ref):
    text, entries = testcase._playlist(ref)
    return (text, entries) if entries else None


@unittest.skipUnless(REAL_FFMPEG and REAL_FFPROBE,
                     "external ffmpeg/ffprobe are required for the server E2E")
class StateEngineRealHttpLifecycleTest(_HttpServerMixin, unittest.TestCase):
    """In-process real HTTP + engine + ffmpeg, exposing adapter stats."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="se-http-lifecycle-")
        cls.addClassCleanup(shutil.rmtree, cls.tmp, True)
        cls.library = os.path.join(cls.tmp, "library")
        os.makedirs(os.path.join(cls.library, "Series"))
        cls.fixture = os.path.join(cls.tmp, "fixture.mkv")
        _generate_fixture(cls.fixture, 96)

    def _ffmpeg_children(self):
        found = smoke._ffmpeg_children(os.getpid())
        tracked = getattr(self, "_tracked_children", None)
        if tracked is not None:
            tracked.update(pid for pid, _state, _cmd in found)
        return found

    def test_disconnect_cancel_cleans_single_flight_worker_and_stats(self):
        root = tempfile.mkdtemp(prefix="se-http-run-", dir=self.tmp)
        hls_dir = os.path.join(root, "hls")
        os.makedirs(hls_dir)
        movie = os.path.join(self.library, "Series", "lifecycle.mkv")
        if not os.path.exists(movie):
            os.link(self.fixture, movie)
        ref = smoke.ref_of(movie)
        key = _local_hash(movie)
        session = "%s:0" % key
        out_dir = os.path.join(hls_dir, key + "_0")
        log_path = os.path.join(root, "external.log")
        ffmpeg_wrap = smoke._wrap_binary(
            os.path.join(root, "ffmpeg-wrap"), REAL_FFMPEG,
            log_path, FFMPEG_TAG)
        ffprobe_wrap = smoke._wrap_binary(
            os.path.join(root, "ffprobe-wrap"), REAL_FFPROBE,
            log_path, FFPROBE_TAG)

        patches = [
            mock.patch.dict(os.environ, {
                "LIVEPLAY_STATE_ENGINE": "1",
                "FFMPEG_BIN": ffmpeg_wrap,
                "FFPROBE_BIN": ffprobe_wrap,
            }),
            mock.patch.object(stream_mod, "HLS_VIDEO_MODE", "force"),
            mock.patch.object(stream_mod, "TRANSCODE_PRESET", "medium"),
            mock.patch.object(stream_mod, "HLS_THROTTLE", True),
            mock.patch.object(stream_mod, "HLS_THROTTLE_AHEAD", 1),
            mock.patch.object(stream_mod, "HLS_THROTTLE_RESUME", 0),
            mock.patch.object(stream_mod, "HLS_WARM", False),
            mock.patch.object(stream_mod, "SEGMENT_WAIT_TIMEOUT", 6.0),
            mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.05),
            mock.patch.object(main, "LIBRARY_ROOT", self.library),
            mock.patch.object(main, "PLAYER_TOKEN", ""),
            mock.patch.object(main, "RPC", None),
        ]
        for patcher in patches:
            patcher.start()
        with mock.patch("socket.getfqdn", return_value="localhost"):
            httpd = main.Server(("127.0.0.1", 0), main.Handler)
        self.port = httpd.server_address[1]
        engine = stream_mod.StreamEngine(
            None, hls_dir, hls_dir, "http://127.0.0.1:%d" % self.port)
        main_patch = mock.patch.object(main, "ENGINE", engine)
        main_patch.start()
        patches.append(main_patch)
        adapter = engine._state_engine_adapter
        child_pids = set()
        self._tracked_children = child_pids
        http_thread = threading.Thread(
            target=httpd.serve_forever, daemon=True)
        http_thread.start()
        waiters = []
        raw_sock = None
        try:
            self.assertIsNotNone(adapter, "flag 1 did not attach the adapter")
            self.assertEqual(adapter.stats(), ZERO_STATS)
            self.assertEqual(adapter.resource_counts(), ZERO_RESOURCES)

            def ffmpeg_children():
                found = self._ffmpeg_children()
                child_pids.update(item[0] for item in found)
                return found

            # ANTES: nothing running yet.
            self.assertEqual(ffmpeg_children(), [])
            self.assertEqual(adapter.stats(), ZERO_STATS)
            self.assertEqual(adapter.resource_counts(), ZERO_RESOURCES)

            status, _headers, raw = self.request(
                "GET", "/hls/local/%s/master.m3u8" % ref)
            self.assertEqual(status, 200, raw[:200])
            status, _headers, body = self._wait_segment_ready(ref, 0)
            self.assertEqual(status, 200)
            _afmp4_body(self, body)
            paused_pid = self._wait_ffmpeg_child()[0][0]
            self._wait_paused(ref, paused_pid)
            # Pause is mapped to the chart and steady-state stats are zero;
            # only bounded emitted history remains.
            throttle_key = "throttle:" + session
            self.assertEqual(
                adapter.get_state(throttle_key)["value"], "producing.throttled")
            self.assertEqual(adapter.stats(), ZERO_STATS)
            counts = adapter.resource_counts()
            self.assertGreater(counts["emitted"], 0)
            # Only the single live throttle tracking key may be retained while
            # the session is alive; stop_session/close clear it.
            self.assertEqual(counts["sessions"], 1, counts)
            self.assertEqual(counts["session_keys"], 1, counts)
            self.assertLessEqual(counts["targets"], 1, counts)
            self.assertLessEqual(counts["results"], 1, counts)
            self.assertEqual(counts["errors"], 0, counts)
            self.assertEqual(counts["terminal"], 0, counts)
            self.assertEqual(counts["segment_locks"], 0, counts)

            # Forward restart creates a real gap behind the paused new run.
            max_before = max(self._segments_on_disk(out_dir))
            forward_target = min(max(max_before + 6, 18), 25)
            status, _headers, raw = self.request(
                "POST", "/api/local/hls/seek?ref=%s" % ref,
                data=json.dumps(
                    {"seconds": forward_target * HLS_SEGMENT_SECONDS}).encode())
            self.assertEqual(status, 200, raw)
            self.assertTrue(_wait(lambda: len(_spawn_lines(log_path)) == 2,
                                  timeout=5.0))
            self._wait_segment_ready(ref, forward_target)
            run_pid = self._wait_ffmpeg_child()[0][0]
            self._wait_paused(ref, run_pid)
            disk_now = set(self._segments_on_disk(out_dir))
            candidates = [
                index for index in range(max_before + 1, forward_target)
                if index not in disk_now
            ]
            self.assertTrue(candidates, "no missing gap segment for wait")
            missing = candidates[len(candidates) // 2]
            missing_uri = "seg%05d.m4s" % missing
            self.assertFalse(os.path.exists(os.path.join(out_dir, missing_uri)))

            # DURANTE: one raw connection (client that will disconnect) opens
            # the wait first; a second HTTP request joins the same single-flight
            # shared operation as follower.
            raw_sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
            raw_sock.sendall(
                ("GET /hls/local/%s/%s HTTP/1.1\r\n"
                 "Host: 127.0.0.1\r\nConnection: close\r\n\r\n"
                 % (ref, missing_uri)).encode("ascii"))
            self.assertTrue(_wait(
                lambda: adapter.stats()["active_keys"] >= 1
                and adapter.stats()["active_work"] >= 1, timeout=5.0),
                "raw request did not start a bridge operation: %r"
                % adapter.stats())
            outcome = {}

            def follower():
                started = time.monotonic()
                status, headers, body = self.request(
                    "GET", "/hls/local/%s/%s" % (ref, missing_uri),
                    timeout=15)
                outcome.update({
                    "status": status, "headers": headers, "body": body,
                    "elapsed": time.monotonic() - started,
                })

            thread = threading.Thread(target=follower, daemon=True)
            waiters.append(thread)
            thread.start()
            ready_key = "ready:%s:%s" % (session, missing_uri)
            self.assertTrue(_wait(lambda: _shared_followers(adapter) >= 1,
                                  timeout=5.0),
                            "second request did not join single-flight")
            during = adapter.stats()
            self.assertEqual(during["active_keys"], 1, during)
            self.assertEqual(during["active_work"], 1, during)
            self.assertGreaterEqual(during["waiters"], 1, during)
            shared = _shared_snapshot(adapter)
            self.assertEqual(list(shared), [ready_key])
            self.assertGreaterEqual(shared[ready_key], 1)
            self.assertTrue(thread.is_alive())
            self.assertTrue(_alive(run_pid))
            self.assertFalse(os.path.exists(os.path.join(out_dir, missing_uri)))

            # Client disconnect: closing one connection does not cancel the
            # shared operation while the other waiter remains (and does not
            # leave the worker orphaned once the session is cancelled).
            raw_sock.close()
            raw_sock = None
            time.sleep(0.2)
            self.assertTrue(_alive(run_pid))
            self.assertEqual(adapter.stats()["active_work"], 1)
            self.assertTrue(thread.is_alive())

            # Stop/cancel: reader session stop cancels all keys, kills ffmpeg
            # and wakes the last waiter with 503 in seconds.
            before = time.monotonic()
            status, _headers, raw = self.request(
                "DELETE", "/api/local/hls?ref=%s" % ref)
            stop_elapsed = time.monotonic() - before
            self.assertEqual(status, 204, raw)
            thread.join(8.0)
            self.assertFalse(thread.is_alive(), "waiter survived cancel stop")
            self.assertLess(stop_elapsed, 3.0)
            self.assertEqual(outcome.get("status"), 503, outcome)
            self.assertEqual(outcome["headers"].get("Retry-After"), "2")
            self.assertIn("segment not ready",
                          outcome["body"].decode("utf-8", "replace"))

            # DEPOIS: real process dead, output kept, worker/single-flight
            # maps and bridge stats all zero.
            self.assertTrue(_wait(lambda: not _alive(run_pid), timeout=5.0),
                            "ffmpeg survived session cancel")
            self.assertEqual(engine._hls, {})
            self.assertTrue(_wait(lambda: adapter.stats() == ZERO_STATS,
                                  timeout=3.0),
                            "adapter stats after stop: %r" % adapter.stats())
            counts = adapter.resource_counts()
            for name, value in counts.items():
                if name != "emitted":
                    self.assertEqual(value, 0, (name, counts))
            self.assertEqual(_shared_snapshot(adapter), {})
            self.assertEqual(adapter.get_state(throttle_key)["value"], "idle")
            emitted = adapter.emitted_events()
            self.assertFalse(any(
                event.get("type") == "SEGMENT_READY"
                and event.get("payload", {}).get("segment") == ready_key
                for event in emitted
            ), "cancelled wait emitted a late SEGMENT_READY")
            self.assertFalse(os.path.exists(os.path.join(out_dir, missing_uri)))
            self.assertTrue(os.path.isfile(os.path.join(out_dir, "index.m3u8")))
            self.assertEqual(self._ffmpeg_children(), [])
            self.assertGreaterEqual(len(child_pids), 2)
            self.assertFalse(any(
                smoke._proc_state(pid) not in ("", "Z")
                for pid in child_pids
            ), "orphan ffmpeg pid left behind: %r" % child_pids)

            # close() clears the remaining bounded emitted history.
            adapter.close()
            self.assertEqual(adapter.stats(), ZERO_STATS)
            self.assertEqual(adapter.resource_counts(), ZERO_RESOURCES)
        finally:
            if raw_sock is not None:
                try:
                    raw_sock.close()
                except OSError:
                    pass
            for thread in waiters:
                thread.join(5.0)
            try:
                self.request("DELETE", "/api/local/hls?ref=%s" % ref,
                             timeout=5)
            except OSError:
                pass
            try:
                if adapter is not None:
                    adapter.close()
            except Exception:
                pass
            try:
                for pid in child_pids:
                    if smoke._proc_state(pid) not in ("", "Z"):
                        try:
                            os.kill(pid, 9)
                        except OSError:
                            pass
            except OSError:
                pass
            httpd.shutdown()
            httpd.server_close()
            for patcher in reversed(patches):
                patcher.stop()


def _shared_followers(adapter) -> int:
    with adapter._cond:
        return sum(
            int(entry.get("followers", 0))
            for entry in adapter._shared_ops.values()
        )


def _shared_snapshot(adapter) -> dict:
    with adapter._cond:
        return {
            key: int(entry.get("followers", 0))
            for key, entry in adapter._shared_ops.items()
        }


if __name__ == "__main__":
    unittest.main(verbosity=2)
