#!/usr/bin/env bash
#
# cytocanvas をバックエンド + フロントまとめて起動する。
#
#   ./start.sh              バックエンド(8777) + vite dev(5273)。Ctrl-C で両方止まる
#   ./start.sh --single     フロントをビルドしてバックエンド1本(8777)で配信する
#   ./start.sh --backend    バックエンドだけ
#   ./start.sh --stop       起動しっぱなしのプロセスを止める
#
# 環境変数で上書きできる:
#   FACS_PYTHON=/opt/anaconda3/bin/python3   Python
#   FACS_PORT=8777                            バックエンドのポート
#   FACS_WEB_PORT=5273                        vite dev のポート
#   FACS_NO_OPEN=1                            ブラウザを自動で開かない
#
# ★元データ（/Volumes/DATA/... など）は読み取りしかしない。
#   ワークスペース JSON や書き出しは、ユーザが指定した別の場所にだけ書く。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND="$HERE/backend"
FRONTEND="$HERE/frontend"
RUNDIR="$HERE/.run"
mkdir -p "$RUNDIR"

PY="${FACS_PYTHON:-/opt/anaconda3/bin/python3}"
PORT="${FACS_PORT:-8777}"
WEB_PORT="${FACS_WEB_PORT:-5273}"
# ★pid/log は **ポート別**。共有にすると、別ポートで動かした検証用プロセスの
#   --stop が本番（8777）を kill する事故が起きる（実際に起きた）。
BACK_PIDF="$RUNDIR/backend.$PORT.pid"
WEB_PIDF="$RUNDIR/frontend.$WEB_PORT.pid"
BACK_LOG="$RUNDIR/backend.$PORT.log"
WEB_LOG="$RUNDIR/frontend.$WEB_PORT.log"
MODE="dev"

case "${1:-}" in
  --single|--build) MODE="single" ;;
  --backend)        MODE="backend" ;;
  --stop)           MODE="stop" ;;
  -h|--help)        sed -n '2,20p' "$0"; exit 0 ;;
  "")               ;;
  *) echo "不明な引数: $1（--single / --backend / --stop / --help）" >&2; exit 2 ;;
esac

# ---------------------------------------------------------------------------
say()  { printf '\033[36m[facs]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[facs]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[facs]\033[0m %s\n' "$*" >&2; exit 1; }

port_pid() {  # 指定ポートを LISTEN している PID
  lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -1
}

# 1つの pid ファイルを止める。返り値 0 = 実際に止めた。
stop_pidfile() {
  local f="$1" pid
  [ -f "$f" ] || return 1
  pid="$(cat "$f" 2>/dev/null || true)"
  if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    # 子（uvicorn の reloader / npm の vite）ごと落とす
    pkill -P "$pid" 2>/dev/null || true
    rm -f "$f"
    return 0
  fi
  rm -f "$f"          # 死んだ pid の置き土産は掃除する
  return 1
}

# --stop の対象。
#   引数なし         … **このスクリプトが起動した全インスタンス**（pid ファイルを総なめ）
#   FACS_PORT 等あり … そのポートのものだけ
#
# ★総なめにする理由: pid/log をポート別にしたのは、検証用に別ポートで動かした
#   プロセスの --stop が本番（8777）を kill する事故を防ぐため。ただし当初は
#   「いまの環境変数から決まる2つ」しか見ていなかったので、FACS_PORT=9000 で
#   起動したインスタンスは素の `--stop` から**見えず**、「起動中のプロセスは
#   見つからなかった」と言いながら生き残っていた（事故の裏返し）。
#   pid ファイルは必ずこのスクリプトが書いたものなので、総なめでも他人の
#   プロセスを撃つことはない。
stop_all() {
  local stopped=0 f
  if [ -n "${FACS_PORT:-}${FACS_WEB_PORT:-}" ]; then
    for f in "$BACK_PIDF" "$WEB_PIDF"; do
      stop_pidfile "$f" && stopped=1
    done
  else
    for f in "$RUNDIR"/backend.*.pid "$RUNDIR"/frontend.*.pid; do
      [ -e "$f" ] || continue          # glob が展開されなかった場合
      stop_pidfile "$f" && stopped=1
    done
  fi
  [ "$stopped" = 1 ] && say "停止した。" || say "起動中のプロセスは見つからなかった。"
}

if [ "$MODE" = "stop" ]; then stop_all; exit 0; fi

# ---------------------------------------------------------------------------
# 事前チェック
# ---------------------------------------------------------------------------
command -v "$PY" >/dev/null 2>&1 || PY="$(command -v python3 || true)"
[ -n "$PY" ] || die "python3 が見つからない。FACS_PYTHON=... で指定すること。"

"$PY" - <<'EOF' || die "Python の依存が足りない。 pip install -r backend/requirements.txt"
import sys
missing = []
for m in ("fastapi", "uvicorn", "numpy", "scipy", "pydantic", "PIL"):
    try:
        __import__(m)
    except ImportError:
        missing.append(m)
