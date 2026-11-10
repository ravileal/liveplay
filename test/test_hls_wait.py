#!/usr/bin/env python3
"""Unit tests for play-while-downloading: bounded waits on the HLS route.

Run inside the app container (no ffmpeg needed, the RPC is faked):

    docker exec torrent-play-app python -m unittest discover -s /app/test -v

A fragment hls.js asks for is produced by ffmpeg only once the pieces it needs
are on disk. These tests pin the three things that make that playable:

* the piece math (a file byte range -> torrent piece indices, including ranges
  that cross piece boundaries and a range inside the last partial piece);
* the wait (present -> immediate, missing -> waits and succeeds, never ->
  a bounded 503 answer, with the nudge fired exactly once per wait);
* the playlist honesty (an #EXTINF is only served with a fragment that exists),
  which is what stops hls.js from stalling on a segment that never arrives.
"""
import base64
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app"))

import main as main_mod  # noqa: E402
import stream as stream_mod  # noqa: E402
from transmission import TransmissionError  # noqa: E402

HASH = "0123456789abcdef0123456789abcdef01234567"
KEY = (HASH.lower(), 0)
PIECE = 1024


# --------------------------------------------------------------------- helpers
def _bitfield(done, count):
    """A base64 piece bitfield with exactly the given piece indices set."""
    data = bytearray((count + 7) // 8)
    for piece in done:
        data[piece >> 3] |= 0x80 >> (piece & 7)
    return base64.b64encode(bytes(data)).decode("ascii")


def _entry(length, offset=0, done_bytes=None):
    return {
        "index": 0,
        "name": "episode.mkv",
        "length": length,
        "offset": offset,
        "bytesCompleted": length if done_bytes is None else done_bytes,
    }


def _torrent(done, piece_count, file_len=None, offset=0, done_bytes=None,
             sequential=False, bitfield=True):
    """One torrent-get snapshot: piece bitfield + the single file entry."""
    file_len = piece_count * PIECE if file_len is None else file_len
    if done_bytes is None:
        done_bytes = file_len
    return {
        "hashString": HASH,
        "downloadDir": "/downloads",
        "pieceCount": piece_count,
        "pieceSize": PIECE,
        "pieces": _bitfield(done, piece_count) if bitfield else "",
        "sequential_download": sequential,
        "files": [{
            "index": 0,
            "name": "episode.mkv",
            "length": file_len,
            "offset": offset,
            "bytesCompleted": done_bytes,
            "wanted": True,
        }],
    }


class FakeRPC:
    """torrent-get stand-in whose snapshot advances after *advance_after* calls.

    ``snapshots`` is played in order and then repeats the last one, which is
    exactly "the pieces land while the request is waiting".
    """

    def __init__(self, snapshots, advance_after=1, set_raises=False):
        self.snapshots = list(snapshots)
        self.advance_after = max(1, int(advance_after))
        self.set_raises = set_raises
        self.gets = 0
        self.set_calls = []

    def torrent(self, hash_str):
        index = min(self.gets // self.advance_after, len(self.snapshots) - 1)
        self.gets += 1
        return self.snapshots[index]

    def call(self, method, arguments=None):
        self.set_calls.append((method, dict(arguments or {})))
        if self.set_raises:
            raise TransmissionError("%s: HTTP 500 boom" % method)
        return {}


def _engine(rpc, tmpdir):
    return stream_mod.StreamEngine(rpc, tmpdir, tmpdir, "http://127.0.0.1:8080")


class _AliveProc:
    """A stand-in for a live ffmpeg (only ``poll`` is used here)."""

    def poll(self):
        return None


def _register_alive(engine, out_dir):
    """Pretend a remuxer is running for KEY, writing into *out_dir*."""
    os.makedirs(out_dir, exist_ok=True)
    entry = stream_mod._HlsProc(_AliveProc(), out_dir,
                                os.path.join(out_dir, "index.m3u8"))
    engine._hls[KEY] = entry
    return entry


# ---------------------------------------------------------------- piece math
class PieceMathTest(unittest.TestCase):
    def test_range_inside_one_piece(self):
        entry = _entry(10 * PIECE)
        self.assertEqual(stream_mod.StreamEngine.piece_span(entry, 100, 200, PIECE),
                         (0, 0))

    def test_range_crossing_a_piece_boundary(self):
        entry = _entry(10 * PIECE)
        # [1000, 1100) touches the last 24 bytes of piece 0 and 76 of piece 1.
        self.assertEqual(stream_mod.StreamEngine.piece_span(entry, 1000, 100, PIECE),
                         (0, 1))

    def test_range_starting_inside_the_last_partial_piece(self):
        # 2 full pieces plus 300 bytes: the trailer lives in the short piece 2.
        entry = _entry(2 * PIECE + 300)
        self.assertEqual(
            stream_mod.StreamEngine.piece_span(entry, 2 * PIECE + 100, 5000, PIECE),
            (2, 2))

    def test_range_is_clamped_to_the_end_of_file(self):
        entry = _entry(3 * PIECE)
        self.assertIsNone(stream_mod.StreamEngine.piece_span(entry, 3 * PIECE, 10, PIECE))
        self.assertIsNone(stream_mod.StreamEngine.piece_span(entry, 10 ** 6, 10, PIECE))

    def test_file_offset_shifts_the_indices(self):
        # A second file starting at piece 3 of the same torrent.
        entry = _entry(5 * PIECE, offset=3 * PIECE)
        self.assertEqual(stream_mod.StreamEngine.piece_span(entry, 0, 10, PIECE),
                         (3, 3))
        self.assertEqual(
            stream_mod.StreamEngine.piece_span(entry, PIECE - 10, 20, PIECE),
            (3, 4))

    def test_bad_inputs_return_none(self):
        entry = _entry(4 * PIECE)
        self.assertIsNone(stream_mod.StreamEngine.piece_span(entry, 0, 0, PIECE))
        self.assertIsNone(stream_mod.StreamEngine.piece_span(entry, 0, 10, 0))
        self.assertIsNone(stream_mod.StreamEngine.piece_span(_entry(0), 0, 10, PIECE))

    def test_missing_pieces_match_the_bitfield(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(FakeRPC([_torrent({0, 1, 3}, 4, done_bytes=0)]), tmp)
            torrent = engine._torrent(HASH)
            entry = engine._file_entry(torrent, 0)
            self.assertEqual(engine.missing_pieces(torrent, entry, 0, 4 * PIECE), [2])
            self.assertFalse(engine.range_present(torrent, entry, 0, 4 * PIECE))
            self.assertTrue(engine.range_present(torrent, entry, 0, 2 * PIECE))

    def test_complete_file_never_waits_on_its_partial_piece(self):
        # bytesCompleted covers the file, but the short tail piece has no bit.
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(FakeRPC([
                _torrent({0, 1}, 3, file_len=2 * PIECE + 10, done_bytes=2 * PIECE + 10),
            ]), tmp)
            torrent = engine._torrent(HASH)
            entry = engine._file_entry(torrent, 0)
            self.assertEqual(engine.missing_pieces(torrent, entry, 2 * PIECE, 10), [])

    def test_missing_pieces_fall_back_to_the_byte_counter(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(FakeRPC([
                _torrent(set(), 4, bitfield=False, done_bytes=0),
            ]), tmp)
            torrent = engine._torrent(HASH)
            entry = engine._file_entry(torrent, 0)
            self.assertEqual(engine.missing_pieces(torrent, entry, 0, 2 * PIECE), [0, 1])


# ------------------------------------------------------------------- the wait
class WaitTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        patcher = mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.01)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_present_bytes_return_immediately_without_a_nudge(self):
        rpc = FakeRPC([_torrent({0, 1}, 8, done_bytes=2 * PIECE)])
        engine = _engine(rpc, self.tmp)

        started = time.monotonic()
        ok = engine.wait_for_range(HASH, 0, 0, 2 * PIECE, timeout=5.0)
        elapsed = time.monotonic() - started

        self.assertTrue(ok)
        self.assertLess(elapsed, 0.2, "a present range must not sleep")
        self.assertEqual(rpc.set_calls, [], "nothing missing, nothing to prioritise")
        self.assertEqual(engine._waits, {}, "the registry must be left clean")

    def test_missing_bytes_wait_then_succeed_and_nudge_once(self):
        rpc = FakeRPC([
            _torrent({0}, 8, done_bytes=PIECE),          # piece 1 still missing
            _torrent({0, 1}, 8, done_bytes=2 * PIECE),   # it lands
        ], advance_after=2)
        engine = _engine(rpc, self.tmp)

        ok = engine.wait_for_range(HASH, 0, 0, 2 * PIECE, timeout=0.4)

        self.assertTrue(ok)
        sequential = [args for method, args in rpc.set_calls
                      if args.get("sequential_download")]
        priority = [args for method, args in rpc.set_calls
                    if args.get("priority-high")]
        self.assertEqual(len(sequential), 1, "sequential download enabled once")
        self.assertEqual(len(priority), 1, "one nudge per wait, not per poll")
        self.assertEqual(priority[0]["priority-high"], [0])
        self.assertEqual(priority[0]["files-wanted"], [0])

    def test_never_appearing_bytes_give_up_inside_the_bound(self):
        rpc = FakeRPC([_torrent({0}, 8, done_bytes=PIECE)])
        engine = _engine(rpc, self.tmp)

        started = time.monotonic()
        ok = engine.wait_for_range(HASH, 0, 0, 2 * PIECE, timeout=0.4)
        elapsed = time.monotonic() - started

        self.assertFalse(ok)
        self.assertGreaterEqual(elapsed, 0.35, "it must actually wait")
        self.assertLess(elapsed, 1.5, "and stop at the deadline")

    def test_rpc_errors_during_the_nudge_do_not_break_the_wait(self):
        # Pieces land on the second snapshot; every torrent-set blows up.
        rpc = FakeRPC([_torrent({0}, 8, done_bytes=PIECE),
                       _torrent({0, 1}, 8, done_bytes=2 * PIECE)],
                      advance_after=2, set_raises=True)
        engine = _engine(rpc, self.tmp)

        ok = engine.wait_for_range(HASH, 0, 0, 2 * PIECE, timeout=0.4)

        self.assertTrue(ok)
        self.assertTrue(rpc.set_calls, "the nudge was attempted")
        self.assertEqual(engine._waits, {})

    def test_rpc_errors_while_probing_are_not_fatal(self):
        rpc = FakeRPC([_torrent({0}, 8, done_bytes=PIECE)])
        rpc.torrent = mock.Mock(side_effect=TransmissionError("torrent-get: offline"))
        engine = _engine(rpc, self.tmp)

        ok = engine.wait_for_range(HASH, 0, 0, 2 * PIECE, timeout=0.3)

        self.assertFalse(ok)
        self.assertEqual(engine._waits, {})

    def test_concurrent_waits_share_one_poll_loop(self):
        calls = []

        def probe():
            calls.append(1)
            return len(calls) >= 3

        engine = _engine(FakeRPC([_torrent({0}, 1)]), self.tmp)
        with mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.2):
            results = []

            def run():
                results.append(engine._coalesce(("shared",), probe, 2.0))

            leader = threading.Thread(target=run)
            leader.start()
            time.sleep(0.05)                 # let the leader take the loop
            follower = threading.Thread(target=run)
            follower.start()
            leader.join(5)
            follower.join(5)

        self.assertEqual(results, [True, True])
        # 3 probes for the leader; the follower joins instead of polling.
        self.assertLessEqual(len(calls), 4, "the follower must not run its own loop")

    def test_zero_length_range_is_trivially_ready(self):
        engine = _engine(FakeRPC([_torrent({0}, 1)]), self.tmp)
        self.assertTrue(engine.wait_for_range(HASH, 0, 0, 0, timeout=0.1))


# --------------------------------------------------------- HLS artefact waits
class HlsArtifactTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.engine = _engine(FakeRPC([_torrent({0}, 8, done_bytes=PIECE)]), self.tmp)
        self.out_dir = self.engine._hls_out_dir(HASH, 0)
        os.makedirs(self.out_dir, exist_ok=True)
        patcher = mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.01)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _touch(self, name, body=b"x" * 64):
        path = os.path.join(self.out_dir, name)
        with open(path, "wb") as fh:
            fh.write(body)
        return path

    def test_existing_segment_is_returned_without_waiting(self):
        path = self._touch("seg00000.m4s")
        started = time.monotonic()
        self.assertEqual(self.engine.hls_ready_file(HASH, 0, "seg00000.m4s", timeout=5),
                         path)
        self.assertLess(time.monotonic() - started, 0.2)

    def test_segment_appearing_while_waiting_is_returned(self):
        _register_alive(self.engine, self.out_dir)

        def produce():
            time.sleep(0.15)
            self._touch("seg00000.m4s")

        worker = threading.Thread(target=produce)
        worker.start()
        path = self.engine.hls_ready_file(HASH, 0, "seg00000.m4s", timeout=2.0)
        worker.join(2)

        self.assertTrue(os.path.isfile(path))

    def test_segment_that_never_appears_raises_for_a_503(self):
        _register_alive(self.engine, self.out_dir)   # alive but never writes

        started = time.monotonic()
        with self.assertRaises(FileNotFoundError):
            self.engine.hls_ready_file(HASH, 0, "seg00042.m4s", timeout=0.4)

        self.assertGreaterEqual(time.monotonic() - started, 0.35)
        self.assertEqual(self.engine._hls.get(KEY) is not None, True,
                         "a slow request must not drop the ffmpeg session")

    def test_dead_remuxer_short_circuits_the_wait(self):
        # No session registered: nothing can produce the file, so answer now.
        started = time.monotonic()
        with self.assertRaises(FileNotFoundError):
            self.engine.hls_ready_file(HASH, 0, "seg00042.m4s", timeout=5.0)
        self.assertLess(time.monotonic() - started, 0.5)

    def test_traversal_name_is_rejected(self):
        with self.assertRaises(FileNotFoundError):
            self.engine.hls_ready_file(HASH, 0, "../index.m3u8", timeout=0.1)


# ------------------------------------------------------------ playlist honesty
class PlaylistTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.engine = _engine(FakeRPC([_torrent({0}, 8)]), self.tmp)
        self.out_dir = self.engine._hls_out_dir(HASH, 0)
        os.makedirs(self.out_dir, exist_ok=True)

    def _touch(self, name):
        path = os.path.join(self.out_dir, name)
        with open(path, "wb") as fh:
            fh.write(b"x" * 32)
        return path

    def _playlist(self, body):
        with open(os.path.join(self.out_dir, "index.m3u8"), "w", encoding="utf-8") as fh:
            fh.write(body)

    def test_only_segments_present_on_disk_are_listed(self):
        self._touch("init.mp4")
        self._touch("seg00000.m4s")
        self._touch("seg00002.m4s")          # seg00001 is still being written
        self._playlist(
            "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n"
            "#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n"
            '#EXT-X-MAP:URI="init.mp4"\n'
            "#EXTINF:4.000000,\nseg00000.m4s\n"
            "#EXTINF:4.000000,\nseg00001.m4s\n"
            "#EXTINF:4.000000,\nseg00002.m4s\n"
            "#EXT-X-ENDLIST\n")

        text = self.engine.served_playlist(HASH, 0)

        self.assertIn("\nseg00000.m4s", text)
        self.assertNotIn("seg00001.m4s", text, "never advertise a fragment that is not there")
        # Truncated at the gap: an EVENT playlist must stay a growing prefix.
        self.assertNotIn("seg00002.m4s", text)
        self.assertEqual(text.count("#EXTINF:"), 1)
        self.assertNotIn("#EXT-X-ENDLIST", text, "a truncated playlist is still open")
        self.assertIn('URI="init.mp4"', text)

    def test_complete_playlist_round_trips_unchanged(self):
        self._touch("init.mp4")
        self._touch("seg00000.m4s")
        self._touch("seg00001.m4s")
        raw = ("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n"
               "#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n"
               '#EXT-X-MAP:URI="init.mp4"\n'
               "#EXTINF:4.000000,\nseg00000.m4s\n"
               "#EXTINF:1.000000,\nseg00001.m4s\n"
               "#EXT-X-ENDLIST\n")
        self._playlist(raw)

        self.assertEqual(self.engine.served_playlist(HASH, 0), raw)

    def test_playlist_with_nothing_usable_is_a_legal_empty_event(self):
        self._playlist(
            "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n"
            "#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n"
            "#EXTINF:4.000000,\nseg00000.m4s\n"
            "#EXT-X-ENDLIST\n")

        text = self.engine.served_playlist(HASH, 0)

        self.assertTrue(text.startswith("#EXTM3U"))
        self.assertIn("#EXT-X-PLAYLIST-TYPE:EVENT", text)
        self.assertNotIn("#EXTINF", text, "no fragment may be advertised")
        self.assertNotIn("seg00000.m4s", text)
        self.assertNotIn("#EXT-X-ENDLIST", text, "an empty playlist must stay open")

    def test_missing_init_segment_serves_the_empty_playlist(self):
        """No init segment means no playable fragment, so nothing is advertised."""
        self._touch("seg00000.m4s")
        self._playlist(
            "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n"
            "#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n"
            '#EXT-X-MAP:URI="init.mp4"\n'
            "#EXTINF:4.000000,\nseg00000.m4s\n")

        text = self.engine.served_playlist(HASH, 0)

        self.assertNotIn("#EXT-X-MAP", text)
        self.assertNotIn("#EXTINF", text)
        self.assertIn("#EXT-X-PLAYLIST-TYPE:EVENT", text)

    def test_missing_playlist_raises_after_the_bound(self):
        with mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.01):
            started = time.monotonic()
            with self.assertRaises(FileNotFoundError):
                self.engine.served_playlist(HASH, 0, timeout=0.3)
        self.assertLess(time.monotonic() - started, 1.5)

    def test_cold_start_waits_for_the_head_bytes_then_serves_the_playlist(self):
        """No playlist yet: the request waits for the header pieces, not 404s."""
        rpc = FakeRPC([
            _torrent({0}, 4, done_bytes=PIECE),                    # piece 1 missing
            _torrent({0, 1, 2, 3}, 4, done_bytes=4 * PIECE),       # it lands
        ], advance_after=3)
        engine = _engine(rpc, self.tmp)
        out_dir = engine._hls_out_dir(HASH, 0)
        os.makedirs(out_dir, exist_ok=True)
        _register_alive(engine, out_dir)      # ensure_hls would have done this

        def produce():
            time.sleep(0.15)
            with open(os.path.join(out_dir, "init.mp4"), "wb") as fh:
                fh.write(b"i" * 32)
            with open(os.path.join(out_dir, "seg00000.m4s"), "wb") as fh:
                fh.write(b"s" * 32)
            with open(os.path.join(out_dir, "index.m3u8"), "w", encoding="utf-8") as fh:
                fh.write("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n"
                         '#EXT-X-MAP:URI="init.mp4"\n'
                         "#EXTINF:4.000000,\nseg00000.m4s\n")

        worker = threading.Thread(target=produce)
        worker.start()
        with mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.01), \
                mock.patch.object(stream_mod, "SEGMENT_HEAD_BYTES", 2 * PIECE):
            text = engine.served_playlist(HASH, 0, timeout=2.0)
        worker.join(2)

        self.assertIn("seg00000.m4s", text)
        self.assertIn("#EXTINF:4.000000,", text)
        self.assertGreaterEqual(rpc.gets, 2, "the header pieces were polled")

    def test_torn_write_is_not_served_as_a_playlist(self):
        self._touch("seg00000.m4s")
        # Caught mid-write: the parser must not hand this to hls.js.
        self._playlist("#EXTM3U\n#EXT-X-VERSION:7\n"
                       "#EXTINF:4.000000,\nseg00000.m4s\n")

        text = self.engine.served_playlist(HASH, 0)

        self.assertEqual(text, stream_mod.EMPTY_VIDEO_PLAYLIST)
        self.assertNotIn("seg00000.m4s", text)


