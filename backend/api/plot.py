"""/api/plot/* — 密度グリッドとヒストグラム。

★大きな配列は JSON に載せない。512² の uint16 グリッドを
  base64(zlib) で返す（圧縮後 144KB・**イベント数に依存しない定数**）。
★ビニングは display space で行う（軸が非線形なので）。サブサンプリングはしない。
"""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable

import numpy as np
from fastapi import APIRouter

from core import binning as core_binning
from core import relief as core_relief
from core.fits import FitError
from . import deps, fitting
from .models import (AxisRequest, DisplaySpec, GridRequest, GridResponse, HeatRequest,
                     HistogramRequest, HistogramResponse, PlateRequest)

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

    def pct_off(self, mask: np.ndarray | None) -> list[float]:
        """軸の下・上にはみ出す割合（%）。

        ★対数の軸は 0 以下を下端（display 0）に寄せて描くので、下端に重なった分も
          「下にはみ出した」と数える。
        """
        v = self.values if mask is None else self.values[mask]
        if not v.size:
            return [0.0, 0.0]
        lo, hi = self.display_range
        n = max(1, np.count_nonzero(np.isfinite(v)))
        below = v <= 0.0 if self.spec.get("type") == "log" and lo <= 0.0 else v < lo
        return [100.0 * np.count_nonzero(below) / n, 100.0 * np.count_nonzero(v > hi) / n]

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
    tr = deps.build_display(spec, col, lut=True)      # for_data で包む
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
    # ★[0,1] に固定しない。負イベント 9.9〜18.1% が軸下端に積み上がる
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


def _joined_axis(store: deps.EventStore, state: deps.SessionState,
                 parts: list[tuple[str, np.ndarray | None]], ax: AxisRequest, comp_key: str,
                 cache: BatchCache) -> PreparedAxis:
    """何本かのサンプルの細胞を並べた軸。``values`` は、マスクを掛けたあとの細胞だけ。"""
    got = []
    for sid, _ in parts:
        got.append(_axis_values(store, state, sid, ax, comp_key, cache))
        if ax.display is None:                             # 2本目からも、同じ目盛で
            ax = ax.model_copy(update={"display": DisplaySpec(**got[0][0])})
    vals = np.concatenate([v if m is None else v[m] for (_, v, _, _), (_, m) in zip(got, parts)])
    spec, _, tr, exact = got[0]
    drange, data_range = _axis_range(ax, vals, exact, None)
    return PreparedAxis(ax.channel, spec, vals, drange, data_range, tr, exact)


#: サンプルと、その中の描く細胞のマスク（None = 全部）
Parts = list[tuple[str, np.ndarray | None]]


def _population(store: deps.EventStore, state: deps.SessionState, sample_id: str,
                pool: list[str] | None, gate_id: str | None, comp_key: str, cache: BatchCache
                ) -> tuple[Callable[[AxisRequest], PreparedAxis], np.ndarray | None, Parts]:
    """描く細胞。軸を用意する関数と、その値に掛けるマスク（まとめるときは、もう掛けてあるので None）。"""
    deps.require_sample(store, sample_id)
    if not pool:
        mask = _cached_mask(store, state, sample_id, gate_id, comp_key, cache)
        return (lambda ax: prepare_axis(store, state, sample_id, ax, comp_key, mask, cache), mask,
                [(sample_id, mask)])
    for sid in pool:
        deps.require_sample(store, sid)
    parts = [(sid, _cached_mask(store, state, sid, gate_id, comp_key, cache))
             for sid in dict.fromkeys(pool)]
    return lambda ax: _joined_axis(store, state, parts, ax, comp_key, cache), None, parts


def _mask_or_none(store: deps.EventStore, state: deps.SessionState, sample_id: str, gate_id: str,
                  comp_key: str, cache: BatchCache) -> np.ndarray | None:
    """そのサンプルで使わないゲートなら None。"""
    try:
        return _cached_mask(store, state, sample_id, gate_id, comp_key, cache)
    except deps.ApiError as e:
        if e.detail["code"] != "GATE_NOT_APPLICABLE":
            raise
        return None


