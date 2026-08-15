"""/api/plot/* — 密度グリッドとヒストグラム（§5.2）。

★大きな配列は JSON に載せない。512² の uint16 グリッドを
  base64(zlib) で返す（圧縮後 144KB・**イベント数に依存しない定数**。§8.5 R5）。
★ビニングは display space で行う（軸が非線形なので）。サブサンプリングはしない（R2）。
"""

from __future__ import annotations

import json
from typing import Any

import numpy as np
from fastapi import APIRouter

from core import binning as core_binning
from core import transforms as core_transforms
from . import axis as axis_mod
from . import deps
from .models import (AxisRequest, GridRequest, GridResponse, HistogramRequest,
                     HistogramResponse)

router = APIRouter(prefix="/api/plot", tags=["plot"])


class PreparedAxis:
    """1軸ぶんの display 値・レンジ・変換をまとめた作業用オブジェクト。"""

    __slots__ = ("channel", "spec", "values", "display_range", "data_range",
                 "transform", "exact")

    def __init__(self, channel: str, spec: dict[str, Any], values: np.ndarray,
                 display_range: tuple[float, float],
                 data_range: tuple[float, float], transform: Any, exact: Any):
        self.channel = channel
        self.spec = spec
        self.values = values
        self.display_range = display_range
        self.data_range = data_range
        self.transform = transform
        self.exact = exact

    def ticks(self) -> list[dict[str, Any]]:
        return axis_mod.ticks(self.spec, self.display_range, self.data_range)

    def n_in_range(self, mask: np.ndarray | None) -> np.ndarray:
        lo, hi = self.display_range
        ok = (self.values >= lo) & (self.values <= hi)
        return ok if mask is None else (ok & mask)


class BatchCache:
    """**1リクエスト内**だけ生きるキャッシュ。

    1ページに 12〜24 枚並べると、同じサンプル・同じチャネルの
      - display spec の推定（``suggest_display`` は列を舐める）
      - display space に写した列（``tr.transform(col)`` は O(N)）
      - ゲートのマスク（``unpackbits`` も O(N)）
    をタイルの数だけ繰り返すことになる。ここに貯めて使い回す。

    ★セッション状態が変わったあとに古い値を返さないよう、**リクエストを跨がない**。
    """

    __slots__ = ("specs", "values", "masks", "stats")

    def __init__(self) -> None:
        self.specs: dict[tuple, dict[str, Any]] = {}
        self.values: dict[tuple, tuple] = {}
        self.masks: dict[tuple, Any] = {}
        self.stats = {"axis_hit": 0, "axis_miss": 0, "mask_hit": 0, "mask_miss": 0}


def _spec_key(spec: dict[str, Any]) -> str:
    return json.dumps(spec, sort_keys=True, default=str)


def _cached_mask(store: deps.EventStore, state: deps.SessionState, sample_id: str,
                 gate_id: str | None, comp_key: str, cache: BatchCache):
    if gate_id is None:
        return None
    key = (sample_id, gate_id, comp_key)
    if key in cache.masks:
        cache.stats["mask_hit"] += 1
        return cache.masks[key]
    cache.stats["mask_miss"] += 1
    m = deps.mask_for(store, state, sample_id, gate_id, comp_key)
    cache.masks[key] = m
    return m


def _axis_values(store: deps.EventStore, state: deps.SessionState, sample_id: str,
                 ax: AxisRequest, comp_key: str,
                 cache: BatchCache) -> tuple[dict[str, Any], np.ndarray, Any, Any]:
    """``(spec, display 値, LUT 変換, 厳密変換)``。**マスクに依存しない**部分。

    ★LUT は列全体から作るので、ゲート違いのタイル間でそのまま使い回せる。
    """
    deps.require_channel(store, sample_id, ax.channel)
    override = ax.display.model_dump(exclude_none=True) if ax.display else None
    if override:
        # deps.display_spec_for は override があればそれを返すだけなので、
        # 列を舐める経路に入れずに済ませる（結果は同じ）。
        spec = dict(override)
    else:
        sk = (sample_id, ax.channel, comp_key)
        got_spec = cache.specs.get(sk)
        if got_spec is None:
            got_spec = deps.display_spec_for(store, state, sample_id, ax.channel,
                                             comp_key, None)
            cache.specs[sk] = got_spec
        spec = dict(got_spec)

    vk = (sample_id, ax.channel, comp_key, _spec_key(spec))
    got = cache.values.get(vk)
    if got is not None:
        cache.stats["axis_hit"] += 1
        return (spec, *got)
    cache.stats["axis_miss"] += 1
    col = store.column(sample_id, ax.channel, comp_key)
    tr = deps.build_display(spec, col, lut=True)      # 罠 T5: for_data で包む
    exact = deps.build_display(spec, None, lut=False)
    vals = np.asarray(tr.transform(col), dtype=np.float64)
    cache.values[vk] = (vals, tr, exact)
    return spec, vals, tr, exact


