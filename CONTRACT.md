# CONTRACT — torrent-play-poc

Standalone PoC: paste a magnet → Transmission downloads → play the video **while it is still downloading**.
Lives at `/home/ravi/projects/torrent-play-poc`, completely outside `anime-tracker`. No host automation: everything runs in `docker compose`.

## Versionamento

Duas versões, dois arquivos na raiz, e cada uma responde a uma pergunta diferente:

| Arquivo | Valor hoje | O que é | Quem olha |
|---|---|---|---|
| `VERSION` | `0.6.17` | a release da imagem (SemVer `X.Y.Z` estável ou pré-release `X.Y.Z-beta.N`) | tag git `vX.Y.Z`/`vX.Y.Z-beta.N`, tag da imagem no GHCR, campo `version` e header `X-Player-Version` em `/api/health`; `packages/player-ui/package.json` precisa dizer o mesmo (`node scripts/bump.mjs <versão>`) |
| `CONTRACT` | `1` | revisão inteira da superfície HTTP que outros repos consomem — `/api/torrents`, `/hls/…`, `/thumb/…`, `/api/session`, `/markers/…` | campo `contract` em `/api/health`, e quem integra o player |

Os dois são lidos do disco no boot (`app/main.py`), não são constante no código: `/api/health`
responde `{"ok":true,"version":"0.6.17","contract":1}` (ou uma pré-release `0.7.0-beta.1`, aceita
como `X.Y.Z-beta.N`) e devolve os mesmos números nos headers
`X-Player-Version` e `X-Player-Contract` (o `Server` também carrega `torrent-play-poc/$VERSION`),
então a imagem que está rodando diz de onde veio sem ninguém adivinhar pela data do build. A
igualdade `VERSION` × `packages/player-ui/package.json` é checada pelo gate e pelo teste
`test/test_version_sync.py`.

A regra é uma só, aplicada nos dois sentidos:

- **Mudança que quebra consumidor** — campo removido ou renomeado, status trocado, rota que muda de
  forma — sobe `CONTRACT` (inteiro, `1` → `2`) **e** a imagem recebe tag nova. Quem integra sabe que
  precisa revisar o código antes de subir de versão.
- **Adição compatível** — campo novo numa resposta, rota nova, parâmetro opcional — sobe só `VERSION`
  (`0.1.0` → `0.2.0`) e `CONTRACT` fica parado. Quem já consome continua funcionando sem tocar em nada.
- `ok` em `/api/health` nunca muda de significado: é liveness, e é o único campo que o healthcheck do
  compose e o `test/smoke.sh` leem.

Publicação: **build comum (branch/commit/PR) fica só local** — sem push e sem `latest`. Release é
pela pipeline do hub (`nrv pipeline run` / API), não por GitHub Actions (desligado;
`.github/workflows/release.yml` é referência histórica desligada, com trigger manual
`workflow_dispatch` + `if: false`, sem publish automático em push/tag e sem deploy). A sequência é: gates (incluindo o
alinhamento de versão) → build local (`WITH_LOCAL_TRANSLATION=0`, labels OCI `version`/`revision`/
`liveplay.contract`) → publish de **apenas a tag exata imutável** `v$VERSION` (estável) ou
`v$VERSION-beta.N` (pré-release) — nada de `sha-*`, `beta` mutável ou `latest` no publish — com
`GHCR_TOKEN` vindo do ambiente do hub (nunca no repo, argv, URL ou log) → smoke
em container/imagem limpa `scripts/smoke_published_image.py` (puxa a imagem pela tag/digest exata e confere
`RepoDigests`/tag→digest/labels OCI; `/api/health` versão/contrato e headers; thumb/HLS/lifecycle/throttle
com ffmpeg externo montado no container) → promoção **separada** de `latest` somente para release estável e
somente com smoke verde (pré-release nunca move `latest`). Localmente, `scripts/release.sh` é dry-run por padrão: valida
`VERSION`/`CONTRACT`, roda o gate, mostra o comando da tag local e o próximo passo da pipeline do
hub; com `--tag` cria a tag anotada local `v$VERSION` e **nunca faz push** (o antigo `--push` é só
alias legado, também sem push).

## Verified facts (do not re-litigate)
- Transmission 4.1.3 (lscr.io/linuxserver/transmission:latest) supports **per-torrent** `sequential_download`:
  `torrent-set {"ids":[1],"sequential_download":true}` → success, echoed back by `torrent-get`.
- Session-level `session-set {"sequential_download":true}` also accepted.
- `torrent-get` echoes the per-torrent flag back as **`sequential_download` (snake_case)** in 4.1.3, not
  `sequentialDownload`. Verified with a raw `torrent-get`. The client therefore requests both spellings and the API
  emits the camelCase `sequentialDownload`, preferring `sequential_download` when present.
- `torrent-get` returns `pieces` as a **base64 bitfield** (1 bit per piece, MSB first), plus `pieceCount`, `pieceSize`.
- `torrent-get` files entries carry `length`, `bytesCompleted`, `name`, `begin_piece`, `end_piece`.
  **There is no `offset` field** (comes back null in 4.1.3): compute a file's byte offset by cumulatively summing the
  `length` of the preceding files in the `files` array (torrent layout order).
- Public legal test magnet (Sintel, CC-BY, ~129 MB, 49 peers): see `test/smoke.sh`.
- Host: docker 29.7.2, compose 5.5.0. Host ports 8099 (app) and 9099 (transmission RPC, debugging) are FREE.

## Layout (fixed)
```
torrent-play-poc/
  CONTRACT.md
  CONTRACT             # 1 — revisão do contrato HTTP (ver Versionamento)
  VERSION              # 0.6.17 — release da imagem (ver Versionamento)
  .dockerignore        # exclui test/, data/, .git/ etc.; a imagem copia app/, web/, VERSION, CONTRACT,
                       # packages/player-ui/dist e packages/state-engine/{python/state_engine,contract}
  docker-compose.yml
  README.md
  scripts/
    gate.sh            # pytest + node --test + state-engine; imprime "GATE: PASS <n> tests"
    release.sh         # dry-run por padrão; --tag cria a tag local v$VERSION sem push (sem Actions)
  app/
    Dockerfile         # ARG WITH_LOCAL_TRANSLATION=0 (ver "Imagem")
    main.py            # HTTP server + routing + static files
    transmission.py    # Transmission RPC client
    stream.py          # StreamEngine: piece-aware blocking reader + HLS remux manager
    state_engine_adapter.py  # StateEngineAdapter: StreamEngine -> chart serverDelivery (flag LIVEPLAY_STATE_ENGINE)
    translate.py       # real-time pt-BR translation of WebVTT cues (http service, or local CTranslate2)
  packages/state-engine/  # módulo isolado (JS + Python) e contrato v1 usado pelos adapters (ver "State engine")
    js/src/            # definição, reducer, epoch, runtime, cancellation, observer, strategies, protocolo
    python/state_engine/  # mesma superfície pura + server_bridge, single_flight, cancellation
    contract/          # charts clientPlayer/serverDelivery, schemas e vetores
    test-harness/      # relógio virtual, fakes, jornadas J1–J11 e loopback
    scripts/           # test-all.sh, verify-isolation.sh, check-contract/coverage, generate-vectors
  packages/player-ui/  # @ravileal/liveplay-player — a UI do player como pacote
    package.json       # name/version/exports (dist/player-ui.js + dist/player-ui.css)
    build.mjs          # esbuild -> dist/ (o gate roda isto antes dos testes)
    vendor/hls.min.js  # hls.js 1.7.4 empacotado no bundle (nunca CDN)
    src/               # index (mount), api, engine, chrome, clock, subs, vtt, template, styles/
      state-engine-adapter.js  # adapter do player (flag stateEngine) -> chart clientPlayer
      state-engine-chart.js    # loader do contrato (node:fs em Node; define no bundle)
      shims/                   # shims inertes de node:fs/node:path para o bundle
    dist/              # artefato gerado — é o que a página carrega
  web/
    index.html         # form de magnet + estante (ferramenta de POC)
    app.js             # módulo: importa o pacote e monta o player em #player-host
    deeplink.js        # deep link decision (pure, node-tested)
    backnav.js         # "voltar" de página aberta por link (pure, node-tested)
    report.js          # POST de progresso (pure, node-tested)
    tv.js              # cursor da estante no modo Controle
    style.css, tv.css
  test/                # NÃO entra na imagem — roda do checkout (scripts/gate.sh)
    smoke.sh
    test_waiting.mjs   # node: waitingLabel
    test_waiting_503.py # pytest: the /hls 503 body the overlay reads
```

## Image (player only)

`app/Dockerfile` builds **the player**, nothing else: python 3.12 + ffmpeg + `app/` + `web/`.
Real-time translation is a service in the stack, so the image carries no model and no
CTranslate2 runtime.

| Build arg | Default | Effect |
|---|---|---|
| `WITH_LOCAL_TRANSLATION` | `0` | `0`: no Argos model, no `ctranslate2`/`sentencepiece`, no `/app/models` — the image is 215 MB compressed / 808 MB on disk (build context 198 kB — `test/` never leaves the checkout). `1`: the historical bundle is installed and downloaded at build time — 348 MB compressed / 1.26 GB on disk — for running the PoC standalone. |
| `ARGOS_MODEL_URL` | `https://argos-net.com/v1/translate-en_pb-1_9.argosmodel` | Model URL used only when `WITH_LOCAL_TRANSLATION=1`. |

What the default image does **not** have: `/app/models`, `ctranslate2`, `sentencepiece`, `test/`.
`test/` (~50 MB of fixtures) is excluded by `.dockerignore` and never copied; the suite runs from a
checkout (`node scripts/gate.sh`). Everything the player serves at runtime — `app/`, `web/`,
`VERSION`, `CONTRACT`, the generated `packages/player-ui/dist/` bundle (built from `packages/player-ui/src/`
including `state-engine-adapter.js`, `state-engine-chart.js` and `src/shims/`) and the isolated
`packages/state-engine/{python/state_engine,contract}` files (only used when `LIVEPLAY_STATE_ENGINE`
is on; the JS module/adapters ship inside the player bundle) — is in the image, so `GET /api/health`
still reports both numbers.

Consequence for translation: with `TRANSLATOR_MODE=local` on a slim image there is no model to load.
That is never silent and never a 500:

- boot logs one `ERROR` naming the reason (`ctranslate2/sentencepiece not installed` or
  `no model at /app/models/translate-en_pb-1_9`), the build arg, and the two ways out;
- `POST …/translate` answers **409 `{"error":"local_translator_unavailable"}`** (the local code,
  distinct from the generic `translator_unavailable` of "translation is off" / no `TRANSLATOR_URL`);
- `/api/session` reports `"translator_available": false` without loading anything.

`TRANSLATOR_MODE=http` + `TRANSLATOR_URL` is the mode of the stack's consumers and needs neither model
nor `/app/models`.

## Services
- `transmission` — `lscr.io/linuxserver/transmission:latest`, container name `torrent-play-transmission`.
  No auth (internal network only). Volumes `./data/transmission:/config`, `./data/downloads:/downloads`.
  Publish `9099:9091` for debugging. Peer port not published (default 51413 inside).
  Env: `PUID=1000 PGID=1000 TZ=America/Sao_Paulo`.
- `app` — built from `app/Dockerfile`, container name `torrent-play-app`, publishes `8099:8080`.
  Volumes `./data/downloads:/downloads` (**same path inside both containers**), `./data/hls:/tmp/hls`.
  Env: `TRANSMISSION_URL=http://transmission:9091/transmission/rpc`, `DOWNLOAD_DIR=/downloads`,
  `SELF_URL=http://127.0.0.1:8080`, `HLS_DIR=/tmp/hls`, `LISTEN_PORT=8080`,
  `HLS_VIDEO_TRANSCODE=auto`.
  `depends_on: transmission` + healthcheck on `/api/health`.

## Transmission RPC client — `app/transmission.py`
Standard library only. Class `Transmission`:
```python
class Transmission:
    def __init__(self, url: str, user: str = "", password: str = ""): ...
    def call(self, method: str, arguments: dict | None = None) -> dict:   # handles 409 session-id, retries once
    def add_magnet(self, magnet: str) -> dict     # torrent-add + torrent-set sequential_download=True; returns torrent dict
    def torrents(self) -> list[dict]              # rich fields, see below
    def torrent(self, hash_str: str) -> dict      # raise KeyError if absent
    def set_sequential(self, hash_str: str, on: bool = True) -> None
    def pause(self, hash_str: str) -> None
    def resume(self, hash_str: str) -> None          # torrent-start + set_sequential(True)
    def remove(self, hash_str: str, delete_data: bool = True) -> None   # torrent-remove
```
Fields requested by `torrents()`: `id, hashString, name, percentDone, rateDownload, rateUpload, eta, status,
sizeWhenDone, leftUntilDone, peersConnected, downloadDir, pieceCount, pieceSize, pieces, sequentialDownload,
sequential_download, files, fileStats`. Both `sequentialDownload` and `sequential_download` are requested because
4.1.3 answers with the snake_case name; `_list_torrents` emits `sequentialDownload` as
`bool(t.get("sequential_download", t.get("sequentialDownload", False)))`.
`files` must be merged with `fileStats` into: `{index, name, length, bytesCompleted, wanted, offset, begin_piece, end_piece}`.
After `add_magnet`, if metadata is not yet available (`files` empty), poll `torrent-get` up to 60 s for it.

