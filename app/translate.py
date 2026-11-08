"""Real-time subtitle translation with the Argos en->pt-BR model.

The model is a CTranslate2 package (the same ``translate-en_pb`` bundle Argos
Translate installs) loaded directly with ``ctranslate2`` + ``sentencepiece``:
no torch, no spacy, no stanza. When the libraries or the model directory are
missing the translator reports itself unavailable and the caller keeps serving
the original subtitle track.

Every cue is split into sentences before translation because the model drops
short leading sentences when they share one line ("Don't you dare!" vanishes
from "You're not getting away! Don't you dare!"). Inline markup (``<i>``,
``<b>``) is preserved by translating only the text between tags.
"""

from __future__ import annotations

import logging
import os
import re
import threading

log = logging.getLogger(__name__)

# Language codes the model understands (source) and produces (target).
SOURCE_LANG = "en"
TARGET_LANG = "pb"

_SPACE = "\u2581"                     # sentencepiece word marker
_TAG_SPLIT = re.compile(r"(<[^>]*>)")
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?\u2026])\s+")
_TIMING = "-->"

DEFAULT_MODEL_DIR = "/app/models/translate-en_pb-1_9"
DEFAULT_THREADS = 2
CACHE_LIMIT = 8192


class SubtitleTranslator:
    """Lazy CPU translator for WebVTT cues (English -> Brazilian Portuguese)."""

    def __init__(self, model_dir: str | None = None, threads: int = DEFAULT_THREADS):
        self.model_dir = model_dir or os.environ.get("ARGOS_MODEL_DIR") or DEFAULT_MODEL_DIR
        self.threads = max(1, int(threads))
        self._lock = threading.Lock()
        self._load_lock = threading.Lock()
        self._loaded = False
        self._error: str | None = None
        self._ct = None
        self._sp = None
        self._cache: dict[str, str] = {}

    # ------------------------------------------------------------------ model
    def available(self) -> bool:
        """True when the model can translate. Loads it on first call."""
        if not self._loaded:
            self._load()
        return self._loaded

    def _load(self) -> None:
        with self._load_lock:
            if self._loaded or self._error:
                return
            try:
                import ctranslate2
                import sentencepiece as spm

                model_bin = os.path.join(self.model_dir, "model")
                spm_file = os.path.join(self.model_dir, "sentencepiece.model")
                if not os.path.isdir(model_bin) or not os.path.isfile(spm_file):
                    raise FileNotFoundError("model not found in %s" % self.model_dir)
                self._sp = spm.SentencePieceProcessor(model_file=spm_file)
                self._ct = ctranslate2.Translator(
                    model_bin, device="cpu", compute_type="int8",
                    inter_threads=1, intra_threads=self.threads,
                )
                self._loaded = True
                log.info("subtitle translator ready (%s, %d threads)",
                         self.model_dir, self.threads)
            except Exception as exc:  # noqa: BLE001 - translation is optional
                self._error = str(exc)
                log.warning("subtitle translator unavailable: %s", exc)

    def warmup(self) -> None:
        """Load the model and translate one short cue (safe to call in a thread)."""
        if self.available():
            self._translate_sentence("Hello.")

    # ------------------------------------------------------------ translation
    def _translate_sentence(self, text: str) -> str:
        text = text.strip()
        if not text:
            return text
        cached = self._cache.get(text)
        if cached is not None:
            return cached
        tokens = self._sp.encode(text, out_type=str)
        if not tokens:
            return text
        with self._lock:
            result = self._ct.translate_batch(
                [tokens], beam_size=2, max_decoding_length=256,
            )[0]
        out = "".join(result.hypotheses[0]).replace(_SPACE, " ").strip()
        if not out:
            return text
        if len(self._cache) >= CACHE_LIMIT:
            self._cache.clear()
        self._cache[text] = out
        return out

    def _translate_text(self, text: str) -> str:
        """Translate a run of plain text, sentence by sentence."""
        parts = [p for p in _SENTENCE_SPLIT.split(text) if p.strip()]
        if not parts:
            return text
        return " ".join(self._translate_sentence(p) for p in parts)

    def translate_line(self, line: str) -> str:
        """Translate one run of cue text, keeping inline tags and outer whitespace."""
        if not line.strip():
            return line
        pieces = _TAG_SPLIT.split(line)
        out = []
        for piece in pieces:
            if not piece:
                continue
            if piece.startswith("<") and piece.endswith(">"):
                out.append(piece)
                continue
            if not piece.strip():
                out.append(piece)
                continue
            lead = piece[:len(piece) - len(piece.lstrip())]
            trail = piece[len(piece.rstrip()):]
            out.append(lead + self._translate_text(piece) + trail)
        return "".join(out)

    # -------------------------------------------------------------------- vtt
    def translate_vtt(self, body: str) -> str:
        """Translate every cue of a WebVTT document, timing lines untouched."""
        if not self.available():
            return body
        lines = body.replace("\r\n", "\n").split("\n")
        out: list[str] = []
        i = 0
        while i < len(lines):
            if not lines[i].strip():
                out.append(lines[i])
                i += 1
                continue
            block = []
            while i < len(lines) and lines[i].strip():
                block.append(lines[i])
                i += 1
            out.extend(self._translate_block(block))
        return "\n".join(out)

    def _translate_block(self, block: list[str]) -> list[str]:
        head = block[0].strip()
        if head.startswith("WEBVTT") or head.startswith("NOTE") \
                or head.startswith("STYLE") or head.startswith("REGION"):
            return block
        timing = next((n for n, line in enumerate(block) if _TIMING in line), None)
        if timing is None:
            return block
        text = " ".join(line.strip() for line in block[timing + 1:] if line.strip())
        if not text:
            return block[:timing + 1]
        # One cue is translated as one unit: a line break in the middle of a
        # sentence would otherwise produce a broken translation per line. The
        # player wraps the resulting single line to the video width.
        return block[:timing + 1] + [self.translate_line(text)]
