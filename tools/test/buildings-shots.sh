#!/bin/bash
# Screenshots of the 3D buildings (UI hidden), by day and at night:  tools/test/buildings-shots.sh [outdir]
# Prints the build statistics of web/js/buildings.js (buildings, triangles, build time) as "STATS ..." in the errors line.
cd "$(dirname "$0")/../.." || exit 1
OUT=${1:-/tmp/buildings-shots}
HIDE='eval=document.querySelectorAll("#top,#leftcol,#rightcol,#bottom,#labels,#hint,#compass").forEach(e=>e.style.visibility="hidden")'
STATS='eval=console.error("STATS "+JSON.stringify(__mc.scene.buildings.userData.stats))'
view() { echo "eval=__mc.scene.goal.yaw=$1; __mc.scene.flyTo($2,$3,$4,$5)"; }
PORT=${PORT:-8792} node tools/test/shots.mjs "$OUT" "$HIDE" "$STATS" \
  "$(view 0.35 -300 -150 140 0.35)" wait=3500 shot=day_tilted.jpg \
  "$(view -1.94 -250 -185 40 0.1)" wait=3500 shot=day_street.jpg \
  "$(view 0.35 -300 300 90 0.45)" wait=3500 shot=day_houses.jpg \
  "$(view 0 -250 -150 250 1.5)" wait=3500 shot=day_topdown.jpg \
  seek=470 waitprog \
  "$(view 0.35 -300 -150 140 0.35)" wait=3500 shot=night_tilted.jpg \
  "$(view 0.35 -200 0 700 0.8)" wait=3500 shot=night_overview.jpg
