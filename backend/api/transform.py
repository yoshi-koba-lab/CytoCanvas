"""/api/transform/* — 表示変換の提案。

★変換は描画のためだけ。ゲート計算には使わない。
★返す display_min / display_max を軸範囲に使うこと。[0,1] に固定すると
  軸下端に負イベントが積み上がる。
"""

from __future__ import annotations

from typing import Any

import numpy as np
from fastapi import APIRouter

from core import axes as core_axes
from . import deps
from .models import OffAxisRequest, TransformFitRequest

router = APIRouter(prefix="/api/transform", tags=["transform"])


#: 軸を決めるのに見るイベント数（1サンプルあたり。端から端まで均等に取る）
_FIT_EVENTS = 50_000


@router.post("/fit")
def fit(req: TransformFitRequest) -> Any:
    """列の軸を、いまの値（補正後）が収まるように決め直す。返すのは ``{列: display spec}``。

    ``sample_ids`` を省くと、開いている全サンプルが収まる軸にする。``gate_id`` を渡すと、
    その集団が収まる軸（集団が空、またはゲートの対象でないサンプルは数えない）。
    ``type`` を渡すと、その種類の変換にして 0 付近の幅を決める。
    """
    store = deps.get_store()
    state = deps.get_state()
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    ids = req.sample_ids or [m.sample_id for m in store.list()]
    metas = [deps.require_sample(store, sid) for sid in ids]
    masks: dict[str, Any] = {}
    if req.gate_id:
        if req.gate_id not in state.gates:
            raise deps.not_found("GATE_NOT_FOUND", f"gate_id={req.gate_id!r} は存在しない。")
        for m in metas:
            mask = deps.compute_masks(store, state, m.sample_id, comp_key,
                                      want=[req.gate_id]).get(req.gate_id)
            if mask is not None and mask.any():
                masks[m.sample_id] = mask
        metas = [m for m in metas if m.sample_id in masks] or metas
    out: dict[str, Any] = {}
    for name in req.channels:
        found, below = [], []
        for m in metas:
            ch = next((c for c in m.channels if c.name == name), None)
            if ch is not None:
                col = store.column(m.sample_id, name, comp_key)
                if m.sample_id in masks:
                    col = col[masks[m.sample_id]]
                col = col[::max(1, len(col) // _FIT_EVENTS)]
                found.append(core_axes.default_axis(ch, col))
                below.append(col[col < 0])
        if not found:
            raise deps.bad_request("UNKNOWN_CHANNEL", f"チャネル {name!r} を持つサンプルが無い。")
        axis = core_axes.pool(found)
        if req.type:
            axis = core_axes.with_linear_zone(
                req.type, req.T or axis["T"], req.M or axis.get("M", core_axes.DEFAULT_DECADES),
                np.concatenate(below))
        out[name] = axis
    return deps.jsonable(out)


@router.post("/offaxis")
def off_axis(req: OffAxisRequest) -> Any:
    """軸の下・上にはみ出すイベントの数。返すのは ``{"n": 全数, "off": {列: [下, 上]}}``。

    ★表示変換は単調なので、軸の両端をデータの値に戻して比べれば足りる（全イベントを
      変換しない）。対数の軸は 0 以下も下端に寄せて描くが、ここでは「下」に数える。
    """
    store = deps.get_store()
    state = deps.get_state()
    deps.require_sample(store, req.sample_id)
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    mask = deps.mask_for(store, state, req.sample_id, req.gate_id, comp_key)
    n = 0
    off: dict[str, list[int]] = {}
    for name, spec in req.displays.items():
        deps.require_channel(store, req.sample_id, name)
        tr = deps.build_display(spec, None, lut=False)
        lo, hi = (float(v) for v in np.asarray(tr.inverse(np.array([0.0, 1.0]))))
        col = store.column(req.sample_id, name, comp_key)
        if mask is not None:
            col = col[mask]
        n = int(col.size)
        off[name] = [int(np.count_nonzero(col < lo)), int(np.count_nonzero(col > hi))]
    return deps.jsonable({"n": n, "off": off})
