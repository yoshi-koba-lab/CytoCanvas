"""/api/gates/* — ゲートの CRUD と再計算。

★ゲート頂点は analysis space（補正済み・表示変換前）。表示変換を変えても
  ゲートは動かない。補正行列を変えると正当に動くので、引いた時点の
  comp_key を記録して COMP_KEY_MISMATCH 警告に使う。
"""

from __future__ import annotations

from typing import Any, Sequence

from fastapi import APIRouter

from core import gating as core_gating
from core import history as core_history
from . import deps
from .models import (GateBatchRequest, GateBatchResponse, GateCreateRequest,
                     GateDeleteResponse, GateListResponse, GateResponse, GateSpec,
                     GateUpdateRequest, RecomputeRequest, RecomputeResponse)

router = APIRouter(prefix="/api/gates", tags=["gates"])


def _target_samples(store: deps.EventStore, sample_ids: list[str] | None) -> list[str]:
    if sample_ids:
        for sid in sample_ids:
            deps.require_sample(store, sid)
        return list(sample_ids)
    return [m.sample_id for m in store.list()]


def _next_gate_id(gates: dict[str, dict[str, Any]]) -> str:
    i = 1
    while f"g{i}" in gates:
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


def _validate_gate(store: deps.EventStore, gates: dict[str, dict[str, Any]],
                   gate: dict[str, Any], old: dict[str, Any] | None = None) -> None:
    """種別・軸・親参照・循環をチェックする。``gates`` は、この変更を済ませた後のゲート全部。"""
    try:
        gate["type"] = core_gating.normalize_gate_type(gate)   # 'Polygon' → 'polygon'
    except ValueError as exc:
        raise deps.bad_request("BAD_GATE_TYPE", str(exc))

    # 軸を持つサンプルが1本も無ければ、名前の間違い。一部に無いだけなら、そこには当てない。
    # （閉じたサンプルのゲートの名前は変えられるように、軸を変えたときだけ見る）
    samples = store.list()
    if samples and (old is None or old.get("channels") != gate.get("channels")) and all(
            core_gating.missing_channels(gate, m.channel_names) for m in samples):
        raise deps.bad_request(
            "UNKNOWN_CHANNEL",
            f"{'・'.join(map(str, gate.get('channels') or []))} を持つサンプルが開かれていません。")

    if gate["type"] == "events":
        _check_events(store, gate)

    groups = {g.id for g in deps.get_state().groups}
    known = {m.sample_id for m in samples} | {core_gating.GROUP_PREFIX + g for g in groups}
    for key, shape in (gate.get("variants") or {}).items():
        if key not in known:
            raise deps.bad_request("UNKNOWN_VARIANT", f"{key!r} というサンプル・グループは無い。")
        extra = sorted(set(shape) - set(core_gating.SHAPE_KEYS))
        if extra:
            raise deps.bad_request("BAD_VARIANT", f"サンプルごとに変えられない項目: {extra}")
    if gate.get("only_group") and gate["only_group"] not in groups:
        raise deps.bad_request("GROUP_NOT_FOUND",
                               f"グループ {gate['only_group']!r} は存在しない。")

    parent = gate.get("parent")
    if parent and parent not in gates:
        raise deps.bad_request("UNKNOWN_PARENT",
                               f"parent={parent!r} というゲートは存在しない。",
                               known=list(gates))
    if parent and parent == gate.get("id"):
        raise deps.bad_request("GATE_CYCLE", "自分自身を親にはできない。")
    try:
        core_gating.resolve_tree(list(gates.values()))
    except ValueError as exc:
        raise deps.bad_request("GATE_CYCLE", f"ゲート木が解決できない: {exc}")


#: 1つの集団に、1個ずつ選んで入れられる細胞の数（履歴と自動保存に、番号がそのまま入る）。
MAX_CHOSEN = 100_000


