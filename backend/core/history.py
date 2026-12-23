"""ドキュメント状態の undo / redo（履歴の深さは ``MAX_HISTORY`` = 5）。

★★このモジュールは EventStore のイベント配列に**絶対に触らない**★★

履歴に載るのは「ドキュメント状態」だけ:

* ゲート（id / name / type / parent / channels / vertices / comp_key / applies_to …）
* 補正行列（12×12 の float + 出所 + comp_key）と、グループ（所属と、グループ別の補正）
* チャネルのターゲット名（global と per_sample）

生データ（``store.raw`` / ``store.analysis``。このパネルでも 1本 760KB、大きい FCS なら
数百MB）とマスクは**一切入れない**。しかも保持の形を **JSON テキスト**に固定して
いるので、numpy 配列への参照が構造的に残り得ない（参照を持つと GC されず、
ユーザが一番気にしているメモリが解放されない）。

設計上の約束
------------
1. :func:`snapshot` は ``dict`` / ``list`` / ``str`` / ``int`` / ``float`` / ``bool`` /
   ``None`` だけからなる**深いコピー**を返す（:func:`plain` が保証する）。
   ``np.ndarray`` は list に落とす。要素数が ``_MAX_ARRAY_ELEMS`` を超える配列が
   紛れ込んだら :class:`HistoryError` を投げて**気付けるようにする**（黙って
   数百MB を抱えるより落ちた方がいい）。
2. :class:`History` は各エントリを :func:`encode` した JSON テキストで保持する。
   ``approx_bytes`` はその実測値（``sys.getsizeof`` の再帰和）。符号化後が
   ``MAX_SNAPSHOT_BYTES`` を超えたら積まない（何かが混ざった印）。
3. ゲートを復元したら**母集団の件数を再計算**する（統計が古いまま残らないように）。
   同じ gate_id で頂点が違うゲートに戻ることがあるので、**中身が変わった
   ゲートのマスクは必ず破棄**してから数え直す。変わっていないゲートは
   キャッシュを使う（10^7 イベントで効く）。
   補正が変わったときは ``store.set_compensation`` が全マスクを捨てるので
   古い統計は残らない。この場合の数え直しは**遅延**させる（全サンプル分の
   補正済み配列を一度に抱えないため。``restore()`` の戻り値 ``recount``）。

API 層（``api/history.py``）はこのモジュールを呼ぶだけ。数値計算とドキュメント
状態の入れ替えはここに閉じる。
"""

from __future__ import annotations

import json
import sys
import threading
import time
from contextlib import nullcontext
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Sequence

import numpy as np

from . import gating as core_gating
from .store import RAW_KEY

# ---------------------------------------------------------------------------
# 定数（★上限はここ1箇所で変える）
# ---------------------------------------------------------------------------
#: 履歴の深さ。これを超えたら**古い方から捨てる**。
MAX_HISTORY = 5

#: 1スナップショットの上限（符号化後のバイト数）。ドキュメント状態は普通 数KB
#: なので、これを超えたら「入れてはいけない物が混ざった」と見なして拒否する。
MAX_SNAPSHOT_BYTES = 16 << 20         # 16 MiB（1個ずつ選んだ細胞の番号も入る）

#: スナップショットに入れてよい ndarray の要素数の上限（12×12 = 144 が想定）。
#: これはイベント配列（10^4〜10^7 要素）を弾くための仕掛け。
_MAX_ARRAY_ELEMS = 4096

#: CompState（api/deps.py）のうち履歴が持つメタ情報とその既定値。
#: ★matrix / channels / comp_key はここに入れない（行列は store が正）。
_COMP_META_DEFAULTS: dict[str, Any] = {
    "source": "none",
    "notes": "",
    "provenance": None,
    "qc": None,
    "roles": {},
    "estimate_params": None,
}


class HistoryError(RuntimeError):
    """履歴に入れてはいけない物を入れようとした / 復元できない。"""


