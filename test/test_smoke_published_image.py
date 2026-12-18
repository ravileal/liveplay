#!/usr/bin/env python3
"""Negative and named-failure tests for the published-image smoke script.

    pytest test/test_smoke_published_image.py -q

`scripts/smoke_published_image.py` must reject a wrong/missing digest, a tag
that does not match the release/version, a failed pull, an unconfirmed
RepoDigests pin, labels from another release, and a tag that resolves to a
different digest — always with a named `SMOKE: FAIL <check>` line and never by
silently falling through to `docker run`. A fake `docker` executable records
the exact command trace, so "stopped before running the image" is measured,
not assumed. The health/contract validator is also checked positive/negative.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SCRIPT = os.path.join(ROOT, "scripts", "smoke_published_image.py")

DIGEST_A = "sha256:" + "a" * 64
DIGEST_B = "sha256:" + "b" * 64
REPO = "ghcr.io/ravileal/liveplay"
VERSION = "0.6.17"
CONTRACT = "1"


def _load_script():
    spec = importlib.util.spec_from_file_location("smoke_published_image", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


FAKE_DOCKER = """#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
case "$1" in
  pull)
    if [ "${FAKE_PULL_RC:-0}" != "0" ]; then
      echo "pull denied by fake registry" >&2
      exit "$FAKE_PULL_RC"
    fi
    echo "pulled"
    exit 0
    ;;
  image)
    case "$4" in
      *RepoDigests*) printf '%s\\n' "${FAKE_REPO_DIGESTS:-[]}" ;;
      *Labels*) printf '%s\\n' "${FAKE_LABELS:-{}}" ;;
      *) echo "unexpected inspect format: $4" >&2; exit 2 ;;
    esac
    exit 0
    ;;
  buildx)
    printf '%s\\n' "${FAKE_TAG_DIGEST:-}"
    exit "${FAKE_BUILDX_RC:-0}"
    ;;
  *)
    echo "unexpected docker call: $*" >&2
    exit 99
    ;;
