#!/bin/sh
# Debug: tile frames of a render at several timestamps into one JPEG.
#   sh pipelines/static-to-motion/scripts/frames.sh <video.mp4> <out.jpg> [times...]
set -e
in="$1"; out="$2"; shift 2
[ $# -eq 0 ] && set -- 0.4 1.5 3 5 7.8
tmp=$(mktemp -d)
i=0
for t in "$@"; do
  ffmpeg -v error -y -ss "$t" -i "$in" -frames:v 1 -vf "scale=-2:720" "$tmp/f$i.png"
  i=$((i+1))
done
ffmpeg -v error -y -pattern_type glob -i "$tmp/f*.png" -filter_complex "tile=${i}x1:padding=8:color=0x222222" -frames:v 1 "$out"
rm -rf "$tmp"
echo "$out"