# ---------------------------------------------------------------------------
# 素の型への深いコピー（★イベント配列を握らないための関門）
# ---------------------------------------------------------------------------
def plain(obj: Any) -> Any:
    """JSON 相当の素の型だけからなる**深いコピー**を返す。

    - ``np.ndarray`` / ``np.generic`` は list / Python スカラに落とす
    - ``Mapping`` / ``list`` / ``tuple`` / ``set`` は再帰的にコピー
    - ``bytes`` と大きい ndarray は :class:`HistoryError`（履歴に入れない）
    - それ以外の未知オブジェクトは ``str()``（参照を残さない）

    ★戻り値に元オブジェクトへの参照は**1つも残らない**。これがメモリ要件の根拠。
    """
    if obj is None or isinstance(obj, (bool, int, str)):
        return obj
    if isinstance(obj, float):
        return float(obj)
    if isinstance(obj, np.generic):
        return plain(obj.item())
    if isinstance(obj, np.ndarray):
        if obj.size > _MAX_ARRAY_ELEMS:
            raise HistoryError(
                "履歴に入れられない大きさの配列（%d 要素）。イベントデータを"
                "スナップショットしようとしていないか確認すること。" % obj.size)
        return [plain(v) for v in obj.tolist()]
    if isinstance(obj, (bytes, bytearray, memoryview)):
        raise HistoryError("履歴に bytes は入れない（%d バイト）。" % len(bytes(obj)))
    if isinstance(obj, Mapping):
        return {str(k): plain(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set, frozenset)):
        return [plain(v) for v in obj]
    return str(obj)


def encode(snap: Mapping[str, Any]) -> str:
    """スナップショットを JSON テキストにする（保持形式）。

    テキストで持つ理由は2つ。**参照を持たない**こと（GC を妨げない）と、
    **実測しやすい**こと（バイト数がそのまま出る）。
    """
    return json.dumps(snap, ensure_ascii=False, separators=(",", ":"),
                      allow_nan=True)


def decode(text: str) -> dict[str, Any]:
    """:func:`encode` の逆。"""
    out = json.loads(text)
    if not isinstance(out, dict):
        raise HistoryError("スナップショットが dict でない: %s" % type(out).__name__)
    return out


def deep_bytes(obj: Any, seen: set[int] | None = None) -> int:
    """``sys.getsizeof`` の再帰和（共有オブジェクトは1回だけ数える）。

    dict / list / tuple / set は中身まで辿り、それ以外のオブジェクトは
    ``__dict__`` があればそれを辿る（dataclass の実測に使う）。
    """
    if seen is None:
        seen = set()
    oid = id(obj)
    if oid in seen:
        return 0
    seen.add(oid)
    total = sys.getsizeof(obj)
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            total += deep_bytes(k, seen) + deep_bytes(v, seen)
    elif isinstance(obj, (list, tuple, set, frozenset)):
        for v in obj:
            total += deep_bytes(v, seen)
    elif not isinstance(obj, (str, bytes, bytearray, int, float, bool, type(None))):
        d = getattr(obj, "__dict__", None)
        if isinstance(d, dict):
            total += deep_bytes(d, seen)
    return total


# ---------------------------------------------------------------------------
# ラベル（人が読める操作名）
# ---------------------------------------------------------------------------
def gate_name(gate: Mapping[str, Any] | None, gate_id: str | None = None) -> str:
    if gate is not None:
        nm = gate.get("name") or gate.get("id")
        if nm:
            return str(nm)
    return str(gate_id or "?")


def gate_label(action: str, gate: Mapping[str, Any] | None = None,
               gate_id: str | None = None, n_descendants: int = 0) -> str:
    """``"ゲート追加: P3"`` / ``"ゲート削除: P1 (+子孫2件)"``。"""
    verb = {"create": "追加", "update": "変更", "delete": "削除"}.get(action, action)
    label = f"ゲート{verb}: {gate_name(gate, gate_id)}"
    if n_descendants > 0:
        label += f" (+子孫{n_descendants}件)"
    return label


