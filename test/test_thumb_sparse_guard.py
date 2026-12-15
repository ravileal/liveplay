#!/usr/bin/env python3
"""Guarda de thumb esparsa: torrent não gera frame de byte ainda não baixado.

    python3 -m pytest test/test_thumb_sparse_guard.py -q

Contexto (spec 05, medido em produção): durante o download de um pack, a
thumb de um episódio ainda esparso foi gerada na posição de 30 s sobre peças
não baixadas, virou um JPEG em branco de 581 bytes e ficou cacheada por 24 h
— a TV mostrava thumb branca até depois de o arquivo completar.

O contrato fixado aqui (antes/durante/depois, asserção positiva e negativa):

* S1 sparse não gera: ``bytesCompleted`` abaixo do offset estimado do
  instante pedido -> ``FileNotFoundError`` (a rota responde 404) e **nenhum**
  `.jpg` em disco nem entrada em memória; o ffmpeg nem é chamado;
* S2 com bytes gera: ``bytesCompleted`` cobrindo o instante -> JPEG real,
  cacheado em memória e em disco como hoje;
* duração desconhecida (probe = 0) é tratada como sem cobertura, mesmo com
  o arquivo completo: 404 sem gerar nem cachear;
* fronteira: o byte do offset estimado só está baixado quando
  ``bytesCompleted > offset`` — igualdade é o primeiro byte faltante;
* arquivo local (biblioteca) não passa pela guarda: o arquivo em disco é a
  fonte inteira e a geração de thumb local não muda.

O offset estimado é o mapeamento linear tempo->byte que as estruturas
existentes sustentam: ``position / duration * length``, com ``length``/
``bytesCompleted`` do ``_file_entry`` (o merge de ``fileStats``) e a duração
do probe de markers que o próprio ``thumbnail()`` já faz. Sem metadado novo.

Spec 06 (cobertura contígua, não total baixado): com o picker rarest-first
o total ``bytesCompleted`` passa do offset mas a peça da posição pode ser um
buraco — o critério agregado de S1/S2 acima (mantido como fallback de
``_available_until`` sem bitfield) não prova cobertura na posição. A guarda
passa a exigir **prefixo contíguo desde o byte 0** até o offset estimado
(``_available_until(torrent, entry, 0, estimado + 1) > estimado``): nenhuma
peça do prefixo pode faltar. Só a peça do offset — ou uma janela limitada
para trás — não prova a cadeia de keyframes que o input-seek decodifica
(GOP pode passar de qualquer janela fixa); sem o prefixo completo, 404
fail-closed e o cliente retenta. Casos CG:

* CG1 buraco na posição: total alto, peça do offset faltando -> 404, sem
  ffmpeg, sem cache (memória/disco) — RED contra o código agregado, que
  gerava e cacheava o JPEG;
* CG1b prefixo quebrado na peça anterior: peça do offset presente, mas a
  peça 0 faltando -> recusa igual (o input-seek do ffmpeg decodifica a
  partir do keyframe anterior; sem ele, o frame extraído é o próximo
  decodificável, errado, e seria cacheado por 24h) — RED contra a checagem
  só-a-partir-do-offset;
* CG1c prefixo quebrado no meio: peça do offset presente e total alto, mas
  peça anterior distante faltando (fora de qualquer janela limitada para
  trás) -> recusa; prefixo completo até o offset -> gera — RED contra a
  janela limitada (pinagem do review em delta);
* CG2 coberto contíguo: prefixo completo até o offset -> gera e cacheia
  como hoje, repetição sai da memória sem ffmpeg;
* CG3 fronteira: prefixo terminando antes do offset recusa mesmo com total
  alto; prefixo passando do offset gera mesmo com cauda faltando e arquivo
  incompleto; duração desconhecida recusa (já pinado acima).
"""
import base64
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.path.insert(0, os.path.join(HERE, "..", "app"))

import stream as stream_mod  # noqa: E402

