#!/usr/bin/env python3
"""Testes sem rede do player: tradução por HTTP, fallback e gate de token.

    python3 test/test_translate_http.py        (ou: python3 -m unittest)

Nada aqui abre socket, roda ffmpeg ou fala com o Transmission: o transporte do
translator é injetado, o RPC é um dicionário e o probe de legendas é trocado à
mão. O objetivo é travar duas coisas que quebrariam o player em silêncio:

(a) a reescrita do VTT com as cues traduzidas, preservando cabeçalho, linhas de
    tempo, settings de cue, quantidade e ordem das cues e o markup inline;
(b) o fallback: translator fora do ar (ou resposta inútil) devolve o segmento
    ORIGINAL, nunca um 500 nem um VTT pela metade.
"""

from __future__ import annotations

import os
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(os.path.dirname(HERE), "app")
sys.path.insert(0, APP)

# Sem modelo local nem serviço configurado no import: o engine do teste troca o
# translator à mão e nada é carregado.
os.environ.setdefault("SUB_TRANSLATE", "off")
os.environ.setdefault("TRANSLATOR_MODE", "local")

import main  # noqa: E402
import stream  # noqa: E402
import translate  # noqa: E402
from translate import TRANSLATOR_BATCH_CUES, HttpTranslator  # noqa: E402

VTT = (
    "WEBVTT\n"
    "\n"
    "00:00:01.000 --> 00:00:03.500\n"
    "Hello\n"
    "world\n"
    "\n"
    "00:01:00.000 --> 00:01:02.000 line:90%\n"
    "<i>Don't you dare!</i>\n"
)


def fake_service(translations, delay_failures=0, echo_timing=True):
    """Transport que imita POST /cues, guardando o payload recebido."""
    calls = {"count": 0, "payloads": []}

    def post(url, payload, timeout):
        calls["count"] += 1
        calls["payloads"].append(payload)
        if calls["count"] <= delay_failures:
            raise TimeoutError("translator timed out")
        cues = []
        for cue in payload["cues"]:
            item = {"id": cue["id"], "text": translations[cue["text"]]}
            if echo_timing:
                item["start"] = cue["start"]
                item["end"] = cue["end"]
            cues.append(item)
        return {"cues": cues, "model": "argos-en-pt"}

    return post, calls


TRANSLATIONS = {
    "Hello\nworld": "Olá\nmundo",
    "<i>Don't you dare!</i>": "<i>Não ouse!</i>",
}

EXPECTED = (
    "WEBVTT\n"
    "\n"
    "00:00:01.000 --> 00:00:03.500\n"
    "Olá\n"
    "mundo\n"
    "\n"
    "00:01:00.000 --> 00:01:02.000 line:90%\n"
    "<i>Não ouse!</i>\n"
)


