#!/usr/bin/env bash
# Render Mermaid .mmd sources to PNG using the mermaid-cli Docker image — no
# local Node/Chromium install required. Regenerate whenever a diagram changes:
#
#   ./scripts/render-diagrams.sh
#
# Notes:
#  - The minlag/mermaid-cli image is Alpine/musl, so the glibc Chrome that
#    puppeteer downloads won't exec ("not found"). We point puppeteer at the
#    image's system Chromium instead (PUPPETEER_EXECUTABLE_PATH).
#  - We run as the host UID with HOME=/tmp so output PNGs are owned by you and
#    Chromium has a writable profile dir.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIAGRAMS_DIR="${ROOT}/docs/diagrams"
IMAGE="minlag/mermaid-cli"
SCALE="${SCALE:-3}" # 3x for crisp retina/zoom

# --no-sandbox is required inside the container.
printf '{"args":["--no-sandbox","--disable-gpu"]}' > "${DIAGRAMS_DIR}/.puppeteer.json"

shopt -s nullglob
sources=("${DIAGRAMS_DIR}"/*.mmd)
if [ ${#sources[@]} -eq 0 ]; then
  echo "No .mmd files in ${DIAGRAMS_DIR}"; exit 0
fi

for src in "${sources[@]}"; do
  name="$(basename "$src" .mmd)"
  echo "==> rendering ${name}.png (scale ${SCALE}x)"
  docker run --rm -u "$(id -u):$(id -g)" \
    -e HOME=/tmp \
    -e PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser \
    -v "${DIAGRAMS_DIR}:/data" \
    "${IMAGE}" \
    -i "/data/${name}.mmd" \
    -o "/data/${name}.png" \
    -p /data/.puppeteer.json \
    -b white -s "${SCALE}"
done

echo "==> done"
ls -la "${DIAGRAMS_DIR}"/*.png