# --------------------------------------------------------------- HTTP answers
class _StubEngine:
    """Just enough engine for the handler: every artefact is missing."""

    hls_dir = tempfile.mkdtemp()

    def ensure_hls(self, hash_str, index):
        return os.path.join(self.hls_dir, "index.m3u8")

    def hls_ready_file(self, hash_str, index, name, **kwargs):
        raise FileNotFoundError(name)

    def served_playlist(self, hash_str, index):
        raise FileNotFoundError("index.m3u8")

    def master_playlist(self, hash_str, index):
        return "#EXTM3U\n"


class HttpWaitAnswerTest(unittest.TestCase):
    """The 503 + Retry-After contract the player retries on."""

    def setUp(self):
        self.httpd = main_mod.Server(("127.0.0.1", 0), main_mod.Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.base = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        for name in ("log_request", "log_error"):
            patcher = mock.patch.object(main_mod.Handler, name, lambda *a, **k: None)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _get(self, path):
        try:
            with urllib.request.urlopen(self.base + path, timeout=10) as resp:
                return resp.status, dict(resp.headers), resp.read()
        except urllib.error.HTTPError as exc:
            body = exc.read()
            status, headers = exc.code, dict(exc.headers)
            exc.close()
            return status, headers, body

    def test_missing_segment_is_503_with_retry_after(self):
        stub = _StubEngine()
        with mock.patch.object(main_mod, "ENGINE", stub):
            status, headers, body = self._get("/hls/%s/0/seg00001.m4s" % HASH)

        self.assertEqual(status, 503)
        self.assertEqual(headers.get("Retry-After"), main_mod.SEGMENT_RETRY_AFTER)
        self.assertIn(b"segment not ready", body)

    def test_missing_playlist_is_503_too(self):
        stub = _StubEngine()
        with mock.patch.object(main_mod, "ENGINE", stub):
            status, headers, _body = self._get("/hls/%s/0/index.m3u8" % HASH)

        self.assertEqual(status, 503)
        self.assertIn("Retry-After", headers)

    def test_unknown_file_index_is_404_not_503(self):
        class _Rpc:
            def torrent(self, hash_str):
                return {"files": [{"name": "episode.mkv", "length": 1024}]}

        with mock.patch.object(main_mod, "ENGINE", _StubEngine()), \
                mock.patch.object(main_mod, "RPC", _Rpc()):
            status, _headers, body = self._get("/hls/%s/3/seg00001.m4s" % HASH)

        self.assertEqual(status, 404)
        self.assertIn(b"file not found", body)

    def test_unknown_torrent_is_404_not_503(self):
        class _Rpc:
            def torrent(self, hash_str):
                raise KeyError(hash_str)

        with mock.patch.object(main_mod, "ENGINE", _StubEngine()), \
                mock.patch.object(main_mod, "RPC", _Rpc()):
            status, _headers, _body = self._get("/hls/%s/0/seg00001.m4s" % HASH)

        self.assertEqual(status, 404)

    def test_ready_playlist_is_served_as_an_event_playlist(self):
        class _Ready(_StubEngine):
            def served_playlist(self, hash_str, index):
                return stream_mod.EMPTY_VIDEO_PLAYLIST

        with mock.patch.object(main_mod, "ENGINE", _Ready()):
            status, headers, body = self._get("/hls/%s/0/index.m3u8" % HASH)

        self.assertEqual(status, 200)
        self.assertIn("mpegurl", headers.get("Content-Type", ""))
        self.assertIn(b"#EXT-X-PLAYLIST-TYPE:EVENT", body)
        self.assertEqual(headers.get("Cache-Control"), "no-store")

    def test_traversal_name_is_404(self):
        stub = _StubEngine()
        with mock.patch.object(main_mod, "ENGINE", stub):
            status, _headers, _body = self._get(
                "/hls/{}/0/..%2f..%2fetc%2fpasswd".format(HASH))

        self.assertEqual(status, 404)

    def test_real_engine_answers_503_inside_the_bound(self):
        """End to end: the pieces never arrive, the request still ends in 503."""
        tmp = tempfile.mkdtemp()
        rpc = FakeRPC([_torrent({0}, 8, done_bytes=PIECE)])
        engine = stream_mod.StreamEngine(rpc, tmp, tmp, "http://127.0.0.1:8080")
        engine.ensure_hls = lambda *a, **k: None       # never spawn ffmpeg here
        _register_alive(engine, engine._hls_out_dir(HASH, 0))

        with mock.patch.object(main_mod, "ENGINE", engine), \
                mock.patch.object(stream_mod, "SEGMENT_WAIT_TIMEOUT", 0.4), \
                mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.01):
            started = time.monotonic()
            status, headers, _body = self._get("/hls/%s/0/seg00001.m4s" % HASH)
            elapsed = time.monotonic() - started

        self.assertEqual(status, 503)
        self.assertEqual(headers.get("Retry-After"), main_mod.SEGMENT_RETRY_AFTER)
        self.assertGreaterEqual(elapsed, 0.35, "the request waited for the bytes")
        self.assertLess(elapsed, 3.0, "and gave up inside the bound")
        self.assertIn(KEY, engine._hls, "the session was not dropped")


if __name__ == "__main__":
    unittest.main(verbosity=2)
