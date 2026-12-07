#!/bin/sh
# Palco — sobe a versão: build +1 (app.js APP_VERSION e sw.js palco-vNN) e etiqueta seguinte
# (cada número de 0 a 9: 1.2.9 → 1.3.0, 1.9.9 → 2.0.0).  Uso:  sh tools/bump.sh
set -e
D=$(cd "$(dirname "$0")/.." && pwd)
A=$(grep -o "APP_VERSION = [0-9]*" "$D/app.js" | grep -o "[0-9]*$")
L=$(grep -o "APP_LABEL = '[0-9.]*'" "$D/app.js" | grep -o "[0-9.]*")
N=$((A + 1))
NL=$(echo "$L" | awk -F. '{a=$1;b=$2;c=$3+1; if(c>9){c=0;b++} if(b>9){b=0;a++} printf "%d.%d.%d", a,b,c}')
sed -i "s/^const APP_VERSION = $A;/const APP_VERSION = $N;/; s/^const APP_LABEL = '$L';/const APP_LABEL = '$NL';/" "$D/app.js"
sed -i "s#^// LABEL: $L#// LABEL: $NL#; s/palco-v$A'/palco-v$N'/" "$D/sw.js"
sh "$D/tools/check-release.sh"