def document_with_cues(count):
    """A WebVTT document with *count* one-line cues ("Line N")."""
    blocks = ["WEBVTT"]
    for n in range(count):
        start = "00:%02d:%02d.000" % (n // 60, n % 60)
        end = "00:%02d:%02d.000" % ((n + 1) // 60, (n + 1) % 60)
        blocks.append("%s --> %s\nLine %d" % (start, end, n))
    return "\n\n".join(blocks) + "\n"


def expected_document_with_cues(count):
    blocks = ["WEBVTT"]
    for n in range(count):
        start = "00:%02d:%02d.000" % (n // 60, n % 60)
        end = "00:%02d:%02d.000" % ((n + 1) // 60, (n + 1) % 60)
        blocks.append("%s --> %s\nLinha %d" % (start, end, n))
    return "\n\n".join(blocks) + "\n"


class HttpTranslatorTest(unittest.TestCase):
    def test_rewrites_cues_and_keeps_timing(self):
        post, calls = fake_service(TRANSLATIONS)
        translator = HttpTranslator("http://translator:8080", 8, poster=post)

        self.assertEqual(translator.translate_vtt(VTT), EXPECTED)
        self.assertEqual(calls["count"], 1)
        self.assertEqual(translator.endpoint, "http://translator:8080/cues")
        sent = calls["payloads"][0]["cues"]
        self.assertEqual([cue["text"] for cue in sent],
                         ["Hello\nworld", "<i>Don't you dare!</i>"])
        self.assertEqual([cue["start"] for cue in sent],
                         ["00:00:01.000", "00:01:00.000"])
        self.assertEqual([cue["end"] for cue in sent],
                         ["00:00:03.500", "00:01:02.000"])
        self.assertEqual([cue["id"] for cue in sent], ["0", "1"])

    def test_cue_identifiers_are_used_as_ids(self):
        body = ("WEBVTT\n\nalpha\n00:00:01.000 --> 00:00:02.000\nHi\n")
        post, calls = fake_service({"Hi": "Oi"})
        translator = HttpTranslator("http://translator:8080", poster=post)

        self.assertEqual(translator.translate_vtt(body),
                         "WEBVTT\n\nalpha\n00:00:01.000 --> 00:00:02.000\nOi\n")
        self.assertEqual(calls["payloads"][0]["cues"][0]["id"], "alpha")

    def test_failure_returns_the_original_segment(self):
        def post(_url, _payload, _timeout):
            raise OSError("connection refused")

        translator = HttpTranslator("http://translator:8080", 0.5, poster=post)
        self.assertEqual(translator.translate_vtt(VTT), VTT)

    def test_retries_once_before_falling_back(self):
        post, calls = fake_service(TRANSLATIONS, delay_failures=1)
        translator = HttpTranslator("http://translator:8080", poster=post)

        self.assertEqual(translator.translate_vtt(VTT), EXPECTED)
        self.assertEqual(calls["count"], 2)

    def test_exhausted_retries_serve_the_original(self):
        post, calls = fake_service(TRANSLATIONS, delay_failures=2)
        translator = HttpTranslator("http://translator:8080", poster=post)

        self.assertEqual(translator.translate_vtt(VTT), VTT)
        self.assertEqual(calls["count"], 2)

    def test_wrong_cue_count_is_not_trusted(self):
        def post(_url, payload, _timeout):
            return {"cues": [{"id": "0", "text": "só uma"}]}

        translator = HttpTranslator("http://translator:8080", poster=post)
        self.assertEqual(translator.translate_vtt(VTT), VTT)

    def test_service_without_url_is_a_no_op(self):
        translator = HttpTranslator("", poster=lambda *a: 1 / 0)
        self.assertFalse(translator.available())
        self.assertEqual(translator.translate_vtt(VTT), VTT)

    def test_empty_text_keeps_the_original_cue(self):
        post, _calls = fake_service({"Hello\nworld": "   ",
                                     "<i>Don't you dare!</i>": "<i>Não ouse!</i>"})
        translator = HttpTranslator("http://translator:8080", poster=post)
        out = translator.translate_vtt(VTT)
        self.assertIn("Hello\nworld", out)
        self.assertIn("<i>Não ouse!</i>", out)

    def test_large_document_is_sent_in_batches(self):
        count = 120
        translations = {"Line %d" % n: "Linha %d" % n for n in range(count)}
        post, calls = fake_service(translations)
        translator = HttpTranslator("http://translator:8080", poster=post)

        out = translator.translate_vtt(document_with_cues(count))

        self.assertGreater(calls["count"], 1)
        sizes = [len(payload["cues"]) for payload in calls["payloads"]]
        self.assertLessEqual(max(sizes), TRANSLATOR_BATCH_CUES)
        # Order is preserved across batches: cue N stays the Nth translated cue.
        self.assertEqual(out, expected_document_with_cues(count))

    def test_batch_size_argument_wins_over_the_constant(self):
        count = 10
        translations = {"Line %d" % n: "Linha %d" % n for n in range(count)}
        post, calls = fake_service(translations)
        translator = HttpTranslator("http://translator:8080", poster=post)

        translator.translate_vtt(document_with_cues(count), batch_cues=3)

        self.assertEqual([len(p["cues"]) for p in calls["payloads"]],
                         [3, 3, 3, 1])

    def test_strict_raises_while_the_default_falls_back(self):
        def post(_url, _payload, _timeout):
            raise OSError("connection refused")

        translator = HttpTranslator("http://translator:8080", poster=post)

        self.assertEqual(translator.translate_vtt(VTT), VTT)
        with self.assertRaises(RuntimeError) as caught:
            translator.translate_vtt(VTT, strict=True)
        self.assertIn("http://translator:8080/cues", str(caught.exception))

    def test_one_failed_batch_never_returns_a_half_translation(self):
        count = 120
        translations = {"Line %d" % n: "Linha %d" % n for n in range(count)}
        post, calls = fake_service(translations)
        real_post = post

        def flaky(url, payload, timeout):
            if calls["count"] >= 2:
                raise TimeoutError("translator timed out")
            return real_post(url, payload, timeout)

        translator = HttpTranslator("http://translator:8080", 1, poster=flaky)
        body = document_with_cues(count)

        self.assertEqual(translator.translate_vtt(body), body)
        with self.assertRaises(RuntimeError):
            translator.translate_vtt(body, strict=True)

    def test_yield_hook_is_called_before_each_batch(self):
        count = 10
        translations = {"Line %d" % n: "Linha %d" % n for n in range(count)}
        post, calls = fake_service(translations)
        translator = HttpTranslator("http://translator:8080", poster=post)
        seen = []

        def hook():
            seen.append(calls["count"])

        translator.translate_vtt(document_with_cues(count), batch_cues=3,
                                 yield_hook=hook)

        # 10 cues / 3 per batch = 4 batches; the hook runs before each one,
        # including the first, so the document can yield before competing.
        self.assertEqual([0, 1, 2, 3], seen)

    def test_subtitle_translator_accepts_yield_hook_for_parity(self):
        translator = translate.SubtitleTranslator("/nonexistent-model-dir")
        with mock.patch.object(translator, "available", return_value=False):
            out = translator.translate_vtt(VTT, yield_hook=lambda: None)
        self.assertEqual(VTT, out)


class DocumentFailurePolicyTest(unittest.TestCase):
    """The strict document path retries then splits; a segment still falls back.

    A whole-document rendition used to be thrown away by ONE slow batch (a
    2064-cue document died at batch 51). Now only a 5-cue batch failing means
    the service is down. The waits between attempts are patched out: the test
    measures the policy, not the clock.
    """

    def setUp(self):
        patcher = mock.patch.object(translate, "DOC_RETRY_DELAYS", (0.0, 0.0))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_one_timeout_retries_the_same_batch(self):
        count = 10
        translations = {"Line %d" % n: "Linha %d" % n for n in range(count)}
        seen = []

        def post(_url, payload, timeout):
            seen.append((payload, timeout))
            if len(seen) == 1:
                raise TimeoutError("translator timed out")
            return {"cues": [{"id": cue["id"], "text": translations[cue["text"]]}
                             for cue in payload["cues"]]}

        translator = HttpTranslator("http://translator:8080", poster=post)

        out = translator.translate_vtt(document_with_cues(count),
                                       batch_cues=count, strict=True)

        self.assertEqual(out, expected_document_with_cues(count))
        self.assertEqual(len(seen), 2)
        self.assertEqual(seen[0][0], seen[1][0], "same batch, sent again")
        self.assertEqual(seen[0][1], translate.DOC_BATCH_TIMEOUT)

    def test_a_batch_that_keeps_failing_is_split_in_halves(self):
        count = 10
        translations = {"Line %d" % n: "Linha %d" % n for n in range(count)}
        sizes = []

        def post(_url, payload, _timeout):
            cues = payload["cues"]
            sizes.append(len(cues))
            if len(cues) > translate.DOC_MIN_SPLIT_CUES:
                raise TimeoutError("translator timed out")
            return {"cues": [{"id": cue["id"], "text": translations[cue["text"]]}
                             for cue in cues]}

        translator = HttpTranslator("http://translator:8080", poster=post)

        out = translator.translate_vtt(document_with_cues(count),
                                       batch_cues=count, strict=True)

        # The whole batch failed every attempt, then each half went through.
        self.assertEqual(out, expected_document_with_cues(count))
        self.assertEqual(sizes, [count] * translate.DOC_BATCH_ATTEMPTS + [5, 5])

    def test_a_five_cue_batch_that_keeps_failing_raises(self):
        calls = {"count": 0}

        def post(_url, _payload, _timeout):
            calls["count"] += 1
            raise OSError("connection refused")

        translator = HttpTranslator("http://translator:8080", poster=post)

        with self.assertRaises(RuntimeError) as caught:
            translator.translate_vtt(document_with_cues(5), batch_cues=5,
                                     strict=True)
        self.assertIn("http://translator:8080/cues", str(caught.exception))
        self.assertEqual(calls["count"], translate.DOC_BATCH_ATTEMPTS)

    def test_a_failing_segment_still_serves_the_original(self):
        calls = {"count": 0}

        def post(_url, _payload, _timeout):
            calls["count"] += 1
            raise TimeoutError("translator timed out")

        translator = HttpTranslator("http://translator:8080", poster=post)
        body = document_with_cues(5)

        self.assertEqual(translator.translate_vtt(body, batch_cues=5), body)
        self.assertEqual(calls["count"], 2, "one extra attempt, never a split")


class FakeRpc:
    """Só o que o engine usa: ``torrent(hash)``."""

    def __init__(self, files):
        self._files = files

    def torrent(self, _hash):
        return {"hashString": "h", "files": self._files}


class TranslationSwitchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.rpc = FakeRpc([{"index": 0, "name": "ep.mkv", "length": 1 << 20}])

    def engine(self, candidates):
        eng = stream.StreamEngine(self.rpc, self.tmp.name,
                                  os.path.join(self.tmp.name, "hls"),
                                  "http://127.0.0.1:9")
        eng._translator = HttpTranslator("http://translator:8080")
        eng._probe_subtitle_streams = lambda _h, _i: (candidates, 1400.0)
        return eng

    def test_subtitle_info_lists_text_tracks(self):
        eng = self.engine([
            {"index": 2, "codec": "ass", "lang": "eng", "title": "English"},
            {"index": 3, "codec": "subrip", "lang": "pt-BR", "title": ""},
        ])
        info = eng.subtitle_info("h", 0)
        self.assertEqual(info["source"], "embedded")
        self.assertTrue(info["ptbr"])
        self.assertEqual([t["index"] for t in info["tracks"]], [2, 3])
        self.assertEqual(info["tracks"][0], {"index": 2, "lang": "eng",
                                             "title": "English", "text": True,
                                             "default": False})
        # The file's own Portuguese track is what the player must start on.
        self.assertTrue(info["tracks"][1]["default"])
        self.assertEqual(info["default_index"], 3)
        self.assertEqual(info["default_lang"], "pt-BR")
        self.assertFalse(info["translate"])

    def test_subtitle_info_without_tracks(self):
        info = self.engine([]).subtitle_info("h", 0)
        self.assertEqual(info, {"tracks": [], "ptbr": False, "source": "none",
                                "default": None, "default_index": None,
                                "default_lang": "", "translate": False})

    def test_auto_plan_does_not_translate_a_portuguese_file(self):
        eng = self.engine([{"index": 3, "codec": "subrip", "lang": "pt-BR",
                            "title": ""}])
        self.assertFalse(eng._sub_plan("h", 0).get("translate"))

    def test_translate_switches_it_on_and_is_idempotent(self):
        eng = self.engine([{"index": 3, "codec": "subrip", "lang": "eng",
                            "title": "English"}])
        self.assertEqual(eng.enable_translation("h", 0), "index_vtt_pt.m3u8")
        self.assertTrue(eng._sub_plan("h", 0).get("translate"))
        self.assertEqual(eng.enable_translation("h", 0), "index_vtt_pt.m3u8")

    def test_translate_does_not_override_a_native_portuguese_track(self):
        eng = self.engine([
            {"index": 2, "codec": "subrip", "lang": "pt-BR", "title": ""},
            {"index": 3, "codec": "ass", "lang": "eng", "title": "English"},
        ])
        # Asking for translation on an episode that already has a pt-BR track
        # is a no-op: the caller keeps the plain playlist and the plan keeps
        # the Portuguese track, so nothing is translated on top of it.
        self.assertEqual(eng.enable_translation("h", 0), "index_vtt.m3u8")
        plan = eng._sub_plan("h", 0)
        self.assertFalse(plan["translate"])
        self.assertEqual(plan["index"], 2)

    def test_translate_without_any_text_track(self):
        eng = self.engine([])
        with self.assertRaises(stream.NoTextSubtitleTrack):
            eng.enable_translation("h", 0)

    def test_translate_without_a_translator(self):
        eng = self.engine([{"index": 2, "codec": "subrip", "lang": "eng",
                            "title": ""}])
        eng._translator = None
        with self.assertRaises(stream.TranslatorUnavailable):
            eng.enable_translation("h", 0)


class _Reply:
    """Handler stand-in that captures the JSON answer instead of a socket."""

    def __init__(self):
        self.status = None
        self.payload = None

    def _json(self, status, payload, **_kwargs):
        self.status = int(status)
        self.payload = payload


def _wait_for(predicate, timeout=5.0):
    """Poll a predicate until it holds (the warm-up runs on its own thread)."""
    deadline = time.monotonic() + timeout
    while not predicate() and time.monotonic() < deadline:
        time.sleep(0.01)
    return predicate()


class TranslatePreExtractionTest(unittest.TestCase):
    """``POST …/translate`` warms the translated document after answering."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.rpc = FakeRpc([{"index": 0, "name": "ep.mkv", "length": 1 << 20}])
        self.engine = stream.StreamEngine(
            self.rpc, self.tmp.name, os.path.join(self.tmp.name, "hls"),
            "http://127.0.0.1:9")
        self.engine._translator = HttpTranslator("http://translator:8080")
        self.engine._probe_subtitle_streams = lambda _h, _i: (
            [{"index": 2, "codec": "subrip", "lang": "eng", "title": "English"}],
            1400.0)

    def _post(self):
        handler = _Reply()
        with mock.patch.object(main, "ENGINE", self.engine):
            main.Handler._translate(handler, "h", 0)
        return handler

    def test_translate_starts_the_translated_document_once(self):
        calls = []
        self.engine._ensure_full_subtitle_worker = (
            lambda hash_str, file_index, resolved: calls.append(resolved))

        handler = self._post()

        self.assertEqual(handler.status, 200)
        self.assertEqual(handler.payload,
                         {"enabled": True, "playlist": "index_vtt_pt.m3u8"})
        self.assertTrue(_wait_for(lambda: calls))
        self.assertEqual(len(calls), 1)
        self.assertTrue(calls[0]["translated"])
        self.assertEqual(calls[0]["ordinal"], 1)

    def test_second_translate_reuses_the_same_worker(self):
        release = threading.Event()
        self.addCleanup(release.set)
        starts = []

        def worker(key, hash_str, file_index, resolved, entry):
            starts.append(key)
            release.wait(5.0)

        self.engine._run_full_subtitle = worker
        real = self.engine._ensure_full_subtitle_worker
        ensures = []

        def ensure(*args):
            ensures.append(args)
            return real(*args)

        self.engine._ensure_full_subtitle_worker = ensure

        first = self._post()
        self.assertTrue(_wait_for(lambda: starts))
        second = self._post()
        self.assertTrue(_wait_for(lambda: len(ensures) >= 2))

        self.assertEqual(first.status, 200)
        self.assertEqual(second.status, 200)
        self.assertEqual(len(starts), 1, "one extraction for one track")
        self.assertEqual(len(self.engine._sub_full), 1)


class _HlsReply:
    """Handler stand-in capturing either ``_send_bytes`` or ``_json``."""

    def __init__(self, path="/hls/abc123/0/vtt00000.pt.vtt"):
        self.path = path
        self.status = None
        self.body = None
        self.ctype = None
        self.payload = None
        self.extra_headers = None

    def _json(self, status, payload, extra_headers=None):
        self.status = int(status)
        self.payload = payload
        self.extra_headers = extra_headers

    def _send_bytes(self, body, ctype, status=200, cache="no-store", cors=False):
        self.status = int(status)
        self.body = body
        self.ctype = ctype

    def _segment_not_ready(self):
        self._json(503, {"error": "segment not ready", "retryAfter": 2},
                   extra_headers={"Retry-After": "2"})


class TranslatedFragmentRouteTest(unittest.TestCase):
    """The ``.pt.vtt`` HLS route: 200 for non-translatable, 503 for transient."""

    PT_FRAGMENT = (
        "WEBVTT\n"
        "\n"
        "00:00:01.000 --> 00:00:02.000\n"
        "Você não vai acreditar nisso!\n"
    )

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.rpc = FakeRpc([{"index": 0, "name": "ep.mkv", "length": 1 << 20}])
        self.engine = stream.StreamEngine(
            self.rpc, self.tmp.name, self.tmp.name, "http://127.0.0.1:9")
        self.engine.ensure_hls = lambda *a, **k: None
        self.key = ("abc123", 0)
        self.engine._subs[self.key] = {
            "index": 2, "lang": "eng", "title": "English subs",
            "name": "Português (auto)", "translate": True, "duration": 1420.0,
        }
        self.out_dir = self.engine._hls_out_dir(*self.key)
        os.makedirs(self.out_dir, exist_ok=True)
        self.source_path = os.path.join(self.out_dir, "vtt00000.vtt")

    def _write_source(self, body):
        with open(self.source_path, "w", encoding="utf-8", newline="") as fh:
            fh.write(body)

    def _route(self):
        handler = _HlsReply()
        with mock.patch.object(main, "ENGINE", self.engine), \
                mock.patch.object(main, "RPC", None):
            main.Handler._hls(handler, *self.key, "vtt00000.pt.vtt")
        return handler

    def test_pt_br_fragment_answers_200_text_vtt_and_caches(self):
        self._write_source(self.PT_FRAGMENT)
        translator = StaticTranslator(result=self.PT_FRAGMENT)
        self.engine._translator = translator
        # ANTES
        self.assertEqual({}, self.engine._translated)
        self.assertEqual([], translator.calls)

        # DURANTE
        with mock.patch.object(stream.log, "warning") as warning:
            handler = self._route()

        # DEPOIS: positive (200 text/vtt with the source body) and negative
        # (no translator call, no 503 payload, refusal not logged).
        self.assertEqual(200, handler.status)
        self.assertEqual("text/vtt; charset=utf-8", handler.ctype)
        self.assertEqual(self.PT_FRAGMENT.encode("utf-8"), handler.body)
        self.assertIsNone(handler.payload)
        self.assertEqual([], translator.calls)
        self.assertEqual(1, len(self.engine._translated))
        warning.assert_not_called()

    def test_transient_failure_still_answers_503_and_caches_nothing(self):
        self._write_source(VTT)
        translator = StaticTranslator(fail=True)
        self.engine._translator = translator
        # ANTES
        self.assertEqual({}, self.engine._translated)

        # DURANTE
        handler = self._route()

        # DEPOIS: positive (503 not ready + retry hint) and negative (no body,
        # nothing cached, never a 200 with the source).
        self.assertEqual(503, handler.status)
        self.assertIsNone(handler.body)
        self.assertEqual(2, len(translator.calls))
        self.assertEqual({}, self.engine._translated)
        self.assertEqual("segment not ready", handler.payload["error"])


class FragmentPriorityTest(unittest.TestCase):
    """B5/B6: live fragments gate the whole-document translation batches."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.rpc = FakeRpc([{"index": 0, "name": "ep.mkv", "length": 1 << 20}])
        self.engine = stream.StreamEngine(
            self.rpc, self.tmp.name, self.tmp.name, "http://127.0.0.1:9")
        self.frag_key = ("abc123", 0)
        self.engine._subs[self.frag_key] = {
            "index": 2, "lang": "eng", "title": "English subs",
            "name": "Português (auto)", "translate": True, "duration": 1420.0,
        }
        self.out_dir = self.engine._hls_out_dir(*self.frag_key)
        os.makedirs(self.out_dir, exist_ok=True)
        with open(os.path.join(self.out_dir, "vtt00000.vtt"), "w",
                  encoding="utf-8") as fh:
            fh.write("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello there\n")
        self.doc_resolved = {"ordinal": 1, "translated": True, "index": 2,
                             "source_ordinal": 0}
        self.doc_key = ("h", 0, 1, True)
        self.doc_path = self.engine._full_subtitle_path(
            "h", 0, self.doc_resolved)
        self.doc_entry = {
            "path": self.doc_path, "thread": None, "proc": None,
            "started": 0.0, "last_access": 0.0,
        }

    def _translations(self, count=4):
        table = {"Line %d" % n: "Linha %d" % n for n in range(count)}
        table["Hello there"] = "Olá"
        return table

    def test_document_yields_between_batches_and_fragment_passes_ahead(self):
        self.engine.fragment_priority_quiet_s = 0.0
        translations = self._translations(4)
        first_started = threading.Event()
        release_first = threading.Event()
        doc_posts = []
        frag_posts = []

        def post(_url, payload, _timeout):
            texts = [cue["text"] for cue in payload["cues"]]
            if any(text.startswith("Line ") for text in texts):
                doc_posts.append(texts)
                if len(doc_posts) == 1:
                    first_started.set()
                    if not release_first.wait(5.0):
                        raise TimeoutError("test did not release the first batch")
            else:
                frag_posts.append(texts)
            return {"cues": [{"id": cue["id"], "text": translations[cue["text"]]}
                             for cue in payload["cues"]]}

        self.engine._translator = HttpTranslator(
            "http://translator:8080", poster=post)
        self.engine._translated_source_document = (
            lambda *a, **k: document_with_cues(4))

        # ANTES: fragments idle, nothing posted, document absent.
        self.assertFalse(self.engine.fragments_prioritized())
        self.assertEqual([], doc_posts)
        self.assertFalse(os.path.exists(self.doc_path))

        worker = threading.Thread(
            target=self.engine._run_full_subtitle,
            args=(self.doc_key, "h", 0, dict(self.doc_resolved),
                  dict(self.doc_entry)))
        with mock.patch.object(translate, "TRANSLATOR_BATCH_CUES", 2):
            worker.start()
            self.assertTrue(first_started.wait(5.0))

            # DURANTE: fragment becomes active while batch 1 is in flight.
            # Batch 2 must not start; a fragment request completes meanwhile.
            with self.engine.fragment_request():
                self.assertTrue(self.engine.fragments_prioritized())
                release_first.set()
                time.sleep(0.2)
                self.assertEqual(1, len(doc_posts),
                                 "no document batch while a fragment is active")
                self.assertTrue(worker.is_alive())

                data = self.engine.translated_vtt(
                    *self.frag_key, "vtt00000.pt.vtt")
                self.assertIn("Olá".encode("utf-8"), data)
                self.assertNotIn(b"Hello there", data)
                self.assertEqual(1, len(frag_posts))
                self.assertEqual(1, len(doc_posts),
                                 "the fragment passed ahead of the document")

            # Release the gate: the document resumes and finishes.
            worker.join(10.0)
            self.assertFalse(worker.is_alive())

        # DEPOIS: positive (both batches, file written, no error) and negative
        # (no leftover .part, gate idle, no extra fragment requests).
        self.assertEqual(2, len(doc_posts))
        self.assertTrue(os.path.exists(self.doc_path))
        self.assertFalse(os.path.exists(self.doc_path + ".part"))
        self.assertNotIn(self.doc_key, self.engine._sub_full_err)
        self.assertFalse(self.engine.fragments_prioritized())
        self.assertEqual(1, len(frag_posts))
        with open(self.doc_path, encoding="utf-8") as fh:
            text = fh.read()
        self.assertIn("Linha 0", text)
        self.assertIn("Linha 3", text)
        self.assertNotIn("Line 0", text)

    def test_recent_fragment_activity_holds_the_first_batch_until_quiet(self):
        self.engine.fragment_priority_quiet_s = 0.4
        translations = self._translations(4)
        doc_posts = []

        def post(_url, payload, _timeout):
            doc_posts.append([cue["text"] for cue in payload["cues"]])
            return {"cues": [{"id": cue["id"], "text": translations[cue["text"]]}
                             for cue in payload["cues"]]}

        self.engine._translator = HttpTranslator(
            "http://translator:8080", poster=post)
        self.engine._translated_source_document = (
            lambda *a, **k: document_with_cues(4))

        # ANTES: a recent fragment request marks the gate busy.
        self.engine.touch_fragment_activity()
        self.assertTrue(self.engine.fragments_prioritized())
        self.assertEqual([], doc_posts)

        worker = threading.Thread(
            target=self.engine._run_full_subtitle,
            args=(self.doc_key, "h", 0, dict(self.doc_resolved),
                  dict(self.doc_entry)))
        worker.start()
        # DURANTE: the first batch waits out the quiet window.
        time.sleep(0.05)
        self.assertEqual([], doc_posts,
                         "the document must not start a batch during the quiet window")
        self.assertTrue(worker.is_alive())

        worker.join(5.0)
        # DEPOIS: fragments idle, document concluded and cached.
        self.assertFalse(worker.is_alive())
        self.assertFalse(self.engine.fragments_prioritized())
        self.assertEqual(1, len(doc_posts))
        self.assertTrue(os.path.exists(self.doc_path))
        self.assertNotIn(self.doc_key, self.engine._sub_full_err)

    def test_idle_fragments_document_concludes_and_route_serves(self):
        candidate = {"index": 2, "codec": "ass", "lang": "eng",
                     "title": "English"}
        self.engine._probe_subtitle_streams = lambda _h, _i: ([candidate], 1400.0)
        self.engine._subs.clear()
        translated = VTT.replace("Hello\nworld", "Olá\nmundo") \
                        .replace("<i>Don't you dare!</i>", "<i>Não ouse!</i>")
        translator = StaticTranslator(result=translated)  # legacy stub, no hook
        self.engine._translator = translator
        self.engine._translated_source_document = lambda *a, **k: VTT
        resolved = self.engine._resolve_subtitle_track("h", 0, "1")
        key = ("h", 0, int(resolved["ordinal"]), True)
        entry = {
            "path": self.engine._full_subtitle_path("h", 0, resolved),
            "thread": None, "proc": None, "started": 0.0, "last_access": 0.0,
        }

        # ANTES: fragments idle, no translator call, no document file.
        self.assertFalse(self.engine.fragments_prioritized())
        self.assertEqual([], translator.calls)
        self.assertFalse(os.path.exists(entry["path"]))

        # DURANTE: idle gate lets the whole-document pass run.
        self.engine._run_full_subtitle(key, "h", 0, dict(resolved), entry)

        # DEPOIS: positive (document cached, strict call, route serves the
        # translated document) and negative (no error, no .part leak).
        self.assertTrue(os.path.exists(entry["path"]))
        self.assertFalse(os.path.exists(entry["path"] + ".part"))
        self.assertNotIn(key, self.engine._sub_full_err)
        self.assertEqual(1, len(translator.calls))
        self.assertTrue(translator.calls[0]["strict"])
        body = self.engine.subtitle_vtt_document("h", 0, "1")
        self.assertIn("Olá".encode("utf-8"), body)
        self.assertNotIn(b"Hello\nworld", body)


class StaticTranslator:
    """Translator stub: returns a fixed document, or fails when asked to."""

    mode = "http"

    def __init__(self, result=None, fail=False):
        self.result = result
        self.fail = fail
        self.calls = []

    def available(self):
        return True

    def translate_vtt(self, body, batch_cues=None, strict=False):
        self.calls.append({"strict": strict, "cues": batch_cues})
        if self.fail:
            raise RuntimeError("translator failed: http://translator:8080/cues")
        return body if self.result is None else self.result


class FullSubtitleTranslationTest(unittest.TestCase):
    """The whole-document path must never cache an unchanged translation."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.engine = stream.StreamEngine(None, self.tmp.name, self.tmp.name,
                                          "http://127.0.0.1:9")
        self.key = ("h", 0, 1, True)
        self.resolved = {"ordinal": 1, "translated": True, "index": 2,
                         "source_ordinal": 0}
        self.path = os.path.join(self.tmp.name, "subs", "track01.pt.vtt")
        self.entry = {"path": self.path, "thread": None, "proc": None,
                      "started": 0.0, "last_access": 0.0}
        self.engine._translated_source_document = lambda *a, **k: VTT

    def run_worker(self):
        self.engine._run_full_subtitle(self.key, "h", 0, dict(self.resolved),
                                       self.entry)

    def test_unchanged_translation_is_not_cached(self):
        self.engine._translator = StaticTranslator()          # echoes the input

        self.run_worker()

        self.assertFalse(os.path.exists(self.path))
        self.assertFalse(os.path.exists(self.path + ".part"))
        self.assertIn(self.key, self.engine._sub_full_err)

    def test_translator_failure_is_not_cached(self):
        self.engine._translator = StaticTranslator(fail=True)

        self.run_worker()

        self.assertFalse(os.path.exists(self.path))
        self.assertIn(self.key, self.engine._sub_full_err)

    def test_a_real_translation_is_cached_and_asked_strictly(self):
        translated = VTT.replace("Hello\nworld", "Olá\nmundo") \
                        .replace("<i>Don't you dare!</i>", "<i>Não ouse!</i>")
        translator = StaticTranslator(result=translated)
        self.engine._translator = translator

        self.run_worker()

        self.assertTrue(os.path.exists(self.path))
        self.assertNotIn(self.key, self.engine._sub_full_err)
        self.assertEqual(translator.calls[0]["strict"], True)
        with open(self.path, encoding="utf-8") as fh:
            self.assertIn("Olá", fh.read())


class TokenGateTest(unittest.TestCase):
    def headers(self, token=""):
        return {"X-Player-Token": token} if token else {}

    def test_no_token_configured_keeps_everything_open(self):
        with mock.patch.object(main, "PLAYER_TOKEN", ""):
            self.assertTrue(main.authorized("/api/torrents", {}, self.headers()))
            self.assertTrue(main.authorized("/hls/h/0/index.m3u8", {}, self.headers()))

    def test_token_is_required_and_accepted_two_ways(self):
        with mock.patch.object(main, "PLAYER_TOKEN", "s3cret"):
            self.assertFalse(main.authorized("/api/torrents", {}, self.headers()))
            self.assertFalse(main.authorized("/api/torrents", {}, self.headers("nope")))
            self.assertTrue(main.authorized("/api/torrents", {"token": ["s3cret"]},
                                            self.headers()))
            self.assertTrue(main.authorized("/api/torrents", {},
                                            self.headers("s3cret")))
            self.assertTrue(main.authorized("/hls/h/0/index.m3u8",
                                            {"token": ["s3cret"]}, self.headers()))
            self.assertTrue(main.authorized("/stream/h/0", {},
                                            self.headers("s3cret")))

    def test_health_and_the_page_stay_open(self):
        with mock.patch.object(main, "PLAYER_TOKEN", "s3cret"):
            self.assertTrue(main.authorized("/api/health", {}, self.headers()))
            self.assertTrue(main.authorized("/", {}, self.headers()))
            self.assertTrue(main.authorized("/static/app.js", {}, self.headers()))


if __name__ == "__main__":
    unittest.main(verbosity=2)