def _kinds(store: deps.EventStore, state: deps.SessionState, parts: Parts, gate_ids: list[str],
           comp_key: str, cache: BatchCache) -> np.ndarray:
    """描く細胞ごとの種類。``gate_ids`` の k 番目のゲートに入っていれば k（1 から）で、後のものが勝つ。"""
    out = []
    for sid, m in parts:
        n = deps.require_sample(store, sid).n_events if m is None else int(np.count_nonzero(m))
        kind = np.zeros(n, dtype=np.uint8)
        for k, gate_id in enumerate(gate_ids, 1):
            inside = _mask_or_none(store, state, sid, gate_id, comp_key, cache)
            if inside is not None:
                kind[inside if m is None else inside[m]] = k
        out.append(kind)
    return np.concatenate(out)


#: 粒の色を分けられるゲートの数
MAX_KINDS = 250


def _relief(req: GridRequest, px: PreparedAxis, py: PreparedAxis, mask: np.ndarray | None, parts: Parts,
            comp_key: str, cache: BatchCache) -> dict[str, Any]:
    """立体に描くための高さと、粒の並び。"""
    ranges = px.display_range, py.display_range
    inside = px.n_in_range(mask) & py.n_in_range(mask)
    out = {"relief": core_relief.relief(
        core_binning.bin2d(px.values, py.values, *ranges, bins=req.bins, mask=inside)).to_payload()}
    if req.kinds is not None:
        if len(req.kinds) > MAX_KINDS:
            raise deps.bad_request("TOO_MANY_KINDS", f"色を分けられるゲートは {MAX_KINDS} 個まで。")
        kind = _kinds(deps.get_store(), deps.get_state(), parts, req.kinds, comp_key, cache)
        flat, keep = core_binning.cells(px.values, py.values, *ranges, req.bins, mask)
        out["cells"] = core_relief.clusters(
            flat, kind if keep is None else kind[keep], req.bins, len(req.kinds) + 1).to_payload()
    return out


def _grid_core(req: GridRequest, cache: BatchCache) -> dict[str, Any]:
    """密度グリッドの本体（JSON にそのまま流せる辞書）。

    ★``/api/plot/grid`` と ``/grids`` の**唯一の**実装。
    """
    store = deps.get_store()
    state = deps.get_state()
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    axis, mask, parts = _population(store, state, req.sample_id, req.pool, req.gate_id, comp_key, cache)
    px, py = axis(req.x), axis(req.y)

    if req.sigma < 0:
        raise deps.bad_request("BAD_SIGMA", "sigma は 0 以上（σ=1〜1.5 bin 推奨）")
    if not 8 <= req.bins <= 2048:
        raise deps.bad_request("BAD_BINS", f"bins は 8〜2048 の範囲（受信: {req.bins}）")

    pz = axis(req.z) if req.z else None
    #: 色にするのがクラスタの番号なら、その数 + 1（目盛りの上限）
    top = next((c.top for c in store.meta(req.sample_id).channels
                if pz and c.name == pz.channel and c.feature == "cluster"), None)
    if top is not None:
        pz.values = np.rint(pz.values * top) / top         # 表で引いた分の端数を落とす

    res = core_binning.density_result(
        px.values, py.values, px.display_range, py.display_range,
        bins=req.bins, sigma=req.sigma, mask=mask, rank=req.rank,
        z=(pz.values, pz.display_range) if pz else None, kinds=top is not None,
    )
    payload = res.to_payload()
    if top is not None:
        payload["clusters"] = [
            {"cluster": round(z * top), "n": n, "at": at, "reach": reach}
            for z, n, at, reach in core_binning.centers(px.values, py.values, pz.values, mask)]
    if req.relief:
        payload.update(_relief(req, px, py, mask, parts, comp_key, cache))

    n_in = int(np.count_nonzero(px.n_in_range(mask) & py.n_in_range(mask)))
    payload.update({
        "sample_id": req.sample_id,
        "gate_id": req.gate_id,
        "comp_key": comp_key,
        "sigma": req.sigma,
        "n_in_range": n_in,
        "x": {"channel": px.channel, "display": px.spec, "off": px.pct_off(mask),
              "range": list(px.display_range), "range_data": list(px.data_range)},
        "y": {"channel": py.channel, "display": py.spec, "off": py.pct_off(mask),
              "range": list(py.display_range), "range_data": list(py.data_range)},
        "x_range_data": list(px.data_range),
        "y_range_data": list(py.data_range),
        "warnings": deps.comp_key_warnings(store, state, comp_key, req.sample_id),
    })
    return payload


