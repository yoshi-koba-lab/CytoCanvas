"""シングルトンの注入とセッション状態。

- `EventStore` はプロセス内シングルトン（`core.store.get_store()`）。
- 補正の実装は `core.comp.compensate` に一本化する（store 側の申し送り）。
- ゲート木・補正メタ・表示変換の既定値など「UI が編集する状態」は
  `SessionState` が持つ。ワークスペース JSONと同じ形に落とせるようにしておく。

★このモジュールに数値計算を書かない。core への委譲と、エラーを
  「原因が分かる HTTP エラー」に翻訳することだけを担当する。
"""

from __future__ import annotations

import math
import threading
from dataclasses import dataclass, field
from typing import Any, Iterable, Sequence

import numpy as np
from fastapi import HTTPException

from core import comp as core_comp
from core import gating as core_gating
from core import derived as core_derived
from core import history as core_history
from core import transforms as core_transforms
from core.store import EventStore, RAW_KEY, get_store, set_compensate_fn

# 補正の数式を core/comp.py の1本に寄せる（store 内蔵の実装と結果はビット一致）。
set_compensate_fn(core_comp.compensate)


# ---------------------------------------------------------------------------
# エラー
# ---------------------------------------------------------------------------
class ApiError(HTTPException):
    """原因が分かる形で返す HTTP エラー。

    detail は必ず ``{"code", "message", ...}`` の dict にする。
    握りつぶさない・スタックだけ出して 500 にしない、が方針（タスク要件）。
    """

    def __init__(self, status_code: int, code: str, message: str, **extra: Any) -> None:
        detail: dict[str, Any] = {"code": code, "message": message}
        detail.update({k: jsonable(v) for k, v in extra.items()})
        super().__init__(status_code=status_code, detail=detail)


def bad_request(code: str, message: str, **extra: Any) -> ApiError:
    return ApiError(400, code, message, **extra)


def not_found(code: str, message: str, **extra: Any) -> ApiError:
    return ApiError(404, code, message, **extra)


def conflict(code: str, message: str, **extra: Any) -> ApiError:
    """相手が想定している状態と食い違っている（読み直してやり直す）。"""
    return ApiError(409, code, message, **extra)


# ---------------------------------------------------------------------------
# JSON 化（numpy スカラ・NaN/Inf をそのまま返すと JSON が壊れる）
# ---------------------------------------------------------------------------
def jsonable(obj: Any) -> Any:
    """numpy / NaN / Inf を含む構造を JSON 安全な Python 型に落とす。

    - `np.float32` などは Python の float/int に
    - NaN / ±Inf は None（JSON に NaN リテラルを出さない）
    - ndarray は list
    """
    if obj is None or isinstance(obj, (str, bool)):
        return obj
    if isinstance(obj, dict):
        return {str(k): jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set)):
        return [jsonable(v) for v in obj]
    if isinstance(obj, np.ndarray):
        return jsonable(obj.tolist())
    if isinstance(obj, np.generic):
        return jsonable(obj.item())
    if isinstance(obj, float):
        return None if (math.isnan(obj) or math.isinf(obj)) else obj
    if isinstance(obj, int):
        return int(obj)
    if isinstance(obj, bytes):
        import base64

        return base64.b64encode(obj).decode("ascii")
    return str(obj)


# ---------------------------------------------------------------------------
# セッション状態
# ---------------------------------------------------------------------------
#: 未染色のサンプルの役割（``CompState.roles``）
UNSTAINED = "unstained"


