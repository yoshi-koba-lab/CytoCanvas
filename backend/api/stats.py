"""/api/stats — 母集団統計。

★統計は analysis space（補正済み・表示変換前）で計算する。
★gMFI は「対数に近い固定の目盛りの上での平均を、元の値に戻したもの」。蛍光chの
  9.9〜18.1% が負値なので生値の幾何平均は定義できない。軸の表示を変えても
  数字は動かない。UI では 'gMFI*' と出すこと。
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from core import stats as core_stats
from core.fits import FitError
from . import deps, fitting
from .models import FitStatsRequest, StatsRequest, StatsResponse

router = APIRouter(prefix="/api", tags=["stats"])


def default_channels(store: deps.EventStore, sample_id: str) -> list[str]:
    """既定は蛍光を検出器ごとに1列（scatter/Time は統計の主対象ではない）。"""
    meta = store.meta(sample_id)
    return meta.main_fluor_names or [c.name for c in meta.channels if c.role != "other"]


def transforms_for(store: deps.EventStore, sample_id: str,
                   channels: list[str]) -> dict[str, Any]:
    return {ch: core_stats.geo_transform(store.channel_meta(sample_id, ch))
            for ch in channels}


def collect_rows(req: StatsRequest) -> dict[str, Any]:
    store = deps.get_store()
    state = deps.get_state()
    comp_key = deps.resolve_comp_key(store, req.comp_key)

    sids = req.sample_ids or [m.sample_id for m in store.list()]
    if not sids:
        raise deps.bad_request("NO_SAMPLES", "サンプルが1つも読み込まれていない。")
    for sid in sids:
        deps.require_sample(store, sid)

    only = None if req.gate_ids is None else set(req.gate_ids)
    want = None
    if only is not None:
        unknown = [g for g in req.gate_ids or [] if g not in state.gates]
        if unknown:
            raise deps.bad_request("GATE_NOT_FOUND", f"存在しないゲート: {unknown}",
                                   known=list(state.gates))
        # 親の件数は「親に対する割合」に要る
        parents = {str(p) for g in only if (p := state.gates[g].get("parent"))}
        want = sorted(only | parents)
    # パネルの違うサンプルが混ざっていてもよい。どのサンプルにも無い名前は間違い
    have = {sid: set(store.channel_names(sid)) for sid in sids}
    for ch in req.channels or []:
        if not any(ch in names for names in have.values()):
            deps.require_channel(store, sids[0], ch)

    rows: list[dict[str, Any]] = []
    # {sample_id: {$PnN: {"name","target","display","source"}}}
    # ★行の channels のキーは今までどおり生の $PnN。表示名はここに**足す**。
    labels: dict[str, dict[str, dict[str, Any]]] = {}
    for sid in sids:
        channels = (default_channels(store, sid) if req.channels is None
                    else [ch for ch in req.channels if ch in have[sid]])
        labels[sid] = {ch: store.channel_label(sid, ch) for ch in channels}
        masks = deps.compute_masks(store, state, sid, comp_key, want=want)
        trs = transforms_for(store, sid, channels) if req.gmfi else None
        try:
            srows = core_stats.gate_stats(
                store, sid, state.gate_list(), masks, channels, comp_key,
                transforms=trs, include_root=req.include_root, only=only)
        except Exception as exc:
            raise deps.bad_request("STATS_FAILED",
                                   f"{sid} の統計計算に失敗した: "
                                   f"{type(exc).__name__}: {exc}")
        for r in srows:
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


@router.post("/stats/fits")
def fit_stats(req: FitStatsRequest) -> Any:
    """細胞周期（G1・S・G2/M の割合など）か分裂回数の指標を、サンプルごとに。"""
    store, state = deps.get_store(), deps.get_state()
    comp_key = deps.resolve_comp_key(store, req.comp_key)

    def row(sid: str) -> dict[str, Any]:
        try:
            fit = fitting.fitted(store, state, [sid], req.gate_id, req.channel, comp_key, req.model)
            return {"sample_id": sid, "values": fit.values, "problem": None}
        except FitError as e:
            return {"sample_id": sid, "values": None, "problem": str(e)}
        except deps.ApiError as e:                # このサンプルには無いチャネル・当てられないゲート
            if e.status_code != 400:
                raise
            return {"sample_id": sid, "values": None, "problem": e.detail["message"]}

    return deps.jsonable({"rows": [row(sid) for sid in req.sample_ids]})
