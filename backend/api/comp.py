"""/api/comp/* — 補正（★このアプリの中心。§5.5）。

守っている前提（§8.2 の罠）:
- `APPLY COMPENSATION` は判定に使わない（C1）。負値の有無も使わない（C2）。
- 向きは `TRUE = OBS @ inv(S)` に固定（C3）。行列は「行=送り出す色素 / 列=受ける検出器」。
- **非対角 >1 は異常ではない**（C11 / §2-A）。PerCP-Cy5.5→BV711 = 2.86 は実測値。
- 行単位の置換は禁止。マージは**エントリ単位**（C17）。
- 採否は cond ではなく**残差**で判定する（C16）。/api/comp/residuals がその窓口。
"""

from __future__ import annotations

import base64
import zlib
from typing import Any

import numpy as np
from fastapi import APIRouter

from core import comp as core_comp
from core import history as core_history
from . import deps
from .models import (CompDragRequest, CompDragResponse, CompEstimateRequest,
                     CompEstimateResponse, CompPutRequest,
                     CompPutResponse, CompResidualsRequest,
                     CompResidualsResponse, CompResponse, CompValidateRequest,
                     CompValidateResponse)

router = APIRouter(prefix="/api/comp", tags=["comp"])


# ---------------------------------------------------------------------------
# 補助
# ---------------------------------------------------------------------------
def _spillover_samples(store: deps.EventStore) -> list[dict[str, Any]]:
    out = []
    for m in store.list():
        if m.spillover:
            out.append({"sample_id": m.sample_id, "tube_name": m.tube_name,
                        "names": m.spillover["names"]})
    return out


def _pick_base_sample(store: deps.EventStore, want: str | None) -> str | None:
    if want:
        deps.require_sample(store, want)
        return want
    for m in store.list():
        if m.spillover:
            return m.sample_id
    return None


def _names_for(store: deps.EventStore, req: CompEstimateRequest,
               base_sid: str | None) -> list[str]:
    if req.channels:
        return list(req.channels)
    if base_sid:
        meta = deps.require_sample(store, base_sid)
        if meta.spillover:
            return list(meta.spillover["names"])
    sid = req.controls[0].sample_id if req.controls else None
    if sid:
        meta = deps.require_sample(store, sid)
        if meta.spillover:
            return list(meta.spillover["names"])
        return list(store.fluor_names(sid))
    raise deps.bad_request("NO_CHANNELS",
                           "行列のチャネル順が決まらない。channels を明示すること。")


def _control_payload(store: deps.EventStore, sample_id: str, primary: str,
                     names: list[str], scatter: tuple[str, str]) -> dict[str, Any]:
    """core.comp が期待する {key, primary_channel, fluor, scatter} を作る。

    ★fluor / scatter は必ず **生データ**（未補正）で渡す。
    """
    deps.require_sample(store, sample_id)
    if primary not in names:
        raise deps.bad_request(
            "UNKNOWN_PRIMARY_CHANNEL",
            f"primary_channel={primary!r} が行列のチャネル順に無い。", channels=names)
    return {
        "key": sample_id,
        "primary_channel": primary,
        "fluor": deps.channel_columns(store, sample_id, names, raw=True),
        "scatter": deps.channel_columns(store, sample_id, list(scatter), raw=True),
    }


def qc_for_workspace(qc: dict[str, Any] | None) -> dict[str, Any] | None:
    """validate_matrix の返り値を §6 の `compensation.qc` の形に整える。

    §6 は cond_2 / det / residual_rms / residual_max / noise_gain_per_ch /
    warnings を並べた平らな形を要求している。estimate が返す qc は既にこの形
    なので、そのときは中身を保ったままにする。
    """
    if qc is None:
        return None
    m = qc.get("metrics") or {}
    out: dict[str, Any] = {
        "ok": qc.get("ok"),
        "errors": qc.get("errors", []),
        "warnings": qc.get("warnings", []),
        "cond_2": qc.get("cond_2", m.get("cond_2")),
        "det": qc.get("det", m.get("det")),
        "noise_gain_per_ch": qc.get("noise_gain_per_ch", m.get("noise_gain", {})),
        "residual_rms": qc.get("residual_rms"),
        "residual_max": qc.get("residual_max"),
    }
    for k in ("residual_rms_raw", "residual_max_raw", "base"):
        if k in qc:
            out[k] = qc[k]
    return out


