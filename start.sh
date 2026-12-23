#!/usr/bin/env bash
#
# CytoCanvas を起動する。
#
#   ./start.sh              起動して画面を開く（すでに動いていれば画面だけ開く）
#   ./start.sh --restart    立ち上げ直す
#   ./start.sh --stop       止める（起動した画面で Ctrl-C でもよい）
#   ./start.sh --dev        開発用。画面を vite で動かし、変更をすぐ反映する
#   ./start.sh --backend    処理部分だけ
#
# 環境変数:
#   FACS_PORT=8777          ポート
#   FACS_WEB_PORT=5273      --dev の画面のポート
#   FACS_PYTHON=...         使う Python（3.12 以降）
#   FACS_CACHE_DIR=...      部品とログの置き場所
#   FACS_NO_OPEN=1          ブラウザを開かない
#
# Python の部品・組み立てた画面・ログは、このフォルダの外（キャッシュ）に置く。
# このフォルダが Dropbox や iCloud の中にあっても、同期に載せないため。
# 測定ファイル（FCS）は読むだけで、書き換えない。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${FACS_CACHE_DIR:-}" ]; then CACHE="$FACS_CACHE_DIR"
elif [ "$(uname)" = "Darwin" ]; then CACHE="$HOME/Library/Caches/CytoCanvas"
else CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/cytocanvas"; fi
PORT="${FACS_PORT:-8777}"
WEB_PORT="${FACS_WEB_PORT:-5273}"
RUN="$CACHE/run"
# ★pid とログはポートごと。検証用に別のポートで動かしたものと取り違えない。
PIDF="$RUN/backend.$PORT.pid"
LOG="$RUN/backend.$PORT.log"
WEB_PIDF="$RUN/web.$WEB_PORT.pid"
WEB_LOG="$RUN/web.$WEB_PORT.log"
mkdir -p "$RUN"

MODE="app"; RESTART=0
for a in "$@"; do
  case "$a" in
    --restart) RESTART=1 ;;
    --dev)     MODE="dev" ;;
    --backend) MODE="backend" ;;
    --stop)    MODE="stop" ;;
    -h|--help) sed -n '3,21p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "分からない指定: $a（--help で一覧）" >&2; exit 2 ;;
  esac
done