def comp_label(source: str | None, n_channels: int = 0, group: str | None = None) -> str:
    """``"補正を適用: 単染色 (12色)"`` / ``"補正を解除"``。``group`` はグループの名前。"""
    who = f"（{group}）" if group else ""
    if source in (None, "", "none"):
        return f"補正を解除{who}"
    jp = {"file_spillover": "ファイルの行列", "measured": "単染色", "merged": "単染色とファイル",
          "manual": "手入力"}.get(str(source), str(source))
    tail = f" ({n_channels}色)" if n_channels else ""
    return f"補正を適用{who}: {jp}{tail}"


def target_label(channels: Sequence[str], sample_id: str | None = None) -> str:
    """``"ターゲット名変更: APC-A"`` / ``"ターゲット名変更: 3件"``。"""
    chs = [str(c) for c in channels if str(c)]
    if len(chs) == 1:
        body = chs[0]
    elif chs:
        body = f"{len(chs)}件"
    else:
        body = "更新"
    if sample_id:
        body += f" [{sample_id}]"
    return f"ターゲット名変更: {body}"


# ---------------------------------------------------------------------------
# スナップショット（★ドキュメント状態だけ）
# ---------------------------------------------------------------------------
def _lock_of(state: Any) -> Any:
    lock = getattr(state, "lock", None)
    return lock if lock is not None else nullcontext()


def _comp_snapshot(store: Any, state: Any) -> dict[str, Any]:
    """現在の補正。行列は **store が正**（state.comp.matrix は写しなので使わない）。"""
    key = str(store.common_key)
    S, names = store.compensation(key)
    comp_state = getattr(state, "comp", None)
    meta = {k: plain(getattr(comp_state, k, v)) for k, v in _COMP_META_DEFAULTS.items()}
    if S is None:
        # 無補正。channels は state 側の記録を尊重する（round-trip のため）。
        channels = plain(list(getattr(comp_state, "channels", []) or []))
        matrix = None
    else:
        channels = [str(n) for n in names]
        matrix = plain(np.asarray(S, dtype=np.float64))
    return {"comp_key": key, "channels": channels, "matrix": matrix, "meta": meta}


def snapshot(store: Any, state: Any) -> dict[str, Any]:
    """現在のドキュメント状態を素の型の深いコピーで返す。

    ★``store.raw`` / ``store.analysis`` / マスクには**触らない**。
    """
    with _lock_of(state):
        gates = [plain(g) for g in state.gates.values()]     # 挿入順を保つ
        comp = _comp_snapshot(store, state)
        groups = [plain(g.to_workspace()) for g in getattr(state, "groups", [])]
        targets = {
            "global": plain(store.channel_targets()),
            "per_sample": plain(store.per_sample_channel_targets()),
        }
        # 計算で作った列は、どれを使っているかだけ（値は state が持っている）
        derived = [str(r["id"]) for r in getattr(state, "derived", [])]
    return {"v": 1, "gates": gates, "comp": comp, "groups": groups, "derived": derived,
            "comp_token": str(store.comp_key), "channel_targets": targets}


def snapshot_summary(snap: Mapping[str, Any]) -> dict[str, Any]:
    """UI 向けの中身の要約（何が入っているか）。"""
    comp = snap.get("comp") or {}
    targets = snap.get("channel_targets") or {}
    return {
        "n_gates": len(snap.get("gates") or []),
        "comp_key": comp.get("comp_key"),
        "comp_source": (comp.get("meta") or {}).get("source"),
        "n_channel_targets": len(targets.get("global") or {}),
        "n_per_sample_targets": sum(len(v or {}) for v in
                                    (targets.get("per_sample") or {}).values()),
    }