Sequential download is enforced on every path: `add_magnet` sets it per torrent, `resume` re-asserts it after
`torrent-start`, and `main()` sets `session-set {"sequential_download": true}` as a best-effort session default at
startup (a failure only logs a warning). `remove` also deletes local data by default.

## StreamEngine — `app/stream.py`
Standard library only apart from `translate.py` (CTranslate2 + sentencepiece, optional). `ffmpeg` binary
available in the image. Exact public interface:
```python
HLS_SEGMENT_SECONDS = 4.0           # canonical segment length (-hls_time, seek demand)
class StreamEngine:
    def __init__(self, rpc: Transmission, download_dir: str, hls_dir: str, self_url: str): ...
    def file_path(self, hash_str: str, file_index: int) -> str        # absolute on-disk path
    def wait_for_bytes(self, hash_str: str, file_index: int, offset: int, length: int, timeout: float = 120.0) -> None
    def read_available(self, hash_str: str, file_index: int, offset: int, length: int) -> bytes
    def stream_chunks(self, hash_str: str, file_index: int, offset: int = 0) -> Iterator[bytes]
    def ensure_hls(self, hash_str: str, file_index: int) -> str       # idempotent, starts ffmpeg, returns playlist path
    def hls_file(self, hash_str: str, file_index: int, name: str) -> str  # absolute path of playlist/segment; 404 if missing
    def stop_hls(self, hash_str: str, file_index: int) -> None
    def stop_session(self, hash_str: str, file_index: int) -> bool   # kills the session's ffmpeg (remuxer + segmenter), keeps its output; idempotent
    def purge_torrent_index(self, hash_str: str, file_index: int) -> bool  # stops + purges one index's session and caches; torrent and payload untouched; idempotent
    def hls_seek_demand(self, hash_str: str, file_index: int, seconds) -> bool  # viewer seek target → segment demand; True if a live session was updated, False otherwise
```
Rules:
- Piece availability from `torrent-get` `pieces` (base64). piece = `(file.offset + offset) // pieceSize`; byte `b` of
  piece `p` is done iff bit `p` set. Poll every 250 ms, back off to 1 s after 10 s, raise `TimeoutError` at `timeout`.
- `read_available` returns whatever is on disk up to the first not-yet-downloaded piece boundary (never blocks).
- `stream_chunks` yields 256 KiB chunks, blocking per chunk via `wait_for_bytes`; stops at file end (`length` from metadata).
- `hls_seek_demand` records the viewer's seek target as segment demand and restarts ffmpeg at the target
  when the target is far from the current run: `seconds` must be a finite number (`int` or `float`, not
  `bool`) `>= 0`; any invalid value (non-numeric types, `bool`, `NaN`, `inf`, negative) raises `ValueError`.
  It derives `target = int(seconds // HLS_SEGMENT_SECONDS)` (single conversion owner; `HLS_SEGMENT_SECONDS`
  stays `4.0`); with `_lock` held, if no entry exists in `self._hls` for `(hash, index)` it returns
  `False` without creating a session or signalling. With an existing entry it refreshes `last_access`
  (even when the process already exited) and decides:
  1. `target = int(seconds // HLS_SEGMENT_SECONDS)`; no entry → `False`;
  2. the segment `target` is already ready on disk (`segNNNNN.m4s` non-empty): **no restart**, just
     `requested_segment = target` and `_update_throttle_locked`; returns `True` when the process is alive,
     `False` when the process is dead/`None` (zero spawn);
  3. entry with a dead process (`proc is None` or `proc.poll() is not None`) and the target segment absent:
     restarts ffmpeg at the target through `_restart_at_locked` (preserving runs/segments/frontier) and
     returns `True`; an existing `ensure_hls` ENDLIST timeline covering `expected` is still reused without
     spawn until this demand arrives;
  4. live process, current run covers the target (`run_start <= target <= run_next + HLS_RESTART_AHEAD`,
     with `run_next = run_start + produced_no_run_atual`): **no restart**, just `requested_segment = target`
     and throttle — this covers small forward seeks and the repeated demand while a new run has not
     produced its first segment;
  5. live process, otherwise — far ahead (`target > run_next + HLS_RESTART_AHEAD`) or a hole behind
     (`target < run_start` with no ready segment) — `_restart_at_locked` kills the current process via
     `_kill_locked` (SIGCONT first when throttled), clears `throttled`, preserves every produced
     segment/playlist/run, advances `frontier = max(frontier, target - 1, maior SN real em disco)`,
     spawns a new run (`run_index = len(runs)`, `start_segment = target`, `complete =
     self._is_complete(...)`), swaps `proc`, `playlist`, `run_start`, `init_name`, `started`,
     `started_bytes`, `next_try`, sets `requested_segment = target`, records the run in `runs` and logs
     `hls seek restart: ... -> segment <target> (<seconds>s)`.
  If `_spawn_locked` raises during `_restart_at_locked`, the exception is captured, a warning is logged,
  `entry.proc` becomes `None`, `throttled` stays `False`, the demand returns `False` and the HTTP route
  still answers `200 {"ok": true}`; the next demand retries the spawn at the target.
  `requested_segment` is the **exact** target (not `max`: a seek back cancels early production); the HTTP
  answer stays `200 {"ok": true}` and repeating the same demand while the new run produces is idempotent
  (step 4).
  The subtitle segmenter and `hls_path` are untouched by the demand.
- Restart runs (spec 51): `HLS_RESTART_AHEAD = int(os.environ.get("HLS_RESTART_AHEAD", "4"))` (segments,
  ~16 s) is the forward slack a current run may cover before being restarted. `_HlsProc` carries
  `run_start` (SN where the current ffmpeg started, 0 in the initial run), `runs` (each `{start, playlist,
  init, generation}` in creation order: run 0 `index.m3u8` + `init.mp4`, run N>0 `run-<N>.m3u8` +
  `init-<N>.mp4`), `frontier` (highest SN the served playlist may reach — monotonic max across real
  segments and `target - 1` of each restart; the composed-playlist update is monotonic and taken under
  `_lock` so it cannot race `hls_seek_demand`/the reaper) and `init_name`. `_spawn_locked(..., start_segment=0,
  run_index=0)` inserts `-ss <start_segment * HLS_SEGMENT_SECONDS>` before `-i` (alongside `-re` when it is
  an incomplete transcode), passes `-start_number <start_segment>`, keeps writing `seg%05d.m4s` into the
  same `out_dir`, and uses `run-<N>.m3u8`/`init-<N>.mp4` for run N>0 while run 0 keeps
  `index.m3u8`/`init.mp4` and its current argv. Direct `_HlsProc(...)` constructions in tests keep working
  through defaults equivalent to run 0.
- Composed playlist (`served_playlist`): without restart (only run 0, `run_start == 0`, no `run-*.m3u8` on
  disk) behaviour is the current `_filter_playlist(index.m3u8)` (byte-for-byte round-trip unchanged). With
  a restart (entry with more than one run/`run_start > 0`, or `run-*.m3u8` discovered on disk after the
  entry expired) it composes an EVENT playlist: header `#EXTM3U`, `#EXT-X-VERSION:7`,
  `#EXT-X-TARGETDURATION` (`max(4, ceil(max EXTINF))`, so > 4 when a GAP absorbs drift),
  `#EXT-X-MEDIA-SEQUENCE:0`, `#EXT-X-PLAYLIST-TYPE:EVENT`; runs are read in
  order (`index.m3u8` = run 0, `run-<N>.m3u8` ordered by number) taking `MEDIA-SEQUENCE` (start),
  `#EXT-X-MAP` (init) and `#EXTINF`/URI pairs, a later run overriding the same SN (backward seek rewriting a
  region already real); for each SN `0..frontier`: a real segment (segment file and init both ready)
  emits `#EXT-X-MAP:URI="<init>"` whenever the init changes (or before the first real) plus its
  `#EXTINF`/URI, and a missing SN emits `#EXTINF:<gap duration>,`, `#EXT-X-GAP` and the canonical URI
  `seg%05d.m4s` (same URI the real will use later, so hls.js accepts gap→real on the same SN). The gap
  duration is owned by `_gap_duration(sn, elapsed)`: normally `4.000000`, but when accumulated real
  durations up to that SN differ from the nominal `sn * 4.0` grid (e.g. a throttled/killed remuxer leaves
  a short real last segment such as `#EXTINF:1.333333,`), the next GAP absorbs the drift as
  `(sn + 1) * 4.0 - elapsed` (so the following real segment SN keeps its nominal start time
  `SN * 4.0`; if `elapsed` already exceeds the nominal end, the gap falls back to `4.000000`). Normal
  all-4 s timelines keep exact `#EXTINF:4.000000,` gaps. Esta regra `_gap_duration` é aplicada nos dois
  caminhos (flag `LIVEPLAY_STATE_ENGINE` ligada ou desligada) como bugfix de corretude do legado; o
  rollback da flag não reverte esse fixo. Timeline `total` uses the same `_gap_duration`
  rule. Gaps are never announced past `frontier`; `#EXT-X-ENDLIST` appears only when there are no gaps and
  the last run closed with ENDLIST. Multiple `#EXT-X-MAP` entries are legal and let a `copy` run use its
  own init.
  In the restart path `served_playlist` waits (bounded) only for a run playlist — the current
  `entry.playlist` when it is a `run-<N>.m3u8` or any `run-*.m3u8` on disk — never for a missing
  `index.m3u8`, so a run 0 that died before writing its playlist cannot stall requests for the full
  timeout; an existing run playlist is composed immediately.
- Throttle per run: `_update_throttle_locked` counts `produced` from the current run's playlist (falling
  back to `_ready_segment_count` when the entry has no run metadata, preserving the existing single-run
  tests) and computes `ahead = (run_start + produced) - (requested_segment + 1)`. `_stuck_locked`,
  `_reap_loop` and `_kill_locked` still act on the current run; `hls_path`/`hls_ready_file` accept
  `run-<N>.m3u8` and `init-<N>.mp4` like any basename in `out_dir`.
- Reuse/idle (`ensure_hls`, `_reusable_playlist`): multi-run output discovered on disk is reusable when it
  has at least one real segment and either the playlist is still open with an incomplete file (as before)
  or the last run has ENDLIST and the composed timeline duration (gaps use the same `_gap_duration`
  rule: 4 s normally, absorbed after a short real segment) covers `expected - HLS_TRUNCATED_SLACK`; in
  that case nothing is discarded and no ffmpeg is respawned.
- HLS: one ffmpeg per (hash, index):
  `ffmpeg -hide_banner -loglevel warning -nostdin -i {self_url}/stream/{hash}/{index}
  -map 0:v:0 -map 0:a:0? <video> -c:a aac -ac 2 -b:a 160k -f hls -hls_time 4.0 -hls_playlist_type event
  -hls_list_size 0 -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4
  -hls_segment_filename {hls_dir}/{hash}_{index}/seg%05d.m4s {hls_dir}/{hash}_{index}/index.m3u8`,
  where `<video>` is `-c:v copy` when the probed video codec is browser-playable (`h264` 8-bit 4:2:0,
  `vp8`, `vp9`, `av1`) and
  `-c:v libx264 -preset veryfast -crf 21 -pix_fmt yuv420p -profile:v high -level 5.1
  -force_key_frames expr:gte(t,n_forced*4)` otherwise (keyframes on 4 s boundaries keep segments 4 s
  and seekable). The transcode branch also passes `-re` on the input (before `-i`), so encoding is
  paced to realtime; stream copy stays unpaced. This keeps CPU bounded to roughly one core instead
  of pinning the host. The decision comes from `ffprobe -select_streams v:0 -show_entries
  stream=codec_name,pix_fmt` on the local partial file with a 20 s timeout; a probe failure falls back
  to the transcode branch (and is not cached, so a later spawn re-probes): an unknown codec copied
  through would load the playlist and stay black whenever the source is HEVC/Hi10P — the usual anime
  release — while a transcode always plays. HEVC must be transcoded because Chrome on Linux has no
  HEVC decoder: a remux would
  load the playlist but leave the player black. One process per (hash, index), guarded by a lock;
  auto-killed after 600 s without a request. The lifecycle is tied to the playback session
  (item 4): only one session's ffmpeg stays alive — opening another episode kills the previous
  one's remuxer and subtitle segmenter — and closing the player sends the session stop
  (`DELETE …/hls`, above), which kills them in seconds. A plain video pause with the player
  still open does not stop anything: the remuxer only restarts from segment zero, so a resume
  after a coffee would wait for a whole re-remux. A dead remuxer is retried with capped backoff (3 s → 30 s)
  while the file is incomplete — never disabled. Audio is always transcoded because MSE rejects
  MP3/AC3 inside fMP4 (`isTypeSupported('video/mp4;codecs="avc1.640028,mp3"')` is false in Chrome).
  Env: `HLS_VIDEO_TRANSCODE` (`auto`|`off`|`force`, default `auto`), `HLS_PROBE_TIMEOUT` (seconds,
  default `8`), `HLS_TRANSCODE_PRESET` (default `veryfast`), `HLS_TRANSCODE_CRF` (default `21`),
  `HLS_RESTART_AHEAD` (segments, default `4` — ver “Restart runs” acima).

