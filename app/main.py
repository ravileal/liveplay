#!/usr/bin/env python3
"""torrent-play-poc HTTP server (standard library only).

Routing, static files, Range streaming and HLS serving.  All torrent / piece
knowledge lives in `transmission.py` and `stream.py`; this module only wires
them to HTTP.
"""

from __future__ import annotations

import base64
import binascii
import json
import hmac
import logging
import math
import mimetypes
import os
import re
import shutil
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlsplit

from stream import (SEGMENT_RETRY_AFTER, SUB_TRANSLATE_MODE, SUBTITLE_FULL_RETRY_AFTER,
                    TRANSLATOR_MODE, NoTextSubtitleTrack, StreamEngine, SubtitleNotReady,
                    SubtitleTrackNotFound, TranslatorUnavailable)
from transmission import Transmission, TransmissionError

_FONT_TYPES = {".ttf": "font/ttf", ".otf": "font/otf",
               ".woff": "font/woff", ".woff2": "font/woff2"}


def _font_type(path: str) -> str:
    # mimetypes nem sempre conhece fonte: sem o tipo certo o Chrome ainda baixa,
    # mas o prefetch do browser reclama e o cache fica estranho.
    return _FONT_TYPES.get(os.path.splitext(path)[1].lower(), "")


_STATIC_NAME_RE = re.compile(r"^(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+$")
# Routes a page on another origin fetches: the player library is imported by the
# host's bundle (`/static/liveplay/`) and then talks to the engine by HTTP
# (`hls`/`markers`/`thumb`/`stream`), so those answers need CORS. `/api/` already
# had it; the media and the bundle join it here.
_CORS_PREFIXES = ("/api/", "/hls/", "/markers/", "/thumb/", "/stream/",
                  "/static/liveplay/")
WEB_DIR = os.environ.get("WEB_DIR", "/app/web")
# The player UI is a package (packages/player-ui) and the page loads its built
# bundle from `/static/liveplay/`: one source of truth, no copy of the code in
# web/. Defaults to the sibling of WEB_DIR, which is /app/packages/... in the
# image and <repo>/packages/... in a checkout.
PLAYER_UI_DIR = os.environ.get("PLAYER_UI_DIR") or os.path.join(
    os.path.dirname(os.path.abspath(WEB_DIR)), "packages", "player-ui", "dist")
DOWNLOAD_DIR = os.environ.get("DOWNLOAD_DIR", "/downloads")
HLS_DIR = os.environ.get("HLS_DIR", "/tmp/hls")
SELF_URL = os.environ.get("SELF_URL", "http://127.0.0.1:8080")
LISTEN_PORT = int(os.environ.get("LISTEN_PORT", "8080"))
# Optional shared secret: when set, /api/*, /hls/* and /stream/* require it as
# ?token= or the X-Player-Token header. Empty (the default) keeps the old
# behaviour: everything open, exactly as the standalone PoC always was.
PLAYER_TOKEN = os.environ.get("PLAYER_TOKEN", "").strip()
# Optional CORS allow-list (comma separated). Empty keeps the historical "*".
ALLOWED_ORIGINS = tuple(origin.strip() for origin in
                        os.environ.get("ALLOWED_ORIGINS", "").split(",")
                        if origin.strip())

# --------------------------------------------------------------- versions
# Two numbers, both read from disk at boot (CONTRACT.md > Versionamento):
# `VERSION` is the release this image was cut from, `CONTRACT` is the integer
# revision of the HTTP surface other repos consume. The repository root holds
# both files; the image copies them to /app, so they sit next to `app/` either
# way (checkout: <root>/VERSION, image: /app/VERSION).
#   PLAYER_VERSION       — env override for the string (kept from the PoC).
#   PLAYER_VERSION_FILE  — explicit path, for a side-by-side build or a test.
#   PLAYER_CONTRACT_FILE — the same for the integer.
APP_DIR = os.path.dirname(os.path.abspath(__file__))


def _boot_text(name: str) -> str:
    """Contents of a VERSION/CONTRACT file, or "" when none of the places has it."""
    override = os.environ.get("PLAYER_%s_FILE" % name, "").strip()
    candidates = [override] if override else [
        os.path.join(APP_DIR, name),
        os.path.join(os.path.dirname(APP_DIR), name),
        os.path.join(os.getcwd(), name),
    ]
    for path in candidates:
        try:
            with open(path, "r", encoding="utf-8") as fh:
                text = fh.read().strip()
        except OSError:
            continue
        if text:
            return text
    return ""


def _boot_contract() -> int:
    """CONTRACT as an int; 0 when the file is missing or not a number."""
    try:
        return int(_boot_text("CONTRACT"))
    except (TypeError, ValueError):
        return 0


VERSION = os.environ.get("PLAYER_VERSION", "").strip() or _boot_text("VERSION") or "0.0.0"
CONTRACT = _boot_contract()
# Root of the read-only library the "play a file already on disk" routes serve.
# A decoded path outside it is refused (403): the player must never be talked
# into reading /etc or another mount by an encoded ref.
LIBRARY_ROOT = os.path.abspath(os.environ.get("LIBRARY_ROOT", "/animes").strip() or "/animes")
# Paths the token gate covers, besides /api/health (always open). `/thumb/` is
# in the list because a frame of a library file is library content: the same
# secret that guards `/hls/local/…` guards `/thumb/local/…` (and the torrent
# pair route, which the shelf asks for with the token already in the query).
PROTECTED_PREFIXES = ("/api/", "/hls/", "/stream/", "/thumb/")

STREAM_CHUNK = 256 * 1024
MAX_BODY = 1024 * 1024
# Subtitle routes of a library file (query `ref`): the same three answers the
# torrent pair routes give, addressed by path instead of hash/index.
LOCAL_API_PATHS = ("/api/local/subtitles", "/api/local/subtitles.vtt",
                   "/api/local/subtitle-info")
LOCAL_TRANSLATE_PATH = "/api/local/translate"
# `DELETE /api/local/session?ref=…`: stop the transcode of a library file and
# drop its HLS cache. The tracker sends it right after deleting an episode.
LOCAL_SESSION_PATH = "/api/local/session"
# `DELETE /api/local/hls?ref=…`: stop a library file's ffmpeg processes only —
# the player sends it when its session closes (item 4). No purge: the output
# stays for a fast reopen of the same episode.
LOCAL_HLS_STOP_PATH = "/api/local/hls"
# `POST /api/local/hls/seek?ref=…`: the viewer's seek target as segment demand
# for the throttle when the target is beyond the produced prefix (spec 47).
LOCAL_HLS_SEEK_PATH = "/api/local/hls/seek"