def qc_for_api(qc: dict[str, Any] | None) -> dict[str, Any] | None:
    """API レスポンス用の qc。

    §5.5 の例は `qc` の直下に cond_2 / det / noise_gain_per_ch がある形。
    `validate_matrix` はこれらを `metrics` の下に置くので、**平らなキーを足した上で
    metrics も残す**（診断用の cond_inf / sv_min などを落とさないため）。
    統合検証で GET/PUT /api/comp だけがこの形になっていなかったのを揃えた。
    """
    if qc is None:
        return None
    flat = qc_for_workspace(qc) or {}
    out = dict(qc)
    for k, v in flat.items():
        out.setdefault(k, v)
        if out.get(k) is None:
            out[k] = v
    return out


def _apply_matrix(store: deps.EventStore, state: deps.SessionState,
                  S: np.ndarray | None, names: list[str], source: str,
                  notes: str, provenance: Any, qc: dict[str, Any] | None) -> str:
    # ★記録フック（undo 用）。PUT / clear（source='none'）/ estimate?apply=true は
    #   すべてここを通るので、行列を差し替える直前の状態を1箇所で積める。
    deps.record_change(core_history.comp_label(
        source, len(names) if S is not None else 0))
    try:
        key = store.set_compensation(S, names)
    except ValueError as exc:
        deps.discard_change()                # 適用できなかったので履歴にも残さない
        raise deps.bad_request("BAD_MATRIX", f"補正行列を設定できない: {exc}")
    with state.lock:
        state.comp.comp_key = key
        state.comp.channels = list(names)
        state.comp.matrix = None if S is None else np.asarray(S, dtype=float).tolist()
        state.comp.source = source
        state.comp.notes = notes
        # ★ndarray / NaN のまま保持しない。ワークスペース JSON に載る値なので
        #   ここで JSON 安全な型に落とす（validate_matrix の metrics は ndarray を含む）。
        state.comp.provenance = deps.jsonable(provenance)
        state.comp.qc = deps.jsonable(qc_for_workspace(qc))
    return key


# ---------------------------------------------------------------------------
# GET /api/comp — 現在の行列と QC
# ---------------------------------------------------------------------------
@router.get("", response_model=CompResponse)
def get_comp() -> Any:
    store = deps.get_store()
    state = deps.get_state()
    S, names = deps.matrix_for_key(store, store.comp_key)
    qc = core_comp.validate_matrix(S, names) if S is not None else None
    body = state.comp.to_workspace()
    body.update({
        "comp_key": store.comp_key,
        "channels": names if S is not None else state.comp.channels,
        "matrix": None if S is None else S.tolist(),
        "qc": qc_for_api(qc) if qc is not None else state.comp.qc,
        "available_spillovers": _spillover_samples(store),
        "orientation": "row=source,col=detector",
    })
    return deps.jsonable(body)


