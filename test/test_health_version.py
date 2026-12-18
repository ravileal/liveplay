#!/usr/bin/env python3
"""/api/health carries the two versions, read from the files at boot.

    pytest test/test_health_version.py -q

Every image travels with two numbers (CONTRACT.md > Versionamento): `VERSION`
(the release, `X.Y.Z`) and `CONTRACT` (the integer revision of the HTTP surface
another repo consumes). They are files at the repository root, not constants in
the code, so the tests pin the whole path — the files parse, the module read
them at import, and the route answers with them:

* `{"ok": true, "version": …, "contract": …}`, `ok` first and still `true`, so
  the compose healthcheck and `test/smoke.sh` keep working unchanged;
* a missing or garbage file never takes the endpoint down: it degrades to
  `0.0.0` / `0` instead of raising at import.

The handler is built directly (`object.__new__`) with a bytes-buffer wfile, so
nothing here binds a port or talks to the Transmission daemon.
"""

from __future__ import annotations

import io
import json
import os
import re
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, "app"))

# No translator and no model at import time: nothing is loaded here anyway.
os.environ.setdefault("SUB_TRANSLATE", "off")
os.environ.setdefault("TRANSLATOR_MODE", "local")

import main  # noqa: E402

# Same release semver the tag/package/release helper accept: X.Y.Z or a
# beta prerelease X.Y.Z-beta.N.
RELEASE_VERSION = re.compile(r"^\d+\.\d+\.\d+(-beta\.\d+)?$")


def _file(name: str) -> str:
    """The same text main.py reads at boot, straight from the repo root."""
    with open(os.path.join(ROOT, name), encoding="utf-8") as fh:
        return fh.read().strip()


def _handler(path: str):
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


class HealthVersionsTest(unittest.TestCase):
    def setUp(self):
        self.handler = _handler("/api/health")
        self.handler.do_GET()
        self.raw = self.handler.wfile.getvalue()
        self.body = json.loads(self.raw)
        self.headers = {name.lower(): value for name, value in self.handler.sent}

    def test_status_and_json(self):
        self.assertEqual(self.handler.status, 200)
        self.assertIn("application/json", self.headers["content-type"])

    def test_ok_is_first_and_true(self):
        # The field order is the contract too: `ok` comes first so a caller that
        # only looks at it keeps reading the same thing it always did.
        self.assertEqual(list(self.body), ["ok", "version", "contract"])
        self.assertIs(self.body["ok"], True)

    def test_version_comes_from_the_version_file(self):
        self.assertEqual(self.body["version"], _file("VERSION"))
        self.assertRegex(self.body["version"], RELEASE_VERSION)

    def test_prerelease_version_is_reported_and_accepted(self):
        handler = _handler("/api/health")
        with mock.patch.object(main, "VERSION", "0.7.0-beta.1"):
            handler.do_GET()
        body = json.loads(handler.wfile.getvalue())
        headers = {name.lower(): value for name, value in handler.sent}
        self.assertEqual(body["version"], "0.7.0-beta.1")
        self.assertRegex(body["version"], RELEASE_VERSION)
        self.assertEqual(headers["x-player-version"], "0.7.0-beta.1")

    def test_contract_comes_from_the_contract_file(self):
        self.assertEqual(self.body["contract"], int(_file("CONTRACT")))
        self.assertIsInstance(self.body["contract"], int)
        self.assertGreaterEqual(self.body["contract"], 1)

    def test_module_read_the_files_at_import(self):
        # Not a constant: what the process reports is what the files say.
        self.assertEqual(main.VERSION, os.environ.get("PLAYER_VERSION") or _file("VERSION"))
        self.assertEqual(main.CONTRACT, int(_file("CONTRACT")))

    def test_headers_carry_the_same_version_and_contract(self):
        # The two numbers travel in headers too, coherent with the body and the
        # release files; a gate can reject a stale player without parsing JSON.
        self.assertEqual(self.headers["x-player-version"], _file("VERSION"))
        self.assertEqual(self.headers["x-player-version"], self.body["version"])
        self.assertEqual(self.headers["x-player-contract"], _file("CONTRACT"))
        self.assertEqual(self.headers["x-player-contract"], str(self.body["contract"]))

    def test_server_header_carries_the_same_version(self):
        self.assertEqual(main.Handler.server_version, "torrent-play-poc/" + main.VERSION)

    def test_wrong_contract_is_visible_not_silently_accepted(self):
        # Negative: a degraded/bad contract file answers 0 in body and header,
        # never the expected positive revision; a strict check must reject it.
        handler = _handler("/api/health")
        with mock.patch.object(main, "CONTRACT", 0):
            handler.do_GET()
        body = json.loads(handler.wfile.getvalue())
        headers = {name.lower(): value for name, value in handler.sent}
        self.assertEqual(body["contract"], 0)
        self.assertEqual(headers["x-player-contract"], "0")
        self.assertLess(body["contract"], int(_file("CONTRACT")))
        self.assertNotEqual(headers["x-player-contract"], _file("CONTRACT"))

    def test_wrong_version_is_visible_not_silently_accepted(self):
        # Negative: an image built from another release reports that other
        # release in body and header instead of hiding behind a 200.
        handler = _handler("/api/health")
        with mock.patch.object(main, "VERSION", "0.0.0"):
            handler.do_GET()
        body = json.loads(handler.wfile.getvalue())
        headers = {name.lower(): value for name, value in handler.sent}
        self.assertEqual(body["version"], "0.0.0")
        self.assertEqual(headers["x-player-version"], "0.0.0")
        self.assertNotEqual(body["version"], _file("VERSION"))
        self.assertNotEqual(headers["x-player-version"], _file("VERSION"))


class BootFileFallbackTest(unittest.TestCase):
    """A broken or absent file degrades the numbers, never the endpoint."""

    def test_missing_file_means_zero(self):
        missing = os.path.join(tempfile.mkdtemp(), "CONTRACT")
        with mock.patch.dict(os.environ, {"PLAYER_CONTRACT_FILE": missing}):
            self.assertEqual(main._boot_contract(), 0)

    def test_not_a_number_means_zero(self):
        with tempfile.NamedTemporaryFile("w", suffix=".contract", delete=False) as fh:
            fh.write("um\n")
        try:
            with mock.patch.dict(os.environ, {"PLAYER_CONTRACT_FILE": fh.name}):
                self.assertEqual(main._boot_contract(), 0)
        finally:
            os.unlink(fh.name)

    def test_override_is_read_and_stripped(self):
        with tempfile.NamedTemporaryFile("w", suffix=".contract", delete=False) as fh:
            fh.write("  2\n")
        try:
            with mock.patch.dict(os.environ, {"PLAYER_CONTRACT_FILE": fh.name}):
                self.assertEqual(main._boot_contract(), 2)
        finally:
            os.unlink(fh.name)

    def test_version_file_override(self):
        with tempfile.NamedTemporaryFile("w", suffix=".version", delete=False) as fh:
            fh.write("9.9.9\n")
        try:
            with mock.patch.dict(os.environ, {"PLAYER_VERSION_FILE": fh.name}):
                self.assertEqual(main._boot_text("VERSION"), "9.9.9")
        finally:
            os.unlink(fh.name)


if __name__ == "__main__":
    unittest.main()