# ---------------------------------------------------------------------------
# 復元
# ---------------------------------------------------------------------------
def population_counts(store: Any, gates: Sequence[Mapping[str, Any]],
                      sample_id: str, masks: Mapping[str, np.ndarray]
                      ) -> dict[str, dict[str, float]]:
    """``{gate_id: {"n", "pct_parent", "pct_total"}}``（api/deps.gate_counts と同式）。"""
    by_id = {str(g["id"]): g for g in gates}
    n_total = int(store.meta(sample_id).n_events)
    out: dict[str, dict[str, float]] = {}
    for gid, m in masks.items():
        n = int(np.count_nonzero(m))
        parent = by_id.get(gid, {}).get("parent")
        if parent and str(parent) in masks:
            denom = int(np.count_nonzero(masks[str(parent)]))
        else:
            denom = n_total
        out[gid] = {
            "n": n,
            "pct_parent": (100.0 * n / denom) if denom else 0.0,
            "pct_total": (100.0 * n / n_total) if n_total else 0.0,
        }
    return out


def gate_fingerprint(gate: Mapping[str, Any]) -> str:
    """ゲートの内容の指紋（キーの並び順には依存しない）。"""
    return json.dumps(plain(gate), sort_keys=True, ensure_ascii=False,
                      separators=(",", ":"), allow_nan=True)


def recount(store: Any, state: Any, invalidate: Sequence[str] = (),
            only: Sequence[str] | None = None
            ) -> tuple[dict[str, dict[str, dict[str, float]]], list[str]]:
    """ゲートのマスクを作り直して件数を返す。

    ★復元直後に必ず呼ぶ。同じ gate_id で頂点が違うゲートに戻ることがあるので、
      古いマスクを先に破棄しないと統計が古いままになる。

    - ``invalidate`` … 破棄するマスクの gate_id（子孫も破棄される）
    - ``only`` … 計算し直すゲート（``[]`` なら使えるキャッシュは全部使う。
      ``None`` は全ゲート再計算）。**イベント数が多い FCS で効く**。

    返り値は ``({sample_id: {gate_id: counts}}, warnings)``。
    """
    with _lock_of(state):
        gates = [dict(g) for g in state.gates.values()]
        parents = {gid: str(g["parent"]) for gid, g in state.gates.items()
                   if g.get("parent")}
    store.set_gate_parents(parents)
    # グループ・サンプルごとの違いを反映した形（持たない state なら、全サンプルで同じ）
    gates_for = getattr(state, "gates_for", lambda _sid: gates)

    for meta in store.list():
        for gid in {str(g) for g in invalidate}:
            store.invalidate_masks(meta.sample_id, gid)

    counts: dict[str, dict[str, dict[str, float]]] = {}
    warnings: list[str] = []
    if not gates:
        return counts, warnings
    known = {str(g["id"]) for g in gates}
    sel = None if only is None else [str(g) for g in only if str(g) in known]
    key = store.comp_key
    for meta in store.list():
        sid = meta.sample_id
        masks: dict[str, np.ndarray] | None = None
        try:
            masks = core_gating.recompute(store, sid, gates_for(sid), key, only=sel)
            counts[sid] = population_counts(store, gates, sid, masks)
        except Exception as exc:            # 1本失敗しても残りは数える
            warnings.append(f"{sid}: ゲートの再計算に失敗した "
                            f"({type(exc).__name__}: {exc})")
        finally:
            masks = None                    # ★参照を残さない（bool 配列 N 件）
    return counts, warnings