HASH_RE = r"[0-9a-zA-Z]{32,64}"
VIDEO_TYPES = {
    ".mkv": "video/x-matroska",
    ".mka": "audio/x-matroska",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".avi": "video/x-msvideo",
    ".ts": "video/mp2t",
}
STATIC_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".map": "application/json; charset=utf-8",
    ".vtt": "text/vtt; charset=utf-8",
}

# Constructed in main(); module-level so request handlers can reach them.
RPC = None
ENGINE = None


def guess_type(name: str) -> str:
    ext = os.path.splitext(name)[1].lower()
    if ext in VIDEO_TYPES:
        return VIDEO_TYPES[ext]
    if ext in STATIC_TYPES:
        return STATIC_TYPES[ext]
    guessed, _ = mimetypes.guess_type(name)
    return guessed or "application/octet-stream"


def parse_range(header: str, total: int):
    """Return (start, end) inclusive, None for 'no range' or 'invalid'.

    Supports bytes=a-b, bytes=a- and the optional suffix form bytes=-n.
    """
    if not header or total <= 0:
        return None
    header = header.strip()
    if not header.lower().startswith("bytes="):
        return None
    spec = header[6:].split(",")[0].strip()
    if "-" not in spec:
        return None
    first, last = spec.split("-", 1)
    first, last = first.strip(), last.strip()
    try:
        if first == "":
            if not last.isdigit():
                return "invalid"
            n = int(last)
            if n <= 0:
                return "invalid"
            start = max(0, total - n)
            end = total - 1
        else:
            if not first.isdigit():
                return "invalid"
            start = int(first)
            if last == "":
                end = total - 1
            elif last.isdigit():
                end = min(int(last), total - 1)
            else:
                return "invalid"
    except ValueError:
        return "invalid"
    if start >= total or start > end:
        return "invalid"
    return (start, end)


class LocalPathError(Exception):
    """A `/hls/local/…` ref that cannot be served: bad base64url or unusable path."""


class OutsideLibrary(LocalPathError):
    """The decoded path is not inside `LIBRARY_ROOT` (403 outside_library)."""


class LocalNotFound(LocalPathError):
    """The decoded path does not name a regular file on disk (404 not_found)."""


def decode_local_ref(ref: str) -> str:
    """base64url (no padding) → absolute path of a library file.

    Padding is rebuilt because the ref travels in a URL path segment, where `=`
    is awkward. Anything that is not decodable UTF-8 raises `LocalPathError`.
    """
    text = str(ref or "").strip()
    if text == "":
        raise LocalNotFound(ref)
    try:
        raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
        return raw.decode("utf-8")
    except (binascii.Error, ValueError, UnicodeDecodeError) as exc:
        raise LocalPathError(str(exc)) from None


def library_file(path: str) -> str:
    """Real path of `path` when it is a regular file inside `LIBRARY_ROOT`.

    `realpath` first, so a symlink cannot be used to walk out of the library
    (the sandbox mounts it read-only; this is the second lock).
    """
    target = os.path.realpath(os.path.abspath(str(path or "")))
    root = os.path.realpath(LIBRARY_ROOT)
    if target != root and not target.startswith(root + os.sep):
        raise OutsideLibrary(target)
    if not os.path.isfile(target):
        raise LocalNotFound(target)
    return target


def authorized(path: str, query, headers) -> bool:
    """Token gate for ``/api/*``, ``/hls/*`` and ``/stream/*``.

    No ``PLAYER_TOKEN`` means no authentication at all (historical behaviour).
    ``/api/health`` is always open so a healthcheck needs no secret. The token
    is accepted as ``?token=`` or as the ``X-Player-Token`` header; a wrong or
    missing one is a 401, never a redirect.
    """
    if not PLAYER_TOKEN:
        return True
    if path == "/api/health":
        return True
    if not path.startswith(PROTECTED_PREFIXES):
        return True
    supplied = ""
    values = query.get("token") if hasattr(query, "get") else None
    if values:
        supplied = values[0] if not isinstance(values, str) else values
    if not supplied:
        supplied = headers.get("X-Player-Token") or ""
    return hmac.compare_digest(str(supplied), PLAYER_TOKEN)


def _preextract_subtitles(engine, hash_str: str, index: int) -> None:
    """Background warm-up of the translated subtitle document.

    Runs on its own thread after ``POST …/translate`` has already answered, so
    a slow probe, a missing track or a translator hiccup can never turn the
    switch into an error or a wait.
    """
    try:
        engine.preextract_translated_document(hash_str, index)
    except Exception as exc:  # noqa: BLE001 - the request already succeeded
        sys.stderr.write("subtitle pre-extraction failed %s/%d: %s\n"
                         % (hash_str, index, exc))
        sys.stderr.flush()


def _warm_hls(engine, hash_str: str, index: int) -> None:
    """Start the episode's HLS conversion off the request path.

    Called by the metadata routes a page hits when an episode is opened
    (`subtitle-info`, `subtitles`, `markers`): the first `master.m3u8` used to
    be where ffmpeg was born, so opening a never-converted episode waited the
    whole remux (2-3 min) on a black player while the conversion had not even
    started. ``StreamEngine.warm_hls`` spawns a thread and is idempotent, so
    this is fire-and-forget here: an episode with no metadata, an incomplete
    file or an engine without the method (a test stub) changes nothing.
    """
    warm = getattr(engine, "warm_hls", None)
    if warm is None:
        return
    try:
        warm(hash_str, index)
    except Exception as exc:  # noqa: BLE001 - warming must never break an answer
        sys.stderr.write("hls warm-up failed %s/%d: %s\n" % (hash_str, index, exc))
        sys.stderr.flush()


