#!/usr/bin/env python3
"""TRANSLATOR_MODE=local on an image built without the model.

    pytest test/test_translate_mode.py -q

The app image carries the player only (`WITH_LOCAL_TRANSLATION=0`): no Argos
model, no ctranslate2. Asking for `TRANSLATOR_MODE=local` there is a
deployment mistake, and the two things pinned here are that it is never silent
and never a generic 500:

* boot logs one explicit error naming the build arg and the way out;
* `POST …/translate` answers 409 `local_translator_unavailable` (the local code,
  not the generic `translator_unavailable` of "translation is off");
* `/api/session` reports `translator_available: false` without loading a model;
* `TRANSLATOR_MODE=http` without a URL keeps the old, generic code.

No model, no ffmpeg, no socket: the engine is built with a stub RPC and the
handler writes into a bytes buffer.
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

# Nothing is translated in this module; only the "cannot translate" path is.
os.environ.setdefault("SUB_TRANSLATE", "auto")

import main  # noqa: E402
import stream  # noqa: E402
import translate  # noqa: E402


class _Reply:
    """A handler stand-in that captures the JSON answer instead of a socket."""

    def __init__(self):
        self.status = None
        self.payload = None

    def _json(self, status, payload, **_kwargs):
        self.status = int(status)
        self.payload = payload


class LocalTranslatorWithoutModelTest(unittest.TestCase):
    def setUp(self):
        self.empty_dir = tempfile.mkdtemp(prefix="no-model-")
        self.addCleanup(lambda: os.rmdir(self.empty_dir) if os.path.isdir(self.empty_dir) else None)

    def _engine(self):
        """Engine in local mode pointing at a directory with no model."""
        with mock.patch.object(stream, "TRANSLATOR_MODE", "local"), \
                mock.patch.object(stream, "SUB_TRANSLATE_MODE", "auto"), \
                mock.patch.dict(os.environ, {"ARGOS_MODEL_DIR": self.empty_dir}):
            return stream.StreamEngine(None, "/tmp/downloads", "/tmp/hls",
                                       "http://127.0.0.1:8080")

    def test_missing_requirement_names_the_directory(self):
        translator = translate.SubtitleTranslator(self.empty_dir)
        self.assertFalse(translator.available())
        reason = translator.missing_requirement()
        self.assertIsNotNone(reason)
        # Either the runtime or the model is what is missing; the directory is
        # named whenever the model is the reason.
        self.assertTrue(self.empty_dir in reason or "ctranslate2" in reason, reason)
        self.assertEqual(translator.error_code, "local_translator_unavailable")

    def test_enable_translation_raises_the_local_code(self):
        engine = self._engine()
        self.assertFalse(engine.translator_available())
        with self.assertRaises(stream.TranslatorUnavailable) as caught:
            engine.enable_translation("abc123", 0)
        self.assertEqual(caught.exception.code, "local_translator_unavailable")
        # The reason names what is actually missing: the runtime here, the model
        # directory on a host that has ctranslate2 installed but no bundle.
        reason = str(caught.exception)
        self.assertTrue(
            self.empty_dir in reason or "ctranslate2" in reason
            or "sentencepiece" in reason, reason)

    def test_translate_route_answers_409_with_the_explicit_code(self):
        engine = self._engine()
        handler = _Reply()
        with mock.patch.object(main, "ENGINE", engine):
            main.Handler._translate(handler, "abc123", 0)
        self.assertEqual(handler.status, 409)
        self.assertEqual(handler.payload, {"error": "local_translator_unavailable"})

    def test_session_reports_translation_unavailable(self):
        engine = self._engine()
        handler = _Reply()
        with mock.patch.object(main, "ENGINE", engine):
            main.Handler._session(handler)
        self.assertEqual(handler.status, 200)
        self.assertFalse(handler.payload["translator_available"])
        self.assertEqual(handler.payload["translator_mode"], stream.TRANSLATOR_MODE)

    def test_boot_logs_one_explicit_error(self):
        with mock.patch.object(stream, "TRANSLATOR_MODE", "local"), \
                mock.patch.object(stream, "SUB_TRANSLATE_MODE", "auto"), \
                mock.patch.dict(os.environ, {"ARGOS_MODEL_DIR": self.empty_dir}), \
                self.assertLogs("translate", level="ERROR") as logs:
            stream.StreamEngine(None, "/tmp/downloads", "/tmp/hls",
                                "http://127.0.0.1:8080")
        text = "\n".join(logs.output)
        self.assertIn("TRANSLATOR_MODE=local", text)
        self.assertIn("WITH_LOCAL_TRANSLATION=0", text)
        self.assertIn("local_translator_unavailable", text)


class TranslationOffKeepsTheGenericCodeTest(unittest.TestCase):
    def test_off_and_missing_url_answer_translator_unavailable(self):
        # SUB_TRANSLATE=off → no translator at all.
        with mock.patch.object(stream, "SUB_TRANSLATE_MODE", "off"):
            engine = stream.StreamEngine(None, "/tmp/downloads", "/tmp/hls",
                                         "http://127.0.0.1:8080")
        with self.assertRaises(stream.TranslatorUnavailable) as caught:
            engine.enable_translation("abc123", 0)
        self.assertEqual(caught.exception.code, "translator_unavailable")

        # http mode with no URL: same generic code, not the local one.
        translator = translate.HttpTranslator("")
        self.assertFalse(translator.available())
        self.assertEqual(translator.error_code, "translator_unavailable")
        self.assertIsNotNone(translator.missing_requirement())


if __name__ == "__main__":
    unittest.main()
