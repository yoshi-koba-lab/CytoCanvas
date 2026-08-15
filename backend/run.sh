#!/usr/bin/env bash
# cytocanvas backend を 127.0.0.1:8777 で起動する（localhost 専用・認証なし）。
#
#   ./run.sh              通常起動
#   ./run.sh --reload     開発用（ファイル変更で再起動）
#   FACS_PYTHON=... ./run.sh   Python を差し替える
#
# ★元データ（/Volumes/DATA/... など）は読み取りしかしない。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

PY="${FACS_PYTHON:-/opt/anaconda3/bin/python3}"
if ! command -v "$PY" >/dev/null 2>&1; then
  PY="$(command -v python3)"
fi

HOST="${FACS_HOST:-127.0.0.1}"
PORT="${FACS_PORT:-8777}"

echo "cytocanvas backend: http://${HOST}:${PORT}/api/health  (python: ${PY})"
exec "$PY" -m uvicorn api.main:app --host "$HOST" --port "$PORT" "$@"