# ---------------------------------------------------------------------------
# PUT /api/comp — 行列を設定（キャッシュ破棄・comp_key 発行）
# ---------------------------------------------------------------------------
@router.put("", response_model=CompPutResponse)
def put_comp(req: CompPutRequest) -> Any:
    store = deps.get_store()
    state = deps.get_state()

    # ★楽観ロック。行列は全体差し替えなので、古い土台の要求を通すと
    #   その間に入った補正が静かに消える。
    if req.expected_comp_key is not None and req.expected_comp_key != store.comp_key:
        raise deps.conflict(
            "COMP_KEY_CONFLICT",
            "補正行列がこの要求の間に変わっている。読み直してからやり直すこと。",
            expected=req.expected_comp_key, actual=store.comp_key)

    if req.from_sample_id:
        names, S = deps.sample_spillover(store, req.from_sample_id)
        source = req.source if req.source != "manual" else "file_spillover"
        notes = req.notes or f"{req.from_sample_id} の $SPILLOVER をそのまま採用"
    elif req.matrix is None or req.channels is None:
        if req.source == "none" or (req.matrix is None and req.channels is None):
            key = _apply_matrix(store, state, None, [], "none",
                                req.notes or "無補正", None, None)
            return deps.jsonable({"comp_key": key, "qc": None,
                                  "invalidated_masks": store.last_invalidated_masks,
                                  "warnings": []})
        raise deps.bad_request("MISSING_MATRIX",
                               "channels と matrix の両方が要る（無補正にするなら source='none'）。")
    else:
        names = list(req.channels)
        S = np.asarray(req.matrix, dtype=np.float64)
        source, notes = req.source, req.notes

    if S.ndim != 2 or S.shape[0] != S.shape[1]:
        raise deps.bad_request("BAD_MATRIX", f"行列が正方でない: shape={list(S.shape)}")
    if S.shape[0] != len(names):
        raise deps.bad_request("BAD_MATRIX",
                               f"channels {len(names)} 個と行列 {S.shape[0]}x{S.shape[1]} が不一致")
    for sid in [m.sample_id for m in store.list()]:
        have = set(store.channel_names(sid))
        missing = [n for n in names if n not in have]
        if missing:
            raise deps.bad_request(
                "UNKNOWN_CHANNEL",
                f"{sid} に無いチャネルが行列に含まれる: {missing}", available=sorted(have))

    qc = core_comp.validate_matrix(S, names)
    if not qc["ok"]:
        raise deps.bad_request("MATRIX_REJECTED",
                               "行列が受入条件を満たさない（errors を参照）。",
                               qc=qc)
    key = _apply_matrix(store, state, S, names, source, notes, req.provenance,
                        req.qc or qc)
    return deps.jsonable({
        "comp_key": key,
        "qc": qc_for_api(qc),
        "invalidated_masks": int(store.last_invalidated_masks),
        "warnings": deps.comp_key_warnings(store, state, key),
    })


# ---------------------------------------------------------------------------
# POST /api/comp/validate — 受入判定のみ
# ---------------------------------------------------------------------------
@router.post("/validate", response_model=CompValidateResponse)
def validate(req: CompValidateRequest) -> Any:
    S = np.asarray(req.matrix, dtype=np.float64)
    if S.ndim != 2 or S.shape[0] != S.shape[1] or S.shape[0] != len(req.channels):
        raise deps.bad_request(
            "BAD_MATRIX",
            f"channels {len(req.channels)} 個に対し行列 shape={list(S.shape)}")
    return deps.jsonable(core_comp.validate_matrix(S, list(req.channels)))


