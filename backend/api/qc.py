"""/api/qc — QC 警告（★§9.3「これがこのツールの価値」）。

返すもの:
- `PERFORMANCE QC STATUS`（このデータは全ファイル **Fail**。§1.8）
- 飽和率（FSC-A 21.2% / SSC-A 16.2% が 262143 に張り付き。罠 R9）
- ノイズ増幅率（inv(S) の列ノルム。BV711 が 3.84→3.10。罠 C12）
- 恒等行（file 行列の Alexa 488-A。実測 0.574 が存在するのに未補正。罠 C7）
- 単染色の輝度不足（CD8 PE-Cy7 は未染色比 4.5 で行を測定できない。罠 C10）
- 補正状態（量子化格子テスト。罠 C1/C2）

severity: "error"（結果の妥当性に直結）/ "warning" / "info"
"""

from __future__ import annotations

from typing import Any

import numpy as np
from fastapi import APIRouter

from core import comp as core_comp
from core import fcs as core_fcs
from core import stats as core_stats
from . import deps
from .models import QcRequest, QcResponse
from .session import compensation_state

router = APIRouter(prefix="/api", tags=["qc"])


def _kw(meta: Any, name: str) -> str | None:
    return core_fcs.keyword(meta.keywords, name)


def _sample_qc(store: deps.EventStore, sample_id: str, sat_thresh: float,
               warnings: list[dict[str, Any]]) -> dict[str, Any]:
    meta = deps.require_sample(store, sample_id)
    sat = core_stats.saturation_report(store, sample_id)
    status = _kw(meta, "PERFORMANCE QC STATUS")

    if status and status.strip().lower() != "pass":
        warnings.append({
            "code": "PERFORMANCE_QC_FAIL", "severity": "error",
            "sample_id": sample_id, "ch": None,
            "detail": (f"PERFORMANCE QC STATUS = {status}。"
                       "サイトメータの日常QCが通っていない状態で取得されたデータ。"
                       "定量に使うか予備扱いにするかは実験者の判断（§9.2）"),
        })

    worst = None
    for ch, s in sat.items():
        if s["pct_at_max"] >= sat_thresh:
            warnings.append({
                "code": "HIGH_SATURATION", "severity": "warning",
                "sample_id": sample_id, "ch": ch,
                "detail": (f"{s['pct_at_max']:.2f}% が $PnR-1 = {s['pnr'] - 1:.0f} に張り付き。"
                           "取得時ゲインの問題で変換では救えない。分画比率が歪む（罠 R9）"),
            })
        if worst is None or s["pct_at_max"] > sat[worst]["pct_at_max"]:
            worst = ch

    if meta.duplicate_of:
        warnings.append({
            "code": "DUPLICATE_SAMPLE", "severity": "info",
            "sample_id": sample_id, "ch": None,
            "detail": (f"{meta.duplicate_of} と DATA セグメントが完全一致（二重エクスポート）。"
                       "統計の母数から外すこと（罠 P8）"),
        })

    try:
        cstate = compensation_state(store, sample_id)
    except Exception as exc:
        cstate = {"state": "unknown", "evidence": f"判定に失敗: {exc}"}

    return {
        "sample_id": sample_id,
        "tube_name": meta.tube_name,
        "n_events": int(meta.n_events),
        "duplicate_of": meta.duplicate_of,
        "performance_qc_status": status,
        "cytometer": _kw(meta, "$CYT"),
        "creator": _kw(meta, "CREATOR"),
        "configuration": _kw(meta, "CYTOMETER CONFIGURATION NAME"),
        "threshold": _kw(meta, "THRESHOLD"),
        "btim": _kw(meta, "$BTIM"),
        "date": _kw(meta, "$DATE"),
        "compensation_state": cstate,
        "saturation": sat,
        "worst_saturated_channel": worst,
        "worst_pct_at_max": sat[worst]["pct_at_max"] if worst else 0.0,
        "warnings": list(meta.warnings),
    }