### State engine (flag `LIVEPLAY_STATE_ENGINE`)

Integração opcional e aditiva do motor de estados isolado (`packages/state-engine/`) no servidor. A flag é lida no boot do `StreamEngine` (`state_engine_enabled()` em `app/stream.py`), default **desligada** (vazio/unset, `0`, `false`, `no` ou `off`, após strip/lowercase); qualquer outro valor não vazio liga, incluindo `1`/`true`/`yes`/`on`, e instancia o `StateEngineAdapter` (`app/state_engine_adapter.py`). Desligada, o módulo não é importado e o `StreamEngine` segue o caminho legado. Ligada, rotas, assinaturas públicas, payloads, `/api/health`, `VERSION` e `CONTRACT` não mudam (por isso a flag não sobe `CONTRACT`). As flags do servidor e do player são independentes e ficam **desligadas por padrão até decisão explícita de rollout** (SE6.5).

A imagem (`app/Dockerfile`) já copia `packages/state-engine/python/state_engine/` e `packages/state-engine/contract/` para `/app/packages/state-engine/{python/state_engine,contract}`; a flag só escolhe o caminho. O `docker-compose.yml` ainda não repassa `LIVEPLAY_STATE_ENGINE`, então o stack sobe com o caminho legado por padrão.

Pontos de delegação em `app/stream.py` (só com a flag ligada): `ensure_hls`, `hls_seek_demand`, `hls_ready_file`, `_coalesce` e `stop_session` passam pelo adapter. `_restart_at_locked` **não** é um ponto de delegação separado: restarts de seek rodam dentro do worker de `hls_seek_demand`, via `_restart_at_locked_impl` (dono único, sob `StreamEngine._lock`), sem uma segunda máquina concorrente. O throttle continua decidido em `_update_throttle_locked_impl`; `_sync_state_engine_throttle` só observa o resultado em `hls_path` e no tick do reaper (fora de `StreamEngine._lock`; a observação não roda dentro do bypass do worker de seek) e publica `THROTTLE_PAUSE`/`THROTTLE_RESUME`. O adapter traduz cada operação para o chart `serverDelivery` via `ServerBridge` (single-flight por `key`/canal, epoch e cancelamento) e os workers executam a implementação real `StreamEngine._*_impl` sob bypass de delegação; argv do ffmpeg, playlist composta, restart runs e histerese de throttle permanecem no `StreamEngine`. On timeout/cancelamento o adapter cancela o ticket/worker no bridge, faz `RESET` e esquece a chave (`forget`) antes do cleanup; `StreamEngine.close()` (teardown de produção, chamado no `finally` de `app/main.py`) encerra o reaper, mata as sessões e fecha o adapter.

Mapeamento resumido estado/evento ↔ remux/HLS:

| Estado do chart | Significado |
|---|---|
| `idle` | sem operação em voo para a chave; nenhum worker/ffmpeg iniciado por ela |
| `checking` | operação recebida; o check worker roda a implementação legada real e devolve `CHECK_READY` (pronto → `serving`) ou `CHECK_MISSING` (precisa produzir → `producing.running`) |
| `producing.running` | remuxer/segmento em produção; na chave de throttle, ffmpeg vivo e não pausado |
| `producing.throttled` | remuxer pausado por `SIGSTOP` (processo em estado `T`); decisão e sinal continuam em `_update_throttle_locked_impl` |
| `serving` | operação pronta; `SEGMENT_READY` devolve o resultado da implementação legada ao chamador |
| `cancelled` | `stop_session`/`CANCEL` cancela a chave; `hls_ready_file` levanta `FileNotFoundError` (503/404), `_coalesce`/`hls_seek_demand` retornam `False`, `ensure_hls` retorna `None`, o worker é sinalizado e nenhum `SEGMENT_READY` tardio é emitido. Após o cancelamento a chave é esquecida (`RESET`/`forget`), então `get_state` pós-stop volta a `idle` (epoch 0) e o próximo `REQUEST` começa limpo |
| `failed` | worker falhou (`FAIL` → `SEGMENT_FAILED`); o adapter relança o erro original capturado do worker quando existe e, senão, levanta `RuntimeError` com a mensagem do `SEGMENT_FAILED` (timeout interno de espera levanta `TimeoutError`, cancela o worker e esquece a chave) |

Chaves e ciclo de vida: as chaves de operação (`ensure:<session>`, `seek:<session>`, `ready:<session>:<nome>`, `ready-now:<session>:<nome>`, `wait:<repr(key)>`) existem só durante a operação; no `finally` o adapter chama `bridge.forget(key)` (`RESET` + remove `_states`) e limpa os mapas. `wait:<repr(key)>` usa o `repr` Python da tupla de `_coalesce` (ex.: `wait:('hls', '<hash>', 0, 'seg00000.m4s')`). `throttle:<session>` é aberta na primeira observação com ffmpeg vivo e mantida em `_session_keys`/`_states` até `stop_session`/`close` (mesmo se o ffmpeg morrer; a próxima observação com ffmpeg vivo reabre se o estado ficar `cancelled`/`failed`). `resource_counts()["states"]` expõe `ServerBridge._states` (zerado após operação/stop/close); o limite é um conjunto de chaves por sessão, sem crescimento por operação/repetição. Lista completa de chaves, delegação e mapeamento em `docs/state-engine/integration-liveplay.md`.

Limites atuais: **sem fila de prioridade nem worker pool** (só single-flight por `key`/canal no `ServerBridge` e serialização por segmento no adapter; a spec 56 deixa esses mecanismos para depois). As integrações do servidor (`LIVEPLAY_STATE_ENGINE`) e do player (`stateEngine`) são independentes. Fechar uma conexão TCP crua no meio de uma espera **não** é sinal de cancelamento — comportamento pré-existente do handler HTTP, igual com a flag desligada; o cancelamento do contrato é o stop explícito (`DELETE /api/local/hls?ref=…` ou `DELETE /api/torrents/{hash}/{index}/hls` → `stop_session`). Detalhes de chaves, paridade e E2E em `docs/state-engine/integration-liveplay.md`.

Rollback: desligar a flag (`LIVEPLAY_STATE_ENGINE=0`, remover a variável ou qualquer valor da lista desligada) e reiniciar o processo/container; volta ao caminho legado do engine sem migração e sem tocar em rotas, dados ou `HLS_DIR`. Ressalva explícita: `_gap_duration(sn, elapsed)` (absorção do drift de segmento real curto no GAP seguinte) é um bugfix de corretude aplicado **incondicionalmente** nos dois caminhos, então o rollback restaura o comportamento legado do motor/flag, não byte-a-byte o código anterior a esse bugfix. Como a flag é lida no boot do `StreamEngine`, a troca exige restart.

## HTTP API — `app/main.py` (ThreadingHTTPServer, stdlib only)
| Method | Path | Behaviour |
|---|---|---|
| GET | `/` | serve `web/index.html` |
| GET | `/static/{file}` | serve `web/{file}` (js/css) |
| GET | `/static/liveplay/{file}` | serve `packages/player-ui/dist/{file}` — o bundle da lib (`PLAYER_UI_DIR`); mesma checagem de nome e o mesmo realpath jail de `/static/`, com CORS porque é um módulo ES importado por um host de outra origem |
| GET | `/api/health` | `{"ok":true,"version":"0.6.17","contract":1}` — liveness plus the two versions (see Versionamento); same numbers in `X-Player-Version`/`X-Player-Contract` headers; also used by healthcheck |
| POST | `/api/torrents` | body `{"magnet":"..."}` → `{"hash","id","name"}`; 400 on bad input |
| GET | `/api/torrents` | `{"torrents":[{hash,id,name,percentDone,rateDownload,rateUpload,eta,status,sizeWhenDone,leftUntilDone,peersConnected,sequentialDownload,files:[...]}]}` — payload pinado em `contracts/player/torrents.v1.json` (ver "Payloads pinados") |
| POST | `/api/torrents/{hash}/pause` \| `/resume` | `{"ok":true}` |
| DELETE | `/api/torrents/{hash}` | no body; stops its HLS remuxers, `torrent-remove` with `delete-local-data`, drops `{hash}_*` from `HLS_DIR` → `{"ok":true,"deleted":true}`; 404 if unknown |
| GET | `/api/torrents/{hash}/pieces` | `{"pieceCount","pieceSize","bitfield"}` (base64) for the buffer map |
| GET | `/api/session` | `{"ok":true,"sub_translate":"auto","translator_mode":"http","translator_available":true,"version":"..."}` — what another service checks before embedding the player; `translator_available` is the cheap answer (no model load) to "can this container translate now" |
| GET | `/api/torrents/{hash}/{index}/subtitle-info` | `{"tracks":[{"index":3,"lang":"eng","title":"","text":true,"default":true}],"ptbr":false,"default":0,"default_index":3,"default_lang":"eng","translate":true,"source":"embedded"\|"none"}` — the segmenter's own probe; `index` is the **stream** index (not the list position), `default` is the engine's pick per track, `default`/`default_index`/`default_lang` the same pick as ordinal/stream index/lang; no text track → `"tracks":[],"ptbr":false,"default":null,"default_index":null,"default_lang":"","translate":false,"source":"none"`. Payload pinado em `contracts/player/subtitle-info.v1.json` |
| POST | `/api/torrents/{hash}/{index}/hls/seek` | body `{"seconds": <number >= 0>}` → records the viewer's seek target as segment demand for that live session via `ENGINE.hls_seek_demand(hash, index, seconds)`; `200 {"ok":true}` (also a no-op when there is no live session — idempotent), `400 {"error":"invalid json"}` / `{"error":"invalid seconds"}` for an invalid body (engine not called), token-gated like the other `/api/*` routes (`401 {"error":"unauthorized"}` without a valid token when `PLAYER_TOKEN` is set) |
| POST | `/api/local/hls/seek?ref=…` | same body/answer for a **library file**: `ref` validated like `POST /api/local/translate` and `DELETE /api/local/hls` (`400 {"error":"ref required"}`, `400 {"error":"invalid ref"}`, `403 {"error":"outside_library"}`, `404 {"error":"not_found"}`), resolves the key with `_local_source(ref)` and calls `ENGINE.hls_seek_demand(key, 0, seconds)`; same `400`/`401` behaviour |
| POST | `/api/torrents/{hash}/{index}/translate` | switches live pt-BR translation on for that pair, idempotent → `{"enabled":true,"playlist":"index_vtt_pt.m3u8"}`; a file that already carries a pt-BR track is a no-op (`enabled:true` with the source playlist — nothing is translated over it); 404 unknown torrent/file, 409 `{"error":"no_text_track"}` (or `translator_unavailable`, `local_translator_unavailable`), 503 while the probe has not succeeded |
| GET | `/stream/{hash}/{index}` | raw bytes; honours `Range` (`bytes=a-b`, `bytes=a-`) → 206 + `Content-Range`, else 200; `Content-Length` = full file length; blocks until bytes exist |
| GET | `/hls/{hash}/{index}/index.m3u8` | playlist (`application/vnd.apple.mpegurl`, `Cache-Control: no-store`), starts ffmpeg; while the first piece is missing it answers **503** + `Retry-After: 2` with `{"error":"waiting_for_data","percentDone":<float 0..1>,"peers":<int>}` (`application/json`) |
| GET | `/hls/{hash}/{index}/master.m3u8` | synthetic HLS master playlist declaring the subtitle group (`application/vnd.apple.mpegurl`, `Cache-Control: no-store`), starts ffmpeg |
| GET | `/hls/{hash}/{index}/index_vtt.m3u8` | source subtitle playlist built from the segmenter's csv list (`vtt00000.vtt`…), `application/vnd.apple.mpegurl`, `Cache-Control: no-store`; a legal empty EVENT playlist (never 404) while the first segment is missing |
| GET | `/hls/{hash}/{index}/index_vtt_pt.m3u8` | the same playlist with `vttNNNNN.pt.vtt` URIs, served only while translation is active; also a legal empty EVENT playlist before the first segment |
| GET | `/hls/{hash}/{index}/vttNNNNN.pt.vtt` | translated WebVTT segment (`text/vtt; charset=utf-8`); 200 with the source body cached when the source is already pt-BR or the translation equals the source (untranslatable: lyrics, names, interjections — never retried); 503 when translation is inactive, the source segment is not ready or the translator fails transiently (not cached) |
| GET | `/hls/{hash}/{index}/{segment}` | segment bytes (`video/mp4`; `.vtt` as `text/vtt; charset=utf-8`), 404 if not produced yet |
| GET | `/hls/local/{ref}/{name}` | the same three artefacts (`master.m3u8`, `index.m3u8`, segments/`init.mp4`) for a **library file**: `{ref}` is the absolute path in base64url (no padding), validated against `LIBRARY_ROOT`. 403 `{"error":"outside_library"}` for a path outside the root (also through a symlink), 404 `{"error":"not_found"}` for a missing file or undecodable ref; a file still being remuxed answers the usual 503 + `Retry-After` |
| GET | `/api/local/subtitles?ref=…` | `{"tracks":[…]}` of that library file — same shape as `/api/torrents/{hash}/{index}/subtitles` |
| GET | `/api/local/subtitles.vtt?ref=…&id=…` | one complete WebVTT document of that library file (`text/vtt; charset=utf-8`) |
| GET | `/api/local/subtitle-info?ref=…` | `{"tracks","ptbr","source"}` probe of that library file |
| POST | `/api/local/translate` | body `{"ref":"…"}` (or `{"path":"…"}`, encoded here) → switches live pt-BR on for that file; same 409/503 answers as the torrent pair route |
| DELETE | `/api/local/session?ref=…` | no body; stops the library file's session — the remuxer and the subtitle segmenter are killed, `{hash}_0` and `{hash}_0_thumbs` are dropped from `HLS_DIR`, and the cached metadata of that file is forgotten. **Idempotent 204**, also for a ref that never played and for a file already deleted from disk (that is the normal order: the tracker unlinks the episode, then calls this); 400 `{"error":"ref required"}` without `ref` and 400 `{"error":"invalid ref"}` when it is not decodable; the usual 401 for a bad token |
| DELETE | `/api/torrents/{hash}/{index}/hls` | no body; stops only that session's ffmpeg processes (remuxer + subtitle segmenter) — the player sends it on close, so the transcode dies in seconds instead of at the 600 s idle timeout. The session output on disk is kept (fast reopen of the same episode). **Idempotent 204**, token-gated like the other routes |
| DELETE | `/api/torrents/{hash}/{index}/purge` | no body; stops that index's ffmpeg processes (the same stop as `…/hls`), drops `{hash}_{index}` and `{hash}_{index}_*` from `HLS_DIR` (the `_thumbs` thumbnail cache included) and forgets the cached metadata of that pair (duration, video plan, markers, thumbnails, subtitle probe/translation, warm-up marks), so a deleted episode's frames cannot be served again. The torrent is **not** removed from Transmission and `files-wanted` is not changed — that is the tracker's call — and the payload file in the download dir is left alone; sibling indexes keep running and stay servable. **Idempotent 204**, also for an unknown hash/index, token-gated like the other routes |
| DELETE | `/api/local/hls?ref=…` | no body; the non-purging sibling above for a library file: kills its ffmpeg processes, keeps the registration and the HLS output. Idempotent 204; 400 `ref required`/`invalid ref` like `/api/local/session` |
| GET | `/markers/{hash}/{index}` | `{"duration","source","markers","chapters","intro","outro"}` — the ffprobe of the file (duration of the FILE, never the growing playlist) |
| GET | `/markers/local/{ref}` | the same payload for a **library file**: `{ref}` is the absolute path in base64url, validated against `LIBRARY_ROOT` (403 `outside_library`, 404 `not_found`) |
| GET | `/thumb/{hash}/{index}?t={seconds}&w={px}` | one JPEG frame at that instant (`image/jpeg`, `Cache-Control: public, max-age=86400`); `w` clamped to the engine's range, missing → default width; 400 `invalid t`/`invalid w`, 404 while ffmpeg has no frame yet — a torrent instant whose bytes are not downloaded yet (estimated offset past `bytesCompleted`, or unknown duration) also answers 404 and mints/caches nothing, instead of a blank frame from sparse zeros |
| GET | `/thumb/local/{ref}?t={seconds}&w={px}` | the same frame for a **library file**, through the same ffmpeg path and with the same `LIBRARY_ROOT` jail (403 `outside_library`, 404 `not_found`) |
|Errors as JSON `{"error":"..."}` with proper status. CORS `*` on `/api/*`, `/hls/*`, `/markers/*`, `/thumb/*`, `/stream/*` and `/static/liveplay/*` (the routes a host on another origin calls), or only the `ALLOWED_ORIGINS` list when that env is set (see below).

