"""/api/auto/* — 細胞の集まり方から、ゲートの形を決める（計算は core/autogate.py）。

★ここでは何も作らない。決めた形を返すだけで、ゲートにするのは画面の側（手で引いた
  ときと同じ道を通るので、名前・色・取り消し・枠まで引いたときの扱いが同じになる）。
"""

from __future__ import annotations

from typing import Any

import numpy as np
from fastapi import APIRouter

from core import autogate
from core import gating as core_gating

from . import deps
from .models import AutoAlignRequest, AutoGateRequest, AutoThresholdRequest, AxisRequest

router = APIRouter(prefix="/api/auto", tags=["auto"])

#: 時間の乱れを見るチャネルの上限（スペクトル型では数十〜数百本ある）。
SIGNALS = 32
#: 1個ずつ流れた細胞の帯で、横軸にする順番。
PULSE = {"area": 0, "height": 1, "width": 2}


def _values(store: deps.EventStore, sample_id: str, channel: str, comp_key: str,
            mask: np.ndarray | None) -> np.ndarray:
    v = np.asarray(store.column(sample_id, deps.require_channel(store, sample_id, channel),
                                comp_key), dtype=np.float64)
    return v if mask is None else v[mask]


def _space(store: deps.EventStore, state: deps.SessionState, sample_id: str, ax: AxisRequest,
           comp_key: str, values: np.ndarray) -> autogate.Space:
    """画面の軸に合わせた空間。``ax.range`` は、画面に出している範囲（display）。"""
    override = ax.display.model_dump(exclude_none=True) if ax.display else None
    spec = deps.display_spec_for(store, state, sample_id, ax.channel, comp_key, override)
    deps.build_display(spec, lut=False)                    # 読めない軸は、ここで 400 になる
    return autogate.Space.of(spec, values, ax.range or (0.0, 1.0))


@router.post("/gate")
def gate_at(req: AutoGateRequest) -> Any:
    """指したところに合う形。``kind`` は polygon / singlets / range / steady / none。"""
    store, state = deps.get_store(), deps.get_state()
    key = deps.resolve_comp_key(store, req.comp_key)
    meta = deps.require_sample(store, req.sample_id)
    channels = {c.name: c for c in meta.channels}
    for ax in (req.x, req.y):
        if ax is not None:
            deps.require_channel(store, req.sample_id, ax.channel)
    timed = next((ax.channel for ax in (req.x, req.y) if ax and channels[ax.channel].is_time), None)
    if timed:
        return _steady(store, state, req, timed, key)

    shown = {sid: deps.mask_for(store, state, sid, req.gate_id, key)
             for sid in req.pool or [req.sample_id]}

    def column(channel: str) -> np.ndarray:
        return np.concatenate([_values(store, sid, channel, key, m) for sid, m in shown.items()])

    x = column(req.x.channel)
    sx = _space(store, state, req.sample_id, req.x, key, x)
    if req.y is None:
        ends = autogate.interval(x, sx, req.at[0])
        return {"kind": "range", "ends": ends} if ends else {"kind": "none"}

    y = column(req.y.channel)
    sy = _space(store, state, req.sample_id, req.y, key, y)
    a, b = channels[req.x.channel], channels[req.y.channel]
    if a.base == b.base and a.feature != b.feature and {a.feature, b.feature} <= set(PULSE):
        # 同じ検出器の、面積・高さ・幅どうし
        if PULSE[a.feature] < PULSE[b.feature]:
            band = autogate.singlets(x, y, sx, sy, b.feature == "height")
        else:
            band = autogate.singlets(y, x, sy, sx, a.feature == "height")
            band = band[:, ::-1] if band is not None else None
        return {"kind": "singlets", "points": band.tolist()} if band is not None else {"kind": "none"}
    ring = autogate.cluster(x, y, sx, sy, (req.at[0], req.at[1]), a.feature == b.feature == "umap")
    return {"kind": "polygon", "points": ring.tolist()} if ring is not None else {"kind": "none"}


