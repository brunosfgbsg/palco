#!/bin/sh
# Palco — verificações antes de publicar: ficheiros não vazios, sintaxe JS e versões iguais em app.js e sw.js.
# Uso (na raiz do repositório):  sh tools/check-release.sh
set -e
D=$(cd "$(dirname "$0")/.." && pwd)
for f in index.html app.js styles.css sw.js pitch-worklet.js stretch-worker.js signalsmith-stretch.js manifest.webmanifest; do
  [ -s "$D/$f" ] || { echo "VAZIO: $f"; exit 1; }
done
for f in app.js sw.js pitch-worklet.js stretch-worker.js signalsmith-stretch.js; do node --check "$D/$f"; done
A=$(grep -o "APP_VERSION = [0-9]*" "$D/app.js" | grep -o "[0-9]*$")
S=$(grep -o "palco-v[0-9]*" "$D/sw.js" | head -1 | grep -o "[0-9]*$")
[ "$A" = "$S" ] || { echo "VERSÕES DIFERENTES app=$A sw=$S"; exit 1; }
L1=$(grep -o "APP_LABEL = '[0-9.]*'" "$D/app.js" | grep -o "[0-9.]*")
L2=$(grep -o "LABEL: [0-9.]*" "$D/sw.js" | grep -o "[0-9.]*$")
[ "$L1" = "$L2" ] || { echo "ETIQUETAS DIFERENTES app=$L1 sw=$L2"; exit 1; }
echo "OK build $A · v$L1"