@router.post("/grid", response_model=GridResponse)
def grid(req: GridRequest) -> Any:
    return deps.jsonable(_grid_core(req, BatchCache()))


@router.post("/histogram", response_model=HistogramResponse)
def histogram(req: HistogramRequest) -> Any:
    store = deps.get_store()
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    axis, mask, _ = _population(store, deps.get_state(), req.sample_id, req.pool, req.gate_id, comp_key,
                                BatchCache())
    p = axis(AxisRequest(channel=req.channel, display=req.display, range=req.range,
                         range_space=req.range_space))
    if not (8 <= req.bins <= 4096):
        raise deps.bad_request("BAD_BINS", f"bins は 8〜4096（受信: {req.bins}）")

    counts = core_binning.histogram1d(p.values, p.display_range,
                                      bins=req.bins, mask=mask)
    n_in = int(np.count_nonzero(p.n_in_range(mask)))
    return deps.jsonable({
        **({"fit": _fit(req, comp_key, p)} if req.model else {}),
        "bins": int(req.bins),
        "range": list(p.display_range),
        "range_data": list(p.data_range),
        "counts": counts.tolist(),
        "counts_max": int(counts.max()) if counts.size else 0,
        "n_events": int(counts.sum()),
        "n_in_range": n_in,
        "off": p.pct_off(mask),
        "channel": req.channel,
        "display": p.spec,
        "gate_id": req.gate_id,
        "comp_key": comp_key,
    })


def _fit(req: HistogramRequest, comp_key: str, p: PreparedAxis) -> dict[str, Any]:
    """当てはめた結果。できなければ、その理由。"""
    try:
        fit = fitting.fitted(deps.get_store(), deps.get_state(), req.pool or [req.sample_id], req.gate_id,
                             req.channel, comp_key, req.model)
    except FitError as e:
        return {"kind": req.model.kind, "problem": str(e)}
    edges = np.asarray(p.exact.inverse(np.linspace(*p.display_range, req.bins + 1)), dtype=np.float64)
    return {"kind": fit.kind, "at": fit.at, "n": fit.n, "values": fit.values,
            "parts": fitting.curves(fit, edges)}


@router.post("/plate")
def plate(req: PlateRequest) -> Any:
    """ウェルごとの、この集団の細胞と、チャネルの値の中央値（display）。

    ウェルの番号は 行 × 列の数 + 列（0 始まり）。``events`` はウェルの順に並べた細胞の番号で、
    ``counts`` 個ずつに分かれる。
    """
    store = deps.get_store()
    wells = deps.require_sample(store, req.sample_id).plate
    if wells is None:
        raise deps.bad_request("NO_PLATE", "このサンプルには、ウェルの記録がありません。")
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    mask = deps.mask_for(store, deps.get_state(), req.sample_id, req.gate_id, comp_key)
    ax = AxisRequest(channel=req.channel, display=req.display, range=req.range,
                     range_space=req.range_space)
    p = prepare_axis(store, deps.get_state(), req.sample_id, ax, comp_key, mask)
    n = wells.rows * wells.cols
    placed = wells.well >= 0
    at = np.flatnonzero(placed if mask is None else placed & mask)
    at = at[np.argsort(wells.well[at], kind="stable")]
    counts = np.bincount(wells.well[at], minlength=n)
    values = np.split(np.asarray(p.values)[at], np.cumsum(counts)[:-1])
    return deps.jsonable({
        "rows": wells.rows,
        "cols": wells.cols,
        "counts": counts.tolist(),
        "sorted": np.bincount(wells.well[placed], minlength=n).tolist(),
        "values": [float(np.median(v)) if v.size else None for v in values],
        "events": at.tolist(),
        "range": list(p.display_range),
        "off": p.pct_off(mask),
    })