# ---------------------------------------------------------------------------
# POST /api/comp/estimate — ★単染色から再計算
# ---------------------------------------------------------------------------
@router.post("/estimate", response_model=CompEstimateResponse)
def estimate(req: CompEstimateRequest) -> Any:
    store = deps.get_store()
    state = deps.get_state()
    if not req.controls:
        raise deps.bad_request("NO_CONTROLS", "controls が空。単染色対照を1本以上指定すること。")

    base_sid = _pick_base_sample(store, req.base_sample_id)
    names = _names_for(store, req, base_sid)
    scatter = tuple(req.scatter_channels)

    controls = [_control_payload(store, c.sample_id, c.primary_channel, names, scatter)
                for c in req.controls]

    unstained = None
    if req.unstained_sample_id:
        deps.require_sample(store, req.unstained_sample_id)
        unstained = {
            "fluor": deps.channel_columns(store, req.unstained_sample_id, names, raw=True),
            "scatter": deps.channel_columns(store, req.unstained_sample_id,
                                            list(scatter), raw=True),
        }

    base = None
    base_note = "単位行列（★非推奨: 未測定8行の補正が効かなくなる。§8.2-C18）"
    if req.merge_with == "file_spillover":
        if base_sid is None:
            raise deps.bad_request(
                "NO_BASE_SPILLOVER",
                "$SPILLOVER を持つサンプルが無い。merge_with='none' にするか "
                "base_sample_id を指定すること。")
        bnames, bmat = deps.sample_spillover(store, base_sid)
        base = deps.reorder_matrix(bnames, bmat, names)
        base_note = f"{base_sid} の $SPILLOVER を土台にエントリ単位で上書き"

    try:
        res = core_comp.compute_from_controls(
            controls, names, base=base, unstained=unstained,
            method=req.method, scatter_bins=tuple(req.scatter_bins),
            snr_min=req.snr_min, brightness_min=req.brightness_min,
            gate_cv_max=req.gate_cv_max, row_estimator=req.row_estimator)
    except ValueError as exc:
        raise deps.bad_request("ESTIMATE_FAILED", f"補正行列の推定に失敗した: {exc}")

    S = np.asarray(res["matrix"], dtype=np.float64)
    per_control = []
    for pc in res["per_control"]:
        d = dict(pc)
        d["sample_id"] = d.pop("key", None)
        per_control.append(d)

    n_meas = sum(1 for row in res["provenance"] for v in row if v == "measured")
    out: dict[str, Any] = {
        "channels": res["channels"],
        "matrix": S.tolist(),
        "measured": np.asarray(res["measured"], dtype=np.float64).tolist(),
        "provenance": res["provenance"],
        "qc": res["qc"],
        "per_control": per_control,
        "base_sample_id": base_sid if req.merge_with == "file_spillover" else None,
        "base_note": base_note,
        "n_measured_entries": n_meas,
        "params": {"method": req.method, "row_estimator": req.row_estimator,
                   "scatter_bins": list(req.scatter_bins), "snr_min": req.snr_min,
                   "brightness_min": req.brightness_min,
                   "gate_cv_max": req.gate_cv_max, "merge_with": req.merge_with},
        "comp_key": None,
    }

    if req.apply:
        notes = req.notes or (
            f"{base_note}。実測で上書きしたエントリ {n_meas} 個 "
            f"(method={req.method}/{req.row_estimator}, snr_min={req.snr_min})。"
            f"残差 RMS {res['qc'].get('residual_rms')} / max {res['qc'].get('residual_max')}")
        key = _apply_matrix(store, state, S, list(res["channels"]), "merged"
                            if req.merge_with == "file_spillover" else "measured",
                            notes, res["provenance"], res["qc"])
        out["comp_key"] = key
        out["invalidated_masks"] = int(store.last_invalidated_masks)
        with state.lock:
            state.comp.controls = {c.primary_channel: c.sample_id for c in req.controls}
            state.comp.unstained = req.unstained_sample_id
            state.comp.estimate_params = out["params"]
    return deps.jsonable(out)


# ---------------------------------------------------------------------------
# POST /api/comp/residuals — 補正後の残留スピルオーバー（★採否はこれで判定）
# ---------------------------------------------------------------------------
@router.post("/residuals", response_model=CompResidualsResponse)
def residuals(req: CompResidualsRequest) -> Any:
    store = deps.get_store()
    if not req.controls:
        raise deps.bad_request("NO_CONTROLS", "controls が空。")
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    S, key_names = deps.matrix_for_key(store, comp_key)

    names = list(req.channels) if req.channels else (
        key_names if key_names else None)
    if not names:
        sid = req.controls[0].sample_id
        meta = deps.require_sample(store, sid)
        names = list(meta.spillover["names"]) if meta.spillover \
            else list(store.fluor_names(sid))
    if S is not None and list(key_names) != list(names):
        S = deps.reorder_matrix(key_names, S, names)

    controls = [{"key": c.sample_id, "primary_channel": c.primary_channel,
                 "fluor": deps.channel_columns(store, c.sample_id, names, raw=True)}
                for c in req.controls]
    for c, spec in zip(controls, req.controls):
        if spec.primary_channel not in names:
            raise deps.bad_request("UNKNOWN_PRIMARY_CHANNEL",
                                   f"primary_channel={spec.primary_channel!r} が "
                                   "チャネル順に無い。", channels=names)

    pairs = [tuple(p) for p in req.chan_pairs] if req.chan_pairs else None
    try:
        res = core_comp.residual_spillover(controls, names, S, chan_pairs=pairs)
    except ValueError as exc:
        raise deps.bad_request("RESIDUALS_FAILED", f"残差の測定に失敗した: {exc}")

    res["comp_key"] = comp_key
    res["channels"] = names
    res["n_controls"] = len(controls)
    res["verdict"] = _residual_verdict(res)
    res["chan_pairs"] = [list(p) for p in pairs] if pairs else None
    res["worst_entries"] = sorted(
        res["entries"], key=lambda e: -abs(e["slope_comp"]))[:10]
    if pairs is None:
        res["note"] = (
            "chan_pairs 未指定なので各対照の主検出器から全chへ (n-1)本を測っている。"
            "自家蛍光が支配的なペア（例: 暗い APC 対照 → V500-C は生の傾き 25 で、"
            "これはスピルオーバーではなく自家蛍光。§8.2-C8）が混ざるので、"
            "行列の採否を判定するときは実測で裏づけたエントリだけを "
            "chan_pairs に渡すこと。§1.6 の表（生 1.3546 / S_recommended 0.0664）は "
            "信頼13エントリ × 対照5本 = 19ペアの値。")
    return deps.jsonable(res)