**Payloads pinados.** `contracts/player/torrents.v1.json` e
`contracts/player/subtitle-info.v1.json` são a captura do que este build responde nas duas rotas
que o api lê à mão. `test/test_contract.py` passa os handlers reais (com `RPC`/`ENGINE` stubados) e
exige igualdade com os arquivos, ordem de chaves inclusa; o lado do anime-tracker guarda a mesma
cópia e exige que o parser dele leia tudo. `contracts/player/HEADER` registra o commit do api de
onde a cópia veio e o digest de cada arquivo; subir `CONTRACT` sem re-capturar e re-blessar
(regravar os digests no mesmo commit) deixa `test/test_contract_fixtures.py` vermelho.

## Front — `web/`
Single page, no framework. The page itself has no build step; the **player** is a package
(`packages/player-ui`, `@ravileal/liveplay-player`) and `web/app.js` is an ES module that imports its built
bundle from `/static/liveplay/player-ui.js` and mounts it into `#player-host`. hls.js is bundled inside that
artifact — never a CDN, and `web/` no longer carries an `hls.min.js`.
- magnet input + “Adicionar” (POST /api/torrents), Enter also submits, error shown inline.
- torrent cards: name, progress %, ↓/↑ speed, peers, ETA, Pausar/Retomar, Remover; poll `/api/torrents` every 1.5 s.
- **Remover** (`btn small danger`) confirms with the torrent name, sends `DELETE /api/torrents/{hash}` (URL-encoded),
  disables itself and reads `Removendo…` while the request runs; on success closes the player if it was showing
  that torrent and re-polls, on failure shows the server message in an inline `<p class="error small">` in the card.
- file list per torrent (video files first): name, size, per-file progress; rows are plain `div.file`, and each
  video row carries an explicit `▶ Assistir` button (`btn small primary file-play`) that opens the player.
  Non-video rows keep the `não reproduzível` tag and have no button.
- a `span.tag` reading `sequencial` appears in the card meta while `sequentialDownload` is true
  (`title="peças baixadas em ordem, do começo para o fim"`), hidden otherwise.
- **o player é da lib, não da página**: `web/app.js` chama `mount(host, { baseUrl: location.origin, token,
  target, title, autoplay, onClose, onReport })` e guarda o handle; fechar é `player.destroy()`.
  O teclado da página (`keydown` em `document`, com o player montado) chama `player.handleKey(evt.key)` e só
  deixa a tecla seguir quando ele devolve `false` — é o mesmo contrato que um host de TV usa (ver
  “Pacote do player” abaixo).
- buffer map: 200 cells from `/api/torrents/{hash}/pieces`, refreshed every 2 s, green = downloaded.
- PT-BR labels, dark UI, readable on mobile.

## Pacote do player — `@ravileal/liveplay-player`

A UI do player é um pacote ESM em `packages/player-ui/` e a página do POC é só mais um host: uma fonte de
código, sem cópia entre página e pacote. O que muda para quem integra é onde a UI monta e quem manda nas
teclas — o HTTP abaixo não muda (`CONTRACT` continua `1`).

```js
const p = mount(containerEl, {
  baseUrl: 'http://host:8498',      // origem do liveplayer server
  token: '…',                        // token das rotas protegidas (vai em ?token= e X-Player-Token)
  target: { kind: 'torrent', hash, index } | { kind: 'local', ref },
  title: 'T4 · EP06 · Tokyo Revengers',  // o nome é do host — ver “o título é do host” abaixo
  autoplay: true,
  stateEngine: false,                // default off; true/1/'1'/'true'/'on'/'yes' liga (ver “Motor de estados no player”)
  onClose: () => {},                 // X e Esc; sem callback o botão não existe
  onReport: ({ position, duration }) => {},
});
p.handleKey('ArrowDown');            // true = consumido
p.title;                             // o rótulo que a barra está mostrando, em texto puro
p.destroy();
```

- **O título é do host (`name`/`title`)**: o rótulo da barra é o que o host passar em `title` (ou
  `name`, o mesmo campo escrito de outro jeito) — a lib **não** o substitui. O nome do arquivo decodificado
  do `ref` (`localName`) é **só o fallback**, para quando o host não deu nome nenhum; e um nome de arquivo
  passa pelo limpador (`Tokyo.Revengers.S04E06.1080p.mkv` → `Tokyo Revengers S04E06`), coisa que um título
  do host não sofre. O caso que isso consertou: abrir um EP da biblioteca mostrava o **nome do arquivo** em
  vez do `T4 · EP06 · Tokyo Revengers` que o host já tinha montado.
- **O rótulo tem hierarquia**: episódio primeiro, maior, e o nome da série depois, na mesma linha. O host
  entrega a string com ` · ` entre as partes (`"T4 · EP06 · Tokyo Revengers"`) ou, se já souber separar, os
  dois pedaços: `title: { episode: 'T4 · EP06', series: 'Tokyo Revengers' }`. O primeiro vira
  `span.pl-title-ep` (1,12em, peso 700), o segundo `span.pl-title-series` (0,82em, peso 500), com
  `span.pl-title-sep` no meio. Uma string sem marca de temporada/episódio fica um bloco só — a lib não
  inventa hierarquia a partir de um nome de arquivo.
- **A aba não é nossa**: a lib nunca escreve `document.title`; o handle expõe `p.title` (o rótulo em texto
  puro) para o host pôr na aba dele.

- **Sem opção de legendas**: não existe mais `translate` no `mount()`. O que entra em cena é derivado do
  próprio arquivo e do download (ver “A faixa e a tradução são derivadas” em Subtitles): o host não escolhe
  faixa nem tradução, e um `translate` antigo passado por um host é simplesmente ignorado.

- **Mapa de teclas de `handleKey`**: `Space`/`Enter`/`k` play-pause, `ArrowLeft`/`ArrowRight` ±10 s (com OSD),
  `ArrowUp`/`ArrowDown` volume ±10 %, `m` mudo, `f` tela cheia, `s` alterna a legenda (original ↔ pt-BR quando
  o par existe, senão cicla as faixas), `Escape`/voltar fecha o menu aberto e, sem menu, chama `onClose`.
  `Tab`, `F5` e o resto devolvem `false`.
- **Sem efeito global**: nenhum patch de `window.fetch` (as chamadas saem de um `api()` interno que aplica
  `baseUrl` + `token`), nenhuma leitura de `location`/`history` (o alvo é `target`, o fechamento é `onClose`),
  nenhum listener em `window`; o único `keydown` próprio está no elemento raiz do player. `destroy()` remove a
  árvore, os listeners e os timers.
- **CSS escopado**: tudo sob `.lp-root` (wrapper criado pelo `mount()`), sem `body.*`, `* { }` ou `:root`;
  cores em custom property com fallback (`var(--accent, #4ea1ff)`), então o tema do host vale.
- **Build**: `npm run build` no pacote (esbuild devDependency; o gate aceita um esbuild no PATH para rodar
  offline) gera `dist/player-ui.js` (ESM, com hls.js 1.7.4 empacotado) e `dist/player-ui.css`. `scripts/gate.sh`
  roda esse build antes do pytest.
- **TV e desktop usam a mesma UI**: o que muda é quem roteia as teclas (o host) e o player ser uma rota de
  tela cheia (`position: fixed; inset: 0`), não um modal — tecla de controle não atravessa fronteira de iframe,
  e por isso a lib monta na mesma árvore.
- **Não portado nesta etapa**: o modal de configurações de legenda (`web/settings.js`/`settings.css`, presets e
  estilos persistidos), a faixa de capítulos com prévia (o "seek strip" do Plex), as pills de pular
  abertura/próximo episódio e o mapa de peças pontilhado do player. O resto do chrome veio: HLS com seek,
  miniatura da prévia (`/thumb/…`), menu de legenda com todas as renditions do servidor + `Desligada`
  (`Português (auto)` quando o arquivo não tem faixa pt-BR), camada de legenda própria, overlay `Aguardando dados…` com anel,
  OSD com fade, auto-hide da HUD e retomada por episódio (`storagePrefix` da página = `tp.`, as mesmas chaves
  que os cartões leem).

