"""/api/gates/* — ゲートの CRUD と再計算（§5.3）。

★ゲート頂点は analysis space（補正済み・表示変換前）。表示変換を変えても
  ゲートは動かない（§3.1）。補正行列を変えると正当に動くので、引いた時点の
  comp_key を記録して COMP_KEY_MISMATCH 警告に使う。
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from core import gating as core_gating
from core import history as core_history
from . import deps
from .models import (GateBatchResponse, GateBatchUpdateRequest,
                     GateCreateRequest, GateDeleteResponse, GateListResponse,
                     GateResponse, GateUpdateRequest, RecomputeRequest,
                     RecomputeResponse)

router = APIRouter(prefix="/api/gates", tags=["gates"])


def _target_samples(store: deps.EventStore, sample_ids: list[str] | None) -> list[str]:
    if sample_ids:
        for sid in sample_ids:
            deps.require_sample(store, sid)
        return list(sample_ids)
    return [m.sample_id for m in store.list()]


def _next_gate_id(state: deps.SessionState) -> str:
    i = 1
    while f"g{i}" in state.gates:
        i += 1
    return f"g{i}"


def _descendants(state: deps.SessionState, gate_id: str) -> list[str]:
    out: list[str] = []
    frontier = [gate_id]
    while frontier:
        cur = frontier.pop()
        for gid, g in state.gates.items():
            if gid in out or gid == gate_id:
                continue
            if g.get("parent") == cur or gid in _boolean_refs(g, cur):
                out.append(gid)
                frontier.append(gid)
    return out


def _boolean_refs(gate: dict[str, Any], target: str) -> set[str]:
    """boolean ゲートが target を operand に持つなら自分自身を返す（依存扱い）。"""
    if str(gate.get("type", "")).lower() != "boolean":
        return set()
    try:
        ops = core_gating._boolean_operands(gate)      # noqa: SLF001 - 同一契約内
    except Exception:
        return set()
    return {str(gate.get("id"))} if any(o == target for o, _ in ops) else set()


def _validate_gate(state: deps.SessionState, gate: dict[str, Any],
                   replacing: str | None = None) -> None:
    """種別・親参照・循環をチェックする。"""
    try:
        gate["type"] = core_gating.normalize_gate_type(gate)   # 'Polygon' → 'polygon'
    except ValueError as exc:
        raise deps.bad_request("BAD_GATE_TYPE", str(exc))

    parent = gate.get("parent")
    if parent and parent not in state.gates:
        raise deps.bad_request("UNKNOWN_PARENT",
                               f"parent={parent!r} というゲートは存在しない。",
                               known=list(state.gates))
    if parent and replacing and parent == replacing:
        raise deps.bad_request("GATE_CYCLE", "自分自身を親にはできない。")

    trial = dict(state.gates)
    trial[str(gate["id"])] = gate
    try:
        core_gating.resolve_tree(list(trial.values()))
    except ValueError as exc:
        raise deps.bad_request("GATE_CYCLE", f"ゲート木が解決できない: {exc}")


def _invalidate(store: deps.EventStore, state: deps.SessionState,
                gate_id: str) -> None:
    deps.sync_gate_parents(store, state)
    for m in store.list():
        store.invalidate_masks(m.sample_id, gate_id)


def _counts_for(store: deps.EventStore, state: deps.SessionState,
                sample_ids: list[str], comp_key: str
                ) -> dict[str, dict[str, Any]]:
    return {sid: deps.gate_counts(store, state, sid, comp_key) for sid in sample_ids}


@router.get("", response_model=GateListResponse)
def list_gates() -> Any:
    state = deps.get_state()
    gates = state.gate_list()
    try:
        order = core_gating.resolve_tree(gates) if gates else []
    except ValueError:
        order = list(state.gates)
    return deps.jsonable({"gates": gates, "order": order})


@router.post("", response_model=GateResponse)
def create_gate(req: GateCreateRequest) -> Any:
    store = deps.get_store()
    state = deps.get_state()
    comp_key = deps.resolve_comp_key(store, req.comp_key)

    gate = req.gate.model_dump()
    with state.lock:
        gid = gate.get("id") or _next_gate_id(state)
        if gid in state.gates:
            raise deps.bad_request("GATE_EXISTS",
                                   f"gate_id={gid!r} は既にある。PUT で更新すること。")
        gate["id"] = gid
        if gate.get("comp_key") is None:
            gate["comp_key"] = comp_key          # 引いた時点の行列を記録（§6）
        _validate_gate(state, gate)
        # ★記録フック（undo 用）。検証を通ってから、状態を変える直前に積む。
        deps.record_change(core_history.gate_label("create", gate, gid))
        state.gates[gid] = gate
        _invalidate(store, state, gid)

        sids = _target_samples(store, req.sample_ids)
        try:
            all_counts = _counts_for(store, state, sids, comp_key)
        except Exception:
            state.gates.pop(gid, None)           # 壊れたゲートを残さない
            deps.discard_change()                # 履歴にも残さない
            raise

    counts = {sid: all_counts[sid].get(gid) for sid in sids
              if all_counts[sid].get(gid) is not None}
    return deps.jsonable({
        "gate_id": gid,
        "gate": gate,
        "counts": counts,
        "tree_counts": all_counts,
        "comp_key": comp_key,
        "warnings": deps.comp_key_warnings(store, state, comp_key),
    })


@router.put("/batch", response_model=GateBatchResponse)
def update_gates(req: GateBatchUpdateRequest) -> Any:
    """複数ゲートを1操作として差し替える。

    ★**全部通るか、1枚も変わらないか**のどちらかにする。途中で失敗した状態を
      残すと、四分割ゲートが「排他でも網羅でもない4枚」になり、描いてある十字と
      数えている領域が食い違う（これを防ぐための API）。
    ★履歴は **1段だけ** 積む。1枚ずつ PUT すると4段積まれ、5段しかない undo が
      1回のドラッグでほぼ埋まっていた。
    ★ルーティング上、この関数は ``/{gate_id}`` より **前** に置くこと。
      後ろに置くと "batch" が gate_id として食われる。
    """
    store = deps.get_store()
    state = deps.get_state()
    comp_key = deps.resolve_comp_key(store, req.comp_key)

    if not req.gates:
        raise deps.bad_request("GATES_EMPTY", "gates が空。")

    with state.lock:
        prepared: list[tuple[str, dict[str, Any], dict[str, Any]]] = []
        seen: set[str] = set()
        # ★まず全部検証する。1枚でも通らなければ state に触らない。
        for spec in req.gates:
            gate = spec.model_dump()
            gid = gate.get("id")
            if not gid:
                raise deps.bad_request("GATE_ID_REQUIRED",
                                       "一括更新では各ゲートに id が要る。")
            gid = str(gid)
            if gid in seen:
                raise deps.bad_request("GATE_DUPLICATED",
                                       f"gate_id={gid!r} が2回出てくる。")
            seen.add(gid)
            if gid not in state.gates:
                raise deps.not_found("GATE_NOT_FOUND", f"gate_id={gid!r} は存在しない。",
                                     known=list(state.gates))
            if gate.get("comp_key") is None:
                gate["comp_key"] = comp_key
            _validate_gate(state, gate, replacing=gid)
            prepared.append((gid, gate, state.gates[gid]))

        label = req.label or core_history.gate_label(
            "update", prepared[0][1], prepared[0][0])
        if len(prepared) > 1:
            label += f" ほか{len(prepared) - 1}件"
        deps.record_change(label)

        for gid, gate, _old in prepared:
            state.gates[gid] = gate
            _invalidate(store, state, gid)       # 子孫のマスクも破棄される

        sids = _target_samples(store, req.sample_ids)
        try:
            all_counts = _counts_for(store, state, sids, comp_key)
        except Exception:
            for gid, _gate, old in prepared:     # 1枚残らず戻す
                state.gates[gid] = old
                _invalidate(store, state, gid)
            deps.discard_change()
            raise

    return deps.jsonable({
        "updated": [gid for gid, _g, _o in prepared],
        "gates": [g for _gid, g, _o in prepared],
        "counts": all_counts,
        "warnings": deps.comp_key_warnings(store, state, comp_key),
    })


@router.put("/{gate_id}", response_model=GateResponse)
def update_gate(gate_id: str, req: GateUpdateRequest) -> Any:
    store = deps.get_store()
    state = deps.get_state()
    comp_key = deps.resolve_comp_key(store, req.comp_key)

    with state.lock:
        if gate_id not in state.gates:
            raise deps.not_found("GATE_NOT_FOUND", f"gate_id={gate_id!r} は存在しない。",
                                 known=list(state.gates))
        old = state.gates[gate_id]
        gate = req.gate.model_dump()
        gate["id"] = gate_id
        if gate.get("comp_key") is None:
            gate["comp_key"] = comp_key
        _validate_gate(state, gate, replacing=gate_id)
        deps.record_change(core_history.gate_label("update", gate, gate_id))
        state.gates[gate_id] = gate
        _invalidate(store, state, gate_id)       # 子孫のマスクも破棄される

        sids = _target_samples(store, req.sample_ids)
        try:
            all_counts = _counts_for(store, state, sids, comp_key)
        except Exception:
            state.gates[gate_id] = old
            deps.discard_change()
            raise

    counts = {sid: all_counts[sid].get(gate_id) for sid in sids
              if all_counts[sid].get(gate_id) is not None}
    return deps.jsonable({
        "gate_id": gate_id,
        "gate": gate,
        "counts": counts,
        "tree_counts": all_counts,
        "comp_key": comp_key,
        "warnings": deps.comp_key_warnings(store, state, comp_key),
    })


@router.delete("/{gate_id}", response_model=GateDeleteResponse)
def delete_gate(gate_id: str, comp_key: str | None = None) -> Any:
    store = deps.get_store()
    state = deps.get_state()
    key = deps.resolve_comp_key(store, comp_key)
    with state.lock:
        if gate_id not in state.gates:
            raise deps.not_found("GATE_NOT_FOUND", f"gate_id={gate_id!r} は存在しない。",
                                 known=list(state.gates))
        doomed = [gate_id] + _descendants(state, gate_id)
        deps.record_change(core_history.gate_label(
            "delete", state.gates.get(gate_id), gate_id,
            n_descendants=len(doomed) - 1))
        _invalidate(store, state, gate_id)
        for gid in doomed:
            state.gates.pop(gid, None)
            for m in store.list():
                store.invalidate_masks(m.sample_id, gid)
        sids = [m.sample_id for m in store.list()]
        counts = _counts_for(store, state, sids, key) if state.gates else {}
    return deps.jsonable({"deleted": doomed, "counts": counts, "comp_key": key})


@router.post("/recompute", response_model=RecomputeResponse)
def recompute(req: RecomputeRequest) -> Any:
    store = deps.get_store()
    state = deps.get_state()
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    sids = _target_samples(store, req.sample_ids)

    if req.gate_ids:
        unknown = [g for g in req.gate_ids if g not in state.gates]
        if unknown:
            raise deps.bad_request("GATE_NOT_FOUND",
                                   f"存在しないゲート: {unknown}",
                                   known=list(state.gates))
        for gid in req.gate_ids:
            _invalidate(store, state, gid)
    else:
        for gid in list(state.gates):
            _invalidate(store, state, gid)

    counts = {sid: deps.gate_counts(store, state, sid, comp_key) for sid in sids}
    return deps.jsonable({
        "counts": counts,
        "comp_key": comp_key,
        "warnings": deps.comp_key_warnings(store, state, comp_key),
    })