# ---------------------------------------------------------------------------
# POST /api/comp/drag-source — ★ドラッグ補正のプレビュー元データ
# ---------------------------------------------------------------------------
#: プレビューに載せるイベント数の上限（要求値のクランプ範囲）。
DRAG_MAX_EVENTS_LIMIT = 200_000
DRAG_MIN_EVENTS = 1_000


def _f32_b64(a: np.ndarray) -> str:
    """float32 LE 配列 -> base64(zlib)。グリッドと同じ運び方（§8.5 R5）。"""
    buf = np.ascontiguousarray(a, dtype="<f4").tobytes()
    return base64.b64encode(zlib.compress(buf, 6)).decode("ascii")


def _drag_channels(store: deps.EventStore, sample_id: str) -> list[str]:
    """行列がまだ無いとき（comp_key='raw'）に作る単位行列のチャネル順。

    ★**読み込み済みの全サンプルが持っている**蛍光chだけにする。
      PUT /api/comp は「どれか1本にでも無いチャネル」を UNKNOWN_CHANNEL で
      弾くので、ここで絞っておかないとドラッグの確定が必ず 400 になる。
    """
    names = list(store.fluor_names(sample_id))
    for m in store.list():
        if m.sample_id == sample_id:
            continue
        have = set(store.channel_names(m.sample_id))
        names = [n for n in names if n in have]
    return names


def _subsample_index(n_total: int, max_events: int) -> np.ndarray | None:
    """プレビュー用の間引き添字（None = 間引かない）。

    ★§8.5 R2「サブサンプリングはしない」は **ビニング・統計・ゲート**の話。
      ここはドラッグ中だけ表示する**プレビュー**で、確定後は必ず全イベントで
      描き直す。等間隔（取得順を端から端まで拾う）にして、同じ引数なら
      毎回同じ添字になるようにしてある（掴むたびに絵が変わらない）。
    """
    if n_total <= max_events:
        return None
    return np.linspace(0, n_total - 1, max_events).round().astype(np.int64)


