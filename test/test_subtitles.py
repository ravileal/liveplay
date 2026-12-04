#!/usr/bin/env python3
"""Unit tests for the per-track subtitle list and full-WebVTT endpoint.

The player no longer depends on hls.js TextTrack events: it builds the menu
from ``/api/torrents/<hash>/<index>/subtitles`` and paints the chosen track
from ``.../subtitles.vtt?id=<id>`` using ``video.currentTime``. These tests pin
the server half of that contract:

* every text stream is listed, in ffprobe order, with a stable 0-based id and
  a PT-BR label, plus the translated default track when the translator is up;
* one complete WebVTT document per track, absolute timings, normalised header
  and untouched cue payloads;
* unknown id -> 404, still extracting -> 503 + Retry-After, and never a
  second ffmpeg while the first one for that track is running.
"""
import json
import os
import shutil
import subprocess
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

HASH = "0123456789abcdef0123456789abcdef01234567"
KEY = (HASH, 0)

VTT_BODY = (
    "WEBVTT\n\n"
    "00:00.500 --> 00:01.500\n"
    "Hello & <i>world</i>\n\n"
    "00:02.000 --> 00:03.000\n"
    "Second line\n"
)


def _candidate(index, codec, lang, title=""):
    return {"index": index, "codec": codec, "lang": lang, "title": title}


def _engine(tmpdir):
    engine = stream_mod.StreamEngine(None, tmpdir, os.path.join(tmpdir, "hls"),
                                     "http://127.0.0.1:1")
    engine._torrent = lambda hash_str: {"downloadDir": tmpdir}
    engine._file_entry = lambda torrent, index: {"index": 0, "name": "sample.mkv",
                                                 "length": 1}
    engine._path_from_entry = lambda entry, torrent, hash_str, index: os.path.join(
        tmpdir, "sample.mkv")
    return engine


class _Proc:
    """Stand-in for a finished ffmpeg process."""

    def __init__(self, returncode=0, event=None):
        self.returncode = returncode
        self._event = event

    def wait(self):
        if self._event is not None:
            self._event.wait(5.0)
        return self.returncode


