"""/api/stats — 母集団統計（§5.4）。

★統計は analysis space（補正済み・表示変換前）で計算する（§3.1）。
★gMFI は「display 空間の平均を逆変換した値」。蛍光chの 9.9〜18.1% が負値なので
  生値の幾何平均は定義できない（§4.7）。UI では 'gMFI*' と出すこと。
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from core import stats as core_stats
from . import deps
from .models import StatsRequest, StatsResponse

router = APIRouter(prefix="/api", tags=["stats"])


def default_channels(store: deps.EventStore, sample_id: str) -> list[str]:
    """既定は蛍光ch（scatter/Time は統計の主対象ではない）。"""
    fl = store.fluor_names(sample_id)
    return list(fl) if fl else list(store.channel_names(sample_id))


def transforms_for(store: deps.EventStore, state: deps.SessionState,
                   sample_id: str, channels: list[str], comp_key: str) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for ch in channels:
        spec = deps.display_spec_for(store, state, sample_id, ch, comp_key)
        out[ch] = deps.build_display(spec, None, lut=False)
    return out


def collect_rows(req: StatsRequest) -> dict[str, Any]:
    store = deps.get_store()
    state = deps.get_state()
    comp_key = deps.resolve_comp_key(store, req.comp_key)

    sids = req.sample_ids or [m.sample_id for m in store.list()]
    if not sids:
        raise deps.bad_request("NO_SAMPLES", "サンプルが1つも読み込まれていない。")
    for sid in sids:
        deps.require_sample(store, sid)

    if req.gate_ids:
        unknown = [g for g in req.gate_ids if g not in state.gates]
        if unknown:
            raise deps.bad_request("GATE_NOT_FOUND", f"存在しないゲート: {unknown}",
                                   known=list(state.gates))

    rows: list[dict[str, Any]] = []
    # {sample_id: {$PnN: {"name","target","display","source"}}}
    # ★行の channels のキーは今までどおり生の $PnN。表示名はここに**足す**。
    labels: dict[str, dict[str, dict[str, Any]]] = {}
    for sid in sids:
        channels = req.channels or default_channels(store, sid)
        for ch in channels:
            deps.require_channel(store, sid, ch)
        labels[sid] = {ch: store.channel_label(sid, ch) for ch in channels}
        masks = deps.compute_masks(store, state, sid, comp_key)
        trs = (transforms_for(store, state, sid, channels, comp_key)
               if req.use_display_for_gmfi else None)
        try:
            srows = core_stats.gate_stats(
                store, sid, state.gate_list(), masks, channels, comp_key,
                transforms=trs, include_root=req.include_root)
        except Exception as exc:
            raise deps.bad_request("STATS_FAILED",
                                   f"{sid} の統計計算に失敗した: "
                                   f"{type(exc).__name__}: {exc}")
        for r in srows:
            if req.gate_ids and r.get("gate_id") not in req.gate_ids:
                continue
            r = dict(r)
            r["sample_id"] = sid
            meta = store.meta(sid)
            r["tube_name"] = meta.tube_name
            r["duplicate_of"] = meta.duplicate_of
            for ch, st in (r.get("channels") or {}).items():
                lab = labels[sid].get(ch)
                if isinstance(st, dict) and lab:
                    st["channel"] = ch                  # 生の $PnN（今までどおり）
                    st["target"] = lab["target"]
                    st["display"] = lab["display"]      # "CD4 (APC-A)"
            rows.append(r)

    return {
        "rows": rows,
        "comp_key": comp_key,
        "warnings": deps.comp_key_warnings(store, state, comp_key),
        "channel_labels": labels,
    }


@router.post("/stats", response_model=StatsResponse)
def stats(req: StatsRequest) -> Any:
    return deps.jsonable(collect_rows(req))


@router.get("/stats/saturation/{sample_id}")
def saturation(sample_id: str) -> Any:
    """飽和率・負値率（§4.7 saturation_report）。UI に常時表示する（罠 R9）。"""
    store = deps.get_store()
    deps.require_sample(store, sample_id)
    rep = core_stats.saturation_report(store, sample_id)
    worst = max(rep.items(), key=lambda kv: kv[1]["pct_at_max"], default=None)
    return deps.jsonable({
        "sample_id": sample_id,
        "channels": rep,
        "worst_channel": worst[0] if worst else None,
        "worst_pct_at_max": worst[1]["pct_at_max"] if worst else 0.0,
    })