class Handler(BaseHTTPRequestHandler):
    server_version = "torrent-play-poc/" + VERSION
    protocol_version = "HTTP/1.0"

    # ------------------------------------------------------------ responses
    def _cors_headers(self):
        """CORS reply: ``*`` by default, or only the listed ``ALLOWED_ORIGINS``.

        With an allow-list the header is echoed only for a matching ``Origin``
        (and ``Vary: Origin`` is sent so a cache cannot mix the two answers);
        any other origin gets no ``Access-Control-Allow-Origin`` at all, which
        is what makes the browser block it.
        """
        if ALLOWED_ORIGINS:
            origin = ""
            try:
                origin = (self.headers.get("Origin") or "").strip()
            except AttributeError:
                origin = ""
            if origin and origin in ALLOWED_ORIGINS:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
        else:
            self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers",
                         "Content-Type, Range, X-Player-Token")
        self.send_header("Access-Control-Expose-Headers", "Content-Range, Content-Length")

    def _unauthorized(self):
        self._json(401, {"error": "unauthorized"},
                   extra_headers={"WWW-Authenticate": "X-Player-Token"})

    def _json(self, status: int, obj: dict, extra_headers: dict | None = None):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for header, value in (extra_headers or {}).items():
            self.send_header(header, value)
        if self.path.startswith(_CORS_PREFIXES):
            self._cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, body: bytes, ctype: str, status: int = 200,
                    cache: str = "no-store", cors: bool = False):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        if cors or self.path.startswith(_CORS_PREFIXES):
            self._cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, path: str, ctype: str, cache: str = "no-store",
                   cors: bool = False):
        try:
            with open(path, "rb") as fh:
                body = fh.read()
        except OSError:
            return self._json(404, {"error": "not found"})
        self._send_bytes(body, ctype, cache=cache, cors=cors)

    def _no_content(self):
        """204 with no body: the answer of an idempotent DELETE."""
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        if self.path.startswith(_CORS_PREFIXES):
            self._cors_headers()
        self.end_headers()

    # ---------------------------------------------------------------- verbs
    def do_OPTIONS(self):
        self.send_response(204)
        self._cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        if not authorized(path, parse_qs(urlsplit(self.path).query), self.headers):
            return self._unauthorized()
        try:
            if path in ("/", "/index.html"):
                return self._send_file(
                    os.path.join(WEB_DIR, "index.html"),
                    "text/html; charset=utf-8",
                )

            if path.startswith("/static/liveplay/"):
                return self._serve_player_ui(path[len("/static/liveplay/"):])

            if path.startswith("/static/"):
                return self._serve_static(path[len("/static/"):])

            if path == "/api/health":
                return self._health()

            if path == "/api/torrents":
                return self._list_torrents()

            # Session descriptor: lets another service check the token and the
            # player's configuration before embedding it in an iframe.
            if path == "/api/session":
                return self._session()

            m = re.fullmatch(r"/api/torrents/(%s)/(\d+)/subtitle-info" % HASH_RE, path)
            if m:
                return self._subtitle_info(m.group(1), int(m.group(2)))

            m = re.fullmatch(r"/api/torrents/(%s)/pieces" % HASH_RE, path)
            if m:
                return self._pieces(m.group(1))

            m = re.fullmatch(r"/stream/(%s)/(\d+)" % HASH_RE, path)
            if m:
                return self._stream(m.group(1), int(m.group(2)))

            m = re.fullmatch(r"/markers/(%s)/(\d+)" % HASH_RE, path)
            if m:
                return self._markers(m.group(1), int(m.group(2)))
            # Same resource under the collection-style path the player uses.
            m = re.fullmatch(r"/api/torrents/(%s)/(\d+)/markers" % HASH_RE, path)
            if m:
                return self._markers(m.group(1), int(m.group(2)))

            m = re.fullmatch(r"/thumb/(%s)/(\d+)" % HASH_RE, path)
            if m:
                return self._thumb(m.group(1), int(m.group(2)))

            # A frame of a library file: same ffmpeg path as the pair route,
            # addressed by the absolute path in base64url (like /hls/local/…).
            m = re.fullmatch(r"/thumb/local/([A-Za-z0-9_=-]+)", path)
            if m:
                return self._thumb_local(m.group(1))

            # The probe of a library file (real duration, chapters): the player
            # needs the total before the EVENT playlist covers the file.
            m = re.fullmatch(r"/markers/local/([A-Za-z0-9_=-]+)", path)
            if m:
                return self._markers_local(m.group(1))

            m = re.fullmatch(r"/api/torrents/(%s)/(\d+)/subtitles" % HASH_RE, path)
            if m:
                return self._subtitles(m.group(1), int(m.group(2)))
            m = re.fullmatch(r"/api/torrents/(%s)/(\d+)/subtitles\.vtt" % HASH_RE, path)
            if m:
                return self._subtitles_vtt(m.group(1), int(m.group(2)))

            m = re.fullmatch(r"/hls/(%s)/(\d+)/(.+)" % HASH_RE, path)
            if m:
                return self._hls(m.group(1), int(m.group(2)), m.group(3))

            # Library file already on disk: the same HLS pipeline with a local
            # source, addressed by the absolute path in base64url.
            m = re.fullmatch(r"/hls/local/([A-Za-z0-9_=-]+)/([^/]+)", path)
            if m:
                return self._hls_local(m.group(1), m.group(2))

            if path in LOCAL_API_PATHS:
                return self._local_api(path)

            return self._json(404, {"error": "not found"})
        except (BrokenPipeError, ConnectionResetError):
            return
        except TransmissionError as exc:
            self._json(502, {"error": str(exc)})
        except Exception as exc:  # never traceback on a bad request
            sys.stderr.write("error serving %s: %s: %s\n"
                             % (path, type(exc).__name__, exc))
            sys.stderr.flush()
            self._json(500, {"error": "internal error"})

    def do_POST(self):
        path = unquote(urlsplit(self.path).path)
        if not authorized(path, parse_qs(urlsplit(self.path).query), self.headers):
            return self._unauthorized()
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length < 0 or length > MAX_BODY:
            return self._json(413, {"error": "body too large"})
        raw = self.rfile.read(length) if length else b""

        try:
            if path == "/api/torrents":
                return self._add_torrent(raw)

            m = re.fullmatch(
                r"/api/torrents/(%s)/(pause|resume)" % HASH_RE, path
            )
            if m:
                hash_str, action = m.group(1), m.group(2)
                if action == "pause":
                    RPC.pause(hash_str)
                else:
                    RPC.resume(hash_str)
                return self._json(200, {"ok": True})

            m = re.fullmatch(r"/api/torrents/(%s)/(\d+)/translate" % HASH_RE, path)
            if m:
                return self._translate(m.group(1), int(m.group(2)))

            m = re.fullmatch(r"/api/torrents/(%s)/(\d+)/hls/seek" % HASH_RE, path)
            if m:
                return self._torrent_hls_seek(m.group(1), int(m.group(2)), raw)

            if path == LOCAL_TRANSLATE_PATH:
                return self._local_translate(raw)

            if path == LOCAL_HLS_SEEK_PATH:
                return self._local_hls_seek(raw)

            return self._json(404, {"error": "not found"})
        except KeyError:
            return self._json(404, {"error": "torrent not found"})
        except TransmissionError as exc:
            return self._json(502, {"error": str(exc)})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:
            sys.stderr.write("error on %s: %s: %s\n"
                             % (path, type(exc).__name__, exc))
            sys.stderr.flush()
            return self._json(500, {"error": "internal error"})

    # --------------------------------------------------------------- delete
    def do_DELETE(self):
        path = unquote(urlsplit(self.path).path)
        if not authorized(path, parse_qs(urlsplit(self.path).query), self.headers):
            return self._unauthorized()
        try:
            if path == LOCAL_SESSION_PATH:
                return self._local_session_delete()
            if path == LOCAL_HLS_STOP_PATH:
                return self._local_hls_stop()
            m = re.fullmatch(r"/api/torrents/(%s)/(\d+)/purge" % HASH_RE, path)
            if m:
                return self._purge_torrent_index(m.group(1), int(m.group(2)))
            m = re.fullmatch(r"/api/torrents/(%s)/(\d+)/hls" % HASH_RE, path)
            if m:
                return self._stop_hls_session(m.group(1), int(m.group(2)))
            m = re.fullmatch(r"/api/torrents/(%s)" % HASH_RE, path)
            if not m:
                return self._json(404, {"error": "not found"})
            return self._delete_torrent(m.group(1))
        except KeyError:
            return self._json(404, {"error": "torrent not found"})
        except TransmissionError as exc:
            return self._json(502, {"error": str(exc)})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:
            sys.stderr.write("error on %s: %s: %s\n"
                             % (path, type(exc).__name__, exc))
            sys.stderr.flush()
            return self._json(500, {"error": "internal error"})

    # --------------------------------------------------------------- static
    def _serve_static(self, name: str):
        return self._serve_file_from(WEB_DIR, name)

    def _serve_player_ui(self, name: str):
        # O bundle da lib (@ravileal/liveplay-player): o mesmo checador de nome e
        # o mesmo realpath jail, só com outra raiz. CORS porque o bundle é um
        # módulo ES: um host em outra origem precisa poder importá-lo.
        return self._serve_file_from(PLAYER_UI_DIR, name, cors=True)

    def _serve_file_from(self, directory: str, name: str, cors: bool = False):
        # Um nível de pasta é permitido (/static/fonts/<arquivo>.ttf); qualquer
        # outro segmento continua barrado, e o realpath abaixo prende o alvo
        # dentro do diretório base de qualquer jeito.
        if (not name or "\\" in name or name.startswith(".")
                or ".." in name.split("/")
                or not _STATIC_NAME_RE.match(name)):
            return self._json(404, {"error": "not found"})
        base = os.path.realpath(directory)
        target = os.path.realpath(os.path.join(base, name))
        if not target.startswith(base + os.sep):
            return self._json(404, {"error": "not found"})
        if not os.path.isfile(target):
            return self._json(404, {"error": "not found"})
        self._send_file(target, _font_type(target) or guess_type(target), cache="no-cache",
                        cors=cors)

    # ------------------------------------------------------------------ api
    def _add_torrent(self, raw: bytes):
        try:
            payload = json.loads(raw.decode("utf-8")) if raw else {}
        except (ValueError, UnicodeDecodeError):
            return self._json(400, {"error": "invalid json"})
        if not isinstance(payload, dict):
            return self._json(400, {"error": "invalid body"})
        magnet = payload.get("magnet")
        if not isinstance(magnet, str):
            return self._json(400, {"error": "magnet required"})
        magnet = magnet.strip()
        if not magnet.lower().startswith("magnet:?"):
            return self._json(400, {"error": "invalid magnet"})
        if "xt=urn:btih:" not in magnet.lower():
            return self._json(400, {"error": "invalid magnet"})

        try:
            t = RPC.add_magnet(magnet)
        except ValueError:
            return self._json(400, {"error": "invalid magnet"})
        except TransmissionError as exc:
            return self._json(400, {"error": str(exc)})

        return self._json(200, {
            "hash": t.get("hashString", ""),
            "id": t.get("id", 0),
            "name": t.get("name", ""),
        })

    def _list_torrents(self):
        out = []
        for t in RPC.torrents():
            out.append({
                "hash": t.get("hashString", ""),
                "id": t.get("id", 0),
                "name": t.get("name", ""),
                "percentDone": t.get("percentDone", 0),
                "rateDownload": t.get("rateDownload", 0),
                "rateUpload": t.get("rateUpload", 0),
                "eta": t.get("eta", -1),
                "status": t.get("status", 0),
                "sizeWhenDone": t.get("sizeWhenDone", 0),
                "leftUntilDone": t.get("leftUntilDone", 0),
                "peersConnected": t.get("peersConnected", 0),
                "sequentialDownload": bool(t.get("sequential_download", t.get("sequentialDownload", False))),
                "files": t.get("files", []),
            })
        self._json(200, {"torrents": out})

    def _delete_torrent(self, hash_str: str):
        t = RPC.torrent(hash_str)
        for f in t.get("files") or []:
            try:
                ENGINE.stop_hls(hash_str, int(f.get("index", 0)))
            except Exception:  # no remuxer running for this file
                pass

        RPC.remove(hash_str, delete_data=True)
        self._remove_hls_files(hash_str, t.get("hashString") or hash_str)
        self._json(200, {"ok": True, "deleted": True})

    def _remove_hls_files(self, hash_str: str, resolved: str):
        root = os.path.abspath(ENGINE.hls_dir)
        prefixes = (str(hash_str) + "_", str(resolved) + "_")
        try:
            entries = list(os.scandir(root))
        except OSError:
            return
        for entry in entries:
            if not entry.name.startswith(prefixes):
                continue
            try:
                if entry.is_dir(follow_symlinks=False):
                    shutil.rmtree(entry.path)
                else:
                    os.unlink(entry.path)
            except OSError as exc:
                sys.stderr.write("could not remove %s: %s\n"
                                 % (entry.path, exc))
                sys.stderr.flush()

    def _pieces(self, hash_str: str):
        try:
            t = RPC.torrent(hash_str)
        except KeyError:
            return self._json(404, {"error": "torrent not found"})
        self._json(200, {
            "pieceCount": t.get("pieceCount", 0),
            "pieceSize": t.get("pieceSize", 0),
            "bitfield": t.get("pieces", "") or "",
        })

    def _health(self):
        """Liveness plus the two versions this build speaks.

        `ok` stays first and keeps its old meaning, so a caller that only reads
        `ok` (the compose healthcheck, the smoke script) is unaffected.
        `version` is the release the image was cut from, `contract` the integer
        revision of the HTTP surface — see CONTRACT.md > Versionamento. The
        same two numbers travel in response headers (`X-Player-Version` and
        `X-Player-Contract`) so a gate can reject a stale/mismatched player
        without parsing the body or trusting only the HTTP status.
        """
        self._json(200, {"ok": True, "version": VERSION, "contract": CONTRACT},
                   extra_headers={"X-Player-Version": VERSION,
                                  "X-Player-Contract": str(CONTRACT)})

    def _session(self):
        """What another service needs to know before embedding the player.

        ``translator_available`` is the cheap, no-model-load answer to "can this
        container translate right now": a slim image (no local model) reports
        ``false`` in ``local`` mode, and ``true`` in ``http`` mode with a URL.
        """
        self._json(200, {
            "ok": True,
            "sub_translate": SUB_TRANSLATE_MODE,
            "translator_mode": TRANSLATOR_MODE,
            "translator_available": bool(ENGINE and ENGINE.translator_available()),
            "version": VERSION,
        })

    def _subtitle_not_ready(self, exc: SubtitleNotReady):
        retry_after = getattr(exc, "retry_after", None) or SUBTITLE_FULL_RETRY_AFTER
        try:
            retry_after = int(retry_after)
        except (TypeError, ValueError):
            retry_after = 2
        self._json(503, {"error": "subtitle not ready", "retryAfter": retry_after},
                   extra_headers={"Retry-After": str(retry_after)})

    def _subtitle_info(self, hash_str: str, index: int):
        """Embedded tracks of one file: what a caller inspects before asking
        for translation. Same probe the segmenter uses, so both agree."""
        assert ENGINE is not None
        try:
            info = ENGINE.subtitle_info(hash_str, index)
        except SubtitleNotReady as exc:
            return self._subtitle_not_ready(exc)
        except (KeyError, IndexError, FileNotFoundError):
            return self._json(404, {"error": "file not found"})
        self._json(200, info)

    def _translate(self, hash_str: str, index: int):
        """Switch live pt-BR translation on for this (torrent, file) pair.

        Idempotent. 404 when the pair does not exist, 409 when there is no text
        track (or no translator at all), 503 while the file is still being
        probed — the caller can simply ask again.
        """
        assert ENGINE is not None
        try:
            playlist = ENGINE.enable_translation(hash_str, index)
        except TranslatorUnavailable as exc:
            return self._json(409, {"error": exc.code})
        except NoTextSubtitleTrack:
            return self._json(409, {"error": "no_text_track"})
        except SubtitleNotReady as exc:
            return self._subtitle_not_ready(exc)
        except (KeyError, IndexError, FileNotFoundError):
            return self._json(404, {"error": "file not found"})
        self._json(200, {"enabled": True, "playlist": playlist})
        # Warm the whole translated document off the request path: the first
        # switch to "Português (auto)" would otherwise wait for the whole
        # ~20 s translation. Best effort and idempotent.
        threading.Thread(
            target=_preextract_subtitles,
            args=(ENGINE, hash_str, index),
            name="subtitle-pre-extract-%s" % hash_str,
            daemon=True,
        ).start()

    # --------------------------------------------------------------- stream
    def _file_meta(self, hash_str: str, index: int):
        t = RPC.torrent(hash_str)
        files = t.get("files") or []
        if index < 0 or index >= len(files):
            raise KeyError(index)
        return t, files[index]

    def _stream(self, hash_str: str, index: int):
        try:
            _torrent, meta = self._file_meta(hash_str, index)
        except KeyError:
            return self._json(404, {"error": "file not found"})

        total = int(meta.get("length", 0) or 0)
        ctype = guess_type(meta.get("name", ""))

        rng = parse_range(self.headers.get("Range", ""), total)
        if rng == "invalid":
            self.send_response(416)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Range", "bytes */%d" % total)
            self.send_header("Content-Length", "0")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return

        if rng is None:
            start, end, status = 0, total - 1, 200
        else:
            start, end = rng
            status = 206

        length = end - start + 1

        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        # 206 carries the selected range length (browsers/curl rely on it);
        # 200 carries the whole file, as the contract requires.
        self.send_header("Content-Length", str(length))
        if status == 206:
            self.send_header("Content-Range",
                             "bytes %d-%d/%d" % (start, end, total))
        self.send_header("Cache-Control", "no-store")
        self._cors_headers()
        self.end_headers()

        remaining = length
        try:
            for chunk in ENGINE.stream_chunks(hash_str, index, start):
                if not chunk:
                    continue
                if len(chunk) > remaining:
                    chunk = chunk[:remaining]
                self.wfile.write(chunk)
                self.wfile.flush()
                remaining -= len(chunk)
                if remaining <= 0:
                    break
        except (BrokenPipeError, ConnectionResetError):
            # Player seeks / closes produce these on every request; not an error.
            return
        except TimeoutError:
            sys.stderr.write("stream timeout %s/%d\n" % (hash_str, index))
            sys.stderr.flush()
            return
        except OSError as exc:
            sys.stderr.write("stream aborted %s/%d: %s\n"
                             % (hash_str, index, exc))
            sys.stderr.flush()
            return

    # ----------------------------------------------------- markers / thumbs
    def _markers_payload(self, hash_str: str, index: int, name: str, info: dict) -> dict:
        return {
            "hash": hash_str,
            "index": index,
            "name": name,
            "duration": info.get("duration", 0),
            "source": info.get("source", "unavailable"),
            "markers": info.get("markers", []),
            "chapters": info.get("chapters", info.get("markers", [])),
            "intro": info.get("intro"),
            "outro": info.get("outro"),
        }

    def _markers(self, hash_str: str, index: int):
        assert ENGINE is not None
        try:
            _torrent, meta = self._file_meta(hash_str, index)
            info = ENGINE.markers(hash_str, index)
        except (KeyError, IndexError, FileNotFoundError):
            return self._json(404, {"error": "file not found"})
        self._json(200, self._markers_payload(hash_str, index, meta.get("name", ""), info))

    def _markers_local(self, ref: str):
        """`/markers/local/<ref>`: the probe of a library file (duration, chapters).

        The pair route answers the same thing for a torrent. A library file has
        no torrent to ask, and the player needs the real total (the EVENT
        playlist only reports what the remuxer has already produced), so the
        ref-addressed sibling exists for the same reason `/thumb/local/…` does.
        """
        key, error = self._local_source(ref)
        if error is not None:
            return error()
        assert key is not None
        assert ENGINE is not None
        try:
            info = ENGINE.markers(key, 0)
            name = os.path.basename(ENGINE.file_path(key, 0))
        except (KeyError, IndexError, FileNotFoundError):
            return self._json(404, {"error": "file not found"})
        self._json(200, self._markers_payload(key, 0, name, info))

    def _thumb_args(self):
        """`?t=<seconds>&w=<px>` → ``(position, width)``, or ``None`` after a 400.

        Shared by the torrent pair route and the library route so the two accept
        exactly the same query (``w`` absent means the engine default).
        """
        query = parse_qs(urlsplit(self.path).query)
        raw_t = (query.get("t") or ["0"])[0]
        try:
            position = float(raw_t)
        except (TypeError, ValueError):
            self._json(400, {"error": "invalid t"})
            return None
        if not math.isfinite(position) or position < 0:
            self._json(400, {"error": "invalid t"})
            return None

        width = None
        if "w" in query:
            try:
                width = int((query.get("w") or ["0"])[0])
            except (TypeError, ValueError):
                self._json(400, {"error": "invalid w"})
                return None
        return position, width

    def _send_thumb(self, key: str, index: int, position: float, width):
        """Ask the engine for one frame and answer it as a cacheable JPEG."""
        assert ENGINE is not None
        try:
            if width is None:
                body = ENGINE.thumbnail(key, index, position)
            else:
                body = ENGINE.thumbnail(key, index, position, width)
        except (KeyError, IndexError, FileNotFoundError):
            return self._json(404, {"error": "thumbnail not available"})
        except ValueError:
            return self._json(400, {"error": "invalid t"})
        self._send_bytes(body, "image/jpeg", cache="public, max-age=86400")

    def _thumb(self, hash_str: str, index: int):
        args = self._thumb_args()
        if args is None:
            return
        try:
            self._file_meta(hash_str, index)
        except (KeyError, IndexError):
            return self._json(404, {"error": "thumbnail not available"})
        self._send_thumb(hash_str, index, *args)

    def _thumb_local(self, ref: str):
        """`/thumb/local/<ref>?t=&w=`: one frame of a file in the library.

        The ref is validated exactly like `/hls/local/…` (403 outside_library,
        404 not_found) and the frame comes from the same ffmpeg call the pair
        route uses — the engine only needs the file registered, which
        `_local_source` does.
        """
        key, error = self._local_source(ref)
        if error is not None:
            return error()
        args = self._thumb_args()
        if args is None:
            return
        assert key is not None
        self._send_thumb(key, 0, *args)

    # ------------------------------------------------------------ subtitles
    def _subtitles(self, hash_str: str, index: int):
        """Every embedded text subtitle track of the file, for the player menu.

        A probe failure is not an error for the player: an empty list simply
        hides the subtitle menu, exactly like a file without subtitles.
        """
        assert ENGINE is not None
        try:
            self._file_meta(hash_str, index)
        except KeyError:
            return self._json(404, {"error": "file not found"})
        try:
            tracks = ENGINE.subtitle_tracks(hash_str, index)
        except Exception as exc:  # noqa: BLE001 - a probe must not break playback
            sys.stderr.write("subtitle list failed for %s/%d: %s: %s\n"
                             % (hash_str, index, type(exc).__name__, exc))
            sys.stderr.flush()
            tracks = []
        if not isinstance(tracks, list):
            tracks = []
        self._json(200, {"tracks": tracks})

    def _subtitles_vtt(self, hash_str: str, index: int):
        """One complete WebVTT document for a track id (?id=), absolute cues."""
        assert ENGINE is not None
        query = parse_qs(urlsplit(self.path).query)
        track_id = (query.get("id") or [""])[0].strip()
        try:
            self._file_meta(hash_str, index)
        except KeyError:
            return self._json(404, {"error": "file not found"})
        if not track_id:
            return self._json(404, {"error": "subtitle not found"})
        try:
            body = ENGINE.subtitle_vtt_document(hash_str, index, track_id)
        except SubtitleTrackNotFound:
            return self._json(404, {"error": "subtitle not found"})
        except SubtitleNotReady as exc:
            return self._subtitle_not_ready(exc)
        except (KeyError, IndexError):
            return self._json(404, {"error": "file not found"})
        self._send_bytes(body, "text/vtt; charset=utf-8", cache="no-store")

    # ------------------------------------------------------------------ hls
    def _segment_not_ready(self):
        """503 + Retry-After: the fragment is not on disk *yet*.

        hls.js retries a 503 (it honours ``Retry-After``), whereas a 404/500 on
        a fragment aborts the whole playback. The engine already waited
        ``SEGMENT_WAIT_TIMEOUT`` for the pieces, so the player just asks again.
        """
        try:
            retry_after = int(SEGMENT_RETRY_AFTER)
        except (TypeError, ValueError):
            retry_after = 2
        self._json(503, {"error": "segment not ready", "retryAfter": retry_after},
                   extra_headers={"Retry-After": str(retry_after)})

    def _waiting_for_data(self, hash_str: str):
        """503 + Retry-After: the playlist needs the first piece, still missing.

        Same retry hint as a missing fragment — hls.js only reads the status and
        ``Retry-After`` — but the body carries the torrent's own numbers, so the
        UI can say *why* the picture is frozen instead of leaving a black
        rectangle counting nothing. Best effort: a failing RPC never changes the
        status code, it only leaves the numbers at zero.
        """
        percent = 0.0
        peers = 0
        if RPC is not None:
            try:
                torrent = RPC.torrent(hash_str) or {}
            except (KeyError, TransmissionError):
                torrent = {}
            try:
                percent = float(torrent.get("percentDone") or 0)
            except (TypeError, ValueError):
                percent = 0.0
            if not math.isfinite(percent):
                percent = 0.0
            percent = min(1.0, max(0.0, percent))
            try:
                peers = int(torrent.get("peersConnected") or 0)
            except (TypeError, ValueError):
                peers = 0
            peers = max(0, peers)
        try:
            retry_after = int(SEGMENT_RETRY_AFTER)
        except (TypeError, ValueError):
            retry_after = 2
        self._json(503,
                   {"error": "waiting_for_data",
                    "percentDone": round(percent, 6),
                    "peers": peers},
                   extra_headers={"Retry-After": str(retry_after)})

    def _hls(self, hash_str: str, index: int, name: str, local: bool = False):
        assert ENGINE is not None
        if (not name or "/" in name or "\\" in name
                or ".." in name or name.startswith(".")):
            return self._json(404, {"error": "not found"})
        try:
            ENGINE.ensure_hls(hash_str, index)
            # ffmpeg 7.1 never writes EXT-X-MEDIA TYPE=SUBTITLES, so the master
            # playlist is synthesised by the engine and served from memory.
            if name == "master.m3u8":
                return self._send_bytes(
                    ENGINE.master_playlist(hash_str, index).encode("utf-8"),
                    "application/vnd.apple.mpegurl", cache="no-store")
            # Real-time translated rendition: the ffmpeg subtitle playlist with
            # its URIs rewritten, and each segment translated when requested.
            if name == "index_vtt_pt.m3u8":
                return self._send_bytes(
                    ENGINE.subtitle_playlist(hash_str, index).encode("utf-8"),
                    "application/vnd.apple.mpegurl", cache="no-store")
            # Source rendition: built from the subtitle segmenter's own list, so
            # it answers even for a fully downloaded file (no video remuxer).
            if name == "index_vtt.m3u8":
                return self._send_bytes(
                    ENGINE.subtitle_playlist(hash_str, index, translated=False)
                    .encode("utf-8"),
                    "application/vnd.apple.mpegurl", cache="no-store")
            # The video EVENT playlist is served filtered: only fragments that
            # already exist are advertised, so the player never waits for a
            # segment that is still being produced. Waiting here covers a slow
            # start (ffmpeg has not written any playlist yet).
            if name == "index.m3u8":
                body = ENGINE.served_playlist(hash_str, index).encode("utf-8")
                return self._send_bytes(
                    body, "application/vnd.apple.mpegurl", cache="no-store")
            if name.endswith(".pt.vtt"):
                # Mark live fragment activity before waiting for the source cue:
                # the whole-document translation pass yields to these requests.
                touch = getattr(ENGINE, "touch_fragment_activity", None)
                if callable(touch):
                    touch()
                ENGINE.hls_ready_file(hash_str, index,
                                      name[:-len(".pt.vtt")] + ".vtt")
                return self._send_bytes(
                    ENGINE.translated_vtt(hash_str, index, name),
                    "text/vtt; charset=utf-8", cache="no-store")
            # Segments, the fMP4 init and subtitle cues: wait (bounded) for
            # ffmpeg to produce them instead of answering 404 immediately.
            path = ENGINE.hls_ready_file(hash_str, index, name)
        except (FileNotFoundError, KeyError):
            if local:
                # A library file that is still there is just being remuxed
                # (503 + retry); one that vanished is a permanent 404.
                try:
                    path = ENGINE.file_path(hash_str, index)
                except (KeyError, IndexError):
                    return self._json(404, {"error": "not_found"})
                if not os.path.isfile(path):
                    return self._json(404, {"error": "not_found"})
                return self._segment_not_ready()
            # Tell "this torrent/file does not exist" (404, permanent) from
            # "ffmpeg has not produced it yet" (503, retry). The check costs one
            # RPC and only runs on the failing path.
            if RPC is not None:
                try:
                    self._file_meta(hash_str, index)
                except KeyError:
                    return self._json(404, {"error": "file not found"})
                except TransmissionError:
                    pass        # a flaky RPC is not proof the file is gone
            # The video EVENT playlist exists only after the first piece is on
            # disk: this is the "torrent at 0%" case the UI has to explain.
            if name == "index.m3u8":
                return self._waiting_for_data(hash_str)
            return self._segment_not_ready()
        except IndexError:
            return self._json(404, {"error": "file not found"})
        except TransmissionError as exc:
            return self._json(502, {"error": str(exc)})

        if not path or not os.path.isfile(path):
            return self._segment_not_ready()

        if name.endswith(".m3u8"):
            return self._send_file(
                path, "application/vnd.apple.mpegurl", cache="no-store")
        if name.endswith(".vtt"):
            return self._send_file(path, "text/vtt; charset=utf-8", cache="no-store")
        return self._send_file(path, "video/mp4", cache="no-store")

    # ------------------------------------------------------- local library
    def _local_source(self, ref: str):
        """Register the ref's file in the engine → (hash, 0) or a JSON error."""
        assert ENGINE is not None
        try:
            target = library_file(decode_local_ref(ref))
            return ENGINE.register_local(target), None
        except OutsideLibrary as exc:
            return None, lambda exc=str(exc): self._json(403, {"error": "outside_library",
                                                               "path": exc})
        except LocalNotFound:
            return None, lambda: self._json(404, {"error": "not_found"})
        except LocalPathError:
            return None, lambda: self._json(404, {"error": "not_found"})
        except OSError:
            return None, lambda: self._json(404, {"error": "not_found"})

    def _hls_local(self, ref: str, name: str):
        """`/hls/local/<ref>/…`: the torrent HLS route over a library file."""
        key, error = self._local_source(ref)
        if error is not None:
            return error()
        assert key is not None
        return self._hls(key, 0, name, local=True)

    def _local_api(self, path: str):
        """Subtitle answers for a library file (`?ref=<base64url>`).

        Same three shapes the torrent pair routes give — the list the menu
        draws, the whole WebVTT document, and the probe a stack caller reads.
        """
        assert ENGINE is not None
        query = parse_qs(urlsplit(self.path).query)
        ref = (query.get("ref") or [""])[0]
        key, error = self._local_source(ref)
        if error is not None:
            return error()
        assert key is not None

        if path == "/api/local/subtitles":
            try:
                tracks = ENGINE.subtitle_tracks(key, 0)
            except Exception as exc:  # noqa: BLE001 - a probe must not break playback
                sys.stderr.write("local subtitle list failed for %s: %s: %s\n"
                                 % (key, type(exc).__name__, exc))
                sys.stderr.flush()
                tracks = []
            return self._json(200, {"tracks": tracks})

        if path == "/api/local/subtitles.vtt":
            track_id = (query.get("id") or [""])[0].strip()
            if not track_id:
                return self._json(404, {"error": "subtitle not found"})
            try:
                body = ENGINE.subtitle_vtt_document(key, 0, track_id)
            except SubtitleTrackNotFound:
                return self._json(404, {"error": "subtitle not found"})
            except SubtitleNotReady as exc:
                return self._subtitle_not_ready(exc)
            return self._send_bytes(body, "text/vtt; charset=utf-8", cache="no-store")

        # /api/local/subtitle-info
        try:
            return self._json(200, ENGINE.subtitle_info(key, 0))
        except SubtitleNotReady as exc:
            return self._subtitle_not_ready(exc)
        except (KeyError, IndexError, FileNotFoundError):
            return self._json(404, {"error": "file not found"})

    def _local_session_delete(self):
        """`DELETE /api/local/session?ref=…`: stop a library file's session and drop its cache.

        The tracker deletes an episode's file and then tells the player to
        forget it, so the file itself is normally already gone and a stat would
        fail: the ref decodes to a path and the engine derives the session key
        from the path alone. The answer is therefore idempotent — 204 whether
        the file was being transcoded, had only a leftover cache, or was never
        seen at all — because "already stopped" is exactly what the caller
        wants and a 404 would keep it parked in a pending state forever. Only a
        ref that cannot be turned into a path at all is a 400, and a bad token
        is the usual 401 from the gate these routes already sit behind.
        """
        assert ENGINE is not None
        ref = (parse_qs(urlsplit(self.path).query).get("ref") or [""])[0].strip()
        if not ref:
            return self._json(400, {"error": "ref required"})
        try:
            target = decode_local_ref(ref)
        except LocalPathError:
            return self._json(400, {"error": "invalid ref"})
        try:
            ENGINE.forget_local(target)
        except Exception as exc:  # noqa: BLE001 - a failed purge is not a failed delete
            sys.stderr.write("could not forget local session %s: %s: %s\n"
                             % (target, type(exc).__name__, exc))
            sys.stderr.flush()
        return self._no_content()

    def _stop_hls_session(self, hash_str: str, index: int):
        """`DELETE /api/torrents/{hash}/{index}/hls`: stop one session's ffmpeg.

        The player sends this when its session closes (item 4), so the
        transcode dies in seconds instead of waiting out the 600 s idle
        timeout. Only the processes stop: the session output stays on disk
        for a fast reopen. Idempotent 204 — "already stopped" is the answer
        the caller wants, and the usual token gate applies.
        """
        assert ENGINE is not None
        ENGINE.stop_session(hash_str, index)
        return self._no_content()

    def _purge_torrent_index(self, hash_str: str, index: int):
        """`DELETE /api/torrents/{hash}/{index}/purge`: purge one index's session.

        The per-index sibling of `DELETE /api/local/session`, for a file of a
        pack torrent: the tracker drops one episode and tells the player to
        forget that index — its ffmpeg processes stop, `{hash}_{index}` and
        `{hash}_{index}_thumbs` leave `HLS_DIR`, and the cached answers for
        the pair are dropped, so a deleted episode's thumbnails cannot be
        served again. Unlike `DELETE /api/torrents/{hash}` the torrent stays
        in Transmission untouched (no remove, no `files-wanted` change) and
        the payload file is not deleted. Idempotent 204 — "already gone" is
        exactly what the caller wants — behind the usual token gate.
        """
        assert ENGINE is not None
        ENGINE.purge_torrent_index(hash_str, index)
        return self._no_content()

    def _local_hls_stop(self):
        """`DELETE /api/local/hls?ref=…`: stop a library file's ffmpeg processes.

        The non-purging sibling of `DELETE /api/local/session`: same ref
        rules (400 only for a missing/undecodable ref, 204 even when nothing
        was running), but the registration and the HLS output stay put.
        """
        assert ENGINE is not None
        ref = (parse_qs(urlsplit(self.path).query).get("ref") or [""])[0].strip()
        if not ref:
            return self._json(400, {"error": "ref required"})
        try:
            target = decode_local_ref(ref)
        except LocalPathError:
            return self._json(400, {"error": "invalid ref"})
        for key in {ENGINE.local_hash(target),
                    ENGINE.local_hash(os.path.realpath(target))}:
            ENGINE.stop_session(key, 0)
        return self._no_content()

    def _seek_seconds(self, raw: bytes):
        """Parse the seek-demand body `{"seconds": <number >= 0>}`.

        Answers 400 itself and returns None when the body is not valid JSON or
        the seconds value is not a finite non-negative number.
        """
        try:
            payload = json.loads(raw.decode("utf-8")) if raw else {}
        except (ValueError, UnicodeDecodeError):
            self._json(400, {"error": "invalid json"})
            return None
        if not isinstance(payload, dict):
            self._json(400, {"error": "invalid json"})
            return None
        seconds = payload.get("seconds")
        if isinstance(seconds, bool) or not isinstance(seconds, (int, float)):
            self._json(400, {"error": "invalid seconds"})
            return None
        value = float(seconds)
        if not math.isfinite(value) or value < 0:
            self._json(400, {"error": "invalid seconds"})
            return None
        return value

    def _torrent_hls_seek(self, hash_str: str, index: int, raw: bytes):
        """`POST /api/torrents/{hash}/{index}/hls/seek`: viewer's seek demand.

        No live session is an idempotent no-op: the answer is still 200 ok.
        """
        assert ENGINE is not None
        seconds = self._seek_seconds(raw)
        if seconds is None:
            return
        ENGINE.hls_seek_demand(hash_str, index, seconds)
        return self._json(200, {"ok": True})

    def _local_hls_seek(self, raw: bytes):
        """`POST /api/local/hls/seek?ref=…`: seek demand for a library file."""
        assert ENGINE is not None
        ref = (parse_qs(urlsplit(self.path).query).get("ref") or [""])[0].strip()
        if not ref:
            return self._json(400, {"error": "ref required"})
        try:
            decode_local_ref(ref)
        except LocalPathError:
            return self._json(400, {"error": "invalid ref"})
        seconds = self._seek_seconds(raw)
        if seconds is None:
            return
        key, error = self._local_source(ref)
        if error is not None:
            return error()
        assert key is not None
        ENGINE.hls_seek_demand(key, 0, seconds)
        return self._json(200, {"ok": True})

    def _local_translate(self, raw: bytes):
        """`POST /api/local/translate` body `{"ref": "<base64url>"}` (or `{"path": …}`)."""
        assert ENGINE is not None
        try:
            payload = json.loads(raw.decode("utf-8")) if raw else {}
        except (ValueError, UnicodeDecodeError):
            return self._json(400, {"error": "invalid json"})
        if not isinstance(payload, dict):
            return self._json(400, {"error": "invalid body"})
        ref = payload.get("ref")
        if not isinstance(ref, str) or ref.strip() == "":
            ref = base64.urlsafe_b64encode(
                str(payload.get("path") or "").encode("utf-8")).decode("ascii").rstrip("=")
        key, error = self._local_source(ref)
        if error is not None:
            return error()
        assert key is not None
        try:
            playlist = ENGINE.enable_translation(key, 0)
        except TranslatorUnavailable as exc:
            return self._json(409, {"error": exc.code})
        except NoTextSubtitleTrack:
            return self._json(409, {"error": "no_text_track"})
        except SubtitleNotReady as exc:
            return self._subtitle_not_ready(exc)
        return self._json(200, {"enabled": True, "playlist": playlist})

    # ------------------------------------------------------------------ log
    def log_request(self, code="-", size="-"):
        sys.stderr.write('%s "%s %s" %s %s\n'
                         % (self.address_string(), self.command,
                            self.path, code, size))
        sys.stderr.flush()

    def log_error(self, fmt, *args):
        sys.stderr.write("http error: " + (fmt % args) + "\n")
        sys.stderr.flush()


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionResetError)):
            return
        sys.stderr.write("connection error from %s: %s: %s\n"
                         % (client_address[0], type(exc).__name__, exc))
        sys.stderr.flush()


