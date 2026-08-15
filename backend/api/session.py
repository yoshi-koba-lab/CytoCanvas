"""/api/session/* — ファイル/フォルダを開く・一覧・破棄・メモリ（§5.1）。

★元ファイルは読み取り専用でしか触らない（§8.5 R14）。
"""

from __future__ import annotations

import os
from typing import Any

import numpy as np
from fastapi import APIRouter

from core import comp as core_comp
from core import history as core_history
from . import deps, fs
from .models import (ChannelLabelsPutRequest, ChannelLabelsResponse,
                     MemoryResponse, OkResponse, SamplesResponse,
                     SessionOpenRequest, SessionOpenResponse)

router = APIRouter(prefix="/api/session", tags=["session"])

#: チャネルのターゲット名（マーカー名）。$PnN は不変で別名だけ持つ。
channels_router = APIRouter(prefix="/api/channels", tags=["channels"])

FCS_EXT = ".fcs"


def _collect(paths: list[str], recursive: bool) -> list[str]:
    """パス列（ファイル/ディレクトリ混在）から FCS のリストを作る。"""
    out: list[str] = []
    for p in paths:
        ap = os.path.abspath(os.path.expanduser(p))
        if os.path.isdir(ap):
            if recursive:
                for root, _dirs, files in os.walk(ap):
                    for f in sorted(files):
                        if f.lower().endswith(FCS_EXT) and not f.startswith("."):
                            out.append(os.path.join(root, f))
            else:
                for f in sorted(os.listdir(ap)):
                    fp = os.path.join(ap, f)
                    if os.path.isfile(fp) and f.lower().endswith(FCS_EXT) \
                            and not f.startswith("."):
                        out.append(fp)
        elif os.path.isfile(ap):
            if ap.lower().endswith(".experiment"):
                raise deps.bad_request(
                    "USE_BDEXPERIMENT_IMPORT",
                    f"{p} は .Experiment（OPC/ZIP）。"
                    "POST /api/import/bdexperiment を使うこと。")
            out.append(ap)
        else:
            raise deps.not_found("PATH_NOT_FOUND", f"パスが存在しない: {p}")
    # 重複パスを除きつつ順序を保つ
    seen: set[str] = set()
    uniq = []
    for p in out:
        if p not in seen:
            seen.add(p)
            uniq.append(p)
    return uniq


def with_channel_labels(store: deps.EventStore, sample_id: str,
                        d: dict[str, Any]) -> dict[str, Any]:
    """``to_dict()`` の channels[] にターゲット名を**足す**（既存キーは触らない）。

    ★``name``（$PnN = 色素名 / 検出器名）は変えない。読める軸ラベルを作るための
      ``target`` / ``display`` を追加するだけ。
    """
    labels = store.resolved_labels(sample_id)
    for c in d.get("channels") or []:
        lab = labels.get(c.get("name"))
        if lab:
            c["target"] = lab["target"]
            c["display"] = lab["display"]
            c["target_source"] = lab["source"]
    return d


def compensation_state(store: deps.EventStore, sample_id: str) -> dict[str, Any]:
    """量子化格子テストによる補正状態の判定（§1.4 / §4.3）。"""
    meta = deps.require_sample(store, sample_id)
    fluor_idx = [c.index for c in meta.channels if c.is_fluor]
    if not fluor_idx:
        return {"state": "unknown", "evidence": "蛍光チャネルが無い"}
    raw = store.raw(sample_id)
    res = core_comp.detect_compensation_state(
        np.asarray(raw, dtype=np.float64), fluor_idx, meta.keywords)
    res["sample_id"] = sample_id
    return res


