#!/usr/bin/env python3
"""`DELETE /api/torrents/{hash}/{index}/purge` — purge um índice, sem tocar no torrent.

    pytest test/test_torrent_purge.py -q

Quando o AniDeck deleta um episódio importado de um pack, as thumbs do player
sobreviviam: `{hash}_{index}_thumbs/` nunca era limpo, a memória `_thumbs`
seguia servindo o JPEG velho, e só existia o purge nuclear do torrent inteiro.
Este endpoint é o equivalente por índice do `forget_local` das sessões locais:

* T1: purge do índice A → sessão+thumbs de A somem do disco e da memória,
  processos de A morrem; o índice B (e o artefato `{hash}_10`, guarda de
  colisão de prefixo) seguem intactos nos dois lados — B continua servível;
* T2: segundo purge no mesmo índice → 204; índice/hash inexistente → 204;
* T3: com `PLAYER_TOKEN`, sem token ou com token errado → 401 e nada morre;
  com o token certo → 204;
* T4: após o purge, a thumb do índice purgado não ressuscita os bytes velhos
  da memória/disco (regenera da origem ou 404); a do irmão segue servível;
* o torrent nunca é removido do RPC (`torrent-remove`/`files-wanted` intactos)
  e o arquivo de origem no download dir não é tocado.

Sem ffmpeg: os "processos" são `sleep` e os payloads são bytes falsos, o que
basta para provar parada de processo, remoção de artefatos e limpeza de estado.
"""
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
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
OTHER_HASH = "b" * 40
OLD_JPEG = b"\xff\xd8\xff\xe0old-frame"
SIBLING_JPEG = b"\xff\xd8\xff\xe0sibling-frame"


def _handler(path, headers=None):
    """A BaseHTTPRequestHandler wired to a bytes buffer instead of a socket."""
    handler = object.__new__(main.Handler)
    handler.path = path
    handler.headers = dict(headers or {})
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
    return handler.status, handler.wfile.getvalue()


class _FakeTorrentRpc:
    """One pack torrent with files 0 and 1; any write call is a bug here."""

    def __init__(self, download_dir):
        self.download_dir = download_dir
        self.calls = []
        self.removed = []

    def torrent(self, hash_str):
        if str(hash_str).lower() != HASH:
            raise KeyError(hash_str)
        return {
            "hashString": HASH,
            "name": "Pack",
            "downloadDir": self.download_dir,
            "pieceSize": 16384,
            "pieceCount": 1,
            "pieces": "/w==",
            "percentDone": 1.0,
            "files": [
                {"index": i, "name": "Pack/Episode 0%d.mkv" % (i + 1),
                 "length": 4096, "bytesCompleted": 4096, "wanted": True}
                for i in (0, 1)
            ],
        }

    def call(self, method, arguments):
        self.calls.append((method, arguments))
        raise AssertionError("purge must never call Transmission: %r" % (method,))

    def remove(self, hash_str, delete_data=False):
        self.removed.append((hash_str, delete_data))
        raise AssertionError("purge must never remove the torrent")


class TorrentPurgeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="torrent-purge-")
        cls.hls_dir = tempfile.mkdtemp(prefix="torrent-purge-hls-")
        cls.addClassCleanup(shutil.rmtree, cls.root, True)
        cls.addClassCleanup(shutil.rmtree, cls.hls_dir, True)

        cls.downloads = os.path.join(cls.root, "downloads")
        os.makedirs(os.path.join(cls.downloads, "Pack"), exist_ok=True)
        cls.payloads = {}
        for i in (0, 1):
            path = os.path.join(cls.downloads, "Pack", "Episode 0%d.mkv" % (i + 1))
            data = bytes([i + 1]) * 4096
            with open(path, "wb") as fh:
                fh.write(data)
            cls.payloads[i] = (path, data)

        cls.engine = stream_mod.StreamEngine(None, cls.downloads, cls.hls_dir,
                                             "http://127.0.0.1:8080")

    def setUp(self):
        self.rpc = _FakeTorrentRpc(self.downloads)
        patches = [
            mock.patch.object(main, "ENGINE", self.engine),
            mock.patch.object(main, "RPC", self.rpc),
            mock.patch.object(self.engine, "rpc", self.rpc),
            mock.patch.object(main, "PLAYER_TOKEN", ""),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self._procs = []
        self.addCleanup(self._kill_leftovers)
        self.addCleanup(self._clear_engine)

    def _kill_leftovers(self):
        for proc in self._procs:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)

    def _clear_engine(self):
        with self.engine._lock:
            for book in (self.engine._hls, self.engine._vtt, self.engine._durations,
                         self.engine._plans, self.engine._subs, self.engine._sub_probe,
                         self.engine._sub_full, self.engine._sub_full_err,
                         self.engine._translated, self.engine._markers,
                         self.engine._thumbs, self.engine._thumb_locks,
                         self.engine._waits, self.engine._frontier):
                book.clear()
            self.engine._forced.clear()
            self.engine._warm_done.clear()
            self.engine._warming.clear()

    # ---------------------------------------------------------------- helpers
    def _sleep(self):
        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        self._procs.append(proc)
        return proc

    def _seed_index(self, index, jpeg=OLD_JPEG):
        """Session dir + thumbs on disk, running procs and every cache, for one index."""
        directory = os.path.join(self.hls_dir, "%s_%d" % (HASH, index))
        os.makedirs(directory, exist_ok=True)
        for name in ("master.m3u8", "index.m3u8", "init.mp4", "seg00000.m4s",
                     "subs.csv", "vtt00000.vtt"):
            with open(os.path.join(directory, name), "wb") as fh:
                fh.write(b"#EXTM3U\n" if name.endswith(".m3u8") else b"x" * 32)
        thumb_dir = os.path.join(self.hls_dir, "%s_%d_thumbs" % (HASH, index))
        os.makedirs(thumb_dir, exist_ok=True)
        with open(os.path.join(thumb_dir, "t000000000_w320.jpg"), "wb") as fh:
            fh.write(jpeg)

        video, subs = self._sleep(), self._sleep()
        payload_path, _data = self.payloads[index]
        pair = (HASH, index)
        with self.engine._lock:
            self.engine._hls[pair] = stream_mod._HlsProc(
                video, directory, os.path.join(directory, "index.m3u8"))
            self.engine._vtt[pair] = stream_mod._SubProc(
                subs, os.path.join(directory, "subs.csv"))
            self.engine._durations[pair] = 6.0
            self.engine._plans[pair] = "copy-video"
            self.engine._subs[pair] = {"plan": "x"}
            self.engine._sub_probe[pair] = ([{"index": 2, "lang": "eng"}], 0.0)
            self.engine._sub_full[(HASH, index, 0, False)] = {"thread": None, "proc": None}
            self.engine._sub_full_err[(HASH, index, 0, False)] = 123.0
            # The real `_translated` key shape: (hls file path, mtime_ns, size).
            self.engine._translated[
                (os.path.join(directory, "vtt00000.pt.vtt"), 111, 32)] = b"WEBVTT\n"
            self.engine._forced.add(pair)
            self.engine._warm_done.add(pair)
            self.engine._warming.add(pair)
            self.engine._frontier[pair] = 4096
            self.engine._markers[payload_path] = {"duration": 0.0, "source": "none"}
            self.engine._thumbs[(payload_path, 0.0, 320)] = jpeg
            self.engine._thumb_locks[(payload_path, 0.0, 320)] = threading.Lock()
            self.engine._waits[("hls", HASH, index, "index.m3u8")] = stream_mod._WaitSlot()
            self.engine._waits[("range", HASH, index, 0, 100)] = stream_mod._WaitSlot()
        return directory, thumb_dir, video, subs

    def _seed_disk_only(self, index):
        """Just the on-disk artifacts of a sibling index (prefix-collision guard)."""
        directory = os.path.join(self.hls_dir, "%s_%d" % (HASH, index))
        os.makedirs(directory, exist_ok=True)
        with open(os.path.join(directory, "seg00000.m4s"), "wb") as fh:
            fh.write(b"keep-me")
        thumb_dir = os.path.join(self.hls_dir, "%s_%d_thumbs" % (HASH, index))
        os.makedirs(thumb_dir, exist_ok=True)
        with open(os.path.join(thumb_dir, "t000000000_w320.jpg"), "wb") as fh:
            fh.write(b"\xff\xd8\xff\xe0ten")
        return directory, thumb_dir

    def _purge(self, path, headers=None):
        handler = _handler(path, headers)
        handler.do_DELETE()
        return _reply(handler)

    def _assert_index_gone(self, index):
        pair = (HASH, index)
        payload_path, _data = self.payloads[index]
        with self.engine._lock:
            self.assertNotIn(pair, self.engine._hls)
            self.assertNotIn(pair, self.engine._vtt)
            self.assertNotIn(pair, self.engine._durations)
            self.assertNotIn(pair, self.engine._plans)
            self.assertNotIn(pair, self.engine._subs)
            self.assertNotIn(pair, self.engine._sub_probe)
            self.assertNotIn((HASH, index, 0, False), self.engine._sub_full)
            self.assertNotIn((HASH, index, 0, False), self.engine._sub_full_err)
            self.assertNotIn(pair, self.engine._forced)
            self.assertNotIn(pair, self.engine._warm_done)
            self.assertNotIn(pair, self.engine._warming)
            self.assertNotIn(pair, self.engine._frontier)
            self.assertFalse(any(isinstance(k, tuple) and len(k) >= 3
                                 and k[0] == "hls" and k[1:3] == pair
                                 for k in self.engine._waits))
            session_dir = os.path.join(self.hls_dir, "%s_%d" % (HASH, index))
            self.assertFalse(any(isinstance(k, tuple) and isinstance(k[0], str)
                                 and k[0].startswith(session_dir + os.sep)
                                 for k in self.engine._translated))
            self.assertNotIn((payload_path, 0.0, 320), self.engine._thumbs)
            self.assertNotIn((payload_path, 0.0, 320), self.engine._thumb_locks)
        self.assertNotIn(payload_path, self.engine._markers)

    def _assert_index_intact(self, index, video, subs, directory, thumb_dir):
        pair = (HASH, index)
        payload_path, _data = self.payloads[index]
        self.assertIsNone(video.poll(), "sibling remuxer must survive")
        self.assertIsNone(subs.poll(), "sibling segmenter must survive")
        self.assertTrue(os.path.isdir(directory))
        self.assertTrue(os.path.isdir(thumb_dir))
        self.assertTrue(os.path.isfile(os.path.join(directory, "seg00000.m4s")))
        with self.engine._lock:
            self.assertIn(pair, self.engine._hls)
            self.assertIn(pair, self.engine._vtt)
            self.assertIn(pair, self.engine._durations)
            self.assertIn(pair, self.engine._plans)
            self.assertIn(pair, self.engine._forced)
            self.assertIn(pair, self.engine._warm_done)
            self.assertIn(pair, self.engine._frontier)
            self.assertIn((payload_path, 0.0, 320), self.engine._thumbs)
        self.assertIn(payload_path, self.engine._markers)

    # --------------------------------------------------------------------- T1
    def test_purge_one_index_stops_and_clears_only_that_index(self):
        _dir_a, _thumbs_a, video_a, subs_a = self._seed_index(1, OLD_JPEG)
        dir_b, thumbs_b, video_b, subs_b = self._seed_index(0, SIBLING_JPEG)
        dir_10, thumbs_10 = self._seed_disk_only(10)
        # ANTES: os dois índices vivos, disco e memória cheios.
        self.assertIsNone(video_a.poll())
        self.assertTrue(os.path.isdir(_dir_a))

        status, body = self._purge("/api/torrents/%s/1/purge" % HASH)

        # DEPOIS: o índice 1 sumiu; 0 e _10 intactos; torrent e payload intocados.
        self.assertEqual(status, 204, body)
        self.assertEqual(body, b"", "204 carries no body")
        self.assertIsNotNone(video_a.poll(), "purged remuxer must be terminated")
        self.assertIsNotNone(subs_a.poll(), "purged segmenter must be terminated")
        self.assertFalse(os.path.exists(_dir_a), "session dir of the purged index must be gone")
        self.assertFalse(os.path.exists(_thumbs_a), "thumb cache of the purged index must be gone")
        self._assert_index_gone(1)
        self._assert_index_intact(0, video_b, subs_b, dir_b, thumbs_b)
        self.assertTrue(os.path.isdir(dir_10), "index 10 must survive a purge of index 1")
        self.assertTrue(os.path.isdir(thumbs_10))
        self.assertEqual(self.rpc.calls, [], "purge must not write to Transmission")
        self.assertEqual(self.rpc.removed, [], "purge must not remove the torrent")
        for index in (0, 1):
            path, data = self.payloads[index]
            with open(path, "rb") as fh:
                self.assertEqual(fh.read(), data, "payload of index %d must be untouched" % index)

    # --------------------------------------------------------------------- T2
    def test_purge_is_idempotent_and_unknown_index_is_204(self):
        _dir_a, _thumbs_a, _video_a, _subs_a = self._seed_index(1, OLD_JPEG)
        dir_b, thumbs_b, video_b, subs_b = self._seed_index(0, SIBLING_JPEG)

        status, body = self._purge("/api/torrents/%s/1/purge" % HASH)
        self.assertEqual(status, 204, body)
        status, body = self._purge("/api/torrents/%s/1/purge" % HASH)
        self.assertEqual(status, 204, "second purge of the same index must be 204: %r" % (body,))

        for path in ("/api/torrents/%s/7/purge" % HASH,
                     "/api/torrents/%s/1/purge" % OTHER_HASH):
            status, body = self._purge(path)
            self.assertEqual(status, 204, (path, body))

        self._assert_index_intact(0, video_b, subs_b, dir_b, thumbs_b)
        self.assertEqual(self.rpc.removed, [])

    # --------------------------------------------------------------------- T3
    def test_token_gate_refuses_without_token_and_purges_with_it(self):
        directory, thumb_dir, video, subs = self._seed_index(1, OLD_JPEG)

        with mock.patch.object(main, "PLAYER_TOKEN", "s3cret"):
            status, body = self._purge("/api/torrents/%s/1/purge" % HASH)
            self.assertEqual(status, 401)
            self.assertEqual(json.loads(body)["error"], "unauthorized")
            self.assertIsNone(video.poll(), "a refused call must not kill anything")
            self.assertTrue(os.path.isdir(directory))
            self.assertTrue(os.path.isdir(thumb_dir))

            status, body = self._purge("/api/torrents/%s/1/purge?token=wrong" % HASH)
            self.assertEqual(status, 401)
            self.assertIsNone(video.poll())
            self.assertTrue(os.path.isdir(directory))

            status, body = self._purge("/api/torrents/%s/1/purge?token=s3cret" % HASH)
            self.assertEqual(status, 204, body)
            self.assertIsNotNone(video.poll())
            self.assertFalse(os.path.exists(directory))
            self.assertFalse(os.path.exists(thumb_dir))

    # --------------------------------------------------------------------- T4
    def test_purged_thumb_does_not_come_back_from_cache(self):
        self._seed_index(1, OLD_JPEG)
        self._seed_index(0, SIBLING_JPEG)
        payload_a, _data_a = self.payloads[1]
        with self.engine._lock:
            self.assertEqual(self.engine._thumbs[(payload_a, 0.0, 320)], OLD_JPEG)

        status, body = self._purge("/api/torrents/%s/1/purge" % HASH)
        self.assertEqual(status, 204, body)

        # DEPOIS: os bytes velhos não voltam nem da memória nem do disco — a
        # chamada regenera da origem e, com payload falso, o ffmpeg não produz
        # frame, então é FileNotFoundError (o que a rota responde 404).
        with self.assertRaises(FileNotFoundError):
            self.engine.thumbnail(HASH, 1, 0.0, 320)
        with self.engine._lock:
            self.assertNotIn((payload_a, 0.0, 320), self.engine._thumbs)
        # Negativo: a thumb do irmão continua servível direto do cache.
        self.assertEqual(self.engine.thumbnail(HASH, 0, 0.0, 320), SIBLING_JPEG)


if __name__ == "__main__":
    unittest.main(verbosity=2)
