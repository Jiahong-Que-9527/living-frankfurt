#!/bin/sh
# Frankfurt's recipe: the worldwide bake (OpenStreetMap, Overture, open elevation), then what is Frankfurt's own.
# Run through `npm run bake` (tools/bake.sh), which sets CITY, ROOT, G (downloads) and OUT (tiles).
set -e
: "${ROOT:?run this with: npm run bake}"; cd "$ROOT"; B=cities/frankfurt/bake; PY=$ROOT/.geo/venv-world/bin/python
sh tools/bake/world.sh
# the timetable of all Germany, cut to this map (about 290 MB read as a stream); the running server renews it by itself each week
[ -s data/timetable.json.gz ] || node --import tsx cities/frankfurt/adapters/transit/_timetable.ts data/timetable.json.gz
# the course of every line, matched to tracks and streets: the coloured lines on the ground and the way vehicles take
"$PY" $B/transit.py "$G" "$OUT" data/timetable.json.gz
# which buildings Wikipedia or Wikimedia Commons knows, from Wikidata; a layer beside the tiles
"$PY" $B/wiki.py "$G" "$OUT"