@dataclass
class CompState:
    """現在の補正の「メタ情報」。行列そのものは EventStore が持つ。"""

    comp_key: str = RAW_KEY
    channels: list[str] = field(default_factory=list)
    matrix: list[list[float]] | None = None
    source: str = "none"          # file_spillover | measured | merged | manual | none
    notes: str = ""
    provenance: list[list[str]] | None = None
    qc: dict[str, Any] | None = None
    #: 対照としての役割 {sample_id: 測る検出器の名前 | "unstained" | ""（使わない）}
    roles: dict[str, str] = field(default_factory=dict)
    estimate_params: dict[str, Any] | None = None

    @property
    def controls(self) -> dict[str, str]:
        """{検出器: sample_id}（書類の古い形。同じ色が何本もあれば最初の1本）。"""
        out: dict[str, str] = {}
        for sid, role in self.roles.items():
            if role and role != UNSTAINED:
                out.setdefault(role, sid)
        return out

    @property
    def unstained(self) -> str | None:
        return next((sid for sid, role in self.roles.items() if role == UNSTAINED), None)

    def to_workspace(self) -> dict[str, Any]:
        """compensation ブロック。"""
        return {
            "source": self.source,
            "channels": list(self.channels),
            "matrix": self.matrix,
            "orientation": "row=source,col=detector",
            "provenance": self.provenance,
            "roles": dict(self.roles),
            "controls": self.controls,
            "unstained": self.unstained,
            "estimate_params": self.estimate_params,
            "qc": self.qc,
            "notes": self.notes,
        }


    @classmethod
    def from_workspace(cls, d: dict[str, Any] | None) -> "CompState":
        """保存した compensation ブロックから戻す。行列が無ければ無補正。"""
        d = d or {}
        names, matrix = list(d.get("channels") or []), d.get("matrix")
        if matrix is None or not names:
            return cls(notes=d.get("notes") or "")
        S = np.asarray(matrix, dtype=np.float64)
        prov = d.get("provenance")
        if prov and d.get("undecided"):
            prov = [list(row) for row in prov]
            for i, j in d["undecided"]:
                prov[i][j] = "default"
        roles = d.get("roles")
        if roles is None:                   # 古い書類
            roles = {sid: ch for ch, sid in (d.get("controls") or {}).items() if sid}
            if d.get("unstained"):
                roles[d["unstained"]] = UNSTAINED
        return cls(
            channels=names, matrix=S.tolist(),
            source=d.get("source") or "manual", notes=d.get("notes") or "",
            provenance=prov,
            qc=jsonable(d.get("qc") or core_comp.validate_matrix(S, names)),
            roles={str(k): str(v) for k, v in roles.items()},
            estimate_params=d.get("estimate_params"))


@dataclass
class Group:
    """サンプルのまとまり。補正を、共通のものと分けて持てる。"""

    id: str
    name: str
    samples: list[str] = field(default_factory=list)
    #: このグループだけの補正。None なら共通の補正を使う
    comp: CompState | None = None
    #: 蛍光の列の組が違うので自動で分けたグループの、その列の組
    panel: list[str] | None = None

    def to_workspace(self) -> dict[str, Any]:
        return {"id": self.id, "name": self.name, "samples": list(self.samples),
                "panel": self.panel,
                "compensation": self.comp.to_workspace() if self.comp else None}

    @classmethod
    def from_workspace(cls, d: dict[str, Any]) -> "Group":
        comp = d.get("compensation")
        return cls(id=str(d["id"]), name=str(d.get("name") or ""),
                   samples=[str(s) for s in d.get("samples") or []],
                   comp=CompState.from_workspace(comp) if isinstance(comp, dict) else None,
                   panel=list(d["panel"]) if d.get("panel") else None)


