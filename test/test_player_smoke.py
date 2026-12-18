#!/usr/bin/env python3
"""Player smoke test with an EXTERNAL ffmpeg/ffprobe (F1.4 contract).

    pytest test/test_player_smoke.py -q
    bash test/smoke-player.sh            # same run as a standalone smoke entrypoint

The focused unit files prove each piece in isolation (with fakes or a direct
handler). This smoke test boots the real HTTP server as a subprocess with
FFMPEG_BIN/FFPROBE_BIN pointing at wrappers that log every call and exec the
system binaries, then drives the real routes over a socket:

* `/api/health`: body and headers (`X-Player-Version`, `X-Player-Contract`,
  `Server`) match `VERSION`/`CONTRACT`; a wrong/divergent answer is rejected,
  including a real server booted with a bad contract file and wrong version;
* `/thumb/local/<ref>`: a real JPEG from the external ffmpeg, width honored;
* `/hls/local/<ref>/…`: master, EVENT playlist, init and a real segment;
* lifecycle: the ffmpeg child is frozen (throttle), resumed on demand, then
  `DELETE /api/local/hls?ref=` kills it in seconds and keeps the output;
* throttle: with `HLS_THROTTLE_AHEAD=1` the real ffmpeg child reaches state `T`
  (SIGSTOP) and leaves it (SIGCONT) when the next segment is requested.

Nothing here talks to a registry, tags an image or publishes a release.
"""

from __future__ import annotations

import base64
import json
import os
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
APP = os.path.join(ROOT, "app")
sys.path.insert(0, APP)

os.environ.setdefault("SUB_TRANSLATE", "off")
os.environ.setdefault("TRANSLATOR_MODE", "http")

with open(os.path.join(ROOT, "VERSION"), encoding="utf-8") as _fh:
    VERSION = _fh.read().strip()
with open(os.path.join(ROOT, "CONTRACT"), encoding="utf-8") as _fh:
    CONTRACT = int(_fh.read().strip())

REAL_FFMPEG = os.environ.get("FFMPEG_BIN") or shutil.which("ffmpeg")
REAL_FFPROBE = os.environ.get("FFPROBE_BIN") or shutil.which("ffprobe")
JPEG_MAGIC = b"\xff\xd8\xff"
FIXTURE_SECONDS = 40


def ref_of(path: str) -> str:
    return base64.urlsafe_b64encode(path.encode("utf-8")).decode("ascii").rstrip("=")


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _wait(predicate, timeout=30.0, interval=0.05):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(interval)
    return None


def _wrap_binary(path: str, real: str, log_path: str, tag: str) -> str:
    script = (
        "#!/bin/sh\n"
        "echo " + shlex.quote(tag) + ' "$*" >> ' + shlex.quote(log_path) + "\n"
        "exec " + shlex.quote(real) + ' "$@"\n'
    )
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(script)
    os.chmod(path, 0o755)
    return path


def _proc_state(pid: int) -> str:
    try:
        with open("/proc/%d/stat" % pid, encoding="utf-8") as fh:
            stat = fh.read()
    except OSError:
        return ""
    tail = stat[stat.rfind(")") + 2:].split()
    return tail[0] if tail else ""


def _proc_ppid(pid: int) -> int:
    try:
        with open("/proc/%d/stat" % pid, encoding="utf-8") as fh:
            stat = fh.read()
    except OSError:
        return -1
    tail = stat[stat.rfind(")") + 2:].split()
    return int(tail[1]) if len(tail) > 1 else -1


def _proc_cmdline(pid: int) -> str:
    try:
        with open("/proc/%d/cmdline" % pid, "rb") as fh:
            return fh.read().replace(b"\0", b" ").decode("utf-8", "replace")
    except OSError:
        return ""


def _children(pid: int):
    """Direct children of *pid* as [(pid, state, cmdline)]."""
    found = []
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        child = int(entry)
        if _proc_ppid(child) != pid:
            continue
        state = _proc_state(child)
        if state in ("", "Z"):
            continue
        found.append((child, state, _proc_cmdline(child)))
    return found