say()  { printf '%s\n' "$*"; }
die()  { printf 'エラー: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 止める
# ---------------------------------------------------------------------------
# ★終わるのを待つ。処理部分は、終わるときに自動保存を書き切る。
stop_pidfile() {
  local f="$1" pid i
  [ -f "$f" ] || return 1
  pid="$(cat "$f" 2>/dev/null)"; rm -f "$f"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1
  pkill -TERM -P "$pid" 2>/dev/null
  kill -TERM "$pid" 2>/dev/null
  for i in $(seq 1 100); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.1; done
  kill -KILL "$pid" 2>/dev/null
  return 0
}

if [ "$MODE" = "stop" ]; then
  n=0
  if [ -n "${FACS_PORT:-}${FACS_WEB_PORT:-}" ]; then
    stop_pidfile "$PIDF" && n=1
    stop_pidfile "$WEB_PIDF" && n=1
  else
    for f in "$RUN"/*.pid; do [ -e "$f" ] && stop_pidfile "$f" && n=1; done
  fi
  [ "$n" = 1 ] && say "止めました。" || say "動いていません。"
  exit 0
fi

# ---------------------------------------------------------------------------
# 用意（初回と、更新したときだけ時間がかかる）
# ---------------------------------------------------------------------------
sum_of() { (cd "$HERE" && find "$@" -type f ! -name '*.test.ts' ! -name '*.pyc' ! -name '.DS_Store' -print0 2>/dev/null \
              | LC_ALL=C sort -z | xargs -0 shasum | shasum | cut -c1-12); }

python_ok() { "$1" -c 'import sys; sys.exit(sys.version_info < (3, 12))' >/dev/null 2>&1; }

prepare_python() {
  local req="$HERE/backend/requirements.txt" p py="" uv
  VENV="$CACHE/python-$(shasum "$req" | cut -c1-12)"
  [ -f "$VENV/.ready" ] && "$VENV/bin/python" -c 'pass' >/dev/null 2>&1 && return
  for p in "${FACS_PYTHON:-}" python3.14 python3.13 python3.12 python3 \
           /opt/homebrew/bin/python3 /usr/local/bin/python3 /opt/anaconda3/bin/python3; do
    [ -n "$p" ] && command -v "$p" >/dev/null 2>&1 && python_ok "$p" && py="$(command -v "$p")" && break
  done
  uv="$(command -v uv || true)"
  [ -n "$py$uv" ] || die "Python 3.12 以降が見つかりません。https://www.python.org/downloads/ から入れてください。"
  say "Python の部品を用意しています（初回だけ・1分ほど）…"
  rm -rf "$VENV"
  if [ -n "$uv" ]; then
    "$uv" venv -q --python "${py:-3.12}" "$VENV" \
      && "$uv" pip install -q --python "$VENV/bin/python" -r "$req"
  else
    "$py" -m venv "$VENV" && "$VENV/bin/python" -m pip install -q --disable-pip-version-check -r "$req"
  fi || { rm -rf "$VENV"; die "Python の部品を用意できませんでした（ネットワークにつながっているか確認してください）。"; }
  touch "$VENV/.ready"
  for p in "$CACHE"/python-*; do [ "$p" = "$VENV" ] || rm -rf "$p"; done
}

prepare_web() {
  local want src="$CACHE/web/src/frontend" lock
  want="$(sum_of frontend/src frontend/public frontend/index.html frontend/package.json \
                 frontend/package-lock.json frontend/vite.config.ts shared)"
  WEB_DIST="$CACHE/web/dist"
  [ "$(cat "$WEB_DIST/.built" 2>/dev/null)" = "$want" ] && return
  command -v npm >/dev/null 2>&1 || die "Node.js が見つかりません。https://nodejs.org/ から 22.12 以降を入れてください。"
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=12)?0:1)' \
    || die "Node.js が古いです（$(node --version)）。22.12 以降にしてください。"
  say "画面を組み立てています…"
  mkdir -p "$src"
  rm -rf "$src/src" "$src/public" "$CACHE/web/src/shared"
  (cd "$HERE" && tar cf - --exclude node_modules --exclude dist frontend shared) \
    | tar xf - -C "$CACHE/web/src" || die "画面の元をコピーできませんでした。"
  lock="$(shasum "$src/package-lock.json" | cut -c1-12)"
  if [ "$(cat "$src/node_modules/.lock" 2>/dev/null)" != "$lock" ]; then
    (cd "$src" && npm ci --no-audit --no-fund --no-progress --loglevel=error >/dev/null) \
      || die "画面の部品を用意できませんでした（ネットワークにつながっているか確認してください）。"
    printf '%s' "$lock" > "$src/node_modules/.lock"
  fi
  (cd "$src" && node_modules/.bin/vite build --outDir "$CACHE/web/dist.new" --emptyOutDir --logLevel error) \
    || die "画面を組み立てられませんでした。"
  printf '%s' "$want" > "$CACHE/web/dist.new/.built"
  rm -rf "$WEB_DIST" && mv "$CACHE/web/dist.new" "$WEB_DIST"
}

prepare_python
[ "$MODE" = "app" ] && prepare_web
BUILD="$(sum_of backend/api backend/core backend/requirements.txt)-$(cat "${WEB_DIST:-/nonexistent}/.built" 2>/dev/null || echo none)"

# ---------------------------------------------------------------------------
# すでに動いているか
# ---------------------------------------------------------------------------
URL="http://127.0.0.1:$PORT/"
open_url() { [ "${FACS_NO_OPEN:-}" = "1" ] || { command -v open >/dev/null 2>&1 && open "$1"; } || true; }

health="$(curl -fsS -m 3 "${URL}api/health" 2>/dev/null || true)"
if [ -n "$health" ]; then
  case "$health" in
    *'"name":"CytoCanvas"'*) ;;
    *'"n_samples":0'*) RESTART=1 ;;
    *) [ "$RESTART" = 1 ] || die "ポート $PORT で以前の版が動いています。作業を保存してから ./start.sh --restart で入れ替えてください。" ;;
  esac
  if [ "$RESTART" = 0 ] && [ "$MODE" = "app" ]; then
    case "$health" in *"\"build\":\"$BUILD\""*) say "動いています: $URL"; open_url "$URL"; exit 0 ;; esac
    say "新しい版に入れ替えます（開いている内容は引き継がれます）…"
  fi
  if ! stop_pidfile "$PIDF"; then
    # このスクリプトの記録に無い（以前の版の start.sh や、手で起動したもの）
    old="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
    case "$(ps -o command= -p "${old:-0}" 2>/dev/null)" in
      *"uvicorn api.main:app"*) echo "$old" > "$PIDF"; stop_pidfile "$PIDF" ;;
      *) die "ポート $PORT を空けられませんでした。" ;;
    esac
  fi
elif [ -n "$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)" ]; then
  die "ポート $PORT は別のアプリが使っています。FACS_PORT=8778 ./start.sh のように番号を変えてください。"
fi

# ---------------------------------------------------------------------------
# 起動
# ---------------------------------------------------------------------------
cleanup() {
  trap - INT TERM EXIT
  [ "$MODE" = "dev" ] && stop_pidfile "$WEB_PIDF"
  # 別の start.sh が入れ替えた後なら、そちらのものを止めない
  [ "$(cat "$PIDF" 2>/dev/null)" = "$PID" ] && stop_pidfile "$PIDF"
  exit "${1:-0}"
}
RELOAD=()
[ "$MODE" = "dev" ] && RELOAD=(--reload --reload-dir "$HERE/backend")
# ★端末を閉じただけで処理部分が即死しないように HUP は無視させ、下の cleanup から止める
#   （終わるときに自動保存を書き切るため）。
( trap "" HUP; cd "$HERE/backend" \
  && FACS_WEB_DIST="${WEB_DIST:-}" FACS_BUILD="$BUILD" PYTHONDONTWRITEBYTECODE=1 \
     exec "$VENV/bin/python" -m uvicorn api.main:app --host 127.0.0.1 --port "$PORT" \
          --log-level warning ${RELOAD[@]+"${RELOAD[@]}"} ) > "$LOG" 2>&1 &
PID=$!
echo "$PID" > "$PIDF"
trap 'cleanup 0' INT TERM HUP
trap 'cleanup $?' EXIT

for i in $(seq 1 300); do
  curl -fsS -m 2 "${URL}api/health" >/dev/null 2>&1 && break
  kill -0 "$PID" 2>/dev/null || { tail -20 "$LOG" >&2; die "起動できませんでした（ログ: $LOG）。"; }
  sleep 0.1
done

if [ "$MODE" = "dev" ]; then
  [ -d "$HERE/frontend/node_modules" ] || (cd "$HERE/frontend" && npm ci --no-audit --no-fund) \
    || die "画面の部品を用意できませんでした。"
  # ★中継先を必ず渡す。渡さないと、別のポートで動かした検証用の画面が 8777 を操作する。
  ( cd "$HERE/frontend" && VITE_API_TARGET="http://127.0.0.1:$PORT" \
      exec npx vite --port "$WEB_PORT" --strictPort ) > "$WEB_LOG" 2>&1 &
  echo $! > "$WEB_PIDF"
  URL="http://localhost:$WEB_PORT/"
  for i in $(seq 1 100); do curl -fsS -m 2 "$URL" >/dev/null 2>&1 && break; sleep 0.1; done
fi

say "起動しました: $URL"
say "止めるときは Ctrl-C（別の画面からは ./start.sh --stop）"
[ "$MODE" = "backend" ] || open_url "$URL"

while kill -0 "$PID" 2>/dev/null; do sleep 1; done
# 止められた（--stop・入れ替え）なら静かに終わる。落ちたのなら理由を出す
if [ "$(cat "$PIDF" 2>/dev/null)" = "$PID" ]; then
  tail -20 "$LOG" >&2
  rm -f "$PIDF"
  die "処理部分が止まりました（ログ: $LOG）。"
fi