@dataclass
class SessionState:
    """UI が編集する状態。ワークスペース JSONに落とせる形で持つ。"""

    name: str = "untitled"
    gates: dict[str, dict[str, Any]] = field(default_factory=dict)  # 挿入順を保つ
    displays: dict[str, dict[str, Any]] = field(default_factory=dict)  # {ch: display spec}
    # ★チャネルのターゲット名（マーカー名）は EventStore が持つ。
    #   セッション既定 + サンプル別上書きの2段が要るので dict 1枚では足りない
    #   （store.channel_targets / set_channel_targets / channel_label）。
    markers: dict[str, str] = field(default_factory=dict)   # 未使用（互換のため残置）
    roles: dict[str, dict[str, Any]] = field(default_factory=dict)    # {sample_id: {...}}
    #: 共通の補正（グループが自分の補正を持つサンプルには使わない）
    comp: CompState = field(default_factory=CompState)
    groups: list[Group] = field(default_factory=list)
    #: 計算で作った列の記録（core/derived.py）
    derived: list[dict[str, Any]] = field(default_factory=list)
    #: いま使っていなくても、「戻す・進む」で戻り得るものまで {id: 記録}
    derived_known: dict[str, dict[str, Any]] = field(default_factory=dict)
    layouts: list[dict[str, Any]] = field(default_factory=list)
    #: 軸の固定範囲 {$PnN: [lo, hi]}（display space）。channels[].range に載る。
    ranges: dict[str, list[float]] = field(default_factory=dict)
    ui: dict[str, Any] = field(default_factory=dict)
    workspace_path: str | None = None
    #: そのワークシートに FCS を埋め込んでいるか（上書き保存で同じ形にする）。
    workspace_embed: bool | None = None
    created: str | None = None
    #: 書類が替わるたびに増える（前の書類のために進めていた計算を、見分ける）
    epoch: int = 0
    lock: threading.RLock = field(default_factory=threading.RLock)

    # ---- ゲート -------------------------------------------------------
    #
    # ★スナップショットは必ず lock の中で取る。ゲートの再計算は数百ms かかる
    #   ことがあり、その間に DELETE /api/gates/{id} が別スレッドから通る。
    #   ロック無しで dict を走査すると "dictionary changed size during
    #   iteration" で 500 になる。
    def gate_list(self) -> list[dict[str, Any]]:
        with self.lock:
            return list(self.gates.values())

    def gates_for(self, sample_id: str) -> list[dict[str, Any]]:
        """そのサンプルに使う形にしたゲート（グループ・サンプルごとの違いを反映）。"""
        with self.lock:
            g = self.group_of(sample_id)
            return [core_gating.for_sample(x, sample_id, g.id if g else None)
                    for x in self.gates.values()]

    def parents(self) -> dict[str, str]:
        with self.lock:
            return {
                gid: str(g["parent"])
                for gid, g in self.gates.items()
                if g.get("parent")
            }

    # ---- グループ -----------------------------------------------------
    def group_of(self, sample_id: str) -> Group | None:
        with self.lock:
            return next((g for g in self.groups if sample_id in g.samples), None)

    def group(self, group_id: str) -> Group:
        with self.lock:
            for g in self.groups:
                if g.id == group_id:
                    return g
        raise not_found("GROUP_NOT_FOUND", f"グループ {group_id!r} は存在しない。",
                        known=[g.id for g in self.groups])

    def comp_of(self, sample_id: str) -> CompState:
        """そのサンプルに使う補正（グループのもの、無ければ共通）。"""
        g = self.group_of(sample_id)
        return g.comp if g is not None and g.comp is not None else self.comp

    def load_groups(self, docs: Iterable[dict[str, Any]]) -> None:
        with self.lock:
            self.groups = [Group.from_workspace(d) for d in docs]

    def apply_groups(self, store: EventStore) -> str:
        """グループごとの補正を store に渡す。新しい comp_key を返す。"""
        own: dict[str, str] = {}
        with self.lock:
            for g in self.groups:
                if g.comp is None:
                    continue
                g.comp.comp_key = store.add_matrix(g.comp.matrix, g.comp.channels)
                own.update((sid, g.comp.comp_key) for sid in g.samples)
            # 所属が変わると、グループごとの違いを持つゲートの中身が変わる
            stale = [gid for gid, x in self.gates.items() if core_gating.depends_on_group(x)]
            if stale:
                sync_gate_parents(store, self)
                for m in store.list():
                    for gid in stale:
                        store.invalidate_masks(m.sample_id, gid)
        return store.set_own_compensation(own)

    # ---- 計算で作った列 -------------------------------------------------
    def set_derived(self, store: EventStore, records: Iterable[dict[str, Any]]) -> bool:
        """記録を差し替えて、開いているサンプルの列に反映する。列が変わったら True。"""
        with self.lock:
            self.derived = list(records)
            self.derived_known.update({r["id"]: r for r in self.derived})
            return core_derived.attach(store, self.derived)

    def forget_derived(self, sample_id: str) -> None:
        """閉じたサンプルの列を忘れる。"""
        with self.lock:
            kept = core_derived.without_sample(self.derived_known.values(), sample_id)
            self.derived_known = {r["id"]: r for r in kept}
            self.derived = [self.derived_known[r["id"]] for r in self.derived
                            if r["id"] in self.derived_known]

    def reset(self) -> None:
        self.epoch += 1
        self.derived.clear()
        self.derived_known.clear()
        self.groups.clear()
        self.gates.clear()
        self.displays.clear()
        self.markers.clear()
        self.roles.clear()
        self.layouts.clear()
        self.ranges.clear()
        self.ui.clear()
        self.comp = CompState()
        self.workspace_path = None
        self.workspace_embed = None
        self.created = None
        self.name = "untitled"


