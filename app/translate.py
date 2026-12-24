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

import json
import logging
import os
import re
import threading
import time
import urllib.request

log = logging.getLogger(__name__)

# Language codes the model understands (source) and produces (target).
SOURCE_LANG = "en"
TARGET_LANG = "pb"

_SPACE = "\u2581"                     # sentencepiece word marker
_TAG_SPLIT = re.compile(r"(<[^>]*>)")
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?\u2026])\s+")
_TIMING = "-->"
# WebVTT timestamps, as accepted by the translator contract ("00:00:01.000").
_TIMING_RE = re.compile(
    r"^(?P<start>(?:\d{1,3}:)?\d{1,2}:\d{2}[.,]\d{2,3})"
    r"\s*-->\s*"
    r"(?P<end>(?:\d{1,3}:)?\d{1,2}:\d{2}[.,]\d{2,3})"
)
# Service-side translation (the stack's translator container) instead of the
# local CTranslate2 model. Short timeout: a subtitle segment is worth nothing
# if it delays playback, so a failure falls back to the original cue text.
DEFAULT_HTTP_TIMEOUT = 8.0
HTTP_RETRIES = 1
CUES_PATH = "/cues"
# How many cues one POST /cues carries. The service needs ~63 ms per cue and
# the timeout above is 8 s, so a whole document pasted into one request dies at
# ~125 cues: a measured 316-cue document took 19.69 s and the service answered
# 200 with the ORIGINAL English cues. 40 cues is ~2.4 s measured, a 3x margin.
TRANSLATOR_BATCH_CUES = int(os.environ.get("TRANSLATOR_BATCH_CUES", "40"))

# Whole-document work (``strict=True``) gets its own, longer timeout: a segment
# that times out costs one cue, but a document batch that times out used to
# kill the entire rendition (a 2064-cue document died at batch 51 and never got
# written, so its ``subtitles.vtt?id=pt`` answered 503 forever). The Argos
# service runs on CPU, one request at a time, and batches that took 2-7 s
# regularly crossed 8 s under load.
DOC_BATCH_TIMEOUT = float(os.environ.get("TRANSLATOR_DOC_TIMEOUT", "20"))
# Attempts per document batch, the short wait between them, and the floor of the
# split: a batch that keeps failing is halved (recursively) until it holds
# DOC_MIN_SPLIT_CUES cues; only a batch that small failing means the service is
# down, and only then does the document path give up.
DOC_BATCH_ATTEMPTS = int(os.environ.get("TRANSLATOR_DOC_ATTEMPTS", "3"))
DOC_RETRY_DELAYS = (0.5, 1.0)
DOC_MIN_SPLIT_CUES = 5

DEFAULT_MODEL_DIR = "/app/models/translate-en_pb-1_9"
DEFAULT_THREADS = 2
CACHE_LIMIT = 8192


