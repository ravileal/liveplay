#!/bin/sh
# test/browser/skip_fixture_media.sh — builds the media the skip measurement
# serves: 1422 s of H.264 fMP4 fragments, 4 s each, EVENT playlist.
#
# The numbers mirror the report: an episode of 1422 s whose opening runs from
# 78 s to 162 s, so a 120 s-produced frontier leaves `intro.end` 42 s ahead of
# what the playlist can cover.
#
# Output goes outside the repo (default: $TMPDIR/liveplay-skip-fixture) so the
# 22 MB of fragments never enter git.
set -eu
DIR="${SKIP_MEDIA_DIR:-${TMPDIR:-/tmp}/liveplay-skip-fixture}"
mkdir -p "$DIR"
if [ -f "$DIR/index.m3u8" ] && [ "$(ls "$DIR"/seg*.m4s 2>/dev/null | wc -l)" -gt 300 ]; then
  echo "media already built in $DIR"
  exit 0
fi
rm -f "$DIR"/*.m4s "$DIR"/*.mp4 "$DIR"/*.m3u8
ffmpeg -y -loglevel error \
  -f lavfi -i "testsrc2=size=320x180:rate=10" -t 1422 \
  -c:v libx264 -preset ultrafast -crf 37 -g 40 -keyint_min 40 -sc_threshold 0 -pix_fmt yuv420p \
  -f hls -hls_time 4 -hls_segment_type fmp4 -hls_list_size 0 -hls_playlist_type event \
  -hls_flags independent_segments -hls_fmp4_init_filename init.mp4 \
  -hls_segment_filename "$DIR/seg%05d.m4s" "$DIR/index.m3u8"
echo "built $(ls "$DIR"/seg*.m4s | wc -l) fragments in $DIR"