_STATE: SessionState | None = None
_STATE_LOCK = threading.Lock()


def get_state() -> SessionState:
    """プロセス内シングルトン（★二重生成を防ぐ。core.store.get_store と同じ理由）。

    startup フックが無いので最初のリクエストの中で作られる。同時に来た2本が
    別々の SessionState を作ると、負けた方に足したゲートが黙って消える。
    """
    global _STATE
    state = _STATE
    if state is None:
        with _STATE_LOCK:
            if _STATE is None:
                _STATE = SessionState()
            state = _STATE
    return state


# ---------------------------------------------------------------------------
# undo / redo の履歴（★イベントデータは持たない。core/history.py の約束）
# ---------------------------------------------------------------------------
_HISTORY: core_history.History | None = None
_HISTORY_LOCK = threading.Lock()


def get_history() -> core_history.History:
    """プロセス内シングルトンの履歴（上限 ``core.history.MAX_HISTORY`` = 5）。

    履歴が持つのはゲート / 補正行列 / ターゲット名を JSON にした**テキスト**だけ。
    EventStore のイベント配列への参照は1つも入らない。

    ★生成は二重チェックロック（同時に来た2本が別々の History を作ると、
      負けた方に積んだ undo が消える）。_HISTORY_LOCK の中では state.lock を
      取らない（capture / guard は遅延評価されるだけ）ので、ロック順は乱れない。
    """
    global _HISTORY
    hist = _HISTORY
    if hist is None:
        with _HISTORY_LOCK:
            if _HISTORY is None:
                _HISTORY = core_history.History(
                    capture=lambda: core_history.snapshot(get_store(), get_state()),
                    apply=lambda snap: core_history.restore(get_store(), get_state(),
                                                            snap),
                    limit=core_history.MAX_HISTORY,
                    # ロック順を state.lock → 履歴のロック に固定する（記録フックは
                    # state.lock を握った中から push を呼ぶ）。
                    guard=lambda: get_state().lock,
                )
            hist = _HISTORY
    return hist


def record_change(label: str) -> bool:
    """**変更の直前**に呼ぶ記録フック。履歴に「変更前の状態」を積む。

    ★履歴の失敗で本処理（ゲート追加など）を落とさない。失敗は
      ``History.last_error`` に残り ``GET /api/history`` で見える。
    """
    return get_history().push(label)


def discard_change() -> None:
    """直前の :func:`record_change` を取り消す（操作がロールバックされたとき）。"""
    get_history().drop_last()


def clear_history() -> int:
    """履歴を捨てる（セッションを開く / リセットしたとき）。"""
    state = get_state()
    with state.lock:
        state.derived_known = {r["id"]: r for r in state.derived}
        return get_history().clear()


# ---------------------------------------------------------------------------
# store まわりのヘルパ
# ---------------------------------------------------------------------------
def require_sample(store: EventStore, sample_id: str) -> Any:
    """サンプルの SampleMeta。無ければ 404（読み込み済み一覧つき）。"""
    try:
        return store.meta(sample_id)
    except KeyError:
        raise not_found(
            "SAMPLE_NOT_FOUND",
            f"sample_id={sample_id!r} は読み込まれていない。"
            "先に POST /api/session/open で開くこと。",
            loaded=[m.sample_id for m in store.list()],
        )


