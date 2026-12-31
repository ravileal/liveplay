"""Piece-aware blocking reader + HLS remux manager.

``StreamEngine`` is the piece of the torrent-play PoC that knows *where the bytes
are*: it asks Transmission which pieces are already on disk, blocks readers until
the requested range is downloaded, and keeps exactly one ffmpeg per (torrent,
file) remuxing the blocking HTTP stream into a fragmented-MP4 HLS playlist.

Standard library only. ``FFMPEG_BIN``/``FFPROBE_BIN`` override the binaries,
otherwise ``ffmpeg``/``ffprobe`` must be on PATH.
"""

from __future__ import annotations

import base64
import hashlib
import inspect
import json
import logging
import math
import os
import re
import shutil
import signal
import subprocess
import threading
import time
from contextlib import contextmanager
from urllib.parse import quote
from typing import TYPE_CHECKING, Iterator

try:
    from translate import HttpTranslator, SubtitleTranslator, is_portuguese_vtt
except ImportError:  # pragma: no cover - package-style import
    from app.translate import HttpTranslator, SubtitleTranslator, is_portuguese_vtt


if TYPE_CHECKING:  # pragma: no cover - typing only, never executed
    try:
        from transmission import Transmission
    except ImportError:  # pragma: no cover
        from app.transmission import Transmission  # type: ignore[no-redef]

log = logging.getLogger(__name__)

# --- external binaries -----------------------------------------------------
# The stack mounts one shared, read-only copy of the binaries and points these
# variables at it. Unset (or empty) keeps the historical PATH lookup for
# standalone/dev runs.


def ffmpeg_bin() -> str:
    """ffmpeg executable: FFMPEG_BIN override, else ``ffmpeg`` on PATH."""
    return os.environ.get("FFMPEG_BIN") or "ffmpeg"


def ffprobe_bin() -> str:
    """ffprobe executable: FFPROBE_BIN override, else ``ffprobe`` on PATH."""
    return os.environ.get("FFPROBE_BIN") or "ffprobe"


# --- reader tuning ---------------------------------------------------------
CHUNK_SIZE = 256 * 1024          # stream_chunks() chunk size
POLL_FAST = 0.25                 # first 10 s of waiting
POLL_SLOW = 1.0                  # after 10 s
SLOW_AFTER = 10.0

# --- HLS tuning ------------------------------------------------------------
HLS_SEGMENT_SECONDS = 4.0        # canonical segment length (-hls_time, seek demand)
HLS_IDLE_TIMEOUT = 600.0         # kill ffmpeg after 10 min without a request
HLS_START_GRACE = 90.0           # seconds a fresh remuxer may run without producing a playlist
HLS_TERM_GRACE = 3.0
REAPER_INTERVAL = 5.0
# Quanto um playlist fechado pode ficar abaixo da duração real do arquivo antes
# de ser tratado como truncado (o último segmento sempre sai um pouco menor).
HLS_TRUNCATED_SLACK = 12.0
HLS_RESTART_BACKOFF = (3.0, 6.0, 12.0, 24.0, 30.0)
# Quantos segmentos o run atual pode cobrir à frente do alvo de um seek antes
# de ser reiniciado no alvo (spec 51). Seeks pequenos para frente só retomam o
# throttle; seeks longe do prefixo produzem um run novo com -ss.
HLS_RESTART_AHEAD = int(os.environ.get("HLS_RESTART_AHEAD", "4"))

# --- transcode throttle ------------------------------------------------------
# With a complete file the remuxer runs without -re pacing (see _spawn_locked),
# so it transcodes to the end of the episode at full CPU even when the viewer
# already holds minutes of buffer. The throttle freezes it with SIGSTOP (CPU
# ~0) once the produced segments are HLS_THROTTLE_AHEAD ahead of the last
# segment the client asked for, and resumes it with SIGCONT when the client
# asks for a segment that was not produced yet or once the lead falls to
# HLS_THROTTLE_RESUME (hysteresis, so the pair does not flap). Segments are
# 4 s, so the defaults pause ~120 s ahead and resume ~40 s ahead.
# HLS_THROTTLE=0 restores the old run-to-completion behaviour.
HLS_THROTTLE = os.environ.get("HLS_THROTTLE", "1").strip().lower() \
    not in ("0", "false", "no", "off", "")
HLS_THROTTLE_AHEAD = int(os.environ.get("HLS_THROTTLE_AHEAD", "30"))
HLS_THROTTLE_RESUME = int(os.environ.get("HLS_THROTTLE_RESUME", "10"))
_SEGMENT_NAME_RE = re.compile(r"^seg(\d+)\.m4s$")
_RUN_PLAYLIST_RE = re.compile(r"^run-(\d+)\.m3u8$")

# --- video policy ----------------------------------------------------------
# auto: stream copy when the browser can decode the source, else transcode to
# H.264. off: always stream copy (old behaviour). force: always transcode.
HLS_VIDEO_MODE = os.environ.get("HLS_VIDEO_TRANSCODE", "auto").strip().lower()
# Start the HEVC -> H.264 conversion as soon as a client asks for the episode's
# metadata (subtitle info/list, markers) instead of waiting for the first
# `master.m3u8`: opening a never-converted episode used to wait the whole remux
# (2-3 min) on a black player. On by default; HLS_WARM=0 restores the old
# "only the playlist starts ffmpeg" behaviour.
HLS_WARM = os.environ.get("HLS_WARM", "1").strip().lower() \
    not in ("0", "false", "no", "off", "")


def state_engine_enabled() -> bool:
    """Whether the server state-engine adapter path is enabled.

    ``LIVEPLAY_STATE_ENGINE`` defaults to off (``0``/unset); only a truthy
    value (``1``/``true``/``yes``/``on``) turns the adapter on.
    """
    raw = os.environ.get("LIVEPLAY_STATE_ENGINE", "0").strip().lower()
    return raw not in ("", "0", "false", "no", "off")


HLS_PROBE_TIMEOUT = float(os.environ.get("HLS_PROBE_TIMEOUT", "20"))
TRANSCODE_PRESET = os.environ.get("HLS_TRANSCODE_PRESET", "veryfast")
TRANSCODE_CRF = os.environ.get("HLS_TRANSCODE_CRF", "21")
# Codecs MSE plays in Chrome/Firefox on Linux. HEVC is deliberately absent:
# Chrome on Linux has no decoder, so a remux would produce a silent black player.
BROWSER_VIDEO_CODECS = {"h264", "vp8", "vp9", "av1"}
# 8-bit 4:2:0 only; Hi10P/4:2:2/4:4:4 H.264 is not decodable in browsers.
BROWSER_H264_PIX_FMTS = {"yuv420p", "yuvj420p"}
# Text subtitle codecs ffmpeg can convert to WebVTT (image subs such as PGS cannot).
SUB_TITLE_CODECS = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"}
# Language tags/titles treated as Portuguese when choosing the default track.
# Matched as whole tokens (``pt-BR`` splits into ``pt`` + ``br``): rips tag the
# track as ``por``/``pob``/``pb`` and name it "Brazilian_CR" or
# "DSNP_Portuguese(Brazil)", so a prefix test on the language tag alone misses
# the file's own Portuguese track and the player ends up translating over it.
SUB_LANG_PREFERENCE = ("pt", "ptbr", "por", "pob", "pb", "bra")
# Words that name the language in the stream TITLE (matched as substrings of a
# token, so "Brazilian" and "Portuguese[BR]" both count).
SUB_PT_TITLE_WORDS = ("portug", "brazil", "brasil")
# Real-time translation of the chosen track (Argos en->pt-BR, CPU). "auto"
# translates an English track on the fly; "off" serves the original only.
SUB_TRANSLATE_MODE = os.environ.get("SUB_TRANSLATE", "auto").strip().lower()
# Debug knob: force the embedded source track by language tag (e.g. "en").
SUB_SOURCE_LANG = os.environ.get("SUB_SOURCE_LANG", "").strip().lower()
# Where translation happens: "local" loads the Argos model in this process
# (the historical behaviour); "http" calls the stack's translator service
# (``POST {TRANSLATOR_URL}/cues``) and loads no model at all.
TRANSLATOR_MODE = os.environ.get("TRANSLATOR_MODE", "local").strip().lower()
TRANSLATOR_URL = os.environ.get("TRANSLATOR_URL", "").strip()
# Short on purpose: a subtitle segment is worth nothing if it delays playback.
TRANSLATOR_TIMEOUT = float(os.environ.get("TRANSLATOR_TIMEOUT", "8"))
TRANSLATED_SUFFIX = ".pt.vtt"
TRANSLATED_PLAYLIST = "index_vtt_pt.m3u8"
# Live fragment priority over the whole-document translation pass: a fragment
# request marks the gate busy while active and for this short quiet window
# afterwards, so the document yields before each batch instead of competing for
# the CPU translator with the cues the player is waiting on right now.
FRAGMENT_PRIORITY_QUIET_S = float(
    os.environ.get("FRAGMENT_PRIORITY_QUIET_S", "2"))
# The source subtitle rendition is produced by a dedicated, subtitle-only
# ffmpeg (see ``ensure_subtitles``): a complete file has no video remuxer
# running, and ffmpeg's hls muxer cannot emit a subtitle rendition on its own.
SOURCE_SUBTITLE_PLAYLIST = "index_vtt.m3u8"
SUBTITLE_SEGMENT_LIST = "index_vtt.csv"
SUBTITLE_SEGMENT_PATTERN = "vtt%05d.vtt"
SUBTITLE_LOG = "subtitles.log"
# Written when the segmenter exits cleanly: it read the whole track, so the end
# of the last cue (not the end of the video) is where the subtitles stop.
SUBTITLE_DONE = "subtitles.done"
SUBTITLE_SEGMENT_TIME = 4
# Per-track full-document extraction (one ffmpeg per (torrent, file, track),
# output is a single complete WebVTT file). Kept in a subdirectory of the HLS
# tree so the segmenter's clean-up (which removes every ``*.vtt`` directly
# under the session directory) never deletes a finished document.
SUBTITLE_FULL_DIR = "subs"
SUBTITLE_FULL_NAME = "track%02d.vtt"
SUBTITLE_FULL_TRANSLATED_NAME = "track%02d.pt.vtt"
# A request waits this long for a document that is still being extracted and
# then answers 503 + Retry-After, exactly like a fragment that is not on disk
# yet. Extraction is done by a background ffmpeg so no HTTP thread is pinned.
SUBTITLE_FULL_WAIT = float(os.environ.get("SUBTITLE_FULL_WAIT", "8"))
SUBTITLE_FULL_RETRY_AFTER = os.environ.get("SUBTITLE_FULL_RETRY_AFTER", "2")
# Served while ffmpeg has not written its first subtitle segment yet: legal,
# empty, and live, so hls.js keeps reloading instead of failing the rendition.
EMPTY_SUBTITLE_PLAYLIST = (
    "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n"
    "#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n"
)
# Labels for the original rendition when a track has no title tag.
SUB_LANG_NAMES = {
    "en": "Inglês", "eng": "Inglês", "es": "Espanhol", "spa": "Espanhol",
    "ja": "Japonês", "jpn": "Japonês", "fr": "Francês", "fre": "Francês",
    "fra": "Francês", "de": "Alemão", "ger": "Alemão", "deu": "Alemão",
    "it": "Italiano", "ita": "Italiano", "pt": "Português", "por": "Português",
    "pb": "Português", "pt-br": "Português",
    "ind": "Indonésio", "may": "Malaio", "msa": "Malaio", "tha": "Tailandês",
    "vie": "Vietnamita", "chi": "Chinês", "zho": "Chinês", "kor": "Coreano",
    "ara": "Árabe", "hrv": "Croata", "cze": "Tcheco", "ces": "Tcheco",
    "dan": "Dinamarquês", "dut": "Holandês", "nld": "Holandês",
    "fil": "Filipino", "fin": "Finlandês", "gre": "Grego", "ell": "Grego",
    "heb": "Hebraico", "hin": "Hindi", "hun": "Húngaro", "nob": "Norueguês",
    "nor": "Norueguês", "pol": "Polonês", "rum": "Romeno", "ron": "Romeno",
    "rus": "Russo", "swe": "Sueco", "tam": "Tâmil", "tel": "Telugu",
    "tur": "Turco", "ukr": "Ucraniano", "bul": "Búlgaro", "srp": "Sérvio",
}
# A track title often repeats the language in English ("English [SDH]",
# "Chinese (Simplified)"). The word is mapped to PT-BR so the menu reads
# "Inglês [SDH]" instead of a half-translated mixture.
SUB_TITLE_WORDS = {
    "english": "Inglês", "portuguese": "Português", "spanish": "Espanhol",
    "japanese": "Japonês", "french": "Francês", "german": "Alemão",
    "italian": "Italiano", "chinese": "Chinês", "korean": "Coreano",
    "russian": "Russo", "arabic": "Árabe", "dutch": "Holandês",
    "polish": "Polonês", "turkish": "Turco", "indonesian": "Indonésio",
    "malay": "Malaio", "thai": "Tailandês", "vietnamese": "Vietnamita",
    "hindi": "Hindi", "hebrew": "Hebraico", "greek": "Grego",
    "swedish": "Sueco", "danish": "Dinamarquês", "finnish": "Finlandês",
    "norwegian": "Norueguês", "czech": "Tcheco", "croatian": "Croata",
    "hungarian": "Húngaro", "romanian": "Romeno", "ukrainian": "Ucraniano",
    "tamil": "Tâmil", "telugu": "Telugu", "filipino": "Filipino",
}
SUB_TITLE_WORDS_LOWER = {key.lower() for key in SUB_TITLE_WORDS.values()}


class SubtitleTrackNotFound(FileNotFoundError):
    """The requested subtitle id does not exist for this file (404)."""


class NoTextSubtitleTrack(Exception):
    """The file has no embedded text subtitle track to translate (409)."""


class TranslatorUnavailable(Exception):
    """This instance has no usable translator (409 at the HTTP layer).

    ``code`` is the ``error`` string the route answers. ``translator_unavailable``
    covers "translation is off" and "http mode with no service URL";
    ``local_translator_unavailable`` means TRANSLATOR_MODE=local was asked for on
    an image built without the model (``WITH_LOCAL_TRANSLATION=0``), which is a
    deployment mistake the caller must be told about explicitly.
    """

    def __init__(self, message: str = "no translator configured",
                 code: str = "translator_unavailable"):
        super().__init__(message)
        self.code = code


class SubtitleNotReady(Exception):
    """The document is still being extracted (503 + Retry-After)."""

    def __init__(self, message: str = "subtitle not ready", retry_after: int | str = 2):
        super().__init__(message)
        self.retry_after = retry_after


def normalize_vtt_document(body: str) -> str:
    """Return one well-formed WebVTT document built from *body*.

    ffmpeg writes a complete document in one pass, so this mostly guards the
    edges: a UTF-8 BOM, CRLF line endings, a torn last line, or two documents
    concatenated by mistake must never reach the browser as two ``WEBVTT``
    headers. Cue payloads are kept byte-for-byte: no tag stripping and no
    entity decoding happens server side (the player does that), so an
    ``&amp;`` inside a line stays exactly as the source wrote it.
    """
    text = str(body or "")
    if text.startswith("\ufeff"):
        text = text[1:]
    text = text.replace("\r\n", "\n").replace("\r", "\n")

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

    out: list[list[str]] = []
    header_done = False
    for block in blocks:
        head = block[0].strip()
        if head == "WEBVTT" or head.startswith("WEBVTT "):
            if header_done:
                continue        # a second document's header: drop it
            header_done = True
        out.append(block)
    if not header_done:
        out.insert(0, ["WEBVTT"])
    return "\n\n".join("\n".join(block) for block in out) + "\n"


# How long a blocking read waits for pieces before giving up.
STREAM_WAIT_TIMEOUT = float(os.environ.get("STREAM_WAIT_TIMEOUT", "1800"))

# --- play-while-downloading: bounded waits on the HLS route -----------------
# A fragment hls.js asks for is produced by ffmpeg only once the pieces it
# needs are on disk. The request waits for them instead of failing: hls.js
# treats a hard error on a fragment as fatal, while a 503 + Retry-After is
# retried. Kept well under the 25 s default so a stalled wait never outlives
# the player's own fragment timeout by much (see README risk notes).
SEGMENT_WAIT_TIMEOUT = float(os.environ.get("SEGMENT_WAIT_TIMEOUT", "25"))
SEGMENT_POLL_INTERVAL = float(os.environ.get("SEGMENT_POLL_INTERVAL", "0.25"))
SEGMENT_RETRY_AFTER = os.environ.get("SEGMENT_RETRY_AFTER", "2")
# Bytes just ahead of the read frontier that the nudge covers. Transmission
# exposes no per-piece priority RPC, so this only sizes the range reported in
# the logs; the actual nudge is file priority + sequential download.
SEGMENT_WINDOW_BYTES = int(os.environ.get("SEGMENT_WINDOW_BYTES", str(8 * 1024 * 1024)))
# Bytes the remuxer must have before it can start muxing (container header and
# the first keyframe). Kept near one megabyte: waiting for a whole segment's
# worth of source up front would delay the first playlist for no reason.
SEGMENT_HEAD_BYTES = int(os.environ.get("SEGMENT_HEAD_BYTES", str(1024 * 1024)))
# Cap on the in-flight wait registry (one entry per artefact being waited on).
SEGMENT_WAIT_MAX = 256

# Served by ``served_playlist`` when ffmpeg has not written a usable playlist
# yet: a legal, empty, still-open EVENT playlist keeps hls.js reloading instead
# of failing the level.
EMPTY_VIDEO_PLAYLIST = (
    "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:8\n"
    "#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n"
)

# --- chapter markers / seek thumbnails -------------------------------------
MARKERS_CACHE_MAX = 128

# Chapter titles that mark an opening / credit roll. Derivation only: a file
# without named chapters gets no intro/outro span, never a guessed one.
_INTRO_TITLE_RE = re.compile(
    r"(?:^|[^a-z])(?:intro|opening|op\d*|abertura|オープニング)(?:[^a-z]|$)",
    re.IGNORECASE,
)
_OUTRO_TITLE_RE = re.compile(
    r"(?:^|[^a-z])(?:ending|credits?|outro|encerramento|ed\d*|エンディング)(?:[^a-z]|$)",
    re.IGNORECASE,
)
CHAPTER_SPAN_MIN = 5.0
# A chapter is only an opening or a credit roll when its own window is short
# enough to be one and sits on the right half of the episode: an opening in the
# first half, a credit roll in the second. Anything else is just a chapter with
# a suggestive name.
CHAPTER_MAX_RATIO = 0.15
CHAPTER_HALF = 0.5
THUMB_CACHE_MAX = 64
THUMB_TIMEOUT = float(os.environ.get("THUMB_TIMEOUT", "20"))
THUMB_DEFAULT_WIDTH = 320
THUMB_MIN_WIDTH = 64
THUMB_MAX_WIDTH = 1280
JPEG_MAGIC = b"\xff\xd8\xff"


def _accepts_keyword(func, keyword: str) -> bool:
    """True when *func* can be called with ``keyword=...`` (or ``**kwargs``)."""
    try:
        signature = inspect.signature(func)
    except (TypeError, ValueError):
        return False
    for param in signature.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD:
            return True
        if param.name == keyword and param.kind in (
                inspect.Parameter.POSITIONAL_OR_KEYWORD,
                inspect.Parameter.KEYWORD_ONLY):
            return True
    return False


def _playlist_totals(path: str) -> tuple:
    """Soma dos EXTINF, se o playlist fecha com ENDLIST, e quantos segmentos.

    Um playlist truncado é indistinguível de um completo pela leitura do
    primeiro EXTINF — é o que a ``_playlist_usable`` faz. Aqui interessa o
    total: um processo morto no meio (SIGTERM de reaper, erro de leitura)
    finaliza o playlist com ENDLIST cobrindo só parte do arquivo, e reaproveitar
    esse resto deixa o episódio travado no minuto onde o ffmpeg parou.
    """
    total = 0.0
    endlist = False
    count = 0
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if line.startswith("#EXTINF:"):
                    count += 1
                    raw = line.split(":", 1)[1].split(",", 1)[0].strip()
                    try:
                        value = float(raw)
                    except ValueError:
                        continue
                    if value > 0:
                        total += value
                elif line.startswith("#EXT-X-ENDLIST"):
                    endlist = True
    except OSError:
        return 0.0, False, 0
    return total, endlist, count


def _playlist_usable(path: str) -> bool:
    """True only when *path* is a playlist with one positive segment duration.

    ffmpeg exits 0 when it cannot read the whole input (e.g. the tail pieces of
    an MP4 are not downloaded yet) but still writes a degenerate playlist:
    ``#EXTINF:0.000000,`` followed by ``#EXT-X-ENDLIST`` and an empty segment.
    Such a file must never be treated as proof that a remux succeeded. Never
    raises: a missing/unreadable file or an unparsable duration is False.
    """
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if not line.startswith("#EXTINF:"):
                    continue
                duration = line.split(":", 1)[1].split(",", 1)[0].strip()
                if float(duration) > 0:
                    return True
        return False
    except (OSError, ValueError):
        return False


def _file_ready(path: str) -> bool:
    """True when *path* exists and has been written to (non-empty)."""
    try:
        return os.path.getsize(path) > 0
    except OSError:
        return False


# ``URI="init.mp4"`` inside an ``#EXT-X-MAP`` tag.
_ATTR_URI_RE = re.compile(r'URI="([^"]*)"')


def _extinf_duration(line: str) -> float:
    """Duração de uma linha ``#EXTINF:<segundos>,`` (4 s se ilegível)."""
    try:
        value = float(line.split(":", 1)[1].split(",", 1)[0].strip())
    except (IndexError, ValueError):
        return HLS_SEGMENT_SECONDS
    return value if value > 0 else HLS_SEGMENT_SECONDS