def _axis_range(ax: AxisRequest, vals: np.ndarray, exact: Any,
                mask: np.ndarray | None
                ) -> tuple[tuple[float, float], tuple[float, float]]:
    """``(display space のレンジ, analysis space のレンジ)``。**マスクに依存する**。

    ★キャッシュに載せてはいけない部分。同じ列でもゲートが違えばレンジが変わる。
    """
    if ax.range is not None:
        lo, hi = float(ax.range[0]), float(ax.range[1])
        if ax.range_space == "analysis":
            d = np.asarray(exact.transform(np.asarray([lo, hi], dtype=np.float64)),
                           dtype=np.float64)
            return (float(d[0]), float(d[1])), (lo, hi)
        inv = np.asarray(exact.inverse(np.asarray([lo, hi], dtype=np.float64)),
                         dtype=np.float64)
        return (lo, hi), (float(inv[0]), float(inv[1]))
    # ★[0,1] に固定しない。負イベント 9.9〜18.1% が軸下端に積み上がる（罠 T10）
    drange = core_binning.auto_range(vals, pad=0.05, mask=mask)
    inv = np.asarray(exact.inverse(np.asarray(drange, dtype=np.float64)),
                     dtype=np.float64)
    return ((float(drange[0]), float(drange[1])),
            (float(inv[0]), float(inv[1])))


def prepare_axis(store: deps.EventStore, state: deps.SessionState, sample_id: str,
                 ax: AxisRequest, comp_key: str, mask: np.ndarray | None,
                 cache: BatchCache | None = None) -> PreparedAxis:
    """チャネル列を display space に写し、軸レンジを決める。

    ``cache`` を渡すとリクエスト内で重い部分を使い回す。渡さなければ使い捨ての
    キャッシュを作る。**どちらでも返り値は同じ**（経路を2本持たないための引数）。
    """
    spec, vals, tr, exact = _axis_values(store, state, sample_id, ax, comp_key,
                                         cache if cache is not None else BatchCache())
    drange, data_range = _axis_range(ax, vals, exact, mask)
    if not np.isfinite(drange).all() or drange[1] <= drange[0]:
        raise deps.bad_request(
            "BAD_RANGE",
            f"{ax.channel} の軸レンジが不正: {drange}。range を明示すること。")
    return PreparedAxis(ax.channel, spec, vals, drange, data_range, tr, exact)


def _grid_core(req: GridRequest, cache: BatchCache
               ) -> tuple[dict[str, Any], Any, PreparedAxis, PreparedAxis]:
    """密度グリッドの本体。``(JSON 用の payload, 密度結果, x 軸, y 軸)``。

    ★``/api/plot/grid`` `/grids` `/api/export/png` `/api/export/page` の**唯一の**
      実装。payload の中身を足すときはここだけ直す（経路ごとに書き足さない）。
    """
    store = deps.get_store()
    state = deps.get_state()
    deps.require_sample(store, req.sample_id)
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    mask = _cached_mask(store, state, req.sample_id, req.gate_id, comp_key, cache)

    px = prepare_axis(store, state, req.sample_id, req.x, comp_key, mask, cache)
    py = prepare_axis(store, state, req.sample_id, req.y, comp_key, mask, cache)

    if req.sigma < 0:
        raise deps.bad_request("BAD_SIGMA", "sigma は 0 以上（σ=1〜1.5 bin 推奨。罠 R3）")
    bins: Any = req.bins
    if isinstance(bins, int) and not (8 <= bins <= 2048):
        raise deps.bad_request("BAD_BINS", f"bins は 8〜2048 の範囲（受信: {bins}）")

    res = core_binning.density_result(
        px.values, py.values, px.display_range, py.display_range,
        bins=bins, sigma=req.sigma, mask=mask,
        max_outlier_points=req.max_outlier_points,
    )
    payload = res.to_payload()
    if not req.show_outliers:
        payload["outliers"] = []

    n_in = int(np.count_nonzero(px.n_in_range(mask) & py.n_in_range(mask)))
    payload.update({
        "sample_id": req.sample_id,
        "gate_id": req.gate_id,
        "comp_key": comp_key,
        "sigma": req.sigma,
        "n_in_range": n_in,
        "n_outlier_bins": len(res.outliers),
        "outlier_frac": res.outlier_frac,
        "n_occupied": res.n_occupied,
        "x": {"channel": px.channel, "display": px.spec,
              "range": list(px.display_range), "range_data": list(px.data_range)},
        "y": {"channel": py.channel, "display": py.spec,
              "range": list(py.display_range), "range_data": list(py.data_range)},
        "x_range_data": list(px.data_range),
        "y_range_data": list(py.data_range),
        "ticks": {"x": px.ticks(), "y": py.ticks()},
        "warnings": deps.comp_key_warnings(store, state, comp_key, req.sample_id),
    })
    return payload, res, px, py


