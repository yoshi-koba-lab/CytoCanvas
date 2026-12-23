"""/api/analysis/* — たくさんのチャネルをまとめて見る解析（UMAP と FlowSOM）。

計算（core/umap.py・core/flowsom.py）は裏で進め、その間もほかの操作はできる。終わったら
画面が ``apply`` を呼び、そこで初めて、列（core/derived.py）とゲートが書類に加わる（取り消しは1段）。

★計算に使う値は画面の軸の値（0〜1）。ただし、軸が対数か線形の蛍光は、0 以下の細胞が端に
  積み上がって近さが分からなくなるので、0 の近くだけ線形にした目盛（logicle）で計算する。
"""

from __future__ import annotations

import threading
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable

import numpy as np
from fastapi import APIRouter

from core import axes as core_axes
from core import derived as core_derived
from core import flowsom, transforms, umap

from . import deps
from .gates import _apply
from .models import AnalysisRequest, GateSpec

router = APIRouter(prefix="/api/analysis", tags=["analysis"])

#: 計算できる細胞の数（全サンプルの合計）。
FEWEST, MOST = 50, 200_000
MOST_CLUSTERS = 40
NEIGHBORS, MIN_DIST = 15, 0.3

#: クラスタの色（どの2色も見分けられるように、色の差がなるべく大きい順に選んだもの）。
COLORS = (
    "#2a78d6 #e5672f #2f9e5b #7b5cc4 #c99a00 #d6478f #16a3a3 #b8343a #8a5a2b #6aaef0 "
    "#8bbf3d #6b7785 #e797ff #e7a7a7 #872078 #386000 #58d7b7 #005887 #af80b7 #3840b7 "
    "#ff80b7 #9f87ff #808000 #975878 #b7bf87 #604880 #b78070 #007868 #b758c7 #ff9f58 "
    "#bfafe7 #00cfef #38df80 #879f70 #873048 #6830a7 #008000 #b77000 #7887cf #0080a7").split()
WHOLE_COLOR = "#4e5b6e"


class _Canceled(Exception):
    pass


@dataclass
class _Job:
    epoch: int                                # 計算を始めたときの書類
    gate_id: str | None
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    state: str = "running"                    # running / done / failed
    progress: float = 0.0
    error: str | None = None
    record: dict[str, Any] | None = None
    canceled: bool = False

    def step(self, lo: float, hi: float) -> Callable[[float], None]:
        """0〜1 の進み具合を、全体の lo〜hi に当てはめて記録するもの。"""
        def at(f: float) -> None:
            if self.canceled:
                raise _Canceled
            self.progress = lo + (hi - lo) * f
        return at

    def outline(self) -> dict[str, Any]:
        return {"id": self.id, "state": self.state, "progress": round(self.progress, 3),
                "error": self.error}


_JOB: _Job | None = None
_LOCK = threading.Lock()


def _current() -> _Job | None:
    """いまの書類のための計算。書類が替わっていれば、止めて忘れる。"""
    global _JOB
    with _LOCK:
        if _JOB is not None and _JOB.epoch != deps.get_state().epoch:
            _JOB.canceled, _JOB = True, None
        return _JOB


# ---------------------------------------------------------------------------
# 計算
# ---------------------------------------------------------------------------
@dataclass
class _Part:
    """1サンプルの、計算に使う細胞。"""
    sample_id: str
    data: str                                 # 測ったデータの MD5
    n_events: int
    cells: np.ndarray                         # この集団の細胞の番号
    chosen: np.ndarray                        # そのうち、地図を作るのに使うもの


def _axis(store: deps.EventStore, state: deps.SessionState, channel: str, parts: list[_Part],
          comp_key: str) -> dict[str, Any]:
    """計算に使う目盛（全サンプルで同じもの）。"""
    spec = state.displays.get(channel) or core_axes.pool(
        [store.meta(p.sample_id).axes.get(channel) for p in parts])
    ch = store.channel_meta(parts[0].sample_id, channel)
    if spec is None or not ch.is_log_scale or spec["type"] not in ("linear", "log"):
        return dict(spec or {"type": "linear", "T": ch.top or 1.0})
    v = np.concatenate([store.column(p.sample_id, channel, comp_key)[p.chosen] for p in parts])
    return core_axes.with_linear_zone("logicle", spec["T"], spec.get("M") or core_axes.DEFAULT_DECADES,
                                      v[v < 0])


def _values(store: deps.EventStore, sample_id: str, cells: np.ndarray, axes: dict[str, Any],
            comp_key: str) -> np.ndarray:
    out = np.empty((len(cells), len(axes)), dtype=np.float32)
    for j, col in enumerate(store.columns(sample_id, list(axes), comp_key)):
        v = np.asarray(col[cells], dtype=np.float64)
        out[:, j] = transforms.build_transform_for_data(list(axes.values())[j], v).transform(v)
    return np.clip(np.nan_to_num(out, nan=0.0), 0.0, 1.0)


