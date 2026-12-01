#!/usr/bin/env python3
"""/api/torrents and the torrent subtitle-probe, pinned to what the api parses.

    pytest test/test_contract.py -q

The api reads exactly two player payloads by hand: the torrent list (percentDone
+ files) and the per-file subtitle probe. Both used to be documented in prose
and asserted on one side only — the player never tested either route, so a
renamed field was invisible until a playback screen went empty.

`contracts/player/*.json` here is a **vendored copy** of the capture the api
repository keeps at `contracts/player/` (see `contracts/player/HEADER` for the
source commit and the digests). The rules of this file:

* every answer is produced by the real handler over a stubbed `RPC`/`ENGINE`, so
  the JSON is what this build emits, never a literal copied from the fixture;
* the stub is the *input* side (what Transmission returns, what ffprobe reports),
  never the expected output: a test that feeds the fixture back into itself
  proves nothing;
* the answer must equal the fixture, key order included, because the api parses
  by name and a reordering is how the two sides drift apart.
"""

from __future__ import annotations

import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from contextlib import ExitStack
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, "app"))

os.environ.setdefault("SUB_TRANSLATE", "off")
os.environ.setdefault("TRANSLATOR_MODE", "http")

import main  # noqa: E402
import stream  # noqa: E402
from translate import HttpTranslator  # noqa: E402

HASH = "e980dbf1a2f46bdf7bb7b3ac138d13418d6e0948"


def _fixture(name: str) -> dict:
    with open(os.path.join(ROOT, "contracts", "player", name), encoding="utf-8") as fh:
        return json.load(fh)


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


def _get(path: str, **patches) -> tuple[int, dict]:
    """Run one GET through the real router and return (status, parsed body)."""
    handler = _handler(path)
    with ExitStack() as stack:
        stack.enter_context(mock.patch.object(main, "PLAYER_TOKEN", ""))
        for name, value in patches.items():
            stack.enter_context(mock.patch.object(main, name, value))
        handler.do_GET()
    raw = handler.wfile.getvalue()
    return handler.status, (json.loads(raw) if raw else {})


# What Transmission answers for the torrents of the capture: `_normalize` has
# already merged `fileStats` into `bytesCompleted`, so this is exactly the dict
# `RPC.torrents()` hands `_list_torrents`.
TRANSMISSION_TORRENTS = [
    {
        "hashString": HASH,
        "id": 1,
        "name": "Tokyo.Revengers.S04E01.Break.Up.REPACK.1080p.HULU.WEB-DL.DUAL.AAC2.0.H.264.MSubs-ToonsHub.mkv",
        "percentDone": 1.0,
        "rateDownload": 0,
        "rateUpload": 0,
        "eta": -1,
        "status": 6,
        "sizeWhenDone": 847558320,
        "leftUntilDone": 0,
        "peersConnected": 23,
        "sequential_download": True,
        "files": [
            {
                "index": 0,
                "name": "Tokyo.Revengers.S04E01.Break.Up.REPACK.1080p.HULU.WEB-DL.DUAL.AAC2.0.H.264.MSubs-ToonsHub.mkv",
                "length": 847558320,
                "bytesCompleted": 847558320,
                "wanted": True,
                "offset": 0,
                "begin_piece": 0,
                "end_piece": 405,
            }
        ],
    },
    {
        "hashString": "2f330b49f156b2e4f1633aa9ad63aad5477b2c3e",
        "id": 2,
        "name": "Sakura-sou no Pet na Kanojo",
        "percentDone": 0.0,
        "rateDownload": 0,
        "rateUpload": 0,
        "eta": -1,
        "status": 0,
        "sizeWhenDone": 8635116736,
        "leftUntilDone": 8635116736,
        "peersConnected": 0,
        "sequential_download": True,
        "files": [
            {
                "index": 0,
                "name": "Sakura-sou no Pet na Kanojo/Extras/[DB]Sakura-sou no Pet na Kanojo_-_NCED01_(10bit_BD1080p_x265).mkv",
                "length": 59595928,
                "bytesCompleted": 0,
                "wanted": True,
                "offset": 0,
                "begin_piece": 0,
                "end_piece": 15,
            },
            {
                "index": 1,
                "name": "Sakura-sou no Pet na Kanojo/Extras/[DB]Sakura-sou no Pet na Kanojo_-_NCED02_(10bit_BD1080p_x265).mkv",
                "length": 46228874,
                "bytesCompleted": 0,
                "wanted": True,
                "offset": 59595928,
                "begin_piece": 14,
                "end_piece": 26,
            },
            {
                "index": 2,
                "name": "Sakura-sou no Pet na Kanojo/Extras/[DB]Sakura-sou no Pet na Kanojo_-_NCOP01_(10bit_BD1080p_x265).mkv",
                "length": 42113016,
                "bytesCompleted": 0,
                "wanted": True,
                "offset": 105824802,
                "begin_piece": 25,
                "end_piece": 36,
            },
        ],
    },
    {
        # A magnet still waiting for metadata: the player keeps the row with no
        # files, and the api must not drop the torrent because of it.
        "hashString": "b76d55167cbcb0eda51783734d9234134bcf0932",
        "id": 3,
        "name": "b76d55167cbcb0eda51783734d9234134bcf0932",
        "percentDone": 0.0,
        "rateDownload": 0,
        "rateUpload": 0,
        "eta": -1,
        "status": 0,
        "sizeWhenDone": 0,
        "leftUntilDone": 0,
        "peersConnected": 0,
        "sequential_download": True,
        "files": [],
    },
]


