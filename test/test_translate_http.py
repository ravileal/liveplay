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
from translate import HttpTranslator  # noqa: E402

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
                                             "title": "English", "text": True})

    def test_subtitle_info_without_tracks(self):
        info = self.engine([]).subtitle_info("h", 0)
        self.assertEqual(info, {"tracks": [], "ptbr": False, "source": "none"})

    def test_auto_plan_does_not_translate_a_portuguese_file(self):
        eng = self.engine([{"index": 3, "codec": "subrip", "lang": "pt-BR",
                            "title": ""}])
        self.assertFalse(eng._sub_plan("h", 0).get("translate"))

    def test_translate_switches_it_on_and_is_idempotent(self):
        eng = self.engine([{"index": 3, "codec": "subrip", "lang": "pt-BR",
                            "title": ""}])
        self.assertEqual(eng.enable_translation("h", 0), "index_vtt_pt.m3u8")
        self.assertTrue(eng._sub_plan("h", 0).get("translate"))
        self.assertEqual(eng.enable_translation("h", 0), "index_vtt_pt.m3u8")

    def test_translate_prefers_the_english_track(self):
        eng = self.engine([
            {"index": 2, "codec": "subrip", "lang": "pt-BR", "title": ""},
            {"index": 3, "codec": "ass", "lang": "eng", "title": "English"},
        ])
        eng.enable_translation("h", 0)
        plan = eng._sub_plan("h", 0)
        self.assertTrue(plan["translate"])
        self.assertEqual(plan["index"], 3)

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