def main():
    global RPC, ENGINE
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stderr,
    )
    if VERSION == "0.0.0" or CONTRACT == 0:
        logging.getLogger("torrent-play").warning(
            "VERSION/CONTRACT missing or unreadable (version=%s contract=%s): "
            "/api/health reports the fallback", VERSION, CONTRACT)
    RPC = Transmission(
        os.environ.get("TRANSMISSION_URL",
                       "http://transmission:9091/transmission/rpc"),
        os.environ.get("TRANSMISSION_USER", ""),
        os.environ.get("TRANSMISSION_PASS", ""),
    )
    ENGINE = StreamEngine(RPC, DOWNLOAD_DIR, HLS_DIR, SELF_URL, PLAYER_TOKEN)

    # Best effort: make sequential download the session default as well, so
    # torrents added outside this app still download from the start.
    try:
        RPC.call("session-set", {"sequential_download": True})
    except TransmissionError as exc:
        logging.getLogger("torrent-play").warning(
            "could not enable sequential download by default: %s", exc)

    httpd = Server(("0.0.0.0", LISTEN_PORT), Handler)
    sys.stderr.write("listening on 0.0.0.0:%d (web=%s, downloads=%s, "
                     "version=%s, contract=%d)\n"
                     % (LISTEN_PORT, WEB_DIR, DOWNLOAD_DIR, VERSION, CONTRACT))
    sys.stderr.flush()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        if ENGINE is not None:
            close_engine = getattr(ENGINE, "close", None)
            if callable(close_engine):
                close_engine()


if __name__ == "__main__":
    main()
