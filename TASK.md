# TASK — legendas no HLS (WebVTT) enquanto baixa

Project: `/home/ravi/projects/torrent-play-poc` (standard-library Python + vanilla JS, no build step).
Read `CONTRACT.md` first. Keep code style, English identifiers, PT-BR UI labels.

Goal: the same ffmpeg that already remuxes video also extracts one embedded subtitle track to WebVTT,
segmented on the same 4 s grid, and the player shows it with a track selector (Portuguese default).

Verified facts (do not re-litigate):
- ffmpeg 7.1.5 in the image, with `-hls_segment_type fmp4`, writing a playlist `index.m3u8` in `out_dir`,
  plus `-map 0:<abs_sub_index> -c:s webvtt`, produces `index_vtt.m3u8` + `index0.vtt`, `index1.vtt`… in the
  SAME `out_dir`, with the A/V playlist unchanged. A subtitle-only ffmpeg output does NOT work
  ("No streams to mux were specified" / "Could not write header"), so the subtitle must ride the existing output.
- This ffmpeg does not emit `#EXT-X-MEDIA:TYPE=SUBTITLES` in a master playlist, so the app serves a synthetic
  master playlist itself.

## 1. `app/stream.py`

Add module constants near the video policy block:
```python
# Text subtitle codecs ffmpeg can convert to WebVTT (image subs such as PGS cannot).
SUB_TITLE_CODECS = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"}
# Language tags/titles treated as Portuguese when choosing the default track.
SUB_LANG_PREFERENCE = ("pt-br", "pt", "por", "pb")
```

In `StreamEngine.__init__` add `self._subs: dict[tuple[str, int], dict] = {}` next to `self._plans`.

New method:
```python
def _sub_plan(self, hash_str: str, file_index: int) -> dict | None
```
- Returns `None` when the file has no usable text subtitle track.
- Cache only positive results in `self._subs` (same key shape as `_plans`), so a transient ffprobe
  failure retries on the next spawn. Any exception → `None` (a probe must never break playback).
- Probe the local partial file (resolve it exactly like `_video_plan` does, via `_torrent` /
  `_file_entry` / `_path_from_entry`) with:
  `ffprobe -v error -select_streams s -show_entries stream=index,codec_name:stream_tags=language,title -of json`
  with `timeout=HLS_PROBE_TIMEOUT`. Parse the JSON `streams` list (import `json` at the top).
- Keep only entries whose `codec_name` (lowercased) is in `SUB_TITLE_CODECS`.
- Choice order: (1) Portuguese — `language` lowercased contains `pt`/`por`/`pb`, or `title` lowercased
  contains `portug` or `brazil`; (2) first entry whose `title` does not contain `forced`;
  (3) first entry. Ties: keep ffprobe order.
- Return `{"index": <absolute stream index, int>, "lang": <language tag or "">,
  "title": <title or "">, "name": <display label>}` where `name` is `Português` when Portuguese,
  else `title` when present, else `language` upper-cased, else `Legenda <n>`.
- Log once with `log.info("hls %s/%s: subtitle track %s (%s) -> webvtt", ...)`.

In `_spawn_locked`, after the `-c:a aac -ac 2 -b:a 160k` block and before `-f hls`, append when a plan exists:
```python
"-map", "0:%d" % sub["index"],
"-c:s", "webvtt",
```
(keep `-map 0:v:0` / `-map 0:a:0?` as they are; `sub = self._sub_plan(hash_str, file_index)`).

New method:
```python
def master_playlist(self, hash_str: str, file_index: int) -> str
```
- Build the playlist text (trailing newline) for `self._hls_out_dir(hash_str, file_index)`:
```
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="<name>",LANGUAGE="<lang or pt>",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="index_vtt.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=8000000,SUBTITLES="subs"
index.m3u8
```
  with the `#EXT-X-MEDIA` line omitted and `,SUBTITLES="subs"` dropped from `STREAM-INF` when
  `_sub_plan` returns `None`. Escape `"` in the name. `LANGUAGE` falls back to `pt` when empty.