### Motor de estados no player (flag `stateEngine`)

Integração opcional do motor de estados isolado no cliente, atrás da opção `stateEngine` do `mount()`
(`packages/player-ui/src/index.js` → `engine.js`). Default **desligada** (`false`/ausente/qualquer outro
valor); liga com `true`, `1`, `'1'`, `'true'`, `'on'` ou `'yes'`. A biblioteca não lê `location`/`history`;
`?stateEngine=1` é só o mapa do host de desenvolvimento/E2E (a página-host de `test/browser/state_engine_e2e.js`
traduz o parâmetro para `mount(..., {stateEngine: true})`), nunca um contrato de produção. A decisão é manter
player e servidor **desligados por padrão até decisão explícita de rollout** (SE6.5).

- **Flag desligada**: caminho legado intocado, nenhum adapter criado (`player.stateEngine === null`), nenhum
  setup do motor no import; o bundle é o mesmo e o comportamento observável é a referência (paridade SE6.2).
- **Flag ligada**: `packages/player-ui/src/state-engine-adapter.js` usa o contrato real `clientPlayer`
  (`createDefinition`/`createRuntime`/`createStrategies`/`playerStrategies`) e expõe `player.stateEngine` para
  diagnóstico/testes. A definição e o registry de strategies são criados lazy só quando o adapter é instanciado;
  o chart vem de `packages/state-engine/contract/charts/client-player.json` via `state-engine-chart.js` em Node
  (`node:fs`, sem import attributes; Node >= 18) e do mesmo JSON injetado como define no build do bundle. O
  núcleo/bundle não usa `Object.hasOwn` (ES2019; 0 ocorrências em `dist/player-ui.js`).

Estados do chart `clientPlayer`: `idle`, `loading.manifest`/`loading.buffering`, `ready.playing`/`ready.paused`,
`seeking.requesting`/`seeking.waiting`, `stalled`, `ended`, `error`. Eventos: `LOAD`, `MANIFEST_READY`, `PLAY`,
`PAUSE`, `SEEK`, `SEGMENT_PENDING`, `SEGMENT_READY`, `BUFFER_EMPTY`, `BUFFER_READY`, `FAILED`, `ENDED`, `DISPOSE`.
Efeitos: `load-source` (`loadSource`), `start-load` (`startLoad`), `send-seek-demand` (`sendSeekDemand`),
`refresh-loading` (`refreshLoading`) e `stop-session` (`stopSession`); `cancel` é tratado pelo runtime (não vai
ao transporte). Canais declarados no chart: `manifest`, `seek` (`keyFrom: payload.position`), `playback`,
`prefetch` (v1 sem evento/mapeamento próprio; J11 é capacidade genérica testada com charts mínimos de teste, sem path de prefetch na produção v1) e `session`.

| Origem no player | Evento/estado do chart | Efeito / função legada delegada |
|---|---|---|
| `engine.start()` / `retry()` | `LOAD` → `loading` (novo `epochId`) | `load-source` → `loadSource` (`startHls`/`hls.loadSource`); `refresh-loading` |
| `Hls.MANIFEST_PARSED`; fallback `startDirect` | `MANIFEST_READY` → `ready.playing` | `start-load` → `startLoad` (`hls.startLoad`); `refresh-loading` |
| `video` `play`/`playing`/`pause` | `PLAY`/`PAUSE` (`ready.playing` ↔ `ready.paused`) | visão de chrome (`view`/`chromeView`) |
| `seekTo`/barra/pill | `SEEK {position}` → `seeking.requesting` (novo `epochId`) | `send-seek-demand` → `sendSeekDemand` (`POST` de demanda + `hls.startLoad` quando precisa) |
| `tickSeekGuard` em `wait` / `landed`; `video` `seeked` no alvo | `SEGMENT_PENDING`/`SEGMENT_READY` (`seeking.waiting`/`ready.playing`) | `refresh-loading` |
| `video` `waiting`/`stalled`; `canplay`/`playing`/`FRAG_LOADED` | `BUFFER_EMPTY` ↔ `BUFFER_READY` (`stalled`) | `refresh-loading` |
| `Hls.ERROR` fatal / `video.error` | `FAILED {transient}`: em `loading`, transitório → `loading.buffering` (retry) e terminal → `error`; em `ready`/`seeking`/`stalled`, transitório → `stalled` (retry) e terminal → `error` | `start-load` no transitório (engine agenda `scheduleRetry` quando o estado é `loading.*` ou `stalled`); `refresh-loading` |
| `video` `ended` | `ENDED` → `ended` | cancela canais/limpa observers; sem stop de sessão |
| `player.destroy()` | `DISPOSE` → `idle` (também de `seeking`, com a última `position` no payload) | `stop-session` → `stopSession()` (`DELETE` da sessão) exatamente uma vez |

Estratégias e intenções: `view()`/`chromeView()`, `loadingView()` e `seekView()` derivam a visão;
`intents()`/`intent(name, payload)` só expõem as intenções do estado atual e lançam `PlayerIntentError`
(`code="INTENT_NOT_FOUND"`) para intenção ausente. Strategy não decide transição.

Cancelamento e epoch: no máximo um pedido ativo por canal; novo `SEEK`/`DISPOSE` aborta o pedido anterior do
canal `seek` (o `AbortSignal` chega ao `fetch` de `POST /hls/seek` e o abort chama `cancelSeek()`);
`load-source`/`start-load` abortam com `hls.stopLoad()`. Resposta que perder a corrida é rejeitada pelo reducer
com `STALE_EPOCH` (sem mudar estado, view ou observer). `destroy()` chama `dispose()` (cancela canais, limpa
observers/timers; `seekView().pending` e `activeChannels()` zeram).

Rollback: desligar a opção (`stateEngine: false`, omitir ou reiniciar com o default) volta ao caminho legado
sem migração e sem tocar em dados/servidor; a flag do player é independente de `LIVEPLAY_STATE_ENGINE` e
`CONTRACT`/`VERSION` não mudam.

Dívidas conhecidas com a flag ligada (pré-6.2, pinadas em `test/state-engine-adapter.test.mjs` e
`test/state-engine-player-parity.test.mjs`): `seekTo()` de `loading`/`ended`/`error` é rejeitado pelo chart
(sem escrita de `currentTime`, sem POST; o legado aplica); `retry()` de `stalled` cai em `startHls` direto e o
chart fica em `stalled` até o próximo `BUFFER_READY`; `cancelSeek()` avulso (segunda pressão da pill) cancela o
guard local mas o adapter fica em `seeking.requesting`/`seekView().pending=true` até o próximo
`SEEK`/`ENDED`/`DISPOSE`; `clientPlayer` v1 não tem evento/mapeamento de `PREFETCH` (J11 usa o chart mínimo de
teste do módulo; a produção v1 não tem path de prefetch). `chrome.setLoading(false)` agora remove `is-unknown`
do anel oculto também com a flag desligada (correção de paridade/determinismo sem mudança visual/layout; DOM
observável do anel oculto deixa de carregar classe obsoleta). Detalhes e evidências em
`docs/state-engine/integration-liveplay.md`; E2E real em `test/browser/state_engine_e2e.js` (ver README).

### O relógio da barra (`atual / total`)

A barra mostra sempre **atual / total**, inclusive com o episódio ainda baixando. O total tem três
origens, nesta ordem (`packages/player-ui/src/clock.js`):

1. a duração do probe (`/markers`) — o comprimento real do arquivo, definitivo;
2. um `video.duration` finito — arquivo direto, ou playlist que já fechou com `#EXT-X-ENDLIST`;
3. a **soma produzida** (fim do último range *seekable*), quando o resto ainda não existe. É o caso
   do EVENT playlist em andamento: o hls.js reporta `duration === Infinity` ali, e era isso que zerava
   a barra (`--:--` no total, 0 % no trilho, só o tempo decorrido). O total vindo daí é uma **base que
   cresce**, marcada na UI com um `+` discreto em `#pl-time-total.is-growing` e com
   `aria-valuetext` terminando em `(em andamento)`;
4. sem nada conhecido, `--:--` (nunca zero silencioso).

Regras que os testes de `test/player-chrome.test.mjs` pinam:

- **A posição é lida de `video.currentTime` em cada pintura**, nunca de uma fração guardada — a única
  exceção é o arraste em andamento (`state.dragging` com `state.dragRatio` finito), que pinta a barra no
  ponto do ponteiro até o release (ver "Arraste do slider de seek"): um `durationchange` (novos
  segmentos, ou o probe chegando) recalcula a porcentagem sem mexer nem zerar o playhead.
  `seeking`/`seeked`/`loadeddata` também repintam, porque um seek muda o tempo antes do primeiro
  `timeupdate` e uma playlist que cresce sob o vídeo pausado não emite `timeupdate` nenhum;
- **o total nunca anda para trás**: cada pintura levanta um piso (`chrome.js state.floor`), então um
  reload do playlist que devolva menos não encolhe a barra embaixo do playhead;
- **o probe manda** quando chega: `setDuration()` é monotônico e derruba a marca de "crescendo";
- **seek além do prefixo produzido não é clampado** pela soma provisória: o alvo vai para a
  `seekguard`, que insiste até a produção alcançar. O pulo de abertura é **compromisso** (`hold`): o
  alvo sobrevive a uma frontier parada enquanto o torrent ainda pode produzir (o remux espera até 25 s
  pelas peças), a pill fica na tela dizendo "Aguardando abertura…" até o playhead chegar em `intro.end`
  e só então sai; um segundo toque cancela a espera em vez de repetir o pedido;
- relatório `onReport({position, duration})` e a fração salva para retomada só saem quando o total é
  **final**: a soma provisória faria metade de um download parecer "episódio assistido" (>= 93 %) e
  apagaria a posição salva.

### Demanda de produção em seek além do produzido (`engine.js`)

Com o throttle pausando o ffmpeg, um seek além do prefixo produzido clampa no fim do range *seekable* e o
hls.js não pede segmento novo; o player então avisa o servidor qual produção ele quer:

- `isBuffered(seconds)` é verdadeiro quando `seconds` cai em algum range de `video.buffered` (folga de
  0,5 s no início / 0,25 s no fim). Um gap da playlist composta é *seekable* (a timeline o inclui) mas não
  *buffered*, então `seekable` sozinho não distingue um seek já coberto de um que ainda precisa de produção.
- `seekTo` continua mandando o alvo absoluto para o `seekguard` como antes; `seekNeedsDemand(seconds)` é
  verdadeiro quando não há fronteira (`producedFrontier()`, fim do último range *seekable*, com folga de
  0,25 s, ou `0`), quando `target > frontier + SEEK_DEMAND_SLACK_S`, **ou** quando o alvo não está em
  `isBuffered(target)`. Nesse caso o engine envia a demanda por `api.post(...)` (token/baseUrl já
  aplicados), no caminho da sessão: local `/api/local/hls/seek?ref=<ref>`, torrent
  `/api/torrents/<hash>/<index>/hls/seek`, body `{"seconds": next}`. Falha é ignorada (best effort, nunca
  derruba o player); seek já bufferizado não manda POST.
- Enquanto o `seekguard` responder `wait`, `retry` ou `idle` com o guard ainda armado, se o alvo ainda
  precisa de demanda e passou `SEEK_DEMAND_MS = 2000` (2 s), a demanda é reenviada no máximo uma vez por
  janela, para cobrir sessão ainda não registrada, restart ou request perdido; quando a produção cobre o
  alvo o reenvio para.
- `seekguard.tick` recebe `opts.buffered` (o engine passa `isBuffered(goal)` quando há ranges de buffer;
  sem ranges, `undefined`): com `opts.buffered === false` (gap não bufferizado) o guard **nunca** landa —
  nem quando `currentTime` fica momentaneamente no alvo antes do hls.js pular o buraco, nem quando o pulo
  passa do alvo. Alvo coberto pela fronteira responde `retry` (reaplica `currentTime = goal`, com backoff)
  e renova o relógio de stall, porque a fronteira para de crescer atrás dela enquanto o servidor produz o
  segmento; o `idle` entre retries mantém a cadência de demanda de 2 s. Quando o segmento real chega e o
  buffer cobre o alvo, o guard landa e para de pedir. Sem `opts.buffered` (chamadas antigas dos testes
  puros), o comportamento anterior é preservado.
- `fragGap` continua **non-fatal** no hls.js; nenhum caminho novo de erro fatal é criado. O ciclo natural
  é: POST de demanda → servidor reinicia o ffmpeg no alvo → enquanto o gap não vira real o hls.js pula
  para o próximo real → o guard reaplica o alvo a cada retry e o player pousa no alvo quando o segmento
  aparece.