def _restore_comp(store: Any, state: Any, comp: Mapping[str, Any]) -> str:
    """補正を戻す。行列が現在と同じなら store には触らない（キャッシュを守る）。"""
    key = str(comp.get("comp_key") or RAW_KEY)
    matrix = comp.get("matrix")
    channels = [str(c) for c in (comp.get("channels") or [])]

    if matrix is None:
        if store.common_key != RAW_KEY:
            store.set_compensation(None, [])
    elif store.common_key != key:
        S = np.asarray(matrix, dtype=np.float64)
        try:
            store.set_compensation(S, channels)
        except ValueError as exc:
            raise HistoryError(f"履歴の補正行列を適用できない: {exc}")

    comp_state = getattr(state, "comp", None)
    if comp_state is not None:
        meta = comp.get("meta") or {}
        with _lock_of(state):
            for k, default in _COMP_META_DEFAULTS.items():
                if not hasattr(comp_state, k):
                    continue
                v = meta.get(k)
                if v is None:
                    # ★既定値（dict/list）を共有しない。毎回新しい入れ物を作る。
                    v = type(default)() if isinstance(default, (dict, list)) else default
                setattr(comp_state, k, plain(v))
            if hasattr(comp_state, "comp_key"):
                comp_state.comp_key = store.common_key
            if hasattr(comp_state, "channels"):
                comp_state.channels = list(channels)
            if hasattr(comp_state, "matrix"):
                comp_state.matrix = None if matrix is None else plain(matrix)
    return store.comp_key


def _drop_closed(state: Any, opened: set[str]) -> None:
    """記録のあとに閉じたサンプルを、グループと補正の対照から外す。"""
    with _lock_of(state):
        for g in state.groups:
            g.samples = [s for s in g.samples if s in opened]
        state.groups = [g for g in state.groups if g.samples or not g.panel]
        for comp in (state.comp, *(g.comp for g in state.groups if g.comp is not None)):
            for sid in set(comp.roles) - opened:
                del comp.roles[sid]


def restore(store: Any, state: Any, snap: Mapping[str, Any],
            do_recount: bool = True) -> dict[str, Any]:
    """スナップショットをセッションに適用する。

    順番が大事:
      1. 補正（行列が変わると analysis space が変わる → マスクは全部無効）
      2. 計算で作った列（ゲートの軸になっていることがある）
      3. ゲート（**snapshot とは別の copy** を入れる。後の編集で履歴が壊れないように）
      4. ターゲット名
      5. 件数の再計算
    """
    if not isinstance(snap, Mapping):
        raise HistoryError("スナップショットが dict でない")

    with _lock_of(state):
        old_fp = {str(gid): gate_fingerprint(g) for gid, g in state.gates.items()}
        old_parents = {gid: str(g["parent"]) for gid, g in state.gates.items()
                       if g.get("parent")}

    before_key = store.comp_key
    opened = {m.sample_id for m in store.list()}
    comp_key = _restore_comp(store, state, snap.get("comp") or {})
    moved = False
    if hasattr(state, "load_groups"):
        members = [(g.id, list(g.samples)) for g in state.groups]
        state.load_groups(plain(snap.get("groups") or []))
        _drop_closed(state, opened)
        comp_key = state.apply_groups(store)
        moved = members != [(g.id, list(g.samples)) for g in state.groups]
    comp_changed = comp_key != before_key

    derived_changed = False
    if hasattr(state, "set_derived"):
        known = state.derived_known
        derived_changed = state.set_derived(
            store, [known[i] for i in snap.get("derived") or [] if i in known])

    gates = core_gating.of_open_samples(snap.get("gates") or [], opened)
    new_fp: dict[str, str] = {}
    with _lock_of(state):
        state.gates.clear()
        for g in gates:
            gd = plain(g)                    # ★履歴側と共有しない
            gid = str(gd.get("id") or "")
            if not gid:
                raise HistoryError("id の無いゲートが履歴に入っている")
            state.gates[gid] = gd
            new_fp[gid] = gate_fingerprint(gd)

    targets = snap.get("channel_targets") or {}
    store.load_channel_labels(targets.get("global") or {},
                              targets.get("per_sample") or {})

    # 中身が変わった / 増えた / 消えたゲートだけマスクを捨てて計算し直す。
    # グループの所属が戻ったら、グループごとの違いを持つゲートも数え直す。
    changed = sorted({gid for gid in set(old_fp) | set(new_fp)
                      if old_fp.get(gid) != new_fp.get(gid)}
                     | {str(g["id"]) for g in gates if moved and core_gating.depends_on_group(g)})
    counts: dict[str, Any] = {}
    warnings: list[str] = []
    mode = "none"
    if do_recount and changed:
        # 旧木でも子孫を辿って捨てる（消えたゲートの子のマスクを残さない）
        store.set_gate_parents(old_parents)
        for meta in store.list():
            for gid in changed:
                store.invalidate_masks(meta.sample_id, gid)
        # ★変わったゲート（とその子孫）だけ計算し直す。他はキャッシュを使う。
        counts, warnings = recount(store, state, changed, only=changed)
        mode = "changed"
    elif do_recount and comp_changed:
        # 補正が変わったときは set_compensation が**全マスクを捨てている**ので
        # 古い統計は残らない。ここで全サンプル分を計算し直すと PUT /api/comp より
        # 重くなり、補正済み配列（1本 6.8MB〜数百MB）を全サンプル分抱えてしまう。
        # → 遅延させる（次の /api/stats や /api/plot が必要な分だけ計算する）。
        with _lock_of(state):
            parents = {gid: str(g["parent"]) for gid, g in state.gates.items()
                       if g.get("parent")}
        store.set_gate_parents(parents)
        mode = "deferred"
    return {"comp_key": comp_key, "counts": counts, "warnings": warnings,
            "changed_gates": changed, "comp_changed": bool(comp_changed),
            "derived_changed": derived_changed,
            "recount": mode, "summary": snapshot_summary(snap)}