def build_grid(req: GridRequest, cache: BatchCache | None = None) -> dict[str, Any]:
    """サーバ側で図を焼く経路（``/api/export/png`` `/page`）が使う入口。

    JSON には載せられない ``_result`` / ``_px`` / ``_py`` を付けて返す。
    ページ書き出しのように**同じリクエスト内で何枚も焼く**ときは ``cache`` を
    渡すこと（タイルごとに display 変換をやり直さなくなる）。
    """
    payload, res, px, py = _grid_core(
        req, cache if cache is not None else BatchCache())
    payload["_result"] = res          # 内部利用（export/png）。JSON 化前に取り除く
    payload["_px"] = px
    payload["_py"] = py
    return payload


def build_grid_cached(req: GridRequest, cache: BatchCache) -> dict[str, Any]:
    """``/api/plot/grids`` が使う入口（JSON にそのまま流せる payload だけ）。"""
    return _grid_core(req, cache)[0]


@router.post("/grid", response_model=GridResponse)
def grid(req: GridRequest) -> Any:
    payload = build_grid(req)
    for k in ("_result", "_px", "_py"):
        payload.pop(k, None)
    return deps.jsonable(payload)


@router.post("/histogram", response_model=HistogramResponse)
def histogram(req: HistogramRequest) -> Any:
    store = deps.get_store()
    state = deps.get_state()
    deps.require_sample(store, req.sample_id)
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    mask = deps.mask_for(store, state, req.sample_id, req.gate_id, comp_key)

    ax = AxisRequest(channel=req.channel, display=req.display, range=req.range,
                     range_space=req.range_space)
    p = prepare_axis(store, state, req.sample_id, ax, comp_key, mask)
    if not (8 <= req.bins <= 4096):
        raise deps.bad_request("BAD_BINS", f"bins は 8〜4096（受信: {req.bins}）")

    counts = core_binning.histogram1d(p.values, p.display_range,
                                      bins=req.bins, mask=mask)
    n_in = int(np.count_nonzero(p.n_in_range(mask)))
    return deps.jsonable({
        "bins": int(req.bins),
        "range": list(p.display_range),
        "range_data": list(p.data_range),
        "counts": counts.tolist(),
        "counts_max": int(counts.max()) if counts.size else 0,
        "n_events": int(counts.sum()),
        "n_in_range": n_in,
        "channel": req.channel,
        "display": p.spec,
        "gate_id": req.gate_id,
        "comp_key": comp_key,
        "ticks": p.ticks(),
    })


@router.post("/ticks")
def axis_ticks(spec: dict[str, Any], lo: float = 0.0, hi: float = 1.0) -> Any:
    """display spec とレンジから目盛りだけを返す補助（軸だけ引き直したいとき）。"""
    try:
        core_transforms.build_transform(spec)
    except Exception as exc:
        raise deps.bad_request("BAD_DISPLAY_SPEC", f"display spec が不正: {exc}")
    return deps.jsonable({"ticks": axis_mod.ticks(spec, (lo, hi))})