def resolve_comp_key(store: EventStore, comp_key: str | None) -> str:
    """comp_key を解決する。None なら現在値。未知のキーは 400。"""
    if comp_key is None:
        return store.comp_key
    key = str(comp_key)
    try:
        store.compensation(key)
    except KeyError:
        raise bad_request(
            "UNKNOWN_COMP_KEY",
            f"comp_key={key!r} はこのセッションに存在しない。"
            "PUT /api/comp で設定するか、'raw' を指定すること。",
            current=store.comp_key,
        )
    return key


def require_channel(store: EventStore, sample_id: str, ch_name: str) -> str:
    meta = require_sample(store, sample_id)
    names = meta.channel_names
    if ch_name not in names:
        raise bad_request(
            "UNKNOWN_CHANNEL",
            f"チャネル {ch_name!r} は {sample_id} に無い（$PnN で指定すること）。",
            available=names,
        )
    return ch_name


def fluor_names(store: EventStore, sample_id: str) -> list[str]:
    return list(store.fluor_names(sample_id))


# ---------------------------------------------------------------------------
# ゲートのマスク
# ---------------------------------------------------------------------------
def sync_gate_parents(store: EventStore, state: SessionState) -> None:
    """store の親子表を最新にする（invalidate_masks が子孫を辿れるように）。"""
    store.set_gate_parents(state.parents())


def compute_masks(store: EventStore, state: SessionState, sample_id: str,
                  comp_key: str, force: bool = False,
                  want: Sequence[str] | None = None) -> dict[str, np.ndarray]:
    """このサンプルのゲートのマスク。store のキャッシュを使えるなら使う。

    ★キャッシュは comp_key ごとに分かれている（store が鍵に含めている）。
      別の comp_key を明示指定されたら、そのキーの分だけを読み書きする
      （現在のキャッシュを汚さないし、汚れたものを拾いもしない）。

    Parameters
    ----------
    want:
        必要なゲートID。None は「このサンプルに適用される全ゲート」。
        1枚のプロットに要るのは1ゲートなので、そのために全ゲートを
        展開・再計算しない（:func:`mask_for` が使う）。
    force:
        キャッシュを無視して全ゲートを計算し直す。
    """
    gates = state.gates_for(sample_id)
    if not gates:
        return {}
    sync_gate_parents(store, state)
    names = frozenset(store.channel_names(sample_id))
    applicable = [str(g["id"]) for g in gates
                  if core_gating.gate_applies_to(g, sample_id, names)]
    if want is None:
        wanted = applicable
    else:
        asked = {str(w) for w in want}
        wanted = [gid for gid in applicable if gid in asked]
    if not wanted:
        # 欲しい範囲にこのサンプルへ適用されるゲートが1つも無い。
        # 呼び出し側（mask_for）が GATE_NOT_APPLICABLE を出す。
        return {}

    missing = list(wanted)
    if not force:
        # ★存在確認だけ先に回す。get_mask はイベント数ぶんの配列を作るので、
        #   1つでも欠けていたら捨てることになる展開を先にやらない。
        missing = [gid for gid in wanted
                   if not store.has_mask(sample_id, gid, comp_key)]
        if not missing:
            cached: dict[str, np.ndarray] = {}
            for gid in wanted:
                m = store.get_mask(sample_id, gid, comp_key)
                if m is None:       # 取り出す間に消えた（並行するゲート編集）
                    cached = {}
                    break
                cached[gid] = m
            if cached:
                return cached
            missing = list(wanted)

    try:
        # ★欠けているゲート（とその子孫）だけ計算し直し、要る範囲だけ評価する。
        #   core/history.recount と同じ手。ゲートを1つ編集しただけで
        #   全ゲート × 全サンプルを計算し直すと O(S×G×N) になる。
        return core_gating.recompute(store, sample_id, gates, comp_key,
                                     only=None if force else missing,
                                     need=None if want is None else wanted)
    except (ValueError, KeyError) as exc:
        raise bad_request("GATE_EVAL_FAILED", f"ゲートの評価に失敗した: {exc}",
                          sample_id=sample_id)


