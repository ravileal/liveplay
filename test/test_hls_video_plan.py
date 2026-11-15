#!/usr/bin/env python3
"""Unit tests for the HLS video plan (stream copy vs transcode).

Run inside the app container:

    docker exec torrent-play-app python -m unittest discover -s /app/test -v

The plan decides whether ffmpeg remuxes the source video untouched or re-encodes
it to H.264. Desktop browsers have no HEVC decoder at all (Chromium on Linux
reports ``MediaSource.isTypeSupported('video/mp4; codecs="hvc1..."') == false``),
so copying an HEVC source produces a playlist that loads and stays black, while
a phone with hardware HEVC plays the very same stream. An unknown codec must
therefore never be copied through.
"""
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app"))

import stream as stream_mod  # noqa: E402

HASH = "0123456789abcdef0123456789abcdef01234567"


def _engine(tmpdir):
    """StreamEngine with the Transmission side stubbed out."""
    engine = stream_mod.StreamEngine(None, tmpdir, tmpdir, "http://127.0.0.1:8080")
    engine._torrent = lambda hash_str: {"downloadDir": tmpdir}
    engine._file_entry = lambda torrent, index: {"name": "episode.mkv"}
    engine._path_from_entry = lambda entry, torrent, hash_str, index: os.path.join(tmpdir, "episode.mkv")
    return engine


def _probe(stdout):
    """A subprocess.run stand-in that returns the given ffprobe output."""
    return mock.Mock(return_value=subprocess.CompletedProcess(args=[], returncode=0, stdout=stdout, stderr=""))


class VideoPlanTest(unittest.TestCase):
    def _plan(self, engine, stdout=None, side_effect=None):
        run = _probe(stdout) if stdout is not None else mock.Mock(side_effect=side_effect)
        with mock.patch.object(stream_mod.subprocess, "run", run):
            return engine._video_plan(HASH, 0)

    def test_hevc_ten_bit_is_transcoded(self):
        with tempfile.TemporaryDirectory() as tmp:
            plan = self._plan(_engine(tmp), stdout="hevc\nyuv420p10le\n")
        self.assertEqual(plan, "transcode")

    def test_hevc_eight_bit_is_transcoded(self):
        with tempfile.TemporaryDirectory() as tmp:
            plan = self._plan(_engine(tmp), stdout="hevc\nyuv420p\n")
        self.assertEqual(plan, "transcode")

    def test_h264_eight_bit_is_copied(self):
        with tempfile.TemporaryDirectory() as tmp:
            plan = self._plan(_engine(tmp), stdout="h264\nyuv420p\n")
        self.assertEqual(plan, "copy")

    def test_h264_ten_bit_is_transcoded(self):
        with tempfile.TemporaryDirectory() as tmp:
            plan = self._plan(_engine(tmp), stdout="h264\nyuv420p10le\n")
        self.assertEqual(plan, "transcode")

    def test_unreadable_file_transcodes_instead_of_copying(self):
        """A file that is still being created must not be copied blindly."""
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            plan = self._plan(engine, side_effect=FileNotFoundError("episode.mkv"))
            self.assertEqual(plan, "transcode")
            self.assertEqual(engine._plans, {}, "an unknown codec must not be cached")

    def test_later_probe_still_takes_the_cheap_path(self):
        """Once the file is readable, an H.264 source is copied again."""
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            self._plan(engine, side_effect=FileNotFoundError("episode.mkv"))
            self.assertEqual(self._plan(engine, stdout="h264\nyuv420p\n"), "copy")

    def test_empty_ffprobe_output_transcodes(self):
        with tempfile.TemporaryDirectory() as tmp:
            plan = self._plan(_engine(tmp), stdout="")
        self.assertEqual(plan, "transcode")

    def test_off_mode_copies_and_force_mode_transcodes(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            with mock.patch.object(stream_mod, "HLS_VIDEO_MODE", "off"):
                self.assertEqual(engine._video_plan(HASH, 0), "copy")
            with mock.patch.object(stream_mod, "HLS_VIDEO_MODE", "force"):
                self.assertEqual(engine._video_plan(HASH, 0), "transcode")


class SpawnArgsTest(unittest.TestCase):
    """The ffmpeg argv built by _spawn_locked for each video branch."""

    def _argv(self, tmp, stdout):
        """Run _spawn_locked with ffprobe and ffmpeg stubbed, return the argv."""
        engine = _engine(tmp)
        popen = mock.Mock(return_value=mock.Mock(pid=4242))
        with mock.patch.object(stream_mod.subprocess, "run", _probe(stdout)):
            with mock.patch.object(stream_mod.subprocess, "Popen", popen):
                engine._spawn_locked(HASH, 0, os.path.join(tmp, "hls"), 0)
        self.assertTrue(popen.called, "spawn must reach subprocess.Popen")
        return popen.call_args[0][0]

    def test_transcode_leaves_level_to_the_encoder(self):
        """A fixed High@L5.1 on 1080p exceeds what TVs guarantee (4.2)."""
        with tempfile.TemporaryDirectory() as tmp:
            argv = self._argv(tmp, "hevc\nyuv420p10le\n")
        self.assertNotIn("-level", argv, "libx264 must derive the level itself")
        self.assertIn("-profile:v", argv)
        self.assertEqual(argv[argv.index("-profile:v") + 1], "high")
        self.assertIn("libx264", argv, "the transcode branch must re-encode")

    def test_copy_branch_still_stream_copies(self):
        with tempfile.TemporaryDirectory() as tmp:
            argv = self._argv(tmp, "h264\nyuv420p\n")
        self.assertIn("-c:v", argv)
        self.assertEqual(argv[argv.index("-c:v") + 1], "copy")
        self.assertNotIn("-level", argv)


if __name__ == "__main__":
    unittest.main(verbosity=2)