@router.post("/heat")
def heat(req: HeatRequest) -> Any:
    """集団（行）ごとの、チャネル（列）の値の中央値（display）。

    ``pool`` があれば、そのサンプルの細胞を合わせる。行のゲートを使わないサンプルは、
    その行には入らない。
    """
    store, state = deps.get_store(), deps.get_state()
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    sids = list(dict.fromkeys(req.pool or [req.sample_id]))
    metas = {sid: deps.require_sample(store, sid) for sid in sids}
    cache = BatchCache()

    def cells(sid: str, gate_id: str) -> np.ndarray:
        inside = _mask_or_none(store, state, sid, gate_id, comp_key, cache)
        return np.empty(0, dtype=np.intp) if inside is None else np.flatnonzero(inside)

    rows = [[cells(sid, g) for sid in sids] for g in req.rows]
    columns, ranges = [], []
    for ax in req.channels:
        got = []
        for sid in sids:
            got.append(_axis_values(store, state, sid, ax, comp_key, cache))
            if ax.display is None:                         # 2本目からも、同じ目盛で
                ax = ax.model_copy(update={"display": DisplaySpec(**got[0][0])})
        values = [v for _, v, _, _ in got]
        ranges.append(_axis_range(ax, np.concatenate(values), got[0][3], None)[0])
        columns.append(values)

    def median(job: tuple[int, int]) -> float | None:
        r, c = job
        v = np.concatenate([col[at] for col, at in zip(columns[c], rows[r])])
        v = v[np.isfinite(v)]
        return float(np.median(v)) if v.size else None

    jobs = [(r, c) for r in range(len(rows)) for c in range(len(columns))]
    with ThreadPoolExecutor(8) as ex:
        found = iter(list(ex.map(median, jobs)))
    whole = [_cached_mask(store, state, sid, req.gate_id, comp_key, cache) for sid in sids]
    return deps.jsonable({
        "n": sum(metas[sid].n_events if m is None else int(np.count_nonzero(m))
                 for sid, m in zip(sids, whole)),
        "rows": [{"gate_id": g, "n": int(sum(a.size for a in at)), "values": [next(found) for _ in columns]}
                 for g, at in zip(req.rows, rows)],
        "ranges": [list(r) for r in ranges],
    })


# ===========================================================================
# バッチ描画 / レイアウト（gating strategy 図）
#
# 1ページに 12〜24 枚並べるので、/api/plot/grid を1枚ずつ叩くと
# ラウンドトリップと「同じ列を何度も display 変換する」コストが支配的になる。
# 1リクエスト内で使い回す仕掛けは BatchCache（上）に置いてある。
# ===========================================================================

import time as _time          # noqa: E402  — 追記セクションの依存をここに集める
from fastapi import HTTPException as _HTTPException  # noqa: E402
from pydantic import ValidationError as _ValidationError  # noqa: E402

from .models import GridsRequest, GridsResponse  # noqa: E402

MAX_BATCH_ITEMS = 128
"""1リクエストで受ける最大枚数。1ページ 12〜24 枚を大きく超える値は事故なので弾く。"""


def _error_payload(exc: Exception) -> dict[str, Any]:
    """例外を ``{"code","message",...}`` に翻訳する（握りつぶさない）。"""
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
    """複数の 2D プロットを1往復で描く（の /grid のバッチ版）。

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
            payload = _grid_core(item, cache)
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
# ワークシートの配置（保存するファイルの layouts[] に載る）
# ---------------------------------------------------------------------------
def _next_layout_id(state: deps.SessionState) -> str:
    used = {str(L.get("id")) for L in state.layouts}
    i = 1
    while f"L{i}" in used:
        i += 1
    return f"L{i}"


def upsert_layout(layout: dict[str, Any], activate: bool = True,
                  check_refs: bool = True) -> str:
    """レイアウトを1つ置き換える（無ければ足す）。使った id を返す。

    ``check_refs=False`` は画面の状態をそのまま預かる経路用。消したゲートを指す
    タイルが残っていても、配置を丸ごと断らない（描画側が1枚ずつ「描けない」を出す）。
    """
    from core import wscheck

    store = deps.get_store()
    state = deps.get_state()
    layout = dict(layout)
    with state.lock:
        lid = str(layout.get("id") or _next_layout_id(state))
        layout["id"] = lid
        errors = wscheck.validate_layout(
            layout, "layout", {m.sample_id for m in store.list()},
            set(state.gates), check_refs=check_refs)
        if errors:
            raise deps.bad_request("LAYOUT_INVALID",
                                   "レイアウトの内容が不正。", errors=errors)
        for i, L in enumerate(state.layouts):
            if str(L.get("id")) == lid:
                state.layouts[i] = layout
                break
        else:
            state.layouts.append(layout)
        if activate:
            state.ui["active_layout"] = lid
    return lid
