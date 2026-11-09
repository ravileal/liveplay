# LivePlay — webOS PoC

Thin webOS web app that loads the existing torrent→HLS player served by the host.
No luna calls, no native media pipeline, no bundled player: the app only resolves a
server URL and hands the TV browser over to it.

## Design constraints (decided)

- **Codec floor:** server always serves **H.264 High@4.2**, 8-bit, `yuv420p`, up to 1080p,
  with **AAC-LC stereo** in fMP4 + **WebVTT** subtitles. The TV's own codec matrix is
  irrelevant because the box transcodes.
- **Chromium:** `hls.js` 1.x needs MSE with `video/mp4` (Chrome 39+), so no per-version
  branching is needed. The only rule is a floor: below the pinned version, the app is
  unsupported.
- **No platform APIs:** playback is `<video>` + MSE + key events. HDR/Dolby passthrough
  and native HLS (`luna`) are explicitly out of scope.
- **Distribution:** sideload `.ipk` through Homebrew Channel (installs via
  `com.webos.appInstallService`, stays installed). No Homebrew account, no LG partner
  certification. Dev Mode is needed once, to get the first install in.

## Layout

```
webos/
  appinfo.json   # webOS manifest, app id com.ravileal.liveplay
  index.html     # shell: probes the server, then redirects to it
  config.js      # server URL used by the app
  icon.png / largeIcon.png
  install.sh     # toolchain / device / deploy
```

## One-time TV setup

1. Install the **Dev Mode** app from the LG Content Store, sign in, enable **Dev Mode**,
   and note the passphrase (session lasts ~1000 h; it only needs to exist until the
   Homebrew Channel takes over).
2. Put the TV on the same LAN as the host.

## Commands

```bash
# 1. toolchain, once (no sudo, disposable under .webos-toolchain/)
./webos/install.sh toolchain

# 2. register the TV, once (prompts for the Dev Mode passphrase)
./webos/install.sh device 192.168.1.50

# 3. package + install + launch (idempotent, every iteration)
./webos/install.sh deploy
```

`DEVICE=<alias>` overrides the device alias (default `tv`).

## Known gaps (server side, not the app)

- ~~`hls.js` from CDN~~ — now self-hosted: `web/hls.min.js` (pinned 1.7.4) served as
  `/static/hls.min.js`. The TV has no route to jsdelivr (measured: script load timed out),
  which is what made the player fall back to direct mode.
- Encoder declares a fixed `-level 5.1`; it must follow the resolution (4.2 up to 1080p).
- `HLS_VIDEO_TRANSCODE=auto` stream-copies when the probe reads the file, which is what
  shipped HEVC to the TV; the TV path needs a compat mode that always transcodes.