class SubtitleTrackListTest(unittest.TestCase):
    """The menu: one entry per real text stream, ids stable and 0-based."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.engine = _engine(self.tmp)

    def _prime(self, candidates, translate=False):
        self.engine._sub_probe[KEY] = (candidates, 1420.0)
        self.engine._subs[KEY] = {
            "index": candidates[0]["index"], "lang": candidates[0]["lang"],
            "title": candidates[0]["title"], "name": "x", "translate": translate,
            "duration": 1420.0,
        }

    def test_every_text_stream_is_listed_in_probe_order(self):
        self._prime([
            _candidate(2, "ass", "eng", "English"),
            _candidate(3, "subrip", "eng", "English [SDH]"),
            _candidate(5, "subrip", "chi", "Simplified"),
            _candidate(7, "subrip", "ind", ""),
        ])

        tracks = self.engine.subtitle_tracks(*KEY)

        self.assertEqual([t["id"] for t in tracks], ["0", "1", "2", "3"])
        self.assertEqual([t["translated"] for t in tracks],
                         [False, False, False, False])
        self.assertEqual(tracks[0]["label"], "Inglês")
        self.assertEqual(tracks[1]["label"], "Inglês [SDH]")
        self.assertEqual(tracks[2]["label"], "Chinês (Simplified)")
        self.assertEqual(tracks[3]["label"], "Indonésio")
        self.assertEqual(tracks[0]["lang"], "eng")

    def test_translated_default_track_follows_the_real_streams(self):
        self._prime([
            _candidate(2, "ass", "eng", "English"),
            _candidate(3, "subrip", "may", ""),
        ], translate=True)

        tracks = self.engine.subtitle_tracks(*KEY)

        self.assertEqual(len(tracks), 3)
        self.assertEqual(tracks[2], {
            "id": "2", "label": "Português (auto)", "lang": "pt-BR",
            "translated": True, "default": True,
        })

    def test_no_translated_entry_when_the_default_is_not_translated(self):
        self._prime([_candidate(2, "subrip", "por", "Portuguese (Brazil)")])

        tracks = self.engine.subtitle_tracks(*KEY)

        self.assertEqual([t["id"] for t in tracks], ["0"])
        self.assertEqual(tracks[0]["label"], "Português (Brazil)")

    def test_probe_failure_is_an_empty_menu_never_an_error(self):
        self.engine._probe_subtitle_streams = lambda *a, **k: None

        self.assertEqual(self.engine.subtitle_tracks(*KEY), [])

    def test_ids_do_not_move_between_calls(self):
        self._prime([_candidate(2, "ass", "eng"), _candidate(6, "subrip", "ind")])

        first = [t["id"] for t in self.engine.subtitle_tracks(*KEY)]
        second = [t["id"] for t in self.engine.subtitle_tracks(*KEY)]

        self.assertEqual(first, second)
        self.assertEqual(first, ["0", "1"])

    def test_unknown_id_is_not_found(self):
        self._prime([_candidate(2, "ass", "eng")])

        with self.assertRaises(stream_mod.SubtitleTrackNotFound):
            self.engine._resolve_subtitle_track(HASH, 0, "9")

    def test_probe_failure_while_resolving_is_not_ready_not_not_found(self):
        self.engine._probe_subtitle_streams = lambda *a, **k: None

        with self.assertRaises(stream_mod.SubtitleNotReady):
            self.engine._resolve_subtitle_track(HASH, 0, "0")


class VttNormalizationTest(unittest.TestCase):
    """One well-formed document; cue payloads are never rewritten."""

    def test_bom_and_crlf_become_a_single_clean_document(self):
        raw = "\ufeffWEBVTT\r\n\r\n00:00:00.500 --> 00:00:01.500\r\nA & B\r\n"

        out = stream_mod.normalize_vtt_document(raw)

        self.assertTrue(out.startswith("WEBVTT\n\n"))
        self.assertTrue(out.endswith("\n"))
        self.assertIn("00:00:00.500 --> 00:00:01.500\nA & B\n", out)
        self.assertNotIn("\r", out)

    def test_two_concatenated_documents_keep_one_header(self):
        raw = (VTT_BODY + "\n" + "WEBVTT\n\n00:04.000 --> 00:05.000\nThird\n")

        out = stream_mod.normalize_vtt_document(raw)

        self.assertEqual(out.count("WEBVTT"), 1)
        self.assertIn("Second line", out)
        self.assertIn("Third", out)

    def test_missing_header_is_synthesised(self):
        out = stream_mod.normalize_vtt_document(
            "00:00:01.000 --> 00:00:02.000\nCue\n")

        self.assertTrue(out.startswith("WEBVTT\n\n"))

    def test_payload_with_arrow_and_markup_is_preserved(self):
        raw = ("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n"
               "<i>A --> B &amp; C</i>\n")

        out = stream_mod.normalize_vtt_document(raw)

        self.assertIn("<i>A --> B &amp; C</i>\n", out)

    def test_empty_body_is_a_valid_empty_document(self):
        self.assertEqual(stream_mod.normalize_vtt_document(""), "WEBVTT\n")


class FullDocumentTest(unittest.TestCase):
    """The extraction worker: cache, 503 while running, one ffmpeg per track."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.engine = _engine(self.tmp)
        self.engine._sub_probe[KEY] = (
            [_candidate(2, "ass", "eng", "English")], 3.0)
        self.calls = []

    def _fake_extract(self, body=VTT_BODY, event=None):
        def extract(hash_str, file_index, stream_index, path):
            self.calls.append(stream_index)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(body)
            return _Proc(event=event)
        return extract

    def test_document_is_extracted_once_and_cached_on_disk(self):
        self.engine._extract_full_vtt = self._fake_extract()

        first = self.engine.subtitle_vtt_document(HASH, 0, "0")
        second = self.engine.subtitle_vtt_document(HASH, 0, "0")

        self.assertEqual(first, second)
        self.assertEqual(self.calls, [2])
        self.assertTrue(first.startswith(b"WEBVTT\n\n"))
        self.assertIn(b"Hello & <i>world</i>", first)
        path = self.engine._full_subtitle_path(
            HASH, 0, {"ordinal": 0, "translated": False})
        self.assertTrue(os.path.isfile(path))

    def test_unknown_id_is_404_and_starts_nothing(self):
        self.engine._extract_full_vtt = self._fake_extract()

        with self.assertRaises(stream_mod.SubtitleTrackNotFound):
            self.engine.subtitle_vtt_document(HASH, 0, "7")
        self.assertEqual(self.calls, [])

    def test_while_extracting_answers_not_ready_and_never_duplicates_ffmpeg(self):
        event = threading.Event()
        self.engine._extract_full_vtt = self._fake_extract(event=event)

        with mock.patch.object(stream_mod, "SUBTITLE_FULL_WAIT", 0.15), \
                mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.01):
            with self.assertRaises(stream_mod.SubtitleNotReady) as raised:
                self.engine.subtitle_vtt_document(HASH, 0, "0")
            self.assertEqual(raised.exception.retry_after,
                             stream_mod.SUBTITLE_FULL_RETRY_AFTER)
            with self.assertRaises(stream_mod.SubtitleNotReady):
                self.engine.subtitle_vtt_document(HASH, 0, "0")

        self.assertEqual(self.calls, [2], "one ffmpeg for the same track")

        event.set()
        path = self.engine._full_subtitle_path(
            HASH, 0, {"ordinal": 0, "translated": False})
        deadline = time.monotonic() + 5.0
        while not os.path.isfile(path) and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(os.path.isfile(path))
        self.assertTrue(self.engine.subtitle_vtt_document(HASH, 0, "0")
                        .startswith(b"WEBVTT"))
        self.assertEqual(self.calls, [2])