- No ffmpeg call and no file write here: the text is served directly by the HTTP layer.

## 2. `app/main.py`

- `guess_type`: add `.vtt` → `text/vtt; charset=utf-8`.
- `_hls`: when `name == "master.m3u8"`, after `ENGINE.ensure_hls(hash_str, index)` serve
  `ENGINE.master_playlist(hash_str, index)` as `application/vnd.apple.mpegurl` with `Cache-Control: no-store`
  (use `_send_bytes`), before touching `hls_file`.
- `_hls` content type for segment files: `.vtt` → `text/vtt; charset=utf-8`; `.m3u8` as today;
  everything else stays `video/mp4`.

## 3. `web/index.html`, `web/app.js`, `web/style.css`

- `index.html`: inside the player card, right after the `.modes` div, add
  `<div class="player-tools"><label class="muted small" for="subs-select">Legenda</label>
  <select id="subs-select" class="subs-select" hidden></select></div>`.
- `style.css`: `.player-tools` = flex row, `gap: 8px`, `align-items: center`, `flex-wrap: wrap`;
  `.subs-select` = dark input matching `.btn` (background `#16191c`, color inherit, border
  `1px solid #2a2f35`, `border-radius: 6px`, `padding: 4px 8px`, `font: inherit`, `max-width: 260px`).
- `app.js`:
  - `startHls` URL becomes `/hls/<hash>/<index>/master.m3u8`.
  - Add `subsSelect: $('subs-select')` to `dom` and reset it (hidden, empty) in `closePlayer`.
  - New `renderSubtitleTracks(hls, token)`: read `hls.subtitleTracks || []`; when empty, hide the select;
    otherwise fill it with `<option value="-1">Desligada</option>` plus one option per track
    (`value=i`, label `track.name || track.lang || ('Faixa ' + (i + 1))`), show the select, then pick the
    default: first track whose `lang` starts with `pt` (case-insensitive) or whose `name` contains
    `portug`, else index 0; apply with `hls.subtitleTrack = chosen; hls.subtitleDisplay = true;` and set
    `select.value = String(chosen)`. Call it on `Hls.Events.MANIFEST_PARSED` and
    `Hls.Events.SUBTITLE_TRACKS_UPDATED`.
  - Wire one `change` listener on `dom.subsSelect` (once, at init): parse `parseInt(value, 10)`, set
    `state.hls.subtitleTrack = n` and `state.hls.subtitleDisplay = n >= 0`.
  - `state.mode === 'direct'` keeps no subtitle UI (hide the select in `startDirect`).
  - Native-HLS path (`dom.video.src` set by hls.js is irrelevant; Safari uses `textTracks`): in
    `startDirect`, after `loadedmetadata`, if `dom.video.textTracks` has entries, fill the select from them
    (`kind === 'subtitles' || kind === 'captions'`) with the same default rule and toggle
    `track.mode = 'showing' | 'disabled'`. Keep this small and guarded with `try/catch`.

## 4. `CONTRACT.md`

Add a short section "Subtitles" documenting: one embedded text track per video is converted to WebVTT by
the same ffmpeg (`index_vtt.m3u8` + `indexN.vtt` in the same HLS dir), the app serves a synthetic
`master.m3u8` declaring `EXT-X-MEDIA TYPE=SUBTITLES` (ffmpeg 7.1 does not write it), the default track is
Portuguese when present, the player shows a track selector, and ASS styling/positioning is lost in WebVTT.
Update the HTTP API table with `GET /hls/{hash}/{index}/master.m3u8`.

## Constraints
- Standard library only in Python; no framework, no build step in `web/`.
- No new dependency, no second ffmpeg process, no extra file written by the app.
- Do not change the direct (`/stream`) mode, the piece reader, or the restart/reaper logic.
- Everything must keep working when a file has no subtitle track at all.