def _check_events(store: deps.EventStore, gate: dict[str, Any]) -> None:
    """1個ずつ選んだ細胞の集団。番号は1つのサンプルの中でしか意味を持たない。"""
    applies = gate.get("applies_to")
    if not isinstance(applies, list) or len(applies) > 1:
        raise deps.bad_request("EVENTS_OF_ONE_SAMPLE", "選んだ細胞の集団は、1つのサンプルのものです。")
    try:
        events = sorted({int(e) for e in gate.get("events") or ()})
    except (TypeError, ValueError):
        raise deps.bad_request("BAD_EVENTS", "イベント番号が読めません。")
    top = store.meta(applies[0]).n_events if applies and store.has(applies[0]) else None
    if not events or events[0] < 0 or (top is not None and events[-1] >= top):
        raise deps.bad_request("BAD_EVENTS", "選んだ細胞が無いか、番号がサンプルの範囲を超えています。")
    if len(events) > MAX_CHOSEN:
        raise deps.bad_request("TOO_MANY_EVENTS",
                               f"1個ずつ選んで集団にできるのは、{MAX_CHOSEN:,} 個までです。")
    gate["events"], gate["channels"] = events, []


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


class _Applied:
    """:func:`_apply` の結果。"""

    def __init__(self, created: list[str], updated: list[str], deleted: list[str],
                 gates: dict[str, dict[str, Any]], counts: dict[str, dict[str, Any]],
                 comp_key: str, warnings: list[dict[str, Any]]) -> None:
        self.created, self.updated, self.deleted = created, updated, deleted
        self.gates, self.counts = gates, counts
        self.comp_key, self.warnings = comp_key, warnings

    def one(self, gid: str) -> dict[str, Any]:
        """1枚だけ作った・変えたときの返事。"""
        return deps.jsonable({
            "gate_id": gid,
            "gate": self.gates[gid],
            "counts": {sid: c[gid] for sid, c in self.counts.items() if c.get(gid) is not None},
            "tree_counts": self.counts,
            "comp_key": self.comp_key,
            "warnings": self.warnings,
        })


def _apply(*, create: Sequence[GateSpec] = (), update: Sequence[GateSpec] = (),
           remove: Sequence[str] = (), label: str | None = None,
           comp_key: str | None = None, sample_ids: list[str] | None = None,
           record: bool = True) -> _Applied:
    """ゲートの作成・変更・削除を、**1つの操作**として行う。

    全部通るか、1枚も変わらないか。履歴に積むのは1段（十字の4枚を1枚ずつ送ると、
    5段しかない undo がほぼ埋まり、1回戻しただけでは四分割が排他でも網羅でもなくなる）。
    ``record=False`` は、呼ぶ側がもう積んでいるとき。
    """
    store = deps.get_store()
    state = deps.get_state()
    key = deps.resolve_comp_key(store, comp_key)

    with state.lock:
        before = dict(state.gates)
        after = dict(before)

        doomed: list[str] = []
        for gid in map(str, remove):
            if gid not in before:
                raise deps.not_found("GATE_NOT_FOUND", f"gate_id={gid!r} は存在しない。",
                                     known=list(before))
            doomed += [g for g in [gid, *_descendants(state, gid)] if g not in doomed]
        for gid in doomed:
            del after[gid]

        changed: list[dict[str, Any]] = []
        seen: set[str] = set()

        def put(spec: GateSpec, gid: str) -> None:
            if gid in seen:
                raise deps.bad_request("GATE_DUPLICATED", f"gate_id={gid!r} が2回出てくる。")
            seen.add(gid)
            gate = {**spec.model_dump(), "id": gid}
            for k in ("only_group", "variants"):          # 違いの無いゲートには付けない
                if not gate[k]:
                    del gate[k]
            if gate.get("comp_key") is None:
                gate["comp_key"] = store.common_of(key)   # 引いた時点の行列を記録
            after[gid] = gate
            changed.append(gate)

        for spec in update:
            gid = str(spec.id or "")
            if not gid:
                raise deps.bad_request("GATE_ID_REQUIRED", "変更するゲートには id が要る。")
            if gid not in after and gid not in seen:
                raise deps.not_found("GATE_NOT_FOUND", f"gate_id={gid!r} は存在しない。",
                                     known=list(after))
            put(spec, gid)
        for spec in create:
            gid = str(spec.id or "") or _next_gate_id(after)
            if gid in after and gid not in seen:
                raise deps.bad_request("GATE_EXISTS",
                                       f"gate_id={gid!r} は既にある。PUT で更新すること。")
            put(spec, gid)
        for gate in changed:
            _validate_gate(store, after, gate, before.get(gate["id"]))

        # 記録フック（undo 用）。検証を通ってから、状態を変える直前に積む。
        if record:
            deps.record_change(label or _label_of(before, changed, doomed, len(remove)))

        def become(gates: dict[str, dict[str, Any]]) -> None:
            state.gates = gates                      # 差し替えは一度で（途中の空を読ませない）
            for gid in [*doomed, *(g["id"] for g in changed)]:
                _invalidate(store, state, gid)       # 子孫のマスクも破棄される

        for gid in doomed:                           # 親子表から消える前に、子孫の分も捨てる
            _invalidate(store, state, gid)
        become(after)
        sids = _target_samples(store, sample_ids)
        try:
            counts = _counts_for(store, state, sids, key) if after else {}
        except Exception:
            become(before)                           # 数えられないゲートを残さない
            if record:
                deps.discard_change()                # 履歴にも残さない
            raise
        return _Applied(
            created=[g["id"] for g in changed if g["id"] not in before],
            updated=[g["id"] for g in changed if g["id"] in before],
            deleted=doomed, gates={g["id"]: g for g in changed}, counts=counts,
            comp_key=key, warnings=deps.comp_key_warnings(store, state, key))