esac
"""


class SmokePublishedImageNegativeTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="smoke-image-test-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.fake_log = os.path.join(self.dir, "docker.log")
        self.fake_docker = os.path.join(self.dir, "docker")
        with open(self.fake_docker, "w", encoding="utf-8") as fh:
            fh.write(FAKE_DOCKER)
        os.chmod(self.fake_docker, 0o755)
        self.tools = os.path.join(self.dir, "tools")
        os.makedirs(self.tools)
        # The script only checks the external tool files after image identity,
        # so the early-rejection cases never need real binaries; the names are
        # still created for completeness.
        for name in ("ffmpeg", "ffprobe"):
            path = os.path.join(self.tools, name)
            with open(path, "w", encoding="utf-8") as fh:
                fh.write("#!/bin/sh\nexit 0\n")
            os.chmod(path, 0o755)

    def _run(self, *extra, digest=DIGEST_A, tag="v" + VERSION,
             repo=REPO, version=VERSION, contract=CONTRACT, env=None):
        args = [sys.executable, SCRIPT, "--repo", repo,
                "--version", version, "--contract", contract,
                "--ffmpeg-dir", self.tools, "--docker", self.fake_docker]
        if digest is not None:
            args += ["--digest", digest]
        if tag is not None:
            args += ["--tag", tag]
        args += list(extra)
        full_env = os.environ.copy()
        full_env.update({
            "FAKE_LOG": self.fake_log,
            "FAKE_REPO_DIGESTS": json.dumps(["%s@%s" % (REPO, DIGEST_A)]),
            "FAKE_LABELS": json.dumps({
                "org.opencontainers.image.version": VERSION,
                "liveplay.contract": CONTRACT,
            }),
            "FAKE_TAG_DIGEST": DIGEST_A,
        })
        full_env.update(env or {})
        return subprocess.run(args, capture_output=True, text=True, timeout=60,
                              env=full_env)

    def _calls(self):
        try:
            with open(self.fake_log, encoding="utf-8") as fh:
                return [line.strip() for line in fh if line.strip()]
        except OSError:
            return []

    def test_malformed_digest_is_named_before_any_docker_call(self):
        result = self._run(digest="sha256:nothex")

        self.assertEqual(result.returncode, 1)
        self.assertIn("SMOKE: FAIL digest:", result.stderr)
        self.assertEqual(self._calls(), [], "docker was called with a bad digest")

    def test_missing_digest_and_tag_is_named(self):
        result = self._run(digest=None, tag=None)

        self.assertEqual(result.returncode, 1)
        self.assertIn("SMOKE: FAIL image-ref:", result.stderr)
        self.assertEqual(self._calls(), [])

    def test_tag_not_matching_version_is_named(self):
        result = self._run(tag="v9.9.9")

        self.assertEqual(result.returncode, 1)
        self.assertIn("SMOKE: FAIL tag:", result.stderr)
        self.assertIn("v9.9.9", result.stderr)
        self.assertEqual(self._calls(), [])

    def test_invalid_version_and_contract_are_named(self):
        result = self._run(version="0.6")
        self.assertEqual(result.returncode, 1)
        self.assertIn("SMOKE: FAIL version:", result.stderr)

        result = self._run(contract="0")
        self.assertEqual(result.returncode, 1)
        self.assertIn("SMOKE: FAIL contract:", result.stderr)
        self.assertEqual(self._calls(), [])

    def test_pull_failure_is_named_and_stops_before_inspect_or_run(self):
        result = self._run(env={"FAKE_PULL_RC": "7"})

        self.assertEqual(result.returncode, 1)
        self.assertIn("SMOKE: FAIL pull:", result.stderr)
        calls = self._calls()
        self.assertTrue(calls and calls[0].startswith("pull "))
        self.assertEqual(len(calls), 1, calls)
        self.assertNotIn("run", " ".join(calls))
        self.assertNotIn("inspect", " ".join(calls))

    def test_missing_repo_digest_pin_is_named_and_never_runs_image(self):
        result = self._run(env={
            "FAKE_REPO_DIGESTS": json.dumps(["%s@%s" % (REPO, DIGEST_B)]),
        })

        self.assertEqual(result.returncode, 1)
        self.assertIn("SMOKE: FAIL digest:", result.stderr)
        self.assertIn("RepoDigests", result.stderr)
        calls = self._calls()
        self.assertEqual(len(calls), 2, calls)
        self.assertEqual(calls[0], "pull %s@%s" % (REPO, DIGEST_A))
        self.assertTrue(calls[1].startswith("image inspect "))
        self.assertFalse(any(call.startswith("run ") for call in calls))

    def test_wrong_version_label_is_named_and_never_runs_image(self):
        result = self._run(env={
            "FAKE_LABELS": json.dumps({
                "org.opencontainers.image.version": "9.9.9",
                "liveplay.contract": CONTRACT,
            }),
        })

        self.assertEqual(result.returncode, 1)
        self.assertIn("SMOKE: FAIL image-labels:", result.stderr)
        self.assertIn("version", result.stderr)
        self.assertFalse(any(call.startswith("run ") for call in self._calls()))

    def test_wrong_contract_label_is_named_and_never_runs_image(self):
        result = self._run(env={
            "FAKE_LABELS": json.dumps({
                "org.opencontainers.image.version": VERSION,
                "liveplay.contract": "99",
            }),
        })

        self.assertEqual(result.returncode, 1)
        self.assertIn("SMOKE: FAIL image-labels:", result.stderr)
        self.assertIn("contract", result.stderr)
        self.assertFalse(any(call.startswith("run ") for call in self._calls()))

    def test_tag_resolving_to_wrong_digest_is_named(self):
        result = self._run(env={"FAKE_TAG_DIGEST": DIGEST_B})

        self.assertEqual(result.returncode, 1)
        self.assertIn("SMOKE: FAIL tag-digest:", result.stderr)
        self.assertIn(DIGEST_B, result.stderr)
        self.assertFalse(any(call.startswith("run ") for call in self._calls()))


class HealthValidatorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = _load_script()

    def _headers(self, version=VERSION, contract=CONTRACT):
        return {
            "Content-Type": "application/json",
            "X-Player-Version": version,
            "X-Player-Contract": contract,
            "Server": "torrent-play-poc/%s Python/3.12" % version,
        }

    def _body(self, version=VERSION, contract=int(CONTRACT)):
        return json.dumps({"ok": True, "version": version,
                           "contract": contract}).encode()

    def test_positive_health_and_headers_pass(self):
        payload = self.mod.validate_health(
            200, self._headers(), self._body(), VERSION, int(CONTRACT))
        self.assertEqual(payload["version"], VERSION)

    def test_wrong_contract_body_is_named_health_failure(self):
        with self.assertRaises(self.mod.SmokeFailure) as ctx:
            self.mod.validate_health(
                200, self._headers(contract="99"),
                self._body(contract=99), VERSION, int(CONTRACT))
        self.assertEqual(ctx.exception.check, "health")
        self.assertIn("contract", str(ctx.exception))

    def test_wrong_version_body_is_named_health_failure(self):
        with self.assertRaises(self.mod.SmokeFailure) as ctx:
            self.mod.validate_health(
                200, self._headers(version="0.0.0", contract="1"),
                self._body(version="0.0.0"), "0.7.0-beta.1", int(CONTRACT))
        self.assertEqual(ctx.exception.check, "health")
        self.assertIn("version", str(ctx.exception))

    def test_non_200_or_non_json_is_named_health_failure(self):
        with self.assertRaises(self.mod.SmokeFailure) as ctx:
            self.mod.validate_health(503, {}, b"down", VERSION, int(CONTRACT))
        self.assertEqual(ctx.exception.check, "health")

        with self.assertRaises(self.mod.SmokeFailure) as ctx:
            self.mod.validate_health(200, self._headers(), b"not-json",
                                     VERSION, int(CONTRACT))
        self.assertEqual(ctx.exception.check, "health")


if __name__ == "__main__":
    unittest.main()
