# TASK — remove torrent + play button + sequential download

Project: `/home/ravi/projects/torrent-play-poc` (standard-library Python + vanilla JS, no build step).
Read `CONTRACT.md` first. Implement everything below; keep the code style, English identifiers, PT-BR UI labels.

## 1. Remove a torrent and its files (backend)

`app/transmission.py`
- Add `"sequentialDownload"` to `TORRENT_FIELDS`.
- New method:
  ```python
  def remove(self, hash_str: str, delete_data: bool = True) -> None
  ```
  calls `torrent-remove` with `{"ids": [hash_str], "delete-local-data": bool(delete_data)}`.
- `resume()` must re-assert sequential download: `torrent-start` then `set_sequential(hash_str, True)`.
- `add_magnet()` keeps calling `set_sequential(hash_str, True)`.

`app/main.py`
- New `do_DELETE` handler for `/api/torrents/{hash}` (`HASH_RE`), no body:
  1. `t = RPC.torrent(hash)` → `KeyError` → 404 `{"error":"torrent not found"}`.
  2. For every file index in `t["files"]`: `ENGINE.stop_hls(hash, index)` (ignore errors).
  3. `RPC.remove(hash, delete_data=True)`.
  4. Delete every entry in `ENGINE.hls_dir` whose name starts with `f"{hash}_"` using `os.scandir` + `shutil.rmtree`/`os.unlink`; never delete anything outside that directory.
  5. `200 {"ok": true, "deleted": true}`.
- `_cors_headers`: allow `DELETE` in `Access-Control-Allow-Methods`.
- `_list_torrents`: expose `"sequentialDownload": bool(t.get("sequentialDownload", False))`.
- In `main()` after building `RPC`: best-effort session default
  `RPC.call("session-set", {"sequential_download": True})` inside `try/except TransmissionError`, log a warning on failure (never abort startup).
- Same exception mapping as the other verbs (`TransmissionError` → 502, unexpected → 500).

## 2. Remove button (front)

`web/index.html` / `web/app.js` / `web/style.css`
- Each torrent card gets an actions container in `.t-head` holding **Pausar/Retomar** and a new **Remover** button
  (`class="btn small danger"`, text `Remover`).
- Click → `window.confirm('Remover "' + name + '" e apagar os arquivos baixados do disco?')`.
  If confirmed: `DELETE /api/torrents/{hash}` (URL-encoded hash). While the request runs the button is disabled and reads `Removendo…`.
  Success: if the open player is this hash, close it, then `pollTorrents()`.
  Failure: show the server error in a small inline `<p class="error small">` inside that card (create once, reuse).
- Add `.btn.danger` (red border/text, subtle red hover) to `web/style.css`.

## 3. Play button instead of a download/row click (front)

- Video file rows become a plain `div.file` (no longer a `<button>`; no click handler on the row itself).
- Each video row gets an explicit button `class="btn small primary file-play"` with text `▶ Assistir`,
  aligned to the right of the row; its click calls `openPlayer(hash, file, name)` as today.
- Non-video rows keep the `não reproduzível` tag and get no button.
- The player must actually start with sound: remove the `muted` attribute from `<video id="video">` in `index.html`
  and, after `loadSource`/setting `src`, call `dom.video.play()` (promise rejection ignored, as today).
- Keep the HLS/Direto toggle and retry behaviour untouched.

## 4. Sequential download surfaced (front + docs)

- Card meta gets a `span.tag` reading `sequencial` when `t.sequentialDownload` is true,
  `title="peças baixadas em ordem, do começo para o fim"`; hide it otherwise.
- `CONTRACT.md`: update the Transmission client interface (add `remove`, note `sequentialDownload`),
  the HTTP API table (add `DELETE /api/torrents/{hash}`), the front section (Remover button, ▶ Assistir button,
  sequential tag) and note that sequential download is enforced on add, resume and as session default.

## Constraints
- Standard library only in Python; no framework, no build step in `web/`.
- Do not touch `test/smoke.sh`, `docker-compose.yml`, or `app/stream.py` (unless strictly required; if so, explain in the final report).
- `python3 -m py_compile app/main.py app/transmission.py` must pass; run `node --check web/app.js` if node exists.
- Do not start containers, do not run docker, do not commit.
- Finish with a short report: files changed, the exact new endpoint, and anything you could not do.
