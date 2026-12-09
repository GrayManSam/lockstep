#!/usr/bin/env bash
# Builds dist/lockstep-promo.mp4 (1920x1080, 30 fps, H.264 + AAC) for YouTube and the store.
#
#   tools/promo-video.sh                 renders on $RENDER_HOST, encodes here
#   RENDER_HOST= tools/promo-video.sh    renders here too
#   MUSIC=/path/to/track.wav tools/promo-video.sh   with a music bed (faded in and out)
#
# Frames come from tools/promo-video.py, which draws the README screenshots
# (node tools/screenshots.mjs first). The encoder needs ffmpeg with libx264.
set -euo pipefail
cd "$(dirname "$0")/.."

RENDER_HOST=${RENDER_HOST-factory@dl380}
OUT=dist/lockstep-promo.mp4
FRAMES=$(mktemp -d)
trap 'rm -rf "$FRAMES"' EXIT
mkdir -p dist

if [[ -n "$RENDER_HOST" ]]; then
  remote=$(ssh "$RENDER_HOST" 'mktemp -d /tmp/lockstep-promo.XXXXXX')
  trap 'rm -rf "$FRAMES"; ssh "$RENDER_HOST" "rm -rf $remote" >/dev/null 2>&1 || true' EXIT
  tar -cf - tools/promo-video.py docs/assets/*.png icons/icon128.png | ssh "$RENDER_HOST" "tar -xf - -C $remote"
  ssh "$RENDER_HOST" "cd $remote && nice -n 10 python3 tools/promo-video.py --assets docs/assets --icon icons/icon128.png --out frames"
  ssh "$RENDER_HOST" "tar -cf - -C $remote/frames ." | tar -xf - -C "$FRAMES"
else
  python3 tools/promo-video.py --assets docs/assets --icon icons/icon128.png --out "$FRAMES"
fi

count=$(find "$FRAMES" -name 'f*.jpg' | wc -l)
seconds=$(python3 -c "print($count / 30)")
audio=(-f lavfi -i anullsrc=r=48000:cl=stereo)
if [[ -n "${MUSIC:-}" ]]; then
  audio=(-i "$MUSIC")
fi
fade_out=$(python3 -c "print(max(0, $seconds - 3))")
ffmpeg -y -hide_banner -loglevel error -framerate 30 -i "$FRAMES/f%05d.jpg" "${audio[@]}" \
  -filter_complex "[1:a]atrim=0:${seconds},asetpts=N/SR/TB,afade=t=in:d=1.5,afade=t=out:st=${fade_out}:d=3,volume=0.85[a]" \
  -map 0:v -map "[a]" -c:v libx264 -preset slow -crf 18 -pix_fmt yuv420p -r 30 \
  -c:a aac -b:a 192k -ar 48000 -t "$seconds" -movflags +faststart "$OUT"
echo "-> $OUT ($count frames, ${seconds}s, $(du -h "$OUT" | cut -f1))"
