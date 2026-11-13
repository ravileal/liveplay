#!/usr/bin/env python3
"""The 503 the UI reads when the video has no data yet — no socket, no RPC.

    pytest test/test_waiting_503.py -q

With the torrent at 0% the HLS index playlist cannot exist (ffmpeg has nothing
to mux), so `/hls/<hash>/<index>/index.m3u8` answers 503. hls.js only looks at
the status and `Retry-After`, but the player shows "Aguardando dados… X% · N
peers" — those numbers have to come from the same response. These tests pin:

* the body `{"error":"waiting_for_data","percentDone":<float>,"peers":<int>}`
  and the untouched `Retry-After` of the generic 503;
* that a flaky/absent RPC never changes the status code, only the numbers;
* that a missing *segment* keeps the old body and an unknown file is still 404.

The handler is built directly (`object.__new__`) with a bytes-buffer wfile, so
nothing here binds a port or talks to the Transmission daemon.
"""

from __future__ import annotations

import io
import json
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(os.path.dirname(HERE), "app")
sys.path.insert(0, APP)

# No translator and no model at import time: nothing is loaded here anyway.
os.environ.setdefault("SUB_TRANSLATE", "off")
os.environ.setdefault("TRANSLATOR_MODE", "local")

import main  # noqa: E402
from transmission import TransmissionError  # noqa: E402

HASH = "0123456789abcdef0123456789abcdef01234567"


class _StubEngine:
    """Every artefact is missing: the playlist cannot be produced."""

    hls_dir = "/tmp/torrent-play-poc-test-hls"

    def ensure_hls(self, hash_str, index):
        return os.path.join(self.hls_dir, "index.m3u8")

    def served_playlist(self, hash_str, index):
        raise FileNotFoundError("index.m3u8")

    def hls_ready_file(self, hash_str, index, name, **kwargs):
        raise FileNotFoundError(name)


def _stub_rpc(torrent=None, raises=None):
    """Transmission stand-in exposing exactly what the handler asks for."""

    class _Rpc:
        calls = 0

        def torrent(self, hash_str):
            _Rpc.calls += 1
            if raises is not None:
                raise raises
            return torrent if torrent is not None else {
                "hashString": HASH,
                "percentDone": 0.0,
                "peersConnected": 26,
                "files": [{"index": 0, "name": "episode.mkv", "length": 1024}],
            }

    return _Rpc()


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


class WaitingForDataTest(unittest.TestCase):
    def _get(self, name, *, rpc, index=0):
        handler = _handler("/hls/%s/%d/%s" % (HASH, index, name))
        with mock.patch.object(main, "ENGINE", _StubEngine()), \
                mock.patch.object(main, "RPC", rpc):
            handler._hls(HASH, index, name)
        return _reply(handler)

    def test_index_playlist_reports_percent_and_peers_json(self):
        rpc = _stub_rpc({"percentDone": 0.123, "peersConnected": 26,
                         "files": [{"index": 0, "name": "episode.mkv", "length": 1024}]})
        status, headers, body = self._get("index.m3u8", rpc=rpc)

        self.assertEqual(status, 503)
        self.assertTrue(headers.get("content-type", "").startswith("application/json"),
                        headers)
        self.assertEqual(headers.get("retry-after"), "2")
        self.assertEqual(json.loads(body), {
            "error": "waiting_for_data",
            "percentDone": 0.123,
            "peers": 26,
        })

    def test_retry_after_is_the_same_number_as_a_missing_fragment(self):
        rpc = _stub_rpc({"percentDone": 0.0, "peersConnected": 1,
                         "files": [{"index": 0, "name": "episode.mkv", "length": 1024}]})
        _status, playlist_headers, _body = self._get("index.m3u8", rpc=rpc)
        _status2, segment_headers, _body2 = self._get("seg00000.m4s", rpc=rpc)

        self.assertEqual(playlist_headers.get("retry-after"),
                         str(int(main.SEGMENT_RETRY_AFTER)))
        self.assertEqual(playlist_headers.get("retry-after"),
                         segment_headers.get("retry-after"))

    def test_stopped_torrent_still_carries_its_numbers(self):
        # status 0 = parado: é o texto "Download parado" que a UI monta, e a
        # resposta continua trazendo o retrato do torrent.
        rpc = _stub_rpc({"percentDone": 0.994, "peersConnected": 3, "status": 0,
                         "files": [{"index": 0, "name": "episode.mkv", "length": 1024}]})
        status, _headers, body = self._get("index.m3u8", rpc=rpc)

        self.assertEqual(status, 503)
        payload = json.loads(body)
        self.assertEqual(payload["error"], "waiting_for_data")
        self.assertEqual(payload["percentDone"], 0.994)
        self.assertEqual(payload["peers"], 3)

    def test_flaky_rpc_keeps_the_503_and_zeroes_the_numbers(self):
        rpc = _stub_rpc(raises=TransmissionError("HTTP 500 boom"))
        status, headers, body = self._get("index.m3u8", rpc=rpc)

        self.assertEqual(status, 503)
        self.assertEqual(headers.get("retry-after"), "2")
        self.assertEqual(json.loads(body),
                         {"error": "waiting_for_data", "percentDone": 0.0, "peers": 0})

    def test_no_rpc_at_all_is_still_a_503(self):
        status, headers, body = self._get("index.m3u8", rpc=None)

        self.assertEqual(status, 503)
        self.assertEqual(headers.get("retry-after"), "2")
        self.assertEqual(json.loads(body)["error"], "waiting_for_data")

    def test_dirty_numbers_are_clamped(self):
        rpc = _stub_rpc({"percentDone": 1.7, "peersConnected": -4,
                         "files": [{"index": 0, "name": "episode.mkv", "length": 1024}]})
        _status, _headers, body = self._get("index.m3u8", rpc=rpc)

        payload = json.loads(body)
        self.assertEqual(payload["percentDone"], 1.0)
        self.assertEqual(payload["peers"], 0)

    def test_missing_segment_keeps_the_old_body(self):
        rpc = _stub_rpc()
        status, headers, body = self._get("seg00001.m4s", rpc=rpc)

        self.assertEqual(status, 503)
        self.assertEqual(headers.get("retry-after"), "2")
        self.assertIn(b"segment not ready", body)
        self.assertNotIn(b"waiting_for_data", body)

    def test_unknown_file_index_is_still_404(self):
        rpc = _stub_rpc()
        status, _headers, body = self._get("index.m3u8", rpc=rpc, index=9)

        self.assertEqual(status, 404)
        self.assertIn(b"file not found", body)


if __name__ == "__main__":
    unittest.main(verbosity=2)