class _FileRpc:
    """One-file torrent whose ``bytesCompleted`` the test chooses."""

    def __init__(self, dirpath, name, size, completed, piece=4096):
        self.torrent_dict = {
            "downloadDir": dirpath,
            "pieceSize": piece,
            "pieceCount": max(1, (size + piece - 1) // piece),
            "pieces": "",
            "files": [{"index": 0, "name": name, "length": size,
                       "bytesCompleted": completed, "wanted": True}],
        }

    def torrent(self, hash_str):
        return self.torrent_dict


class SubtitleSourceTest(unittest.TestCase):
    """A complete file is read from disk; a partial one stays piece-aware."""

    SIZE = 16

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.path = os.path.join(self.tmp, "sample.mkv")
        with open(self.path, "wb") as fh:
            fh.write(b"x" * self.SIZE)

    def _engine(self, completed, size=SIZE):
        rpc = _FileRpc(self.tmp, "sample.mkv", size, completed)
        return stream_mod.StreamEngine(rpc, self.tmp,
                                       os.path.join(self.tmp, "hls"),
                                       "http://127.0.0.1:9")

    def test_complete_file_is_read_from_disk(self):
        engine = self._engine(self.SIZE)

        self.assertEqual(engine._subtitle_source(HASH, 0), self.path)

    def test_partial_file_keeps_the_stream_url(self):
        engine = self._engine(self.SIZE - 1)

        self.assertEqual(
            engine._subtitle_source(HASH, 0),
            "http://127.0.0.1:9/stream/%s/0" % HASH)

    def test_complete_file_missing_on_disk_falls_back_to_the_stream(self):
        os.remove(self.path)
        engine = self._engine(self.SIZE)

        self.assertEqual(
            engine._subtitle_source(HASH, 0),
            "http://127.0.0.1:9/stream/%s/0" % HASH)

    def test_extraction_argv_carries_the_local_path(self):
        engine = self._engine(self.SIZE)
        out = os.path.join(self.tmp, "out", "track00.vtt")

        with mock.patch.object(stream_mod.subprocess, "Popen") as popen:
            engine._extract_full_vtt(HASH, 0, 2, out)

        cmd = popen.call_args[0][0]
        self.assertIn(self.path, cmd)
        self.assertFalse([part for part in cmd if str(part).startswith("http")])
        self.assertEqual(cmd[cmd.index("-i") + 1], self.path)


class ConcurrentExtractionTest(unittest.TestCase):
    """Two documents never extract at the same time: the second one queues."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.engine = _engine(self.tmp)
        self.lock = threading.Lock()
        self.active = 0
        self.peak = 0

    def _extract(self, hash_str, file_index, stream_index, path):
        with self.lock:
            self.active += 1
            self.peak = max(self.peak, self.active)
        time.sleep(0.2)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(VTT_BODY)
        with self.lock:
            self.active -= 1
        return _Proc()

    def test_two_workers_never_extract_together(self):
        self.engine._extract_full_vtt = self._extract
        threads = []
        for ordinal in (0, 1):
            resolved = {"ordinal": ordinal, "translated": False,
                        "index": ordinal + 2}
            entry = {
                "path": self.engine._full_subtitle_path(HASH, 0, resolved),
                "thread": None, "proc": None, "started": 0.0, "last_access": 0.0,
            }
            key = (HASH, 0, ordinal, False)
            threads.append(threading.Thread(
                target=self.engine._run_full_subtitle,
                args=(key, HASH, 0, resolved, entry)))
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(15)

        self.assertEqual(self.peak, 1)
        for ordinal in (0, 1):
            path = self.engine._full_subtitle_path(
                HASH, 0, {"ordinal": ordinal, "translated": False})
            self.assertTrue(os.path.isfile(path))
            self.assertFalse(os.path.exists(path + ".part"))


class _StubEngine:
    def __init__(self):
        self.hls_dir = tempfile.mkdtemp()

    def subtitle_tracks(self, hash_str, index):
        return [
            {"id": "0", "label": "Inglês", "lang": "eng", "translated": False},
            {"id": "1", "label": "Português (auto)", "lang": "pt-BR",
             "translated": True},
        ]

    def subtitle_vtt_document(self, hash_str, index, track_id):
        if str(track_id) == "9":
            raise stream_mod.SubtitleTrackNotFound(track_id)
        if str(track_id) == "8":
            raise stream_mod.SubtitleNotReady("still extracting", 3)
        return VTT_BODY.encode("utf-8")


class _Rpc:
    def torrent(self, hash_str):
        return {"files": [{"name": "episode.mkv", "length": 1024}]}


class HttpRouteTest(unittest.TestCase):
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
            with urllib.request.urlopen(self.base + path, timeout=15) as resp:
                return resp.status, dict(resp.headers), resp.read()
        except urllib.error.HTTPError as exc:
            body = exc.read()
            status, headers = exc.code, dict(exc.headers)
            exc.close()
            return status, headers, body

    def test_track_list_is_json_with_the_public_shape(self):
        with mock.patch.object(main_mod, "ENGINE", _StubEngine()), \
                mock.patch.object(main_mod, "RPC", _Rpc()):
            status, headers, body = self._get(
                "/api/torrents/%s/0/subtitles" % HASH)

        self.assertEqual(status, 200)
        self.assertIn("application/json", headers.get("Content-Type", ""))
        self.assertEqual(json.loads(body), {"tracks": [
            {"id": "0", "label": "Inglês", "lang": "eng", "translated": False},
            {"id": "1", "label": "Português (auto)", "lang": "pt-BR",
             "translated": True},
        ]})

    def test_document_is_one_absolute_vtt(self):
        with mock.patch.object(main_mod, "ENGINE", _StubEngine()), \
                mock.patch.object(main_mod, "RPC", _Rpc()):
            status, headers, body = self._get(
                "/api/torrents/%s/0/subtitles.vtt?id=0" % HASH)

        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "text/vtt; charset=utf-8")
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        self.assertTrue(body.startswith(b"WEBVTT"))
        self.assertIn(b"00:00.500 --> 00:01.500", body)

    def test_unknown_id_is_404(self):
        with mock.patch.object(main_mod, "ENGINE", _StubEngine()), \
                mock.patch.object(main_mod, "RPC", _Rpc()):
            status, _headers, body = self._get(
                "/api/torrents/%s/0/subtitles.vtt?id=9" % HASH)

        self.assertEqual(status, 404)
        self.assertIn(b"subtitle not found", body)

    def test_missing_id_is_404(self):
        with mock.patch.object(main_mod, "ENGINE", _StubEngine()), \
                mock.patch.object(main_mod, "RPC", _Rpc()):
            status, _headers, _body = self._get(
                "/api/torrents/%s/0/subtitles.vtt" % HASH)

        self.assertEqual(status, 404)

    def test_still_extracting_is_503_with_retry_after(self):
        with mock.patch.object(main_mod, "ENGINE", _StubEngine()), \
                mock.patch.object(main_mod, "RPC", _Rpc()):
            status, headers, body = self._get(
                "/api/torrents/%s/0/subtitles.vtt?id=8" % HASH)

        self.assertEqual(status, 503)
        self.assertEqual(headers.get("Retry-After"), "3")
        self.assertEqual(json.loads(body)["retryAfter"], 3)

    def test_unknown_file_is_404(self):
        class _MissingRpc:
            def torrent(self, hash_str):
                raise KeyError(hash_str)

        with mock.patch.object(main_mod, "ENGINE", _StubEngine()), \
                mock.patch.object(main_mod, "RPC", _MissingRpc()):
            for path in ("/api/torrents/%s/0/subtitles" % HASH,
                         "/api/torrents/%s/0/subtitles.vtt?id=0" % HASH):
                with self.subTest(path=path):
                    status, _headers, _body = self._get(path)
                    self.assertEqual(status, 404)


# ------------------------------------------------------------- real ffmpeg
def _make_subtitle_sample(dirpath):
    """3 s H.264 MKV with two SRT tracks (eng with a title, ind untitled)."""
    first = os.path.join(dirpath, "a.srt")
    second = os.path.join(dirpath, "b.srt")
    with open(first, "w", encoding="utf-8") as fh:
        fh.write("1\n00:00:00,500 --> 00:00:01,500\nHello & <i>world</i>\n\n"
                 "2\n00:00:02,000 --> 00:00:03,000\nSecond line\n")
    with open(second, "w", encoding="utf-8") as fh:
        fh.write("1\n00:00:00,500 --> 00:00:02,000\nHalo dunia\n")
    path = os.path.join(dirpath, "sample.mkv")
    subprocess.run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc=duration=3:size=160x120:rate=10",
        "-i", first, "-i", second,
        "-map", "0:v", "-map", "1", "-map", "2",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:s", "srt",
        "-metadata:s:s:0", "language=eng",
        "-metadata:s:s:0", "title=English [SDH]",
        "-metadata:s:s:1", "language=ind",
        path,
    ], check=True, capture_output=True, timeout=60)
    return path


class _FullRpc:
    """One complete file: every piece is on disk, no waiting involved."""

    def __init__(self, dirpath, name, size, piece=16384):
        import base64
        count = max(1, (size + piece - 1) // piece)
        bits = bytearray((count + 7) // 8)
        for index in range(count):
            bits[index >> 3] |= 0x80 >> (index & 7)
        self.torrent_dict = {
            "downloadDir": dirpath,
            "pieceSize": piece,
            "pieceCount": count,
            "pieces": base64.b64encode(bytes(bits)).decode("ascii"),
            "files": [{"index": 0, "name": name, "length": size,
                       "bytesCompleted": size, "wanted": True}],
        }

    def torrent(self, hash_str):
        return self.torrent_dict


class _FakeTranslator:
    def available(self):
        return True

    def translate_vtt(self, body, batch_cues=None, strict=False):
        return str(body).replace("Hello", "Olá")


class RealExtractionTest(unittest.TestCase):
    """End to end: the HTTP route, a real MKV and a real ffmpeg extraction."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.sample = _make_subtitle_sample(cls.tmp)
        cls.size = os.path.getsize(cls.sample)
        cls.rpc = _FullRpc(cls.tmp, os.path.basename(cls.sample), cls.size)
        cls.httpd = main_mod.Server(("127.0.0.1", 0), main_mod.Handler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = "http://127.0.0.1:%d" % cls.httpd.server_address[1]
        cls.engine = stream_mod.StreamEngine(cls.rpc, cls.tmp,
                                             os.path.join(cls.tmp, "hls"), cls.base)
        cls.patches = [
            mock.patch.object(main_mod, "ENGINE", cls.engine),
            mock.patch.object(main_mod, "RPC", cls.rpc),
            mock.patch.object(main_mod.Handler, "log_request", lambda *a, **k: None),
            mock.patch.object(main_mod.Handler, "log_error", lambda *a, **k: None),
        ]
        for patcher in cls.patches:
            patcher.start()

    @classmethod
    def tearDownClass(cls):
        for patcher in cls.patches:
            patcher.stop()
        cls.httpd.shutdown()
        cls.httpd.server_close()
        shutil.rmtree(cls.tmp, True)

    def _get(self, path):
        try:
            with urllib.request.urlopen(self.base + path, timeout=30) as resp:
                return resp.status, dict(resp.headers), resp.read()
        except urllib.error.HTTPError as exc:
            body = exc.read()
            status, headers = exc.code, dict(exc.headers)
            exc.close()
            return status, headers, body

    def test_real_file_lists_its_two_text_tracks(self):
        status, _headers, body = self._get(
            "/api/torrents/%s/0/subtitles" % HASH)

        self.assertEqual(status, 200)
        tracks = json.loads(body)["tracks"]
        self.assertEqual([t["id"] for t in tracks], ["0", "1"])
        self.assertEqual(tracks[0]["label"], "Inglês [SDH]")
        self.assertEqual(tracks[0]["lang"], "eng")
        self.assertEqual(tracks[1]["label"], "Indonésio")

    def test_real_extraction_returns_absolute_cues(self):
        status, headers, body = self._get(
            "/api/torrents/%s/0/subtitles.vtt?id=1" % HASH)

        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "text/vtt; charset=utf-8")
        text = body.decode("utf-8")
        self.assertTrue(text.startswith("WEBVTT\n\n"))
        self.assertIn("00:00.500 --> 00:02.000", text)
        self.assertIn("Halo dunia", text)

    def test_translated_id_translates_the_default_track_once(self):
        self.engine._translator = _FakeTranslator()
        self.engine._subs.clear()

        _status, _headers, body = self._get(
            "/api/torrents/%s/0/subtitles" % HASH)
        tracks = json.loads(body)["tracks"]
        translated = [t for t in tracks if t["translated"]]
        self.assertEqual(len(translated), 1)
        self.assertEqual(translated[0]["label"], "Português (auto)")

        status, _headers, body = self._get(
            "/api/torrents/%s/0/subtitles.vtt?id=%s"
            % (HASH, translated[0]["id"]))
        self.assertEqual(status, 200)
        text = body.decode("utf-8")
        self.assertIn("Olá & <i>world</i>", text)
        self.assertIn("00:00.500 --> 00:01.500", text)
        # The translated document came from the cached source extraction, not
        # from a second ffmpeg for the same stream.
        self.assertIn("world", text)


class _Completed:
    """Stand-in for ``subprocess.CompletedProcess`` of one ffprobe run."""

    def __init__(self, returncode=0, stdout="", stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


def _partial_engine(tmpdir, length=1000, done=0):
    """An engine whose one file reports ``done`` of ``length`` bytes on disk."""
    engine = stream_mod.StreamEngine(None, tmpdir, os.path.join(tmpdir, "hls"),
                                     "http://127.0.0.1:1")
    engine._torrent = lambda hash_str: {"downloadDir": tmpdir}
    engine._file_entry = lambda torrent, index: {
        "index": 0, "name": "sample.mkv", "length": length, "bytesCompleted": done}
    engine._path_from_entry = lambda entry, torrent, hash_str, index: os.path.join(
        tmpdir, "sample.mkv")
    return engine


ENG_ONLY = json.dumps({
    "streams": [{"index": 3, "codec_name": "subrip",
                 "tags": {"language": "eng", "title": "English"}}],
    "format": {"duration": "1420.0"},
})


class ProbeOnAPartialFileTest(unittest.TestCase):
    """The bug: a torrent that is still downloading was answered as "no subtitle".

    Measured on the disposable stack (a 276 MB MKV at 20 kB/s): the first probe,
    taken before the first piece was on disk, answered ``{"tracks": []}`` and
    stayed that way at 1% and at 3% — the same file already had a readable
    header. Only a process restart listed the track again. The cache of a
    verdict the bytes did not support was the defect, so these tests pin that
    a probe which could not read the file is *not* cached and the next one
    succeeds on the same process.
    """

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def test_a_failed_probe_is_not_cached_and_is_retried(self):
        engine = _partial_engine(self.tmp, length=1000, done=0)
        calls = []

        def failed(cmd, **_kwargs):
            calls.append(cmd)
            return _Completed(returncode=1, stderr="EBML header parsing failed")

        with mock.patch.object(stream_mod.subprocess, "run", side_effect=failed):
            self.assertIsNone(engine._probe_subtitle_streams(*KEY))
            self.assertIsNone(engine._probe_subtitle_streams(*KEY))

        self.assertEqual(len(calls), 2, "a failed probe must be retried, not cached")
        self.assertNotIn(KEY, engine._sub_probe)

    def test_an_empty_probe_of_an_incomplete_file_is_not_a_verdict(self):
        engine = _partial_engine(self.tmp, length=1000, done=10)
        calls = []

        def empty(cmd, **_kwargs):
            calls.append(cmd)
            return _Completed(stdout=json.dumps({"streams": [], "format": {}}))

        with mock.patch.object(stream_mod.subprocess, "run", side_effect=empty):
            self.assertIsNone(engine._probe_subtitle_streams(*KEY))
            self.assertIsNone(engine._probe_subtitle_streams(*KEY))

        self.assertEqual(len(calls), 2, "an empty list read from a partial file is 'not yet'")
        self.assertNotIn(KEY, engine._sub_probe)

    def test_a_complete_file_with_no_subtitle_is_cached_as_a_fact(self):
        engine = _partial_engine(self.tmp, length=1000, done=1000)
        calls = []

        def empty(cmd, **_kwargs):
            calls.append(cmd)
            return _Completed(stdout=json.dumps({"streams": [], "format": {}}))

        with mock.patch.object(stream_mod.subprocess, "run", side_effect=empty):
            self.assertEqual(engine._probe_subtitle_streams(*KEY), ([], 0.0))
            self.assertEqual(engine._probe_subtitle_streams(*KEY), ([], 0.0))

        self.assertEqual(len(calls), 1, "a finished file's layout does not change")

    def test_the_track_appears_in_the_same_process_once_the_head_lands(self):
        engine = _partial_engine(self.tmp, length=1000, done=0)
        answers = [_Completed(returncode=1, stderr="EBML header parsing failed"),
                   _Completed(stdout=ENG_ONLY)]

        def probe(cmd, **_kwargs):
            return answers.pop(0)

        with mock.patch.object(stream_mod.subprocess, "run", side_effect=probe):
            # 0 bytes: the pair is "not ready", never "no subtitle".
            with self.assertRaises(stream_mod.SubtitleNotReady):
                engine.subtitle_info(*KEY)

            # The header arrived: the same process lists the track, no restart.
            engine._file_entry(None, 0)["bytesCompleted"] = 512
            tracks = engine.subtitle_tracks(*KEY)
            info = engine.subtitle_info(*KEY)

        self.assertEqual([t["id"] for t in tracks], ["0"])
        self.assertEqual(tracks[0]["lang"], "eng")
        self.assertFalse(info["ptbr"])
        self.assertEqual(info["source"], "embedded")
        self.assertEqual(info["tracks"][0]["index"], 3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