@router.post("/open", response_model=SessionOpenResponse)
def open_samples(req: SessionOpenRequest) -> Any:
    """FCS を読み込む。ディレクトリを渡すと中の *.fcs を全部開く。"""
    store = deps.get_store()
    files = _collect(req.paths, req.recursive)
    if not files:
        raise deps.bad_request("NO_FCS_FOUND",
                               "指定パスに .fcs が見つからない。",
                               paths=req.paths, recursive=req.recursive)

    opened: list[str] = []
    skipped: list[dict[str, Any]] = []
    samples: list[dict[str, Any]] = []
    warnings: list[str] = []
    by_path = {m.path: m for m in store.list()}

    for path in files:
        sid = (req.sample_ids or {}).get(path)
        if not req.reload and path in by_path:
            # ★同じフォルダを2回開いてもサンプルが二重に増えないようにする
            meta = by_path[path]
            d = with_channel_labels(store, meta.sample_id,
                                    meta.to_dict(include_keywords=False))
            d["compensation_state"] = compensation_state(store, meta.sample_id)
            d["already_open"] = True
            samples.append(d)
            skipped.append({"path": path, "reason": "already_open",
                            "sample_id": meta.sample_id})
            continue
        try:
            meta = store.open(path, sample_id=sid)
        except FileNotFoundError:
            raise deps.not_found("PATH_NOT_FOUND", f"ファイルが無い: {path}")
        except Exception as exc:                      # パース失敗は原因を返す
            raise deps.bad_request(
                "FCS_PARSE_FAILED",
                f"{os.path.basename(path)} のパースに失敗した: "
                f"{type(exc).__name__}: {exc}", path=path)

        if meta.duplicate_of and req.skip_duplicates:
            store.close(meta.sample_id)
            skipped.append({"path": path, "reason": "duplicate",
                            "duplicate_of": meta.duplicate_of})
            continue

        d = with_channel_labels(store, meta.sample_id,
                                meta.to_dict(include_keywords=False))
        try:
            d["compensation_state"] = compensation_state(store, meta.sample_id)
        except Exception as exc:                      # 判定失敗で読み込みは壊さない
            d["compensation_state"] = {"state": "unknown",
                                       "evidence": f"判定に失敗: {exc}"}
        samples.append(d)
        opened.append(meta.sample_id)
        for w in meta.warnings:
            msg = f"{meta.sample_id} ({meta.tube_name or os.path.basename(path)}): {w}"
            if msg not in warnings:
                warnings.append(msg)
        if meta.duplicate_of:
            warnings.append(
                f"{meta.sample_id} は {meta.duplicate_of} と DATA が完全一致（二重エクスポート）。"
                "統計の母数から外すこと（§8.1 P8）")

    # ★新しくサンプルを開いたら履歴は捨てる（前のセッションの状態に戻せてしまう
    #   のを防ぐ）。既に開いているファイルを開き直しただけなら残す。
    if opened:
        deps.clear_history()

    # 読み込みに成功した場所を「最近使った場所」に積む（画面のプルダウン用）。
    for p in req.paths:
        fs.remember(p)

    first_state = samples[0]["compensation_state"] if samples else None
    return deps.jsonable({
        "samples": samples,
        "compensation_state": first_state,
        "opened": opened,
        "skipped": skipped,
        "warnings": warnings,
        "comp_key": store.comp_key,
    })


@router.get("/samples", response_model=SamplesResponse)
def list_samples(include_keywords: bool = False) -> Any:
    store = deps.get_store()
    return deps.jsonable({
        "samples": [with_channel_labels(store, m.sample_id,
                                        m.to_dict(include_keywords=include_keywords))
                    for m in store.list()],
        "comp_key": store.comp_key,
    })


@router.get("/samples/{sample_id}")
def get_sample(sample_id: str, include_keywords: bool = True) -> Any:
    store = deps.get_store()
    meta = deps.require_sample(store, sample_id)
    d = with_channel_labels(store, sample_id,
                            meta.to_dict(include_keywords=include_keywords))
    d["compensation_state"] = compensation_state(store, sample_id)
    return deps.jsonable(d)


@router.delete("/samples/{sample_id}", response_model=OkResponse)
def close_sample(sample_id: str) -> Any:
    store = deps.get_store()
    deps.require_sample(store, sample_id)
    store.close(sample_id)
    return deps.jsonable({"ok": True, "closed": sample_id,
                          "remaining": [m.sample_id for m in store.list()]})


@router.get("/memory", response_model=MemoryResponse)
def memory() -> Any:
    store = deps.get_store()
    rep = store.memory_report()
    total = rep["raw_bytes"] + rep["comped_bytes"] + rep["mask_bytes"]
    rep["total_bytes"] = total
    rep["total_mb"] = round(total / (1 << 20), 3)
    return deps.jsonable(rep)


@router.get("/state")
def session_state() -> Any:
    """UI 復帰用: 現在のゲート木・補正・表示変換のスナップショット。"""
    store = deps.get_store()
    state = deps.get_state()
    return deps.jsonable({
        "name": state.name,
        "workspace_path": state.workspace_path,
        "samples": [m.sample_id for m in store.list()],
        "gates": state.gate_list(),
        "displays": state.displays,
        "compensation": state.comp.to_workspace(),
        "comp_key": store.comp_key,
        "memory": store.memory_report(),
    })


@router.post("/reset", response_model=OkResponse)
def reset(close_samples: bool = False) -> Any:
    """ゲート・補正メタ・表示設定を初期化する。close_samples=true ならデータも破棄。"""
    store = deps.get_store()
    state = deps.get_state()
    with state.lock:
        state.reset()
        store.set_compensation(None, [])
        store.clear_channel_labels()
        if close_samples:
            store.clear()
        deps.clear_history()             # ★初期化したら履歴も捨てる
    return deps.jsonable({"ok": True, "comp_key": store.comp_key,
                          "n_samples": len(store.list())})