HASH = "0123456789abcdef0123456789abcdef01234567"
HAS_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
FAKE_JPEG = b"\xff\xd8\xff\xe0fake-jpeg-frame"


def _make_sample(dirpath):
    """Generate a 3 s H.264/AAC MP4 (the same shape test_markers_thumb uses)."""
    path = os.path.join(dirpath, "sample.mp4")
    subprocess.run(
        [shutil.which("ffmpeg") or "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=10",
         "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
         "-map", "0:v", "-map", "1:a",
         "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
         "-c:a", "aac", "-shortest", path],
        check=True, capture_output=True, timeout=60)
    return path


@unittest.skipUnless(HAS_FFMPEG, "ffmpeg/ffprobe not installed")
class ThumbSparseGuardTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="thumb-sparse-")
        cls.addClassCleanup(shutil.rmtree, cls.tmp, True)
        cls.sample = _make_sample(cls.tmp)
        cls.size = os.path.getsize(cls.sample)

    def setUp(self):
        self.hls = os.path.join(self.tmp, "hls-" + self._testMethodName)
        # length/bytesCompleted are what the guard reads; tests move
        # bytesCompleted to simulate the download frontier.
        self.state = {"length": self.size, "bytesCompleted": 0}

        def _entry(torrent, index):
            return {"name": "sample.mp4", "length": self.state["length"],
                    "bytesCompleted": self.state["bytesCompleted"]}

        self.engine = stream_mod.StreamEngine(
            None, self.tmp, self.hls, "http://127.0.0.1:8080")
        self.engine._torrent = lambda hash_str: {"downloadDir": self.tmp}
        self.engine._file_entry = _entry
        self.engine._path_from_entry = (
            lambda entry, torrent, hash_str, index: self.sample)

    # ------------------------------------------------------------- helpers
    def _jpgs_on_disk(self):
        thumb_dir = self.engine._thumb_dir(HASH, 0)
        if not os.path.isdir(thumb_dir):
            return []
        return sorted(n for n in os.listdir(thumb_dir) if n.endswith(".jpg"))

    def _seed_markers(self, duration):
        """Duration known without probing: markers() serves the cached probe."""
        self.engine._markers[self.sample] = {
            "duration": duration, "source": "none" if duration else "unavailable",
            "markers": [], "chapters": [], "intro": None, "outro": None}

    def _fake_ffmpeg(self):
        return mock.Mock(return_value=subprocess.CompletedProcess(
            args=[], returncode=0, stdout=FAKE_JPEG, stderr=b""))

    def _install_bitfield(self, present, bytes_completed,
                          piece_size=1000, piece_count=3):
        """Simula um torrent esparso: agregado alto, peças nomeadas presentes.

        O buraco é só no metadado (bitfield base64 + pieceSize/pieceCount do
        snapshot RPC): nenhum sleep, nenhuma peça real movimentada. Os
        fixtures usam ``bytes_completed < length`` de propósito — com o
        arquivo completo o ``_available_until`` nem olha o bitfield e o
        teste não provaria nada sobre contiguidade.
        """
        bits = bytearray((piece_count + 7) // 8)
        for piece in present:
            bits[piece >> 3] |= 0x80 >> (piece & 7)
        pieces = base64.b64encode(bytes(bits)).decode("ascii")
        length = piece_size * piece_count
        self.state.update(length=length, bytesCompleted=bytes_completed)
        torrent = {"downloadDir": self.tmp, "pieceSize": piece_size,
                   "pieceCount": piece_count, "pieces": pieces}

        def _entry(torrent_, index):
            return {"name": "sample.mp4", "length": length,
                    "bytesCompleted": self.state["bytesCompleted"], "offset": 0}

        self.engine._torrent = lambda hash_str: dict(torrent)
        self.engine._file_entry = _entry

    # ------------------------------------------------------------------ S1
    def test_s1_sparse_position_is_404_and_writes_no_cache(self):
        # ANTES: nada cacheado, nenhum jpg — o arquivo físico existe (é
        # transmission sparse em disco), só os bytes da posição faltam.
        self.state["bytesCompleted"] = self.size // 10
        self.assertEqual(self.engine._thumbs, {}, "starts with empty memory cache")
        self.assertEqual(self._jpgs_on_disk(), [], "starts with no jpg on disk")

        # DURANTE: 2.0 s de 3 s estima ~2/3 do arquivo, muito além de 1/10.
        with self.assertRaises(FileNotFoundError):
            self.engine.thumbnail(HASH, 0, 2.0, 160)

        # DEPOIS (negativo nos dois caches): frame em branco não nasceu.
        self.assertEqual(self.engine._thumbs, {}, "sparse thumb must not enter memory")
        self.assertEqual(self._jpgs_on_disk(), [], "sparse thumb must not reach disk")
        thumb_dir = self.engine._thumb_dir(HASH, 0)
        leftovers = os.listdir(thumb_dir) if os.path.isdir(thumb_dir) else []
        self.assertEqual(leftovers, [], "not even a .part may be left behind")

    def test_s1_sparse_position_never_runs_ffmpeg(self):
        # Deterministic twin of S1: seeded duration, fake ffmpeg that would
        # happily emit a JPEG — the guard must refuse before ever calling it.
        self._seed_markers(3.0)
        self.state.update(length=3000, bytesCompleted=999)  # 1.0s of 3s -> offset 1000
        ffmpeg = self._fake_ffmpeg()

        # ANTES: cache vazio dos dois lados.
        self.assertEqual(self.engine._thumbs, {})
        self.assertEqual(self._jpgs_on_disk(), [])

        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            with self.assertRaises(FileNotFoundError):
                self.engine.thumbnail(HASH, 0, 1.0, 160)

        # DEPOIS: ffmpeg não rodou, nada foi cacheado nem escrito.
        self.assertEqual(ffmpeg.call_count, 0, "ffmpeg must not run on sparse bytes")
        self.assertEqual(self.engine._thumbs, {})
        self.assertEqual(self._jpgs_on_disk(), [])

    # ------------------------------------------------------------------ S2
    def test_s2_covered_position_generates_and_caches_like_today(self):
        # ANTES: bytes abaixo da posição (recusa, provado em S1).
        self.state["bytesCompleted"] = self.size // 10
        with self.assertRaises(FileNotFoundError):
            self.engine.thumbnail(HASH, 0, 1.2, 160)
        self.assertEqual(self._jpgs_on_disk(), [])

        # DURANTE/DEPOIS: bytes cobrindo o instante -> JPEG real, como hoje.
        self.state["bytesCompleted"] = self.size
        data = self.engine.thumbnail(HASH, 0, 1.2, 160)

        self.assertTrue(data.startswith(stream_mod.JPEG_MAGIC))
        self.assertTrue(data.endswith(b"\xff\xd9"))
        self.assertGreater(len(data), 0)
        self.assertEqual(self._jpgs_on_disk(), ["t000001200_w160.jpg"])
        key = (self.sample, 1.2, 160)
        self.assertEqual(self.engine._thumbs.get(key), data, "memory cache populated")

        # E o repetido sai do cache de memória, sem ffmpeg.
        with mock.patch.object(stream_mod.subprocess, "run",
                               side_effect=AssertionError("memory cache missed")):
            self.assertEqual(self.engine.thumbnail(HASH, 0, 1.2, 160), data)

    # ------------------------------------------- duração desconhecida
    def test_unknown_duration_is_uncovered_even_when_complete(self):
        # Sem duração não há como estimar o offset: sem cobertura (404),
        # mesmo com bytesCompleted == length. Nada é gerado nem cacheado.
        self._seed_markers(0.0)
        self.state.update(length=3000, bytesCompleted=3000)
        ffmpeg = self._fake_ffmpeg()

        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            with self.assertRaises(FileNotFoundError):
                self.engine.thumbnail(HASH, 0, 1.0, 160)

        self.assertEqual(ffmpeg.call_count, 0)
        self.assertEqual(self.engine._thumbs, {})
        self.assertEqual(self._jpgs_on_disk(), [])

    # ------------------------------------------- fronteira do byte
    def test_byte_at_the_estimated_offset_is_the_first_missing_byte(self):
        # length=3000, duration=3, t=1.0 -> offset estimado 1000.
        # bytesCompleted == 1000 cobre [0,1000): o byte 1000 ainda falta.
        self._seed_markers(3.0)
        self.state.update(length=3000, bytesCompleted=1000)
        ffmpeg = self._fake_ffmpeg()
        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            with self.assertRaises(FileNotFoundError):
                self.engine.thumbnail(HASH, 0, 1.0, 160)
        self.assertEqual(ffmpeg.call_count, 0)
        self.assertEqual(self.engine._thumbs, {})

        # Um byte a mais cobre a posição e o caminho de hoje volta inteiro.
        self.state["bytesCompleted"] = 1001
        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            data = self.engine.thumbnail(HASH, 0, 1.0, 160)
        self.assertEqual(data, FAKE_JPEG)
        self.assertEqual(ffmpeg.call_count, 1)
        self.assertEqual(self.engine._thumbs.get((self.sample, 1.0, 160)), FAKE_JPEG)

    # ------------------------------------------------- CG: cobertura contígua
    # Geometria dos fixtures CG: length=3000, piece_size=1000 (3 peças),
    # duration=3s. t=1.0 -> offset estimado 1000 (início da peça 1);
    # t=1.5 -> 1500 (meio da peça 1).
    def test_cg1_hole_at_position_refuses_despite_high_total(self):
        # ANTES: total 2500 > offset 1000 (a guarda agregada antiga passa),
        # mas a peça 1 — a da posição — é um buraco no bitfield.
        self._seed_markers(3.0)
        self._install_bitfield(present=(0, 2), bytes_completed=2500)
        ffmpeg = self._fake_ffmpeg()
        self.assertEqual(self.engine._thumbs, {}, "starts with empty memory cache")
        self.assertEqual(self._jpgs_on_disk(), [], "starts with no jpg on disk")

        # DURANTE: buraco na posição -> 404 via FileNotFoundError.
        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            with self.assertRaises(FileNotFoundError):
                self.engine.thumbnail(HASH, 0, 1.0, 160)

        # DEPOIS: ffmpeg não rodou e o JPEG em branco não nasceu em cache nenhum.
        self.assertEqual(ffmpeg.call_count, 0, "ffmpeg must not run over a hole")
        self.assertEqual(self.engine._thumbs, {}, "blank frame must not enter memory")
        self.assertEqual(self._jpgs_on_disk(), [], "blank frame must not reach disk")
        thumb_dir = self.engine._thumb_dir(HASH, 0)
        leftovers = os.listdir(thumb_dir) if os.path.isdir(thumb_dir) else []
        self.assertEqual(leftovers, [], "not even a .part may be left behind")

    def test_cg1_preceding_piece_missing_refuses_despite_present_offset_piece(self):
        # Pinagem do review: t=1.5 -> offset 1500 na peça 1, presente; a
        # peça 0 (keyframe/GOP anterior, de onde o input-seek decodifica)
        # falta, com total 2500 acima do offset e abaixo do length. Só
        # olhar a peça do offset gera o frame errado e o cacheia; a guarda
        # tem de recusar olhando a janela para trás a partir do offset.
        self._seed_markers(3.0)
        self._install_bitfield(present=(1, 2), bytes_completed=2500)
        ffmpeg = self._fake_ffmpeg()

        # ANTES: cache vazio dos dois lados.
        self.assertEqual(self.engine._thumbs, {}, "starts with empty memory cache")
        self.assertEqual(self._jpgs_on_disk(), [], "starts with no jpg on disk")

        # DURANTE: peça anterior faltando -> 404 via FileNotFoundError.
        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            with self.assertRaises(FileNotFoundError):
                self.engine.thumbnail(HASH, 0, 1.5, 160)

        # DEPOIS: ffmpeg não rodou e nada foi cacheado nem escrito.
        self.assertEqual(ffmpeg.call_count, 0, "ffmpeg must not run without the preceding GOP")
        self.assertEqual(self.engine._thumbs, {}, "wrong frame must not enter memory")
        self.assertEqual(self._jpgs_on_disk(), [], "wrong frame must not reach disk")
        thumb_dir = self.engine._thumb_dir(HASH, 0)
        leftovers = os.listdir(thumb_dir) if os.path.isdir(thumb_dir) else []
        self.assertEqual(leftovers, [], "not even a .part may be left behind")

    def test_cg1_prefix_broken_in_the_middle_refuses_despite_present_offset_piece(self):
        # Pinagem do review (delta): só um prefixo contíguo desde o byte 0
        # prova a cadeia de keyframes até o alvo — qualquer janela limitada
        # para trás é heurística (GOP pode passar de 1 peça/1MiB). Geometria
        # grande de propósito: length=2_000_000, piece_size=100_000 (20
        # peças), duration=10s, t=7.75 -> offset 1_550_000 (peça 15). A peça
        # 2 falta no meio do prefixo; todas as demais, inclusive a do offset,
        # estão presentes e o total (1_900_000) passa do offset. Uma janela
        # de 1MiB para trás a partir do offset nem enxerga a peça 2 e gera o
        # frame; o prefixo recusa (404, cliente retenta depois).
        self._seed_markers(10.0)
        ffmpeg = self._fake_ffmpeg()
        all_pieces = tuple(range(20))

        # ANTES/DURANTE: prefixo quebrado no meio -> recusa sem ffmpeg/cache.
        self._install_bitfield(
            present=tuple(p for p in all_pieces if p != 2),
            bytes_completed=1_900_000, piece_size=100_000, piece_count=20)
        self.assertEqual(self.engine._thumbs, {}, "starts with empty memory cache")
        self.assertEqual(self._jpgs_on_disk(), [], "starts with no jpg on disk")
        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            with self.assertRaises(FileNotFoundError):
                self.engine.thumbnail(HASH, 0, 7.75, 160)
        self.assertEqual(ffmpeg.call_count, 0, "ffmpeg must not run on a broken prefix")
        self.assertEqual(self.engine._thumbs, {})
        self.assertEqual(self._jpgs_on_disk(), [])

        # DEPOIS: a peça 2 lands, prefixo completo até o offset -> gera e
        # cacheia como hoje; repetição sai da memória sem ffmpeg.
        self._install_bitfield(
            present=all_pieces, bytes_completed=1_900_000,
            piece_size=100_000, piece_count=20)
        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            data = self.engine.thumbnail(HASH, 0, 7.75, 160)
        self.assertEqual(data, FAKE_JPEG)
        self.assertEqual(ffmpeg.call_count, 1)
        self.assertEqual(self.engine._thumbs.get((self.sample, 7.75, 160)), FAKE_JPEG)
        self.assertEqual(self._jpgs_on_disk(), ["t000007750_w160.jpg"])
        with mock.patch.object(stream_mod.subprocess, "run",
                               side_effect=AssertionError("memory cache missed")):
            self.assertEqual(self.engine.thumbnail(HASH, 0, 7.75, 160), data)

    def test_cg2_contiguous_at_position_generates_and_caches(self):
        self._seed_markers(3.0)
        ffmpeg = self._fake_ffmpeg()

        # ANTES: buraco na peça 1 -> recusa (mesma fixture do CG1).
        self._install_bitfield(present=(0, 2), bytes_completed=2500)
        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            with self.assertRaises(FileNotFoundError):
                self.engine.thumbnail(HASH, 0, 1.0, 160)
        self.assertEqual(ffmpeg.call_count, 0)
        self.assertEqual(self._jpgs_on_disk(), [])

        # DURANTE/DEPOIS: a peça 1 lands (total inalterado, ainda < length):
        # gera o JPEG real como hoje e cacheia em memória + disco.
        self._install_bitfield(present=(0, 1, 2), bytes_completed=2500)
        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            data = self.engine.thumbnail(HASH, 0, 1.0, 160)
        self.assertEqual(data, FAKE_JPEG)
        self.assertEqual(ffmpeg.call_count, 1)
        self.assertEqual(self._jpgs_on_disk(), ["t000001000_w160.jpg"])
        self.assertEqual(self.engine._thumbs.get((self.sample, 1.0, 160)), FAKE_JPEG)

        # Repetição sai do cache de memória, sem ffmpeg.
        with mock.patch.object(stream_mod.subprocess, "run",
                               side_effect=AssertionError("memory cache missed")):
            self.assertEqual(self.engine.thumbnail(HASH, 0, 1.0, 160), data)

    def test_cg3_run_ending_before_offset_refuses_despite_high_total(self):
        # t=1.5 -> offset 1500 (peça 1). Peças 0 e 2 presentes, total 2900
        # (quase completo), mas a corrida contígua morre na peça 1, antes
        # do offset: recusa sem ffmpeg nem cache.
        self._seed_markers(3.0)
        self._install_bitfield(present=(0, 2), bytes_completed=2900)
        ffmpeg = self._fake_ffmpeg()
        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            with self.assertRaises(FileNotFoundError):
                self.engine.thumbnail(HASH, 0, 1.5, 160)
        self.assertEqual(ffmpeg.call_count, 0)
        self.assertEqual(self.engine._thumbs, {})
        self.assertEqual(self._jpgs_on_disk(), [])

    def test_cg3_run_passing_the_offset_generates_despite_missing_tail(self):
        # Mesma posição (offset 1500), mas a peça 1 está presente: a corrida
        # passa do offset e morre na peça 2 — gera mesmo incompleto, com o
        # total (2500) igual ao do caso de recusa e abaixo do length.
        self._seed_markers(3.0)
        self._install_bitfield(present=(0, 1), bytes_completed=2500)
        ffmpeg = self._fake_ffmpeg()
        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            data = self.engine.thumbnail(HASH, 0, 1.5, 160)
        self.assertEqual(data, FAKE_JPEG)
        self.assertEqual(ffmpeg.call_count, 1)
        self.assertEqual(self.engine._thumbs.get((self.sample, 1.5, 160)), FAKE_JPEG)
        self.assertEqual(self._jpgs_on_disk(), ["t000001500_w160.jpg"])

    def test_cg3_unknown_duration_refuses_even_with_full_bitfield(self):
        # Duração desconhecida segue fail-closed na guarda contígua, mesmo
        # com bitfield completo e total == length.
        self._seed_markers(0.0)
        self._install_bitfield(present=(0, 1, 2), bytes_completed=3000)
        ffmpeg = self._fake_ffmpeg()
        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            with self.assertRaises(FileNotFoundError):
                self.engine.thumbnail(HASH, 0, 1.0, 160)
        self.assertEqual(ffmpeg.call_count, 0)
        self.assertEqual(self.engine._thumbs, {})
        self.assertEqual(self._jpgs_on_disk(), [])

    # ------------------------------------------- arquivo local intocado
    def test_local_library_entry_bypasses_the_guard(self):
        # Biblioteca completa em disco: a geração local não muda (ban-list).
        # Mesmo com o fake de bytesCompleted zerado e duração conhecida, a
        # chave registrada em _local pula a guarda e gera como sempre.
        self.engine._local[HASH] = {"path": self.sample, "length": self.size}
        self._seed_markers(3.0)
        self.state.update(length=3000, bytesCompleted=0)
        ffmpeg = self._fake_ffmpeg()

        with mock.patch.object(stream_mod.subprocess, "run", ffmpeg):
            data = self.engine.thumbnail(HASH, 0, 1.0, 160)

        self.assertEqual(data, FAKE_JPEG)
        self.assertEqual(ffmpeg.call_count, 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