def mask_for(store: EventStore, state: SessionState, sample_id: str,
             gate_id: str | None, comp_key: str) -> np.ndarray | None:
    """1ゲートのマスク。gate_id=None はルート（全イベント = None を返す）。"""
    if gate_id is None:
        return None
    if gate_id not in state.gates:
        raise not_found("GATE_NOT_FOUND", f"gate_id={gate_id!r} は存在しない。",
                        known=list(state.gates))
    # ★要るのはこの1ゲートだけ。他のゲートのマスクまで展開しない（プロット1枚に
    #   全ゲートを展開すると、タイル数 × ゲート数だけ無駄が積み上がる）。
    masks = compute_masks(store, state, sample_id, comp_key, want=[gate_id])
    m = masks.get(gate_id)
    if m is None:
        raise bad_request("GATE_NOT_APPLICABLE",
                          _why_not_applicable(store, state, sample_id, gate_id))
    return m


def _why_not_applicable(store: EventStore, state: SessionState, sample_id: str,
                        gate_id: str) -> str:
    """このサンプルにこのゲートを当てられない理由（上のゲートが原因のこともある）。"""
    names = frozenset(store.channel_names(sample_id))
    gates = {str(g["id"]): g for g in state.gates_for(sample_id)}
    todo, seen = [gate_id], set()
    while todo:
        gid = todo.pop()
        g = gates.get(gid)
        if g is None or gid in seen:
            continue
        seen.add(gid)
        name = g.get("name") or gid
        lost = core_gating.missing_channels(g, names)
        if lost:
            return f"このサンプルには {'・'.join(lost)} が無いので、「{name}」を当てられません。"
        if not core_gating.gate_applies_to(g, sample_id):
            return f"「{name}」は、ほかのサンプル用のゲートです。"
        todo += core_gating._gate_deps(g)      # noqa: SLF001 — 親と、boolean の材料
    return "このサンプルには、このゲートを当てられません。"


def gate_counts(store: EventStore, state: SessionState, sample_id: str,
                comp_key: str) -> dict[str, dict[str, float]]:
    """{gate_id: {"n", "pct_parent", "pct_total"}}。

    ★重い再計算（compute_masks）はロックの外でやり、ゲート表はそれが
      終わってから **1回だけ** 読む。再計算の途中で DELETE /api/gates/{id} が
      通ることがあり、後から state.gates を直に引くと KeyError → 500 になる。
      計算中に消えたゲートは結果に載せない（消えたものは数えない）。
    """
    masks = compute_masks(store, state, sample_id, comp_key)
    meta = require_sample(store, sample_id)
    n_total = int(meta.n_events)
    with state.lock:
        parents = {gid: state.gates[gid].get("parent")
                   for gid in masks if gid in state.gates}
    out: dict[str, dict[str, float]] = {}
    for gid, m in masks.items():
        if gid not in parents:
            continue                    # 計算中に消えたゲート
        n = int(np.count_nonzero(m))
        parent = parents[gid]
        if parent and parent in masks:
            denom = int(np.count_nonzero(masks[parent]))
        else:
            denom = n_total
        out[gid] = {
            "n": n,
            "pct_parent": (100.0 * n / denom) if denom else 0.0,
            "pct_total": (100.0 * n / n_total) if n_total else 0.0,
        }
    return out


def comp_key_warnings(store: EventStore, state: SessionState,
                      comp_key: str, sample_id: str | None = None) -> list[dict[str, Any]]:
    """COMP_KEY_MISMATCH 警告。"""
    fl: set[str] = set()
    for m in store.list():
        if sample_id is None or m.sample_id == sample_id:
            fl.update(m.fluor_names)
    gates = state.gate_list() if sample_id is None else state.gates_for(sample_id)
    return core_gating.check_comp_keys(gates, comp_key, fl or None,
                                       in_use=store.keys_in(comp_key))


# ---------------------------------------------------------------------------
# 表示変換
# ---------------------------------------------------------------------------
def display_spec_for(store: EventStore, state: SessionState, sample_id: str,
                     ch_name: str, comp_key: str,
                     override: dict[str, Any] | None = None) -> dict[str, Any]:
    """使用する display spec を決める。

    優先順: リクエストの override > 画面で決めた軸 > そのサンプルの既定の軸（core/axes.py）
    """
    if override:
        return dict(override)
    if ch_name in state.displays:
        return dict(state.displays[ch_name])
    meta = require_sample(store, sample_id)
    ch = next((c for c in meta.channels if c.name == ch_name), None)
    if ch is None:
        require_channel(store, sample_id, ch_name)  # 例外を投げる
    axis = meta.axes.get(ch_name)
    if axis:
        return dict(axis)
    col = store.column(sample_id, ch_name, comp_key)
    sug = core_transforms.suggest_display(ch, col, text=meta.keywords)
    return core_transforms.display_spec(sug)