def _run(job: _Job, store: deps.EventStore, parts: list[_Part], axes: dict[str, Any], comp_key: str,
         names: list[str], req: AnalysisRequest, about: dict[str, Any]) -> None:
    try:
        X = np.concatenate([_values(store, p.sample_id, p.chosen, axes, comp_key) for p in parts])
        columns: dict[str, dict[str, np.ndarray]] = {p.sample_id: {} for p in parts}
        channels: list[dict[str, Any]] = []
        share = 0.0 if req.clusters == 0 else 0.15 if req.umap else 1.0
        if req.clusters != 0:
            name = names[-1]
            codes = flowsom.train(X, job.step(0, share * 0.5))
            codes = codes[np.bincount(flowsom.nearest(X, codes), minlength=len(codes)) > 0]
            k = min(req.clusters or flowsom.natural_count(codes, MOST_CLUSTERS), len(codes))
            group = flowsom.merge(codes, k, req.seed)
            k = int(group.max()) + 1
            tick, found = job.step(share * 0.6, share), []
            for i, p in enumerate(parts):
                found.append(group[flowsom.nearest(
                    _values(store, p.sample_id, p.cells, axes, comp_key), codes)])
                tick((i + 1) / len(parts))
            # 番号は、細胞の多い順
            size = np.bincount(np.concatenate(found), minlength=k)
            rank = np.empty(k, dtype=np.int64)
            rank[np.argsort(-size, kind="stable")] = np.arange(1, k + 1)
            for p, g in zip(parts, found):
                columns[p.sample_id][name] = v = np.full(p.n_events, np.nan)
                v[p.cells] = rank[g]
            channels.append({"name": name, "kind": "cluster", "top": k + 1})
            about["flowsom"] = {"grid": flowsom.SIDE, "clusters": k, "auto": req.clusters is None}
        if req.umap:
            Y = umap.layout(X, NEIGHBORS, MIN_DIST, seed=req.seed, progress=job.step(share, 1))
            Y = (Y - (Y.max(axis=0) + Y.min(axis=0)) / 2) * (90 / max(float(np.ptp(Y, axis=0).max()), 1e-9)) + 50
            at = 0
            for p in parts:
                for j, name in enumerate(names[:2]):
                    columns[p.sample_id][name] = v = np.full(p.n_events, np.nan)
                    v[p.chosen] = Y[at:at + len(p.chosen), j]
                at += len(p.chosen)
            channels = [{"name": n, "kind": "umap", "top": 100} for n in names[:2]] + channels
            about["umap"] = {"neighbors": NEIGHBORS, "min_dist": MIN_DIST}
        job.record = core_derived.record(channels, columns, {p.sample_id: p.data for p in parts}, about)
        job.progress, job.state = 1.0, "done"
    except _Canceled:
        pass
    except Exception as exc:                  # noqa: BLE001 — 理由は画面に出す
        job.state, job.error = "failed", f"{type(exc).__name__}: {exc}"


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------
@router.get("")
def analysis() -> Any:
    """進み具合と、済んだ計算の一覧。"""
    job = _current()
    return deps.jsonable({"job": job.outline() if job else None,
                          "records": [core_derived.outline(r) for r in deps.get_state().derived]})


@router.post("/start")
def start(req: AnalysisRequest) -> Any:
    global _JOB
    store, state = deps.get_store(), deps.get_state()
    key = deps.resolve_comp_key(store, req.comp_key)
    if not req.umap and req.clusters == 0:
        raise deps.bad_request("NOTHING_TO_DO", "UMAP と FlowSOM の、どちらかを選んでください。")
    if req.clusters and not 2 <= req.clusters <= MOST_CLUSTERS:
        raise deps.bad_request("BAD_CLUSTERS", f"クラスタの数は 2〜{MOST_CLUSTERS} にしてください。")
    channels = list(dict.fromkeys(req.channels))
    if len(channels) < 2:
        raise deps.bad_request("TOO_FEW_CHANNELS", "チャネルを2つ以上選んでください。")
    parts: list[_Part] = []
    for sid in dict.fromkeys(req.sample_ids):
        meta = deps.require_sample(store, sid)
        n = meta.n_events
        for ch in channels:
            deps.require_channel(store, sid, ch)
        mask = deps.mask_for(store, state, sid, req.gate_id, key)
        cells = np.arange(n) if mask is None else np.flatnonzero(mask)
        chosen = store.subsample(sid, req.per_sample, req.seed, mask)
        if len(cells):
            parts.append(_Part(sid, meta.data_md5, n, cells, chosen))
    total = sum(len(p.chosen) for p in parts)
    if total < FEWEST:
        raise deps.bad_request("TOO_FEW_EVENTS", f"細胞が少なすぎます（{total} 個。{FEWEST} 個から）。")
    if total > MOST:
        raise deps.bad_request(
            "TOO_MANY_EVENTS", f"細胞が多すぎます（合計 {total:,} 個。{MOST:,} 個まで）。"
            "1サンプルあたりの数を減らしてください。")
    axes = {ch: _axis(store, state, ch, parts, key) for ch in channels}
    used = set(store.known_channels()) | core_derived.names_in(state.derived)
    names = core_derived.free_names(["UMAP1", "UMAP2", "FlowSOM"], used)
    gate = state.gates.get(req.gate_id or "")
    about = {"gate": gate.get("name") if gate else None, "channels": channels, "axes": axes,
             "per_sample": req.per_sample, "cells": total, "seed": req.seed}
    job = _Job(state.epoch, req.gate_id)
    with _LOCK:
        if _JOB is not None:
            _JOB.canceled = True              # 前の計算は、もう要らない
        _JOB = job
    threading.Thread(target=_run, args=(job, store, parts, axes, key, names, req, about),
                     name="analysis", daemon=True).start()
    return {"job": job.outline()}


