"""Um playlist fechado com ENDLIST que pára antes do fim do arquivo é lixo.

Regressão medida no JoJo S06E07: 1504 s de arquivo, playlist finalizado em
954 s (o remuxer foi encerrado no meio). O caminho "arquivo completo + playlist
usável, reaproveita" devolvia esse resto para sempre, e o episódio travava em
15:54 — qualquer avanço maior caía de volta no começo.
"""
import os
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "app"))

import stream as stream_mod  # noqa: E402


def _write_playlist(body: str) -> str:
    fd, path = tempfile.mkstemp(suffix=".m3u8")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(body)
    return path


class PlaylistTotalsTest(unittest.TestCase):
    def test_soma_e_endlist(self):
        path = _write_playlist(
            "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n"
            "#EXTINF:4.004,\nseg0.m4s\n#EXTINF:3.996,\nseg1.m4s\n"
            "#EXT-X-ENDLIST\n"
        )
        try:
            total, endlist, count = stream_mod._playlist_totals(path)
        finally:
            os.unlink(path)
        self.assertAlmostEqual(total, 8.0, places=3)
        self.assertTrue(endlist)
        self.assertEqual(count, 2)

    def test_em_producao_nao_tem_endlist(self):
        path = _write_playlist("#EXTM3U\n#EXTINF:4.0,\nseg0.m4s\n")
        try:
            total, endlist, count = stream_mod._playlist_totals(path)
        finally:
            os.unlink(path)
        self.assertAlmostEqual(total, 4.0, places=3)
        self.assertFalse(endlist)
        self.assertEqual(count, 1)

    def test_arquivo_ausente_nao_levanta(self):
        total, endlist, count = stream_mod._playlist_totals("/nao/existe.m3u8")
        self.assertEqual((total, endlist, count), (0.0, False, 0))


class PlaylistCoversTest(unittest.TestCase):
    def _engine(self, expected):
        eng = stream_mod.StreamEngine.__new__(stream_mod.StreamEngine)
        eng._lock = threading.RLock()
        eng._durations = {}
        if expected:
            eng._durations[("abc", 0)] = expected
        return eng

    def test_playlist_truncado_nao_cobre(self):
        eng = self._engine(1504.0)
        path = _write_playlist(
            "#EXTM3U\n" + "#EXTINF:4.0,\nseg.m4s\n" * 238 + "#EXT-X-ENDLIST\n")
        try:
            self.assertFalse(eng._playlist_covers("abc", 0, path))
        finally:
            os.unlink(path)

    def test_playlist_completo_cobre(self):
        eng = self._engine(1504.0)
        path = _write_playlist(
            "#EXTM3U\n" + "#EXTINF:4.0,\nseg.m4s\n" * 376 + "#EXT-X-ENDLIST\n")
        try:
            self.assertTrue(eng._playlist_covers("abc", 0, path))
        finally:
            os.unlink(path)

    def test_playlist_aberto_sempre_serve(self):
        eng = self._engine(1504.0)
        path = _write_playlist("#EXTM3U\n#EXTINF:4.0,\nseg.m4s\n")
        try:
            self.assertTrue(eng._playlist_covers("abc", 0, path))
        finally:
            os.unlink(path)

    def test_sem_duracao_conhecida_nao_condena(self):
        eng = self._engine(0)
        eng.file_path = lambda h, i: "/nao/existe.mkv"
        path = _write_playlist("#EXTM3U\n#EXTINF:4.0,\nseg.m4s\n#EXT-X-ENDLIST\n")
        try:
            self.assertTrue(eng._playlist_covers("abc", 0, path))
        finally:
            os.unlink(path)

    def test_folga_de_12s(self):
        eng = self._engine(1504.0)
        path = _write_playlist(
            "#EXTM3U\n" + "#EXTINF:4.0,\nseg.m4s\n" * 374 + "#EXT-X-ENDLIST\n")
        try:
            # 1496 s: dentro da folga do último segmento.
            self.assertTrue(eng._playlist_covers("abc", 0, path))
        finally:
            os.unlink(path)


if __name__ == "__main__":
    unittest.main()