def _steady(store: deps.EventStore, state: deps.SessionState, req: AutoGateRequest,
            channel: str, key: str) -> dict[str, Any]:
    """取り込みが安定していた時間。乱れ方はサンプルごとに違うので、開いている全部を見る。

    ``range`` は全部のサンプルを覆う範囲、``shapes`` は乱れのあったサンプルだけの形。
    """
    shapes: dict[str, dict[str, Any]] = {}
    unsure: list[str] = []
    ends: list[float] = []
    for m in store.list():
        sid = m.sample_id
        if channel not in m.channel_names or not m.n_events:
            continue
        try:
            mask = deps.mask_for(store, state, sid, req.gate_id, key)
        except deps.ApiError:
            continue                                       # 親のゲートを当てられないサンプル
        time = _values(store, sid, channel, key, mask)
        if not time.size:
            continue
        signals = [c.name for c in m.channels if c.main and (c.is_scatter or c.is_fluor)]
        if len(signals) > SIGNALS:
            signals = [signals[i] for i in np.linspace(0, len(signals) - 1, SIGNALS).astype(int)]
        found = autogate.unsteady(time, [
            deps.build_display(deps.display_spec_for(store, state, sid, c, key), lut=False)
            .transform(_values(store, sid, c, key, mask)) for c in signals])
        lo, hi = float(time.min()), float(time.max())
        ends += [lo, hi]
        if found is None:
            unsure.append(sid)
        elif found:
            # 始めと終わりの乱れは、区間の端を縮める。途中の乱れは、穴にする
            sides = ["x-", "x+"]
            if found[0][0] <= lo:
                lo = found.pop(0)[1]
                sides.remove("x-")
            if found and found[-1][1] >= hi:
                hi = found.pop()[0]
                sides.remove("x+")
            shapes[sid] = {"lo": lo, "hi": hi, "open": sides, "holes": found}
    if not ends:
        return {"kind": "none"}
    return {"kind": "steady", "channel": channel, "range": [min(ends), max(ends)],
            "shapes": shapes, "unsure": unsure}


@router.post("/threshold")
def threshold(req: AutoThresholdRequest) -> Any:
    """そのサンプル（陰性コントロール）で、上に ``percent`` % だけが残る値。"""
    store, state = deps.get_store(), deps.get_state()
    key = deps.resolve_comp_key(store, req.comp_key)
    deps.require_sample(store, req.sample_id)
    mask = deps.mask_for(store, state, req.sample_id, req.gate_id, key)
    out, n = {}, 0
    for ch in req.channels:
        v = _values(store, req.sample_id, ch, key, mask)
        v = v[np.isfinite(v)]
        n = int(v.size)
        if n < autogate.MIN_EVENTS:
            raise deps.bad_request("TOO_FEW_EVENTS",
                                   f"コントロールのこの集団には細胞が {n} 個しかなく、位置を決められません。")
        out[ch] = float(np.quantile(v, 1 - req.percent / 100))
    return {"values": out, "n": n}


# ---------------------------------------------------------------------------
# サンプルごとに位置を合わせる
# ---------------------------------------------------------------------------
@router.post("/align")
def align(req: AutoAlignRequest) -> Any:
    """``sample_id`` での形を見本に、ほかのサンプルで集団がずれている分だけ動かした形。

    返すのは動かすサンプルだけ。動かす必要が無い、またはどこへ動かせばよいか分からない
    サンプルは載せない（見本と同じ形のまま使う）。
    """
    store, state = deps.get_store(), deps.get_state()
    key = deps.resolve_comp_key(store, req.comp_key)

    def gate_for(sid: str) -> dict[str, Any] | None:
        gate = next((g for g in state.gates_for(sid) if g["id"] == req.gate_id), None)
        if gate is None:
            raise deps.not_found("GATE_NOT_FOUND", f"gate_id={req.gate_id!r} は存在しない。")
        ok = core_gating.gate_applies_to(gate, sid, store.channel_names(sid))
        return gate if ok else None

    deps.require_sample(store, req.sample_id)
    gate = gate_for(req.sample_id)
    if gate is None or gate["type"] == "boolean":
        raise deps.bad_request("GATE_NOT_APPLICABLE", "このゲートには、合わせる位置がありません。")
    chans = [str(c) for c in gate["channels"]]

    def points(sid: str) -> list[np.ndarray]:
        mask = deps.mask_for(store, state, sid, gate.get("parent"), key)
        return [_values(store, sid, c, key, mask) for c in chans]

    model = req.pool or [req.sample_id]
    here = [np.concatenate(v) for v in zip(*(points(sid) for sid in model))]
    spaces = [_space(store, state, req.sample_id, AxisRequest(channel=c), key, v)
              for c, v in zip(chans, here)]
    here = [s.place(v) for s, v in zip(spaces, here)]
    box = _surroundings(gate, spaces)
    shapes: dict[str, dict[str, Any]] = {}
    looked: list[str] = []
    for m in store.list():
        sid = m.sample_id
        if model == [sid] or not m.n_events or gate_for(sid) is None:
            continue
        try:
            there = points(sid)
        except deps.ApiError:
            continue
        looked.append(sid)
        by = autogate.drift(here, [s.place(v) for s, v in zip(spaces, there)], spaces, box)
        if by is not None:
            shapes[sid] = _shifted(gate, spaces, by)
    return {"shapes": shapes, "looked": looked}


