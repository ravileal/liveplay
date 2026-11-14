#!/usr/bin/env python3
"""Miniatura de um arquivo da biblioteca: `GET /thumb/local/<ref>?t=&w=`.

    pytest test/test_thumb_local.py -q

A api do tracker pede a thumb do episódio na mesma URL do player e precisa
funcionar sem torrent: o arquivo está no disco, sob `LIBRARY_ROOT`. O que estes
testes fixam:

* a rota responde `image/jpeg` de verdade (ffmpeg, não placeholder), com a
  largura pedida e cacheável;
* `LIBRARY_ROOT` continua sendo a única árvore alcançável — caminho fora dela é
  403 `outside_library`, arquivo ausente é 404 `not_found`;
* o mesmo token de `/hls/local/…` cobre a rota;
* a rota antiga `/thumb/<hash>/<index>?t=&w=` segue com o contrato de sempre
  (mesmo engine, mesmo cache em disco).

Sem Transmission e sem socket: o handler responde num buffer de bytes.
"""
import base64
import io
import json
import os
import shutil
import subprocess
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
from transmission import TransmissionError  # noqa: E402

FFMPEG = shutil.which("ffmpeg")
FIXTURE_SECONDS = 6
JPEG_MAGIC = b"\xff\xd8\xff"

_SOF_MARKERS = (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
                0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF)


def ref_of(path):
    """base64url do caminho absoluto, sem padding — o `<ref>` da rota."""
    return base64.urlsafe_b64encode(path.encode("utf-8")).decode("ascii").rstrip("=")


def jpeg_size(data):
    """(largura, altura) lidos do marcador SOF de um JPEG.

    Não há PIL nesta máquina de propósito: a prova é o cabeçalho do arquivo
    que saiu do ffmpeg, não uma biblioteca de imagem.
    """
    i = 2
    while i < len(data) - 9:
        if data[i] != 0xFF:
            i += 1
            continue
        marker = data[i + 1]
        if marker in _SOF_MARKERS:
            height = (data[i + 5] << 8) | data[i + 6]
            width = (data[i + 7] << 8) | data[i + 8]
            return width, height
        length = (data[i + 2] << 8) | data[i + 3]
        if length <= 0:
            break
        i += 2 + length
    return None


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


class _LocalRpc:
    """Transmission stand-in: answers the synthetic torrent of a library file.

    `_thumb(hash, index)` asks the RPC for the file entry before calling the
    engine, and a library file has no torrent at all — the engine describes it
    as a finished single-file torrent, which is what this returns.
    """

    def __init__(self, engine):
        self.engine = engine

    def torrent(self, hash_str):
        return self.engine._torrent(hash_str)

    def call(self, method, arguments):
        raise TransmissionError("no Transmission in this test")


class LocalThumbTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if FFMPEG is None:
            raise unittest.SkipTest("ffmpeg is required to produce the fixture and the frame")
        cls.root = tempfile.mkdtemp(prefix="thumb-local-")
        cls.hls_dir = tempfile.mkdtemp(prefix="thumb-local-hls-")
        cls.outside = tempfile.mkdtemp(prefix="thumb-outside-")
        cls.addClassCleanup(shutil.rmtree, cls.root, True)
        cls.addClassCleanup(shutil.rmtree, cls.hls_dir, True)
        cls.addClassCleanup(shutil.rmtree, cls.outside, True)

        cls.fixture = os.path.join(cls.root, "episode.mkv")
        subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
             "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=%d" % FIXTURE_SECONDS,
             "-f", "lavfi", "-i", "sine=frequency=440:duration=%d" % FIXTURE_SECONDS,
             "-map", "0:v:0", "-map", "1:a:0",
             "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
             "-c:a", "aac", cls.fixture],
            check=True, capture_output=True, timeout=120,
        )

        cls.engine = stream_mod.StreamEngine(None, cls.hls_dir, cls.hls_dir,
                                             "http://127.0.0.1:8080")

        cls.library = os.path.join(cls.root, "animes")
        os.makedirs(os.path.join(cls.library, "Series"), exist_ok=True)
        cls.movie = os.path.join(cls.library, "Series", "Episode 01.mkv")
        shutil.copyfile(cls.fixture, cls.movie)
        cls.escape_link = os.path.join(cls.library, "escape.mkv")
        os.symlink("/etc/passwd", cls.escape_link)
        with open(os.path.join(cls.outside, "secret.mkv"), "wb") as fh:
            fh.write(b"not a video, and not in the library")
        cls.outside_file = os.path.join(cls.outside, "secret.mkv")

    def setUp(self):
        self._patches = [
            mock.patch.object(main, "ENGINE", self.engine),
            mock.patch.object(main, "RPC", _LocalRpc(self.engine)),
            mock.patch.object(main, "LIBRARY_ROOT", self.library),
            mock.patch.object(main, "PLAYER_TOKEN", ""),
        ]
        for patch in self._patches:
            patch.start()
            self.addCleanup(patch.stop)

    def _get(self, path):
        handler = _handler(path)
        handler.do_GET()
        return _reply(handler)

    # ------------------------------------------------------------ a rota nova
    def test_local_thumbnail_is_a_real_jpeg(self):
        status, headers, body = self._get(
            "/thumb/local/%s?t=2&w=160" % ref_of(self.movie))
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("content-type"), "image/jpeg")
        self.assertTrue(body.startswith(JPEG_MAGIC), body[:16])
        self.assertEqual(len(body), int(headers.get("content-length")))
        self.assertGreater(len(body), 1000)
        self.assertIn("max-age", headers.get("cache-control", ""))

    def test_local_thumbnail_honours_the_requested_width(self):
        status, _headers, body = self._get(
            "/thumb/local/%s?t=3&w=160" % ref_of(self.movie))
        self.assertEqual(status, 200)
        size = jpeg_size(body)
        self.assertIsNotNone(size)
        self.assertEqual(size[0], 160, size)

    def test_local_thumbnail_reuses_the_pair_cache_on_disk(self):
        ref = ref_of(self.movie)
        self._get("/thumb/local/%s?t=4&w=120" % ref)
        key = self.engine.register_local(self.movie)
        names = os.listdir(self.engine._thumb_dir(key, 0))
        # int(round(4*1000)) and the clamped width: the same file the pair route
        # would have written, which is what "reaproveitar o caminho" means.
        self.assertIn("t000004000_w120.jpg", names, names)

    def test_local_thumbnail_defaults_to_the_engine_width(self):
        status, _headers, body = self._get("/thumb/local/%s?t=1" % ref_of(self.movie))
        self.assertEqual(status, 200)
        size = jpeg_size(body)
        self.assertIsNotNone(size)
        self.assertEqual(size[0], stream_mod.THUMB_DEFAULT_WIDTH, size)

    def test_missing_t_or_w_are_rejected(self):
        ref = ref_of(self.movie)
        status, _headers, body = self._get("/thumb/local/%s?t=abc" % ref)
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"], "invalid t")

        status, _headers, body = self._get("/thumb/local/%s?t=-1" % ref)
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"], "invalid t")

        status, _headers, body = self._get("/thumb/local/%s?t=1&w=wide" % ref)
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"], "invalid w")

    # ------------------------------------------------------- o jail da livraria
    def test_outside_the_library_is_forbidden(self):
        status, _headers, body = self._get(
            "/thumb/local/%s?t=2&w=160" % ref_of(self.outside_file))
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(body)["error"], "outside_library")

    def test_symlink_out_of_the_library_is_forbidden(self):
        status, _headers, body = self._get(
            "/thumb/local/%s?t=2&w=160" % ref_of(self.escape_link))
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(body)["error"], "outside_library")

    def test_parent_traversal_is_forbidden(self):
        sneaky = os.path.join(self.library, "..", "..", "etc", "passwd")
        status, _headers, body = self._get(
            "/thumb/local/%s?t=2&w=160" % ref_of(sneaky))
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(body)["error"], "outside_library")

    def test_missing_file_is_not_found(self):
        status, _headers, body = self._get(
            "/thumb/local/%s?t=2&w=160" % ref_of(os.path.join(self.library, "nope.mkv")))
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body)["error"], "not_found")

    def test_undecodable_ref_is_not_found(self):
        status, _headers, body = self._get("/thumb/local/zzzzzzzz?t=2&w=160")
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body)["error"], "not_found")

    # ------------------------------------------------------------------ token
    def test_token_gate_covers_the_local_route(self):
        ref = ref_of(self.movie)
        with mock.patch.object(main, "PLAYER_TOKEN", "s3cret"):
            status, _headers, body = self._get("/thumb/local/%s?t=2&w=160" % ref)
            self.assertEqual(status, 401)
            self.assertEqual(json.loads(body)["error"], "unauthorized")
            # o header vale tanto quanto a query
            handler = _handler("/thumb/local/%s?t=2&w=160" % ref)
            handler.headers = {"X-Player-Token": "s3cret"}
            handler.do_GET()
            self.assertEqual(handler.status, 200)

        with mock.patch.object(main, "PLAYER_TOKEN", ""):
            status, _headers, _body = self._get(
                "/thumb/local/%s?t=2&w=160&token=s3cret" % ref)
            # sem PLAYER_TOKEN não há auth nenhuma: a query é ignorada
            self.assertEqual(status, 200)

    # ------------------------------------------- a rota antiga continua igual
    def _finished_torrent_key(self):
        """A 40-hex key of an already finished single file (the pair route).

        The library key is `local…` + 24 hex — 29 chars, below the 32 the pair
        route accepts — which is exactly why the api points at `/thumb/local/…`
        for a library file. Here the file is registered under a torrent-shaped
        key so the OLD route can be exercised on the same engine.
        """
        key = "0123456789abcdef0123456789abcdef01234567"
        self.engine._local[key] = {
            "path": os.path.realpath(self.movie),
            "length": os.path.getsize(self.movie),
        }
        return key

    def test_pair_route_still_answers_a_jpeg(self):
        key = self._finished_torrent_key()
        status, headers, body = self._get("/thumb/%s/0?t=1.5&w=160" % key)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("content-type"), "image/jpeg")
        self.assertTrue(body.startswith(JPEG_MAGIC), body[:16])

    def test_pair_route_keeps_the_invalid_query_answers(self):
        key = self._finished_torrent_key()
        status, _headers, body = self._get("/thumb/%s/0?t=nope" % key)
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"], "invalid t")
        status, _headers, body = self._get("/thumb/%s/9?t=1" % key)
        self.assertEqual(status, 404)

    # ------------------------------------- o probe da duração (report do player)
    def test_local_markers_answer_the_real_duration(self):
        ref = ref_of(self.movie)
        status, headers, body = self._get("/markers/local/%s" % ref)
        self.assertEqual(status, 200)
        self.assertTrue(headers.get("content-type", "").startswith("application/json"))
        data = json.loads(body)
        # a duração do arquivo, não a do buffer: o ffprobe do fixture diz 6 s
        self.assertAlmostEqual(data["duration"], FIXTURE_SECONDS, delta=0.6, msg=data)
        self.assertEqual(data["name"], "Episode 01.mkv")
        self.assertIn("chapters", data)

    def test_local_markers_respect_the_library_jail(self):
        status, _headers, body = self._get(
            "/markers/local/%s" % ref_of(self.outside_file))
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(body)["error"], "outside_library")
        status, _headers, body = self._get(
            "/markers/local/%s" % ref_of(os.path.join(self.library, "nope.mkv")))
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body)["error"], "not_found")


if __name__ == "__main__":
    unittest.main(verbosity=2)
