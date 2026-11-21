# @ravileal/liveplay-player

The liveplay player UI as a mountable ES module: HLS playback (hls.js bundled, no CDN), seek bar with
frame preview and the torrent piece map, chapter bar with the title under the pointer, skip-intro and
next-episode pills, subtitle menu with the server's renditions (including the machine-translated
`Português (auto)`), a caption layer that also works on a phone, the caption settings modal, the
"waiting for data" overlay, OSD feedback and a TV-ready chrome with auto-hide.

It is the same UI the PoC page and the TV use: the host decides where it goes and who owns the remote.

## Install / build

Inside this repository:

```bash
cd packages/player-ui
npm install        # esbuild (devDependency)
npm run build      # dist/player-ui.js + dist/player-ui.css
```

The build does not touch the network. `node build.mjs` also accepts an `esbuild` already on `PATH`
(or `ESBUILD_BIN=/path/to/esbuild`), which is how `scripts/gate.sh` runs it offline.

## Use

```js
import { mount } from '@ravileal/liveplay-player';
import '@ravileal/liveplay-player/player-ui.css';

const p = mount(containerElement, {
  baseUrl: 'http://host:8498',      // origin of the liveplay server
  token: '…',                        // session token (sent as ?token= and X-Player-Token)
  target: { kind: 'torrent', hash, index },   // or { kind: 'local', ref }
  autoplay: true,
  onClose: () => {},                 // X / Esc: the host decides where to go; no callback, no button
  onReport: ({ position, duration }) => {},   // every 15 s of playback and on pause/ended
  onNext: () => {},                  // the "Próximo episódio" pill; without it the pill never appears
});

p.handleKey('ArrowDown');   // true when the player consumed the key
p.destroy();                // removes the subtree, its listeners and its timers
```

There is no subtitle option: the player derives it from the file. A pt-BR track (language tag **or** title,
the engine's own predicate) is the main one and nothing is translated over it; without one the
`Português (auto)` rendition is selected automatically, and the single translate request is made only when
the server has not published it yet (while the download is still running). The `translate` option of 0.3.x
is therefore ignored.

The translated *document* is one strict pass over the whole file (measured: minutes), so the caption layer
never waits for it with an empty screen. The original track is read at once and stands in, with a small
`Traduzindo… mostrando a legenda original` line one caption line above the text; the fragments of the
translated rendition (`*.pt.vtt`, written one by one and usually ready long before the document) are read
as soon as they cover the playhead, so Portuguese can be on screen while the pass is still running. When
the document does arrive it takes over at the position the video is in — no seek, no reload — and the line
goes away. A file that already ships pt-BR is untouched: no notice, no fragment reads, nothing translated.

Optional extras: `title` (raw name; the bar shows it cleaned and keeps the raw one in `title`),
`storage: false` (no resume), `storagePrefix` (default `liveplay.`; the PoC page passes `tp.` so its
cards read the same fraction), `fetch` (a fetch implementation, for tests). hls.js is bundled in the
artifact — the player never fetches a script from a CDN.

### Keys

| key | action |
|---|---|
| `Space` / `Enter` / `k` | play-pause (on a focused button, `Enter` activates that button) |
| `ArrowLeft` / `ArrowRight` | −10 s / +10 s; with a pill focused, moves the focus pill ↔ OSD instead |
| `ArrowUp` / `ArrowDown` | volume +10 % / −10 % |
| `m` | mute (level zero, second press restores) |
| `f` | fullscreen |
| `c` | subtitles: original ↔ pt-BR pair, else next track |
| `s` | caption settings (opens/closes the modal; the gear does the same) |
| `Escape` / back | closes the caption settings, else the subtitle menu, else calls `onClose` |
| anything else | returns `false` (the host keeps it) |

### What it reads from the engine

| route | what it feeds |
|---|---|
| `/markers/<hash>/<index>`, `/markers/local/<ref>` | duration, chapter bar, intro/credits spans (the pills) |
| `/api/torrents` | the title and where the file starts inside the torrent |
| `/api/torrents/<hash>/pieces` | the 200-cell piece map (torrent targets only) |
| `/hls/<hash>/<index>/index_vtt_pt.m3u8` | the translated fragments read while the pt-BR document is not ready |

A missing answer is never an error: the bar, the pills and the map stay hidden. The probe is retried a
few times at boot, because the first play of a library file can hit the route while ffprobe is still
running.

### Caption settings

The modal writes the same key the standalone player used — `tp.subsStyle` in `localStorage`, a JSON
object of `size`, `color`, `bg` (`none`/`soft`/`solid`), `shadow`, `shadowDir`, `shadowColor`,
`bottomPct` and `font`. `storage: false` does not disable it (it is a view preference, not a resume
position), and a host that wants a clean slate can clear the key.

### What it does not touch

No `window.fetch` patch (an internal `api()` applies `baseUrl`/`token`), no `location`/`history` reads
(`target` and `onClose` carry that), no listener on `window` or `document` (keys are heard on the
player's own root element, which is what makes the settings modal navigable without host glue), and the
CSS is entirely inside `.lp-root` — the host's theme wins through `--accent` (every use is
`var(--accent, #4ea1ff)`).

### TV

Mount it on a full-screen route, not a modal: the overlay is `position: fixed; inset: 0`. Route the
remote's keys through `handleKey()`; the player is then the single owner of the D-pad while it is up.
An embedded iframe gets no close button (the embedding modal owns closing).
