#!/usr/bin/env python3
"""Unit tests for the external ffmpeg/ffprobe binary override.

Run from the checkout (no real binary is spawned):

    python3 -m unittest discover -s test -p test_external_ffmpeg.py -v

The player used to hard-code ``"ffmpeg"``/``"ffprobe"`` as argv[0] at seven
sites. With the shared tools volume the paths come from ``FFMPEG_BIN`` and
``FFPROBE_BIN``; when those variables are absent the PATH lookup is unchanged.
These tests pin one ffmpeg site (full VTT extraction) and one ffprobe site
(chapter probe), for both the override and the fallback. A source-level check
guards the remaining argv sites against a literal binary name.
"""
import contextlib
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "app"))

import stream as stream_mod  # noqa: E402

BIN_ENV = ("FFMPEG_BIN", "FFPROBE_BIN")


@contextlib.contextmanager
def binary_env(**values):
    """Set the given BIN variables with the others absent, then restore all."""
    saved = {name: os.environ.get(name) for name in BIN_ENV}
    for name in BIN_ENV:
        os.environ.pop(name, None)
    os.environ.update(values)
    try:
        yield
    finally:
        for name, value in saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value


class ExternalBinaryArgvTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.engine = stream_mod.StreamEngine(
            None, self.tmp, self.tmp, "http://127.0.0.1:8080")
        self.source = os.path.join(self.tmp, "episode.mkv")
        self.engine._subtitle_source = lambda *_args: self.source

    def _ffmpeg_argv(self):
        """Capture argv[0] of a real ffmpeg spawn site (full VTT extraction)."""
        proc = mock.Mock(pid=4242)
        with mock.patch.object(stream_mod.subprocess, "Popen", return_value=proc) as popen:
            out = os.path.join(self.tmp, "out", "track.vtt")
            self.engine._extract_full_vtt("abc123", 0, 2, out)
        argv = popen.call_args[0][0]
        self.assertEqual(argv[argv.index("-i") + 1], self.source)
        return argv

    def _ffprobe_argv(self):
        """Capture argv[0] of a real ffprobe site (chapter probe)."""
        result = subprocess.CompletedProcess(
            [], 0, '{"format": {"duration": "12.5"}, "chapters": []}', "")
        with mock.patch.object(stream_mod.subprocess, "run", return_value=result) as run:
            duration, markers = self.engine._probe_chapters(self.source)
        self.assertEqual(duration, 12.5, "the probe branch must actually run")
        self.assertEqual(markers, [])
        return run.call_args[0][0]

    def test_ffmpeg_uses_env_override(self):
        with binary_env(FFMPEG_BIN="/opt/ffmpeg/ffmpeg"):
            argv = self._ffmpeg_argv()
        self.assertEqual(argv[0], "/opt/ffmpeg/ffmpeg")

    def test_ffmpeg_falls_back_to_path(self):
        with binary_env():
            argv = self._ffmpeg_argv()
        self.assertEqual(argv[0], "ffmpeg")

    def test_ffprobe_uses_env_override(self):
        with binary_env(FFPROBE_BIN="/opt/ffmpeg/ffprobe"):
            argv = self._ffprobe_argv()
        self.assertEqual(argv[0], "/opt/ffmpeg/ffprobe")

    def test_ffprobe_falls_back_to_path(self):
        with binary_env():
            argv = self._ffprobe_argv()
        self.assertEqual(argv[0], "ffprobe")

    def test_empty_env_value_falls_back_to_path(self):
        with binary_env(FFMPEG_BIN="", FFPROBE_BIN=""):
            self.assertEqual(self._ffmpeg_argv()[0], "ffmpeg")
            self.assertEqual(self._ffprobe_argv()[0], "ffprobe")

    def test_helpers_read_env_at_call_time(self):
        with binary_env():
            self.assertEqual(stream_mod.ffmpeg_bin(), "ffmpeg")
            self.assertEqual(stream_mod.ffprobe_bin(), "ffprobe")
        with binary_env(FFMPEG_BIN="/opt/ffmpeg/ffmpeg",
                        FFPROBE_BIN="/opt/ffmpeg/ffprobe"):
            self.assertEqual(stream_mod.ffmpeg_bin(), "/opt/ffmpeg/ffmpeg")
            self.assertEqual(stream_mod.ffprobe_bin(), "/opt/ffmpeg/ffprobe")

    def test_no_literal_binary_starts_an_argv_in_stream_source(self):
        """The other spawn sites must go through the helpers too."""
        with open(stream_mod.__file__, "r", encoding="utf-8") as fh:
            lines = fh.readlines()
        literals = [
            "%d: %s" % (number, line.rstrip())
            for number, line in enumerate(lines, 1)
            if line.lstrip().startswith(('"ffmpeg",', '"ffprobe",'))
        ]
        self.assertEqual(literals, [], "literal argv[0] left at: %s" % literals)


if __name__ == "__main__":
    unittest.main(verbosity=2)