def _gap_duration(sn: int, elapsed: float) -> float:
    """Duração da entrada GAP do índice de segmento *sn*.

    Os índices de segmento mapeiam para o tempo de origem
    ``sn * HLS_SEGMENT_SECONDS`` (as rotas de demanda de seek e o ``-ss`` do
    ffmpeg usam essa grade). Um segmento real cortado curto quando o remuxer
    throttled é parado/morto (ex.: 1.333 s em vez de 4 s) deslocaria todos os
    segmentos seguintes no timeline do HLS, e um seek para 4:22 cairia no
    segmento errado. O drift é absorvido no GAP seguinte para os segmentos
    reais posteriores manterem a posição nominal; GAPs normais de 4 s
    continuam exatamente 4.000000.
    """
    target_end = (int(sn) + 1) * HLS_SEGMENT_SECONDS
    duration = target_end - float(elapsed)
    return duration if duration > 0 else HLS_SEGMENT_SECONDS


def _parse_run_playlist(path: str, generation: int = 0,
                        default_init: str | None = None) -> dict | None:
    """Lê um playlist de run do ffmpeg (MEDIA-SEQUENCE, MAP, EXTINF/URI).

    Devolve ``None`` quando o arquivo não existe/não é legível ou ainda não
    tem conteúdo reconhecível. O ``start`` vem de MEDIA-SEQUENCE; cada par
    EXTINF/URI vira um segmento indexado pelo SN real (nome segNNNNN.m4s, com
    fallback para ``start + ordinal``).
    """
    fallback_init = default_init or (
        "init.mp4" if generation == 0 else "init-%d.mp4" % generation)
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            raw = fh.read()
    except OSError:
        return None
    lines = [line.strip() for line in raw.splitlines() if line.strip()]
    if not lines:
        return None
    start = 0
    init = fallback_init
    segments: dict[int, dict] = {}
    pending: str | None = None
    ordinal = 0
    endlist = False
    recognized = False
    for text in lines:
        if text.startswith("#EXTM3U"):
            recognized = True
        elif text.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            try:
                start = int(text.split(":", 1)[1].strip())
            except (IndexError, ValueError):
                pass
            recognized = True
        elif text.startswith("#EXT-X-MAP:"):
            match = _ATTR_URI_RE.search(text)
            if match:
                init = os.path.basename(match.group(1))
            recognized = True
        elif text.startswith("#EXTINF:"):
            pending = text
        elif text.startswith("#EXT-X-ENDLIST"):
            endlist = True
        elif text.startswith("#"):
            continue
        elif pending is not None:
            uri = os.path.basename(text)
            match = _SEGMENT_NAME_RE.match(uri)
            sn = int(match.group(1)) if match else start + ordinal
            segments[sn] = {"duration_line": pending, "uri": uri}
            ordinal += 1
            pending = None
    if not recognized:
        return None
    return {
        "start": start,
        "playlist": path,
        "init": init,
        "generation": int(generation),
        "segments": segments,
        "endlist": endlist,
    }


class _WaitSlot:
    """One in-flight poll loop shared by every request waiting on the same key.

    The first caller (leader) owns the loop and stores its verdict in ``ok``;
    the others (followers) block on ``event`` and read that verdict. The leader
    always removes the slot and sets the event, so a follower can never wait on
    a loop that is gone for longer than one poll interval.
    """

    __slots__ = ("event", "ok", "started")

    def __init__(self):
        self.event = threading.Event()
        self.ok = False
        self.started = time.monotonic()


class _HlsProc:
    """Bookkeeping for one ffmpeg remuxer (current run + restart history)."""

    __slots__ = ("proc", "out_dir", "playlist", "last_access", "restarts", "started", "next_try",
                 "started_bytes", "requested_segment", "throttled",
                 "run_start", "runs", "frontier", "init_name")

    def __init__(self, proc: subprocess.Popen, out_dir: str, playlist: str, restarts: int = 0,
                 started_bytes: int = 0, run_start: int = 0, runs: list[dict] | None = None,
                 frontier: int = 0, init_name: str = "init.mp4"):
        self.proc = proc
        self.out_dir = out_dir
        self.playlist = playlist
        self.last_access = time.monotonic()
        self.restarts = restarts
        self.started = self.last_access
        self.next_try = 0.0
        self.started_bytes = started_bytes
        # Highest segNNNNN.m4s index the client has asked for (-1: none yet)
        # and whether the throttle has this remuxer frozen with SIGSTOP.
        self.requested_segment = -1
        self.throttled = False
        # Run state (spec 51): where the current ffmpeg started, every run
        # created so far, how far the served playlist may reach with gaps, and
        # the init segment name of the current run.
        self.run_start = int(run_start)
        self.init_name = init_name or "init.mp4"
        if runs is None:
            runs = [{
                "start": self.run_start,
                "playlist": playlist,
                "init": self.init_name,
                "generation": 0,
            }]
        self.runs = list(runs)
        self.frontier = int(frontier)


class _SubProc:
    """Bookkeeping for one subtitle-only ffmpeg (webvtt segmenter)."""

    __slots__ = ("proc", "list_path", "last_access", "restarts", "next_try")

    def __init__(self, proc: subprocess.Popen, list_path: str, restarts: int = 0):
        self.proc = proc
        self.list_path = list_path
        self.last_access = time.monotonic()
        self.restarts = restarts
        self.next_try = 0.0


