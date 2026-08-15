"""FastAPI アプリ本体（§5）。

- 127.0.0.1:8777 で待ち受ける **localhost 専用**。認証なし・CORS はローカルのみ。
- エラーは握りつぶさず、`{"code","message",...}` の形で原因が分かるように返す。
- 静的配信（frontend/dist）は存在するときだけマウントする。

起動: `backend/run.sh`（= uvicorn api.main:app --host 127.0.0.1 --port 8777）
"""

from __future__ import annotations

import os
import traceback
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import bdimport, comp, deps, export, gates, plot, qc, session, stats
from . import export_page, fs, history, transform, workspace

HOST = "127.0.0.1"
PORT = 8777

ALLOWED_ORIGINS = [
    "http://127.0.0.1:5173", "http://localhost:5173",   # vite dev
    "http://127.0.0.1:8777", "http://localhost:8777",
    "http://127.0.0.1:3000", "http://localhost:3000",
]

app = FastAPI(
    title="cytocanvas",
    version="0.1.0",
    description=("BD FACSLyric の FCS を読み、補正・ゲート・統計・描画を行う"
                 "ローカル専用 API（ARCHITECTURE.md §5 の実装）"),
)

# localhost 専用。ワイルドカードは使わない。
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_origin_regex=r"^http://(127\.0\.0\.1|localhost)(:\d+)?$",
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    # ★vite dev（別オリジン）からも JS で読めるようにする。書き出しがどの配色で
    #   焼かれたかを画面側で照合できないと、色の食い違いに気づけない。
    expose_headers=["Content-Disposition", "X-Rows", "X-Events", "X-Comp-Key",
                    "X-Comp-Applied", "X-Bins", "X-Outliers-Suppressed",
                    "X-Colormap", "X-Colormap-Reverse", "X-Plot-Background"],
)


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
app.include_router(plot.colormaps_router)   # /api/colormaps（配色一覧）
app.include_router(plot.layout_router)      # /api/layout/*（gating strategy 図）
app.include_router(gates.router)
app.include_router(stats.router)
app.include_router(comp.router)
app.include_router(transform.router)
app.include_router(workspace.router)
app.include_router(bdimport.router)
app.include_router(export.router)
app.include_router(export_page.router)
app.include_router(qc.router)
app.include_router(history.router)          # /api/history/*（undo/redo）
app.include_router(fs.router)               # /api/fs/*（場所のプルダウン）


@app.get("/api/health")
def health() -> dict[str, Any]:
    store = deps.get_store()
    state = deps.get_state()
    return deps.jsonable({
        "ok": True,
        "name": "cytocanvas",
        "version": app.version,
        "host": f"{HOST}:{PORT}",
        "n_samples": len(store.list()),
        "n_gates": len(state.gates),
        "comp_key": store.comp_key,
    })


@app.get("/api/endpoints")
def endpoints() -> dict[str, Any]:
    """実装済みエンドポイントの一覧（動作確認用）。"""
    rows = []
    for r in app.routes:
        path = getattr(r, "path", None)
        methods = getattr(r, "methods", None)
        if path and methods and path.startswith("/api"):
            for m in sorted(methods - {"HEAD", "OPTIONS"}):
                rows.append({"method": m, "path": path,
                             "name": getattr(r, "name", None)})
    rows.sort(key=lambda x: (x["path"], x["method"]))
    return {"count": len(rows), "endpoints": rows}


# ---------------------------------------------------------------------------
# 静的配信（frontend/dist があるときだけ）
# ---------------------------------------------------------------------------
_DIST = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                     "..", "frontend", "dist")
_DIST = os.path.abspath(_DIST)
if os.path.isdir(_DIST) and os.path.isfile(os.path.join(_DIST, "index.html")):
    app.mount("/", StaticFiles(directory=_DIST, html=True), name="static")


def main() -> None:                          # pragma: no cover
    import uvicorn

    uvicorn.run(app, host=HOST, port=PORT, log_level="info")


if __name__ == "__main__":                   # pragma: no cover
    main()
