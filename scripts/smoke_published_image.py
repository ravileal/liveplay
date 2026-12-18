#!/usr/bin/env python3
"""Smoke the PUBLISHED liveplay image (F1.4 pipeline contract).

    python3 scripts/smoke_published_image.py \
        --repo ghcr.io/ravileal/liveplay \
        --digest sha256:<64 hex> --tag v0.6.17 \
        --version 0.6.17 --contract 1 \
        --ffmpeg-dir /path/to/static/ffmpeg-dir

The hub pipeline smoke stage runs this against the image pushed by the publish stage,
pinned by its exact digest (and exact tag when given). GitHub Actions is disabled
(`.github/workflows/release.yml` is only a historical reference). The image carries no
ffmpeg on purpose: static external ffmpeg/ffprobe binaries from --ffmpeg-dir
are mounted read-only, wrapped so every call is logged on the writable /hls
mount, and passed as FFMPEG_BIN/FFPROBE_BIN.

Checks (positive + negative, with named failures `SMOKE: FAIL <check>: ...`):

* digest: `--digest` must be `sha256:<64 hex>`; `docker pull repo@digest` must
  succeed; `RepoDigests` must contain the exact `repo@digest`; when `--tag` is
  also given, `repo:tag` must resolve to the same digest;
* labels: image labels `org.opencontainers.image.version` and
  `liveplay.contract` must match `--version`/`--contract` (tag-only local mode
  uses this as the identity check instead of RepoDigests);
* health: `/api/health` 200 with `{ok:true,version,contract}` and matching
  `X-Player-Version`, `X-Player-Contract` and `Server` headers;
* thumb: `/thumb/local/<ref>` is a real JPEG from the external ffmpeg;
* HLS: master, EVENT playlist and a real segment from the container;
* throttle: real ffmpeg child reaches state `T` (SIGSTOP) with buffer ahead and
  leaves it (SIGCONT) when the next segment is requested;
* lifecycle: `DELETE /api/local/hls?ref=` kills the ffmpeg child in seconds,
  keeps the output on disk, is idempotent (204) and rejects a bad ref (400).

Nothing here tags, pushes, promotes or deploys anything.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

VERSION_RE = re.compile(r"^\d+\.\d+\.\d+(-beta\.\d+)?$")
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
JPEG_MAGIC = b"\xff\xd8\xff"
FIXTURE_SECONDS = 40


class SmokeFailure(RuntimeError):
    """A named, actionable smoke failure."""

    def __init__(self, check: str, detail: str):
        super().__init__("%s: %s" % (check, detail))
        self.check = check
        self.detail = detail


def fail(check: str, detail: str):
    raise SmokeFailure(check, detail)


def _short(text: str, limit: int = 300) -> str:
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[:limit] + "…"


def validate_health(status: int, headers: dict, raw: bytes,
                    expected_version: str, expected_contract: int) -> dict:
    """Strict health/contract gate: raise SmokeFailure('health', ...) on drift."""
    problems = []
    if status != 200:
        problems.append("HTTP %s (expected 200)" % status)
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        fail("health", "answer is not JSON: %s" % exc)
    if not isinstance(payload, dict):
        fail("health", "answer is not a JSON object: %r" % (payload,))
    if list(payload) != ["ok", "version", "contract"]:
        problems.append("keys %r (expected ['ok', 'version', 'contract'])"
                        % (list(payload),))
    if payload.get("ok") is not True:
        problems.append("ok=%r" % (payload.get("ok"),))
    if payload.get("version") != expected_version:
        problems.append("version %r != %r" % (payload.get("version"), expected_version))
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
        fail("health", "; ".join(problems))
    return payload


class Docker:
    def __init__(self, binary: str):
        self.binary = binary

    def run(self, args, timeout=120):
        try:
            return subprocess.run([self.binary, *args], capture_output=True,
                                  text=True, timeout=timeout)
        except FileNotFoundError:
            fail("docker", "docker binary not found: %s" % self.binary)
        except subprocess.TimeoutExpired:
            fail("docker-timeout", "docker %s timed out after %ss"
                 % (" ".join(args[:2]), timeout))


def resolve_image(docker: Docker, args, digest: str, tag: str) -> str:
    """Pull and confirm the exact published artifact; returns the run ref."""
    repo = (args.repo or "").strip().rstrip("/")
    if not repo:
        fail("image-ref", "--repo is empty")
    if tag and tag != "v" + args.version:
        fail("tag", "tag %r does not match version %r" % (tag, "v" + args.version))
    if tag and not re.match(r"^v\d+\.\d+\.\d+(-beta\.\d+)?$", tag):
        fail("tag", "tag %r is not an exact release tag" % tag)
    if digest and not DIGEST_RE.match(digest):
        fail("digest", "invalid digest %r (expected sha256:<64 hex>)" % digest)
    if not digest and not tag:
        fail("image-ref", "one of --digest or --tag is required")

    if digest:
        ref = "%s@%s" % (repo, digest)
        pulled = docker.run(["pull", ref], timeout=300)
        if pulled.returncode != 0:
            fail("pull", "docker pull %s failed: %s"
                 % (ref, _short(pulled.stderr or pulled.stdout)))
        inspected = docker.run(["image", "inspect", "--format",
                                "{{json .RepoDigests}}", ref])
        if inspected.returncode != 0:
            fail("digest", "could not inspect %s: %s"
                 % (ref, _short(inspected.stderr or inspected.stdout)))
        try:
            digests = json.loads(inspected.stdout.strip() or "[]")
        except ValueError:
            fail("digest", "could not parse RepoDigests: %s"
                 % _short(inspected.stdout))
        if not isinstance(digests, list) or ref not in digests:
            fail("digest", "RepoDigests %r does not contain %s" % (digests, ref))
        if tag:
            resolved = docker.run(["buildx", "imagetools", "inspect",
                                   "%s:%s" % (repo, tag), "--format",
                                   "{{.Manifest.Digest}}"], timeout=120)
            if resolved.returncode != 0:
                fail("tag-digest", "could not resolve %s:%s: %s"
                     % (repo, tag, _short(resolved.stderr or resolved.stdout)))
            actual = resolved.stdout.strip()
            if actual != digest:
                fail("tag-digest", "%s:%s resolves to %r, expected %s"
                     % (repo, tag, actual, digest))
        run_ref = ref
        inspect_ref = ref
    else:
        run_ref = "%s:%s" % (repo, tag)
        pulled = docker.run(["pull", run_ref], timeout=300)
        if pulled.returncode != 0:
            fail("pull", "docker pull %s failed: %s"
                 % (run_ref, _short(pulled.stderr or pulled.stdout)))
        inspect_ref = run_ref

    labels_raw = docker.run(["image", "inspect", "--format",
                             "{{json .Config.Labels}}", inspect_ref])
    if labels_raw.returncode != 0:
        fail("image-labels", "could not read labels of %s: %s"
             % (inspect_ref, _short(labels_raw.stderr or labels_raw.stdout)))
    try:
        labels = json.loads(labels_raw.stdout.strip() or "{}")
    except ValueError:
        fail("image-labels", "could not parse labels: %s"
             % _short(labels_raw.stdout))
    if not isinstance(labels, dict):
        labels = {}
    if labels.get("org.opencontainers.image.version") != args.version:
        fail("image-labels", "image version label %r != %r"
             % (labels.get("org.opencontainers.image.version"), args.version))
    if labels.get("liveplay.contract") != str(args.contract):
        fail("image-labels", "image contract label %r != %r"
             % (labels.get("liveplay.contract"), str(args.contract)))
    return run_ref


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


def _ref_of(path: str) -> str:
    return base64.urlsafe_b64encode(path.encode("utf-8")).decode("ascii").rstrip("=")


def _wrapper(path: str, real: str, tag: str):
    script = (
        "#!/bin/sh\n"
        "echo " + shlex.quote(tag) + ' "$*" >> /hls/external.log\n'
        "exec " + shlex.quote(real) + ' "$@"\n'
    )
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(script)
    os.chmod(path, 0o755)


def _make_fixture(ffmpeg: str, path: str):
    result = subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
         "-f", "lavfi", "-i",
         "testsrc2=size=1280x720:rate=30:duration=%d" % FIXTURE_SECONDS,
         "-f", "lavfi", "-i",
         "sine=frequency=440:duration=%d" % FIXTURE_SECONDS,
         "-map", "0:v:0", "-map", "1:a:0",
         "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
         "-c:a", "aac", path],
        capture_output=True, text=True, timeout=180,
    )
    if result.returncode != 0:
        fail("fixture", "could not generate fixture: %s"
             % _short(result.stderr or result.stdout))


def _request(port: int, method: str, path: str, timeout=30):
    req = urllib.request.Request("http://127.0.0.1:%d%s" % (port, path),
                                 method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as exc:
        try:
            return exc.code, dict(exc.headers.items()), exc.read()
        finally:
            exc.close()


_CONTAINER_PROCS = (
    "import json, os\n"
    "out = []\n"
    "for name in os.listdir('/proc'):\n"
    "    if not name.isdigit():\n"
    "        continue\n"
    "    try:\n"
    "        stat = open('/proc/' + name + '/stat').read()\n"
    "    except OSError:\n"
    "        continue\n"
    "    tail = stat[stat.rfind(')') + 2:].split()\n"
    "    if len(tail) > 1 and int(tail[1]) == 1:\n"
    "        try:\n"
    "            cmd = open('/proc/' + name + '/cmdline', 'rb').read()"
    ".replace(b'\\0', b' ').decode('utf-8', 'replace')\n"
    "        except OSError:\n"
    "            cmd = ''\n"
    "        out.append({'pid': int(name), 'state': tail[0], 'cmdline': cmd})\n"
    "print(json.dumps(out))\n"
)


def _container_children(docker: Docker, name: str):
    """Direct children of PID 1 inside the container: [{pid,state,cmdline}]."""
    result = docker.run(["exec", name, "python3", "-c", _CONTAINER_PROCS],
                        timeout=15)
    if result.returncode != 0:
        return []
    try:
        lines = [line for line in result.stdout.splitlines() if line.strip()]
        data = json.loads(lines[-1])
    except (IndexError, ValueError):
        return []
    return data if isinstance(data, list) else []


def _ffmpeg_child(docker: Docker, name: str):
    for item in _container_children(docker, name):
        if "ffmpeg" in str(item.get("cmdline", "")):
            return item
    return None


def _child_state(docker: Docker, name: str, pid: int) -> str:
    for item in _container_children(docker, name):
        if item.get("pid") == pid:
            return str(item.get("state", ""))
    return ""


def _external_calls(hls_dir: str, tag: str) -> int:
    try:
        with open(os.path.join(hls_dir, "external.log"), encoding="utf-8",
                  errors="replace") as fh:
            return fh.read().count(tag)
    except OSError:
        return 0


def _container_logs(docker: Docker, name: str) -> str:
    result = docker.run(["logs", "--tail", "40", name], timeout=15)
    return _short((result.stdout or "") + (result.stderr or ""))

def _check_container_running(docker: Docker, name: str) -> bool:
    result = docker.run(["inspect", "--format", "{{.State.Running}}", name],
                        timeout=15)
    return result.returncode == 0 and result.stdout.strip() == "true"


def run_smoke(docker: Docker, args, digest: str, tag: str) -> str:
    image_ref = resolve_image(docker, args, digest, tag)

    ffmpeg_dir = os.path.abspath(args.ffmpeg_dir)
    ffmpeg = os.path.join(ffmpeg_dir, "ffmpeg")
    ffprobe = os.path.join(ffmpeg_dir, "ffprobe")
    if not (os.path.isfile(ffmpeg) and os.access(ffmpeg, os.X_OK)
            and os.path.isfile(ffprobe) and os.access(ffprobe, os.X_OK)):
        fail("tools", "--ffmpeg-dir %s must contain executable ffmpeg and ffprobe"
             % ffmpeg_dir)

    root = tempfile.mkdtemp(prefix="liveplay-image-smoke-")
    name = "liveplay-smoke-%d" % os.getpid()
    started = False
    try:
        os.chmod(root, 0o755)
        library = os.path.join(root, "library")
        series = os.path.join(library, "Series")
        hls_dir = os.path.join(root, "hls")
        downloads = os.path.join(root, "downloads")
        wrappers = os.path.join(root, "wrappers")
        for path in (series, hls_dir, downloads, wrappers):
            os.makedirs(path, exist_ok=True)
        os.chmod(hls_dir, 0o777)
        os.chmod(downloads, 0o777)
        os.chmod(library, 0o755)
        os.chmod(series, 0o755)

        movie = os.path.join(series, "Episode 01.mkv")
        _make_fixture(ffmpeg, movie)
        os.chmod(movie, 0o644)
        _wrapper(os.path.join(wrappers, "ffmpeg"), "/opt/real-tools/ffmpeg",
                 "external-ffmpeg")
        _wrapper(os.path.join(wrappers, "ffprobe"), "/opt/real-tools/ffprobe",
                 "external-ffprobe")

        port = _free_port()
        container_ref = "/library/Series/Episode 01.mkv"
        ref = _ref_of(container_ref)
        run_args = [
            "run", "-d", "--name", name,
            "-p", "127.0.0.1:%d:8080" % port,
            "-v", "%s:/opt/real-tools:ro" % ffmpeg_dir,
            "-v", "%s:/opt/smoke-tools:ro" % wrappers,
            "-v", "%s:/library:ro" % library,
            "-v", "%s:/hls" % hls_dir,
            "-v", "%s:/downloads" % downloads,
            "-e", "FFMPEG_BIN=/opt/smoke-tools/ffmpeg",
            "-e", "FFPROBE_BIN=/opt/smoke-tools/ffprobe",
            "-e", "HLS_DIR=/hls",
            "-e", "LIBRARY_ROOT=/library",
            "-e", "DOWNLOAD_DIR=/downloads",
            "-e", "TRANSMISSION_URL=http://127.0.0.1:1/transmission/rpc",
            "-e", "HLS_VIDEO_TRANSCODE=force",
            "-e", "HLS_TRANSCODE_PRESET=slow",
            "-e", "HLS_THROTTLE=1",
            "-e", "HLS_THROTTLE_AHEAD=3",
            "-e", "HLS_THROTTLE_RESUME=0",
            "-e", "HLS_WARM=0",
            "-e", "SUB_TRANSLATE=off",
            "-e", "TRANSLATOR_MODE=http",
            image_ref,
        ]
        run = docker.run(run_args, timeout=120)
        if run.returncode != 0:
            fail("container-run", "docker run failed: %s"
                 % _short(run.stderr or run.stdout))
        started = True

        def health_ready():
            try:
                status, _headers, _raw = _request(port, "GET", "/api/health",
                                                  timeout=3)
                return status == 200
            except OSError:
                return False

        if not _wait(health_ready, timeout=30.0):
            logs = _container_logs(docker, name)
            fail("health", "published image did not answer /api/health in 30s "
                 "(running=%s): %s"
                 % (_check_container_running(docker, name), logs))

        status, headers, raw = _request(port, "GET", "/api/health", timeout=10)
        validate_health(status, headers, raw, args.version, args.contract)

        # Thumbnail: real JPEG from the external ffmpeg mounted in the image.
        before = _external_calls(hls_dir, "external-ffmpeg")
        status, headers, body = _request(
            port, "GET", "/thumb/local/%s?t=2&w=160" % ref)
        if status != 200:
            fail("thumb", "HTTP %s (expected 200)" % status)
        if headers.get("Content-Type") != "image/jpeg":
            fail("thumb", "Content-Type %r (expected image/jpeg)"
                 % headers.get("Content-Type"))
        if "max-age=86400" not in headers.get("Cache-Control", ""):
            fail("thumb", "Cache-Control %r missing max-age=86400"
                 % headers.get("Cache-Control"))
        if not (body.startswith(JPEG_MAGIC) and body.endswith(b"\xff\xd9")):
            fail("thumb", "answer is not a complete JPEG (%d bytes)" % len(body))
        status, _headers, raw = _request(
            port, "GET", "/thumb/local/%s?t=abc" % ref)
        if status != 400 or json.loads(raw).get("error") != "invalid t":
            fail("thumb", "invalid t answered HTTP %s %r" % (status, raw[:120]))
        if _external_calls(hls_dir, "external-ffmpeg") <= before:
            fail("thumb", "external ffmpeg was not invoked for the thumbnail")

        # HLS: master -> EVENT playlist with >=2 segments -> real segment.
        before_calls = _external_calls(hls_dir, "external-ffmpeg")
        status, headers, body = _request(
            port, "GET", "/hls/local/%s/master.m3u8" % ref)
        if status != 200:
            fail("hls", "master HTTP %s (expected 200)" % status)
        if headers.get("Content-Type") != "application/vnd.apple.mpegurl":
            fail("hls", "master Content-Type %r" % headers.get("Content-Type"))
        if b"index.m3u8" not in body:
            fail("hls", "master playlist does not reference index.m3u8")

        def playlist_with_two_segments():
            status, _headers, raw = _request(
                port, "GET", "/hls/local/%s/index.m3u8" % ref, timeout=10)
            if status != 200:
                return None
            text = raw.decode("utf-8", "replace")
            segments = [line for line in text.splitlines()
                        if line and not line.startswith("#")]
            return segments if len(segments) >= 2 else None

        segments = _wait(playlist_with_two_segments, timeout=20.0)
        if not segments:
            fail("hls", "no playlist with two segments: %s"
                 % _container_logs(docker, name))
        status, headers, seg_body = _request(
            port, "GET", "/hls/local/%s/%s" % (ref, segments[0]), timeout=20)
        if status != 200 or len(seg_body) <= 1000:
            fail("hls", "first segment HTTP %s, %d bytes"
                 % (status, len(seg_body)))
        if headers.get("Content-Type") != "video/mp4":
            fail("hls", "segment Content-Type %r" % headers.get("Content-Type"))

        child = _wait(lambda: _ffmpeg_child(docker, name), timeout=5.0)
        if not child:
            fail("hls", "no ffmpeg child inside the container")
        ffmpeg_pid = int(child["pid"])

        # Throttle: real SIGSTOP (state T), then SIGCONT on demand (S/R).
        def paused_after_poll():
            _request(port, "GET", "/hls/local/%s/index.m3u8" % ref, timeout=10)
            return _child_state(docker, name, ffmpeg_pid) == "T"

        if not _wait(paused_after_poll, timeout=15.0, interval=0.15):
            fail("throttle", "ffmpeg pid %d did not reach state T (state %r): %s"
                 % (ffmpeg_pid, _child_state(docker, name, ffmpeg_pid),
                    _container_logs(docker, name)))
        _status, _headers, playlist_raw = _request(
            port, "GET", "/hls/local/%s/index.m3u8" % ref, timeout=10)
        paused_segments = [line for line in
                           playlist_raw.decode("utf-8", "replace").splitlines()
                           if line and not line.startswith("#")]
        if len(paused_segments) < 4:
            fail("throttle", "expected >=4 produced segments while paused, got %d"
                 % len(paused_segments))
        next_name = "seg%05d.m4s" % len(paused_segments)
        status, _headers, next_body = _request(
            port, "GET", "/hls/local/%s/%s" % (ref, next_name), timeout=25)
        if status != 200 or len(next_body) <= 1000:
            fail("throttle", "resumed segment HTTP %s, %d bytes"
                 % (status, len(next_body)))
        if not _wait(lambda: _child_state(docker, name, ffmpeg_pid) in ("S", "R"),
                     timeout=10.0):
            fail("throttle", "ffmpeg pid %d did not leave state T after demand "
                 "(state %r)" % (ffmpeg_pid,
                                 _child_state(docker, name, ffmpeg_pid)))

        # Lifecycle: stop kills ffmpeg in seconds and keeps the cached output.
        started_stop = time.monotonic()
        status, _headers, raw = _request(
            port, "DELETE", "/api/local/hls?ref=%s" % ref, timeout=15)
        elapsed = time.monotonic() - started_stop
        if status != 204 or raw != b"":
            fail("lifecycle", "DELETE stop answered HTTP %s %r" % (status, raw[:120]))
        if elapsed >= 3.0:
            fail("lifecycle", "stop took %.2fs (expected <3s)" % elapsed)
        if not _wait(lambda: _child_state(docker, name, ffmpeg_pid) == "",
                     timeout=5.0):
            fail("lifecycle", "ffmpeg pid %d survived stop (state %r)"
                 % (ffmpeg_pid, _child_state(docker, name, ffmpeg_pid)))
        hls_dirs = [entry for entry in os.listdir(hls_dir)
                    if entry.endswith("_0")
                    and os.path.isdir(os.path.join(hls_dir, entry))]
        if not hls_dirs or not any(
                os.path.isfile(os.path.join(hls_dir, entry, "index.m3u8"))
                for entry in hls_dirs):
            fail("lifecycle", "stop removed the HLS output directory/playlist")
        status, _headers, _raw = _request(
            port, "DELETE", "/api/local/hls?ref=%s" % ref, timeout=10)
        if status != 204:
            fail("lifecycle", "idempotent stop answered HTTP %s" % status)
        status, _headers, raw = _request(
            port, "DELETE", "/api/local/hls?ref=zzzzzzzz", timeout=10)
        if status != 400 or json.loads(raw).get("error") != "invalid ref":
            fail("lifecycle", "bad ref answered HTTP %s %r" % (status, raw[:120]))
        if _external_calls(hls_dir, "external-ffmpeg") <= before_calls:
            fail("hls", "external ffmpeg was not invoked for HLS")

        print("SMOKE: PASS version=%s contract=%d image=%s "
              "checks=health,thumb,hls,throttle,lifecycle"
              % (args.version, args.contract, image_ref))
        return image_ref
    finally:
        if started:
            try:
                docker.run(["rm", "-f", name], timeout=60)
            except SmokeFailure:
                pass
        shutil.rmtree(root, ignore_errors=True)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Smoke a published liveplay image by exact digest/tag")
    parser.add_argument("--repo", required=True,
                        help="image repository, e.g. ghcr.io/ravileal/liveplay")
    parser.add_argument("--digest", default="",
                        help="exact OCI digest sha256:<64 hex> to pull and verify")
    parser.add_argument("--tag", default="",
                        help="exact release tag v<version> (required with "
                             "--digest to verify tag->digest, or alone for a "
                             "local image identity check via labels)")
    parser.add_argument("--version", required=True)
    parser.add_argument("--contract", required=True)
    parser.add_argument("--ffmpeg-dir", required=True,
                        help="directory with static external ffmpeg and ffprobe")
    parser.add_argument("--docker", default=os.environ.get("DOCKER_BIN", "docker"))
    args = parser.parse_args(argv)

    try:
        if not VERSION_RE.match(args.version or ""):
            fail("version", "invalid release version %r" % args.version)
        try:
            args.contract = int(args.contract)
        except (TypeError, ValueError):
            fail("contract", "contract %r is not an integer" % args.contract)
        if args.contract < 1:
            fail("contract", "contract %r must be >= 1" % args.contract)
        docker = Docker(args.docker)
        run_smoke(docker, args, (args.digest or "").strip(),
                  (args.tag or "").strip())
        return 0
    except SmokeFailure as exc:
        sys.stderr.write("SMOKE: FAIL %s: %s\n" % (exc.check, exc.detail))
        return 1


if __name__ == "__main__":
    sys.exit(main())