def _label_of(before: dict[str, dict[str, Any]], changed: list[dict[str, Any]],
              doomed: list[str], n_removed: int) -> str:
    """履歴に出す名前。"""
    if changed:
        gate = changed[0]
        text = core_history.gate_label(
            "update" if gate["id"] in before else "create", gate, gate["id"])
        more = len(changed) - 1 + len(doomed)
        return text + (f" ほか{more}件" if more else "")
    return core_history.gate_label("delete", before.get(doomed[0]), doomed[0],
                                   n_descendants=len(doomed) - n_removed) + (
        f" ほか{n_removed - 1}件" if n_removed > 1 else "")


@router.post("", response_model=GateResponse)
def create_gate(req: GateCreateRequest) -> Any:
    done = _apply(create=[req.gate], comp_key=req.comp_key, sample_ids=req.sample_ids)
    return done.one(done.created[0])


# ルーティング上、``/{gate_id}`` より前に置く（後ろだと "batch" が gate_id として食われる）。
@router.put("/batch", response_model=GateBatchResponse)
def update_gates(req: GateBatchRequest) -> Any:
    """複数のゲートの作成・変更・削除を、1つの操作として行う。"""
    if not (req.gates or req.create or req.remove):
        raise deps.bad_request("GATES_EMPTY", "gates / create / remove が空。")
    done = _apply(create=req.create, update=req.gates, remove=req.remove, label=req.label,
                  comp_key=req.comp_key, sample_ids=req.sample_ids)
    return deps.jsonable({
        "created": done.created,
        "updated": done.updated,
        "deleted": done.deleted,
        "gates": list(done.gates.values()),
        "counts": done.counts,
        "warnings": done.warnings,
    })


@router.put("/{gate_id}", response_model=GateResponse)
def update_gate(gate_id: str, req: GateUpdateRequest) -> Any:
    done = _apply(update=[req.gate.model_copy(update={"id": gate_id})],
                  comp_key=req.comp_key, sample_ids=req.sample_ids)
    return done.one(gate_id)


@router.delete("/{gate_id}", response_model=GateDeleteResponse)
def delete_gate(gate_id: str, comp_key: str | None = None) -> Any:
    done = _apply(remove=[gate_id], comp_key=comp_key)
    return deps.jsonable({"deleted": done.deleted, "counts": done.counts,
                          "comp_key": done.comp_key})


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