class SubtitleTranslator:
    """Lazy CPU translator for WebVTT cues (English -> Brazilian Portuguese)."""

    # TRANSLATOR_MODE this class serves, and the JSON ``error`` a consumer sees
    # when the mode was asked for but cannot work here (409, see main.py).
    mode = "local"
    error_code = "local_translator_unavailable"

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

    @property
    def unavailable_reason(self) -> str:
        """Why translation cannot run here, in the words logged and reported."""
        if self._loaded:
            return ""
        return self._error or self.missing_requirement() or "model not loaded"

    def missing_requirement(self) -> str | None:
        """What is missing for local translation, or ``None`` when nothing is.

        Checks the runtime libraries and the model directory without loading
        anything: the boot path uses it to say out loud that this image was
        built without a local translator (``WITH_LOCAL_TRANSLATION=0``),
        instead of leaving the first subtitle request to discover it.
        """
        try:
            import ctranslate2  # noqa: F401
            import sentencepiece  # noqa: F401
        except Exception as exc:  # noqa: BLE001 - a missing runtime is the answer
            return "ctranslate2/sentencepiece not installed (%s)" % exc
        model_bin = os.path.join(self.model_dir, "model")
        spm_file = os.path.join(self.model_dir, "sentencepiece.model")
        if not os.path.isdir(model_bin) or not os.path.isfile(spm_file):
            return "no model at %s" % self.model_dir
        return None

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
        """Load the model and translate one short cue (safe to call in a thread).

        A local mode that cannot work is announced here, at boot, with the
        reason and the two ways out — never left to the first subtitle request
        to fail quietly.
        """
        missing = self.missing_requirement()
        if missing is not None:
            log.error(
                "TRANSLATOR_MODE=local but the local translator cannot run: %s. "
                "This image ships the player only (WITH_LOCAL_TRANSLATION=0): "
                "set TRANSLATOR_MODE=http and TRANSLATOR_URL to the stack's "
                "translator service, or rebuild the image with "
                "--build-arg WITH_LOCAL_TRANSLATION=1. Translation endpoints "
                "answer 409 local_translator_unavailable until then.",
                missing)
            return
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
    def translate_vtt(self, body: str, batch_cues=None, strict: bool = False,
                      yield_hook=None) -> str:
        """Translate every cue of a WebVTT document, timing lines untouched.

        ``batch_cues``, ``strict`` and ``yield_hook`` exist only for interface
        parity with :class:`HttpTranslator`: this path translates in-process,
        so there is no request to size and batching would buy nothing.
        ``strict`` makes an unusable translator raise instead of returning the
        original text; with ``strict`` false the caller always receives a valid
        document. ``yield_hook`` is accepted for parity and called once when
        there is work to translate.
        """
        if not self.available():
            if strict:
                raise RuntimeError("translator failed: local model unavailable")
            return body
        if yield_hook is not None:
            yield_hook()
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


# --------------------------------------------------------------------------
# Service-side translation: POST {TRANSLATOR_URL}/cues (see CONTRACT.md)
# --------------------------------------------------------------------------
def _iter_blocks(text: str) -> list[list[str]]:
    """Split a WebVTT document into blocks of non-blank lines."""
    blocks: list[list[str]] = []
    current: list[str] = []
    for line in text.split("\n"):
        if line.strip() == "":
            if current:
                blocks.append(current)
                current = []
            continue
        current.append(line)
    if current:
        blocks.append(current)
    return blocks


def _cue_from_block(block: list[str], ordinal: int) -> dict | None:
    """Describe one cue block, or ``None`` when the block is not a cue.

    ``id`` is the cue identifier when the segment carries one, else the cue
    ordinal — the translator only echoes it back, it never reaches the player.
    """
    head = block[0].strip()
    if head.startswith(("WEBVTT", "NOTE", "STYLE", "REGION")):
        return None
    timing = next((n for n, line in enumerate(block) if _TIMING in line), None)
    if timing is None:
        return None
    match = _TIMING_RE.match(block[timing].strip())
    if match is None:
        return None
    payload = block[timing + 1:]
    while payload and not payload[-1].strip():
        payload.pop()
    if not payload:
        return None
    return {
        "id": head if timing > 0 else str(ordinal),
        "start": match.group("start"),
        "end": match.group("end"),
        "text": "\n".join(payload),
        "timing": timing,
    }


