"""/api/groups — サンプルのグループと、グループごとの補正。

- 1つのサンプルが入るグループは1つまで。グループに入れないままでもよい。
- グループは補正を「共通のものを使う」か「自分のものを持つ」かを選べる。
- 蛍光の列の組（パネル）が違うサンプルを一緒に開いたときは、組ごとに自動で分ける
  （1つの補正行列は、列のそろったサンプルにしか掛けられないため）。
"""

from __future__ import annotations

import copy
import os
from typing import Any, Iterable

from fastapi import APIRouter

from core import gating as core_gating

from . import deps
from .models import GroupsRequest, GroupsResponse

router = APIRouter(prefix="/api/groups", tags=["groups"])


def payload(store: deps.EventStore, state: deps.SessionState) -> dict[str, Any]:
    """画面に渡す、グループと「どのサンプルに何が掛かっているか」。"""
    with state.lock:
        groups = [{"id": g.id, "name": g.name, "samples": list(g.samples),
                   "own_comp": g.comp is not None,
                   "comp_key": g.comp.comp_key if g.comp is not None else None,
                   "panel": g.panel}
                  for g in state.groups]
    return {"groups": groups, "comp_key": store.comp_key, "common_key": store.common_key,
            "applied": {m.sample_id: store.key_for(m.sample_id) for m in store.list()}}


def scope_samples(store: deps.EventStore, state: deps.SessionState,
                  group_id: str | None) -> list[Any]:
    """その補正（グループのもの、None なら共通）を使うサンプル。"""
    if group_id is not None:
        members = set(state.group(group_id).samples)
        return [m for m in store.list() if m.sample_id in members]
    with state.lock:
        own = {sid for g in state.groups if g.comp is not None for sid in g.samples}
    return [m for m in store.list() if m.sample_id not in own]


# ---------------------------------------------------------------------------
# パネルの違いで自動的に分ける
# ---------------------------------------------------------------------------
def _panel_of(meta: Any) -> tuple[str, ...]:
    return tuple(sorted(meta.main_fluor_names))


def _panel_name(meta: Any) -> str:
    names = [c.base for c in meta.channels if c.is_fluor and c.main]
    return f"{len(names)}色 " + " ".join(names[:3]) + ("…" if len(names) > 3 else "")


def _unique(name: str, used: Iterable[str]) -> str:
    used = set(used)
    out, k = name, 2
    while out in used:
        out, k = f"{name} ({k})", k + 1
    return out


def _next_id(state: deps.SessionState) -> str:
    used = {g.id for g in state.groups}
    k = 1
    while f"grp{k}" in used:
        k += 1
    return f"grp{k}"


def assign_panels(store: deps.EventStore, state: deps.SessionState,
                  new_ids: list[str]) -> bool:
    """開いたばかりのサンプルを、必要ならパネルごとのグループに入れる。

    全部が同じパネルなら何もしない。人が作ったグループには勝手に入れない。
    """
    with state.lock:
        metas = {m.sample_id: m for m in store.list()}
        panels = {sid: _panel_of(m) for sid, m in metas.items() if m.main_fluor_names}
        fresh = [sid for sid in new_ids if sid in panels and state.group_of(sid) is None]
        if not fresh or len(set(panels.values())) < 2:
            return False
        auto = {tuple(g.panel): g for g in state.groups if g.panel}
        # 自動で分けたグループがまだ無ければ、前から開いているサンプルも分ける
        todo = fresh if auto else [sid for sid in panels if state.group_of(sid) is None]
        manual = {panels[sid] for g in state.groups if not g.panel
                  for sid in g.samples if sid in panels}

        # パネルとフォルダが1対1なら、フォルダの名前の方が分かりやすい
        folders: dict[tuple[str, ...], set[str]] = {}
        for sid in todo:
            folders.setdefault(panels[sid], set()).add(os.path.dirname(metas[sid].path))
        single = [next(iter(f)) for f in folders.values() if len(f) == 1]
        by_folder = len(single) == len(folders) == len(set(single)) and len(single) > 1

        common = set(state.comp.channels) if state.comp.matrix is not None else None
        changed = False
        for sid in todo:
            panel = panels[sid]
            g = auto.get(panel)
            if g is None:
                if panel in manual:
                    continue                      # 人が分けている組。未分類のまま置く
                name = os.path.basename(next(iter(folders[panel]))) if by_folder \
                    else _panel_name(metas[sid])
                # 共通の補正は、最初のパネル（行列があるなら、その列を持つ組）が使う
                uses_common = (not auto if common is None else common <= set(
                    metas[sid].channel_names))
                g = deps.Group(
                    id=_next_id(state), name=_unique(name, (x.name for x in state.groups)),
                    comp=None if uses_common else deps.CompState(), panel=list(panel))
                state.groups.append(g)
                auto[panel] = g
            g.samples.append(sid)
            changed = True
    state.apply_groups(store)
    return changed


