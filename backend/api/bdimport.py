"""/api/import/bdexperiment — `.Experiment`(OPC/ZIP) の取込。

★ZIP は読み取りのみで開く。
★ゲート頂点はリニアチャネル値なので変換せずに analysis space で使う。
★同梱行列は `$SPILLOVER` の転置で格納されている。core.bdexp が転置を戻して返す。
"""

from __future__ import annotations

import os
import zipfile
from typing import Any

from fastapi import APIRouter

from core import bdexp as core_bdexp
from core.fcsfile import ByteSource
from . import deps
from .models import BdImportRequest, BdImportResponse

router = APIRouter(prefix="/api/import", tags=["import"])


def _match_tubes(store: deps.EventStore, tubes: list[dict[str, Any]]
                 ) -> dict[str, str]:
    """チューブ名 → 既に読み込んである sample_id。

    GUID → data_md5 → チューブ名 の順で突き合わせる。
    """
    by_guid: dict[str, str] = {}
    by_name: dict[str, str] = {}
    for m in store.list():
        if m.guid:
            by_guid.setdefault(str(m.guid).lower(), m.sample_id)
        if m.tube_name:
            by_name.setdefault(str(m.tube_name), m.sample_id)
    out: dict[str, str] = {}
    for t in tubes:
        name = t.get("tube_name") or t.get("name")
        sid = None
        for g in (t.get("guid"), t.get("tube_id")):
            if g and str(g).lower() in by_guid:
                sid = by_guid[str(g).lower()]
                break
        if sid is None and name:
            sid = by_name.get(name)
        if sid and name:
            out[name] = sid
    return out


@router.post("/bdexperiment", response_model=BdImportResponse)
def import_bdexperiment(req: BdImportRequest) -> Any:
    store = deps.get_store()
    state = deps.get_state()
    path = os.path.abspath(os.path.expanduser(req.path))
    if not os.path.isfile(path):
        raise deps.not_found("PATH_NOT_FOUND", f"ファイルが無い: {req.path}")

    try:
        exp = core_bdexp.read_experiment(path)
    except (ValueError, KeyError, zipfile.BadZipFile) as exc:
        raise deps.bad_request(
            "BDEXP_PARSE_FAILED",
            f".Experiment の解読に失敗した: {type(exc).__name__}: {exc}", path=path)

    warnings = list(exp.get("warnings") or [])
    tubes_in = list(exp.get("tubes") or [])

    # ---- 同梱 FCS を開く（任意）--------------------------------------
    imported_fcs: list[dict[str, Any]] = []
    if req.import_fcs:
        with zipfile.ZipFile(path, "r") as z:          # 読み取り専用
            for t in tubes_in:
                part = t.get("fcs_part")
                if not part or part not in z.namelist():
                    continue
                label = f"{path}!{part}"
                try:
                    meta = store.open_source(ByteSource.in_zip(path, part), label)
                except Exception as exc:
                    warnings.append(f"{part} の読み込みに失敗: {exc}")
                    continue
                imported_fcs.append({
                    "tube_name": t.get("tube_name") or t.get("name"),
                    "part": part, "sample_id": meta.sample_id,
                    "duplicate_of": meta.duplicate_of,
                    "n_events": meta.n_events})

    sample_map = _match_tubes(store, tubes_in)
    tubes_out = []
    for t in tubes_in:
        name = t.get("tube_name") or t.get("name")
        tubes_out.append({
            "tube_name": name,
            "guid": t.get("guid") or t.get("tube_id"),
            "fcs_part": t.get("fcs_part"),
            "matched_sample_id": sample_map.get(name),
        })

    # ---- 補正行列の確認（★書き換え始める前に済ませる）-----------------
    spill = exp.get("spillover") if req.import_spillover else None
    matrix: tuple[Any, list[str], dict[str, Any]] | None = None
    if spill and req.apply_spillover:
        import numpy as np

        from core import comp as core_comp

        S = np.asarray(spill["matrix"], dtype=np.float64)
        names = list(spill["names"])
        qc = core_comp.validate_matrix(S, names)
        if not qc["ok"]:
            raise deps.bad_request("MATRIX_REJECTED",
                                   ".Experiment の行列が受入条件を満たさない。", qc=qc)
        matrix = (S, names, qc)

    # ---- ゲート ------------------------------------------------------
    gates = core_bdexp.to_workspace_gates(exp, sample_map) if req.import_gates else []
    added: list[str] = []
    undoable = bool(gates or matrix)
    if undoable:
        # ⌘Z 1回で、取り込む前に戻せる（前からあったゲートは残る）
        deps.record_change(f"取り込み: {os.path.basename(path)}")
    if req.import_gates and gates:
        with state.lock:
            for g in gates:
                gid = str(g["id"])
                if gid in state.gates:
                    warnings.append(f"ゲート {g.get('name')} ({gid}) は既にあるので上書きした")
                state.gates[gid] = dict(g)
                added.append(gid)
            deps.sync_gate_parents(store, state)
        for sid in [m.sample_id for m in store.list()]:
            for gid in added:
                store.invalidate_masks(sid, gid)

    # ---- 補正行列 ----------------------------------------------------
    comp_key = None
    if matrix is not None:
        S, names, qc = matrix
        comp_key = store.set_compensation(S, names)
        with state.lock:
            state.comp.comp_key = store.common_key
            state.comp.channels = names
            state.comp.matrix = S.tolist()
            state.comp.source = "file_spillover"
            state.comp.qc = deps.jsonable(qc)
            state.comp.notes = (f"{os.path.basename(path)} 同梱の行列（転置を戻して FCS 向き）。"
                                f"共有チューブ: {spill.get('shared_by')}")

    # ---- ゲートの実測カウント（取り込めたかの検証）--------------------
    counts: dict[str, Any] = {}
    if req.import_gates and added:
        key = store.comp_key
        for sid in sample_map.values():
            try:
                counts[sid] = deps.gate_counts(store, state, sid, key)
            except Exception as exc:                   # 取込自体は失敗にしない
                warnings.append(f"{sid} のゲート評価に失敗: {exc}")

    return deps.jsonable({
        "worksheet": exp.get("worksheet"),
        "gates": gates,
        "gate_ids": added,
        "gate_hierarchy": exp.get("gate_hierarchy"),
        "tubes": tubes_out,
        "plots": exp.get("plots"),
        "spillover": spill,
        "spillover_per_tube": exp.get("spillover_per_tube"),
        "imported_fcs": imported_fcs,
        "counts": counts,
        "comp_key": comp_key,
        "model_region_end": exp.get("model_region_end"),
        "undoable": undoable,
        "warnings": warnings,
    })