- Flag de gap obsoleto no hls.js: quando o reload da playlist EVENT não avança o `endSN` (um gap é
  preenchido atrás de um final já anunciado), o hls.js funde a playlist nova na antiga com
  `gap = old.gap || new.gap`; o SN preenchido fica `gap === true` mesmo sem a tag `#EXT-X-GAP` na
  `tagList`, e a seleção de fragmento pula o trecho real. `staleGapAt(detailsList, seconds)` (em
  `seekguard.js`, puro) detecta exatamente `gap === true` sem tag `GAP` cobrindo o alvo. Em
  `tickSeekGuard`, com o alvo não bufferizado, o engine chama `hls.loadSource(api.url(streamPath()))`
  (no máximo 1× por `SEEK_RELOAD_MS = 2000`, zerado em `seekTo`/`cancelSeek`) para reconstruir
  `details`/fragment tracker sem o flag obsoleto e reaplica `currentTime = goal` na hora e em
  `MANIFEST_PARSED`; o guard e a demanda de 2 s continuam armados. Reload é best-effort (exceção
  ignorada), sem caminho de erro fatal.
- `seekBy`, clique/arraste na barra, capítulos e pill de abertura passam todos por `seekTo` e ganham a
  demanda sem caminho paralelo; `cancelSeek()` e `destroy()` param o reenvio (zera `seekDemandAt`).

### Arraste do slider de seek (`chrome.js`, spec 53)

O slider é visual enquanto o ponteiro está pressionado; o seek acontece uma única vez no release.

- Durante o arraste (`state.dragging === true` com `state.dragRatio` finito):
  - `paintProgress` usa `duration * state.dragRatio` para `played`, `thumb`, `timeNow`, `aria-valuenow`
    e `aria-valuetext`; eventos `timeupdate`/`progress`/`seeking`/`seeked`/`durationchange` no meio do
    arraste não puxam o thumb de volta para `video.currentTime`;
  - cada `pointermove` atualiza `dragRatio`, o preview de tempo, `extras.peekAtRatio` e repinta a barra
    na hora, sem esperar `timeupdate`;
  - nenhum `seekTo`, nenhuma escrita em `video.currentTime` e nenhum POST `/hls/seek` acontecem por
    `pointerdown`/`pointermove`;
  - `pointerdown` chama `ctx.eng.cancelSeek()` antes de armar o arraste, para o guard anterior não
    reaplicar o alvo antigo no meio do gesto.
- No release (`pointerup`): limpa `state.dragging`, repinta a partir do `video.currentTime` e chama
  exatamente UM `ctx.eng.seekTo(duration * ratio)` com o ponto do release (inclusive clique sem
  movimento). Se o alvo exigir produção, sai um POST `/hls/seek` com o `seconds` do release; o guard,
  `seekNeedsDemand`, o reenvio de `SEEK_DEMAND_MS`, o reload de `staleGapAt` e o landing continuam os
  mesmos.
- Em `pointercancel`: limpa o arraste, NÃO faz seek e NÃO envia demanda; o playhead fica onde estava e o
  thumb volta ao `video.currentTime` na próxima pintura.
- Teclado (`ArrowLeft`/`ArrowRight`), pills, capítulos e clique em capítulo continuam usando `seekTo`
  como antes.

### Anel de carregamento e `seekguard` com o vídeo tocando (`engine.js`)

- O anel (`#seek-ring`, `chrome.setLoading`) significa "esperando dados". Com o vídeo tocando de fato
  (`!paused`, `!ended`, `readyState >= 2`, sem `mediaGap`/`seekSlow`, sem seek em curso e sem o overlay
  `state.waiting`) ele fica oculto (`hidden === true`, sem `is-spinning`), mesmo com `state.seekPending`
  verdadeiro; o alvo do `seekguard`, a demanda de produção (`POST .../hls/seek`) e a pill "Aguardando
  abertura…" seguem funcionando sem mudança. O overlay `state.waiting` (quadro parado por `WAIT_MS` sem
  `waiting`/`stalled`, aberto por `showWaiting`) mantém o anel visível/girando junto com a pill; quando o
  quadro volta a tocar ou avança, `playing`/avanço do tick limpa os dois.
- `seekPending` sozinho não liga o anel: um seek pendente só o mostra se o quadro não está avançando
  (`video.seeking`/`seekSlow`, `mediaGap`, `readyState < 2`, ou pausado sem dados à frente com download
  incompleto). Continuam positivos: com o vídeo tocando e `readyState < 2`; `waiting`/`stalled` (latch
  `mediaGap`) enquanto o quadro não volta; seek lento (`seeking` por mais de `SLOW_SEEK_MS`) sem dados; e
  pausa em trecho sem dados à frente com download incompleto. Pausado com dados em buffer (download
  completo ou não) não mostra o anel, mesmo com latch obsoleto `mediaGap`/`seekSlow` (pausado com
  download completo não mostra nem antes do primeiro frame); percentual e label não mudam.
- Latches obsoletos não sobrevivem ao vídeo avançando: quando o quadro avança (`playing`/`canplay` ou
  `currentTime` avançando mais de 0,05 s entre ticks) e não há seek ativo, `mediaGap`/`seekSlow` são
  limpos e o timer de `seekSlow` é cancelado; `retry()`/`scheduleRetry()` também limpam `mediaGap`,
  `seekSlow` e `seekTimer`.
- `seekguard` para trás: antes de qualquer `retry`, o playhead estar além do alvo não conta como landed;
  depois que o guard devolveu `retry` (o engine aplicou `video.currentTime = goal`), um tick com o
  playhead em/à frente do alvo dentro do avanço normal de reprodução (`pos >= goal - tolerance` e
  `pos <= goal + tolerance + elapsed_s * 1.5`) retorna `landed` e limpa o alvo. Se o elemento ignorou o
  seek e continua muito à frente, o guard continua devolvendo `retry`.

## Subtitles

- One embedded **text** subtitle track per video is converted to WebVTT by a dedicated, subtitle-only ffmpeg
  (`-map 0:<index> -c:s webvtt -f segment -segment_format webvtt`), never by the video remuxer: ffmpeg's hls
  muxer only emits a subtitle rendition next to an audio/video stream, and the video remuxer exits as soon as
  it has covered the file — always the case for a fully downloaded torrent. The segmenter writes
  `vtt00000.vtt`, `vtt00001.vtt`… plus `index_vtt.csv` (`name,start,end`), appended as each segment closes
  (`-segment_list_flags +live`). Cue timecodes stay absolute, which is what hls.js positions on the media
  timeline; the `segment` muxer cuts on cue boundaries, so a cue longer than 4 s yields a longer segment.
  Image subtitles (PGS, VobSub) cannot be converted and are ignored.
- Because ffmpeg 7.1 never writes `#EXT-X-MEDIA:TYPE=SUBTITLES`, the app serves a synthetic `master.m3u8`
  itself, declaring the subtitle group (`GROUP-ID="subs"`, `URI="index_vtt.m3u8"`) and referencing it from
  `#EXT-X-STREAM-INF`. Without a usable track the same playlist is served without the subtitle lines.
- `index_vtt.m3u8` and `index_vtt_pt.m3u8` are synthesised from the csv list on every request, so they exist
  from the first segment and keep growing while the rest of the track is converted; before that they answer a
  legal empty EVENT playlist, never a 404 (hls.js treats a 404 on a rendition as fatal). `#EXT-X-ENDLIST` is
  added once the list reaches the probed duration of the file.
- The default track is Portuguese when a track's language tag or title says so; otherwise the first non-forced
  track, else the first one. The player shows a `Legenda` selector with a `Desligada` option; direct
  (`/stream`) mode has no subtitle UI unless the browser exposes native text tracks.
- ASS styling and positioning are lost in WebVTT: only text and timing survive the conversion.

### Real-time translation (Argos en→pt-BR)

- When the chosen track is not Portuguese and it is English, the app serves a second rendition
  `Português (auto)` (`LANGUAGE="pt-BR"`, `DEFAULT=YES`, `URI="index_vtt_pt.m3u8"`) next to the original
  (`Inglês`, `DEFAULT=NO`). No extra file is written and no second ffmpeg runs: `index_vtt_pt.m3u8` is built
  from the same csv list with the URIs rewritten to `vttNNNNN.pt.vtt`, and each of those is translated on
  request and cached in memory per file version (mtime + size).
- Two backends, same cue-level behaviour: the stack's translator service
  (`TRANSLATOR_MODE=http`, `POST {TRANSLATOR_URL}/cues`) or, only in an image built with
  `WITH_LOCAL_TRANSLATION=1`, the Argos `translate-en_pb-1_9` bundle (Brazilian Portuguese, 64 MB) loaded
  straight with `ctranslate2` + `sentencepiece` — no torch, no spacy, no stanza. The default image ships
  **no** model and no CTranslate2 (see "Image"): local mode there logs one explicit boot error and answers
  409 `local_translator_unavailable`.
- With the local bundle the model is fetched at build time from `argos-net.com`; that host answers 403 to a
  `Python-urllib` User-Agent, so the build sends `curl/8`.
- Each cue is translated as one unit (its lines joined) and split into sentences first, because the model
  drops short leading sentences that share a line ("Don't you dare!" disappears). Inline `<i>`/`<b>` tags are
  preserved; timing lines and cue counts are identical to the original segment.
- **Untranslatable is not a transient failure.** A fragment whose source is already pt-BR is detected
  before the translator is called; a translation that comes back equal to its source after the two strict
  attempts (a lyric, a proper name, an interjection) is also accepted as untranslatable. Both are served
  with **200** carrying the source body and cached per file version (`mtime` + `size`), so the player never
  retries them forever. A real translator error remains a transient **503** and is not cached.
- **Live fragments have priority over the whole-document pass.** A `.pt.vtt` request marks fragment
  activity in the engine (active count + last-request timestamp, short quiet window `FRAGMENT_PRIORITY_QUIET_S`,
  default ~2 s). The translated whole-document worker yields between batches while fragments are active or
  recent — including before its first batch right after `POST …/translate` — and resumes when they go idle;
  the document route and warm-up stay in place.
- **Player behaviour (loading, initial block, prefetch).** The translated rendition does not paint the
  original document as a stand-in while waiting. The player loads the initial block of translated fragments
  around the playhead (`SEGMENT_WINDOW = 4`) and paints the translated caption only once that block is
  resolved; meanwhile `.pl-captions` shows a visible loading state (`Traduzindo…`, class `is-loading`,
  `aria-busy="true"`) and the menu note says `Traduzindo…` without “mostrando a legenda original”. After
  the block appears, the next block is prefetched in the background while the translated text stays on
  screen; a seek outside the loaded coverage returns to loading, a seek inside it repaints immediately, and
  a silent gap inside a loaded block leaves the layer empty. A persistent transient failure keeps loading
  with bounded retries and, only after the budget is exhausted, shows the durable notice
  *“Tradução automática indisponível — usando a legenda original”* and allows the original fallback. The
  translated whole document, when it arrives, takes over and stops the prefetch; switching to a native or
  off track clears loading, prefetch, timers and state.
- Env: `SUB_TRANSLATE=auto|off` (default `auto`), `ARGOS_MODEL_DIR` (default `/app/models/translate-en_pb-1_9`),
  `SUB_SOURCE_LANG` (debug knob: force the source track by tag, e.g. `en`). With `off`, the master playlist
  keeps a single rendition and both translated endpoints answer 503 (`{"error":"segment not ready"}`).
  Without a usable translator (no model in local mode, no URL in http mode) the master playlist keeps a
  single rendition and `POST …/translate` answers 409.

### A faixa e a tradução são derivadas (player-ui)

O host não escolhe legenda: `mount()` não tem mais `translate`, e a UI não tem toggle de tradução. A lib
decide com a mesma regra do engine:

- **O arquivo tem faixa pt-BR** — idioma **ou** título, com o predicado de `_is_portuguese` (`pt`, `ptbr`,
  `por`, `pob`, `pb`, `bra` como token inteiro, ou `portug`/`brazil`/`brasil` dentro de um token, então
  "Brazilian_CR" e "Portuguese[BR]" contam): ela é a principal, o menu abre nela e **nenhum**
  `POST …/translate` é feito. `subtitle_tracks()` manda o `title` cru em cada linha (além do `label`
  localizado) para o cliente aplicar exatamente o mesmo predicado do plano.
- **O arquivo não tem faixa pt-BR** — a rendition `Português (auto)` entra automaticamente. Se o servidor já
  a publicou (o caso normal: o plano escolheu a faixa inglesa e há tradutor), a lib só a seleciona. Se não
  publicou, a lib pede **uma vez** (`POST …/translate`, deduplicado por mount) e relê a lista; um 409
  (`no_text_track`/`translator_unavailable`) não é erro de playback.
