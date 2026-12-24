#!/usr/bin/env python3
"""POST seek-demand routes for the HLS throttle (spec 47, R1/R2).

    python3 -m pytest test/test_hls_seek_demand.py -q

The viewer can seek beyond the produced prefix; hls.js clamps at the seekable
edge and never asks for a new segment, so the throttle stays paused forever.
These routes carry the demand from the player to the engine:

* R1: `POST /api/torrents/{hash}/{index}/hls/seek` with `{"seconds": N}`
  answers 200 `{"ok": true}` and calls `hls_seek_demand(hash, index, seconds)`;
  invalid body/seconds is 400 with the engine untouched; a configured token
  refuses missing/wrong tokens with 401;
* R2: `POST /api/local/hls/seek?ref=<base64url>` validates the ref like the
  sibling local routes (400 ref required / invalid ref, 403 outside_library,
  404 not_found), resolves the key with `_local_source` and calls
  `hls_seek_demand(key, 0, seconds)`; errors never reach the engine.

No ffmpeg, socket or Transmission here: the engine is a recorder and the
handler runs against in-memory request/response buffers.
"""
import base64
import io
import json
import os
import shutil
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

HASH = "a" * 40


def ref_of(path):
    """base64url of an absolute path, no padding — the `<ref>` the routes take."""
    return base64.urlsafe_b64encode(path.encode("utf-8")).decode("ascii").rstrip("=")


def _handler(path, headers=None, body=b""):
    """A BaseHTTPRequestHandler wired to bytes buffers instead of a socket."""
    handler = object.__new__(main.Handler)
    handler.path = path
    handler.headers = dict(headers or {})
    if body:
        handler.headers.setdefault("Content-Length", str(len(body)))
    handler.rfile = io.BytesIO(body)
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


class _RecordingEngine:
    """Records seek demands; local refs resolve to the engine's real key."""

    def __init__(self):
        self.calls = []
        self.registered = []

    def register_local(self, path, length=None):
        self.registered.append(path)
        return stream_mod.StreamEngine.local_hash(path)

    def hls_seek_demand(self, hash_str, file_index, seconds):
        self.calls.append((hash_str, file_index, seconds))
        return False  # no live session: the route must still answer 200 ok


class _SeekRouteBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="hls-seek-demand-")
        cls.addClassCleanup(shutil.rmtree, cls.root, True)
        cls.library = os.path.join(cls.root, "animes")
        os.makedirs(os.path.join(cls.library, "Series"), exist_ok=True)
        cls.movie = os.path.join(cls.library, "Series", "Episode 01.mkv")
        with open(cls.movie, "wb") as fh:
            fh.write(b"\x00" * 4096)
        cls.outside = os.path.join(cls.root, "outside.mkv")
        with open(cls.outside, "wb") as fh:
            fh.write(b"\x01" * 4096)
        cls.missing = os.path.join(cls.library, "Series", "nope.mkv")

    def setUp(self):
        self.engine = _RecordingEngine()
        patches = [
            mock.patch.object(main, "ENGINE", self.engine),
            mock.patch.object(main, "RPC", None),
            mock.patch.object(main, "LIBRARY_ROOT", self.library),
            mock.patch.object(main, "PLAYER_TOKEN", ""),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def _post_raw(self, path, raw, headers=None):
        handler = _handler(path, headers, raw)
        handler.do_POST()
        return _reply(handler)

    def _post(self, path, payload, headers=None):
        raw = json.dumps(payload).encode("utf-8")
        return self._post_raw(path, raw, headers)


class TorrentSeekRouteTest(_SeekRouteBase):
    def test_r1_torrent_route_accepts_demand(self):
        status, _headers, body = self._post(
            "/api/torrents/%s/0/hls/seek" % HASH, {"seconds": 30})
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body), {"ok": True})
        self.assertEqual(self.engine.calls, [(HASH, 0, 30.0)])

    def test_r1_invalid_body_or_seconds_is_400_without_engine_call(self):
        cases = [
            (b"{bad", "invalid json"),
            (b"[]", "invalid json"),
            (b"", "invalid seconds"),
            (b"{}", "invalid seconds"),
            (b'{"seconds": -1}', "invalid seconds"),
            (b'{"seconds": -0.5}', "invalid seconds"),
            (b'{"seconds": "x"}', "invalid seconds"),
            (b'{"seconds": null}', "invalid seconds"),
            (b'{"seconds": true}', "invalid seconds"),
        ]
        for raw, error in cases:
            status, _headers, body = self._post_raw(
                "/api/torrents/%s/0/hls/seek" % HASH, raw)
            self.assertEqual(status, 400, raw)
            self.assertEqual(json.loads(body)["error"], error, raw)
        self.assertEqual(self.engine.calls, [])

    def test_r1_token_gate_refuses_without_calling_engine(self):
        with mock.patch.object(main, "PLAYER_TOKEN", "s3cret"):
            status, _headers, body = self._post(
                "/api/torrents/%s/0/hls/seek" % HASH, {"seconds": 30})
            self.assertEqual(status, 401)
            self.assertEqual(json.loads(body)["error"], "unauthorized")
            status, _headers, _body = self._post(
                "/api/torrents/%s/0/hls/seek?token=wrong" % HASH, {"seconds": 30})
            self.assertEqual(status, 401)
            self.assertEqual(self.engine.calls, [])
            status, _headers, body = self._post(
                "/api/torrents/%s/0/hls/seek?token=s3cret" % HASH, {"seconds": 30})
            self.assertEqual(status, 200, body)
            self.assertEqual(json.loads(body), {"ok": True})
            self.assertEqual(self.engine.calls, [(HASH, 0, 30.0)])