# ---------------------------------------------------------------------------
# 履歴
# ---------------------------------------------------------------------------
@dataclass
class HistoryEntry:
    """1操作分。``text`` は :func:`encode` した JSON（★参照を持たない）。"""

    label: str
    text: str
    at: float = field(default_factory=time.time)

    @property
    def nbytes(self) -> int:
        """このエントリが実際に抱えているバイト数（JSON テキスト込み）。"""
        return deep_bytes(self)

    def snapshot(self) -> dict[str, Any]:
        return decode(self.text)

    def info(self) -> dict[str, Any]:
        return {"label": self.label, "at": self.at, "bytes": self.nbytes,
                "json_bytes": len(self.text.encode("utf-8")),
                **snapshot_summary(self.snapshot())}


class History:
    """上限 ``limit`` の undo/redo。``past`` / ``future`` は古い順。

    ``push(label)`` は**変更の直前**に呼ぶ（= past に積むのは「変更前の状態」）。
    ``limit`` を超えたら古い方から捨てる。新しい操作を push したら future は消える。
    """

    def __init__(self, capture: Callable[[], Mapping[str, Any]],
                 apply: Callable[[Mapping[str, Any]], dict[str, Any]],
                 limit: int = MAX_HISTORY,
                 guard: Callable[[], Any] | None = None) -> None:
        self._capture = capture
        self._apply = apply
        #: ★ロック順を固定するための外側のロック（SessionState.lock）。
        #:  記録フックは state.lock を握った中から push を呼ぶので、undo/redo も
        #:  必ず「state.lock → 履歴のロック」の順で取る（逆順デッドロック回避）。
        self._guard = guard if guard is not None else (lambda: nullcontext())
        self.limit = max(1, int(limit))
        self._past: list[HistoryEntry] = []
        self._future: list[HistoryEntry] = []
        self._lock = threading.RLock()
        #: 直近の push/snapshot で起きた異常（握りつぶさず GET /api/history に出す）
        self.last_error: str | None = None

    # ---- 状態 ---------------------------------------------------------
    @property
    def can_undo(self) -> bool:
        return bool(self._past)

    @property
    def can_redo(self) -> bool:
        return bool(self._future)

    def past_labels(self) -> list[str]:
        with self._lock:
            return [e.label for e in self._past]

    def future_labels(self) -> list[str]:
        """★次に redo される操作が**先頭**。"""
        with self._lock:
            return [e.label for e in reversed(self._future)]

    def approx_bytes(self) -> int:
        """履歴が実際に抱えているバイト数（★実測。共有オブジェクトは1回だけ）。

        ``sys.getsizeof`` を past/future の list → HistoryEntry → その
        ``__dict__`` → JSON テキストまで再帰的に足す。
        """
        seen: set[int] = set()
        with self._lock:
            total = deep_bytes(self._past, seen) + deep_bytes(self._future, seen)
        return int(total)

    def info(self) -> dict[str, Any]:
        with self._lock:
            past = [e.info() for e in self._past]
            future = [e.info() for e in reversed(self._future)]
            return {
                "can_undo": self.can_undo,
                "can_redo": self.can_redo,
                "past": [e.label for e in self._past],
                "future": [e["label"] for e in future],
                "next_undo": self._past[-1].label if self._past else None,
                "next_redo": self._future[-1].label if self._future else None,
                "limit": self.limit,
                "approx_bytes": self.approx_bytes(),
                "n_entries": len(self._past) + len(self._future),
                "entries": {"past": past, "future": future},
                "last_error": self.last_error,
            }

    # ---- 記録 ---------------------------------------------------------
    def _encode_current(self) -> str:
        text = encode(plain(self._capture()))
        n = len(text.encode("utf-8"))
        if n > MAX_SNAPSHOT_BYTES:
            raise HistoryError(
                "スナップショットが大きすぎる（%d バイト > %d）。"
                "ドキュメント状態以外が混ざっていないか確認すること。"
                % (n, MAX_SNAPSHOT_BYTES))
        return text

    def push(self, label: str) -> bool:
        """**変更の直前**に呼ぶ。積めたら True。

        履歴のせいで本処理を落とさない。失敗は ``last_error`` に残して
        ``GET /api/history`` で見えるようにする（黙って無かったことにしない）。
        """
        with self._guard():
            try:
                text = self._encode_current()
            except Exception as exc:        # noqa: BLE001 - 記録の失敗で本処理を殺さない
                self.last_error = f"{type(exc).__name__}: {exc}"
                return False
            with self._lock:
                self._past.append(HistoryEntry(str(label), text))
                self._trim()
                self._future.clear()        # 分岐したら redo は消える
                self.last_error = None
        return True

    def drop_last(self) -> str | None:
        """直前の :meth:`push` を取り消す（操作がロールバックされたとき用）。"""
        with self._lock:
            if not self._past:
                return None
            return self._past.pop().label

    def _trim(self) -> None:
        while len(self._past) > self.limit:
            self._past.pop(0)               # ★古い方から捨てる
        while len(self._future) > self.limit:
            self._future.pop(0)

    def clear(self) -> int:
        with self._lock:
            n = len(self._past) + len(self._future)
            self._past.clear()
            self._future.clear()
            self.last_error = None
        return n

    # ---- 適用 ---------------------------------------------------------
    def undo(self) -> dict[str, Any] | None:
        """1つ戻す。戻せなければ None。"""
        with self._guard():
            with self._lock:
                if not self._past:
                    return None
                entry = self._past[-1]
                text = self._encode_current()   # いまの状態を redo 用に取る
                result = self._apply(entry.snapshot())  # 例外なら履歴は動かさない
                self._past.pop()
                self._future.append(HistoryEntry(entry.label, text, entry.at))
                self._trim()
        return {"label": entry.label, "direction": "undo", **result}

    def redo(self) -> dict[str, Any] | None:
        """1つやり直す。やり直せなければ None。"""
        with self._guard():
            with self._lock:
                if not self._future:
                    return None
                entry = self._future[-1]
                text = self._encode_current()
                result = self._apply(entry.snapshot())
                self._future.pop()
                self._past.append(HistoryEntry(entry.label, text, entry.at))
                self._trim()
        return {"label": entry.label, "direction": "redo", **result}


__all__ = [
    "MAX_HISTORY", "MAX_SNAPSHOT_BYTES", "HistoryError", "History", "HistoryEntry",
    "plain", "encode", "decode", "deep_bytes",
    "snapshot", "snapshot_summary", "restore", "recount", "population_counts",
    "gate_label", "comp_label", "target_label", "gate_name",
]