def _ffmpeg_children(pid: int):
    return [item for item in _children(pid) if "ffmpeg" in item[2]]


def _alive(pid: int) -> bool:
    state = _proc_state(pid)
    return bool(state) and state != "Z"


def validate_health(status: int, headers: dict, raw: bytes,
                    expected_version: str = VERSION,
                    expected_contract: int = CONTRACT) -> dict:
    """Strict health/contract gate: raise AssertionError on any divergence."""
    problems = []
    if status != 200:
        problems.append("HTTP %s (expected 200)" % status)
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise AssertionError("health is not JSON: %s" % exc)
    if not isinstance(payload, dict):
        raise AssertionError("health is not a JSON object: %r" % (payload,))
    if list(payload) != ["ok", "version", "contract"]:
        problems.append("keys %r (expected ['ok', 'version', 'contract'])" % (list(payload),))
    if payload.get("ok") is not True:
        problems.append("ok=%r" % (payload.get("ok"),))
    version = payload.get("version")
    if version != expected_version:
        problems.append("version %r != %r" % (version, expected_version))
    contract = payload.get("contract")
    if isinstance(contract, bool) or not isinstance(contract, int):
        problems.append("contract %r is not an int" % (contract,))
    elif contract != expected_contract:
        problems.append("contract %r != %r" % (contract, expected_contract))
    lower = {str(k).lower(): str(v) for k, v in headers.items()}
    if lower.get("x-player-version") != expected_version:
        problems.append("X-Player-Version %r != %r"
                        % (lower.get("x-player-version"), expected_version))
    if lower.get("x-player-contract") != str(expected_contract):
        problems.append("X-Player-Contract %r != %r"
                        % (lower.get("x-player-contract"), expected_contract))
    server = lower.get("server", "")
    if server.split(" ", 1)[0] != "torrent-play-poc/" + expected_version:
        problems.append("Server %r != %r"
                        % (server, "torrent-play-poc/" + expected_version))
    if problems:
        raise AssertionError("health/contract rejected: " + "; ".join(problems))
    return payload


class _Server:
    """Real app/main.py subprocess with external binaries, cleaned up safely."""

    def __init__(self, root: str, env_extra: dict | None = None):
        self.root = root
        self.port = _free_port()
        self.log_path = os.path.join(root, "server-%d.log" % self.port)
        env = os.environ.copy()
        for name in ("PLAYER_VERSION", "PLAYER_VERSION_FILE",
                     "PLAYER_CONTRACT_FILE", "PLAYER_TOKEN"):
            env.pop(name, None)
        env.update({
            "LISTEN_PORT": str(self.port),
            "WEB_DIR": os.path.join(ROOT, "web"),
            "PLAYER_UI_DIR": os.path.join(ROOT, "packages", "player-ui", "dist"),
            "DOWNLOAD_DIR": os.path.join(root, "downloads"),
            "HLS_DIR": os.path.join(root, "hls"),
            "LIBRARY_ROOT": os.path.join(root, "library"),
            "SELF_URL": "http://127.0.0.1:%d" % self.port,
            "TRANSMISSION_URL": "http://127.0.0.1:1/transmission/rpc",
            "HLS_WARM": "0",
            "SUB_TRANSLATE": "off",
            "TRANSLATOR_MODE": "http",
        })
        env.update(env_extra or {})
        self.env = env
        self.proc = None
        self._log = None

    def start(self):
        self._log = open(self.log_path, "wb")
        self.proc = subprocess.Popen(
            [sys.executable, os.path.join(APP, "main.py")],
            cwd=ROOT, env=self.env, stdout=self._log,
            stderr=subprocess.STDOUT, start_new_session=True,
        )
        ready = _wait(self._health_probe, timeout=15.0, interval=0.05)
        if not ready:
            log = self.log_text()
            self.stop()
            raise AssertionError("server did not answer /api/health:\n%s" % log)
        return self

    def _health_probe(self):
        try:
            status, _headers, _body = self.request("GET", "/api/health", timeout=2)
            return status == 200
        except OSError:
            return False

    def request(self, method: str, path: str, headers=None, data=None, timeout=30):
        req = urllib.request.Request("http://127.0.0.1:%d%s" % (self.port, path),
                                     method=method, headers=dict(headers or {}),
                                     data=data)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, dict(resp.headers.items()), resp.read()
        except urllib.error.HTTPError as exc:
            try:
                return exc.code, dict(exc.headers.items()), exc.read()
            finally:
                exc.close()

    def get_health(self):
        return self.request("GET", "/api/health", timeout=10)

    def log_text(self) -> str:
        try:
            with open(self.log_path, encoding="utf-8", errors="replace") as fh:
                return fh.read()
        except OSError:
            return ""

    def stop(self):
        if self.proc is not None:
            descendants = []
            for child, _state, _cmd in _children(self.proc.pid):
                descendants.append(child)
            for child in descendants:
                try:
                    os.kill(child, signal.SIGKILL)
                except OSError:
                    pass
            if self.proc.poll() is None:
                try:
                    os.killpg(self.proc.pid, signal.SIGTERM)
                except OSError:
                    pass
                try:
                    self.proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(self.proc.pid, signal.SIGKILL)
                    except OSError:
                        pass
                    self.proc.wait(timeout=5)
        if self._log is not None:
            self._log.close()
            self._log = None