@router.post("/cancel")
def cancel() -> Any:
    global _JOB
    with _LOCK:
        if _JOB is not None:
            _JOB.canceled, _JOB = True, None
    return {"ok": True}


@router.post("/apply")
def apply() -> Any:
    """済んだ計算の列と、クラスタごとのゲートを加える。"""
    global _JOB
    job = _current()
    if job is None or job.record is None:
        raise deps.not_found("NO_ANALYSIS", "済んだ計算がありません。")
    store, state = deps.get_store(), deps.get_state()
    record = job.record
    with state.lock:
        for sid in set(record["columns"]) - {m.sample_id for m in store.list()}:
            record = next(iter(core_derived.without_sample([record], sid)), None)
            if record is None:
                raise deps.not_found("SAMPLE_NOT_FOUND", "計算したサンプルが閉じられています。")
        parent = job.gate_id if job.gate_id in state.gates else None
        gates = _gates_of(record, state.gates, parent)
        before = state.derived
        deps.record_change("・".join(_titles(record)))
        try:
            state.set_derived(store, [*before, record])
            counts = _apply(create=[g for made in gates.values() for g in made], record=False).counts
        except Exception:
            state.set_derived(store, before)
            deps.discard_change()
            raise
    with _LOCK:
        _JOB = None
    return deps.jsonable({"record": core_derived.outline(record), "counts": counts,
                          "gates": {kind: made[0].id for kind, made in gates.items()}})


@router.delete("/{record_id}")
def remove(record_id: str) -> Any:
    """計算した列を、それを軸にしたゲートごと消す。"""
    store, state = deps.get_store(), deps.get_state()
    with state.lock:
        record = next((r for r in state.derived if r["id"] == record_id), None)
        if record is None:
            raise deps.not_found("ANALYSIS_NOT_FOUND", "この計算は、もうありません。")
        names = core_derived.names_in([record])
        doomed = [gid for gid, g in state.gates.items() if names & set(g.get("channels") or [])]
        deps.record_change("・".join(_titles(record)) + "を削除")
        deleted = _apply(remove=doomed, record=False).deleted if doomed else []
        state.set_derived(store, [r for r in state.derived if r["id"] != record_id])
    return {"ok": True, "deleted": deleted}


def _titles(record: dict[str, Any]) -> list[str]:
    kinds = {c["kind"] for c in record["channels"]}
    return [t for k, t in (("umap", "UMAP"), ("cluster", "FlowSOM")) if k in kinds]


def _gates_of(record: dict[str, Any], gates: dict[str, Any], parent: str | None) -> dict[str, list[GateSpec]]:
    """計算の結果を使うための集団（kind → ゲート）。

    UMAP は、地図に載せた細胞。★図の中で囲んだ集団の割合は、これに対するものになる
    （地図に載せるのは一部の細胞なので、元の集団に対する割合には意味が無い）。
    FlowSOM は、全部のクラスタをまとめた1つと、その中の1つずつ。
    """
    free = (g for g in (f"g{i}" for i in range(1, len(gates) + MOST_CLUSTERS + 4)) if g not in gates)

    def one(name: str, channel: str, lo: float, hi: float, under: str | None, color: str) -> GateSpec:
        return GateSpec(id=next(free), name=name, type="range", channels=[channel], parent=under,
                        color=color, lo=lo, hi=hi)

    out: dict[str, list[GateSpec]] = {}
    for ch in record["channels"]:
        name, top = ch["name"], ch["top"]
        if ch["kind"] == "umap" and "umap" not in out:
            out["umap"] = [one(name.replace("UMAP1", "UMAP", 1), name, 0, top, parent, WHOLE_COLOR)]
        elif ch["kind"] == "cluster":
            whole = one(name, name, 0.5, top - 0.5, parent, WHOLE_COLOR)
            out["cluster"] = [whole, *(one(f"C{k}", name, k - 0.5, k + 0.5, whole.id, COLORS[k - 1])
                                       for k in range(1, int(top)))]
    return out