# --------------------------------------------------------------------------
# Cue-text language check: is this source already pt-BR?
# --------------------------------------------------------------------------
_PT_ACCENT_RE = re.compile(r"[ãõçáàâéêíóôú]", re.IGNORECASE)
_PT_TAG_RE = re.compile(r"<[^>]*>")
_WORD_RE = re.compile(r"[^\W\d_]+", re.UNICODE)
# Unambiguous Portuguese tokens (weight 2) and common but weaker cues (weight 1).
# Shared English/Portuguese spellings ("a", "e", "o", "no", "do", "me", "as",
# "os", "era", "so", "ate") are deliberately left out so ordinary English is
# never classified as pt-BR.
_PT_STRONG_WORDS = frozenset({
    "você", "vocês", "voce", "voces", "não", "nao", "então", "entao",
    "também", "tambem", "obrigado", "obrigada", "olá", "ola", "tchau",
    "porque", "porquê", "tudo", "nada", "aqui", "agora", "isso", "isto",
    "aquele", "aquela", "aquilo", "dele", "dela", "deles", "delas",
    "meu", "minha", "meus", "minhas", "seu", "sua", "seus", "suas",
    "ele", "ela", "eles", "elas", "nós", "nos", "eu", "vamos", "vai",
    "vou", "vão", "vao", "sim", "muito", "muita", "muitos", "muitas",
    "bem", "bom", "boa", "mas", "já", "ja", "só", "até", "está", "estão",
    "é", "são", "eram", "tem", "têm", "tinha", "foi", "foram", "ser",
    "estar", "vem", "quer", "quero", "pode", "podem", "sabe", "sabia",
    "falar", "fazer", "dizer", "coisa", "coisas", "casa", "pessoa",
})
_PT_WEAK_WORDS = frozenset({
    "de", "da", "dos", "das", "em", "na", "nas", "por", "para", "com",
    "sem", "que", "sobre", "entre", "onde", "quando", "quem", "qual",
    "quais", "outro", "outra", "outros", "outras", "cada", "mesmo",
    "mesma", "depois", "antes", "sempre", "nunca", "ainda", "vai",
    "ver", "vi", "viu", "dar", "dá", "ir", "vir", "fala", "olha",
    "olhar", "ouvir", "escutar", "entender", "lembrar", "acreditar",
    "parece", "ficar", "deixar", "esperar", "achar", "chamar",
})
_EN_STOPWORDS = frozenset({
    "the", "and", "you", "your", "yours", "that", "this", "these", "those",
    "is", "are", "was", "were", "be", "been", "being", "am", "it", "its",
    "of", "to", "in", "on", "at", "for", "with", "from", "by", "about",
    "have", "has", "had", "do", "does", "did", "done", "not", "don", "t",
    "what", "how", "why", "when", "where", "who", "which", "my", "me",
    "he", "she", "we", "they", "them", "his", "her", "our", "their",
    "will", "would", "can", "could", "should", "may", "might", "must",
    "hello", "hi", "there", "here", "know", "talking", "talk", "now",
    "no", "yes", "okay", "ok", "just", "like", "all", "some", "any",
    "one", "two", "get", "got", "want", "going", "gonna", "thank",
    "thanks", "sorry", "please", "wait", "look", "come", "go", "let",
    "say", "said", "tell", "thing", "things", "right", "over", "under",
    "quick", "brown", "fox", "jumps", "lazy", "dog", "good", "bad",
})


def is_portuguese_vtt(body: str) -> bool:
    """True when the cue text of a WebVTT document already looks pt-BR.

    Pure and testable: only cue payloads are inspected (headers, NOTE/STYLE
    blocks, timings and inline ``<i>``/``<b>`` tags are excluded from the
    count). Common English sentences score only English markers and return
    False; Portuguese accents and unambiguous function words score >= 2 and
    must beat the English markers.
    """
    text = str(body or "").replace("\r\n", "\n").replace("\r", "\n")
    pt_score = 0
    en_score = 0
    for position, block in enumerate(_iter_blocks(text)):
        cue = _cue_from_block(block, position)
        if cue is None:
            continue
        payload = _PT_TAG_RE.sub(" ", cue["text"]).lower()
        for token in _WORD_RE.findall(payload):
            if _PT_ACCENT_RE.search(token):
                pt_score += 2
            if token in _PT_STRONG_WORDS:
                pt_score += 2
            elif token in _PT_WEAK_WORDS:
                pt_score += 1
            if token in _EN_STOPWORDS:
                en_score += 1
    return pt_score >= 2 and pt_score > en_score