@unittest.skipUnless(REAL_FFMPEG and REAL_FFPROBE,
                     "external ffmpeg/ffprobe are required for the player smoke")
class PlayerSmokeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="player-smoke-")
        cls.addClassCleanup(shutil.rmtree, cls.tmp, True)
        os.makedirs(os.path.join(cls.tmp, "library", "Series"))
        cls.fixture = os.path.join(cls.tmp, "fixture.mkv")
        subprocess.run(
            [REAL_FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-f", "lavfi", "-i",
             "testsrc2=size=1280x720:rate=30:duration=%d" % FIXTURE_SECONDS,
             "-f", "lavfi", "-i", "sine=frequency=440:duration=%d" % FIXTURE_SECONDS,
             "-map", "0:v:0", "-map", "1:a:0",
             "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
             "-c:a", "aac", cls.fixture],
            check=True, capture_output=True, timeout=120,
        )
        cls.movie = os.path.join(cls.tmp, "library", "Series", "Episode 01.mkv")
        os.link(cls.fixture, cls.movie)
        cls.outside = os.path.join(cls.tmp, "outside.mkv")
        os.link(cls.fixture, cls.outside)

        cls.ffmpeg_log = os.path.join(cls.tmp, "external.log")
        cls.ffmpeg_wrap = _wrap_binary(
            os.path.join(cls.tmp, "ffmpeg-wrap"), REAL_FFMPEG,
            cls.ffmpeg_log, "external-ffmpeg")
        cls.ffprobe_wrap = _wrap_binary(
            os.path.join(cls.tmp, "ffprobe-wrap"), REAL_FFPROBE,
            cls.ffmpeg_log, "external-ffprobe")

        cls.server = _Server(cls.tmp, {
            "FFMPEG_BIN": cls.ffmpeg_wrap,
            "FFPROBE_BIN": cls.ffprobe_wrap,
            "HLS_VIDEO_TRANSCODE": "force",
            "HLS_TRANSCODE_PRESET": "slow",
            "HLS_THROTTLE": "1",
            "HLS_THROTTLE_AHEAD": "3",
            "HLS_THROTTLE_RESUME": "0",
        }).start()
        cls.addClassCleanup(cls.server.stop)

    # Health/contract gates are independent; the stateful HLS session
    # (throttle -> resume -> stop) lives in one test so before/during/after
    # are measured on the same process and output directory.
    def test_health_body_and_headers_match_release(self):
        status, headers, raw = self.server.get_health()

        payload = validate_health(status, headers, raw)

        self.assertEqual(payload["version"], VERSION)
        self.assertEqual(payload["contract"], CONTRACT)

    def test_health_validator_rejects_contract_and_version_drift(self):
        status, headers, raw = self.server.get_health()
        payload = json.loads(raw)
        # Negative offline cases: each must raise, not pass silently.
        bad = dict(payload, contract=payload["contract"] + 1)
        with self.assertRaisesRegex(AssertionError, "contract"):
            validate_health(200, headers, json.dumps(bad).encode())
        bad_headers = dict(headers)
        bad_headers["X-Player-Contract"] = str(CONTRACT + 1)
        with self.assertRaisesRegex(AssertionError, "X-Player-Contract"):
            validate_health(status, bad_headers, raw)
        with self.assertRaisesRegex(AssertionError, "version"):
            validate_health(status, headers, raw, expected_version="0.0.0")
        missing = {"ok": True, "version": VERSION}
        with self.assertRaisesRegex(AssertionError, "contract"):
            validate_health(200, headers, json.dumps(missing).encode())

    def test_wrong_contract_and_version_health_is_rejected_live(self):
        bad_contract = os.path.join(self.tmp, "bad.contract")
        with open(bad_contract, "w", encoding="utf-8") as fh:
            fh.write("not-a-number\n")
        bad = _Server(self.tmp, {
            "PLAYER_VERSION": "0.0.0-wrong",
            "PLAYER_CONTRACT_FILE": bad_contract,
            "FFMPEG_BIN": self.ffmpeg_wrap,
            "FFPROBE_BIN": self.ffprobe_wrap,
        }).start()
        self.addCleanup(bad.stop)

        status, headers, raw = bad.get_health()
        payload = json.loads(raw)

        self.assertEqual(status, 200)  # liveness degrades, never crashes
        self.assertIs(payload["ok"], True)
        self.assertEqual(payload["version"], "0.0.0-wrong")
        self.assertEqual(payload["contract"], 0)
        lower = {k.lower(): v for k, v in headers.items()}
        self.assertEqual(lower["x-player-version"], "0.0.0-wrong")
        self.assertEqual(lower["x-player-contract"], "0")
        with self.assertRaisesRegex(AssertionError, "version.*contract"):
            validate_health(status, headers, raw)

    def _external_calls(self, tag: str) -> int:
        try:
            with open(self.ffmpeg_log, encoding="utf-8", errors="replace") as fh:
                return fh.read().count(tag)
        except OSError:
            return 0

    def test_thumbnail_is_a_real_jpeg_from_external_ffmpeg(self):
        ref = ref_of(self.movie)
        before = self._external_calls("external-ffmpeg")
        status, headers, body = self.server.request(
            "GET", "/thumb/local/%s?t=2&w=160" % ref)

        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "image/jpeg")
        self.assertIn("max-age=86400", headers.get("Cache-Control", ""))
        self.assertTrue(body.startswith(JPEG_MAGIC))
        self.assertTrue(body.endswith(b"\xff\xd9"))
        # Negative: invalid t is rejected before ffmpeg; outside library is 403.
        status, _headers, raw = self.server.request(
            "GET", "/thumb/local/%s?t=abc" % ref)
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(raw)["error"], "invalid t")
        status, _headers, raw = self.server.request(
            "GET", "/thumb/local/%s?t=2" % ref_of(self.outside))
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(raw)["error"], "outside_library")
        self.assertGreater(self._external_calls("external-ffmpeg"), before,
                           "thumbnail did not call the external ffmpeg")

    def test_hls_throttle_lifecycle_with_external_ffmpeg(self):
        ref = ref_of(self.movie)
        before_calls = self._external_calls("external-ffmpeg")
        status, headers, body = self.server.request(
            "GET", "/hls/local/%s/master.m3u8" % ref)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "application/vnd.apple.mpegurl")
        self.assertIn(b"index.m3u8", body)

        def playlist_with_two_segments():
            status, _headers, raw = self.server.request(
                "GET", "/hls/local/%s/index.m3u8" % ref, timeout=10)
            if status != 200:
                return None
            text = raw.decode("utf-8", "replace")
            segments = [line for line in text.splitlines()
                        if line and not line.startswith("#")]
            return (text, segments) if len(segments) >= 2 else None

        ready = _wait(playlist_with_two_segments, timeout=20.0)
        if ready is None:
            self.fail("no HLS playlist with two segments; server log:\n%s"
                      % self.server.log_text())
        _text, segments = ready
        self.assertTrue(segments[0].endswith(".m4s"))
        status, headers, seg_body = self.server.request(
            "GET", "/hls/local/%s/%s" % (ref, segments[0]), timeout=20)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "video/mp4")
        self.assertGreater(len(seg_body), 1000)

        ffmpeg = _wait(lambda: _ffmpeg_children(self.server.proc.pid), timeout=3.0)
        self.assertTrue(ffmpeg, "external ffmpeg child not found")
        ffmpeg_pid = ffmpeg[0][0]

        # DURANTE: with seg0 requested, once the produced buffer is AHEAD=3
        # segments ahead of it the real ffmpeg child must be frozen (SIGSTOP).
        def paused_after_poll():
            self.server.request("GET", "/hls/local/%s/index.m3u8" % ref, timeout=10)
            return _proc_state(ffmpeg_pid) == "T"

        paused = _wait(paused_after_poll, timeout=15.0, interval=0.1)
        if not paused:
            self.fail("throttle did not SIGSTOP ffmpeg (state %s); log:\n%s"
                      % (_proc_state(ffmpeg_pid), self.server.log_text()))
        self.assertTrue(_alive(ffmpeg_pid), "paused ffmpeg must still be alive")
        _status, _headers, playlist_raw = self.server.request(
            "GET", "/hls/local/%s/index.m3u8" % ref, timeout=10)
        paused_segments = [line for line in playlist_raw.decode("utf-8", "replace").splitlines()
                           if line and not line.startswith("#")]
        self.assertGreaterEqual(len(paused_segments), 4)

        # Demand for the next unproduced segment resumes (SIGCONT) it and answers.
        next_name = "seg%05d.m4s" % len(paused_segments)
        status, _headers, next_body = self.server.request(
            "GET", "/hls/local/%s/%s" % (ref, next_name), timeout=20)
        self.assertEqual(status, 200)
        self.assertGreater(len(next_body), 1000)
        resumed = _wait(lambda: _proc_state(ffmpeg_pid) in ("S", "R"), timeout=5.0)
        self.assertTrue(resumed, "throttle did not SIGCONT ffmpeg (state %s)"
                        % _proc_state(ffmpeg_pid))
        self.assertTrue(_alive(ffmpeg_pid), "resumed ffmpeg must stay alive")

        # DEPOIS: closing the player stops it in seconds, keeping the output.
        before = time.monotonic()
        status, headers, raw = self.server.request(
            "DELETE", "/api/local/hls?ref=%s" % ref, timeout=15)
        elapsed = time.monotonic() - before
        self.assertEqual(status, 204)
        self.assertEqual(raw, b"")
        self.assertLess(elapsed, 3.0, "stop must land in seconds")
        self.assertFalse(_alive(ffmpeg_pid), "ffmpeg survived DELETE stop")
        hls_dirs = [name for name in os.listdir(os.path.join(self.tmp, "hls"))
                    if name.endswith("_0")]
        self.assertTrue(hls_dirs, "HLS output directory disappeared on stop")
        self.assertTrue(any(
            os.path.isfile(os.path.join(self.tmp, "hls", name, "index.m3u8"))
            for name in hls_dirs), "stop purged the playlist (should keep output)")
        # Idempotent stop and bad ref negative.
        status, _headers, _raw = self.server.request(
            "DELETE", "/api/local/hls?ref=%s" % ref, timeout=10)
        self.assertEqual(status, 204)
        status, _headers, raw = self.server.request(
            "DELETE", "/api/local/hls?ref=zzzzzzzz", timeout=10)
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(raw)["error"], "invalid ref")
        self.assertGreater(self._external_calls("external-ffmpeg"), before_calls,
                           "HLS did not call the external ffmpeg")


if __name__ == "__main__":
    unittest.main(verbosity=2)
