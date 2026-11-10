"""Piece-aware blocking reader + HLS remux manager.

``StreamEngine`` is the piece of the torrent-play PoC that knows *where the bytes
are*: it asks Transmission which pieces are already on disk, blocks readers until
the requested range is downloaded, and keeps exactly one ffmpeg per (torrent,
file) remuxing the blocking HTTP stream into a fragmented-MP4 HLS playlist.

Standard library only. ``ffmpeg`` must be on PATH.
"""

from __future__ import annotations

import base64
import json
import logging
import math
import os
import re
import subprocess
import threading
import time
from typing import TYPE_CHECKING, Iterator

try:
    from translate import SubtitleTranslator
except ImportError:  # pragma: no cover - package-style import
    from app.translate import SubtitleTranslator


if TYPE_CHECKING:  # pragma: no cover - typing only, never executed
    try:
        from transmission import Transmission
    except ImportError:  # pragma: no cover
        from app.transmission import Transmission  # type: ignore[no-redef]

log = logging.getLogger(__name__)

# --- reader tuning ---------------------------------------------------------
CHUNK_SIZE = 256 * 1024          # stream_chunks() chunk size
POLL_FAST = 0.25                 # first 10 s of waiting
POLL_SLOW = 1.0                  # after 10 s
SLOW_AFTER = 10.0

# --- HLS tuning ------------------------------------------------------------
HLS_IDLE_TIMEOUT = 600.0         # kill ffmpeg after 10 min without a request
HLS_START_GRACE = 90.0           # seconds a fresh remuxer may run without producing a playlist
HLS_TERM_GRACE = 3.0
REAPER_INTERVAL = 5.0
HLS_RESTART_BACKOFF = (3.0, 6.0, 12.0, 24.0, 30.0)

# --- video policy ----------------------------------------------------------
# auto: stream copy when the browser can decode the source, else transcode to
# H.264. off: always stream copy (old behaviour). force: always transcode.
HLS_VIDEO_MODE = os.environ.get("HLS_VIDEO_TRANSCODE", "auto").strip().lower()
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
SUB_LANG_PREFERENCE = ("pt-br", "pt", "por", "pb")
# Real-time translation of the chosen track (Argos en->pt-BR, CPU). "auto"
# translates an English track on the fly; "off" serves the original only.
SUB_TRANSLATE_MODE = os.environ.get("SUB_TRANSLATE", "auto").strip().lower()
# Debug knob: force the embedded source track by language tag (e.g. "en").
SUB_SOURCE_LANG = os.environ.get("SUB_SOURCE_LANG", "").strip().lower()
TRANSLATED_SUFFIX = ".pt.vtt"
TRANSLATED_PLAYLIST = "index_vtt_pt.m3u8"
# The source subtitle rendition is produced by a dedicated, subtitle-only
# ffmpeg (see ``ensure_subtitles``): a complete file has no video remuxer
# running, and ffmpeg's hls muxer cannot emit a subtitle rendition on its own.
SOURCE_SUBTITLE_PLAYLIST = "index_vtt.m3u8"
SUBTITLE_SEGMENT_LIST = "index_vtt.csv"
SUBTITLE_SEGMENT_PATTERN = "vtt%05d.vtt"
SUBTITLE_LOG = "subtitles.log"
SUBTITLE_SEGMENT_TIME = 4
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
    "de": "Alemão", "ger": "Alemão", "it": "Italiano", "ita": "Italiano",
}


# How long a blocking read waits for pieces before giving up.
STREAM_WAIT_TIMEOUT = float(os.environ.get("STREAM_WAIT_TIMEOUT", "1800"))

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
CHAPTER_SPAN_MAX = 600.0
# Seconds of opening assumed at the head of an episode when the release has
# chapters but names none of them as an opening. 0 disables the fallback.
INTRO_FALLBACK_S = float(os.environ.get("INTRO_FALLBACK_S", "90"))
THUMB_CACHE_MAX = 64
THUMB_TIMEOUT = float(os.environ.get("THUMB_TIMEOUT", "20"))
THUMB_DEFAULT_WIDTH = 320
THUMB_MIN_WIDTH = 64
THUMB_MAX_WIDTH = 1280
JPEG_MAGIC = b"\xff\xd8\xff"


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