def _http_post(url: str, payload: dict, timeout: float) -> dict:
    """One JSON POST; the default transport (tests inject their own)."""
    data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        url, data=data, method="POST",
        headers={"Content-Type": "application/json",
                 "Accept": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body = response.read()
    return json.loads(body.decode("utf-8"))


def _answer_texts(answer: dict, cues: list[dict]) -> list[str] | None:
    """Pick the translated text out of a ``/cues`` answer, in request order.

    Returns ``None`` when the answer cannot be trusted (wrong shape or wrong
    number of cues): the caller then serves the original segment instead of
    guessing.
    """
    if not isinstance(answer, dict):
        return None
    out = answer.get("cues")
    if not isinstance(out, list) or len(out) != len(cues):
        return None
    by_id = {}
    for item in out:
        if not isinstance(item, dict):
            return None
        if "id" in item:
            by_id[str(item["id"])] = item
    texts: list[str] = []
    for position, cue in enumerate(cues):
        item = by_id.get(str(cue["id"]))
        if item is None:
            item = out[position]
            if not isinstance(item, dict):
                return None
            if str(item.get("id")) != str(cue["id"]):
                return None        # order is not the one we sent: do not guess
        text = item.get("text")
        if text is None:
            return None
        texts.append(str(text))
    return texts


class HttpTranslator:
    """Translates cues by calling the stack's translator service.

    Same interface as :class:`SubtitleTranslator` (``available``, ``warmup``,
    ``translate_vtt``) so ``stream.py`` does not care which mode is active.
    No model is loaded here: the whole point of ``TRANSLATOR_MODE=http`` is
    keeping this container small. A failing service never breaks playback —
    the original segment is returned unchanged and the reason is logged.
    """

    def __init__(self, url: str, timeout: float = DEFAULT_HTTP_TIMEOUT,
                 retries: int = HTTP_RETRIES, poster=None):
        self.url = str(url or "").strip().rstrip("/")
        self.timeout = max(0.1, float(timeout))
        self.retries = max(0, int(retries))
        self._post = poster or _http_post

    # ------------------------------------------------------------------ model
    mode = "http"
    error_code = "translator_unavailable"

    def available(self) -> bool:
        """True when a translator URL is configured (no model to load)."""
        return bool(self.url)

    @property
    def unavailable_reason(self) -> str:
        return "" if self.url else "TRANSLATOR_URL is empty"

    def missing_requirement(self) -> str | None:
        """Nothing is installed for this mode: the only requirement is the URL."""
        return None if self.url else "TRANSLATOR_URL is empty"

    def warmup(self) -> None:
        if not self.available():
            log.warning("TRANSLATOR_MODE=http without TRANSLATOR_URL: "
                        "translation stays off and the original track is served")
        else:
            log.info("subtitle translator: %s%s (timeout %.1fs)",
                     self.url, CUES_PATH, self.timeout)

    @property
    def endpoint(self) -> str:
        return (self.url + CUES_PATH) if self.url else ""

    # ------------------------------------------------------------ translation
    def _send(self, cues: list[dict], timeout: float | None = None) -> dict:
        """POST the cues, retrying once; the last failure is raised.

        This is the HLS-segment path: one extra attempt with the short timeout,
        then the caller serves the original cue. Document work goes through
        :meth:`_document_batch` instead.
        """
        wait = self.timeout if timeout is None else max(0.1, float(timeout))
        last: Exception | None = None
        for attempt in range(self.retries + 1):
            try:
                return self._post(self.endpoint, {"cues": cues}, wait)
            except Exception as exc:  # noqa: BLE001 - fallback is the design
                last = exc
                if attempt < self.retries:
                    log.info("translator %s failed (%s), retrying once",
                             self.endpoint, exc)
        raise last if last is not None else RuntimeError("translator failed")

    def _document_batch(self, cues: list[dict]) -> list[str]:
        """Translate one document batch, returning its texts in request order.

        A whole document is all-or-nothing, so a batch that fails is retried
        up to ``DOC_BATCH_ATTEMPTS`` times with the long ``DOC_BATCH_TIMEOUT``;
        a batch that still fails is split in half and each half is tried on its
        own, down to ``DOC_MIN_SPLIT_CUES`` cues. Only a batch that small
        failing too means the service is down: then this raises.
        """
        started = time.monotonic()
        last: Exception | None = None
        for attempt in range(1, DOC_BATCH_ATTEMPTS + 1):
            sent = time.monotonic()
            try:
                answer = self._post(self.endpoint, {"cues": cues},
                                    DOC_BATCH_TIMEOUT)
                texts = _answer_texts(answer, cues)
                if texts is None:
                    raise ValueError("unusable cue list")
            except Exception as exc:  # noqa: BLE001 - retried, then split
                last = exc
                took = time.monotonic() - sent
                if attempt < DOC_BATCH_ATTEMPTS:
                    delay = DOC_RETRY_DELAYS[
                        min(attempt - 1, len(DOC_RETRY_DELAYS) - 1)
                    ] if DOC_RETRY_DELAYS else 0.0
                    log.info("translator %s: batch of %d cue(s) failed after "
                             "%.2fs (%s), retrying in %.1fs", self.endpoint,
                             len(cues), took, exc, delay)
                    time.sleep(delay)
            else:
                return texts
        took = time.monotonic() - started
        if len(cues) <= DOC_MIN_SPLIT_CUES:
            raise RuntimeError(
                "translator failed: %s (a batch of %d cue(s) failed %d time(s) "
                "in %.1fs: %s)" % (self.endpoint, len(cues), DOC_BATCH_ATTEMPTS,
                                   took, last))
        half = len(cues) // 2
        log.warning("translator %s: splitting a batch of %d cue(s) after %d "
                    "attempts in %.1fs (%s)", self.endpoint, len(cues),
                    DOC_BATCH_ATTEMPTS, took, last)
        return self._document_batch(cues[:half]) + self._document_batch(cues[half:])

    def translate_vtt(self, body: str, batch_cues=None, strict: bool = False,
                      yield_hook=None) -> str:
        """Translate every cue of a WebVTT document, timing lines untouched.

        The translator sees ``{id,start,end,text}`` per cue and echoes the
        timing back; inline ``<i>``/``<b>`` markup is preserved by the service.
        On any failure the *original* body is returned, so the player receives
        a valid document with 200 instead of a broken rendition.

        Cues travel in batches of ``batch_cues`` (``TRANSLATOR_BATCH_CUES``
        when unset) because the service costs ~63 ms per cue while the HTTP
        timeout is 8 s: one POST with a whole document stops working at ~125
        cues. Measured: 316 cues took 19.69 s and the service answered 200 with
        the ORIGINAL English text, which then got cached and served forever.
        Batches of 40 measured ~2.4 s — a 3x margin — and the answers are
        merged back in the original cue order.

        ``strict`` is for whole-document work (the player's ``subtitles.vtt``
        rendition): a failed batch raises ``RuntimeError`` instead of letting
        untranslated text reach a cache file. That path is also given a longer
        timeout and a second chance — each batch is retried, then split in
        halves down to ``DOC_MIN_SPLIT_CUES`` cues — because one slow batch used
        to throw away an entire multi-thousand-cue document. The default stays
        lenient (one extra attempt, then the original body) because an HLS
        segment must never break playback.

        ``yield_hook`` is called before every batch (including the first), so
        a whole-document pass can yield to live fragments between batches.
        """
        if not self.available():
            if strict:
                raise RuntimeError("translator failed: %s" % self.endpoint)
            return body
        text = body.replace("\r\n", "\n").replace("\r", "\n")
        blocks = _iter_blocks(text)
        cues: list[dict] = []
        slots: list[int] = []
        for position, block in enumerate(blocks):
            cue = _cue_from_block(block, len(cues))
            if cue is None:
                continue
            cues.append(cue)
            slots.append(position)
        if not cues:
            return body
        size = max(1, int(batch_cues or TRANSLATOR_BATCH_CUES))
        texts: list[str] = []
        try:
            for offset in range(0, len(cues), size):
                if yield_hook is not None:
                    yield_hook()
                chunk = cues[offset:offset + size]
                payload = [{"id": cue["id"], "start": cue["start"],
                            "end": cue["end"], "text": cue["text"]}
                           for cue in chunk]
                if strict:
                    texts.extend(self._document_batch(payload))
                    continue
                answer = self._send(payload)
                chunk_texts = _answer_texts(answer, chunk)
                if chunk_texts is None:
                    raise ValueError("unusable cue list")
                texts.extend(chunk_texts)
        except Exception as exc:  # noqa: BLE001 - never break the player
            if strict:
                raise RuntimeError("translator failed: %s" % self.endpoint) from exc
            log.warning("translator %s unavailable (%s): serving the original "
                        "cue text", self.endpoint, exc)
            return body
        rebuilt = [list(block) for block in blocks]
        for cue, slot, translated in zip(cues, slots, texts):
            block = rebuilt[slot]
            head = block[:cue["timing"] + 1]
            lines = translated.split("\n") if translated.strip() else cue["text"].split("\n")
            rebuilt[slot] = head + lines
        log.debug("translated %d cue(s) for %s", len(cues), self.endpoint)
        return "\n\n".join("\n".join(block) for block in rebuilt) + "\n"