class _Rpc:
    """Only what the two routes touch."""

    def torrents(self):
        return TRANSMISSION_TORRENTS

    def torrent(self, _hash):
        return TRANSMISSION_TORRENTS[0]


class TorrentListContractTest(unittest.TestCase):
    def setUp(self):
        self.fixture = _fixture("torrents.v1.json")
        self.status, self.body = _get("/api/torrents", RPC=_Rpc())

    def test_answers_200_json(self):
        self.assertEqual(self.status, 200)
        self.assertEqual(self.body, self.fixture)

    def test_key_order_is_the_fixture_order(self):
        # The api parses by name; the order is what a human diffs when a field moves.
        for got, want in zip(self.body["torrents"], self.fixture["torrents"]):
            self.assertEqual(list(got), list(want))
            for got_file, want_file in zip(got["files"], want["files"]):
                self.assertEqual(list(got_file), list(want_file))
        self.assertEqual(len(self.body["torrents"]), len(self.fixture["torrents"]))

    def test_a_torrent_without_metadata_keeps_its_row(self):
        self.assertEqual(self.body["torrents"][2]["files"], [])
        self.assertEqual(self.body["torrents"][2]["hash"], "b76d55167cbcb0eda51783734d9234134bcf0932")


class SubtitleInfoContractTest(unittest.TestCase):
    """The engine's own probe, through the real builder, against the capture."""

    def setUp(self):
        self.fixture = _fixture("subtitle-info.v1.json")
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)

        engine = stream.StreamEngine(
            _Rpc(), self.tmp, os.path.join(self.tmp, "hls"), "http://127.0.0.1:9"
        )
        # ffprobe's answer for this file: five text streams, the absolute stream
        # index as the container numbers it (audio is 1, video 2).
        engine._probe_subtitle_streams = lambda _h, _i: (
            [
                {"index": 3, "codec": "subrip", "lang": "eng", "title": ""},
                {"index": 4, "codec": "subrip", "lang": "eng", "title": "Forced"},
                {"index": 5, "codec": "subrip", "lang": "eng", "title": "SDH"},
                {"index": 6, "codec": "subrip", "lang": "spa", "title": "Latin America"},
                {"index": 7, "codec": "subrip", "lang": "spa", "title": "Spain"},
            ],
            1400.0,
        )
        # The stack's translator is up, so the plan offers pt-BR over the first
        # plain English track — which is what `translate: true` in the capture means.
        engine._translator = HttpTranslator("http://translator:8080")
        self.engine = engine

        self.status, self.body = _get(
            "/api/torrents/%s/0/subtitle-info" % HASH, ENGINE=engine
        )

    def test_answers_200_and_the_pinned_payload(self):
        self.assertEqual(self.status, 200)
        self.assertEqual(self.body, self.fixture)

    def test_the_track_index_is_the_stream_index_not_the_ordinal(self):
        # 3..7 in the container, 0..4 in the list: the api keeps both, and the
        # menu picks by ordinal while the extractor fetches by stream index.
        self.assertEqual([t["index"] for t in self.body["tracks"]], [3, 4, 5, 6, 7])
        self.assertEqual(
            [t["default"] for t in self.body["tracks"]], [True, False, False, False, False]
        )
        self.assertEqual(self.body["default"], 0)
        self.assertEqual(self.body["default_index"], 3)
        self.assertEqual(self.body["default_lang"], "eng")

    def test_the_file_verdict_matches_the_fixture(self):
        self.assertFalse(self.body["ptbr"])
        self.assertTrue(self.body["translate"])
        self.assertEqual(self.body["source"], "embedded")


if __name__ == "__main__":
    unittest.main()
