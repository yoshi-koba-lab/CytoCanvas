"""FastAPI アプリ本体。

- 127.0.0.1:8777 で待ち受ける **localhost 専用**。認証なし。よそのページからの
  要求は api/guard.py が断る（同じ場所から配った画面だけが使える）。
- エラーは握りつぶさず、`{"code","message",...}` の形で原因が分かるように返す。
- 組み立てた画面（``FACS_WEB_DIST``、無ければ frontend/dist）があれば一緒に配る。

起動: `start.sh`（= uvicorn api.main:app --host 127.0.0.1 --port 8777）
"""

from __future__ import annotations

import os
import traceback
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

from core.version import NAME, VERSION

from . import analysis, autogate, bdimport, comp, deps, export, gates, plot, session, stats
from . import fs, groups, history, images, transform, workspace
from .autosaver import get_autosaver
from .guard import LocalGuard

HOST = "127.0.0.1"
PORT = 8777


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    saver = get_autosaver()
    saver.start()
    try:
        yield
    finally:
        saver.stop()                     # 書いていない分を書き切ってから終わる


app = FastAPI(
    title=NAME,
    version=VERSION,
    description="フローサイトメトリーの FCS を読み、補正・ゲート・統計・描画を行う"
                "ローカル専用 API（の実装）",
    lifespan=lifespan,
)

# ★CORS は開けない。画面はこのサーバ自身か、vite の中継（/api を同じ場所として
#   見せる）から使うので、別の場所のページに応答を読ませる必要が無い。
app.add_middleware(LocalGuard)


# ---------------------------------------------------------------------------
# エラーハンドラ（★握りつぶさない）
# ---------------------------------------------------------------------------
@app.exception_handler(StarletteHTTPException)
async def http_error(request: Request, exc: StarletteHTTPException) -> JSONResponse:
    detail: Any = exc.detail
    if not isinstance(detail, dict):
        detail = {"code": "HTTP_%d" % exc.status_code, "message": str(detail)}
    detail.setdefault("path", request.url.path)
    return JSONResponse(status_code=exc.status_code, content={"error": detail})


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request,
                           exc: RequestValidationError) -> JSONResponse:
    return JSONResponse(status_code=422, content={"error": {
        "code": "VALIDATION_ERROR",
        "message": "リクエストの形式が違う（下の errors を参照）。",
        "path": request.url.path,
        "errors": deps.jsonable(exc.errors()),
    }})


@app.exception_handler(Exception)
async def unhandled(request: Request, exc: Exception) -> JSONResponse:
    tb = traceback.format_exc(limit=8)
    return JSONResponse(status_code=500, content={"error": {
        "code": "INTERNAL_ERROR",
        "message": f"{type(exc).__name__}: {exc}",
        "path": request.url.path,
        "traceback": tb.splitlines()[-12:],
    }})


# ---------------------------------------------------------------------------
# ルータ
# ---------------------------------------------------------------------------
app.include_router(session.router)
app.include_router(session.channels_router)  # /api/channels/labels（ターゲット名）
app.include_router(plot.router)
app.include_router(gates.router)
app.include_router(autogate.router)         # /api/auto/*（細胞の集まり方から形を決める）
app.include_router(analysis.router)         # /api/analysis/*（UMAP・FlowSOM）
app.include_router(stats.router)
app.include_router(comp.router)
app.include_router(groups.router)            # /api/groups（グループと、その補正）
app.include_router(transform.router)
app.include_router(workspace.router)
app.include_router(bdimport.router)
app.include_router(export.router)
app.include_router(history.router)          # /api/history/*（undo/redo）
app.include_router(fs.router)               # /api/fs/*（場所のプルダウン）
app.include_router(images.router)           # /api/images/*（S8 / A8 の細胞画像）


@app.get("/api/health")
def health() -> dict[str, Any]:
    store = deps.get_store()
    state = deps.get_state()
    return deps.jsonable({
        "ok": True,
        "name": NAME,
        "version": VERSION,
        "boot_id": get_autosaver().boot_id,
        # start.sh が「動いているのは今の版か」を見分けるための印
        "build": os.environ.get("FACS_BUILD") or None,
        "n_samples": len(store.list()),
        "n_gates": len(state.gates),
        "comp_key": store.comp_key,
    })


# ---------------------------------------------------------------------------
# 組み立てた画面の配信（あるときだけ）
# ---------------------------------------------------------------------------
#: 画面の中で動くのは、このサーバが配ったスクリプトだけ。ワークシートやサンプルの名前に命令が
#: 紛れていても動かず、外の場所とも通信できない。ほかのページの枠の中にも出さない。
CSP = ("default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
       "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


class Web(StaticFiles):
    """画面のファイル。``index.html`` は毎回確かめさせる。

    ★更新した後も古い画面が出続けるのを防ぐ。ほかのファイルは名前に中身の印が
      入っている（vite の assets/index-<hash>.js）ので、溜めておいてよい。
    """

    async def get_response(self, path: str, scope: Any) -> Any:
        res = await super().get_response(path, scope)
        hashed = path.startswith("assets/")
        res.headers["Cache-Control"] = \
            "public, max-age=31536000, immutable" if hashed else "no-cache"
        res.headers["Content-Security-Policy"] = CSP
        res.headers["X-Content-Type-Options"] = "nosniff"
        return res


_DIST = os.environ.get("FACS_WEB_DIST") or os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
    "frontend", "dist")
if os.path.isfile(os.path.join(_DIST, "index.html")):
    app.mount("/", Web(directory=_DIST, html=True), name="static")


def main() -> None:                          # pragma: no cover
    import uvicorn

    uvicorn.run(app, host=HOST, port=PORT, log_level="info")


if __name__ == "__main__":                   # pragma: no cover
    main()
