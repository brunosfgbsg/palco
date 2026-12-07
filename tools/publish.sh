#!/bin/sh
# Palco — publica a versão atual: verifica, cria ../Palco-web-v<versão>.zip e faz commit + push para o GitHub
# (o GitHub Pages publica sozinho em 1–2 min).  Uso (na raiz do repositório):
#   sh tools/publish.sh "descrição curta do que mudou"
set -e
D=$(cd "$(dirname "$0")/.." && pwd)
cd "$D"
sh tools/check-release.sh
L=$(grep -o "APP_LABEL = '[0-9.]*'" app.js | grep -o "[0-9.]*")
Z="$(dirname "$D")/Palco-web-v$L.zip"
rm -f "$Z"
zip -qr "$Z" . -x '.git/*' '*.DS_Store'
git add -A
git -c user.name="Bruno S. Gonçalves" -c user.email="brunosfgbsg@users.noreply.github.com" \
  commit -qm "Palco v$L — ${1:-atualização}

Co-Authored-By: Claude <noreply@anthropic.com>"
git -c push.negotiate=true push origin HEAD 2>&1 | tail -1
echo "$Z"