- **A janela não fecha quando o download termina** (T65). A regra é "traduzir se e somente se não existe
  faixa em português" — durante o download **e** depois de completo. O guard antigo (`shouldAskTranslation`)
  devolvia `false` assim que `percentDone` chegava a 1, então um episódio cujo probe não conseguia ler o
  cabeçalho enquanto o arquivo chegava (ou aberto depois do download pronto) **nunca pedia** e ficava sem
  legenda: era essa a queixa. Hoje:

  - o pedido sai quando a lista de faixas não traz nenhuma faixa em português (mesmo predicado de
    lang/título dos dois lados), independente do estado do download;
  - uma resposta **503** ("o probe ainda não leu o cabeçalho") é transitória: a releitura da lista e a
    **conclusão do download** pedem de novo, até `ASK_MAX` (6) pedidos por mount;
  - uma resposta **409** é final para o arquivo, com duas leituras: `no_text_track` significa "não há o que
    traduzir" (nada aparece na tela); `translator_unavailable`/`local_translator_unavailable` (ou qualquer
    outra falha) deixa a faixa original em uso **e uma mensagem** — ver abaixo. Uma conclusão de download
    posterior reabre a janela uma vez, porque aí o probe lê um arquivo inteiro e o tradutor pode ter voltado;
  - nunca há laço: `final`, `asked` e `ASK_MAX` limitam os pedidos, e trocar de faixa não re-pede.

- **Tradutor fora do ar** — a faixa original continua selecionada (é isso que "oferecer a legenda original"
  quer dizer: o menu já está nela) e o motivo aparece em dois lugares: um rodapé `li.pl-menu-note` no menu de
  legendas (durável, repintado a cada lista) e o hint do player (`#player-hint`): *"Tradução automática
  indisponível — usando a legenda original"*. Nada fica "pendente" para sempre: a linha só mostra os três
  pontos enquanto existe requisição viva.

- **Documento vazio não é sucesso** — a confirmação de uma faixa é o documento dela chegar **com cues**. Um
  `200` com corpo vazio (segmentador ou tradutor ainda escrevendo o arquivo) é tratado como 503: a linha
  continua pendente, o documento é re-tentado com backoff e nada é marcado como confirmado. Esgotadas as
  tentativas (`DOC_RETRY_TRIES`, ~30 s), a linha sai do estado pendente — sem check, sem legenda inventada — e
  o jogador diz *"Legenda ainda não disponível — tente outra faixa"*.

- **Lista de faixas vazia é espera, e a espera é por progresso, não por relógio** (T80). Enquanto o probe não
  leu o cabeçalho do arquivo, `/subtitles` responde 200 com `tracks: []`, e o player repergunta. O orçamento
  antigo era uma contagem: 40 tentativas a cada 2,5 s, ou seja, **100 s exatos** — e um torrent cuja cabeça
  demorou mais que isso perdia o menu pelo resto do mount (sem mensagem, sem nova tentativa, e nem a
  conclusão do download trazia o menu de volta). Hoje (`subbudget.js`, `LIST_*`):
  - a espera fica aberta **enquanto o download se move**: `percentDone` cresceu, ou há bytes chegando
    (`rateDownload > 0`). O rate existe porque `percentDone` só anda por peça concluída: com peças de 1 MiB a
    8 KB/s o contador fica em 0,0 % por mais de dois minutos com a cabeça já sendo recebida (medido);
  - ela fecha quando o download **não se move** por `LIST_STALL_MS` (120 s). Aí o menu não é inventado: o
    `#player-hint` diz *"Download parado — a legenda aparece quando ele voltar"*;
  - progresso voltando reabre a espera sozinho e limpa a mensagem — desistir não é veredito sobre o arquivo;
  - cadência: 2,5 s enquanto há movimento, até 10 s quando parado (o probe é um `ffprobe` por pedido);
  - download **completo** com lista vazia é veredito (o probe leu o arquivo inteiro): o menu fica oculto em
    silêncio, uma última leitura é feita na transição para completo, e nada mais é pedido;
  - arquivo local (sem download para observar) não tem "parado": a espera não fecha por relógio.

- **Troca de faixa** — a linha escolhida é marcada na hora (estado otimista) e ganha `is-pending` com três
  pontos na própria linha; a confirmação é o documento daquela faixa **chegar**, nunca um timeout fixo. Uma
  troca cancela o pedido anterior (`AbortController`) e só a última seleção vale: o documento atrasado de
  uma faixa que ninguém escolheu é descartado. Um 503 do segmentador (documento ainda sendo escrito) é
  retentado com backoff até o documento chegar, em vez de deixar a camada de legenda vazia.

## Running inside the stack (opt-in; no env = the old standalone PoC)

Everything below is **off by default**. With none of these envs set the player behaves exactly as described
above: no auth, CORS `*`, no extra requests. Translation is the one exception: the default image has no
local model, so the useful configuration is `TRANSLATOR_MODE=http` + `TRANSLATOR_URL` (a `local` mode that
cannot run says so at boot and answers 409 `local_translator_unavailable`).

| Env | Default | Effect |
|---|---|---|
| `TRANSLATOR_MODE` | `local` | `local` = Argos/CTranslate2 inside this process (historical; needs `--build-arg WITH_LOCAL_TRANSLATION=1`). `http` = no model loaded at all; each VTT segment is translated by `POST {TRANSLATOR_URL}/cues` — the mode of every stack consumer. |
| `TRANSLATOR_URL` | *(empty)* | Service base URL, e.g. `http://translator:8080`. Required for `http`; without it translation stays off and the original track is served. |
| `TRANSLATOR_TIMEOUT` | `8` | Seconds per `/cues` call. One retry per fragment; a real failure keeps the original track playing and the translated fragment answers 503 without caching (the player retries), while untranslatable content is served as 200 passthrough and cached. |
| `PLAYER_TOKEN` | *(empty)* | When set, `/api/*`, `/hls/*` and `/stream/*` require `?token=<PLAYER_TOKEN>` **or** the `X-Player-Token` header; wrong/absent → 401 `{"error":"unauthorized"}`. `/api/health` and the page/static files stay open. |
| `ALLOWED_ORIGINS` | *(empty)* | Comma-separated CORS allow-list. Empty keeps `*`; when set, `Access-Control-Allow-Origin` echoes only a listed `Origin` (plus `Vary: Origin`). |
| `PLAYER_VERSION` | `0.1` | Value reported by `/api/session` and in `Server:`. |
| `LIBRARY_ROOT` | `/animes` | Root of the read-only library the `?local=<ref>` routes may serve. A decoded path outside it (after `realpath`) is refused with 403 — the library mount is the only tree the player can be talked into reading. |
| `LIVEPLAY_STATE_ENGINE` | `0` | Qualquer valor não vazio fora de `0`/`false`/`no`/`off` liga o `StateEngineAdapter` no servidor (inclui `1`/`true`/`yes`/`on`; ver “State engine” em StreamEngine); vazio/unset/`0`/`false`/`no`/`off` mantêm o caminho legado. O `docker-compose.yml` ainda não repassa esta variável; a flag do player é a opção `stateEngine` do `mount()` (default `false`). |

**Translator contract** (agreed with the translator service, use it verbatim):

```
POST {TRANSLATOR_URL}/cues
{"cues":[{"id":"0","start":"00:00:01.000","end":"00:00:03.500","text":"Hello\nworld"}]}
→ {"cues":[{"id":"0","start":"00:00:01.000","end":"00:00:03.500","text":"Olá\nmundo"}],"model":"argos-en-pt"}
```

Same cue count and order, `start`/`end` echoed, `<i>`/`<b>` preserved. The client rewrites only the cue payloads:
the `WEBVTT` header, cue identifiers, timing lines (including cue settings such as `line:90%`) and the block order
of the source segment survive untouched. An answer with a different cue count is treated as a failure rather
than shuffled onto the wrong timings (the strict translated path answers 503 and does not cache; the lenient
helper returns the original). Translation cache stays keyed by file version (`mtime` + `size`), same as the
local mode.

With `TRANSLATOR_MODE=http` and `SUB_TRANSLATE=auto` the `Português (auto)` rendition is announced exactly like
in local mode (`SUB_TRANSLATE=off` still disables everything). `POST /api/torrents/{hash}/{index}/translate`
asks for that rendition for one pair, idempotent — the choice prefers an English track, then any non-forced
one — but the file's own Portuguese track still wins: with one present the route is a no-op that returns the
source playlist and nothing is translated over it.

The front reads the token from its own URL (`/?token=…`) and appends it to `/api`, `/hls` and `/stream` requests,
including the hls.js playlists and segments; with no `?token=` every URL is byte-for-byte what it was before.
The player's own ffmpeg (video remux and subtitle segmenter) fetches `SELF_URL/stream/{hash}/{index}`, so it
receives the same token in the query — otherwise the guard would answer 401 to the remuxer and no segment would
ever be produced.

Tests: `python3 test/test_translate_http.py` — no network, no ffmpeg, no Transmission. It covers the VTT rewrite
(timing/settings/id/cue-count preservation, inline markup), the untranslatable 200 passthrough (source already
pt-BR or answer equal to source, cached), the transient 503 without caching, the fragment-priority gate over
the whole-document pass, plus the explicit-translation switch and the token gate.

## Local library file (no torrent, `?local=<ref>`)

An episode the tracker imported is already on disk and there is no torrent to stream. That file plays
through the **same** HLS pipeline: `StreamEngine` registers it as a synthetic single-file, fully
downloaded "torrent" (`local` + a SHA-1 digest of the path), so the piece-aware reader sees nothing to
wait for, the video plan probes the same file, and the one remuxer/subtitle-segmenter code path runs
unchanged. The only difference is ffmpeg's input: the file itself instead of `SELF_URL/stream/…`.

- `<ref>` is the **absolute path in base64url without padding** (`/animes/Show/S04E06.mkv` →
  `L2FuaW1lcy9TaG93L1MwNEUwNi5ta3Y`). The path is `realpath`-resolved and must sit inside
  `LIBRARY_ROOT` (default `/animes`); anything else is 403 `outside_library`, and a path that is not a
  regular file is 404 `not_found`. The token gate is the same as every other `/hls/*` route.
- Playlists and segments are identical to the torrent case (`index.m3u8` is the filtered EVENT
  playlist, `init.mp4` the fMP4 init), so `hls.js` cannot tell the two apart.
- Subtitles work from the same file: `/api/local/subtitles`, `/api/local/subtitles.vtt` and
  `/api/local/subtitle-info` take `?ref=` instead of `{hash}/{index}`, and `POST /api/local/translate`
  switches live pt-BR on for it. The master playlist therefore declares the subtitle group exactly like
  a torrent's.
- **Deleting the file stops its session.** When the tracker removes an episode it calls
  `DELETE /api/local/session?ref=<ref>` (same `x-player-token`); the player kills the remuxer and the
  subtitle segmenter of that file, deletes `{hash}_0` and `{hash}_0_thumbs` from `HLS_DIR` and forgets
  the metadata it had cached for it (duration, video plan, markers, thumbnails, subtitle probe,
  translation, warm-up marks). The answer is 204 whether the session was running, had only a leftover
  cache, or was already gone — the tracker unlinks the file *before* calling, so the ref must be
  resolved by path, never by `stat`, and a delete can never fail for being late. 400 only when `ref`
  is missing or undecodable.
- **Purging one torrent index stops its session without touching the torrent.** When the tracker drops one
  episode of a pack it calls `DELETE /api/torrents/{hash}/{index}/purge` (same `x-player-token`); the player
  kills that index's remuxer and subtitle segmenter, deletes `{hash}_{index}` and `{hash}_{index}_*` (the
  thumbnail cache included) from `HLS_DIR` and forgets the metadata cached for that pair, so a deleted
  episode's frames cannot be served again. Sibling indexes keep running and stay servable, the torrent is
  never removed from Transmission (`files-wanted` unchanged) and the payload file is left on disk. The
  answer is 204 whether the session was running, had only a leftover cache, or was already gone.
- UI: `/?local=<ref>&autoplay=1` opens the player straight on the file, hides the magnet form and the
  torrent shelf (`body.pl-local`) and never shows the "Aguardando dados" overlay — that message is
  about missing pieces, and a library file has none. The title is the host's (`title`/`name`, see “Pacote do
  player”); the file name decoded from the ref is only the fallback for a host that passes none.
- Env: `LIBRARY_ROOT` (default `/animes`). Mount the library **read-only**; the player never writes it.

Tests: `pytest test/test_local_library.py -q` builds a real fixture episode with ffmpeg (H.264 + AAC +
one SubRip track), serves `master.m3u8`, `index.m3u8` and a real segment through the HTTP handler, and
pins the 403/404 answers (outside root, `..` traversal, symlink out of the library, missing file,
undecodable ref) plus the local subtitle routes and the token gate. `pytest
test/test_local_session_delete.py -q` covers the session delete: a running session (a `sleep` standing
in for ffmpeg) is killed with its directory and cached metadata, an unknown ref and a file already gone
answer 204 without touching another session, a missing/undecodable ref is a 400, and a bad token is a
401 that stops nothing. `pytest test/test_torrent_purge.py -q` covers the per-index purge: the purged
index's processes, directories and caches are gone while a sibling index (and `{hash}_10`, the prefix guard)
stays alive and servable, a second purge and an unknown hash/index answer 204, a bad token is a 401 that
stops nothing, the purged thumb does not come back from cache, and neither the torrent (no Transmission
write) nor the payload file is touched.