# ---------------------------------------------------------------------------
# チャネルのターゲット名（マーカー名）
#
# ★このパネルの FCS は $PnS が $PnN と同じ値（"APC-A"）で、抗体のターゲット名が
#   入っていない。軸が "APC-A" のままでは読めないので、ユーザが "CD4" と
#   付けられるようにする。**色素名（$PnN）は変更できない。**
# ---------------------------------------------------------------------------
def channel_labels_payload(store: deps.EventStore) -> dict[str, Any]:
    return {
        "global": store.channel_targets(),
        "per_sample": store.per_sample_channel_targets(),
        "resolved": {m.sample_id: store.resolved_labels(m.sample_id)
                     for m in store.list()},
        "channels": store.known_channels(),
    }


def _check_global_channel(store: deps.EventStore, ch: str) -> None:
    """セッション既定のキー検証。1本も読み込んでいないときは素通し。"""
    known = store.known_channels()
    if known and ch not in known:
        raise deps.bad_request(
            "UNKNOWN_CHANNEL",
            f"チャネル {ch!r} は読み込み済みのどのサンプルにも無い（$PnN で指定すること）。",
            available=known)


@channels_router.get("/labels", response_model=ChannelLabelsResponse)
def get_channel_labels() -> Any:
    """{global, per_sample, resolved, channels} を返す。"""
    return deps.jsonable(channel_labels_payload(deps.get_store()))


@channels_router.put("/labels", response_model=ChannelLabelsResponse)
def put_channel_labels(req: ChannelLabelsPutRequest) -> Any:
    """ターゲット名を更新する。既定は部分更新、空文字で削除、replace で全置換。"""
    store = deps.get_store()

    global_upd: dict[str, str] = dict(req.global_targets or {})
    per_upd: dict[str, dict[str, str]] = {
        str(k): dict(v or {}) for k, v in (req.per_sample or {}).items()}

    if req.channel is not None:
        ch = str(req.channel)
        if not ch:
            raise deps.bad_request("BAD_CHANNEL", "channel が空文字。")
        if req.sample_id is None:
            global_upd[ch] = req.target or ""
        else:
            per_upd.setdefault(str(req.sample_id), {})[ch] = req.target or ""
    elif req.target is not None:
        raise deps.bad_request("MISSING_CHANNEL",
                               "target を渡すなら channel も要る。")

    if (req.channel is None and req.global_targets is None
            and req.per_sample is None):
        raise deps.bad_request(
            "NOTHING_TO_UPDATE",
            "更新内容が無い。channel/target か global か per_sample を渡すこと。")

    # 1チャネルずつの対話編集は厳しく見る（UI は読み込み済みのサンプルしか出さないので、
    # 未知の sample_id / チャネルはタイプミス）。
    if req.channel is not None and req.sample_id is not None:
        meta = deps.require_sample(store, str(req.sample_id))
        if str(req.channel) not in set(meta.channel_names):
            raise deps.bad_request(
                "UNKNOWN_CHANNEL",
                f"チャネル {req.channel!r} は {req.sample_id} に無い（$PnN で指定すること）。",
                available=meta.channel_names)

    for ch in global_upd:
        _check_global_channel(store, ch)

    unknown_samples: list[str] = []
    for sid, upd in per_upd.items():
        if not store.has(sid):
            # ★クライアントが持っている全量をまとめて同期する用途では、いま開いて
            #   いないサンプルの分も 404 にせず預かる（開き直したときに効く）。
            #   ただしワークスペースに載るのは読み込み済みサンプルの分だけなので、
            #   気付けるように返り値の unknown_samples で報告する。
            unknown_samples.append(sid)
            for ch in upd:
                _check_global_channel(store, ch)
            continue
        names = set(store.meta(sid).channel_names)
        for ch in upd:
            if ch not in names:
                raise deps.bad_request(
                    "UNKNOWN_CHANNEL",
                    f"チャネル {ch!r} は {sid} に無い（$PnN で指定すること）。",
                    available=store.meta(sid).channel_names)

    # ★記録フック（undo 用）。検証を全部通ってから、書き換える直前に積む。
    #   sync=true（クライアントの状態の押し上げ）はユーザ操作ではないので積まない。
    #   積むと、ブラウザを開くたびに「押しても意味の無い段」が1つ増える。
    if not req.sync:
        touched = sorted({*global_upd, *(ch for upd in per_upd.values() for ch in upd)})
        only_sample = (str(req.sample_id) if req.channel is not None
                       and req.sample_id is not None else None)
        deps.record_change(core_history.target_label(touched, only_sample))

    if req.replace and req.global_targets is not None:
        store.set_channel_targets(global_upd, None, replace=True)
    elif global_upd:
        store.set_channel_targets(global_upd, None)

    if req.replace and req.per_sample is not None:
        # ★per_sample を丸ごと置き換える（リクエストに無いサンプルの上書きは消える）
        for sid in store.per_sample_channel_targets():
            if sid not in per_upd:
                store.set_channel_targets({}, sid, replace=True)
    for sid, upd in per_upd.items():
        store.set_channel_targets(upd, sid, replace=req.replace)

    out = channel_labels_payload(store)
    out["unknown_samples"] = unknown_samples
    return deps.jsonable(out)
