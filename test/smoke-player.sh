#!/bin/sh
# Standalone player smoke (F1.4): boots app/main.py with EXTERNAL ffmpeg/ffprobe
# and checks health/contract, thumb, HLS, throttle (SIGSTOP/SIGCONT) and stop.
# Reuses test/test_player_smoke.py; never publishes or tags anything.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec python3 "$root/test/test_player_smoke.py" "$@"