class StreamEngine:
    """Piece-aware reader over a live Transmission download + HLS session manager."""

    def __init__(self, rpc: "Transmission", download_dir: str, hls_dir: str, self_url: str,
                 self_token: str = ""):
        self.rpc = rpc
        self.download_dir = os.path.abspath(download_dir)
        self.hls_dir = os.path.abspath(hls_dir)
        self.self_url = self_url.rstrip("/")
        # PLAYER_TOKEN of this instance: ffmpeg fetches the source over HTTP
        # from SELF_URL, so the guard would answer 401 to our own remuxer and
        # no segment would ever exist. Empty keeps the URL byte-identical.
        self.self_token = str(self_token or "").strip()
        self.stream_timeout = STREAM_WAIT_TIMEOUT

        self._lock = threading.RLock()
        # Live fragment activity gate for the whole-document translation pass:
        # active requests plus the timestamp of the last request, guarded by a
        # Condition so the document can yield between batches without sleeping.
        self._fragment_cond = threading.Condition(self._lock)
        self._fragment_active = 0
        self._fragment_last = 0.0
        self.fragment_priority_quiet_s = FRAGMENT_PRIORITY_QUIET_S
        # One whole-document subtitle extraction at a time. Without this a
        # burst of track switches starts one ffmpeg per track, which shares the
        # process that serves the video and shows up as a stutter; queued
        # extractions cost ~0.15 s each once they read the file from disk.
        self._extract_slots = threading.Semaphore(1)
        self._durations: dict = {}   # (hash, índice) -> duração real do arquivo
        self._hls: dict[tuple[str, int], _HlsProc] = {}
        self._vtt: dict[tuple[str, int], _SubProc] = {}
        self._plans: dict[tuple[str, int], str] = {}
        self._subs: dict[tuple[str, int], dict] = {}
        self._translated: dict[tuple, bytes] = {}
        # Raw ffprobe result (every text stream) for the per-track endpoint;
        # a successful probe, including "no subtitles", is cached.
        self._sub_probe: dict[tuple[str, int], tuple[list[dict], float]] = {}
        # One background extraction per (hash, index, track id), plus the
        # timestamp of the last failure so a broken track is retried with a
        # backoff instead of spawning ffmpeg on every request.
        self._sub_full: dict[tuple, dict] = {}
        self._sub_full_err: dict[tuple, float] = {}
        self._markers: dict[str, dict] = {}
        self._thumbs: dict[tuple, bytes] = {}
        self._thumb_locks: dict[tuple, threading.Lock] = {}
        # In-flight bounded waits (one poll loop per key) and how far the
        # reader has consumed each file, used to nudge the right region.
        self._waits: dict[tuple, _WaitSlot] = {}
        self._frontier: dict[tuple[str, int], int] = {}
        # (hash, index) pairs whose translation was switched on explicitly by
        # POST /api/torrents/{hash}/{index}/translate — the plan then counts as
        # translating even when a Portuguese track exists.
        self._forced: set[tuple[str, int]] = set()
        # Episodes whose remux was already warmed by a metadata request, plus
        # the ones with a warm-up thread in flight: one page open must not
        # spawn a second remuxer (or a second `hls: warming` line).
        self._warm_done: set[tuple[str, int]] = set()
        self._warming: set[tuple[str, int]] = set()
        # Library files played without a torrent, keyed by their synthetic hash
        # ("local" + digest): path + size, so the same pipeline can treat one as
        # a single-file, fully-downloaded torrent.
        self._local: dict[str, dict] = {}
        self._state_engine_bypass = threading.local()
        self._state_engine_adapter = None
        if state_engine_enabled():
            self._state_engine_adapter = self._create_state_engine_adapter()
        self._translator = None
        if SUB_TRANSLATE_MODE != "off":
            if TRANSLATOR_MODE == "http":
                # No model in this container: every segment is translated by
                # the stack's translator service.
                self._translator = HttpTranslator(TRANSLATOR_URL, TRANSLATOR_TIMEOUT)
                self._translator.warmup()
            else:
                self._translator = SubtitleTranslator()
                # Load the model off the request path: the first master playlist
                # must not pay the one-time model load. A slim image (no model
                # at all) takes the same branch: `warmup` logs the explicit
                # error at boot instead of spawning a doomed load.
                if self._translator.missing_requirement() is None:
                    threading.Thread(target=self._translator.warmup, daemon=True).start()
                else:
                    self._translator.warmup()
        self._reaper: threading.Thread | None = None
        self._stop = threading.Event()

    # ------------------------------------------------------- state engine gate
    def _create_state_engine_adapter(self):
        try:
            from state_engine_adapter import StateEngineAdapter
        except ImportError:  # pragma: no cover - package-style import
            from app.state_engine_adapter import StateEngineAdapter  # type: ignore
        return StateEngineAdapter(self)

    def _state_engine_active(self):
        adapter = getattr(self, "_state_engine_adapter", None)
        if adapter is None:
            return None
        bypass = getattr(self, "_state_engine_bypass", None)
        if bypass is not None and getattr(bypass, "depth", 0) > 0:
            return None
        return adapter

    @contextmanager
    def _state_engine_bypass_scope(self, signal=None):
        local = getattr(self, "_state_engine_bypass", None)
        if local is None:
            local = threading.local()
            self._state_engine_bypass = local
        local.depth = getattr(local, "depth", 0) + 1
        if signal is not None:
            local.cancel_signal = signal
        try:
            yield local
        finally:
            local.depth -= 1
            if signal is not None:
                local.cancel_signal = None

    def _state_engine_worker_cancelled(self) -> bool:
        bypass = getattr(self, "_state_engine_bypass", None)
        signal = getattr(bypass, "cancel_signal", None) if bypass is not None else None
        return signal is not None and signal.is_set()

    # ------------------------------------------------------------------ meta
    def _stream_url(self, hash_str: str, file_index: int) -> str:
        """SELF_URL address of the raw stream, carrying the token when set.

        ffmpeg is the only consumer; with ``PLAYER_TOKEN`` configured the guard
        would answer 401 to it and every remux would fail, so the token rides
        in the query, which ffmpeg/HTTP handles natively.
        """
        url = f"{self.self_url}/stream/{hash_str}/{file_index}"
        if self.self_token:
            url += "?token=" + quote(self.self_token, safe="")
        return url

    def source_input(self, hash_str: str, file_index: int) -> str:
        """ffmpeg's ``-i``: the HTTP stream for a torrent, the file itself for a library entry.

        A library file is complete on disk, so the piece-aware reader would only
        add a hop (and a token round trip) between ffmpeg and the bytes.
        """
        local = self._local.get(str(hash_str).lower())
        if local is not None:
            return local["path"]
        return self._stream_url(hash_str, file_index)

    def _subtitle_source(self, hash_str: str, file_index: int) -> str:
        """ffmpeg's ``-i`` for a subtitle extraction: the local file when complete.

        Reading a whole document through the piece-aware ``/stream`` handler
        costs ~9x more than reading the same bytes from disk (measured on a
        339 MB MKV: 1.23 s versus 0.14 s) and that cost lands on the process
        serving the video. A file whose every byte is already on disk has
        nothing to wait for, so the extraction reads it directly; a partial
        file keeps the piece-aware source, which is what makes it wait instead
        of reading data that is not there yet.
        """
        try:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
            length = int(entry.get("length") or 0)
            done = int(entry.get("bytesCompleted") or 0)
            if length > 0 and done >= length:
                path = self._path_from_entry(entry, torrent, hash_str, file_index)
                if os.path.isfile(path):
                    return path
        except Exception as exc:  # noqa: BLE001 - the stream source always works
            log.debug("subtitle source lookup failed for %s/%s: %s",
                      hash_str, file_index, exc)
        return self.source_input(hash_str, file_index)

    def _torrent(self, hash_str: str) -> dict:
        """One ``torrent-get`` snapshot, or the synthetic one of a library file.

        A library file is described exactly like a finished single-file torrent so
        every consumer below (waits, plan, playlists, subtitles) keeps one code
        path: same downloadDir/name resolution, ``bytesCompleted == length`` and
        no piece bitfield, which is what ``_available_until`` reads as "nothing
        to wait for".
        """
        local = self._local.get(str(hash_str).lower())
        if local is not None:
            return self._local_torrent(local)
        return self.rpc.torrent(hash_str)

    # -------------------------------------------------------- local library
    @staticmethod
    def local_hash(path: str) -> str:
        """Synthetic hash of one library file: hex, stable, one per absolute path."""
        digest = hashlib.sha1(os.path.abspath(path).encode("utf-8")).hexdigest()
        return "local" + digest[:24]

    def register_local(self, path: str, length: int | None = None) -> str:
        """Register a library file and return the hash that plays it.

        The caller has already validated the path against ``LIBRARY_ROOT``; this
        only records the size (once, or when it changed on disk) and hands back
        the key the ``/hls/local/…`` routes use.
        """
        target = os.path.abspath(path)
        key = self.local_hash(target)
        known = self._local.get(key)
        if known is None or (length is not None and known["length"] != length):
            if length is None:
                length = os.stat(target).st_size
            self._local[key] = {"path": target, "length": int(length)}
        return key

    def _local_torrent(self, local: dict) -> dict:
        directory, name = os.path.split(local["path"])
        length = int(local["length"])
        return {
            "hashString": self.local_hash(local["path"]),
            "downloadDir": directory,
            "name": name,
            "pieceSize": 0,
            "pieceCount": 0,
            "pieces": "",
            "percentDone": 1.0,
            "peersConnected": 0,
            "sequential_download": True,
            "files": [{
                "index": 0,
                "name": name,
                "length": length,
                "offset": 0,
                "bytesCompleted": length,
                "wanted": True,
            }],
        }

    @staticmethod
    def _files(torrent: dict) -> list:
        return torrent.get("files") or []

    def _file_entry(self, torrent: dict, file_index: int) -> dict:
        """Return the file entry for ``file_index`` with a computed absolute offset.

        Transmission 4.1.3 returns ``offset: null`` per file, so the offset is
        derived by summing the lengths of all preceding entries (the ``files``
        array is in torrent layout order). ``begin_piece``/``end_piece`` are only
        used as a cross-check.
        """
        files = self._files(torrent)
        if not files:
            raise KeyError("file metadata not available yet")
        try:
            index = int(file_index)
        except (TypeError, ValueError):
            raise KeyError(f"bad file index {file_index!r}") from None
        if index < 0 or index >= len(files):
            raise IndexError(f"file index {index} out of range (torrent has {len(files)} files)")

        raw = files[index] or {}
        offset = 0
        for prev in files[:index]:
            try:
                offset += int((prev or {}).get("length") or 0)
            except (TypeError, ValueError):
                continue

        entry = dict(raw)
        entry["index"] = index
        entry["offset"] = offset
        try:
            entry["length"] = int(entry.get("length") or 0)
        except (TypeError, ValueError):
            entry["length"] = 0

        self._check_piece_hint(torrent, entry)
        return entry

    def _check_piece_hint(self, torrent: dict, entry: dict) -> None:
        """Sanity cross-check of the computed offset against begin_piece."""
        try:
            piece_size = int(torrent.get("pieceSize") or 0)
            begin_piece = entry.get("begin_piece")
            if not piece_size or begin_piece is None:
                return
            expected = entry["offset"] // piece_size
            if int(begin_piece) != expected:
                log.debug(
                    "piece hint mismatch for file %s: begin_piece=%s expected=%s",
                    entry.get("index"), begin_piece, expected,
                )
        except (TypeError, ValueError):
            return

    @staticmethod
    def _piece_size(torrent: dict) -> int:
        try:
            return int(torrent.get("pieceSize") or 0)
        except (TypeError, ValueError):
            return 0

    @staticmethod
    def _bitfield(torrent: dict) -> bytes:
        """Decode the base64 ``pieces`` bitfield once per snapshot."""
        raw = torrent.get("pieces") or ""
        if not raw:
            return b""
        if isinstance(raw, (bytes, bytearray)):
            try:
                return bytes(raw)
            except Exception:
                return b""
        try:
            return base64.b64decode(raw, validate=False)
        except Exception:
            log.warning("could not decode piece bitfield")
            return b""

    @staticmethod
    def _piece_done(bits: bytes, piece: int, piece_count: int = 0) -> bool:
        """Bit ``p`` set iff ``data[p >> 3] & (0x80 >> (p & 7))``."""
        if piece < 0:
            return False
        if piece_count and piece >= piece_count:
            return False
        byte_index = piece >> 3
        if byte_index >= len(bits):
            return False
        return bool(bits[byte_index] & (0x80 >> (piece & 7)))

    def _available_until(self, torrent: dict, entry: dict, offset: int, want: int) -> int:
        """Absolute in-file offset up to which bytes are confirmed on disk.

        Clipped at the first missing piece boundary (and at end of file). A return
        value equal to ``offset`` means the very first byte is not available yet.
        """
        file_len = entry["length"]
        offset = max(0, min(int(offset), file_len))
        end = min(offset + max(0, int(want)), file_len)
        if end <= offset:
            return offset

        # Fully complete file: never wait on a trailing partial piece.
        done_bytes = entry.get("bytesCompleted")
        try:
            done_bytes = int(done_bytes or 0)
        except (TypeError, ValueError):
            done_bytes = 0
        if done_bytes >= file_len and file_len > 0:
            return end

        piece_size = self._piece_size(torrent)
        bits = self._bitfield(torrent)
        if not piece_size or not bits:
            # No usable bitfield: only trust byte-level progress.
            return max(offset, min(end, done_bytes))

        try:
            piece_count = int(torrent.get("pieceCount") or 0)
        except (TypeError, ValueError):
            piece_count = 0

        file_off = entry["offset"]
        first_piece = (file_off + offset) // piece_size
        last_piece = (file_off + end - 1) // piece_size
        for piece in range(first_piece, last_piece + 1):
            if self._piece_done(bits, piece, piece_count):
                continue
            piece_start = piece * piece_size - file_off  # in-file offset of that piece
            return max(offset, min(end, piece_start))
        return end

    # ------------------------------------------------ piece range arithmetic
    @staticmethod
    def piece_span(entry: dict, offset: int, length: int,
                   piece_size: int) -> tuple[int, int] | None:
        """Inclusive torrent-wide piece indices covering an in-file byte range.

        ``[offset, offset+length)`` is a *file* range; ``entry["offset"]`` is
        that file's absolute offset in the torrent layout, so the result can be
        compared with the ``pieces`` bitfield directly. The range is clamped to
        the file length, which is what makes a request starting inside the last
        partial piece map to that piece instead of past the end. Returns
        ``None`` for an empty range or a missing/zero piece size.
        """
        try:
            piece_size = int(piece_size)
            file_len = int(entry.get("length") or 0)
            file_off = int(entry.get("offset") or 0)
            start = max(0, int(offset))
            want = max(0, int(length))
        except (TypeError, ValueError, AttributeError):
            return None
        if piece_size <= 0 or want <= 0 or file_len <= 0:
            return None
        start = min(start, file_len)
        end = min(start + want, file_len)
        if end <= start:
            return None
        return (file_off + start) // piece_size, (file_off + end - 1) // piece_size

    def missing_pieces(self, torrent: dict, entry: dict,
                       offset: int, length: int) -> list[int]:
        """Piece indices covering the range that are not on disk yet.

        A fully downloaded file is complete by definition and never waits on a
        trailing partial piece. Without a usable bitfield only the byte counter
        is trustworthy, so the whole span is reported as missing while the
        bytes are short (the exact gap is unknown).
        """
        file_len = int(entry.get("length") or 0)
        try:
            done = int(entry.get("bytesCompleted") or 0)
        except (TypeError, ValueError):
            done = 0
        if file_len > 0 and done >= file_len:
            return []
        span = self.piece_span(entry, offset, length, self._piece_size(torrent))
        if span is None:
            return []
        first, last = span
        bits = self._bitfield(torrent)
        if not bits:
            start = max(0, int(offset))
            end = min(start + max(0, int(length)), file_len)
            return [] if done >= end else list(range(first, last + 1))
        try:
            piece_count = int(torrent.get("pieceCount") or 0)
        except (TypeError, ValueError):
            piece_count = 0
        return [p for p in range(first, last + 1)
                if not self._piece_done(bits, p, piece_count)]

    def range_present(self, torrent: dict, entry: dict,
                      offset: int, length: int) -> bool:
        """True when every piece covering the range is already on disk."""
        return not self.missing_pieces(torrent, entry, offset, length)

    def frontier(self, hash_str: str, file_index: int) -> int | None:
        """How far the reader has consumed this file, or ``None``."""
        return self._frontier.get((str(hash_str).lower(), int(file_index)))

    def _note_read(self, hash_str: str, file_index: int, position: int) -> None:
        """Record the read frontier so a wait can nudge the right region."""
        try:
            key = (str(hash_str).lower(), int(file_index))
        except (TypeError, ValueError):
            return
        # Plain assignment: the last writer owns the playhead after a seek.
        self._frontier[key] = int(position)
        if len(self._frontier) > 1024:
            self._frontier.clear()
            self._frontier[key] = int(position)

    # ------------------------------------------------------------ public API
    def _path_from_entry(self, entry: dict, torrent: dict, hash_str: str, file_index: int) -> str:
        name = str(entry.get("name") or "")
        if not name:
            raise FileNotFoundError(f"file {file_index} of {hash_str} has no name")
        # Transmission may report a different downloadDir per torrent.
        base = os.path.abspath(str(torrent.get("downloadDir") or self.download_dir))
        # Torrent names are relative, '/'-separated, and must stay inside base.
        parts = [p for p in name.replace("\\", "/").split("/") if p not in ("", ".", "..")]
        if not parts:
            raise FileNotFoundError(f"file {file_index} of {hash_str} has an unusable name")
        path = os.path.abspath(os.path.join(base, *parts))
        if not path.startswith(base + os.sep) and path != base:
            raise FileNotFoundError(f"file {file_index} of {hash_str} escapes the download dir")
        return path

    def file_path(self, hash_str: str, file_index: int) -> str:
        """Absolute on-disk path of a torrent file."""
        torrent = self._torrent(hash_str)
        entry = self._file_entry(torrent, file_index)
        return self._path_from_entry(entry, torrent, hash_str, file_index)

    def wait_for_bytes(
        self,
        hash_str: str,
        file_index: int,
        offset: int,
        length: int,
        timeout: float = 120.0,
    ) -> None:
        """Block until every piece covering [offset, offset+length) is on disk."""
        want = int(length)
        if want <= 0:
            return
        offset = max(0, int(offset))
        started = time.monotonic()
        deadline = started + float(timeout)
        last_available = offset
        entry: dict | None = None

        while True:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
            file_len = entry["length"]
            end = min(offset + want, file_len)
            last_available = self._available_until(torrent, entry, offset, want)
            if last_available >= end:
                return

            now = time.monotonic()
            if now >= deadline:
                break

            interval = POLL_SLOW if (now - started) > SLOW_AFTER else POLL_FAST
            remaining = deadline - now
            time.sleep(min(interval, max(0.0, remaining)))

        raise TimeoutError(
            "timed out after {elapsed:.1f}s waiting for bytes: torrent {h} file {fi} "
            "range [{o}, {e}) but only up to {a} is on disk (file length {fl})".format(
                elapsed=time.monotonic() - started,
                h=hash_str,
                fi=file_index,
                o=offset,
                e=min(offset + want, entry["length"] if entry else offset + want),
                a=last_available,
                fl=entry["length"] if entry else -1,
            )
        )

    def read_available(self, hash_str: str, file_index: int, offset: int, length: int) -> bytes:
        """Return the bytes that are on disk *right now*, never blocking."""
        want = int(length)
        if want <= 0:
            return b""
        offset = max(0, int(offset))
        torrent = self._torrent(hash_str)
        entry = self._file_entry(torrent, file_index)
        file_len = entry["length"]
        offset = min(offset, file_len)
        limit = self._available_until(torrent, entry, offset, want)
        if limit <= offset:
            return b""
        path = self._path_from_entry(entry, torrent, hash_str, file_index)
        try:
            with open(path, "rb") as fh:
                fh.seek(offset)
                data = fh.read(limit - offset)
        except FileNotFoundError:
            return b""
        except OSError as exc:
            log.debug("read_available: %s", exc)
            return b""
        return data or b""

    def stream_chunks(
        self,
        hash_str: str,
        file_index: int,
        offset: int = 0,
    ) -> Iterator[bytes]:
        """Yield 256 KiB chunks, blocking until each chunk's pieces are present."""
        torrent = self._torrent(hash_str)
        entry = self._file_entry(torrent, file_index)
        file_len = entry["length"]
        path = self._path_from_entry(entry, torrent, hash_str, file_index)
        position = max(0, min(int(offset), file_len))

        while position < file_len:
            want = min(CHUNK_SIZE, file_len - position)
            try:
                self.wait_for_bytes(
                    hash_str, file_index, position, want, timeout=self.stream_timeout,
                )
            except IndexError:
                return  # torrent vanished / file list changed
            data = b""
            for attempt in range(5):
                try:
                    with open(path, "rb") as fh:
                        fh.seek(position)
                        data = fh.read(want)
                except FileNotFoundError:
                    data = b""
                except OSError as exc:
                    log.debug("stream_chunks read: %s", exc)
                    data = b""
                if data:
                    break
                # Piece flags can land a beat before the write is visible.
                time.sleep(0.2 * (attempt + 1))
            if not data:
                log.warning(
                    "stream_chunks: no data at %s for %s/%s, stopping", position, hash_str, file_index,
                )
                return
            # Bytes are about to reach the reader: this is the playhead a
            # concurrent HLS wait should nudge Transmission towards.
            self._note_read(hash_str, file_index, position + len(data))
            yield data
            position += len(data)

    # ------------------------------------------- bounded waits (play-while-dl)
    def _call_quietly(self, method: str, arguments: dict) -> bool:
        """Fire an RPC that is an optimisation, never a requirement."""
        rpc = self.rpc
        if rpc is None:
            return False
        try:
            rpc.call(method, arguments)
            return True
        except Exception as exc:  # noqa: BLE001 - a failed nudge must not fail a request
            log.debug("rpc %s failed: %s", method, exc)
            return False

    def _nudge(self, hash_str: str, file_index: int, torrent: dict, entry: dict,
               offset: int, length: int) -> None:
        """Ask Transmission to fetch the bytes this request is waiting for.

        Transmission has no per-piece priority RPC, so a byte range can only be
        expressed as a file-level hint: the file becomes wanted and high
        priority, and sequential download is switched on so the client fetches
        front-to-back, i.e. right behind the playhead. The piece math decides
        *whether* to nudge (nothing missing, nothing to do) and what the logs
        report. Called once per wait, never in the poll loop, and every error
        is swallowed: the nudge is an optimisation over the plain wait.
        """
        try:
            missing = self.missing_pieces(torrent, entry, offset, length)
        except Exception as exc:  # noqa: BLE001 - local math on an RPC snapshot
            log.debug("nudge piece math for %s/%s: %s", hash_str, file_index, exc)
            return
        if not missing:
            return
        try:
            index = int(file_index)
        except (TypeError, ValueError):
            return
        sequential = torrent.get("sequential_download",
                                 torrent.get("sequentialDownload"))
        if not sequential:
            self._call_quietly("torrent-set",
                               {"ids": [hash_str], "sequential_download": True})
        self._call_quietly("torrent-set", {
            "ids": [hash_str],
            "priority-high": [index],
            "files-wanted": [index],
        })
        log.debug("nudged %s/%s: %d missing piece(s) from %d",
                  hash_str, index, len(missing), missing[0])

    def _nudge_for_hls(self, hash_str: str, file_index: int) -> None:
        """Nudge towards what the remuxer reads next (its read frontier)."""
        try:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
        except Exception as exc:  # noqa: BLE001 - metadata may not be there yet
            log.debug("hls nudge snapshot for %s/%s: %s", hash_str, file_index, exc)
            return
        offset = self.frontier(hash_str, file_index) or 0
        length = SEGMENT_WINDOW_BYTES
        try:
            file_len = int(entry.get("length") or 0)
        except (TypeError, ValueError):
            file_len = 0
        if file_len > 0:
            length = max(1, min(SEGMENT_WINDOW_BYTES, file_len - offset))
        self._nudge(hash_str, file_index, torrent, entry, offset, length)

    def _trim_waits_locked(self) -> None:
        """Keep the in-flight registry bounded (leaders remove themselves)."""
        if len(self._waits) <= SEGMENT_WAIT_MAX:
            return
        for key, slot in list(self._waits.items()):
            if slot.event.is_set():
                self._waits.pop(key, None)
        extra = len(self._waits) - SEGMENT_WAIT_MAX
        if extra > 0:
            for key, _slot in sorted(self._waits.items(),
                                     key=lambda kv: kv[1].started)[:extra]:
                self._waits.pop(key, None)

    @staticmethod
    def _probe_quiet(probe) -> bool:
        """Run *probe* and swallow every error (unknown state is "not yet")."""
        try:
            return bool(probe())
        except Exception as exc:  # noqa: BLE001 - an RPC blip is not a verdict
            log.debug("wait probe failed: %s", exc)
            return False

    def _poll(self, probe, deadline: float, abort=None) -> bool:
        """Poll *probe* until True, *deadline*, or *abort*; never raises."""
        while True:
            if self._probe_quiet(probe):
                return True
            if abort is not None:
                try:
                    if abort():
                        log.debug("wait aborted early")
                        return False
                except Exception as exc:  # noqa: BLE001 - a probe-only hook
                    log.debug("wait abort hook failed: %s", exc)
            now = time.monotonic()
            if now >= deadline:
                return False
            time.sleep(min(max(0.0, SEGMENT_POLL_INTERVAL), deadline - now))

    def _coalesce(self, key: tuple, probe, timeout: float,
                  on_lead=None, abort=None) -> bool:
        adapter = self._state_engine_active()
        if adapter is not None:
            return adapter.coalesce(key, probe, timeout, on_lead=on_lead, abort=abort)
        return self._coalesce_impl(key, probe, timeout, on_lead=on_lead, abort=abort)

    def _coalesce_impl(self, key: tuple, probe, timeout: float,
                       on_lead=None, abort=None) -> bool:
        """Run *probe* until True, sharing one poll loop per *key*.

        The first caller leads the loop (and runs *on_lead* exactly once); the
        others block on the leader's Event instead of issuing their own RPC
        polling, so a burst of hls.js retries costs one ``torrent-get`` per
        poll instead of one per request. No lock is held while sleeping.
        """
        timeout = max(0.0, float(timeout))
        deadline = time.monotonic() + timeout
        while True:
            with self._lock:
                slot = self._waits.get(key)
                leader = slot is None
                if leader:
                    slot = _WaitSlot()
                    self._waits[key] = slot
                    self._trim_waits_locked()

            if leader:
                try:
                    if on_lead is not None:
                        try:
                            on_lead()
                        except Exception as exc:  # noqa: BLE001 - never fail a request
                            log.debug("wait lead hook failed: %s", exc)
                    slot.ok = self._poll(probe, deadline, abort=abort)
                    return slot.ok
                finally:
                    with self._lock:
                        if self._waits.get(key) is slot:
                            del self._waits[key]
                    slot.event.set()

            # Follower: wait for the leader's verdict. The key names the exact
            # condition being polled, so the leader's answer is ours too — no
            # extra RPC from this thread while it is still polling.
            if slot is None:  # pragma: no cover - defensive, leader branch returned
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0.0:
                return self._probe_quiet(probe)
            slot.event.wait(min(remaining, max(0.05, SEGMENT_POLL_INTERVAL * 2)))
            if slot.event.is_set():
                if slot.ok:
                    return True
                if self._probe_quiet(probe):
                    return True
                if time.monotonic() >= deadline:
                    return False
            # The leader is still polling (or just gave up): loop, which either
            # re-joins the loop or takes it over for the rest of the budget.

    def _range_probe(self, hash_str: str, file_index: int, offset: int, length: int):
        """A probe closure: are all pieces covering this range on disk?"""
        def probe() -> bool:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
            return self.range_present(torrent, entry, offset, length)
        return probe

    def wait_for_range(self, hash_str: str, file_index: int, offset: int,
                       length: int, timeout: float | None = None,
                       nudge: bool = True) -> bool:
        """Block (bounded) until the range's pieces are on disk; True if they are.

        The HLS route cannot know which source bytes an m4s fragment needs, but
        it does know where the remuxer has already read to, and that window is
        what gets waited on. Concurrent waits for the same range share one poll
        loop, and the leader nudges Transmission once before polling. An RPC
        that fails is "not ready yet", never an exception.
        """
        try:
            want = int(length or 0)
            offset = max(0, int(offset or 0))
            index = int(file_index)
        except (TypeError, ValueError):
            return False
        if want <= 0:
            return True
        timeout = SEGMENT_WAIT_TIMEOUT if timeout is None else float(timeout)
        key = ("range", str(hash_str).lower(), index, offset, want)

        def on_lead() -> None:
            if not nudge:
                return
            try:
                torrent = self._torrent(hash_str)
                entry = self._file_entry(torrent, index)
            except Exception as exc:  # noqa: BLE001 - metadata may lag the RPC
                log.debug("range nudge snapshot for %s/%s: %s", hash_str, index, exc)
                return
            self._nudge(hash_str, index, torrent, entry, offset, want)

        ok = self._coalesce(key, self._range_probe(hash_str, index, offset, want),
                            timeout, on_lead=on_lead)
        if not ok:
            self._log_gap(hash_str, index, offset, want)
        return ok

    def _log_gap(self, hash_str: str, file_index: int, offset: int,
                 length: int) -> None:
        """Log why a bounded wait gave up (best effort, never raises)."""
        try:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
            missing = self.missing_pieces(torrent, entry, offset, length)
        except Exception as exc:  # noqa: BLE001 - diagnostics only
            log.debug("gap probe for %s/%s: %s", hash_str, file_index, exc)
            return
        if missing:
            log.info("gave up waiting on %s/%s: %d piece(s) still missing, first %d",
                     hash_str, file_index, len(missing), missing[0])

    # ------------------------------------------------------------------ HLS
    def _hls_out_dir(self, hash_str: str, file_index: int) -> str:
        safe_hash = str(hash_str).replace(os.sep, "").replace("/", "").replace("..", "")
        return os.path.join(self.hls_dir, f"{safe_hash}_{int(file_index)}")

    def _ensure_reaper_locked(self) -> None:
        if self._reaper is not None:
            return
        thread = threading.Thread(target=self._reap_loop, name="hls-reaper", daemon=True)
        self._reaper = thread
        thread.start()

    def _reap_loop(self) -> None:
        while not self._stop.wait(REAPER_INTERVAL):
            now = time.monotonic()
            throttle_entries = []
            with self._lock:
                for key, entry in list(self._hls.items()):
                    if now - entry.last_access <= HLS_IDLE_TIMEOUT:
                        continue
                    log.info("hls idle timeout, killing %s/%s", *key)
                    self._kill_locked(entry)
                    self._hls.pop(key, None)
                for key, entry in list(self._vtt.items()):
                    if now - entry.last_access <= HLS_IDLE_TIMEOUT:
                        continue
                    log.info("subtitle idle timeout, killing %s/%s", *key)
                    try:
                        # Keep the clean-exit signal even though the entry is
                        # dropped: the cues stay on disk and the next playlist
                        # must not restart the segmenter over them.
                        if entry.proc is not None and entry.proc.poll() is not None \
                                and entry.proc.returncode == 0 \
                                and os.path.exists(entry.list_path):
                            self._mark_subtitles_done(os.path.dirname(entry.list_path))
                    except Exception as exc:  # noqa: BLE001 - bookkeeping only
                        log.debug("subtitle done marker %s/%s: %s", *key, exc)
                    self._kill_locked(entry)
                    self._vtt.pop(key, None)
                # Buffer produced ahead of the client keeps costing CPU
                # between requests (incl. a warm-up nobody asked for yet):
                # freeze/resume the survivors on this same tick.
                self._throttle_tick_locked()
                throttle_entries = list(self._hls.items())
            # State-engine observation runs after _lock is released.
            for key, entry in throttle_entries:
                self._sync_state_engine_throttle(key, entry)

    @staticmethod
    def _ready_segment_count(out_dir: str) -> int:
        """How many ``segNNNNN.m4s`` fragments are produced and non-empty.

        ffmpeg writes fragments strictly in order, so the count is also the
        index of the next fragment it will produce.
        """
        try:
            names = os.listdir(out_dir)
        except OSError:
            return 0
        return sum(1 for name in names
                   if _SEGMENT_NAME_RE.match(name)
                   and _file_ready(os.path.join(out_dir, name)))

    def _current_run_produced(self, entry: "_HlsProc") -> int:
        """How many segments the current run has produced so far.

        Reads the current run's playlist when it exists; falls back to counting
        contiguous ready segments from run_start so mixed-run disk state cannot
        inflate the current run's progress.
        """
        playlist = getattr(entry, "playlist", "") or ""
        if playlist and os.path.isfile(playlist):
            parsed = _parse_run_playlist(playlist, generation=0)
            if parsed is not None:
                return len(parsed.get("segments") or {})
        # Fallback: contiguous ready segments from this run's start only.
        count = 0
        sn = int(getattr(entry, "run_start", 0) or 0)
        out_dir = entry.out_dir
        while _file_ready(os.path.join(out_dir, "seg%05d.m4s" % sn)):
            count += 1
            sn += 1
        return count

    @staticmethod
    def _max_real_segment(out_dir: str) -> int:
        """Maior SN de ``segNNNNN.m4s`` não vazio em disco (-1 se nenhum)."""
        try:
            names = os.listdir(out_dir)
        except OSError:
            return -1
        highest = -1
        for name in names:
            match = _SEGMENT_NAME_RE.match(name)
            if match and _file_ready(os.path.join(out_dir, name)):
                highest = max(highest, int(match.group(1)))
        return highest

    def _discover_disk_runs(self, out_dir: str) -> list[dict]:
        """Runs presentes em disco em ordem: index.m3u8 (run 0), run-N.m3u8."""
        found: dict[int, dict] = {}
        index_path = os.path.join(out_dir, "index.m3u8")
        if os.path.isfile(index_path):
            parsed = _parse_run_playlist(index_path, generation=0)
            if parsed is not None:
                found[0] = parsed
        try:
            names = os.listdir(out_dir)
        except OSError:
            names = []
        for name in names:
            match = _RUN_PLAYLIST_RE.match(name)
            if not match:
                continue
            generation = int(match.group(1))
            path = os.path.join(out_dir, name)
            parsed = _parse_run_playlist(path, generation=generation)
            if parsed is not None:
                found[generation] = parsed
        return [found[gen] for gen in sorted(found)]

    def _collect_runs(self, out_dir: str, entry: "_HlsProc | None") -> list[dict]:
        """Runs do entry (se houver restart) ou descobertos do disco."""
        disk_runs = self._discover_disk_runs(out_dir)
        if entry is not None and entry.runs and (
                len(entry.runs) > 1 or entry.run_start > 0):
            runs: list[dict] = []
            seen: set[int] = set()
            for position, meta in enumerate(entry.runs):
                generation = int(meta.get("generation", position))
                playlist = str(meta.get("playlist") or "")
                if playlist and not os.path.isabs(playlist):
                    playlist = os.path.join(out_dir, os.path.basename(playlist))
                if not playlist:
                    playlist = os.path.join(
                        out_dir, "index.m3u8" if generation == 0
                        else "run-%d.m3u8" % generation)
                parsed = _parse_run_playlist(
                    playlist, generation=generation,
                    default_init=meta.get("init")) or {}
                runs.append({
                    "start": int(meta.get("start", parsed.get("start", 0))),
                    "playlist": playlist,
                    "init": meta.get("init") or parsed.get("init") or (
                        "init.mp4" if generation == 0
                        else "init-%d.mp4" % generation),
                    "generation": generation,
                    "segments": parsed.get("segments") or {},
                    "endlist": bool(parsed.get("endlist")),
                })
                seen.add(generation)
            for parsed in disk_runs:
                if parsed["generation"] not in seen:
                    runs.append(parsed)
            return runs
        return disk_runs

    def _compose_timeline(self, out_dir: str, runs: list[dict],
                          frontier: int = 0) -> dict:
        """Timeline composta: reais prontos, buracos e frontier monotônico."""
        merged: dict[int, dict] = {}
        for run in runs:
            init = os.path.basename(str(run.get("init") or "init.mp4"))
            for sn, seg in (run.get("segments") or {}).items():
                sn = int(sn)
                uri = os.path.basename(str(
                    seg.get("uri") or ("seg%05d.m4s" % sn)))
                merged[sn] = {
                    "duration_line": seg.get("duration_line") or "#EXTINF:4.000000,",
                    "uri": uri,
                    "init": init,
                }
        reals: dict[int, dict] = {}
        max_real = -1
        for sn, seg in merged.items():
            if _file_ready(os.path.join(out_dir, seg["uri"])) \
                    and _file_ready(os.path.join(out_dir, seg["init"])):
                reals[sn] = seg
                max_real = max(max_real, sn)
        starts = [int(run.get("start") or 0) for run in runs]
        start_frontier = max((start - 1 for start in starts), default=-1)
        effective = max(int(frontier or 0), max_real, start_frontier)
        total = 0.0
        has_gap = False
        have_real = False
        for sn in range(0, effective + 1):
            if sn in reals:
                have_real = True
                total += _extinf_duration(reals[sn]["duration_line"])
            else:
                has_gap = True
                total += _gap_duration(sn, total)
        last_endlist = bool(runs) and bool(runs[-1].get("endlist"))
        return {
            "merged": merged,
            "reals": reals,
            "frontier": effective,
            "total": total,
            "has_gap": has_gap,
            "have_real": have_real,
            "last_endlist": last_endlist,
        }

    def _compose_playlist(self, out_dir: str, runs: list[dict],
                          entry: "_HlsProc | None" = None) -> str:
        """Playlist EVENT composta com gaps canônicos e mapas por run."""
        if entry is not None:
            with self._lock:
                frontier = entry.frontier
        else:
            frontier = 0
        timeline = self._compose_timeline(out_dir, runs, frontier)
        effective = timeline["frontier"]
        if entry is not None:
            with self._lock:
                if effective > entry.frontier:
                    entry.frontier = effective
        reals = timeline["reals"]
        body: list[str] = []
        current_init: str | None = None
        max_duration = HLS_SEGMENT_SECONDS
        elapsed = 0.0
        for sn in range(0, effective + 1):
            seg = reals.get(sn)
            if seg is not None:
                init = seg["init"]
                if init != current_init:
                    body.append('#EXT-X-MAP:URI="%s"' % init)
                    current_init = init
                duration_line = seg["duration_line"]
                body.append(duration_line)
                body.append(seg["uri"])
                duration = _extinf_duration(duration_line)
                elapsed += duration
                max_duration = max(max_duration, duration)
            else:
                gap_duration = _gap_duration(sn, elapsed)
                body.append("#EXTINF:%.6f," % gap_duration)
                body.append("#EXT-X-GAP")
                body.append("seg%05d.m4s" % sn)
                elapsed += gap_duration
                max_duration = max(max_duration, gap_duration)
        target_duration = max(4, int(math.ceil(max_duration)))
        lines = [
            "#EXTM3U",
            "#EXT-X-VERSION:7",
            "#EXT-X-TARGETDURATION:%d" % target_duration,
            "#EXT-X-MEDIA-SEQUENCE:0",
            "#EXT-X-PLAYLIST-TYPE:EVENT",
            *body,
        ]
        if timeline["last_endlist"] and not timeline["has_gap"] \
                and timeline["have_real"]:
            lines.append("#EXT-X-ENDLIST")
        return "\n".join(lines) + "\n"

    def _restart_at_locked(self, key: tuple[str, int], entry: "_HlsProc",
                           hash_str: str, file_index: int, target: int,
                           seconds: float) -> bool:
        """Single owner restart: seek workers/legacy call this under _lock."""
        return self._restart_at_locked_impl(
            key, entry, hash_str, file_index, target, seconds
        )

    def _restart_at_locked_impl(self, key: tuple[str, int], entry: "_HlsProc",
                                hash_str: str, file_index: int, target: int,
                                seconds: float) -> bool:
        """Kill the current run and spawn a new ffmpeg at *target*."""
        if self._state_engine_worker_cancelled():
            return False
        self._kill_locked(entry)
        entry.throttled = False
        if self._state_engine_worker_cancelled():
            entry.proc = None
            entry.throttled = False
            return False
        if not entry.runs:
            entry.runs.append({
                "start": entry.run_start,
                "playlist": entry.playlist,
                "init": entry.init_name,
                "generation": 0,
            })
        max_real = self._max_real_segment(entry.out_dir)
        entry.frontier = max(entry.frontier, target - 1, max_real)
        run_index = len(entry.runs)
        complete = self._is_complete(hash_str, file_index)
        try:
            fresh = self._spawn_locked(
                hash_str, file_index, entry.out_dir, entry.restarts + 1,
                complete=complete, start_segment=target, run_index=run_index)
        except Exception as exc:  # noqa: BLE001 - a failed restart must not fail the route
            log.warning(
                "hls seek restart failed for %s/%s -> segment %d (%.1fs): %s",
                hash_str, file_index, target, seconds, exc)
            entry.proc = None
            entry.throttled = False
            return False
        new_run = fresh.runs[-1] if fresh.runs else {
            "start": target,
            "playlist": fresh.playlist,
            "init": fresh.init_name,
            "generation": run_index,
        }
        entry.proc = fresh.proc
        entry.playlist = fresh.playlist
        entry.run_start = target
        entry.init_name = fresh.init_name
        entry.started = fresh.started
        entry.started_bytes = fresh.started_bytes
        entry.next_try = fresh.next_try
        entry.restarts = fresh.restarts
        entry.throttled = False
        entry.requested_segment = target
        entry.runs.append(new_run)
        entry.frontier = max(entry.frontier, fresh.frontier)
        log.info("hls seek restart: %s/%s -> segment %d (%.1fs)",
                 hash_str, file_index, target, seconds)
        return True

    def _update_throttle_locked(self, key: tuple[str, int], entry: "_HlsProc") -> None:
        self._update_throttle_locked_impl(key, entry)

    def _sync_state_engine_throttle(self, key: tuple[str, int],
                                    entry: "_HlsProc") -> None:
        """Map an observed throttle state outside StreamEngine._lock."""
        adapter = getattr(self, "_state_engine_adapter", None)
        bypass = getattr(self, "_state_engine_bypass", None)
        if adapter is None or getattr(bypass, "depth", 0) > 0:
            return
        try:
            adapter.sync_throttle(key, entry)
        except Exception as exc:  # noqa: BLE001 - bookkeeping must not break playback
            log.debug("state-engine throttle sync for %s/%s: %s", *key, exc)

    def _update_throttle_locked_impl(self, key: tuple[str, int],
                                     entry: "_HlsProc") -> None:
        """The single owner of the pause/resume decision for one remuxer.

        Called with ``_lock`` held from the reaper tick (production running
        ahead with no new request) and from ``hls_path`` (a segment request
        is new demand). Freezes the process once the produced buffer is
        ``HLS_THROTTLE_AHEAD`` segments beyond the highest segment the client
        asked for; resumes it when that segment was not produced yet (the
        client is waiting on the encode) or once the lead falls to
        ``HLS_THROTTLE_RESUME``. Never raises: a throttle failure must not
        break playback, it only loses the CPU saving.
        """
        proc = entry.proc
        if proc is None:
            return
        try:
            alive = proc.poll() is None
        except Exception as exc:  # noqa: BLE001 - bookkeeping only
            log.debug("hls throttle poll for %s/%s: %s", *key, exc)
            return
        if not alive or not HLS_THROTTLE:
            return
        send_signal = getattr(proc, "send_signal", None)
        if send_signal is None:
            return
        produced = self._current_run_produced(entry)
        run_next = entry.run_start + produced
        ahead = run_next - (entry.requested_segment + 1)
        try:
            if not entry.throttled and ahead > 0 and ahead >= HLS_THROTTLE_AHEAD:
                send_signal(signal.SIGSTOP)
                entry.throttled = True
                log.info("hls throttle: pausing ffmpeg pid %s for %s/%s (%d segments ahead)",
                         getattr(proc, "pid", "?"), *key, ahead)
            elif entry.throttled and (entry.requested_segment >= run_next
                                      or ahead <= HLS_THROTTLE_RESUME):
                send_signal(signal.SIGCONT)
                entry.throttled = False
                log.info("hls throttle: resuming ffmpeg pid %s for %s/%s (%d segments ahead)",
                         getattr(proc, "pid", "?"), *key, ahead)
        except OSError as exc:  # already gone (or not signalable here)
            log.debug("hls throttle signal for %s/%s: %s", *key, exc)

    def _throttle_tick_locked(self) -> None:
        """Evaluate the throttle for every live remuxer (reaper tick)."""
        for key, entry in list(self._hls.items()):
            self._update_throttle_locked(key, entry)

    def _kill_locked(self, entry: "_HlsProc | _SubProc") -> None:
        proc = entry.proc
        if proc is None or proc.poll() is not None:
            return
        try:
            if isinstance(entry, _HlsProc) and entry.throttled:
                # A process frozen with SIGSTOP cannot act on SIGTERM until
                # it is continued; without this the kill would burn the
                # whole term grace and escalate to SIGKILL.
                entry.throttled = False
                try:
                    proc.send_signal(signal.SIGCONT)
                except (OSError, AttributeError) as exc:
                    log.debug("kill ffmpeg: %s", exc)
            proc.terminate()
            try:
                proc.wait(timeout=HLS_TERM_GRACE)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=HLS_TERM_GRACE)
                except subprocess.TimeoutExpired:
                    log.warning("ffmpeg pid %s did not die", proc.pid)
        except OSError as exc:  # already gone
            log.debug("kill ffmpeg: %s", exc)

    def _stuck_locked(self, key: tuple[str, int], entry: _HlsProc,
                      hash_str: str, file_index: int) -> bool:
        """Kill and forget a live remuxer that is stuck without a playlist.

        A fresh ffmpeg may legitimately spend a while waiting for the first
        megabytes of a torrent, so it gets ``HLS_START_GRACE`` seconds. Past
        that, the process is only stuck when its file is complete or when no
        new bytes arrived since it started: a remuxer blocked in the piece-aware
        reader while the torrent is still downloading is making progress and
        must be allowed to keep waiting. Returns True when the entry was
        dropped; never raises.
        """
        try:
            if os.path.isfile(entry.playlist):
                return False
            elapsed = time.monotonic() - entry.started
            if elapsed < HLS_START_GRACE:
                return False
            try:
                torrent = self._torrent(hash_str)
                file_entry = self._file_entry(torrent, file_index)
                length = int(file_entry.get("length") or 0)
                completed = int(file_entry.get("bytesCompleted") or 0)
            except Exception as exc:  # noqa: BLE001 - conservative: never kill on a bad probe
                log.debug("hls stuck watchdog probe for %s/%s: %s", hash_str, file_index, exc)
                return False
            if length > 0 and completed >= length:
                reason = "the file is complete"
            elif completed <= entry.started_bytes:
                reason = "no new data arrived while it ran"
            else:
                return False
            log.info(
                "ffmpeg for %s/%s produced no playlist after %.0fs and %s, killing it",
                hash_str, file_index, elapsed, reason,
            )
            self._kill_locked(entry)
        except Exception as exc:  # noqa: BLE001 - a watchdog must never fail a request
            log.debug("hls stuck watchdog for %s/%s: %s", hash_str, file_index, exc)
            return False
        self._hls.pop(key, None)
        return True

    def _warn_slow_mp4_start(self, hash_str: str, file_index: int) -> None:
        """Warn once when ffmpeg will block on a non-faststart MP4.

        With ``moov`` after ``mdat`` nothing is decodable until the whole file
        is on disk, so ffmpeg sits silent for a long time. Probe only: any
        failure here must never break playback.
        """
        try:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
            length = int(entry["length"])
            if length <= 8:
                return
            try:
                done = int(entry.get("bytesCompleted") or 0)
            except (TypeError, ValueError):
                done = 0
            if length > 0 and done >= length:
                return
            path = self._path_from_entry(entry, torrent, hash_str, file_index)
            with open(path, "rb") as fh:
                head = fh.read(8)
                if len(head) < 8:
                    return
                size = int.from_bytes(head[0:4], "big")
                if head[4:8] not in (b"ftyp", b"free"):
                    return
                fh.seek(size)
                nxt = fh.read(8)
            if len(nxt) < 8 or nxt[4:8] != b"mdat":
                return
            log.info(
                "mp4 without faststart: ffmpeg will block until the moov atom is downloaded"
            )
        except Exception:  # noqa: BLE001 - a probe must never fail the request
            return

    def _video_plan(self, hash_str: str, file_index: int) -> str:
        """Return ``"copy"`` or ``"transcode"`` for one video file.

        Probes the local partial file with ``ffprobe`` once per (hash, index)
        and caches only positive results, so a transient failure (metadata not
        there yet, ffprobe error, timeout) retries on the next spawn. A failed
        probe falls back to ``"transcode"``: an unknown codec copied through
        loads a playlist that stays black whenever the source is HEVC/Hi10P
        (the usual anime release), while a transcode always plays.
        """
        mode = HLS_VIDEO_MODE
        if mode == "off":
            return "copy"
        if mode == "force":
            return "transcode"
        # Unrecognised values behave like "auto".
        key = (str(hash_str).lower(), int(file_index))
        cached = self._plans.get(key)
        if cached is not None:
            return cached
        try:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
            path = self._path_from_entry(entry, torrent, hash_str, file_index)
            probe = subprocess.run(
                [
                    ffprobe_bin(),
                    "-v", "error",
                    "-select_streams", "v:0",
                    "-show_entries", "stream=codec_name,pix_fmt",
                    "-of", "default=noprint_wrappers=1:nokey=1",
                    path,
                ],
                capture_output=True,
                text=True,
                timeout=HLS_PROBE_TIMEOUT,
            )
            lines = [line.strip() for line in (probe.stdout or "").splitlines() if line.strip()]
            codec = lines[0].lower()          # empty output raises IndexError
            pix_fmt = lines[1].lower() if len(lines) > 1 else ""
        except Exception as exc:  # noqa: BLE001 - a probe must never break playback
            log.debug("hls video probe failed for %s/%s: %s", hash_str, file_index, exc)
            # Nothing is cached: the probe usually fails only because the file
            # is still being created, so a later spawn re-probes and may still
            # take the cheap copy path once the codec is known.
            return "transcode"
        plan = "copy"
        if codec not in BROWSER_VIDEO_CODECS:
            plan = "transcode"
        elif codec == "h264" and pix_fmt not in BROWSER_H264_PIX_FMTS:
            plan = "transcode"
        log.info("hls %s/%s: video %s/%s -> %s", hash_str, file_index, codec, pix_fmt, plan)
        self._plans[key] = plan
        return plan

    def _probe_subtitle_streams(self, hash_str: str, file_index: int):
        """Return ``(candidates, duration)`` for the file's text subtitle streams.

        Probes the local partial file once per (hash, index) and caches only a
        verdict the bytes actually support. ``None`` means "not knowable yet"
        and is retried; the callers already answer it as such (503 on
        ``subtitle-info``, an empty menu that the client retries on
        ``subtitles``).

        Two defeats used to make the whole episode look subtitle-less until the
        process restarted, both measured on a torrent still downloading:

        * ``ffprobe`` exits non-zero while the Matroska header is not on disk
          yet; its stdout is then empty, which was parsed as ``{"streams": []}``
          and cached as a successful "no subtitles" probe;
        * a partial file whose header happens to parse can still answer an
          empty stream list.

        So a failed probe is never cached, and an empty list read out of an
        incomplete file is treated as "not yet" instead of a fact. A complete
        file's empty list *is* a fact and is cached: the stream layout of a
        finished file does not change, and re-running ffprobe on every menu
        request would hammer the disk for nothing.
        """
        key = (str(hash_str).lower(), int(file_index))
        cached = self._sub_probe.get(key)
        if cached is not None:
            return cached
        try:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
            path = self._path_from_entry(entry, torrent, hash_str, file_index)
            complete = self._file_is_complete(entry)
            probe = subprocess.run(
                [
                    ffprobe_bin(),
                    "-v", "error",
                    "-select_streams", "s",
                    "-show_entries", "stream=index,codec_name:stream_tags=language,title:format=duration",
                    "-of", "json",
                    path,
                ],
                capture_output=True,
                text=True,
                timeout=HLS_PROBE_TIMEOUT,
            )
            if probe.returncode != 0:
                # An unreadable file (the header is not on disk yet) is not a
                # verdict about its tracks: retry instead of caching "none".
                log.debug("hls subtitle probe failed for %s/%s: ffprobe exit %s: %s",
                          hash_str, file_index, probe.returncode,
                          (probe.stderr or "").strip()[:200])
                return None
            probe_json = json.loads(probe.stdout or "{}")
            streams = probe_json.get("streams") or []
            try:
                duration = float((probe_json.get("format") or {}).get("duration") or 0)
            except (TypeError, ValueError):
                duration = 0.0
        except Exception as exc:  # noqa: BLE001 - a probe must never break playback
            log.debug("hls subtitle probe failed for %s/%s: %s", hash_str, file_index, exc)
            return None

        candidates = []
        for stream in streams:
            if not isinstance(stream, dict):
                continue
            codec = str(stream.get("codec_name") or "").lower()
            if codec not in SUB_TITLE_CODECS:
                continue
            tags = stream.get("tags") or {}
            if not isinstance(tags, dict):
                tags = {}
            try:
                index = int(stream.get("index"))
            except (TypeError, ValueError):
                continue
            candidates.append({
                "index": index,
                "codec": codec,
                "lang": str(tags.get("language") or ""),
                "title": str(tags.get("title") or ""),
            })
        result = (candidates, duration)
        if not candidates and not complete:
            # The bytes on disk are not the whole file yet, so "no text stream"
            # may simply be "the header has not arrived": not a fact to cache.
            log.debug("hls subtitle probe of %s/%s found no stream on a partial file; will retry",
                      hash_str, file_index)
            return None
        self._sub_probe[key] = result
        return result

    @staticmethod
    def _file_is_complete(entry: dict) -> bool:
        """``True`` when every byte of this file is on disk (TorrentFile shape)."""
        try:
            length = int(entry.get("length") or 0)
            done = int(entry.get("bytesCompleted") or 0)
        except (TypeError, ValueError, AttributeError):
            return False
        return length > 0 and done >= length

    def _sub_plan(self, hash_str: str, file_index: int) -> dict | None:
        """Return the embedded text subtitle track to convert, or ``None``.

        Probes the local partial file once per (hash, index) and caches only
        positive results, so a transient failure retries on the next spawn.
        Any failure returns ``None``: a probe must never break playback.
        """
        key = (str(hash_str).lower(), int(file_index))
        cached = self._subs.get(key)
        if cached is not None:
            return cached
        probed = self._probe_subtitle_streams(hash_str, file_index)
        if probed is None:
            return None
        candidates, duration = probed
        if not candidates:
            return None

        forced = key in self._forced
        # The file's own Portuguese track wins over everything, including an
        # explicit POST …/translate: translating an English track on top of a
        # track that is already pt-BR is the defect this flag exists to stop.
        native_pt = next((cand for cand in candidates
                          if self._is_portuguese(cand)), None)
        forced = forced and native_pt is None
        chosen = None
        translate = False
        if SUB_SOURCE_LANG:  # debug: force the source track
            matches = [cand for cand in candidates
                       if cand["lang"].lower().startswith(SUB_SOURCE_LANG)
                       or SUB_SOURCE_LANG in cand["title"].lower()]
            plain = [cand for cand in matches
                     if "forced" not in cand["title"].lower()
                     and "sdh" not in cand["title"].lower()]
            if plain:
                chosen = plain[0]
            elif matches:
                chosen = matches[0]
        if chosen is None and forced:
            # Asked for explicitly by POST .../translate and the file has no
            # Portuguese track of its own: translate the best text track.
            chosen = self._translation_source(candidates)
            translate = chosen is not None
        if chosen is None:  # (1) Portuguese
            chosen = native_pt

        if chosen is None and self._translator is not None \
                and self._translator.available():
            # (2) English track, translated to pt-BR while it is served
            for cand in candidates:
                if cand["lang"].lower().startswith("en") \
                        and "forced" not in cand["title"].lower() \
                        and "sdh" not in cand["title"].lower():
                    chosen = cand
                    translate = True
                    break
        if chosen is None:  # (3) first entry that is not a forced track
            for cand in candidates:
                if "forced" not in cand["title"].lower():
                    chosen = cand
                    break
        if chosen is None:  # (4) first entry
            chosen = candidates[0]

        portuguese = self._is_portuguese(chosen)
        if not portuguese and self._translator is not None \
                and chosen["lang"].lower().startswith("en") \
                and self._translator.available():
            translate = True

        if translate:
            name = "Português (auto)"
        elif portuguese:
            name = "Português"
        elif chosen["title"]:
            name = chosen["title"]
        elif chosen["lang"]:
            name = chosen["lang"].upper()
        else:
            name = "Legenda %d" % (candidates.index(chosen) + 1)

        sub = {
            "index": chosen["index"],
            "lang": chosen["lang"],
            "title": chosen["title"],
            "name": name,
            "translate": translate,
            "duration": duration,
        }
        log.info(
            "hls %s/%s: subtitle track %s (%s) -> webvtt%s",
            hash_str, file_index, sub["index"], chosen["codec"],
            " + pt-BR translation" if translate else "",
        )
        self._subs[key] = sub
        return sub

    @staticmethod
    def _is_portuguese(cand: dict) -> bool:
        """Whether one probed track is Portuguese (pt, pt-BR, por, "Brazilian").

        Both the language tag and the stream title are split into whole tokens
        before matching: the default track of a Brazilian rip is tagged
        ``por``/``pob``/``pb`` and titled "Brazilian_CR",
        "Portuguese[BR]" or "DSNP_Portuguese(Brazil)", and a bare prefix test
        on the tag alone leaves the file's own Portuguese track unrecognised —
        the player then translates an English track on top of it.
        """
        fields = "%s %s" % (cand.get("lang") or "", cand.get("title") or "")
        tokens = [tok for tok in re.split(r"[^a-z0-9]+", fields.lower()) if tok]
        if any(tok in SUB_LANG_PREFERENCE for tok in tokens):
            return True
        return any(word in tok for tok in tokens for word in SUB_PT_TITLE_WORDS)

    @staticmethod
    def _translation_source(candidates: list[dict]) -> dict | None:
        """Pick the track an explicit translation request should translate.

        English first (that is what the translator model understands), then
        any non-forced track, then whatever exists — the request itself already
        said "translate this file", so a Portuguese track does not veto it.
        """
        for cand in candidates:
            lang = str(cand.get("lang") or "").lower()
            title = str(cand.get("title") or "").lower()
            if lang.startswith("en") and "forced" not in title and "sdh" not in title:
                return cand
        for cand in candidates:
            if "forced" not in str(cand.get("title") or "").lower():
                return cand
        return candidates[0] if candidates else None

    # ------------------------------------------- explicit translation switch
    def subtitle_info(self, hash_str: str, file_index: int) -> dict:
        """Embedded subtitle tracks of one file, as a stack caller asks for them.

        Uses the same ffprobe the segmenter uses; the absolute stream index is
        reported so a caller can talk about the same track the player sees.
        Raises ``SubtitleNotReady`` when the probe has not succeeded yet and
        ``KeyError``/``IndexError`` when the torrent or the file does not exist.
        """
        torrent = self._torrent(hash_str)          # KeyError: torrent is gone
        self._file_entry(torrent, file_index)      # IndexError: no such file
        probed = self._probe_subtitle_streams(hash_str, file_index)
        if probed is None:
            raise SubtitleNotReady("subtitle probe failed", SUBTITLE_FULL_RETRY_AFTER)
        candidates, _duration = probed
        plan = self._sub_plan(hash_str, file_index)
        tracks = [{
            "index": int(cand["index"]),
            "lang": str(cand.get("lang") or ""),
            "title": str(cand.get("title") or ""),
            "text": str(cand.get("codec") or "") in SUB_TITLE_CODECS,
        } for cand in candidates]
        # The track the player must start on: the plan's choice, i.e. the
        # file's own Portuguese track when it has one (and then `translate`
        # stays false — nothing is offered on top of it).
        preferred = plan.get("index") if plan is not None else None
        default_ordinal = None
        for ordinal, cand in enumerate(candidates):
            if cand.get("index") == preferred:
                default_ordinal = ordinal
                break
        if default_ordinal is None and tracks:
            default_ordinal = 0
        for ordinal, track in enumerate(tracks):
            track["default"] = ordinal == default_ordinal
        return {
            "tracks": tracks,
            "ptbr": any(self._is_portuguese(cand) for cand in candidates),
            "default": default_ordinal,
            "default_index": (tracks[default_ordinal]["index"]
                              if tracks else None),
            "default_lang": (tracks[default_ordinal]["lang"] if tracks else ""),
            "translate": bool(plan is not None and plan.get("translate")),
            "source": "embedded" if tracks else "none",
        }

    # ------------------------------------------------ fragment priority gate
    @contextmanager
    def fragment_request(self):
        """Mark one live ``.pt.vtt`` request as active for the priority gate."""
        with self._fragment_cond:
            self._fragment_active += 1
            self._fragment_last = time.monotonic()
            self._fragment_cond.notify_all()
        try:
            yield
        finally:
            with self._fragment_cond:
                self._fragment_active = max(0, self._fragment_active - 1)
                self._fragment_last = time.monotonic()
                self._fragment_cond.notify_all()

    def touch_fragment_activity(self) -> None:
        """Record a fragment request timestamp without holding the gate open."""
        with self._fragment_cond:
            self._fragment_last = time.monotonic()
            self._fragment_cond.notify_all()

    def fragments_prioritized(self) -> bool:
        """True while a fragment is active or within the short quiet window."""
        with self._fragment_cond:
            if self._fragment_active > 0:
                return True
            quiet = self.fragment_priority_quiet_s
            if self._fragment_last <= 0.0 or quiet <= 0:
                return False
            return (time.monotonic() - self._fragment_last) < quiet

    def _document_yield_hook(self):
        """Hook called before each document batch: wait while fragments are busy."""
        def yield_hook() -> None:
            while True:
                with self._fragment_cond:
                    now = time.monotonic()
                    active = self._fragment_active
                    quiet = self.fragment_priority_quiet_s
                    since = (now - self._fragment_last
                             if self._fragment_last > 0.0 else float("inf"))
                    quiet_left = (quiet - since) if since != float("inf") else 0.0
                    if active <= 0 and (quiet <= 0 or quiet_left <= 0):
                        return
                    if active > 0:
                        wait = 0.25
                    else:
                        wait = min(max(quiet_left, 0.0), 0.25)
                    if wait <= 0:
                        wait = 0.01
                    self._fragment_cond.wait(timeout=wait)
        return yield_hook

    def translator_available(self) -> bool:
        """Whether a translate request could work now — cheaply, no model load.

        For ``local`` this checks the runtime libraries and the model directory
        (an image built with ``WITH_LOCAL_TRANSLATION=0`` answers ``False``);
        for ``http`` it only checks that ``TRANSLATOR_URL`` is set.
        """
        translator = self._translator
        if translator is None:
            return False
        try:
            return translator.missing_requirement() is None
        except AttributeError:      # a translator injected by a test
            return bool(translator.available())

    def enable_translation(self, hash_str: str, file_index: int) -> str:
        """Turn live translation on for one (torrent, file) pair; idempotent.

        Returns the playlist the caller should load. Raises
        ``TranslatorUnavailable`` when this instance has no translator at all,
        ``NoTextSubtitleTrack`` when there is nothing to translate, and
        ``SubtitleNotReady``/``KeyError``/``IndexError`` like ``subtitle_info``.
        """
        if self._translator is None:
            raise TranslatorUnavailable("translation is off (SUB_TRANSLATE=off)")
        if not self._translator.available():
            raise TranslatorUnavailable(
                getattr(self._translator, "unavailable_reason", "")
                or "no translator configured",
                code=getattr(self._translator, "error_code", "translator_unavailable"),
            )
        torrent = self._torrent(hash_str)
        self._file_entry(torrent, file_index)
        probed = self._probe_subtitle_streams(hash_str, file_index)
        if probed is None:
            raise SubtitleNotReady("subtitle probe failed", SUBTITLE_FULL_RETRY_AFTER)
        candidates, _duration = probed
        if not candidates:
            raise NoTextSubtitleTrack("no text track")
        key = (str(hash_str).lower(), int(file_index))
        if any(self._is_portuguese(cand) for cand in candidates):
            # The episode ships its own pt-BR track: nothing to translate, and
            # no translated rendition is published over it. Not an error — the
            # caller gets the plain subtitle playlist and the plan keeps the
            # native track selected. Also clears a forcing left by an earlier
            # request so the plan cannot resurface as "Português (auto)".
            with self._lock:
                self._forced.discard(key)
                self._subs.pop(key, None)
            log.info("translation skipped for %s/%s: the file carries a "
                     "portuguese track", hash_str, file_index)
            return SOURCE_SUBTITLE_PLAYLIST
        with self._lock:
            self._forced.add(key)
            self._subs.pop(key, None)       # recompute with the new choice
        plan = self._sub_plan(hash_str, file_index)
        if plan is None or not plan.get("translate"):
            raise NoTextSubtitleTrack("no translatable track")
        log.info("translation enabled explicitly for %s/%s (track %s)",
                 hash_str, file_index, plan.get("index"))
        return TRANSLATED_PLAYLIST

    def preextract_translated_document(self, hash_str: str, file_index: int) -> bool:
        """Start the translated whole-document extraction in the background.

        Called right after ``POST …/translate`` answers, so the first switch to
        the translated track finds the document already on disk instead of
        waiting ~20 s for the whole-document translation. Idempotent: the
        extraction worker and the cached file both short-circuit, and a probe
        that has not succeeded yet is simply retried on the next request.
        """
        probed = self._probe_subtitle_streams(hash_str, file_index)
        if probed is None:
            return False
        candidates, _duration = probed
        if not candidates:
            return False
        plan = self._sub_plan(hash_str, file_index)
        if plan is None or not plan.get("translate"):
            return False
        resolved = self._resolve_subtitle_track(hash_str, file_index,
                                                len(candidates))
        if _file_ready(self._full_subtitle_path(hash_str, file_index, resolved)):
            return True
        self._ensure_full_subtitle_worker(hash_str, file_index, resolved)
        return True

    # ----------------------------------------- per-track subtitle list / VTT
    @staticmethod
    def _localize_subtitle_title(title: str | None) -> str:
        """Map the language word of a stream title to PT-BR ("English" -> "Inglês")."""
        return re.sub(
            r"[^\W\d_]+",
            lambda match: SUB_TITLE_WORDS.get(match.group(0).lower(), match.group(0)),
            str(title or ""),
        )

    @classmethod
    def _subtitle_label(cls, lang: str | None, title: str | None, ordinal: int) -> str:
        """Readable PT-BR label for one embedded track.

        The stream title wins when it carries a qualifier ("SDH", "Forced",
        "Dubtitle"); otherwise the language tag is named in PT-BR. A title that
        repeats the language is localized instead of being prefixed twice, so
        "English [SDH]" becomes "Inglês [SDH]" and a bare "SDH" becomes
        "Inglês (SDH)".
        """
        raw = re.sub(r"\s+", " ", str(title or "")).strip()
        local = cls._localize_subtitle_title(raw)
        code = str(lang or "").strip()
        lang_name = SUB_LANG_NAMES.get(code.lower(), "")
        if not local:
            if lang_name:
                return lang_name
            return code.upper() if code else "Legenda %d" % (ordinal + 1)
        head = re.split(r"[\(\[\{]", local, maxsplit=1)[0].strip().lower()
        if any(head == word or head.startswith(word + " ")
               for word in SUB_TITLE_WORDS_LOWER):
            return local
        if lang_name:
            return "%s (%s)" % (lang_name, local)
        return local

    def subtitle_tracks(self, hash_str: str, file_index: int) -> list[dict]:
        """Every embedded text subtitle stream, as the player menu consumes it.

        ``id`` is the 0-based ordinal in ffprobe order (the absolute stream
        index stays server-side, used for ``-map``). When the default track is
        English and the translator is up, one extra entry with
        ``translated: true`` follows the real streams; its id is the next
        ordinal. A probe failure returns an empty list: the menu disappears,
        playback never does.
        """
        probed = self._probe_subtitle_streams(hash_str, file_index)
        if probed is None:
            return []
        candidates, _duration = probed

        tracks = []
        for ordinal, cand in enumerate(candidates):
            tracks.append({
                "id": str(ordinal),
                "label": self._subtitle_label(cand.get("lang"), cand.get("title"), ordinal),
                "lang": str(cand.get("lang") or ""),
                # The raw stream title travels with the row: the client applies
                # the same Portuguese predicate the plan does (tag **or**
                # title), and the localized label alone loses "Brazilian_CR".
                "title": str(cand.get("title") or ""),
                "translated": False,
            })
        plan = self._sub_plan(hash_str, file_index)
        # A track already in Portuguese is the file's own: it becomes the
        # default and no translated rendition is published for this episode.
        native_pt = any(self._is_portuguese(cand) for cand in candidates)
        offers_translation = bool(plan is not None and plan.get("translate")) \
            and not native_pt
        translated_id = None
        if offers_translation:
            translated_id = str(len(candidates))
            tracks.append({
                "id": translated_id,
                "label": "Português (auto)",
                "lang": "pt-BR",
                "translated": True,
            })
        default_ordinal = 0
        if plan is not None:
            for ordinal, cand in enumerate(candidates):
                if cand.get("index") == plan.get("index"):
                    default_ordinal = ordinal
                    break
        for ordinal, track in enumerate(tracks):
            track["default"] = (track["id"] == translated_id
                                if translated_id is not None
                                else ordinal == default_ordinal)
        return tracks

    def _resolve_subtitle_track(self, hash_str: str, file_index: int,
                                track_id) -> dict:
        """Map a public track id to its stream and extraction identity."""
        raw = str(track_id if track_id is not None else "").strip()
        probed = self._probe_subtitle_streams(hash_str, file_index)
        if probed is None:
            # The probe failing is transient (metadata still arriving): 503,
            # not a permanent 404, so the player retries instead of falling
            # back to "this file has no subtitles".
            raise SubtitleNotReady("subtitle probe failed", SUBTITLE_FULL_RETRY_AFTER)
        candidates, _duration = probed
        plan = self._sub_plan(hash_str, file_index)
        if plan is not None and plan.get("translate") and raw == str(len(candidates)):
            source_ordinal = None
            for ordinal, cand in enumerate(candidates):
                if cand.get("index") == plan.get("index"):
                    source_ordinal = ordinal
                    break
            if source_ordinal is not None:
                return {
                    "ordinal": len(candidates),
                    "translated": True,
                    "index": plan["index"],
                    "source_ordinal": source_ordinal,
                    "lang": "pt-BR",
                }
        if raw.isdigit():
            ordinal = int(raw)
            if 0 <= ordinal < len(candidates):
                cand = candidates[ordinal]
                return {
                    "ordinal": ordinal,
                    "translated": False,
                    "index": cand["index"],
                    "source_ordinal": ordinal,
                    "lang": cand.get("lang") or "",
                }
        raise SubtitleTrackNotFound(str(track_id))

    def _full_subtitle_path(self, hash_str: str, file_index: int, resolved: dict) -> str:
        name = (SUBTITLE_FULL_TRANSLATED_NAME if resolved.get("translated")
                else SUBTITLE_FULL_NAME) % int(resolved["ordinal"])
        return os.path.join(self._hls_out_dir(hash_str, file_index),
                            SUBTITLE_FULL_DIR, name)

    def subtitle_vtt_document(self, hash_str: str, file_index: int,
                              track_id) -> bytes:
        """One complete WebVTT document for *track_id*, extracted on demand.

        The extraction runs in a background ffmpeg; the request waits for it
        (bounded) and raises ``SubtitleNotReady`` so the HTTP layer answers
        503 + Retry-After while the document is still being written. The
        finished file is the cache: a second request — and every request for
        the translated id — reads it instead of starting ffmpeg again.
        """
        resolved = self._resolve_subtitle_track(hash_str, file_index, track_id)
        key = (str(hash_str).lower(), int(file_index),
               int(resolved["ordinal"]), bool(resolved.get("translated")))
        path = self._full_subtitle_path(hash_str, file_index, resolved)
        if _file_ready(path):
            return self._read_subtitle_document(path)

        self._ensure_full_subtitle_worker(hash_str, file_index, resolved)
        deadline = time.monotonic() + max(0.0, SUBTITLE_FULL_WAIT)
        self._coalesce(
            ("subs-full",) + key,
            lambda: _file_ready(path) or key in self._sub_full_err,
            max(0.0, deadline - time.monotonic()),
            abort=lambda: key in self._sub_full_err,
        )
        if _file_ready(path):
            return self._read_subtitle_document(path)
        raise SubtitleNotReady("subtitle still being extracted",
                               SUBTITLE_FULL_RETRY_AFTER)

    @staticmethod
    def _read_subtitle_document(path: str) -> bytes:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            body = fh.read()
        return normalize_vtt_document(body).encode("utf-8")

    def _ensure_full_subtitle_worker(self, hash_str: str, file_index: int,
                                     resolved: dict) -> None:
        """Start the extraction thread unless one is alive for this track."""
        key = (str(hash_str).lower(), int(file_index),
               int(resolved["ordinal"]), bool(resolved.get("translated")))
        with self._lock:
            entry = self._sub_full.get(key)
            if entry is not None:
                thread = entry.get("thread")
                if thread is not None and thread.is_alive():
                    return
            now = time.monotonic()
            failed = self._sub_full_err.get(key)
            if failed is not None and now - failed < HLS_RESTART_BACKOFF[-1]:
                return
            self._sub_full_err.pop(key, None)
            entry = {
                "thread": None,
                "proc": None,
                "path": self._full_subtitle_path(hash_str, file_index, resolved),
                "started": now,
                "last_access": now,
            }
            thread = threading.Thread(
                target=self._run_full_subtitle,
                args=(key, hash_str, int(file_index), dict(resolved), entry),
                name="subtitle-full-%s" % (key,),
                daemon=True,
            )
            entry["thread"] = thread
            self._sub_full[key] = entry
            thread.start()

    def _run_full_subtitle(self, key: tuple, hash_str: str, file_index: int,
                           resolved: dict, entry: dict) -> None:
        raw_path = entry["path"] + ".part"
        try:
            os.makedirs(os.path.dirname(entry["path"]), exist_ok=True)
            if resolved.get("translated"):
                body = self._translated_source_document(hash_str, file_index, resolved)
            else:
                # Serialised: a sequence of track switches queues here instead
                # of running one ffmpeg per track over the same server.
                with self._extract_slots:
                    proc = self._extract_full_vtt(hash_str, file_index,
                                                  resolved["index"], raw_path)
                    with self._lock:
                        entry["proc"] = proc
                    returncode = proc.wait()
                    with self._lock:
                        entry["proc"] = None
                        entry["last_access"] = time.monotonic()
                if returncode != 0:
                    raise RuntimeError("ffmpeg exited with %s" % returncode)
                if not _file_ready(raw_path):
                    raise RuntimeError("ffmpeg produced an empty document")
                with open(raw_path, "r", encoding="utf-8", errors="replace") as fh:
                    body = fh.read()

            translator = self._translator
            translating = bool(resolved.get("translated"))
            if translating and translator is None:
                raise RuntimeError("translator unavailable")
            # Whole-document translation is strict and never cached when it
            # changed nothing: a translator hiccup used to bake English into
            # this file, which is then served (and read back) forever. When the
            # translator accepts yield_hook, the document yields to live
            # fragments before each batch; legacy stubs without it keep working.
            if translating:
                kwargs = {"strict": True}
                if _accepts_keyword(translator.translate_vtt, "yield_hook"):
                    kwargs["yield_hook"] = self._document_yield_hook()
                translated_body = translator.translate_vtt(body, **kwargs)
                document = normalize_vtt_document(translated_body)
            else:
                document = normalize_vtt_document(body)
            if translating and document == normalize_vtt_document(body):
                raise RuntimeError("translation produced the original text")
            with open(raw_path, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(document)
            os.replace(raw_path, entry["path"])
            with self._lock:
                self._sub_full_err.pop(key, None)
                entry["last_access"] = time.monotonic()
            log.info("subtitle document ready for %s/%s track %s%s",
                     hash_str, file_index, resolved.get("ordinal"),
                     " (pt-BR)" if resolved.get("translated") else "")
        except Exception as exc:  # noqa: BLE001 - a track failure must not break playback
            try:
                os.remove(raw_path)
            except OSError:
                pass
            with self._lock:
                self._sub_full_err[key] = time.monotonic()
                entry["proc"] = None
                entry["last_access"] = time.monotonic()
            log.warning("subtitle document failed for %s/%s track %s: %s",
                        hash_str, file_index, resolved.get("ordinal"), exc)

    def _translated_source_document(self, hash_str: str, file_index: int,
                                    resolved: dict) -> str:
        """Full document of the default track, extracting it first if needed."""
        if self._translator is None or not self._translator.available():
            raise RuntimeError("translator unavailable")
        # The document pass yields to live fragments before starting work too.
        self._document_yield_hook()()
        source_ordinal = resolved.get("source_ordinal")
        if source_ordinal is None:
            raise RuntimeError("translation source track unknown")
        source = {
            "ordinal": int(source_ordinal),
            "translated": False,
            "index": resolved["index"],
            "source_ordinal": int(source_ordinal),
        }
        path = self._full_subtitle_path(hash_str, file_index, source)
        if not _file_ready(path):
            self._ensure_full_subtitle_worker(hash_str, file_index, source)
            deadline = time.monotonic() + max(60.0, float(self.stream_timeout))
            source_err = (str(hash_str).lower(), int(file_index), int(source_ordinal), False)
            while not _file_ready(path):
                if source_err in self._sub_full_err:
                    raise RuntimeError("source document failed")
                if time.monotonic() >= deadline:
                    raise RuntimeError("timed out waiting for the source document")
                time.sleep(0.5)
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read()

    def _extract_full_vtt(self, hash_str: str, file_index: int,
                          stream_index: int, path: str) -> "subprocess.Popen":
        """Extract one whole subtitle stream into a WebVTT file (background)."""
        os.makedirs(os.path.dirname(path), exist_ok=True)
        try:
            os.remove(path)
        except OSError:
            pass
        cmd = [
            ffmpeg_bin(),
            "-hide_banner",
            "-loglevel", "error",
            "-nostdin",
            "-y",
            "-i", self._subtitle_source(hash_str, file_index),
            "-map", "0:%d" % int(stream_index),
            "-c:s", "webvtt",
            "-f", "webvtt",
            path,
        ]
        log_path = os.path.join(os.path.dirname(path), "extract.log")
        log_fh = open(log_path, "ab", buffering=0)
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=log_fh,
                cwd=os.path.dirname(path),
                start_new_session=True,
                close_fds=True,
            )
        finally:
            log_fh.close()
        log.debug("extracting subtitle stream %s of %s/%s (pid %s)",
                  stream_index, hash_str, file_index, proc.pid)
        return proc


    def master_playlist(self, hash_str: str, file_index: int) -> str:
        """Synthetic HLS master playlist declaring the subtitle track.

        ffmpeg 7.1 does not emit ``EXT-X-MEDIA TYPE=SUBTITLES`` itself, so the
        app serves this text instead. No process is started and no file is
        written here: the HTTP layer serves the returned string.
        """
        sub = self._sub_plan(hash_str, file_index)
        lines = ["#EXTM3U", "#EXT-X-VERSION:7"]
        if sub is not None:
            name = str(sub["name"] or "").replace('"', "")
            if sub.get("translate"):
                # Original track plus the pt-BR rendition translated on the fly
                # (same segments, different URIs). hls.js lists both.
                source = str(sub["title"] or "").strip() \
                    or SUB_LANG_NAMES.get((sub["lang"] or "").lower(), "") \
                    or (sub["lang"] or "Original").upper()
                source = source.replace('"', "")
                lines.append(
                    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="%s",'
                    'LANGUAGE="%s",DEFAULT=NO,AUTOSELECT=YES,FORCED=NO,'
                    'URI="index_vtt.m3u8"' % (source, sub["lang"] or "en")
                )
                lines.append(
                    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="%s",'
                    'LANGUAGE="pt-BR",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,'
                    'URI="%s"' % (name, TRANSLATED_PLAYLIST)
                )
            else:
                lang = sub["lang"] or "pt"
                lines.append(
                    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="%s",'
                    'LANGUAGE="%s",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,'
                    'URI="index_vtt.m3u8"' % (name, lang)
                )
            lines.append('#EXT-X-STREAM-INF:BANDWIDTH=8000000,SUBTITLES="subs"')
        else:
            lines.append("#EXT-X-STREAM-INF:BANDWIDTH=8000000")
        lines.append("index.m3u8")
        return "\n".join(lines) + "\n"

    def _translation_active(self, hash_str: str, file_index: int) -> bool:
        """True only when the chosen track is being translated on the fly."""
        sub = self._sub_plan(hash_str, file_index)
        return bool(sub and sub.get("translate"))

    def subtitle_playlist(self, hash_str: str, file_index: int,
                          translated: bool = True) -> str:
        """Playlist over the segmented track, optionally rewritten to pt-BR.

        The URIs are built from the segmenter's own csv list, so the playlist
        is available as soon as the first segment lands and keeps growing
        while the rest of the track is converted.
        """
        sub = self._sub_plan(hash_str, file_index)
        if sub is None or (translated and not sub.get("translate")):
            raise FileNotFoundError(TRANSLATED_PLAYLIST)
        self.ensure_subtitles(hash_str, file_index)
        rows = self._read_segment_list(self._segment_list_path(hash_str, file_index))
        if not rows:
            # The segmenter has not written its first segment yet. A 404 is
            # fatal for hls.js; an empty EVENT playlist is not, and the player
            # picks the cues up on its next reload.
            return EMPTY_SUBTITLE_PLAYLIST
        longest = max(end - start for _, start, end in rows)
        lines = [
            "#EXTM3U",
            "#EXT-X-VERSION:3",
            "#EXT-X-TARGETDURATION:%d" % max(int(SUBTITLE_SEGMENT_TIME),
                                             int(math.ceil(longest))),
            "#EXT-X-MEDIA-SEQUENCE:0",
            "#EXT-X-PLAYLIST-TYPE:EVENT",
        ]
        for name, start, end in rows:
            uri = name[:-len(".vtt")] + (TRANSLATED_SUFFIX if translated else ".vtt")
            lines.append("#EXTINF:%.6f," % (end - start))
            lines.append(uri)
        if self._subtitles_complete(hash_str, file_index,
                                    float(sub.get("duration") or 0)):
            lines.append("#EXT-X-ENDLIST")
        return "\n".join(lines) + "\n"

    def _segment_list_path(self, hash_str: str, file_index: int) -> str:
        return os.path.join(self._hls_out_dir(hash_str, file_index), SUBTITLE_SEGMENT_LIST)

    @staticmethod
    def _read_segment_list(path: str) -> list[tuple[str, float, float]]:
        """Parse ffmpeg's csv segment list into ``(name, start, end)`` rows."""
        rows: list[tuple[str, float, float]] = []
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    parts = line.strip().split(",")
                    if len(parts) < 3:
                        continue
                    name = os.path.basename(parts[0])
                    if not name.endswith(".vtt"):
                        continue
                    try:
                        start = float(parts[1])
                        end = float(parts[2])
                    except ValueError:
                        continue
                    if end <= start:
                        continue
                    rows.append((name, start, end))
        except OSError:
            return []
        return rows

    def _subtitles_complete(self, hash_str: str, file_index: int, duration: float) -> bool:
        """True when the segmenter has nothing left to produce for this track.

        Two references decide it. The ``SUBTITLE_DONE`` marker is authoritative:
        a segmenter that exited with return code 0 read the whole track, so its
        last cue may legitimately sit seconds before the end of the video (a
        silent tail is normal) and no restart is needed. Without the marker the
        only reference is the duration comparison: the end of the last cue in
        the segment list must reach the video duration, 1 s of slack allowed.
        """
        out_dir = self._hls_out_dir(hash_str, file_index)
        rows = self._read_segment_list(os.path.join(out_dir, SUBTITLE_SEGMENT_LIST))
        if rows and os.path.exists(os.path.join(out_dir, SUBTITLE_DONE)):
            return True
        if duration <= 0:
            return False
        if not rows:
            return False
        return rows[-1][2] >= duration - 1.0

    def ensure_subtitles(self, hash_str: str, file_index: int) -> str | None:
        """Start (or reuse) the subtitle-only ffmpeg and return its segment list.

        ffmpeg's hls muxer cannot emit a subtitle rendition without an audio or
        video stream, and the video remuxer exits as soon as it has covered the
        file — always the case for a fully downloaded torrent. Subtitles are
        therefore segmented by a dedicated, cheap, text-only process that does
        not depend on playback.
        """
        sub = self._sub_plan(hash_str, file_index)
        if sub is None:
            return None
        key = (str(hash_str).lower(), int(file_index))
        out_dir = self._hls_out_dir(hash_str, file_index)
        list_path = os.path.join(out_dir, SUBTITLE_SEGMENT_LIST)
        now = time.monotonic()
        with self._lock:
            self._ensure_reaper_locked()
            entry = self._vtt.get(key)
            if entry is not None:
                entry.last_access = now
                if entry.proc is not None and entry.proc.poll() is None:
                    self._kill_other_sessions_locked(key)
                    return entry.list_path
                if entry.proc is not None and entry.proc.poll() is not None \
                        and entry.proc.returncode == 0:
                    # A clean exit means the whole track was segmented; the last
                    # cue may still sit seconds before the end of the video, so
                    # the duration check must not restart it and wipe the cues.
                    self._mark_subtitles_done(os.path.dirname(entry.list_path))
                if now < entry.next_try:
                    self._kill_other_sessions_locked(key)
                    return entry.list_path
            if self._subtitles_complete(hash_str, file_index,
                                        float(sub.get("duration") or 0)):
                # No-spawn return, same rule as the video remuxer: asking for
                # this episode's subtitles drops the previous session too.
                self._kill_other_sessions_locked(key)
                return list_path
            restarts = (entry.restarts + 1) if entry is not None else 1
            backoff = HLS_RESTART_BACKOFF[max(0, min(restarts - 1, len(HLS_RESTART_BACKOFF) - 1))]
            # Same one-live-session rule as the video remuxer: this episode's
            # segmenter supersedes every other session's ffmpeg.
            self._kill_other_sessions_locked(key)
            fresh = self._spawn_subtitles_locked(hash_str, file_index, out_dir, sub, restarts)
            fresh.next_try = now + backoff
            self._vtt[key] = fresh
            return fresh.list_path

    def _clear_subtitles_locked(self, out_dir: str) -> None:
        """Drop segments from an interrupted run so numbering starts clean."""
        try:
            names = os.listdir(out_dir)
        except OSError:
            return
        for name in names:
            if not (name.endswith(".vtt") or name == SUBTITLE_SEGMENT_LIST
                    or name == SUBTITLE_DONE):
                continue
            try:
                os.remove(os.path.join(out_dir, name))
            except OSError as exc:
                log.debug("hls subtitle discard %s: %s", name, exc)

    @staticmethod
    def _mark_subtitles_done(out_dir: str) -> None:
        """Record that the segmenter read the whole track (survives a restart)."""
        try:
            with open(os.path.join(out_dir, SUBTITLE_DONE), "w", encoding="utf-8"):
                pass
        except OSError as exc:
            log.debug("hls subtitle done marker: %s", exc)

    def _spawn_subtitles_locked(self, hash_str: str, file_index: int, out_dir: str,
                                sub: dict, restarts: int) -> _SubProc:
        os.makedirs(out_dir, exist_ok=True)
        self._clear_subtitles_locked(out_dir)
        list_path = os.path.join(out_dir, SUBTITLE_SEGMENT_LIST)
        # Cue timestamps stay absolute (no -reset_timestamps): hls.js positions
        # WebVTT cues on the media timeline, so each fragment carries its own
        # real timecodes while the playlist only supplies the fragment grid.
        cmd = [
            ffmpeg_bin(),
            "-hide_banner",
            "-loglevel", "warning",
            "-nostdin",
            "-i", self._subtitle_source(hash_str, file_index),
            "-map", "0:%d" % sub["index"],
            "-c:s", "webvtt",
            "-f", "segment",
            "-segment_time", "%d" % SUBTITLE_SEGMENT_TIME,
            "-segment_format", "webvtt",
            "-segment_list", list_path,
            "-segment_list_type", "csv",
            "-segment_list_flags", "+live",
            os.path.join(out_dir, SUBTITLE_SEGMENT_PATTERN),
        ]
        log_path = os.path.join(out_dir, SUBTITLE_LOG)
        log_fh = open(log_path, "ab", buffering=0)
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=log_fh,
                cwd=out_dir,
                start_new_session=True,
                close_fds=True,
            )
        finally:
            log_fh.close()
        log.info("started subtitle ffmpeg pid %s for %s/%s (track %s)",
                 proc.pid, hash_str, file_index, sub["index"])
        return _SubProc(proc, list_path, restarts=restarts)

    def _store_translated(self, key: tuple, data: bytes) -> None:
        if len(self._translated) >= 512:
            self._translated.clear()
        self._translated[key] = data

    def translated_vtt(self, hash_str: str, file_index: int, name: str) -> bytes:
        """Serve one ffmpeg VTT segment translated to pt-BR (cached per version).

        A source already in pt-BR (detected from the cue text before calling the
        translator) or a translation that normalises equal to its source (lyrics,
        proper nouns, interjections) is non-translatable: the source body is
        served with HTTP 200 and cached by (path, mtime_ns, size), with no new
        translator request and no refusal log. A translation gets at most two
        attempts; a real translator failure still raises ``FileNotFoundError``
        (the route answers 503, which the player retries) and caches nothing.
        """
        if self._translator is None or not self._translation_active(hash_str, file_index):
            raise FileNotFoundError(name)
        clean = os.path.basename(str(name or ""))
        if not clean.endswith(TRANSLATED_SUFFIX):
            raise FileNotFoundError(name)
        with self.fragment_request():
            source = clean[:-len(TRANSLATED_SUFFIX)] + ".vtt"
            path = self.hls_file(hash_str, file_index, source)
            stat = os.stat(path)
            key = (path, stat.st_mtime_ns, stat.st_size)
            cached = self._translated.get(key)
            if cached is not None:
                return cached
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                body = fh.read()
            original = normalize_vtt_document(body)
            if is_portuguese_vtt(body):
                data = body.encode("utf-8")
                self._store_translated(key, data)
                return data
            unchanged = False
            for _ in range(2):
                try:
                    answer = self._translator.translate_vtt(body, strict=True)
                except Exception as exc:  # noqa: BLE001 - a failure, never the source
                    log.warning("translated fragment %s failed: %s", clean, exc)
                    continue
                if normalize_vtt_document(answer) == original:
                    unchanged = True
                    continue
                data = answer.encode("utf-8")
                self._store_translated(key, data)
                return data
            if unchanged:
                # Successful translation came back as the source: non-translatable
                # content (lyric, name, interjection), not a transient failure.
                data = body.encode("utf-8")
                self._store_translated(key, data)
                return data
            raise FileNotFoundError(name)

    def _spawn_locked(self, hash_str: str, file_index: int, out_dir: str,
                      restarts: int, complete: bool = False,
                      start_segment: int = 0, run_index: int = 0) -> _HlsProc:
        os.makedirs(out_dir, exist_ok=True)
        if run_index > 0:
            playlist_name = "run-%d.m3u8" % run_index
            init_name = "init-%d.mp4" % run_index
        else:
            playlist_name = "index.m3u8"
            init_name = "init.mp4"
        playlist = os.path.join(out_dir, playlist_name)
        log_path = os.path.join(out_dir, "ffmpeg.log")
        # Video is stream-copied when the browser can decode the source (H.264
        # 8-bit 4:2:0, VP8/VP9, AV1), and otherwise re-encoded to H.264 8-bit:
        # an HEVC/Hi10P remux would load a playlist but stay black in Chrome.
        # Audio is always transcoded to AAC stereo because browser MSE rejects
        # MP3/AC3/DTS inside fragmented MP4, which would leave the player stuck
        # on the first segment.
        plan = self._video_plan(hash_str, file_index)
        if plan == "transcode":
            video_args = [
                "-c:v", "libx264",
                "-preset", TRANSCODE_PRESET,
                "-crf", TRANSCODE_CRF,
                "-pix_fmt", "yuv420p",
                "-profile:v", "high",
                # No -level: libx264 derives a level from the resolution and
                # bitrate. Pinning High@L5.1 on 1080p advertises more than TVs
                # guarantee (High@L4.2 up to 1080p) and pushes such a device
                # into a slow seek path. Deriving it keeps 1080p inside 4.2 and
                # still raises the level by itself if a 4K source ever shows up.
                # Keyframes every 4 s line up with -hls_time 4, keeping segments
                # at 4 s and independently seekable.
                "-force_key_frames", "expr:gte(t,n_forced*4)",
            ]
        else:
            video_args = ["-c:v", "copy"]
        # Transcoding is paced to realtime with -re so a single viewer cannot
        # saturate the host. A file that is already 100% downloaded has nothing
        # to wait for: pacing it only means the viewer can never reach a point
        # the transcoder has not reached yet (measured: a 25-minute episode
        # capped at 15:54 because ffmpeg was still 9 minutes behind).
        input_args = ["-re"] if (plan == "transcode" and not complete) else []
        if start_segment > 0:
            input_args = ["-ss", str(start_segment * HLS_SEGMENT_SECONDS)] + input_args
        # Subtitles never ride this process: ffmpeg's hls muxer only emits a
        # subtitle rendition next to an A/V stream, and this remuxer exits as
        # soon as the file is covered. ``ensure_subtitles`` owns index_vtt.m3u8.
        cmd = [
            ffmpeg_bin(),
            "-hide_banner",
            "-loglevel", "warning",
            "-nostdin",
            *input_args,
            "-i", self.source_input(hash_str, file_index),
            "-map", "0:v:0",
            "-map", "0:a:0?",
            *video_args,
            "-c:a", "aac",
            "-ac", "2",
            "-b:a", "160k",
            "-f", "hls",
            "-hls_time", str(HLS_SEGMENT_SECONDS),
            "-hls_playlist_type", "event",
            "-hls_list_size", "0",
            "-hls_segment_type", "fmp4",
            "-hls_fmp4_init_filename", init_name,
            "-start_number", str(start_segment),
            "-hls_segment_filename", os.path.join(out_dir, "seg%05d.m4s"),
            playlist,
        ]
        self._warn_slow_mp4_start(hash_str, file_index)
        # Baseline for the stuck watchdog: how much of the file was already on
        # disk when this remuxer started. A later increase means it is being
        # fed by the reader and must not be killed for a missing playlist.
        started_bytes = 0
        try:
            torrent = self._torrent(hash_str)
            started_bytes = int(self._file_entry(torrent, file_index).get("bytesCompleted") or 0)
            if started_bytes < 0:
                started_bytes = 0
        except Exception as exc:  # noqa: BLE001 - bookkeeping only, never fail a spawn
            log.debug("bytesCompleted probe for %s/%s: %s", hash_str, file_index, exc)
            started_bytes = 0
        log_fh = open(log_path, "ab", buffering=0)
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=log_fh,
                cwd=out_dir,
                start_new_session=True,
                close_fds=True,
            )
        finally:
            log_fh.close()
        log.info("started ffmpeg pid %s for %s/%s", proc.pid, hash_str, file_index)
        run = {
            "start": start_segment,
            "playlist": playlist,
            "init": init_name,
            "generation": run_index,
        }
        return _HlsProc(proc, out_dir, playlist, restarts=restarts,
                        started_bytes=started_bytes, run_start=start_segment,
                        init_name=init_name, runs=[run],
                        frontier=(start_segment - 1 if start_segment > 0 else 0))

    def _is_complete(self, hash_str: str, file_index: int) -> bool:
        try:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
        except Exception as exc:  # noqa: BLE001 - a flaky RPC must not fail the request
            log.debug("completeness probe failed for %s/%s: %s", hash_str, file_index, exc)
            return False
        file_len = entry["length"]
        try:
            done = int(entry.get("bytesCompleted") or 0)
        except (TypeError, ValueError):
            done = 0
        return file_len > 0 and done >= file_len

    def _discard_output_locked(self, hash_str: str, file_index: int, out_dir: str) -> None:
        """Delete a remuxer's leftover output, keeping ``ffmpeg.log``.

        Only called while no live process is registered for the key: the
        playlist and its segments belong to a run that produced nothing usable,
        and a fresh ffmpeg must not append to stale output.
        """
        try:
            names = os.listdir(out_dir)
        except OSError as exc:
            log.debug("hls discard %s/%s: %s", hash_str, file_index, exc)
            return
        for name in names:
            # SUBTITLE_DONE is the subtitle segmenter's clean-exit marker,
            # not the remuxer's to delete.
            if name in ("ffmpeg.log", SUBTITLE_LOG, SUBTITLE_SEGMENT_LIST,
                        SUBTITLE_DONE):
                continue
            if name.endswith(".vtt"):
                # Owned by the subtitle segmenter, not by the video remuxer.
                continue
            path = os.path.join(out_dir, name)
            try:
                if os.path.isfile(path):
                    os.remove(path)
            except OSError as exc:
                log.debug("hls discard %s: %s", path, exc)
        log.info("hls: discarded unusable output for %s/%s", hash_str, file_index)

    def warm_hls(self, hash_str: str, file_index: int) -> bool:
        """Start the remux in the background, off the request path.

        Called from the metadata routes a page asks for when an episode is
        opened (subtitle info/list, markers), so the HEVC -> H.264 conversion
        is already running by the time the first `master.m3u8` arrives — the
        wait used to land on the first frame. Returns ``True`` only when this
        call actually started a warm-up thread: a live remuxer, an earlier
        warm-up and a burst of duplicate requests all answer ``False``. A
        missing/incomplete file and absent metadata are silent, because
        ``ensure_hls`` already answers them without raising.
        """
        if not HLS_WARM:
            return False
        key = (str(hash_str).lower(), int(file_index))
        with self._lock:
            self._ensure_reaper_locked()
            entry = self._hls.get(key)
            if entry is not None and entry.proc is not None:
                if entry.proc.poll() is None:
                    self._warm_done.add(key)   # already converting
                    return False
                self._warm_done.discard(key)   # it died: allow a new warm-up
            if key in self._warm_done or key in self._warming:
                return False
            self._warming.add(key)
        log.info("hls: warming %s/%s", hash_str, file_index)
        threading.Thread(
            target=self._warm_hls_worker,
            args=(hash_str, int(file_index)),
            name="hls-warm-%s-%s" % (key[0], key[1]),
            daemon=True,
        ).start()
        return True

    def _warm_hls_worker(self, hash_str: str, file_index: int) -> None:
        """``ensure_hls`` on its own thread: a warm-up never breaks playback."""
        key = (str(hash_str).lower(), int(file_index))
        try:
            self.ensure_hls(hash_str, file_index)
            with self._lock:
                entry = self._hls.get(key)
                if entry is not None and entry.proc is not None:
                    self._warm_done.add(key)
        except Exception as exc:  # noqa: BLE001 - best effort by contract
            log.debug("hls: warm-up failed for %s/%s: %s", hash_str, file_index, exc)
        finally:
            with self._lock:
                self._warming.discard(key)

    def ensure_hls(self, hash_str: str, file_index: int) -> str:
        adapter = self._state_engine_active()
        if adapter is not None:
            return adapter.ensure_hls(hash_str, file_index)
        return self._ensure_hls_impl(hash_str, file_index)

    def _ensure_hls_impl(self, hash_str: str, file_index: int) -> str:
        """Idempotently start the remuxer and return the playlist path.

        Never gives up permanently while the file is incomplete: a dead
        remuxer is retried with a capped backoff instead of being disabled.
        """
        key = (str(hash_str).lower(), int(file_index))
        out_dir = self._hls_out_dir(hash_str, file_index)
        playlist = os.path.join(out_dir, "index.m3u8")

        # Fast path: a live remuxer for this (hash, index) is already running.
        with self._lock:
            self._ensure_reaper_locked()
            entry = self._hls.get(key)
            if entry is not None:
                entry.last_access = time.monotonic()
                if entry.proc is not None and entry.proc.poll() is None \
                        and not self._stuck_locked(key, entry, hash_str, file_index):
                    # This session is the live one: any other still registered
                    # (its segmenter spawned after this remuxer, say) goes now.
                    self._kill_other_sessions_locked(key)
                    return entry.playlist

        # Metadata may not have arrived yet: never spawn against a guess.
        try:
            torrent = self._torrent(hash_str)
            meta = self._file_entry(torrent, file_index)
        except (KeyError, IndexError):
            log.debug("hls: metadata not available yet for %s/%s", hash_str, file_index)
            with self._lock:
                entry = self._hls.get(key)
                if entry is not None:
                    entry.last_access = time.monotonic()
                    self._kill_other_sessions_locked(key)
                    return entry.playlist
                # No entry and no metadata yet: still an opening of this
                # episode, so the previous session drops here too.
                self._kill_other_sessions_locked(key)
                return playlist

        # Completeness from this snapshot, so no extra RPC is needed.
        file_len = meta["length"]
        try:
            done = int(meta.get("bytesCompleted") or 0)
        except (TypeError, ValueError):
            done = 0
        complete = file_len > 0 and done >= file_len

        # Duração real, medida fora do lock: o ffprobe pode levar segundos e não
        # pode segurar o engine (é ela que diz se um playlist truncado serve).
        expected = self._expected_duration(hash_str, file_index) if complete else 0.0

        now = time.monotonic()
        with self._lock:
            if self._state_engine_worker_cancelled():
                entry = self._hls.get(key)
                return entry.playlist if entry is not None else playlist
            entry = self._hls.get(key)
            target = entry.playlist if entry is not None else playlist
            if entry is not None:
                entry.last_access = now
                if entry.proc is not None and entry.proc.poll() is None \
                        and not self._stuck_locked(key, entry, hash_str, file_index):
                    self._kill_other_sessions_locked(key)
                    return entry.playlist
                # Exited cleanly and left usable output behind: nothing left to do
                # (a playlist that stops short of the file does not count).
                if entry.proc is not None and entry.proc.returncode == 0 \
                        and self._reusable_playlist(hash_str, file_index,
                                                    entry.playlist, complete, expected):
                    self._kill_other_sessions_locked(key)
                    return entry.playlist
            # Complete file with a finished playlist that covers the whole file:
            # reuse it. A truncated one is discarded below and remuxed. Even on
            # this no-spawn path the one-live-session rule holds: reopening a
            # converted episode still drops the previous episode's ffmpeg.
            if complete and self._reusable_playlist(hash_str, file_index, target,
                                                    complete, expected):
                self._kill_other_sessions_locked(key)
                return target
            restarts = (entry.restarts + 1) if entry is not None else 1
            spawn_dir = entry.out_dir if entry is not None else out_dir
            playlist_ok = self._reusable_playlist(hash_str, file_index, target,
                                                  complete, expected)
            if self._state_engine_worker_cancelled():
                return target
            # A playlist no live remuxer owns, without a single usable segment,
            # is the degenerate output of an ffmpeg that could not read the whole
            # input. Drop it so the retry starts clean instead of reusing it,
            # and so the browser never gets it served during the backoff window.
            if not playlist_ok and os.path.isfile(target) \
                    and not (entry is not None and entry.proc is not None
                             and entry.proc.poll() is None):
                self._discard_output_locked(hash_str, file_index, spawn_dir)
            # Retry backoff between spawns.
            if entry is not None and now < entry.next_try:
                self._kill_other_sessions_locked(key)
                return target
            # A usable playlist means a previous run did produce output, so
            # this is not a failure loop: start the backoff over.
            if playlist_ok:
                restarts = 0
            backoff = HLS_RESTART_BACKOFF[max(0, min(restarts - 1, len(HLS_RESTART_BACKOFF) - 1))]
            if entry is not None:
                returncode = entry.proc.returncode if entry.proc is not None else "?"
                log.info(
                    "ffmpeg for %s/%s exited (rc=%s), restart %s",
                    hash_str, file_index, returncode, restarts,
                )
            # One live session at a time: a new episode's transcode drops the
            # previous episode's instead of piling up until the idle timeout.
            self._kill_other_sessions_locked(key)
            if self._state_engine_worker_cancelled():
                return target
            fresh = self._spawn_locked(hash_str, file_index, spawn_dir, restarts,
                                       complete=complete)
            if self._state_engine_worker_cancelled():
                self._kill_locked(fresh)
                return target
            fresh.next_try = now + backoff
            self._hls[key] = fresh
            return fresh.playlist

    def _expected_duration(self, hash_str: str, file_index: int) -> float:
        """Duração real do arquivo, medida uma vez por (hash, índice)."""
        key = (str(hash_str).lower(), int(file_index))
        with self._lock:
            cached = self._durations.get(key)
        if cached is not None:
            return cached
        try:
            path = self.file_path(hash_str, file_index)
            duration, _chapters = self._probe_chapters(path)
        except (KeyError, IndexError, OSError, FileNotFoundError):
            return 0.0
        if duration and duration > 0:
            with self._lock:
                self._durations[key] = duration
        return duration or 0.0

    def _reusable_playlist(self, hash_str: str, file_index: int, playlist: str,
                           complete: bool, expected: float | None = None) -> bool:
        """True when the playlist already on disk may be served as it is.

        Never called while a live remuxer owns *playlist*: that case returns
        early in ``ensure_hls``, and an open playlist is exactly what a running
        conversion produces.

        With the file complete there is no writer left, so a playlist that never
        reached ENDLIST is the leftover of an ffmpeg killed mid-run (a restart,
        an OOM kill): it ends where that process stopped and serving it freezes
        the video there. Such a leftover is garbage: discard it and remux.
        While the torrent is still downloading an open playlist is the expected
        output, so it keeps playing until the rest arrives.
        """
        out_dir = os.path.dirname(playlist)
        disk_runs = self._discover_disk_runs(out_dir)
        multi = len(disk_runs) > 1 or any(
            int(run.get("generation") or 0) > 0 for run in disk_runs)
        if multi:
            timeline = self._compose_timeline(out_dir, disk_runs, frontier=0)
            if not timeline["have_real"]:
                return False
            if not timeline["last_endlist"]:
                return not complete
            if expected is None:
                expected = self._expected_duration(hash_str, file_index)
            if not expected or expected <= 0:
                return True
            return timeline["total"] >= expected - HLS_TRUNCATED_SLACK
        total, endlist, count = _playlist_totals(playlist)
        if count == 0 or total <= 0:
            # Degenerate output (only zero-length segments) is never proof.
            return False
        if not endlist:
            return not complete
        return self._playlist_covers(hash_str, file_index, playlist, expected)

    def _playlist_covers(self, hash_str: str, file_index: int, playlist: str,
                         expected: float | None = None) -> bool:
        """False when a finished playlist stops well before the real end.

        Só um playlist COM ENDLIST pode ser comprovadamente curto: enquanto a
        produção corre, o arquivo cresce e o que existe é o que já saiu.
        """
        total, endlist, count = _playlist_totals(playlist)
        if not endlist or count == 0:
            return True
        if expected is None:
            expected = self._expected_duration(hash_str, file_index)
        if not expected or expected <= 0:
            return True
        return total >= expected - HLS_TRUNCATED_SLACK

    @staticmethod
    def _validate_seek_seconds(seconds) -> float:
        if isinstance(seconds, bool) or not isinstance(seconds, (int, float)):
            raise ValueError("invalid seconds: %r" % (seconds,))
        value = float(seconds)
        if not math.isfinite(value) or value < 0:
            raise ValueError("invalid seconds: %r" % (seconds,))
        return value

    def hls_seek_demand(self, hash_str: str, file_index: int, seconds) -> bool:
        """Record the viewer's seek target as segment demand for the throttle.

        A seek beyond the produced prefix clamps in hls.js and produces no
        segment request, so the throttle would stay paused forever. The player
        sends the absolute target here instead and the single owner
        ``_update_throttle_locked`` decides whether to resume the remuxer.
        Returns True when a live session was updated, False when there is none.
        """
        adapter = self._state_engine_active()
        if adapter is not None:
            return adapter.hls_seek_demand(hash_str, file_index, seconds)
        return self._hls_seek_demand_impl(hash_str, file_index, seconds)

    def _hls_seek_demand_impl(self, hash_str: str, file_index: int,
                              seconds) -> bool:
        value = self._validate_seek_seconds(seconds)
        target = int(value // HLS_SEGMENT_SECONDS)
        key = (str(hash_str).lower(), int(file_index))
        if self._state_engine_worker_cancelled():
            return False
        with self._lock:
            entry = self._hls.get(key)
        if entry is None:
            # No in-memory session (e.g. process restarted but HLS files remain on
            # disk). Rebuild from disk so a seek can restart/remux without wiping
            # existing segments; only fall back to ensure_hls when there is no disk state.
            out_dir = self._hls_out_dir(hash_str, file_index)
            try:
                disk_runs = self._discover_disk_runs(out_dir)
            except Exception:
                disk_runs = []
            if disk_runs:
                if self._state_engine_worker_cancelled():
                    return False
                last = disk_runs[-1]
                rebuilt = _HlsProc(None, out_dir, str(last.get("playlist") or os.path.join(out_dir, "index.m3u8")),
                                   restarts=0, started_bytes=0, run_start=int(last.get("start") or 0),
                                   runs=disk_runs, frontier=self._max_real_segment(out_dir),
                                   init_name=str(last.get("init") or "init.mp4"))
                rebuilt.proc = None
                with self._lock:
                    if self._state_engine_worker_cancelled():
                        return False
                    entry = self._hls.setdefault(key, rebuilt)
            else:
                try:
                    self.ensure_hls(hash_str, file_index)
                except Exception as exc:  # noqa: BLE001 - demand must not break playback
                    log.debug("hls seek demand bootstrap for %s/%s: %s", *key, exc)
                if self._state_engine_worker_cancelled():
                    return False
                with self._lock:
                    entry = self._hls.get(key)
            if entry is None:
                return False
        sync_entry = None
        result = False
        with self._lock:
            entry = self._hls.get(key)
            if entry is None:
                return False
            entry.last_access = time.monotonic()
            proc = entry.proc
            alive = False
            if proc is not None:
                try:
                    alive = proc.poll() is None
                except Exception as exc:  # noqa: BLE001 - bookkeeping only
                    log.debug("hls seek demand poll for %s/%s: %s", *key, exc)
                    alive = False
            # 2. The target segment is already on disk: just update demand and
            # let the throttle re-evaluate; never restart for a ready segment.
            ready_path = os.path.join(entry.out_dir, "seg%05d.m4s" % target)
            if _file_ready(ready_path):
                entry.requested_segment = target
                self._update_throttle_locked(key, entry)
                sync_entry = entry
                result = alive
            elif not alive:
                # A dead (or absent) process cannot produce the missing target:
                # restart ffmpeg at the target, preserving runs/segments/frontier.
                # Under the adapter this whole method runs inside the seek
                # worker; the restart stays in this single owner.
                result = self._restart_at_locked(
                    key, entry, hash_str, file_index, target, value)
            else:
                # 3. The current run covers the target (small forward seek, or
                # the repeated demand while the new run has not produced yet).
                produced = self._current_run_produced(entry)
                run_next = entry.run_start + produced
                if entry.run_start <= target <= run_next + HLS_RESTART_AHEAD:
                    entry.requested_segment = target
                    self._update_throttle_locked(key, entry)
                    sync_entry = entry
                    result = True
                else:
                    # 4. Far ahead or a gap behind: restart ffmpeg at target.
                    result = self._restart_at_locked(
                        key, entry, hash_str, file_index, target, value)
        if sync_entry is not None:
            self._sync_state_engine_throttle(key, sync_entry)
        return result

    def hls_path(self, hash_str: str, file_index: int, name: str) -> str:
        """Absolute path an HLS artefact would have; FileNotFoundError if unusable.

        Touches the session's ``last_access`` so a request for a fragment that
        does not exist yet is still an active viewer, not an idle one.
        """
        clean = str(name or "")
        if not clean or clean != os.path.basename(clean) or clean in (".", ".."):
            raise FileNotFoundError(name)
        key = (str(hash_str).lower(), int(file_index))
        sync_entry = None
        with self._lock:
            entry = self._hls.get(key)
            if entry is not None:
                entry.last_access = time.monotonic()
                out_dir = entry.out_dir
                # A fragment request is the client's demand signal for the
                # throttle: record the highest segment asked for and let the
                # single owner resume a frozen remuxer right away when that
                # segment is not produced yet (or the lead got small).
                match = _SEGMENT_NAME_RE.match(clean)
                if match:
                    entry.requested_segment = max(entry.requested_segment,
                                                  int(match.group(1)))
                self._update_throttle_locked(key, entry)
                sync_entry = entry
            else:
                out_dir = self._hls_out_dir(hash_str, file_index)
        if sync_entry is not None:
            self._sync_state_engine_throttle(key, sync_entry)
        return os.path.join(out_dir, clean)

    def hls_file(self, hash_str: str, file_index: int, name: str) -> str:
        """Absolute path of a produced playlist/segment; FileNotFoundError if absent."""
        path = self.hls_path(hash_str, file_index, name)
        if not os.path.isfile(path):
            raise FileNotFoundError(path)
        return path

    def _remuxer_gone(self, hash_str: str, file_index: int) -> bool:
        """True when nothing is producing this file (so waiting is pointless)."""
        key = (str(hash_str).lower(), int(file_index))
        with self._lock:
            entry = self._hls.get(key)
            if entry is None:
                return True
            proc = entry.proc
        return proc is None or proc.poll() is not None


    def _path_probe(self, path: str, hash_str: str, file_index: int):
        """A probe closure: has ffmpeg written this file yet (non-empty)?"""
        def probe() -> bool:
            if _file_ready(path):
                return True
            # Keep the reaper from killing a session a viewer is waiting on.
            key = (str(hash_str).lower(), int(file_index))
            with self._lock:
                entry = self._hls.get(key)
                if entry is not None:
                    entry.last_access = time.monotonic()
            return False
        return probe

    def hls_ready_file(self, hash_str: str, file_index: int, name: str,
                       timeout: float | None = None, wait: bool = True) -> str:
        adapter = self._state_engine_active()
        if adapter is not None:
            return adapter.hls_ready_file(
                hash_str, file_index, name, timeout=timeout, wait=wait
            )
        return self._hls_ready_file_impl(
            hash_str, file_index, name, timeout=timeout, wait=wait
        )

    def _hls_ready_file_impl(self, hash_str: str, file_index: int, name: str,
                             timeout: float | None = None, wait: bool = True) -> str:
        """Path of a produced HLS artefact, waiting (bounded) for ffmpeg.

        A fragment that hls.js asks for before ffmpeg has written it must not
        answer with a hard error: hls.js treats a fragment error as fatal. The
        request therefore waits up to *timeout* (``SEGMENT_WAIT_TIMEOUT`` by
        default) for the file to land, while the leader of the wait nudges
        Transmission towards the bytes the remuxer reads next. ffmpeg itself is
        never restarted from here — the running session keeps producing, and
        nothing is recorded as broken when a wait expires. Raises
        FileNotFoundError at the deadline so the caller answers 503.
        """
        path = self.hls_path(hash_str, file_index, name)
        if _file_ready(path):
            return path
        if not wait:
            raise FileNotFoundError(path)
        timeout = SEGMENT_WAIT_TIMEOUT if timeout is None else float(timeout)
        key = ("hls", str(hash_str).lower(), int(file_index), os.path.basename(path))
        ok = self._coalesce(
            key,
            self._path_probe(path, hash_str, file_index),
            timeout,
            on_lead=lambda: self._nudge_for_hls(hash_str, file_index),
            abort=lambda: self._remuxer_gone(hash_str, file_index),
        )
        if ok or _file_ready(path):
            return path
        raise FileNotFoundError(path)

    @staticmethod
    def _filter_playlist(raw: str, out_dir: str) -> str:
        """Keep only the playlist entries whose files are actually on disk.

        ffmpeg rewrites the EVENT playlist in place as it produces fragments, so
        a reader can catch it mid-write, and an advertised fragment that never
        arrives is what makes hls.js stall forever on a segment that does not
        exist. Only ``#EXTINF``/URI pairs whose file exists and is non-empty are
        emitted, and the list is truncated at the first gap instead of skipping
        it: an EVENT playlist must stay a growing prefix, otherwise the player
        gets a hole in the timeline. A truncated playlist is also served without
        ``#EXT-X-ENDLIST``, because it is not finished yet. Anything read before
        ffmpeg wrote ``#EXT-X-TARGETDURATION`` (a torn write) is not a playlist
        at all, so the legal empty one is served instead.
        """
        lines = [line.strip() for line in raw.splitlines() if line.strip()]
        if not any(line.startswith("#EXT-X-TARGETDURATION:") for line in lines):
            return EMPTY_VIDEO_PLAYLIST

        kept: list[str] = []
        pending: str | None = None
        have_segment = False
        truncated = False
        endlist = False
        for text in lines:
            if text.startswith("#EXTINF:"):
                pending = text
                continue
            if text.startswith("#EXT-X-MAP:"):
                match = _ATTR_URI_RE.search(text)
                uri = os.path.basename(match.group(1)) if match else ""
                if not uri or not _file_ready(os.path.join(out_dir, uri)):
                    # Without the init segment no fragment is playable.
                    return EMPTY_VIDEO_PLAYLIST
                kept.append(text)
                continue
            if text.startswith("#EXT-X-ENDLIST"):
                endlist = True
                continue
            if text.startswith("#"):
                kept.append(text)
                continue
            # A URI line closes the pending #EXTINF; drop both if it is absent.
            if pending is None or truncated:
                pending = None
                continue
            name = os.path.basename(text)
            if name and _file_ready(os.path.join(out_dir, name)):
                kept.append(pending)
                kept.append(name)
                have_segment = True
            else:
                truncated = True
            pending = None

        if not kept or kept[0] != "#EXTM3U":
            return EMPTY_VIDEO_PLAYLIST
        if endlist and have_segment and not truncated:
            kept.append("#EXT-X-ENDLIST")
        return "\n".join(kept) + "\n"

    def _wait_for_file_head(self, hash_str: str, file_index: int,
                            timeout: float) -> bool:
        """Wait (bounded) for the head of the file, which ffmpeg must read first.

        The head is the only byte range whose position in the source is known
        exactly, and nothing can be muxed before the container header and the
        first keyframes are on disk. ``SEGMENT_HEAD_BYTES`` keeps the window
        about a megabyte, so this stage is a no-op in the normal case (one RPC,
        no sleep) and never eats a meaningful part of the request's budget.
        Returns True when those pieces are on disk.
        """
        try:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
            file_len = int(entry.get("length") or 0)
        except Exception as exc:  # noqa: BLE001 - metadata may not be there yet
            log.debug("read window probe for %s/%s: %s", hash_str, file_index, exc)
            return False
        length = SEGMENT_HEAD_BYTES
        if file_len > 0:
            length = max(1, min(SEGMENT_HEAD_BYTES, file_len))
        return self.wait_for_range(hash_str, file_index, 0, length, timeout=timeout)

    def served_playlist(self, hash_str: str, file_index: int,
                        timeout: float | None = None) -> str:
        """The video EVENT playlist, filtered to segments present on disk.

        Waits (bounded) for the playlist to be created when ffmpeg is still in
        a slow start, then serves the filtered text. A missing playlist at the
        deadline raises FileNotFoundError (the caller answers 503); a playlist
        that exists but lists nothing usable is served as a legal empty EVENT
        playlist, so hls.js keeps reloading instead of failing the level.
        """
        path = self.hls_path(hash_str, file_index, "index.m3u8")
        out_dir = os.path.dirname(path)
        key = (str(hash_str).lower(), int(file_index))

        with self._lock:
            entry = self._hls.get(key)
        disk_runs = self._discover_disk_runs(out_dir)
        has_run_files = any(int(run.get("generation") or 0) > 0
                            for run in disk_runs)
        entry_playlist = str(entry.playlist or "") if entry is not None else ""
        entry_run_playlist = bool(entry_playlist) and bool(
            _RUN_PLAYLIST_RE.match(os.path.basename(entry_playlist)))
        restart = has_run_files or (
            entry is not None and (
                len(entry.runs) > 1 or entry.run_start > 0
                or (entry_run_playlist and os.path.isfile(entry_playlist))))

        if restart:
            # Wait only for a run playlist (the current one or any run-N), not
            # for index.m3u8: run 0 may have died before writing it.
            def run_ready() -> bool:
                if entry_run_playlist and _file_ready(entry_playlist):
                    return True
                try:
                    names = os.listdir(out_dir)
                except OSError:
                    return False
                for name in names:
                    if _RUN_PLAYLIST_RE.match(name) and _file_ready(
                            os.path.join(out_dir, name)):
                        return True
                return False

            if not run_ready():
                timeout = SEGMENT_WAIT_TIMEOUT if timeout is None else float(timeout)
                deadline = time.monotonic() + timeout
                self._wait_for_file_head(hash_str, file_index,
                                         max(0.0, deadline - time.monotonic()))
                self._coalesce(
                    ("hls-run-start", key[0], key[1]),
                    run_ready,
                    max(0.0, deadline - time.monotonic()),
                    on_lead=lambda: self._nudge_for_hls(hash_str, file_index),
                    abort=lambda: self._remuxer_gone(hash_str, file_index),
                )
            with self._lock:
                entry = self._hls.get(key)
            runs = self._collect_runs(out_dir, entry)
            if runs:
                return self._compose_playlist(out_dir, runs, entry)
        elif not os.path.isfile(path):
            timeout = SEGMENT_WAIT_TIMEOUT if timeout is None else float(timeout)
            deadline = time.monotonic() + timeout
            # Nothing can be muxed before the container header is on disk, so
            # this request first waits for the bytes ffmpeg must read, then for
            # the playlist itself — one shared deadline for both stages.
            self._wait_for_file_head(hash_str, file_index,
                                     max(0.0, deadline - time.monotonic()))
            self._coalesce(
                ("hls-start", key[0], key[1]),
                self._path_probe(path, hash_str, file_index),
                max(0.0, deadline - time.monotonic()),
                on_lead=lambda: self._nudge_for_hls(hash_str, file_index),
                abort=lambda: self._remuxer_gone(hash_str, file_index),
            )
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                raw = fh.read()
        except OSError:
            raise FileNotFoundError(path) from None
        return self._filter_playlist(raw, out_dir)

    # ------------------------------------------------- markers / thumbnails
    @staticmethod
    def _probe_chapters(path: str) -> tuple[float, list[dict]]:
        """Read duration and chapter list with ffprobe.

        A missing/partial/unreadable file is not an error: the caller answers
        with an empty marker list and the client simply retries later. Never
        raises.
        """
        try:
            probe = subprocess.run(
                [
                    ffprobe_bin(),
                    "-v", "error",
                    "-show_chapters",
                    "-show_entries", "format=duration",
                    "-of", "json",
                    path,
                ],
                capture_output=True,
                text=True,
                timeout=HLS_PROBE_TIMEOUT,
            )
            if probe.returncode != 0:
                return 0.0, []
            data = json.loads(probe.stdout or "{}")
        except (OSError, subprocess.SubprocessError, ValueError):
            return 0.0, []

        try:
            duration = float((data.get("format") or {}).get("duration") or 0)
        except (TypeError, ValueError, AttributeError):
            duration = 0.0
        if not math.isfinite(duration) or duration < 0:
            duration = 0.0

        markers: list[dict] = []
        for chapter in data.get("chapters") or []:
            if not isinstance(chapter, dict):
                continue
            try:
                start = float(str(chapter.get("start_time") or ""))
                end = float(str(chapter.get("end_time") or ""))
            except (TypeError, ValueError):
                continue
            if start < 0 or end <= start:
                continue
            tags = chapter.get("tags") or {}
            if not isinstance(tags, dict):
                tags = {}
            markers.append({
                "start": round(start, 3),
                "end": round(end, 3),
                "title": str(tags.get("title") or "").strip(),
            })
        markers.sort(key=lambda m: m["start"])
        for position, marker in enumerate(markers, 1):
            if not marker["title"]:
                marker["title"] = "Capítulo %d" % position
        return round(duration, 3), markers

    @staticmethod
    def _chapter_spans(chapters: list[dict], duration: float = 0.0) -> tuple[dict | None, dict | None]:
        """Derive the opening and the credit roll from chapter titles.

        Two filters, both required. The name has to say what the chapter is
        (``Opening``/``OP1``/``Ending``/``ED2``...), and the window has to look
        like one: at most 15 % of the runtime, in the first half for an opening
        and in the second half for a credit roll. A release that ships chapters
        but names none of them gets no span at all — a guessed window is worse
        than a missing button.
        """
        intro: dict | None = None
        outro: dict | None = None
        if not isinstance(duration, (int, float)) or duration <= 0:
            return None, None
        first_half = float(duration) * CHAPTER_HALF
        for i, chapter in enumerate(chapters):
            title = str(chapter.get("title") or "")
            start = chapter.get("start")
            end = chapter.get("end")
            if not isinstance(start, (int, float)):
                continue
            if not isinstance(end, (int, float)):
                end = chapters[i + 1].get("start") if i + 1 < len(chapters) else None
            if not isinstance(end, (int, float)):
                continue
            length = float(end) - float(start)
            if length < CHAPTER_SPAN_MIN:
                continue
            if length > float(duration) * CHAPTER_MAX_RATIO:
                continue
            span = {"start": round(float(start), 3), "end": round(float(end), 3)}
            if intro is None and float(start) < first_half and _INTRO_TITLE_RE.search(title):
                intro = span
            elif (float(start) >= first_half and _OUTRO_TITLE_RE.search(title)):
                outro = span          # last match wins: the credit roll
        return intro, outro

    def markers(self, hash_str: str, file_index: int) -> dict:
        """Chapter markers for one torrent file, probed once and cached.

        Chapters are container metadata and never change for a given local
        file, so only positive results (a duration or at least one chapter)
        are cached: a probe that ran before the header was downloaded is
        retried on the next request. ``source`` tells the client why the list
        may be empty: ``chapters`` (embedded chapters), ``none`` (readable but
        chapterless), ``unavailable`` (not enough of the file on disk yet).
        """
        path = self.file_path(hash_str, file_index)
        if not os.path.isfile(path):
            raise FileNotFoundError(path)
        cached = self._markers.get(path)
        if cached is not None:
            return cached
        duration, chapters = self._probe_chapters(path)
        # No named opening in the release means no skip button: the window is
        # never assumed from the runtime (a fixed 90 s guessed at episodes whose
        # opening is 12 s or 2 min, depending on the show).
        intro, outro = self._chapter_spans(chapters, duration)
        result = {
            "duration": duration,
            "source": "chapters" if chapters else ("none" if duration > 0 else "unavailable"),
            "markers": chapters,
            "chapters": chapters,
            "intro": intro,
            "outro": outro,
        }
        if chapters or duration > 0:
            if len(self._markers) >= MARKERS_CACHE_MAX:
                self._markers.clear()
            self._markers[path] = result
        return result

    def _thumb_dir(self, hash_str: str, file_index: int) -> str:
        base = os.path.basename(self._hls_out_dir(hash_str, file_index))
        return os.path.join(self.hls_dir, base + "_thumbs")

    def _torrent_thumb_covered(self, hash_str: str, file_index: int,
                               position: float, duration: float) -> bool:
        """Whether the torrent bytes at ``position`` seconds are on disk yet.

        A sparse file decodes as zeros where pieces have not landed, so a
        frame extracted there is a blank JPEG — and the cache would serve it
        for 24 h, long past the download finishing. The byte offset of a
        timestamp is estimated linearly from the structures already on hand,
        ``position / duration * length`` (``duration`` is the markers probe
        ``thumbnail()`` already ran; ``length`` comes from the ``_file_entry``
        merge of ``fileStats``), and coverage must be a contiguous prefix
        of the file through that offset: ``thumbnail()`` extracts with
        input seeking, so ffmpeg lands on the keyframe at/before the target
        and decodes forward — a hole anywhere in the preceding GOP chain
        makes it emit the next decodable frame instead. No bounded
        lookback window proves that chain (a GOP can exceed any fixed
        window), so the check is prefix-based: covered iff
        ``_available_until(torrent, entry, 0, estimated + 1) > estimated``
        — the run from byte 0 reaches past the offset, i.e. no missing
        piece up to it. The cost is fail-closed: until the prefix lands
        the thumb answers 404 and the client retries (placeholder in the
        UI), instead of caching a blank or wrong frame for 24 h. The
        aggregate ``bytesCompleted`` alone proves nothing: with a
        rarest-first picker the total passes the offset while a piece in
        the prefix — at the position or anywhere before it — is still a
        hole, and ffmpeg would mint a blank or wrong frame from those
        zeros.
        No duration means no estimate, hence no coverage: fail closed
        instead of minting a blank frame. A library file (registered in
        ``_local``, complete on disk by construction) never goes through
        this check.
        """
        if str(hash_str).lower() in self._local:
            return True
        try:
            duration = float(duration)
        except (TypeError, ValueError):
            return False
        if not math.isfinite(duration) or duration <= 0:
            return False
        try:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
            length = int(entry.get("length") or 0)
            if length <= 0:
                return False
            estimated = max(0, int(round(float(position) / duration * length)))
            available = self._available_until(torrent, entry, 0, estimated + 1)
        except Exception as exc:  # noqa: BLE001 - no metadata, no coverage
            log.debug("thumbnail coverage probe for %s/%s: %s",
                      hash_str, file_index, exc)
            return False
        return available > estimated

    def thumbnail(self, hash_str: str, file_index: int, position: float = 0.0,
                  width: int = THUMB_DEFAULT_WIDTH) -> bytes:
        """One JPEG frame at ``position`` seconds, cached in memory and on disk.

        The frame is produced by ffmpeg from the local partial file, so it
        works while the torrent is still downloading as long as the
        contiguous prefix through the seek point is on disk — guarded by
        prefix coverage before generating (see ``_torrent_thumb_covered``):
        an uncovered
        position raises ``FileNotFoundError`` without running ffmpeg or
        writing either cache, instead of minting a blank frame from sparse
        zeros. The cache key includes the clamped
        width and the requested position rounded to milliseconds; a cached
        frame never changes, so it is served forever. Raises FileNotFoundError
        when ffmpeg cannot produce a frame yet (the client retries), ValueError
        for a negative/non-finite position.
        """
        path = self.file_path(hash_str, file_index)
        try:
            position = float(position)
        except (TypeError, ValueError):
            raise ValueError("invalid position") from None
        if not math.isfinite(position) or position < 0:
            raise ValueError("invalid position")
        try:
            width = int(width)
        except (TypeError, ValueError):
            width = THUMB_DEFAULT_WIDTH
        width = max(THUMB_MIN_WIDTH, min(THUMB_MAX_WIDTH, width))
        width -= width % 2  # yuvj420p needs even dimensions

        # Never seek past the end: ffmpeg would exit 0 with no frame.
        try:
            duration = float(self.markers(hash_str, file_index).get("duration") or 0)
        except (KeyError, IndexError, FileNotFoundError, OSError):
            duration = 0.0
        if duration > 0:
            position = min(position, max(0.0, duration - 0.5))
        position = round(position, 3)

        key = (path, position, width)
        cached = self._thumbs.get(key)
        if cached is not None:
            return cached

        out_dir = self._thumb_dir(hash_str, file_index)
        name = "t%09d_w%d.jpg" % (int(round(position * 1000)), width)
        disk_path = os.path.join(out_dir, name)
        try:
            if os.path.getsize(disk_path) > 0:
                with open(disk_path, "rb") as fh:
                    data = fh.read()
                if data.startswith(JPEG_MAGIC):
                    self._cache_thumb(key, data)
                    return data
        except OSError:
            pass

        with self._lock:
            lock = self._thumb_locks.get(key)
            if lock is None:
                lock = self._thumb_locks[key] = threading.Lock()
        with lock:
            # Another request may have produced it while this one waited.
            cached = self._thumbs.get(key)
            if cached is not None:
                return cached
            try:
                if os.path.getsize(disk_path) > 0:
                    with open(disk_path, "rb") as fh:
                        data = fh.read()
                    if data.startswith(JPEG_MAGIC):
                        self._cache_thumb(key, data)
                        return data
            except OSError:
                pass

            # Sparse guard (generation path only, after the cache hits above):
            # never run ffmpeg over bytes that have not been downloaded, and
            # never let the blank frame reach either cache. A hit already in
            # memory/disk was vetted when it was minted and keeps serving.
            if not self._torrent_thumb_covered(hash_str, file_index,
                                               position, duration):
                log.debug("thumbnail not covered for %s/%s at %.3fs "
                          "(no contiguous bytes at the seek point yet)",
                          hash_str, file_index, position)
                raise FileNotFoundError(name)

            cmd = [
                ffmpeg_bin(),
                "-hide_banner",
                "-loglevel", "error",
                "-nostdin",
                "-ss", "%.3f" % position,
                "-i", path,
                "-frames:v", "1",
                "-vf", "scale=%d:-2" % width,
                "-f", "image2",
                "-c:v", "mjpeg",
                "-q:v", "4",
                "pipe:1",
            ]
            try:
                proc = subprocess.run(
                    cmd, capture_output=True, timeout=THUMB_TIMEOUT,
                )
            except (OSError, subprocess.SubprocessError) as exc:
                log.debug("thumbnail ffmpeg failed for %s/%s: %s",
                          hash_str, file_index, exc)
                raise FileNotFoundError(name) from None
            data = proc.stdout or b""
            if proc.returncode != 0 or not data.startswith(JPEG_MAGIC):
                log.debug("thumbnail unavailable for %s/%s at %.3fs (rc=%s)",
                          hash_str, file_index, position, proc.returncode)
                raise FileNotFoundError(name)

            self._cache_thumb(key, data)
            try:
                os.makedirs(out_dir, exist_ok=True)
                part = disk_path + ".part"
                with open(part, "wb") as fh:
                    fh.write(data)
                os.replace(part, disk_path)
            except OSError as exc:
                log.debug("thumbnail cache write %s: %s", disk_path, exc)
            return data

    def _cache_thumb(self, key: tuple, data: bytes) -> None:
        if len(self._thumbs) >= THUMB_CACHE_MAX:
            self._thumbs.clear()
        self._thumbs[key] = data

    def stop_hls(self, hash_str: str, file_index: int) -> None:
        """Kill the remuxer for one (torrent, file), if any."""
        key = (str(hash_str).lower(), int(file_index))
        with self._lock:
            entry = self._hls.pop(key, None)
            if entry is not None:
                self._kill_locked(entry)

    def _stop_subtitle_locked(self, key: tuple[str, int]) -> bool:
        """Kill and forget one key's subtitle segmenter; True if one was registered."""
        segmenter = self._vtt.pop(key, None)
        if segmenter is None:
            return False
        try:
            if segmenter.proc is not None and segmenter.proc.poll() is not None \
                    and segmenter.proc.returncode == 0 \
                    and os.path.exists(segmenter.list_path):
                self._mark_subtitles_done(os.path.dirname(segmenter.list_path))
        except Exception as exc:  # noqa: BLE001 - bookkeeping only
            log.debug("subtitle done marker %s/%s: %s", *key, exc)
        self._kill_locked(segmenter)
        return True

    def stop_session(self, hash_str: str, file_index: int) -> bool:
        adapter = self._state_engine_active()
        if adapter is not None:
            return adapter.stop_session(hash_str, file_index)
        return self._stop_session_impl(hash_str, file_index)

    def _stop_session_impl(self, hash_str: str, file_index: int) -> bool:
        """Kill one playback session's ffmpeg processes, keeping its output.

        This is the "the player closed" signal (item 4): the remuxer and the
        subtitle segmenter of this (torrent, file) die now instead of at the
        600 s idle timeout, but the session directory and the cached answers
        stay — reopening the same episode reuses what was already produced.
        Purging is `forget_local`'s job, not this one's. Idempotent: True
        when a process was registered for the key, False when there was
        nothing to stop.
        """
        key = (str(hash_str).lower(), int(file_index))
        stopped = False
        with self._lock:
            entry = self._hls.pop(key, None)
            if entry is not None:
                self._kill_locked(entry)
                stopped = True
            if self._stop_subtitle_locked(key):
                stopped = True
            self._warm_done.discard(key)
        if stopped:
            log.info("hls session stopped: %s/%s", *key)
        return stopped

    def close(self) -> None:
        """Production teardown hook: stop background work and the adapter."""
        self._stop.set()
        reaper = getattr(self, "_reaper", None)
        if reaper is not None and reaper is not threading.current_thread():
            reaper.join(timeout=2.0)
        with self._lock:
            for key in list(self._hls):
                entry = self._hls.pop(key, None)
                if entry is not None:
                    self._kill_locked(entry)
            for key in list(self._vtt):
                self._stop_subtitle_locked(key)
            self._warm_done.clear()
        adapter = getattr(self, "_state_engine_adapter", None)
        if adapter is not None:
            adapter.close()

    def _kill_other_sessions_locked(self, keep: tuple[str, int]) -> int:
        """Kill every live session except *keep* (one viewer, one transcode).

        Called with `_lock` held when a session (re)starts: opening a new
        episode drops the previous one's ffmpeg instead of leaving it
        orphaned until the idle timeout — N open episodes, N processes was
        the old behaviour. Returns how many sessions were dropped.
        """
        dropped = 0
        for key in [k for k in self._hls if k != keep]:
            entry = self._hls.pop(key, None)
            if entry is not None:
                self._kill_locked(entry)
                dropped += 1
                log.info("hls session superseded by %s/%s, killing %s/%s",
                         keep[0], keep[1], key[0], key[1])
            self._warm_done.discard(key)
        for key in [k for k in self._vtt if k != keep]:
            self._stop_subtitle_locked(key)
        return dropped

    def forget_local(self, path: str) -> bool:
        """Stop and purge every trace of one library file: True when one existed.

        This is what `DELETE /api/local/session` calls when the tracker removes
        an episode: the remuxer and the subtitle segmenter of that file die, the
        session directory (playlists, segments, subtitles, cached frames) leaves
        `HLS_DIR`, and every in-memory answer derived from the file is dropped —
        so a re-import of the same path later starts from zero instead of
        serving the playlists of the run that was just deleted.

        The key comes from the path alone, never from a stat: the tracker
        deletes the episode and only then asks for the session to stop, so the
        file is usually already gone. An absolute path that never played is not
        an error either — there is simply nothing to drop.
        """
        target = os.path.abspath(str(path or ""))
        real = os.path.realpath(target)
        keys = {self.local_hash(target), self.local_hash(real)}
        found = False
        with self._lock:
            for key, entry in list(self._local.items()):
                stored = str(entry.get("path") or "")
                if key in keys or stored in (target, real):
                    self._local.pop(key, None)
                    keys.add(key)
                    found = True
            for key in keys:
                proc = self._hls.pop((key, 0), None)
                if proc is not None:
                    self._kill_locked(proc)
                    found = True
                segmenter = self._vtt.pop((key, 0), None)
                if segmenter is not None:
                    self._kill_locked(segmenter)
                    found = True
                if self._forget_local_metadata_locked(key, target, real):
                    found = True
        # Off the lock: a session directory can hold thousands of segments, and
        # the next request must not queue behind that many unlinks.
        for key in keys:
            if self._remove_session_dir(key):
                found = True
        if found:
            log.info("local session forgotten: %s", real)
        return found

    def purge_torrent_index(self, hash_str: str, file_index: int) -> bool:
        """Stop and purge one torrent file's session: True when anything existed.

        The per-index sibling of `forget_local`: `DELETE
        /api/torrents/{hash}/{index}/purge` calls this when the tracker drops
        one episode of a pack (the torrent and its other files stay). The
        remuxer and subtitle segmenter of this (hash, index) die through the
        same stop path as `…/hls`, `{hash}_{index}` and `{hash}_{index}_*`
        (segments, playlists, thumbnail cache) leave `HLS_DIR`, and every
        cached answer keyed by the pair — or by the file's payload path —
        is dropped, so no stale JPEG or playlist of the deleted episode can
        be served again. The torrent itself is never touched: no RPC remove,
        no `files-wanted` change, and the payload file in the download dir
        is left exactly as it is.

        Nothing about the torrent or the file needs to still exist: the
        payload path is looked up best-effort (an unknown hash/index simply
        has no path-keyed caches to drop), and the answer is idempotent —
        purging what is already gone is not an error.
        """
        pair = (str(hash_str).lower(), int(file_index))
        bases = {os.path.basename(self._hls_out_dir(hash_str, file_index))}
        try:
            payload = self.file_path(hash_str, file_index)
            paths = {payload, os.path.realpath(payload)}
        except Exception:  # noqa: BLE001 - unknown torrent/file: nothing keyed by path
            paths = set()
        found = False
        with self._lock:
            entry = self._hls.get(pair)
            if entry is not None and entry.out_dir:
                bases.add(os.path.basename(entry.out_dir))
            segmenter = self._vtt.get(pair)
            list_path = getattr(segmenter, "list_path", "") or ""
            if list_path:
                bases.add(os.path.basename(os.path.dirname(list_path)))
            entry = self._hls.pop(pair, None)
            if entry is not None:
                self._kill_locked(entry)
                found = True
            if self._stop_subtitle_locked(pair):
                found = True
            session_dirs = [os.path.join(self.hls_dir, base) for base in bases if base]
            if self._purge_torrent_metadata_locked(pair, session_dirs, *paths):
                found = True
        # Off the lock, same reason as `forget_local`: thousands of segments.
        for base in bases:
            if base and self._remove_index_artifacts(base):
                found = True
        if found:
            log.info("torrent index purged: %s/%s", *pair)
        return found

    def _purge_torrent_metadata_locked(self, pair: tuple[str, int],
                                       session_dirs: list[str], *paths: str) -> bool:
        """Drop every cached answer derived from one torrent file; True if any went."""
        found = False
        for book in (self._durations, self._plans, self._subs, self._sub_probe,
                     self._sub_full, self._sub_full_err):
            for item in [k for k in book if isinstance(k, tuple) and k[:2] == pair]:
                book.pop(item, None)
                found = True
        prefixes = tuple(directory + os.sep for directory in session_dirs)
        for item in [k for k in self._translated
                     if isinstance(k, tuple) and k[:2] == pair
                     or isinstance(k, tuple) and k and isinstance(k[0], str)
                     and k[0].startswith(prefixes)]:
            self._translated.pop(item, None)
            found = True
        self._forced.discard(pair)
        self._warm_done.discard(pair)
        self._warming.discard(pair)
        if self._frontier.pop(pair, None) is not None:
            found = True
        # `_waits` keys name the pair at positions [1:3]: ("range"/"hls"/
        # "hls-start"/"subs-full", hash, index, ...). Dropping the registry
        # slot does not touch a leader still polling — it removes its own
        # slot by identity and sets the event its followers are holding.
        for item in [k for k in self._waits
                     if isinstance(k, tuple) and len(k) >= 3 and k[1:3] == pair]:
            self._waits.pop(item, None)
            found = True
        for path in paths:
            if path and self._markers.pop(path, None) is not None:
                found = True
        for item in [k for k in self._thumbs
                     if isinstance(k, tuple) and k and k[0] in paths]:
            self._thumbs.pop(item, None)
            found = True
        for item in [k for k in self._thumb_locks
                     if isinstance(k, tuple) and k and k[0] in paths]:
            self._thumb_locks.pop(item, None)
        return found

    def _forget_local_metadata_locked(self, key: str, *paths: str) -> bool:
        """Drop the cached answers derived from one local file; True if any went."""
        pair = (key, 0)
        found = False
        for book in (self._durations, self._plans, self._subs, self._sub_probe,
                     self._sub_full, self._sub_full_err, self._translated):
            for item in [k for k in book if isinstance(k, tuple) and k[:2] == pair]:
                book.pop(item, None)
                found = True
        for item in (pair,):
            self._forced.discard(item)
            self._warm_done.discard(item)
            self._warming.discard(item)
        if self._frontier.pop(pair, None) is not None:
            found = True
        for path in paths:
            if self._markers.pop(path, None) is not None:
                found = True
        for item in [k for k in self._thumbs
                     if isinstance(k, tuple) and k and k[0] in paths]:
            self._thumbs.pop(item, None)
            found = True
        return found

    def _remove_session_dir(self, key: str) -> bool:
        """Delete `{key}_*` from `HLS_DIR` (session dir and its thumbnail cache)."""
        prefix = str(key) + "_"
        return self._remove_hls_entries(lambda name: name.startswith(prefix))

    def _remove_index_artifacts(self, base: str) -> bool:
        """Delete `{base}` and `{base}_*` from `HLS_DIR` (one index's artifacts).

        The match is the exact name or the name followed by `_`, so purging
        index 1 (`{hash}_1`, `{hash}_1_thumbs`) can never take index 10
        (`{hash}_10`) with it.
        """
        return self._remove_hls_entries(
            lambda name: name == base or name.startswith(base + "_"))

    def _remove_hls_entries(self, matches) -> bool:
        """Delete every entry of `HLS_DIR` whose name *matches*; True if any went."""
        try:
            entries = list(os.scandir(self.hls_dir))
        except OSError:
            return False
        removed = False
        for entry in entries:
            if not matches(entry.name):
                continue
            removed = True
            try:
                if entry.is_dir(follow_symlinks=False):
                    shutil.rmtree(entry.path)
                else:
                    os.unlink(entry.path)
            except OSError as exc:
                log.warning("could not remove %s: %s", entry.path, exc)
        return removed