def build_display(spec: dict[str, Any], data: np.ndarray | None = None,
                  lut: bool = True) -> Any:
    """display spec → 変換オブジェクト。

    描画用途では必ず LUT で包む（固定レンジ LUT を作らない）。
    """
    try:
        if lut and data is not None:
            return core_transforms.build_transform_for_data(spec, data)
        return core_transforms.build_transform(spec)
    except (ValueError, KeyError, TypeError) as exc:
        raise bad_request("BAD_DISPLAY_SPEC",
                          f"display spec が不正: {exc}", spec=jsonable(spec))


# ---------------------------------------------------------------------------
# 補正行列の取り回し
# ---------------------------------------------------------------------------
def sample_spillover(store: EventStore, sample_id: str) -> tuple[list[str], np.ndarray]:
    """サンプル同梱の $SPILLOVER。無ければ 400。"""
    meta = require_sample(store, sample_id)
    sp = meta.spillover
    if not sp:
        raise bad_request("NO_SPILLOVER",
                          f"{sample_id} の TEXT に $SPILLOVER が無い。")
    return list(sp["names"]), np.asarray(sp["matrix"], dtype=np.float64)


def reorder_matrix(names_from: Sequence[str], S: np.ndarray,
                   names_to: Sequence[str]) -> np.ndarray:
    """行列を names_to の並びに並べ替える（欠けている行/列は単位行に）。"""
    idx = {n: i for i, n in enumerate(names_from)}
    n = len(names_to)
    out = np.eye(n, dtype=np.float64)
    for a, na in enumerate(names_to):
        if na not in idx:
            continue
        for b, nb in enumerate(names_to):
            if nb not in idx:
                continue
            out[a, b] = S[idx[na], idx[nb]]
    return out


def matrix_for_key(store: EventStore, comp_key: str
                   ) -> tuple[np.ndarray | None, list[str]]:
    S, names = store.compensation(comp_key)
    return S, list(names)


def current_qc(store: EventStore, state: SessionState) -> dict[str, Any] | None:
    """現在の行列の受入判定（core.comp.validate_matrix）。"""
    S, names = matrix_for_key(store, store.comp_key)
    if S is None:
        return None
    return core_comp.validate_matrix(S, names)


def channel_columns(store: EventStore, sample_id: str, names: Iterable[str],
                    raw: bool = True) -> np.ndarray:
    """指定チャネルを (N, k) float64 で取り出す。

    raw=True は未補正（補正行列の推定・残差測定は必ず生データで行う）。
    """
    names = list(names)
    meta = require_sample(store, sample_id)
    have = set(meta.channel_names)
    missing = [n for n in names if n not in have]
    if missing:
        raise bad_request("UNKNOWN_CHANNEL",
                          f"{sample_id} に無いチャネル: {missing}",
                          available=meta.channel_names)
    src = store.raw(sample_id) if raw else store.analysis(sample_id)
    cols = [src[:, store.channel_index(sample_id, n)] for n in names]
    return np.asarray(np.column_stack(cols), dtype=np.float64)


__all__ = [
    "ApiError", "bad_request", "not_found", "conflict", "jsonable",
    "CompState", "UNSTAINED", "Group", "SessionState", "get_state", "get_store", "EventStore", "RAW_KEY",
    "get_history", "record_change", "discard_change", "clear_history",
    "require_sample", "require_channel", "resolve_comp_key", "fluor_names",
    "compute_masks", "mask_for", "gate_counts", "comp_key_warnings",
    "sync_gate_parents", "display_spec_for", "build_display",
    "sample_spillover", "reorder_matrix", "matrix_for_key", "current_qc",
    "channel_columns",
]