def _comp_qc(store: deps.EventStore, state: deps.SessionState, comp_key: str,
             warnings: list[dict[str, Any]]) -> dict[str, Any]:
    S, names = deps.matrix_for_key(store, comp_key)
    if S is None:
        warnings.append({
            "code": "NO_COMPENSATION", "severity": "warning",
            "sample_id": None, "ch": None,
            "detail": ("補正行列が設定されていない（comp_key='raw'）。"
                       "このデータは未補正で書き出されているので、"
                       "POST /api/comp/estimate で単染色から作るか "
                       "PUT /api/comp で $SPILLOVER を設定すること（§0-1）"),
        })
        return {"comp_key": comp_key, "source": state.comp.source,
                "matrix": None, "channels": state.comp.channels, "qc": None}

    qc = core_comp.validate_matrix(S, names)
    for err in qc["errors"]:
        warnings.append({"code": err["code"], "severity": "error",
                         "sample_id": None, "ch": err.get("ch"),
                         "detail": err.get("detail")})
    for w in qc["warnings"]:
        detail = w.get("detail")
        if w["code"] == "IDENTITY_ROW":
            detail = (f"{detail}。この色素の単染色があるなら実測で上書きすること"
                      "（このデータの Alexa 488-A は実測 0.574 が存在する。罠 C7）")
        elif w["code"] == "HIGH_NOISE_GAIN":
            detail = (f"{detail}。補正後にこのチャネルのノイズがこの倍率で増幅される"
                      "（パネル設計の問題を示すサイン。罠 C12）")
        warnings.append({"code": w["code"], "severity": "warning",
                         "sample_id": None, "ch": w.get("ch"), "detail": detail})

    m = qc.get("metrics", {})
    return {
        "comp_key": comp_key,
        "source": state.comp.source,
        "notes": state.comp.notes,
        "channels": names,
        "ok": qc["ok"],
        "errors": qc["errors"],
        "warnings": qc["warnings"],
        "cond_2": m.get("cond_2"),
        "det": m.get("det"),
        "noise_gain_per_ch": m.get("noise_gain", {}),
        "identity_rows": [w.get("ch") for w in qc["warnings"]
                          if w["code"] == "IDENTITY_ROW"],
        "residual_rms": (state.comp.qc or {}).get("residual_rms"),
        "residual_max": (state.comp.qc or {}).get("residual_max"),
    }


def _controls_qc(store: deps.EventStore, controls: list[Any],
                 unstained_sid: str | None, brightness_min: float,
                 warnings: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not controls:
        return out
    if unstained_sid is None:
        warnings.append({
            "code": "NO_UNSTAINED", "severity": "warning",
            "sample_id": None, "ch": None,
            "detail": ("未染色コントロールが指定されていないので輝度不足を判定できない。"
                       "自家蛍光が 270倍 チャネル間で違うため未染色は必須（§1.8）"),
        })
        return out
    deps.require_sample(store, unstained_sid)
    for c in controls:
        sid = c.sample_id if hasattr(c, "sample_id") else c["sample_id"]
        prim = c.primary_channel if hasattr(c, "primary_channel") else c["primary_channel"]
        deps.require_sample(store, sid)
        deps.require_channel(store, sid, prim)
        ctrl = deps.channel_columns(store, sid, [prim], raw=True)[:, 0]
        uns = deps.channel_columns(store, unstained_sid, [prim], raw=True)[:, 0]
        br = core_comp.brightness_ratio(ctrl, uns)
        usable = bool(np.isfinite(br) and br >= brightness_min)
        row = {"sample_id": sid, "primary_channel": prim,
               "brightness_ratio": float(br), "usable": usable,
               "threshold": brightness_min}
        if not usable:
            row["reason"] = (f"p99.5/未染色 = {br:.1f} (< {brightness_min:g})。"
                             "輝度不足でこの色素の行は測定できない（罠 C10）")
            warnings.append({
                "code": "DIM_CONTROL", "severity": "warning",
                "sample_id": sid, "ch": prim, "detail": row["reason"]})
        out.append(row)
    return out


def run_qc(req: QcRequest) -> dict[str, Any]:
    store = deps.get_store()
    state = deps.get_state()
    comp_key = deps.resolve_comp_key(store, req.comp_key)

    sids = req.sample_ids or [m.sample_id for m in store.list()]
    warnings: list[dict[str, Any]] = []
    samples = [_sample_qc(store, sid, req.saturation_threshold_pct, warnings)
               for sid in sids]
    comp = _comp_qc(store, state, comp_key, warnings)

    controls = req.controls
    unstained = req.unstained_sample_id
    if controls is None and state.comp.controls:
        from .models import ControlSpec
        controls = [ControlSpec(sample_id=sid, primary_channel=ch)
                    for ch, sid in state.comp.controls.items()]
    if unstained is None:
        unstained = state.comp.unstained
    ctrl_rows = _controls_qc(store, controls or [], unstained,
                             req.brightness_min, warnings)

    # 補正状態と現在の設定の食い違い
    for s in samples:
        st = (s.get("compensation_state") or {}).get("state")
        if st == "compensated" and comp_key != "raw":
            warnings.append({
                "code": "DOUBLE_COMPENSATION_RISK", "severity": "error",
                "sample_id": s["sample_id"], "ch": None,
                "detail": ("このファイルのデータは既に補正済みと判定された（量子化格子が消滅）。"
                           "さらに行列を適用すると二重補正になる"),
            })

    n_err = sum(1 for w in warnings if w["severity"] == "error")
    return {
        "ok": n_err == 0,
        "n_warnings": len(warnings),
        "n_errors": n_err,
        "warnings": warnings,
        "samples": samples,
        "compensation": comp,
        "controls": ctrl_rows,
        "comp_key": comp_key,
    }


@router.post("/qc", response_model=QcResponse)
def qc_post(req: QcRequest) -> Any:
    return deps.jsonable(run_qc(req))


@router.get("/qc", response_model=QcResponse)
def qc_get() -> Any:
    return deps.jsonable(run_qc(QcRequest()))
