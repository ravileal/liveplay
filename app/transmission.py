"""Minimal Transmission RPC client (standard library only).

Implements the exact interface required by CONTRACT.md:

    Transmission(url, user="", password="")
    .call(method, arguments=None) -> dict
    .add_magnet(magnet) -> dict
    .torrents() -> list[dict]
    .torrent(hash_str) -> dict
    .set_sequential(hash_str, on=True) -> None
    .pause(hash_str) / .resume(hash_str) -> None
    .remove(hash_str, delete_data=True) -> None

The classic 409 / X-Transmission-Session-Id handshake is handled transparently
(one retry).  Torrent `files` and `fileStats` are merged by index into a single
list of file dicts; `pieces` is left as the raw base64 bitfield string.
"""

from __future__ import annotations

import base64
import json
import threading
import time
import urllib.error
import urllib.request

TORRENT_FIELDS = [
    "id",
    "hashString",
    "name",
    "percentDone",
    "rateDownload",
    "rateUpload",
    "eta",
    "status",
    "sizeWhenDone",
    "leftUntilDone",
    "peersConnected",
    "downloadDir",
    "pieceCount",
    "pieceSize",
    "pieces",
    "sequentialDownload",
    "sequential_download",
    "files",
    "fileStats",
]

METADATA_TIMEOUT = 60.0


class TransmissionError(RuntimeError):
    """Raised when the RPC endpoint answers with an error."""


class Transmission:
    def __init__(self, url: str, user: str = "", password: str = ""):
        self.url = url
        self.user = user or ""
        self.password = password or ""
        self.session_id = ""
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ rpc
    def call(self, method: str, arguments: dict | None = None) -> dict:
        payload = json.dumps(
            {"method": method, "arguments": arguments or {}}
        ).encode("utf-8")

        with self._lock:
            for attempt in range(2):
                req = urllib.request.Request(self.url, data=payload, method="POST")
                req.add_header("Content-Type", "application/json")
                req.add_header("Accept", "application/json")
                if self.session_id:
                    req.add_header("X-Transmission-Session-Id", self.session_id)
                if self.user or self.password:
                    token = base64.b64encode(
                        ("%s:%s" % (self.user, self.password)).encode("utf-8")
                    ).decode("ascii")
                    req.add_header("Authorization", "Basic " + token)

                try:
                    with urllib.request.urlopen(req, timeout=30) as resp:
                        sid = resp.headers.get("X-Transmission-Session-Id")
                        if sid:
                            self.session_id = sid
                        body = resp.read()
                except urllib.error.HTTPError as exc:
                    sid = None
                    if exc.headers is not None:
                        sid = exc.headers.get("X-Transmission-Session-Id")
                    try:
                        detail = exc.read().decode("utf-8", "replace")[:200]
                    except Exception:
                        detail = ""
                    exc.close()
                    if exc.code == 409 and sid and attempt == 0:
                        self.session_id = sid
                        continue
                    raise TransmissionError(
                        "%s: HTTP %d %s" % (method, exc.code, detail)
                    ) from None
                except urllib.error.URLError as exc:
                    raise TransmissionError(
                        "%s: %s" % (method, exc.reason)
                    ) from None
                except OSError as exc:
                    raise TransmissionError("%s: %s" % (method, exc)) from None

                try:
                    data = json.loads(body.decode("utf-8", "replace"))
                except ValueError:
                    raise TransmissionError(
                        "%s: invalid JSON from RPC" % method
                    ) from None

                result = data.get("result") or ""
                if result != "success":
                    raise TransmissionError(
                        "%s: %s" % (method, result or "rpc error")
                    )
                return data.get("arguments") or {}

            raise TransmissionError("%s: session id negotiation failed" % method)

    # ------------------------------------------------------------- accessors
    def torrents(self) -> list[dict]:
        args = self.call("torrent-get", {"fields": TORRENT_FIELDS})
        return [self._normalize(t) for t in args.get("torrents") or []]

    def torrent(self, hash_str: str) -> dict:
        args = self.call(
            "torrent-get", {"ids": [hash_str], "fields": TORRENT_FIELDS}
        )
        wanted = (hash_str or "").lower()
        for t in args.get("torrents") or []:
            if str(t.get("hashString", "")).lower() == wanted:
                return self._normalize(t)
        raise KeyError(hash_str)

    # --------------------------------------------------------------- actions
    def add_magnet(self, magnet: str) -> dict:
        magnet = (magnet or "").strip()
        if not magnet.lower().startswith("magnet:"):
            raise ValueError("invalid magnet")

        res = self.call(
            "torrent-add", {"filename": magnet, "paused": False}
        )
        added = res.get("torrent-added") or res.get("torrent-duplicate")
        if not added:
            raise TransmissionError("torrent-add returned no torrent")

        hash_str = added.get("hashString") or ""
        if not hash_str:
            raise TransmissionError("torrent-add returned no hash")

        self.set_sequential(hash_str, True)

        deadline = time.time() + METADATA_TIMEOUT
        torrent = None
        while True:
            try:
                torrent = self.torrent(hash_str)
            except KeyError:
                torrent = None
            if torrent is not None and torrent.get("files"):
                break
            if time.time() >= deadline:
                break
            time.sleep(0.5)

        if torrent is None:
            # The torrent exists in the session but is not listable yet; return
            # the minimal descriptor handed back by torrent-add.
            torrent = self._normalize(
                {
                    "id": added.get("id", 0),
                    "hashString": hash_str,
                    "name": added.get("name", ""),
                    "files": [],
                    "fileStats": [],
                }
            )
        return torrent

    def set_sequential(self, hash_str: str, on: bool = True) -> None:
        self.call(
            "torrent-set", {"ids": [hash_str], "sequential_download": bool(on)}
        )

    def pause(self, hash_str: str) -> None:
        self.call("torrent-stop", {"ids": [hash_str]})

    def resume(self, hash_str: str) -> None:
        self.call("torrent-start", {"ids": [hash_str]})
        # torrent-start does not preserve the per-torrent flag in every
        # Transmission build, so re-assert it after starting.
        self.set_sequential(hash_str, True)

    def remove(self, hash_str: str, delete_data: bool = True) -> None:
        self.call(
            "torrent-remove",
            {"ids": [hash_str], "delete-local-data": bool(delete_data)},
        )

    # --------------------------------------------------------------- helpers
    @staticmethod
    def _normalize(t: dict) -> dict:
        files = t.get("files") or []
        stats = t.get("fileStats") or []
        merged = []
        offset = 0
        for i, f in enumerate(files):
            st = stats[i] if i < len(stats) else {}
            bytes_done = st.get("bytesCompleted", f.get("bytesCompleted", 0))
            length = int(f.get("length", 0) or 0)
            # Transmission 4.1.3 does not populate a per-file `offset` in
            # torrent-get, so derive it from the previous files' lengths.
            merged.append(
                {
                    "index": i,
                    "name": f.get("name", ""),
                    "length": length,
                    "bytesCompleted": int(bytes_done or 0),
                    "wanted": bool(st.get("wanted", True)),
                    "offset": offset,
                    "begin_piece": int(f.get("begin_piece", 0) or 0),
                    "end_piece": int(f.get("end_piece", 0) or 0),
                }
            )
            offset += length
        out = dict(t)
        out["files"] = merged
        out.pop("fileStats", None)
        out["hashString"] = str(out.get("hashString", ""))
        return out