class LocalSeekRouteTest(_SeekRouteBase):
    def test_r2_local_route_validates_ref_and_forwards(self):
        ref = ref_of(self.movie)
        expected_key = stream_mod.StreamEngine.local_hash(os.path.realpath(self.movie))
        status, _headers, body = self._post(
            "/api/local/hls/seek?ref=%s" % ref, {"seconds": 30})
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body), {"ok": True})
        self.assertEqual(self.engine.calls, [(expected_key, 0, 30.0)])

    def test_r2_missing_or_invalid_ref_is_400_without_engine_call(self):
        for query in ("", "?ref=", "?ref=%20"):
            status, _headers, body = self._post(
                "/api/local/hls/seek" + query, {"seconds": 30})
            self.assertEqual(status, 400, query)
            self.assertEqual(json.loads(body)["error"], "ref required")
        status, _headers, body = self._post(
            "/api/local/hls/seek?ref=zzzzzzzz", {"seconds": 30})
        self.assertEqual(status, 400, body)
        self.assertEqual(json.loads(body)["error"], "invalid ref")
        self.assertEqual(self.engine.calls, [])

    def test_r2_outside_library_is_403_and_missing_file_is_404(self):
        status, _headers, body = self._post(
            "/api/local/hls/seek?ref=%s" % ref_of(self.outside), {"seconds": 30})
        self.assertEqual(status, 403, body)
        self.assertEqual(json.loads(body)["error"], "outside_library")
        status, _headers, body = self._post(
            "/api/local/hls/seek?ref=%s" % ref_of(self.missing), {"seconds": 30})
        self.assertEqual(status, 404, body)
        self.assertEqual(json.loads(body)["error"], "not_found")
        self.assertEqual(self.engine.calls, [])

    def test_r2_invalid_body_is_400_without_engine_call(self):
        ref = ref_of(self.movie)
        for raw, error in ((b"{bad", "invalid json"),
                           (b'{"seconds": -1}', "invalid seconds")):
            status, _headers, body = self._post_raw(
                "/api/local/hls/seek?ref=%s" % ref, raw)
            self.assertEqual(status, 400, raw)
            self.assertEqual(json.loads(body)["error"], error, raw)
        self.assertEqual(self.engine.calls, [])

    def test_r2_token_gate_refuses_without_calling_engine(self):
        ref = ref_of(self.movie)
        with mock.patch.object(main, "PLAYER_TOKEN", "s3cret"):
            status, _headers, _body = self._post(
                "/api/local/hls/seek?ref=%s" % ref, {"seconds": 30})
            self.assertEqual(status, 401)
            self.assertEqual(self.engine.calls, [])
            status, _headers, body = self._post(
                "/api/local/hls/seek?ref=%s&token=s3cret" % ref, {"seconds": 30})
            self.assertEqual(status, 200, body)
            self.assertEqual(json.loads(body), {"ok": True})
            self.assertEqual(len(self.engine.calls), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
