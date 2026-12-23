#!/usr/bin/env bash
#
# Mac アプリ（CytoCanvas.app）を組み立てて、配布用の DMG にする。
#
#   desktop/build.sh            できたものは desktop/dist/CytoCanvas-<版>-<種類>.dmg
#   desktop/build.sh --test     続けて、できたアプリを実際に動かして確かめる（e2e/）
#
# 作れるのは、この Mac と同じ種類（arm64 = Apple シリコン / x64 = Intel）だけ。
# 必要なもの: Python 3.12 以降（FACS_PYTHON で指定できる）と Node.js 22.12 以降。
# 部品と作業中のものは、このフォルダの外（FACS_CACHE_DIR の app/）に置く。次の組み立てで
# 使い回すので、残しておく（要らなくなったら、フォルダごと捨ててよい）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${FACS_CACHE_DIR:-$HOME/Library/Caches/CytoCanvas}/app"
SRC="$WORK/src"
case "$(uname -m)" in arm64) ARCH=arm64 ;; *) ARCH=x64 ;; esac
say() { printf '\n== %s\n' "$*"; }

# ---- 元を、外へ写す
mkdir -p "$SRC"
rsync -a --delete --exclude node_modules --exclude dist --exclude __pycache__ --exclude .DS_Store \
  "$ROOT/backend" "$ROOT/frontend" "$ROOT/shared" "$ROOT/desktop" "$SRC/"
VERSION="$(sed -n 's/^VERSION = "\(.*\)"$/\1/p' "$SRC/backend/core/version.py")"
[ -n "$VERSION" ]

# ---- 部品をそろえて、画面・殻・処理部分を同時に用意する
npm_ci() {                       # 前と同じ lock なら入れ直さない
  local lock; lock="$(shasum "$SRC/$1/package-lock.json" | cut -c1-12)"
  [ "$(cat "$SRC/$1/node_modules/.lock" 2>/dev/null)" = "$lock" ] && return
  (cd "$SRC/$1" && npm ci --no-audit --no-fund --no-progress --loglevel=error)
  printf '%s' "$lock" > "$SRC/$1/node_modules/.lock"
}
build_web() {
  npm_ci frontend
  (cd "$SRC/frontend" && node_modules/.bin/vite build --logLevel error)
}
fetch_shell() {
  npm_ci desktop
  [ -d "$SRC/desktop/node_modules/electron/dist" ] || node "$SRC/desktop/node_modules/electron/install.js"
}
PY="$WORK/python-$(cat "$SRC/backend/requirements.txt" "$SRC/desktop/requirements.txt" | shasum | cut -c1-12)"
build_server() {
  if [ ! -f "$PY/.ready" ]; then
    "${FACS_PYTHON:-python3}" -c 'import sys; assert sys.version_info >= (3, 12), "Python 3.12 以降が要る"'
    "${FACS_PYTHON:-python3}" -m venv "$PY"
    "$PY/bin/python" -m pip install -q --disable-pip-version-check -r "$SRC/desktop/requirements.txt"
    touch "$PY/.ready"
  fi
  cd "$SRC/backend"
  "$PY/bin/python" -m PyInstaller serve.py --name cytocanvas-server \
    --noconfirm --clean --log-level ERROR \
    --distpath "$SRC/server" --workpath "$WORK/pyinstaller" --specpath "$WORK/pyinstaller" \
    --exclude-module tkinter --exclude-module matplotlib --exclude-module IPython --exclude-module pytest \
    --exclude-module setuptools --exclude-module readline   # readline は GPL。使わないので入れない
}
say "画面と処理部分を組み立てる（初回は、部品を取り寄せる）"
JOBS=()
for part in build_web fetch_shell build_server; do (set -e; "$part") & JOBS+=($!); done
for job in "${JOBS[@]}"; do wait "$job" || { echo "組み立てられなかった" >&2; exit 1; }; done
"$PY/bin/python" "$SRC/desktop/licenses.py" "$SRC"

# ---- アプリ。動く macOS の下限は、中の部品に合わせる
say "アプリにする"
MIN="$(find "$SRC/server" -type f \( -name '*.so' -o -name '*.dylib' -o -name cytocanvas-server \) -print0 \
  | xargs -0 -n 50 otool -l | awk '$1 == "minos" {print $2}' | sort -uV | tail -1)"
echo "macOS $MIN 以降"
# 署名は証明書を使わない簡易なもの。GitHub の PR でも省かせない（省くと、署名が壊れたアプリになって動かない）
(cd "$SRC/desktop" && CSC_IDENTITY_AUTO_DISCOVERY=false CSC_FOR_PULL_REQUEST=true \
  node_modules/.bin/electron-builder --mac dmg "--$ARCH" --publish never \
  "-c.extraMetadata.version=$VERSION" "-c.mac.minimumSystemVersion=$MIN")
APP="$(ls -d "$SRC"/out/mac*/CytoCanvas.app)"
codesign --verify --deep --strict "$APP"

mkdir -p "$ROOT/desktop/dist"
cp -f "$SRC/out/CytoCanvas-$VERSION-$ARCH.dmg" "$ROOT/desktop/dist/"

if [ "${1:-}" = "--test" ]; then
  say "できたアプリを動かして確かめる"
  (cd "$SRC/desktop" && CYTOCANVAS_APP="$APP/Contents/MacOS/CytoCanvas" npm test)
fi
say "できました: $ROOT/desktop/dist/CytoCanvas-$VERSION-$ARCH.dmg"
