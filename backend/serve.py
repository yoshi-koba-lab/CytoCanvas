"""Mac アプリ（desktop/）から動かすときの入口。

- 待ち受けの口を先に開き、番号を標準出力の1行目に出す（重い読み込みはその後）。
  画面の最初の要求は、用意ができるまで待つだけで、断られない。
- 標準入力が閉じたら終わる。アプリが落ちたときも、処理部分だけが残らない。
  終わるときに、自動保存を書き切る（api/main.py の lifespan）。

ブラウザで使うときの入口は start.sh（uvicorn api.main:app）。
"""

from __future__ import annotations

import argparse
import json
import socket
import sys
import threading

HOST = "127.0.0.1"
#: 終わるときに、処理中の要求を待つ秒数
GRACE = 5


def listen(port: int) -> socket.socket:
    """``port`` で待ち受ける。ほかが使っていれば、空いている番号で。"""
    for p in (port, 0):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((HOST, p))
            s.listen(128)
            return s
        except OSError:
            s.close()
    raise SystemExit("待ち受ける番号を取れない。")


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=0)
    sock = listen(ap.parse_args(argv).port)
    print(json.dumps({"port": sock.getsockname()[1]}), flush=True)

    import uvicorn

    from api.main import app

    server = uvicorn.Server(uvicorn.Config(
        app, log_level="warning", timeout_graceful_shutdown=GRACE))

    def leave_with_the_shell() -> None:
        sys.stdin.buffer.read()
        server.should_exit = True

    threading.Thread(target=leave_with_the_shell, daemon=True).start()
    server.run(sockets=[sock])


if __name__ == "__main__":
    main()