def _extent(gate: dict[str, Any]) -> list[tuple[float, float]]:
    """形の端から端まで（analysis）。四分割は、十字の位置だけ。"""
    kind = gate["type"]
    if kind == "range":
        return [core_gating._range_bounds(gate)]
    if kind == "rect":
        x0, x1, y0, y1 = core_gating._rect_bounds(gate)
        return [(x0, x1), (y0, y1)]
    if kind == "ellipse":
        cx, cy, rx, ry, a = core_gating._ellipse_params(gate)
        w = np.hypot(rx * np.cos(a), ry * np.sin(a))
        h = np.hypot(rx * np.sin(a), ry * np.cos(a))
        return [(cx - w, cx + w), (cy - h, cy + h)]
    if kind == "quadrant":
        return [(float(gate["xsplit"]),) * 2, (float(gate["ysplit"]),) * 2]
    v = np.asarray(gate["vertices"], dtype=np.float64)
    return [(float(v[:, k].min()), float(v[:, k].max())) for k in (0, 1)]


def _surroundings(gate: dict[str, Any], spaces: list[autogate.Space]) -> autogate.Box:
    """位置を比べる範囲。形とそのまわり（しきい値の両側の集団が入るように、広めに取る）。"""
    out = []
    for (lo, hi), s in zip(_extent(gate), spaces):
        a, b = (float(np.clip(e, s.lo, s.hi)) for e in np.nan_to_num(
            s.work.transform(np.array([lo, hi])), nan=s.lo, posinf=s.hi, neginf=s.lo))
        room = max(0.25 * (b - a), 0.2 * (s.hi - s.lo))
        out.append((max(a - room, s.lo), min(b + room, s.hi)))
    return out


def _shifted(gate: dict[str, Any], spaces: list[autogate.Space], by: list[float]) -> dict[str, Any]:
    """位置だけを動かした形。枠まで引いた側は、枠に付いたまま。"""
    shape = {k: gate[k] for k in core_gating.SHAPE_KEYS if k in gate}
    sides = set(gate.get("open") or ())

    def move(v: Any, k: int) -> Any:
        return spaces[k].value(spaces[k].work.transform(np.asarray(v, dtype=np.float64)) + by[k])

    kind = gate["type"]
    if kind in ("range", "rect"):
        shape.pop("vertices", None)                        # 四隅で持っていた長方形も、端の値にする
        names = ("lo hi",) if kind == "range" else ("xmin xmax", "ymin ymax")
        for k, (name, ends) in enumerate(zip(names, _extent(gate))):
            for key, side, end in zip(name.split(), "-+", ends):
                if np.isfinite(end):
                    shape[key] = end if "xy"[k] + side in sides else float(move(end, k))
    elif kind == "quadrant":
        shape["xsplit"], shape["ysplit"] = (float(move(shape[n], k))
                                            for k, n in enumerate(("xsplit", "ysplit")))
    elif kind == "ellipse":
        cx, cy, rx, ry, _ = core_gating._ellipse_params(gate)
        w, h = (float(np.subtract(*move([c + r, c - r], k)) / 2)
                for k, (c, r) in enumerate(((cx, rx), (cy, ry))))
        shape |= {"cx": float(move(cx, 0)), "cy": float(move(cy, 1)), "rx": abs(w), "ry": abs(h)}
    else:
        v = np.asarray(gate["vertices"], dtype=np.float64)
        new = np.column_stack([move(v[:, k], k) for k in (0, 1)])
        for k in (0, 1):
            for end, edge in (("-", v[:, k].min()), ("+", v[:, k].max())):
                if "xy"[k] + end in sides:
                    new[v[:, k] == edge, k] = edge
        shape["vertices"] = new.tolist()
    return shape