class _HlsProc:
    """Bookkeeping for one ffmpeg remuxer."""

    __slots__ = ("proc", "out_dir", "playlist", "last_access", "restarts", "started", "next_try",
                 "started_bytes")

    def __init__(self, proc: subprocess.Popen, out_dir: str, playlist: str, restarts: int = 0,
                 started_bytes: int = 0):
        self.proc = proc
        self.out_dir = out_dir
        self.playlist = playlist
        self.last_access = time.monotonic()
        self.restarts = restarts
        self.started = self.last_access
        self.next_try = 0.0
        self.started_bytes = started_bytes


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

    def __init__(self, rpc: "Transmission", download_dir: str, hls_dir: str, self_url: str):
        self.rpc = rpc
        self.download_dir = os.path.abspath(download_dir)
        self.hls_dir = os.path.abspath(hls_dir)
        self.self_url = self_url.rstrip("/")
        self.stream_timeout = STREAM_WAIT_TIMEOUT

        self._lock = threading.RLock()
        self._hls: dict[tuple[str, int], _HlsProc] = {}
        self._vtt: dict[tuple[str, int], _SubProc] = {}
        self._plans: dict[tuple[str, int], str] = {}
        self._subs: dict[tuple[str, int], dict] = {}
        self._translated: dict[tuple, bytes] = {}
        self._markers: dict[str, dict] = {}
        self._thumbs: dict[tuple, bytes] = {}
        self._thumb_locks: dict[tuple, threading.Lock] = {}
        self._translator = None
        if SUB_TRANSLATE_MODE != "off":
            self._translator = SubtitleTranslator()
            # Load the model off the request path: the first master playlist
            # must not pay the one-time model load.
            threading.Thread(target=self._translator.warmup, daemon=True).start()
        self._reaper: threading.Thread | None = None
        self._stop = threading.Event()

    # ------------------------------------------------------------------ meta
    def _torrent(self, hash_str: str) -> dict:
        """One ``torrent-get`` snapshot (raises KeyError if the torrent is gone)."""
        return self.rpc.torrent(hash_str)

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
            yield data
            position += len(data)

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
                    self._kill_locked(entry)
                    self._vtt.pop(key, None)

    def _kill_locked(self, entry: _HlsProc) -> None:
        proc = entry.proc
        if proc is None or proc.poll() is not None:
            return
        try:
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
                    "ffprobe",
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
        try:
            torrent = self._torrent(hash_str)
            entry = self._file_entry(torrent, file_index)
            path = self._path_from_entry(entry, torrent, hash_str, file_index)
            probe = subprocess.run(
                [
                    "ffprobe",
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
        if not candidates:
            return None

        chosen = None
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
        if chosen is None:
            for cand in candidates:  # (1) Portuguese
                if self._is_portuguese(cand):
                    chosen = cand
                    break
        translate = False
        if chosen is None and self._translator is not None:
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
        lang = str(cand.get("lang") or "").lower()
        title = str(cand.get("title") or "").lower()
        return any(tag in lang for tag in SUB_LANG_PREFERENCE) \
            or "portug" in title or "brazil" in title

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
        """True when the segment list already reaches the end of the track."""
        if duration <= 0:
            return False
        rows = self._read_segment_list(self._segment_list_path(hash_str, file_index))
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
                    return entry.list_path
                if now < entry.next_try:
                    return entry.list_path
            if self._subtitles_complete(hash_str, file_index,
                                        float(sub.get("duration") or 0)):
                return list_path
            restarts = (entry.restarts + 1) if entry is not None else 1
            backoff = HLS_RESTART_BACKOFF[max(0, min(restarts - 1, len(HLS_RESTART_BACKOFF) - 1))]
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
            if not (name.endswith(".vtt") or name == SUBTITLE_SEGMENT_LIST):
                continue
            try:
                os.remove(os.path.join(out_dir, name))
            except OSError as exc:
                log.debug("hls subtitle discard %s: %s", name, exc)

    def _spawn_subtitles_locked(self, hash_str: str, file_index: int, out_dir: str,
                                sub: dict, restarts: int) -> _SubProc:
        os.makedirs(out_dir, exist_ok=True)
        self._clear_subtitles_locked(out_dir)
        list_path = os.path.join(out_dir, SUBTITLE_SEGMENT_LIST)
        # Cue timestamps stay absolute (no -reset_timestamps): hls.js positions
        # WebVTT cues on the media timeline, so each fragment carries its own
        # real timecodes while the playlist only supplies the fragment grid.
        cmd = [
            "ffmpeg",
            "-hide_banner",
            "-loglevel", "warning",
            "-nostdin",
            "-i", f"{self.self_url}/stream/{hash_str}/{file_index}",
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

    def translated_vtt(self, hash_str: str, file_index: int, name: str) -> bytes:
        """Serve one ffmpeg VTT segment translated to pt-BR (cached per version)."""
        if self._translator is None or not self._translation_active(hash_str, file_index):
            raise FileNotFoundError(name)
        clean = os.path.basename(str(name or ""))
        if not clean.endswith(TRANSLATED_SUFFIX):
            raise FileNotFoundError(name)
        source = clean[:-len(TRANSLATED_SUFFIX)] + ".vtt"
        path = self.hls_file(hash_str, file_index, source)
        stat = os.stat(path)
        key = (path, stat.st_mtime_ns, stat.st_size)
        cached = self._translated.get(key)
        if cached is not None:
            return cached
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            body = fh.read()
        data = self._translator.translate_vtt(body).encode("utf-8")
        if len(self._translated) >= 512:
            self._translated.clear()
        self._translated[key] = data
        return data

    def _spawn_locked(self, hash_str: str, file_index: int, out_dir: str, restarts: int) -> _HlsProc:
        os.makedirs(out_dir, exist_ok=True)
        playlist = os.path.join(out_dir, "index.m3u8")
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
                "-level", "5.1",
                # Keyframes every 4 s line up with -hls_time 4, keeping segments
                # at 4 s and independently seekable.
                "-force_key_frames", "expr:gte(t,n_forced*4)",
            ]
        else:
            video_args = ["-c:v", "copy"]
        # Transcoding is paced to realtime with -re so a single viewer cannot
        # saturate the host; stream copy stays unpaced because it costs almost
        # nothing.
        input_args = ["-re"] if plan == "transcode" else []
        # Subtitles never ride this process: ffmpeg's hls muxer only emits a
        # subtitle rendition next to an A/V stream, and this remuxer exits as
        # soon as the file is covered. ``ensure_subtitles`` owns index_vtt.m3u8.
        cmd = [
            "ffmpeg",
            "-hide_banner",
            "-loglevel", "warning",
            "-nostdin",
            *input_args,
            "-i", f"{self.self_url}/stream/{hash_str}/{file_index}",
            "-map", "0:v:0",
            "-map", "0:a:0?",
            *video_args,
            "-c:a", "aac",
            "-ac", "2",
            "-b:a", "160k",
            "-f", "hls",
            "-hls_time", "4",
            "-hls_playlist_type", "event",
            "-hls_list_size", "0",
            "-hls_segment_type", "fmp4",
            "-hls_fmp4_init_filename", "init.mp4",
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
        return _HlsProc(proc, out_dir, playlist, restarts=restarts,
                        started_bytes=started_bytes)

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
            if name in ("ffmpeg.log", SUBTITLE_LOG, SUBTITLE_SEGMENT_LIST):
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

    def ensure_hls(self, hash_str: str, file_index: int) -> str:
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
                    return entry.playlist
            return playlist

        # Completeness from this snapshot, so no extra RPC is needed.
        file_len = meta["length"]
        try:
            done = int(meta.get("bytesCompleted") or 0)
        except (TypeError, ValueError):
            done = 0
        complete = file_len > 0 and done >= file_len

        now = time.monotonic()
        with self._lock:
            entry = self._hls.get(key)
            target = entry.playlist if entry is not None else playlist
            if entry is not None:
                entry.last_access = now
                if entry.proc is not None and entry.proc.poll() is None \
                        and not self._stuck_locked(key, entry, hash_str, file_index):
                    return entry.playlist
                # Exited cleanly and left usable output behind: nothing left to do.
                if entry.proc is not None and entry.proc.returncode == 0 \
                        and _playlist_usable(entry.playlist):
                    return entry.playlist
            # Complete file with a finished playlist: reuse it.
            if complete and _playlist_usable(target):
                return target
            restarts = (entry.restarts + 1) if entry is not None else 1
            spawn_dir = entry.out_dir if entry is not None else out_dir
            playlist_ok = _playlist_usable(target)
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
            fresh = self._spawn_locked(hash_str, file_index, spawn_dir, restarts)
            fresh.next_try = now + backoff
            self._hls[key] = fresh
            return fresh.playlist

    def hls_file(self, hash_str: str, file_index: int, name: str) -> str:
        """Absolute path of a produced playlist/segment; FileNotFoundError if absent."""
        key = (str(hash_str).lower(), int(file_index))
        with self._lock:
            entry = self._hls.get(key)
            if entry is not None:
                entry.last_access = time.monotonic()
                out_dir = entry.out_dir
            else:
                out_dir = self._hls_out_dir(hash_str, file_index)

        clean = str(name or "")
        if not clean or clean != os.path.basename(clean) or clean in (".", ".."):
            raise FileNotFoundError(name)
        path = os.path.join(out_dir, clean)
        if not os.path.isfile(path):
            raise FileNotFoundError(path)
        return path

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
                    "ffprobe",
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
    def _chapter_spans(chapters: list[dict]) -> tuple[dict | None, dict | None]:
        """Derive the opening and the credit roll from chapter titles.

        Only named chapters are used: a release without an "Opening"/"Ending"
        chapter yields ``None`` for that span instead of a guessed window.
        """
        intro: dict | None = None
        outro: dict | None = None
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
            if not (CHAPTER_SPAN_MIN <= length <= CHAPTER_SPAN_MAX):
                continue
            span = {"start": round(float(start), 3), "end": round(float(end), 3)}
            if intro is None and _INTRO_TITLE_RE.search(title):
                intro = span
            elif _OUTRO_TITLE_RE.search(title):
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
        intro, outro = self._chapter_spans(chapters)
        # Releases that tag the ending but not the opening leave the skip button
        # with nothing to jump to. When the file *is* chaptered, fall back to a
        # short opening window at the head of the episode (INTRO_FALLBACK_S=0
        # turns this off).
        if intro is None and chapters and duration > 0 and INTRO_FALLBACK_S > 0:
            intro = {"start": 0.0, "end": round(min(INTRO_FALLBACK_S, duration * 0.08), 3),
                     "source": "fallback"}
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

    def thumbnail(self, hash_str: str, file_index: int, position: float = 0.0,
                  width: int = THUMB_DEFAULT_WIDTH) -> bytes:
        """One JPEG frame at ``position`` seconds, cached in memory and on disk.

        The frame is produced by ffmpeg from the local partial file, so it
        works while the torrent is still downloading as long as the bytes
        around the seek point are on disk. The cache key includes the clamped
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

            cmd = [
                "ffmpeg",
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
