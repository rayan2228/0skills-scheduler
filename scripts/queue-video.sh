#!/bin/bash
# Queue a Reel for Instagram. Run from a clone of this repo (Claude does this from the claude-videos pipeline).
#   scripts/queue-video.sh <slug> <ISO time, e.g. 2026-12-04T20:00:00+06:00> <final.mp4> <thumbnail.png> <caption-ig.txt>
# 1. makes an Instagram-safe copy (H.264 high@4.0, 30 fps, 2 s keyframes, 2.5 Mbps, AAC 128k/48 kHz, faststart)
# 2. pushes it + the cover to branch media/<slug> (public raw links Instagram fetches; deleted after posting)
# 3. writes queue/<slug>.json on main and pushes
set -euo pipefail
SLUG="$1"; AT="$2"; SRC="$3"; COVER="$4"; CAP="$5"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$REPO_DIR/posted/$SLUG.json" ] && { echo "already posted: $SLUG"; exit 2; }
node -e 'const t=Date.parse(process.argv[1]); if(isNaN(t)||t-Date.now()<20*60e3){console.error("time must be valid and >20 min ahead");process.exit(1)}' "$AT"
W="$(mktemp -d)"
ffmpeg -v error -y -i "$SRC" -c:v libx264 -preset veryfast -profile:v high -level 4.0 -pix_fmt yuv420p -r 30 -g 60 -keyint_min 60 -sc_threshold 0 \
  -b:v 2500k -maxrate 2500k -bufsize 5000k -c:a aac -b:a 128k -ar 48000 -ac 2 -movflags +faststart "$W/video.mp4"
cp "$COVER" "$W/cover.png"
SIZE=$(stat -c %s "$W/video.mp4"); [ "$SIZE" -lt 95000000 ] || { echo "video.mp4 is $SIZE bytes (>95 MB, GitHub limit 100 MB)"; exit 1; }
( cd "$W" && git init -q -b "media/$SLUG" && git add video.mp4 cover.png \
  && git -c user.name="Rayan Hossain" -c user.email="rayan2228@users.noreply.github.com" commit -qm "media: $SLUG" \
  && git push -f -q "$(git -C "$REPO_DIR" remote get-url origin)" "media/$SLUG" )
echo "✓ media/$SLUG pushed ($((SIZE/1000000)) MB)"
cd "$REPO_DIR"
node -e 'const fs=require("fs");const [s,at,cap]=process.argv.slice(1);fs.writeFileSync(`queue/${s}.json`,JSON.stringify({slug:s,at,caption:fs.readFileSync(cap,"utf8").trim(),branch:`media/${s}`},null,2)+"\n")' "$SLUG" "$AT" "$CAP"
git add "queue/$SLUG.json"
git -c user.name="Rayan Hossain" -c user.email="rayan2228@users.noreply.github.com" commit -qm "queue: $SLUG at $AT"
git push -q origin main
echo "✓ queued $SLUG for $AT"
rm -rf "$W"