# ---------------------------------------------------------------------------
# GET /api/colormaps — 配色一覧
#
# ★これは**補助**。フロントは shared/colormaps.json を自分で読んで色を作る
#   （§8.5 R6: 配色を変えるたびにサーバへ往復させない）。ここが返すのは
#   セレクタの見出し・説明・推奨背景と、プレビュー用に間引いた RGB 列だけ。
#   256 段の LUT を JSON で返したりはしない（14 × 256 × 3 を毎回運ぶ意味がない）。
#
# ★``router`` は prefix="/api/plot" なのでここには使えない（/api/plot/colormaps に
#   なってしまう）。prefix 無しの専用 router を用意し、main.py で
#   ``app.include_router(plot.colormaps_router)`` として登録する。
# ---------------------------------------------------------------------------
colormaps_router = APIRouter(tags=["colormaps"])


@colormaps_router.get("/api/colormaps")
def colormaps(preview_steps: int = 16) -> Any:
    """選べる配色の一覧（id / label / desc / 推奨背景 / プレビュー用 RGB 列）。

    Parameters
    ----------
    preview_steps
        プレビューに載せる色数（2〜256、既定 16）。グラデーション帯を描くのに使う。
    """
    if not (2 <= preview_steps <= 256):
        raise deps.bad_request("BAD_PREVIEW_STEPS",
                               f"preview_steps は 2〜256（受信: {preview_steps}）")
    cm = core_binning.load_colormaps()
    items = []
    for cid in cm["order"]:
        info = cm["maps"][cid]
        items.append({
            "id": info.id,
            "label": info.label,
            "desc": info.desc,
            "bg": info.bg,                       # 推奨背景 "light" | "dark"
            "preview": info.preview(preview_steps),
        })
    return deps.jsonable({
        "order": list(cm["order"]),
        "count": len(items),
        "colormaps": items,
        "preview_steps": preview_steps,
        "reverse_supported": True,               # LUT を逆順にするだけ = 実質28通り
        "backgrounds": ["auto", "light", "dark"],
        # 配布事故の診断用。fallback=true なら shared/colormaps.json が読めておらず
        # flowjo しか出せない（フロントと色が食い違う恐れがある）。
        "source": cm.get("source"),
        "fallback": bool(cm.get("fallback")),
        "error": cm.get("error"),
    })




# ===========================================================================
# バッチ描画 / レイアウト（gating strategy 図）
#
# 1ページに 12〜24 枚並べるので、/api/plot/grid を1枚ずつ叩くと
# ラウンドトリップと「同じ列を何度も display 変換する」コストが支配的になる。
# 1リクエスト内で使い回す仕掛けは BatchCache（上）に置いてある。
# ===========================================================================

import time as _time          # noqa: E402  — 追記セクションの依存をここに集める
from fastapi import APIRouter as _APIRouter, HTTPException as _HTTPException  # noqa: E402
from pydantic import ValidationError as _ValidationError  # noqa: E402

from core import gating as core_gating  # noqa: E402
from .models import (GridsRequest, GridsResponse, LayoutListResponse,  # noqa: E402
                     LayoutSaveRequest)

MAX_BATCH_ITEMS = 128
"""1リクエストで受ける最大枚数。1ページ 12〜24 枚を大きく超える値は事故なので弾く。"""

_SCATTER_FALLBACK = ("SSC-A", "SSC-H", "SSC-W", "FSC-A", "FSC-H", "FSC-W")


def _error_payload(exc: Exception) -> dict[str, Any]:
    """例外を ``{"code","message",...}`` に翻訳する（握りつぶさない。§5）。"""
    if isinstance(exc, _HTTPException):
        detail = exc.detail
        out = dict(detail) if isinstance(detail, dict) else {
            "code": f"HTTP_{exc.status_code}", "message": str(detail)}
        out.setdefault("status", exc.status_code)
        return out
    if isinstance(exc, _ValidationError):
        return {"code": "VALIDATION_ERROR", "status": 422,
                "message": "この要素のリクエスト形式が違う（errors を参照）。",
                "errors": deps.jsonable(exc.errors())}
    return {"code": "INTERNAL_ERROR", "status": 500,
            "message": f"{type(exc).__name__}: {exc}"}