def _set_groups(state: deps.SessionState, groups: list[deps.Group]) -> None:
    """グループを差し替える。無くなるグループだけのゲートは、そのメンバーのものに書き直す。"""
    kept = {g.id for g in groups}
    for old in state.groups:
        if old.id not in kept:
            state.gates = {gid: core_gating.split_group(x, old.id, old.samples)
                           if core_gating.depends_on_group(x) else x
                           for gid, x in state.gates.items()}
    state.groups = groups


def forget_sample(store: deps.EventStore, state: deps.SessionState, sample_id: str) -> None:
    """閉じたサンプルを、グループと補正の対照から外す。自動で作った空のグループは消す。"""
    with state.lock:
        for g in state.groups:
            if sample_id in g.samples:
                g.samples.remove(sample_id)
        for comp in [state.comp, *(g.comp for g in state.groups if g.comp is not None)]:
            # ★残すと「未定義のサンプル」になり、保存がスキーマ違反で止まる
            comp.roles.pop(sample_id, None)
        state.gates = {g["id"]: g for g in core_gating.of_open_samples(
            state.gates.values(), [m.sample_id for m in store.list()])}
        state.forget_derived(sample_id)
        _set_groups(state, [g for g in state.groups if g.samples or not g.panel])
    state.apply_groups(store)


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------
@router.get("", response_model=GroupsResponse)
def get_groups() -> Any:
    return deps.jsonable(payload(deps.get_store(), deps.get_state()))


@router.put("", response_model=GroupsResponse)
def put_groups(req: GroupsRequest) -> Any:
    """グループを丸ごと差し替える（作る・名前・並び・所属・補正を分ける、の全部）。

    ``own_comp`` を真にしたグループは、それまで掛かっていた補正の写しから始める
    （分けた瞬間に絵が変わらない）。
    """
    store = deps.get_store()
    state = deps.get_state()
    seen: set[str] = set()
    for g in req.groups:
        for sid in g.samples:
            deps.require_sample(store, sid)
            if sid in seen:
                raise deps.bad_request("SAMPLE_IN_TWO_GROUPS",
                                       f"{sid} が2つのグループに入っている。")
            seen.add(sid)
        if not g.name.strip():
            raise deps.bad_request("EMPTY_NAME", "グループの名前が空。")

    with state.lock:
        old = {g.id: g for g in state.groups}
        for g in req.groups:
            if g.id is not None and g.id not in old:
                state.group(g.id)                   # 404
        deps.record_change(req.label or "グループの変更")
        groups: list[deps.Group] = []
        for spec in req.groups:
            cur = old.get(spec.id) if spec.id else None
            if not spec.own_comp:
                comp = None
            elif cur is not None and cur.comp is not None:
                comp = cur.comp
            else:
                src = state.comp_of(spec.samples[0]) if spec.samples else state.comp
                comp = copy.deepcopy(src)
            groups.append(deps.Group(
                id=spec.id or "", name=spec.name.strip(), samples=list(spec.samples),
                comp=comp, panel=cur.panel if cur is not None else None))
        used = {g.id for g in groups if g.id}
        for g in groups:
            if not g.id:
                k = 1
                while f"grp{k}" in used:
                    k += 1
                g.id = f"grp{k}"
                used.add(g.id)
        _set_groups(state, groups)
        state.apply_groups(store)
    return deps.jsonable(payload(store, state))
