#!/bin/bash
# Reference vs output contact sheet for a structure-driven B-roll render: one row per reference shot
# (reference frame | output frame at the same time, both at the shot's midpoint), plus output frames every 0.5 s.
#   bash scripts/contact-sheet.sh <reference.mp4> <render.mp4> <manifest.json> <out-dir>
set -euo pipefail
REF="$1"; OUT="$2"; MAN="$3"; DIR="$4"
mkdir -p "$DIR"
W=$(mktemp -d); trap "rm -rf $W" EXIT
mkdir -p "$W/frames" "$W/rows"
TIMES=$(python3 -c "
import json,sys
m=json.load(open(sys.argv[1])); a=m['analysis']
for st,sh in zip(a['structure']['shots'], a['shots']):
    print(f\"{st['start_s']+st['duration_s']/2:.2f} {sh['id']} {sh['source']}\")
" "$MAN")
i=0
while read -r T ID SRC; do
  i=$((i+1)); n=$(printf "%02d" $i)
  ffmpeg -v error -y -ss "$T" -i "$REF" -frames:v 1 -vf "scale=-2:540" "$W/rows/r$n-ref.jpg"
  ffmpeg -v error -y -ss "$T" -i "$OUT" -frames:v 1 -vf "scale=-2:540" "$W/rows/r$n-out.jpg"
  ffmpeg -v error -y -i "$W/rows/r$n-ref.jpg" -i "$W/rows/r$n-out.jpg" -filter_complex "[0][1]hstack=inputs=2,pad=iw+20:ih+20:10:10:color=0x111111" "$W/rows/row$n.jpg"
  echo "row $n: $ID ($SRC) @ ${T}s"
done <<< "$TIMES"
# Shots in a grid of 3 rows per column block (ref | output pairs).
ls "$W"/rows/row*.jpg > "$W/rows/list.txt"
N=$(wc -l < "$W/rows/list.txt" | tr -d ' ')
COLS=3; ROWS=$(( (N + COLS - 1) / COLS ))
ffmpeg -v error -y -pattern_type glob -i "$W/rows/row*.jpg" -vf "tile=${COLS}x${ROWS}:color=0x111111" -frames:v 1 "$DIR/ref-vs-output.jpg"
# Output every 0.5 s.
ffmpeg -v error -y -i "$OUT" -vf "fps=2,scale=-2:320" "$W/frames/f%04d.jpg"
ffmpeg -v error -y -pattern_type glob -i "$W/frames/f*.jpg" -vf "tile=12x6:color=0x111111" "$DIR/output-every-0.5s-%02d.jpg"
echo "wrote $DIR/ref-vs-output.jpg and $DIR/output-every-0.5s-*.jpg"