@router.post("/grids", response_model=GridsResponse)
def grids(req: GridsRequest) -> Any:
    """複数の 2D プロットを1往復で描く（§5.2 の /grid のバッチ版）。

    - **部分失敗を許容する**。失敗した要素だけ ``{"ok": false, "error": {...}}``
      を返し、残りは通常どおり返す（1枚の失敗で全体を落とさない）。
    - 同じサンプル・チャネルの display 変換とゲートのマスクは要素間で使い回す。
    """
    t0 = _time.perf_counter()
    n = len(req.items)
    if n > MAX_BATCH_ITEMS:
        raise deps.bad_request(
            "TOO_MANY_ITEMS",
            f"items が多すぎる（{n} > {MAX_BATCH_ITEMS}）。ページを分けること。")

    cache = BatchCache()
    results: list[dict[str, Any]] = []
    n_ok = 0
    for i, raw in enumerate(req.items):
        t1 = _time.perf_counter()
        try:
            item = GridRequest.model_validate(raw)
            payload = build_grid_cached(item, cache)
            payload["index"] = i
            payload["ok"] = True
            payload["elapsed_ms"] = round((_time.perf_counter() - t1) * 1e3, 2)
            results.append(deps.jsonable(payload))
            n_ok += 1
        except Exception as exc:                     # 1枚の失敗で全体を落とさない
            results.append({"index": i, "ok": False,
                            "error": deps.jsonable(_error_payload(exc)),
                            "elapsed_ms": round((_time.perf_counter() - t1) * 1e3, 2)})
            if req.fail_fast:
                break

    # ★results は要素ごとに jsonable 済み。ここで全体をもう一度舐めない
    #   （grid は base64 文字列と外れ値リストが大きく、二度歩くと目に見えて遅い）
    out = deps.jsonable({
        "n_items": n,
        "n_ok": n_ok,
        "n_error": len(results) - n_ok,
        "elapsed_ms": round((_time.perf_counter() - t0) * 1e3, 2),
        "cache": cache.stats,
    })
    out["results"] = results
    return out


# ---------------------------------------------------------------------------
# /api/layout/* — ゲート階層に沿ったプロット仕様（gating strategy）
# ---------------------------------------------------------------------------
layout_router = _APIRouter(prefix="/api/layout", tags=["layout"])

# ---- レイアウトの保存（ワークスペース JSON の layouts[] に載る）-------------
def _next_layout_id(state: deps.SessionState) -> str:
    used = {str(L.get("id")) for L in state.layouts}
    i = 1
    while f"L{i}" in used:
        i += 1
    return f"L{i}"


@layout_router.get("/list", response_model=LayoutListResponse)
def layout_list() -> Any:
    state = deps.get_state()
    return deps.jsonable({"layouts": list(state.layouts),
                          "active_layout": state.ui.get("active_layout")})


@layout_router.post("/save", response_model=LayoutListResponse)
def layout_save(req: LayoutSaveRequest) -> Any:
    """レイアウトを1つ upsert する（id が既にあれば置き換え）。

    ここで入れた値がそのまま POST /api/workspace/save の ``layouts[]`` になる。
    """
    from core import workspace as core_ws

    store = deps.get_store()
    state = deps.get_state()
    layout = req.layout.model_dump(exclude_none=False)
    with state.lock:
        lid = str(layout.get("id") or _next_layout_id(state))
        layout["id"] = lid
        sample_ids = {m.sample_id for m in store.list()}
        errors = core_ws.validate_layout(layout, "layout", sample_ids,
                                         set(state.gates))
        if errors:
            raise deps.bad_request("LAYOUT_INVALID",
                                   "レイアウトの内容が不正。", errors=errors)
        for i, L in enumerate(state.layouts):
            if str(L.get("id")) == lid:
                state.layouts[i] = layout
                break
        else:
            state.layouts.append(layout)
        if req.activate:
            state.ui["active_layout"] = lid
    return deps.jsonable({"layouts": list(state.layouts), "saved": lid,
                          "active_layout": state.ui.get("active_layout")})


@layout_router.delete("/{layout_id}", response_model=LayoutListResponse)
def layout_delete(layout_id: str) -> Any:
    state = deps.get_state()
    with state.lock:
        keep = [L for L in state.layouts if str(L.get("id")) != layout_id]
        if len(keep) == len(state.layouts):
            raise deps.not_found("LAYOUT_NOT_FOUND",
                                 f"layout_id={layout_id!r} は存在しない。",
                                 known=[L.get("id") for L in state.layouts])
        state.layouts = keep
        if state.ui.get("active_layout") == layout_id:
            state.ui["active_layout"] = keep[0]["id"] if keep else None
    return deps.jsonable({"layouts": list(state.layouts), "deleted": layout_id,
                          "active_layout": state.ui.get("active_layout")})