## Deep link (embedding)

`/?token=…&hash={info_hash}&index={file_index}&autoplay=1` opens the player straight on that file instead of the
torrent shelf — the shape the stack's iframe uses. `index` alone is optional: without it the player takes the main
video file (`VIDEO_EXT` in `web/app.js`). A torrent that is not in `/api/torrents` yet is waited on across polls
for ~30 s (the magnet may have just been added); after that, or for an index/hash that does not exist, nothing
opens and a single line reads `torrent não encontrado nesta sessão`. Without `hash` the page is byte-for-byte the
standalone POC. The decision is pure and lives in `web/deeplink.js`, executed by `web/app.js`; `autoplay=1` calls
`play()` with the source and, in an iframe with no gesture, falls back to muted playback that unmutes on the first
tap/key.

A **library file** deep link is the same page with `local` instead of `hash`/`index`:
`/?token=…&local=<ref>&autoplay=1` (see "Local library file" above). It opens on the first load, with no
poll and no waiting window — there is no torrent to appear.

**`&report=<url absoluta>` — progress back to whoever opened the player.** The page POSTs to that URL
every **15 s of playback** and on `pause`/`ended`/`pagehide`, with `Content-Type: application/json`,
body `{ "positionSeconds": number, "durationSeconds": number }` and `X-Player-Token: <the query token>`.
`durationSeconds` is the duration of the FILE (the `/markers` probe, `/markers/local/<ref>` for a library
file) — `video.duration` only stands in while the probe has not answered, because the EVENT playlist
reports what the remuxer has already produced. Only an absolute `http(s)` URL is accepted; anything else
(relative, `javascript:`) is ignored and the page behaves exactly like one without the parameter. Every
network failure is silent: a broken receiver never pauses the film. Reporting is tied to the file of the
deep link — opening another card from the shelf stops it. Logic (pure, injected clock/send):
`web/report.js`, tested by `node --test test/report.test.mjs`.

**`&translate=1` — legado, sem efeito.** A página continua aceitando o parâmetro (o deep link é a superfície
do host), mas a lib **não** tem mais essa opção: a rendition pt-BR é escolhida pela derivação acima, sem
alternativa na UI. O link `?translate=1` continua abrindo com a legenda em português quando o arquivo não
tem faixa pt-BR — é o mesmo resultado, agora sem POST extra. **OK** no botão de legenda alterna
**original ↔ PT-BR** quando o par existe (teclas `Enter`/`Space` no botão focado; o `aria-label` é
`Legenda: alternar original e PT-BR`); sem o par — sem tradução, faixa única — OK abre o menu de faixas,
exatamente como antes; um clique de mouse ou um toque abre o menu de qualquer jeito, então o menu (a fonte
de verdade do `<select>`) nunca se perde.

**Close button in an iframe.** Inside the tracker's modal the player must not offer "Fechar": closing
from inside the iframe cannot close the tracker's overlay, so the button would be a control with no
effect. The rule is `window.self === window.top` (a cross-origin frame counts as embedded, since the
comparison throws and is treated as `true`): top-level → the button is shown and wired to `closePlayer`;
embedded → `body.pl-embedded` and `#player-close` hidden (`display:none`, no click handler). Closing is
the embedder's job — the tracker modal has its own close.

**Back key (`461`/`Escape`) on a whole page opened by a link.** The TV of the tracker opens this player
with `location.href`, so the remote's back key must not behave like "close": behind the player there is
no liveplay list, only the blank page nobody asked for. The rule lives in `web/backnav.js` (pure
`decide()` + `run()`, no DOM) and is executed by `web/app.js` as `window.LPBack.fromKey()`, which
the player UI calls first in its `461`/`Escape` branch:

| situação | o que o voltar faz |
|---|---|
| iframe (o modal do tracker) | nada — quem fecha é o modal |
| página inteira aberta por `?hash=`/`?local=` **com** histórico | `history.back()`, isto é, a tela que abriu (a série no `/tv`) |
| idem, sem histórico (entrada fria) | `location.replace(document.referrer)` |
| idem, sem histórico e sem referrer | `location.replace('/tv')` — a estante, nunca o preto |
| lista do próprio liveplay (o arquivo foi escolhido ali) | `closePlayer()`, como sempre |

"Página inteira aberta por link" is a session flag: it starts `true` when the page loaded with
`hash`/`local` in the query and becomes `false` as soon as a card or a file is opened from the
player's own UI — that session's back means "return to the list", which is what it always meant.

Tests: `node --test test/deeplink.test.mjs` — no network, no browser; covers the complete link, only `hash`,
invalid index and no params, the 30 s window, and that `local` opens immediately (list empty, deadline
passed) and wins over a stray `hash`; also `report` (absolute only) and `translate` (1/true/yes).
`node --test test/report.test.mjs` — the 15 s window counted from playback, the pause/ended checkpoint,
duration unknown → no POST, and a throwing/rejecting `send` that cannot reach the player.
`node --test test/backnav.test.mjs` — the five back-key situations above, including `history.back()` being
called (and `closePlayer` not being reached) in the whole-page case.
`node test/browser/local_v1.js` — real Chromium against a running player: top-level shows the close
button with `?local=`, an iframe hides it. `node test/browser/report_v1.js` — a local receiver catches the
real POSTs (periodic, pause, pagehide) with body and header checked, `translate=1` publishing the pt-BR
rendition and OK toggling original ↔ PT-BR, and a dead receiver that does not stop the film.

## Waiting for data (torrent at 0%)

A torrent that has just been added has no piece on disk, so ffmpeg cannot write the video EVENT playlist and
`/hls/{hash}/{index}/index.m3u8` cannot be served. Before this, the answer was a bare 503 and the `<video>` sat
at zero with no message at all — indistinguishable from a frozen player.

- **Server** (`_waiting_for_data` in `app/main.py`): the same 503 + `Retry-After: 2` as a missing fragment
  (hls.js only reads the status and that header), but the body is
  `{"error":"waiting_for_data","percentDone":0.123,"peers":26}` — a float 0..1 exactly as the RPC reports it
  (clamped, rounded to 6 decimals) and the connected peer count. Only `index.m3u8` gets this body; segments keep
  `{"error":"segment not ready"}` and an unknown file index is still 404. A failing or absent RPC never changes
  the status code: the numbers fall back to `0.0` / `0`.
- **UI** (`#pl-waiting` inside `.pl-stage`, `packages/player-ui/src/engine.js`): the overlay shows when the picture is not advancing —
  `paused == false`, not `ended`, and `video.currentTime` has not moved by more than 0.05 s for **4 s**
  (`WAIT_MS` in `packages/player-ui/src/waiting.js`). `waiting`/`stalled` only trigger an immediate reading; the 1 s clock decides.
  It disappears on the first `playing`/progress, on a seek, on pause, on `ended` and on close. The percentage is
  painted **once**, inside the loading ring (`chrome.setLoading(true, labelFromTorrent())`, one decimal with a
  pt-BR comma: `42,0%`); the pill below the ring carries only what the ring cannot — peers and speed, from
  `waitingLabel({peers, rate, status})` in `packages/player-ui/src/waiting.js` (pure, no DOM):
  `Aguardando dados… 7 peers · 1,2 MB/s`, `· 1 peer` in the singular, `Download parado` when the torrent status
  is 0. Repeating the number in both nodes was the bug (two formatters, 8 px apart). No `alert`, no extra
  polling: the numbers are read from the `state.torrents` snapshot the page already gets every 1.5 s from
  `/api/torrents`; a torrent missing from that snapshot leaves the ring `is-unknown` (arc, no number) and the
  pill without a rate. #player-hint stays reserved for fatal playback errors.

Tests, both offline: `node test/test_waiting.mjs` covers the label (now imported from the package) (0%, almost done with peers, stopped, absent
state, clamping, the 4 s constant); `pytest test/test_waiting_503.py` drives `Handler._hls` with a stub engine and
a stub Transmission (no socket, no daemon) and pins the 503 body, `Content-Type`, `Retry-After`, the flaky-RPC
fallback, and that a missing segment still answers the old body.

## Acceptance (E2E)

Measured on 2026-11-07 with `docker compose up -d --build` on this host, download throttled to 500 KiB/s:

1. both containers healthy (`docker compose ps`), `GET /api/health` → `{"ok":true,"version":"…","contract":1}`.
2. `POST /api/torrents` with the Big Buck Bunny magnet (faststart MP4, real swarm) → hash returned,
   `sequential_download` true (`transmission-remote -t <id> -i`).
3. `curl -r 0-1048575 /stream/{hash}/1` → 206 + 1 MiB while `percentDone = 2.11%`.
4. `GET /hls/{hash}/1/index.m3u8` → `#EXTM3U` with `#EXTINF` at `percentDone = 2.11%`; the first segment
   (`seg00000.m4s`, 1.6 MB) is a valid 1080p H.264 + AAC fMP4 (ffprobe).
5. Playback in a real browser (headless Chrome + hls.js) advances `currentTime` from 0 to 122 s while
   `percentDone` goes 34% → 63%, `readyState=4`, `videoWidth=1920`, zero console errors.
6. Subtitles, measured on 2026-11-08 with a complete HEVC episode (Tokyo Revengers S04E01, 31 embedded
   SubRip tracks): `GET /hls/{hash}/0/master.m3u8` → `EXT-X-MEDIA TYPE=SUBTITLES NAME="Português"
   LANGUAGE="por" URI="index_vtt.m3u8"`, and `index_vtt.m3u8` lists `indexN.vtt` segments holding the PT-BR
   lines. In a real browser the track "Português" was `showing` and the active cue text
   ("E se o Kisaki puder viajar no tempo também?") rendered during playback on the transcode path;
   `Desligada` disabled it and switching back restored the cues. A file with no text track yields a master
   playlist without the subtitle lines (probe on a subtitle-free MP4).
7. Real-time translation, measured on 2026-11-08 on the same episode plus a 90 s English-only clip
   (HEVC + AAC + one SubRip `eng` track, added as a local torrent): the master playlist lists `Inglês`
   (`DEFAULT=NO`) and `Português (auto)` (`LANGUAGE="pt-BR"`, `DEFAULT=YES`); `index_vtt_pt.m3u8` rewrites the
   URIs to `vttNNNNN.pt.vtt`; a cold translated segment takes 0.02–0.09 s (cached: <1 ms) with timing lines and
   cue count identical to the original. In the browser the track `Português (auto)` was `showing`, 10 cues were
   loaded, the active cue "Outra pessoa entra e muda de novo, como eu?" rendered over the video, and switching
   to `Inglês` showed the original lines. With a Portuguese track present and no forcing, the master playlist
   has a single rendition and both translated endpoints answer 503 (`segment not ready`); `SUB_TRANSLATE=off`
   behaves the same.
8. Subtitle segmentation, measured on 2026-11-08 with a complete HEVC 1080p episode whose only text track is
   one `ass`/`eng` ("[Chihiro] Otome Game Sekai wa Mob ni Kibishii Sekai desu S2 - 12", 695 MB, 1420 s):
   `GET /hls/{hash}/0/master.m3u8` → `NAME="English" LANGUAGE="eng" URI="index_vtt.m3u8"` plus
   `NAME="Português (auto)" LANGUAGE="pt-BR" URI="index_vtt_pt.m3u8"`; `index_vtt.m3u8` → 353 segments
   (`vtt00000.vtt`…`vtt00352.vtt`, `#EXT-X-ENDLIST`, TARGETDURATION 16) built from `index_vtt.csv`;
   `vtt00010.vtt` → `00:58.870 --> 01:00.210 "Viscount Bartfort."` and `vtt00010.pt.vtt` → the same timing with
   "Visconde Bartfort." in 0.03 s (cold). The segmenter runs once (1 s for the whole track) and exits; a later
   master request serves the playlist without spawning anything, and no subtitle process is tied to the video
   remuxer any more. A torrent with no text track still yields a master without subtitle lines.
   Not re-measured on screen: this host's headless Chromium cannot decode H.264 at all (a plain `clip.mp4`
   never reaches `readyState > 0`), so the browser side of the rendition keeps relying on items 6/7, which were
   measured with the same playlist format and the same hls.js.

`test/smoke.sh` runs 1–4 automatically against the same magnet. **Sintel is not usable for step 4**: its MP4
has `moov` after `mdat` (atom dump: `ftyp`, `free`, `mdat` @40 len 128641498, `moov` @128641538), so ffmpeg
can only demux after the tail is on disk and HLS starts at 99.9% — measured. MKV and faststart MP4 are fine.
