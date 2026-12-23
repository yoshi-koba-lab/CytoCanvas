"""リクエストの入口。

1. **このコンピュータの、この画面からの要求だけを通す。**
   127.0.0.1 で待ち受けていても、ブラウザで開いた別のサイトのページから
   ``http://127.0.0.1:8777`` へ要求を送ることはできる。認証が無いので、
   放っておくと見ているだけのページにゲートを消されうる。
   - ``Host`` がループバックの名前でない → 403（DNS の付け替えで別の名前から
     届いた要求）
   - ``Origin`` があって、``Host`` と同じ場所でない → 403（別サイトの fetch / form）
   - ``Origin`` が無く ``Sec-Fetch-Site: cross-site`` → 403（別サイトの画像タグなど。
     対象は ``/api`` だけ。リンクから画面を開くのは構わない）
   ブラウザ以外（curl やテスト）はこれらのヘッダを付けないので通る。
   - Mac アプリから動いているとき（``FACS_TOKEN``）は、アプリが付ける合言葉も
     要る → 403（同じ Mac の別の利用者や、ほかのプログラムから届いた要求）

2. 内容を変える要求が成功したら、自動保存の係に知らせる。

3. **前の書類を映したままの画面からの変更を通さない。**
   画面を2枚開いて片方で別の書類を開くと、もう片方はまだ前の書類を見ている。
   そこからの変更を通すと、開いたばかりの書類に前の書類の配置やゲートが混ざる。
   画面は ``X-Session``（見ている書類）を付けるので、違っていれば 409。
   ``X-Page`` は画面の印（どの画面が変えたかを status で知らせるため）。

★BaseHTTPMiddleware は使わない（応答を一度溜めるので、大きな書き出しが遅くなる）。
"""

from __future__ import annotations

import hmac
import json
import os
import re
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit

from .autosaver import get_autosaver

LOOPBACK = {"127.0.0.1", "localhost", "::1"}

#: 内容を変えない POST。ここに無いものは変わったとみなす（中身が同じなら
#: 自動保存は書かないので、多めに知らせても害は無い）。
#: ★``comp/estimate`` は入れない。``apply=true`` だと、計算した行列をその場で適用する。
READ_ONLY = re.compile(
    r"^/api/(plot/|stats(/fits)?$|export/|images/(events|pixels|nearest|locate)$|"
    r"gates/recompute$|analysis/(start|cancel)$|comp/(residuals|drag-source)$|session/(scan|upload)$|"
    r"workspace/estimate$)")

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


async def _refuse(send: Any, status: int, code: str, path: str, message: str) -> None:
    body = json.dumps({"error": {"code": code, "path": path, "message": message}},
                      ensure_ascii=False).encode("utf-8")
    await send({"type": "http.response.start", "status": status,
                "headers": [(b"content-type", b"application/json"),
                            (b"content-length", str(len(body)).encode())]})
    await send({"type": "http.response.body", "body": body})


def _host_name(value: str) -> str:
    """``127.0.0.1:8777`` / ``[::1]:8777`` → 名前だけ（小文字）。"""
    v = value.strip().lower()
    if v.startswith("["):
        return v[1:].split("]", 1)[0]
    return v.rsplit(":", 1)[0] if v.count(":") == 1 else v


def _extra_origins() -> set[str]:
    """開発で別の場所の画面から使うときだけの抜け道（既定は空）。"""
    return {o.strip().lower().rstrip("/")
            for o in os.environ.get("FACS_ALLOWED_ORIGINS", "").split(",") if o.strip()}


def refuse_reason(host: str | None, origin: str | None, fetch_site: str | None,
                  path: str) -> str | None:
    """通さない理由（通すなら None）。"""
    if host is None or _host_name(host) not in LOOPBACK:
        return "HOST_NOT_ALLOWED"
    if origin is not None:
        o = origin.strip().lower().rstrip("/")
        if o in _extra_origins():
            return None
        parts = urlsplit(o)
        if parts.scheme not in ("http", "https") or parts.netloc != host.strip().lower():
            return "ORIGIN_NOT_ALLOWED"
        return None
    if path.startswith("/api") and (fetch_site or "").strip().lower() == "cross-site":
        return "CROSS_SITE_NOT_ALLOWED"
    return None


class LocalGuard:
    def __init__(self, app: Callable[..., Awaitable[None]]) -> None:
        self.app = app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = {k.decode("latin-1").lower(): v.decode("latin-1")
                   for k, v in scope.get("headers") or []}
        path = str(scope.get("path") or "")
        why = refuse_reason(headers.get("host"), headers.get("origin"),
                            headers.get("sec-fetch-site"), path)
        token = os.environ.get("FACS_TOKEN")
        if token and not hmac.compare_digest(headers.get("x-token", "").encode(), token.encode()):
            why = why or "TOKEN_REQUIRED"
        if why is not None:
            await _refuse(send, 403, why, path,
                          "このコンピュータの CytoCanvas の画面以外からの要求は受け付けない。")
            return

        changes = (scope.get("method") not in SAFE_METHODS
                   and path.startswith("/api") and not READ_ONLY.match(path))
        if not changes:
            await self.app(scope, receive, send)
            return

        saver = get_autosaver()
        seen, now = headers.get("x-session"), saver.session_id
        if seen and now and seen != now:
            await _refuse(send, 409, "STALE_PAGE", path,
                          "別の画面で書類が替わったので、いまの書類を読み直します。")
            return

        status = 500

        async def tracked(message: dict[str, Any]) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = int(message["status"])
            await send(message)

        await self.app(scope, receive, tracked)
        if status < 400:
            # 中身が変わらなかったと処理側が言うなら、ほかの画面に読み直させない
            same = (scope.get("state") or {}).get("same") is True
            saver.touch(None if same else headers.get("x-page"))