if missing:
    print("不足:", ", ".join(missing), file=sys.stderr)
    sys.exit(1)
EOF

if [ "$MODE" != "backend" ]; then
  command -v npm >/dev/null 2>&1 || die "npm が見つからない（Node 20+ が要る）。"
  if [ ! -d "$FRONTEND/node_modules" ]; then
    say "フロントの依存を入れる（初回のみ・数十秒）…"
    (cd "$FRONTEND" && npm install --no-audit --no-fund) || die "npm install に失敗した。"
  fi
fi

# 既に上がっているものがあれば止める（ポートの取り合いを避ける）
if [ -n "$(port_pid "$PORT")" ]; then
  warn "ポート $PORT は既に使われている。前回のプロセスを止める。"
  stop_all
  sleep 1
  [ -z "$(port_pid "$PORT")" ] || die "ポート $PORT を開放できなかった（別アプリが使っている）。"
fi

# ---------------------------------------------------------------------------
# 起動
# ---------------------------------------------------------------------------
PIDS=()
cleanup() {
  echo
  say "終了処理…"
  for pid in "${PIDS[@]:-}"; do
    [ -n "${pid:-}" ] || continue
    pkill -P "$pid" 2>/dev/null || true
    kill "$pid" 2>/dev/null || true
  done
  rm -f "$BACK_PIDF" "$WEB_PIDF"
  wait 2>/dev/null || true
  say "停止した。"
}
trap cleanup INT TERM EXIT

if [ "$MODE" = "single" ]; then
  say "フロントをビルドする…"
  (cd "$FRONTEND" && npm run build) || die "ビルドに失敗した。"
fi

say "バックエンドを起動する（127.0.0.1:$PORT）…"
( cd "$BACKEND" && exec "$PY" -m uvicorn api.main:app --host 127.0.0.1 --port "$PORT" ) \
  > "$BACK_LOG" 2>&1 &
BACK_PID=$!
PIDS+=("$BACK_PID")
echo "$BACK_PID" > "$BACK_PIDF"

# health が返るまで待つ（最大30秒）
for i in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then break; fi
  if ! kill -0 "$BACK_PID" 2>/dev/null; then
    warn "バックエンドが落ちた。ログ:"; tail -30 "$BACK_LOG" >&2; exit 1
  fi
  sleep 0.5
done
curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 \
  || { warn "バックエンドが応答しない。ログ:"; tail -30 "$BACK_LOG" >&2; exit 1; }
say "バックエンド OK: http://127.0.0.1:$PORT/api/health"

URL="http://127.0.0.1:$PORT/"

if [ "$MODE" = "dev" ]; then
  say "フロント（vite dev）を起動する…"
  # ★vite の /api プロキシ先は VITE_API_TARGET で決まる（既定 8777）。
  #   FACS_PORT を変えたときにこれを渡さないと、バックエンドは $PORT に
  #   立つのにブラウザからの /api は 8777（＝別に動いている本番）へ飛ぶ。
  #   検証用インスタンスが利用者のセッションを壊すので、必ず一致させる。
  ( cd "$FRONTEND" && VITE_API_TARGET="http://127.0.0.1:$PORT" \
      exec npm run dev -- --port "$WEB_PORT" ) \
    > "$WEB_LOG" 2>&1 &
  WEB_PID=$!
  PIDS+=("$WEB_PID")
  echo "$WEB_PID" > "$WEB_PIDF"
  # ★vite は ::1 にだけ bind する。127.0.0.1 ではなく localhost で開くこと。
  URL="http://localhost:$WEB_PORT/"
  for i in $(seq 1 60); do
    curl -fsS "$URL" >/dev/null 2>&1 && break
    if ! kill -0 "$WEB_PID" 2>/dev/null; then
      warn "vite が落ちた。ログ:"; tail -30 "$WEB_LOG" >&2; exit 1
    fi
    sleep 0.5
  done
fi

echo
say "起動した ->  $URL"
if [ "$MODE" = "dev" ]; then
  say "  バックエンド: http://127.0.0.1:$PORT/api/health   ログ: $BACK_LOG"
  say "  フロント    : $URL                                ログ: $WEB_LOG"
else
  say "  ログ: $BACK_LOG"
fi
say "止めるときは Ctrl-C（別ターミナルからなら ./start.sh --stop）"
echo

if [ "${FACS_NO_OPEN:-}" != "1" ] && command -v open >/dev/null 2>&1; then
  open "$URL" >/dev/null 2>&1 || true
fi

# どちらかが死ぬまで待つ。
# ★macOS 標準の bash は 3.2 で `wait -n` が無いので、素朴なポーリングにする。
while :; do
  for pid in "${PIDS[@]}"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      warn "プロセス $pid が終了した。全体を止める。"
      exit 1     # trap cleanup が残りを片付ける
    fi
  done
  sleep 1
done
