# @ravileal/liveplay-player

The liveplay player UI as a mountable ES module: HLS playback (hls.js bundled, no CDN), seek bar with
frame preview, subtitle menu with the server's renditions (including the machine-translated
`Português (auto)`), a caption layer that also works on a phone, the "waiting for data" overlay, OSD
feedback and a TV-ready chrome with auto-hide.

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
  translate: false,                  // turn pt-BR on before the track list is read
  onClose: () => {},                 // X / Esc: the host decides where to go; no callback, no button
  onReport: ({ position, duration }) => {},   // every 15 s of playback and on pause/ended
});

p.handleKey('ArrowDown');   // true when the player consumed the key
p.destroy();                // removes the subtree, its listeners and its timers
```

Optional extras: `title` (raw name; the bar shows it cleaned and keeps the raw one in `title`),
`storage: false` (no resume), `storagePrefix` (default `liveplay.`; the PoC page passes `tp.` so its
cards read the same fraction), `fetch` (a fetch implementation, for tests). hls.js is bundled in the
artifact — the player never fetches a script from a CDN.

### Keys

| key | action |
|---|---|
| `Space` / `Enter` / `k` | play-pause |
| `ArrowLeft` / `ArrowRight` | −10 s / +10 s (with OSD) |
| `ArrowUp` / `ArrowDown` | volume +10 % / −10 % |
| `m` | mute (level zero, second press restores) |
| `f` | fullscreen |
| `s` | subtitles: original ↔ pt-BR pair, else next track |
| `Escape` / back | closes the menu, else calls `onClose` |
| anything else | returns `false` (the host keeps it) |

### What it does not touch

No `window.fetch` patch (an internal `api()` applies `baseUrl`/`token`), no `location`/`history` reads
(`target` and `onClose` carry that), no listener on `window`, and the CSS is entirely inside `.lp-root`
— the host's theme wins through `--accent` (every use is `var(--accent, #4ea1ff)`).

### TV

Mount it on a full-screen route, not a modal: the overlay is `position: fixed; inset: 0`. Route the
remote's keys through `handleKey()`; the player is then the single owner of the D-pad while it is up.
An embedded iframe gets no close button (the embedding modal owns closing).