@router.post("/drag-source", response_model=CompDragResponse)
def drag_source(req: CompDragRequest) -> Any:
    """プロット上でドラッグして補正するための、2ch ぶんの値と係数。

    ★**ドラッグ中はここに来ない**（掴む直前に1回だけ呼ぶ）。返した値だけで
      ブラウザ側がシアーを計算できるように、Sherman–Morrison の係数まで返す。

    S の1エントリだけを ``S[a,b] -> S[a,b] + δ`` に動かしたときの補正後の値は
    ``TRUE = OBS @ inv(S)`` から**厳密に**

        k        = δ / (1 + δ · inv(S)[b,a])
        TRUE'[:,b] = TRUE[:,b] - k · inv(S)[b,b] · TRUE[:,a]
        TRUE'[:,a] = TRUE[:,a] · (1 - k · inv(S)[b,a])

    になる（Sherman–Morrison）。つまり **X軸の定数倍 + Y軸のシアー** だけ。
    だからブラウザ側は 2ch ぶんの値と ``inv(S)`` の2要素があれば、行列を
    作り直さずに 60fps で追従できる。
    """
    store = deps.get_store()
    state = deps.get_state()
    deps.require_sample(store, req.sample_id)
    comp_key = deps.resolve_comp_key(store, req.comp_key)

    if req.x_channel == req.y_channel:
        raise deps.bad_request(
            "SAME_CHANNEL", "X と Y が同じチャネル。補正ドラッグはできない。")

    S, names = deps.matrix_for_key(store, comp_key)
    if S is None:
        names = _drag_channels(store, req.sample_id)
        if len(names) < 2:
            raise deps.bad_request(
                "NO_FLUOR_CHANNELS",
                "全サンプルに共通する蛍光chが2本未満。補正ドラッグはできない。")
        S = np.eye(len(names), dtype=np.float64)
    S = np.asarray(S, dtype=np.float64)

    missing = [c for c in (req.x_channel, req.y_channel) if c not in names]
    if missing:
        raise deps.bad_request(
            "NOT_FLUOR_PAIR",
            f"補正ドラッグは蛍光×蛍光でしかできない。行列に無い軸: {missing}"
            "（散乱・Time や、行列に含まれないチャネルでは効かない）。",
            channels=list(names))

    a = names.index(req.x_channel)      # 送り出す色素の行
    b = names.index(req.y_channel)      # 受ける検出器の列
    try:
        Sinv = np.linalg.inv(S)
    except np.linalg.LinAlgError as exc:
        raise deps.bad_request("BAD_MATRIX", f"現在の補正行列が反転できない: {exc}")

    mask = deps.mask_for(store, state, req.sample_id, req.gate_id, comp_key)
    xcol = np.asarray(store.column(req.sample_id, req.x_channel, comp_key))
    ycol = np.asarray(store.column(req.sample_id, req.y_channel, comp_key))
    if mask is not None:
        xcol = xcol[mask]
        ycol = ycol[mask]

    n_total = int(xcol.shape[0])
    max_events = int(np.clip(req.max_events, DRAG_MIN_EVENTS, DRAG_MAX_EVENTS_LIMIT))
    idx = _subsample_index(n_total, max_events)
    if idx is not None:
        xcol = xcol[idx]
        ycol = ycol[idx]

    warnings: list[dict[str, Any]] = []
    if idx is not None:
        warnings.append({
            "code": "PREVIEW_SUBSAMPLED",
            "detail": f"ドラッグ中のプレビューは {len(xcol)} / {n_total} イベント。"
                      "離した時点で全イベントで描き直す。",
        })

    return deps.jsonable({
        "comp_key": comp_key,
        "channels": list(names),
        "matrix": S.tolist(),
        "x_channel": req.x_channel,
        "y_channel": req.y_channel,
        "x_index": a,
        "y_index": b,
        "s_xy": float(S[a, b]),
        "sinv_yy": float(Sinv[b, b]),
        "sinv_yx": float(Sinv[b, a]),
        # ★逆方向（左上でドラッグ＝横方向）。X と Y の役割を入れ替えるだけで
        #   同じ Sherman–Morrison の式が使える（S[b,a] を動かす）。
        "s_yx": float(S[b, a]),
        "sinv_xx": float(Sinv[a, a]),
        "sinv_xy": float(Sinv[a, b]),
        "n_total": n_total,
        "n": int(xcol.shape[0]),
        "subsampled": idx is not None,
        "x": _f32_b64(xcol),
        "y": _f32_b64(ycol),
        "warnings": warnings,
    })


def _residual_verdict(res: dict[str, Any]) -> dict[str, Any]:
    """§7 段階2 の受入目安（RMS<0.15 / max<0.35）に対する判定。"""
    rms = res.get("rms_comp")
    mx = res.get("max_comp")
    ok = (rms is not None and np.isfinite(rms) and rms < 0.15)
    return {
        "rms_comp": rms, "max_comp": mx,
        "pass_rms": bool(ok),
        "pass_max": bool(mx is not None and np.isfinite(mx) and mx < 0.35),
        "threshold_rms": 0.15, "threshold_max": 0.35,
        "detail": "採否は cond ではなく残差で判定する（§8.2-C16）",
    }
