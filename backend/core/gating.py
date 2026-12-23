"""core/gating.py — ゲート（母集団の切り出し）。形に入っている細胞を求めるのは core/gatemask.py。

★座標系
    ゲート頂点は **analysis space**（蛍光12ch=補正済み / scatter・Time=raw、
    単位はリニアチャネル値）で保持する。display space（logicle/asinh）には
    絶対に依存しない。したがって:

      - 表示変換（W, cofactor, 軸種別）を変えても **ゲートは動かない**
      - 補正行列を変えると **ゲートは正当に動く**（FlowJo と同じ挙動）
        → ゲートに引いた時点の ``comp_key`` を記録し、現在の行列と違えば
          `check_comp_keys()` が警告を返す。scatter 軸のみのゲートは
          補正の影響を受けないので警告しない。

★階層
    子ゲートは親マスクの True インデックス上でのみ計算する。
    全イベントに対して毎回計算しない。
    実測: 10^7 イベント・3段（親が 0.14%）で 18.4ms。全点計算だと 215.4ms（11.7倍）。
"""

from __future__ import annotations

import inspect
from functools import partial
from typing import (Any, Collection, Iterable, Literal, Mapping, Protocol, Sequence,
                    runtime_checkable)

import numpy as np

from .channels import role_of_name
from .gatemask import (
    boolean_mask,
    ellipse_mask,
    polygon_mask,
    quadrant_masks,
    range_mask,
    rect_mask,
)

GateType = Literal["rect", "polygon", "ellipse", "range", "quadrant", "boolean", "events"]

# ワークスペースJSON の type 文字列ゆらぎ吸収。
# `.Experiment` は "Polygon"/"Rectangle"、GatingML は "RectangleGate"/"PolygonGate" と書く。
_TYPE_ALIASES: dict[str, str] = {
    "rect": "rect",
    "rectangle": "rect",
    "rectanglegate": "rect",
    "poly": "polygon",
    "polygon": "polygon",
    "polygongate": "polygon",
    "ellipse": "ellipse",
    "ellipsoid": "ellipse",
    "ellipsoidgate": "ellipse",
    "oval": "ellipse",
    "range": "range",
    "interval": "range",
    "intervalgate": "range",
    "histogram": "range",
    "1d": "range",
    "quadrant": "quadrant",
    "quad": "quadrant",
    "quadrantgate": "quadrant",
    "boolean": "boolean",
    "bool": "boolean",
    "booleangate": "boolean",
    "events": "events",
}


@runtime_checkable
class EventStoreLike(Protocol):
    """`core/store.py` の EventStore が満たすべき最小契約。

    gating は store の実装に依存しない。ここに書いた3メソッドだけを使う。
    `put_mask` / `get_mask` / `meta` / `raw` は **あれば使う**（無くても動く）。

    マスクのキャッシュを持つ store は `get_mask(sample_id, gate_id, comp_key=...)` /
    `put_mask(sample_id, gate_id, mask, comp_key=...)` の形で comp_key を
    受け取ること。マスクは analysis space の上の値なので、補正が違えば別物になる。
    受け取らない store には従来どおり comp_key 無しで呼ぶ（キャッシュを
    comp_key で分けるかは store 側の責任になる）。
    """

    def column(self, sample_id: str, ch_name: str, comp_key: str | None = None) -> np.ndarray:
        """analysis space の1列を $PnN 名で返す。★インデックス指定は禁止。"""
        ...


# ---------------------------------------------------------------------------
# ゲート dict（ワークスペース JSON の形）の読み取り
# ---------------------------------------------------------------------------


def normalize_gate_type(gate: Mapping[str, Any]) -> str:
    """type 文字列を rect/polygon/ellipse/range/quadrant/boolean に正規化する。"""
    raw = gate.get("type")
    if raw is None:
        raise ValueError(f"gate に type が無い: id={gate.get('id')!r}")
    key = str(raw).strip().lower().replace("_", "").replace("-", "").replace(" ", "")
    if key not in _TYPE_ALIASES:
        raise ValueError(f"未知のゲート種別: {raw!r}（id={gate.get('id')!r}）")
    return _TYPE_ALIASES[key]


def gate_channels(gate: Mapping[str, Any]) -> list[str]:
    """ゲートが参照するチャネル名（$PnN）。boolean は空リスト。"""
    ch = gate.get("channels") or []
    if isinstance(ch, str):
        ch = [ch]
    return [str(c) for c in ch]


def _need_channels(gate: Mapping[str, Any], k: int) -> list[str]:
    ch = gate_channels(gate)
    if len(ch) < k:
        raise ValueError(
            f"gate {gate.get('id')!r} ({gate.get('type')!r}) は channels が {k} 個必要"
            f"（{len(ch)} 個しかない）"
        )
    return ch[:k]


def _rect_bounds(gate: Mapping[str, Any]) -> tuple[float, float, float, float]:
    """rect の (xmin, xmax, ymin, ymax) を取り出す。

    次の3通りを受け付ける:
      1. "xmin"/"xmax"/"ymin"/"ymax"
      2. "vertices": 4隅（`.Experiment` の Rectangle はこの形。順序は問わない）
      3. "bounds": {"x","y","w","h"}
    """
    if all(k in gate for k in ("xmin", "xmax", "ymin", "ymax")):
        return (
            float(gate["xmin"]),
            float(gate["xmax"]),
            float(gate["ymin"]),
            float(gate["ymax"]),
        )
    verts = gate.get("vertices")
    if verts:
        V = np.asarray(verts, dtype=np.float64)
        if V.ndim != 2 or V.shape[1] != 2 or V.shape[0] < 2:
            raise ValueError(f"rect の vertices が不正: id={gate.get('id')!r}")
        return (
            float(V[:, 0].min()),
            float(V[:, 0].max()),
            float(V[:, 1].min()),
            float(V[:, 1].max()),
        )
    b = gate.get("bounds")
    if isinstance(b, Mapping):
        x0 = float(b["x"])
        y0 = float(b["y"])
        return (x0, x0 + float(b["w"]), y0, y0 + float(b["h"]))
    raise ValueError(f"rect のジオメトリが読めない: id={gate.get('id')!r}")


def _ellipse_params(gate: Mapping[str, Any]) -> tuple[float, float, float, float, float]:
    if "center" in gate:
        cx, cy = (float(v) for v in gate["center"])
    else:
        cx, cy = float(gate["cx"]), float(gate["cy"])
    if "radii" in gate:
        rx, ry = (float(v) for v in gate["radii"])
    else:
        rx, ry = float(gate["rx"]), float(gate["ry"])
    ang = gate.get("angle_rad")
    if ang is None:
        ang = gate.get("angle", 0.0)
    return cx, cy, rx, ry, float(ang)


def _open_sides(gate: Mapping[str, Any]) -> frozenset[str]:
    """枠の端まで引いた側（"x-" "x+" "y-" "y+"）。

    対数の軸では 0 以下の細胞が下の端に並ぶ。端まで囲んだゲートは、そこに見えている
    細胞も含む。どこまで引いたかは引いたときに決まり、あとで軸を変えても変わらない。
    """
    return frozenset(str(s) for s in gate.get("open") or ())


def _onto_edge(v: np.ndarray, corners: np.ndarray, low: bool, high: bool) -> np.ndarray:
    """開いている側の外にある値を、図形の端に寄せる（端は内側として扱う）。"""
    if not (low or high):
        return v
    lo, hi = float(corners.min()), float(corners.max())
    return np.clip(np.asarray(v, dtype=np.float64), lo if low else None,
                   np.nextafter(hi, lo) if high else None)


def _range_bounds(gate: Mapping[str, Any]) -> tuple[float, float]:
    if "range" in gate:
        lo, hi = gate["range"]
        return (
            -np.inf if lo is None else float(lo),
            np.inf if hi is None else float(hi),
        )
    lo = gate.get("min", gate.get("lo"))
    hi = gate.get("max", gate.get("hi"))
    if lo is None and hi is None:
        raise ValueError(f"range のジオメトリが読めない: id={gate.get('id')!r}")
    return (
        -np.inf if lo is None else float(lo),
        np.inf if hi is None else float(hi),
    )


def _parse_operand(token: Any) -> tuple[str, bool]:
    """boolean の operand を (gate_id, negate) に分解する。

    "g4" -> ("g4", False) / "!g5" -> ("g5", True)
    {"gate": "g5", "negate": True} も受け付ける。
    """
    if isinstance(token, Mapping):
        gid = str(token.get("gate") or token.get("id"))
        return gid, bool(token.get("negate", False))
    s = str(token).strip()
    neg = False
    while s.startswith("!") or s.startswith("~"):
        neg = not neg
        s = s[1:].strip()
    if not s:
        raise ValueError("boolean の operand が空")
    return s, neg


def _boolean_operands(gate: Mapping[str, Any]) -> list[tuple[str, bool]]:
    ops = gate.get("operands")
    if ops is None:
        ops = gate.get("gates")
    if not ops:
        raise ValueError(f"boolean ゲートに operands が無い: id={gate.get('id')!r}")
    if isinstance(ops, (str, Mapping)):
        ops = [ops]
    return [_parse_operand(t) for t in ops]


def gate_applies_to(gate: Mapping[str, Any], sample_id: str,
                    channels: Collection[str] | None = None) -> bool:
    """このゲートをこのサンプルに当てるか。

    `applies_to`（"all" もしくは sample_id のリスト）と、`channels`（サンプルが持つ
    チャネル。渡したときだけ）で決める。機種の違うサンプルを一緒に開いていると、
    ゲートの軸を持たないサンプルが混ざる。そこには「当てない」だけで、失敗ではない。
    """
    if channels is not None and missing_channels(gate, channels):
        return False
    a = gate.get("applies_to", "all")
    if a is None or a == "all" or a == "*":
        return True
    if isinstance(a, str):
        return a == sample_id
    return sample_id in set(a)


# --- グループ・サンプルごとの違い -------------------------------------------
#
# ゲートの形はふつう全サンプルで同じ。``variants`` に
#   {"group:<グループのid>" | "<sample_id>": {形のキー: 値}}
# を足すと、そのグループ・サンプルでだけ別の形になる（サンプルの方が優先）。
# ``only_group`` は、そのグループにだけ当てるゲートであることを表す。

#: ``variants`` に入れられるキー（位置と、引いた時点の補正）。
SHAPE_KEYS = ("vertices", "corners", "xmin", "xmax", "ymin", "ymax", "cx", "cy", "rx", "ry",
              "angle_rad", "angle", "lo", "hi", "split", "xsplit", "ysplit", "open", "holes", "comp_key")
GROUP_PREFIX = "group:"


def for_sample(gate: Mapping[str, Any], sample_id: str,
               group_id: str | None = None) -> Mapping[str, Any]:
    """そのサンプルに使う形にしたゲート（違いが無ければ、渡されたものをそのまま返す）。"""
    only = gate.get("only_group")
    if only and only != group_id:
        return {**gate, "applies_to": []}
    variants = gate.get("variants")
    if not variants:
        return gate
    shape = variants.get(sample_id)
    if shape is None and group_id:
        shape = variants.get(GROUP_PREFIX + group_id)
    if not shape:
        return gate
    # ★形は丸ごと入れ替える（重ねるだけだと、違う形の頂点や角が混ざる）
    return {**{k: v for k, v in gate.items() if k not in SHAPE_KEYS}, **shape}


def depends_on_group(gate: Mapping[str, Any]) -> bool:
    """サンプルのグループが変わると、結果が変わり得るゲートか。"""
    return bool(gate.get("only_group")) or any(
        k.startswith(GROUP_PREFIX) for k in gate.get("variants") or ())


def split_group(gate: Mapping[str, Any], group_id: str,
                members: Sequence[str]) -> dict[str, Any]:
    """無くなるグループの違いを、その時点のメンバーそれぞれの違いに書き直す（結果は変わらない）。"""
    out = dict(gate)
    if out.get("only_group") == group_id:
        del out["only_group"]
        out["applies_to"] = [s for s in members if gate_applies_to(gate, s)]
    variants = dict(out.get("variants") or {})
    shape = variants.pop(GROUP_PREFIX + group_id, None)
    if shape is not None:
        for sid in members:
            variants.setdefault(sid, dict(shape))
        out["variants"] = variants
    return out


def forget_sample(gate: Mapping[str, Any], sample_id: str) -> Mapping[str, Any]:
    """閉じたサンプルへの言及を消す（違いが無ければ、渡されたものをそのまま返す）。"""
    applies, variants = gate.get("applies_to"), gate.get("variants") or {}
    listed = isinstance(applies, (list, tuple)) and sample_id in applies
    if not listed and sample_id not in variants:
        return gate
    out = dict(gate)
    if listed:
        out["applies_to"] = [s for s in applies if s != sample_id]
    if sample_id in variants:
        out["variants"] = {k: v for k, v in variants.items() if k != sample_id}
    return out


def of_open_samples(gates: Iterable[Mapping[str, Any]],
                    samples: Collection[str]) -> list[Mapping[str, Any]]:
    """開いていないサンプルへの言及を消したゲート。

    1個ずつ選んだ細胞の集団は、ほかのサンプルでは意味を持たないので、その下のゲートごと無くなる。
    """
    gates = list(gates)
    named = {s for g in gates for s in (
        *(g["applies_to"] if isinstance(g.get("applies_to"), (list, tuple)) else ()),
        *(k for k in g.get("variants") or () if not k.startswith(GROUP_PREFIX)))}
    lost = named - set(samples)
    if not lost:
        return gates
    dead = {g["id"] for g in gates if g.get("type") == "events" and lost & set(g.get("applies_to") or ())}
    size = -1
    while len(dead) != size:
        size = len(dead)
        dead |= {g["id"] for g in gates if g.get("parent") in dead
                 or (g.get("type") == "boolean" and any(r in dead for r, _ in _boolean_operands(g)))}
    out = [g for g in gates if g["id"] not in dead]
    for sid in lost:
        out = [forget_sample(g, sid) for g in out]
    return out


def missing_channels(gate: Mapping[str, Any], channels: Collection[str]) -> list[str]:
    """ゲートの軸のうち、サンプルが持っていないもの。"""
    if str(gate.get("type", "")).lower() == "boolean":
        return []
    return [str(c) for c in gate.get("channels") or () if str(c) not in channels]


def _channels_of(store: Any, sample_id: str) -> frozenset[str] | None:
    """サンプルのチャネル名（知らない store なら None）。"""
    names = getattr(store, "channel_names", None)
    return frozenset(names(sample_id)) if callable(names) else None


# ---------------------------------------------------------------------------
# 1ゲートの適用
# ---------------------------------------------------------------------------


def _n_events(store: Any, sample_id: str, comp_key: str | None = None) -> int:
    """store から総イベント数を得る。store の実装差を吸収する。"""
    fn = getattr(store, "n_events", None)
    if callable(fn):
        try:
            return int(fn(sample_id))
        except TypeError:
            pass
    meta_fn = getattr(store, "meta", None)
    if callable(meta_fn):
        try:
            n = getattr(meta_fn(sample_id), "n_events", None)
            if n is not None:
                return int(n)
        except Exception:  # noqa: BLE001 — store 未実装機能へのフォールバック
            pass
    raw_fn = getattr(store, "raw", None)
    if callable(raw_fn):
        try:
            return int(raw_fn(sample_id).shape[0])
        except Exception:  # noqa: BLE001
            pass
    ana_fn = getattr(store, "analysis", None)
    if callable(ana_fn):
        return int(ana_fn(sample_id, comp_key).shape[0])
    raise RuntimeError(
        f"store からイベント数を取得できない: {type(store).__name__}"
        "（n_events / meta / raw / analysis のいずれかが必要）"
    )


def _columns(
    store: Any,
    sample_id: str,
    names: Sequence[str],
    comp_key: str | None,
    idx: np.ndarray | None,
) -> list[np.ndarray]:
    """必要な列だけ store から取り、親の True インデックスに絞って返す。"""
    cols: list[np.ndarray] = []
    for nm in names:
        col = store.column(sample_id, nm, comp_key)
        col = np.asarray(col)
        cols.append(col if idx is None else col[idx])
    return cols


def apply_gate(
    store: Any,
    sample_id: str,
    gate: Mapping[str, Any],
    parent_mask: np.ndarray | None,
    comp_key: str | None,
    *,
    masks: Mapping[str, np.ndarray] | None = None,
) -> np.ndarray:
    """1つのゲートを評価して全イベント長の bool マスクを返す。

    ★子ゲートは親マスクの True インデックス上でのみ計算する。
      全イベントに対して毎回計算しない（階層が深いほど効く）。
      返り値は必ず全イベント長で、親で False の位置は False。

    Parameters
    ----------
    store : EventStoreLike
        `column(sample_id, ch_name, comp_key)` を持つもの。
    gate : dict
        ワークスペース JSON の gates[] の要素。
    parent_mask : np.ndarray | None
        親母集団の bool マスク。None ならルート（全イベント）。
    comp_key : str | None
        使用する補正行列のキー。store.column にそのまま渡す。
    masks : dict[gate_id, mask], optional
        **契約への追加**（キーワード専用・既定 None）。type="boolean" のときだけ
        必要で、operands が指すゲートの既計算マスクを渡す。位置引数は変えていない。

    Notes
    -----
    ゲート頂点は analysis space。display 変換は一切適用しない。
    """
    gtype = normalize_gate_type(gate)
    n = _n_events(store, sample_id, comp_key)

    if parent_mask is not None:
        parent_mask = np.asarray(parent_mask, dtype=bool)
        if parent_mask.shape[0] != n:
            raise ValueError(
                f"parent_mask の長さ {parent_mask.shape[0]} がイベント数 {n} と違う"
                f"（gate={gate.get('id')!r}）"
            )
        if not parent_mask.any():
            return np.zeros(n, dtype=bool)
        idx = np.flatnonzero(parent_mask)
    else:
        idx = None

    # --- boolean は store を読まない（他ゲートのマスクの合成のみ） ---------
    if gtype == "boolean":
        operands = _boolean_operands(gate)
        if masks is None:
            raise ValueError(
                f"boolean ゲート {gate.get('id')!r} の評価には masks= が必要"
                f"（operands={[o for o, _ in operands]}）"
            )
        parts: list[np.ndarray] = []
        for gid, neg in operands:
            if gid not in masks:
                raise KeyError(
                    f"boolean ゲート {gate.get('id')!r} の operand {gid!r} のマスクが未計算"
                )
            m = np.asarray(masks[gid], dtype=bool)
            if m.shape[0] != n:
                raise ValueError(f"operand {gid!r} のマスク長 {m.shape[0]} != {n}")
            parts.append(~m if neg else m)
        op = str(gate.get("op", "and")).lower()
        sub = boolean_mask(op, parts)  # type: ignore[arg-type]
        if parent_mask is not None:
            sub = sub & parent_mask
        return sub

    # --- 1個ずつ選んだ細胞（画像やウェルから）-----------------------------
    if gtype == "events":
        at = np.asarray(gate.get("events") or (), dtype=np.int64)
        out = np.zeros(n, dtype=bool)
        out[at[(at >= 0) & (at < n)]] = True
        return out if parent_mask is None else out & parent_mask

    # --- ジオメトリゲート -------------------------------------------------
    sides = _open_sides(gate)
    if gtype == "range":
        (ch,) = _need_channels(gate, 1)
        (col,) = _columns(store, sample_id, [ch], comp_key, idx)
        lo, hi = _range_bounds(gate)
        sub = range_mask(col, -np.inf if "x-" in sides else lo, np.inf if "x+" in sides else hi)
        for a, b in gate.get("holes") or ():               # 途中の、除くところ
            sub &= ~((col >= float(a)) & (col <= float(b)))
    elif gtype == "rect":
        chx, chy = _need_channels(gate, 2)
        cx_col, cy_col = _columns(store, sample_id, [chx, chy], comp_key, idx)
        xmin, xmax, ymin, ymax = _rect_bounds(gate)
        sub = rect_mask(cx_col, cy_col,
                        -np.inf if "x-" in sides else xmin, np.inf if "x+" in sides else xmax,
                        -np.inf if "y-" in sides else ymin, np.inf if "y+" in sides else ymax)
    elif gtype == "polygon":
        chx, chy = _need_channels(gate, 2)
        cx_col, cy_col = _columns(store, sample_id, [chx, chy], comp_key, idx)
        verts = gate.get("vertices")
        if verts is None:
            raise ValueError(f"polygon に vertices が無い: id={gate.get('id')!r}")
        V = np.asarray(verts, dtype=np.float64)
        sub = polygon_mask(_onto_edge(cx_col, V[:, 0], "x-" in sides, "x+" in sides),
                           _onto_edge(cy_col, V[:, 1], "y-" in sides, "y+" in sides), V)
    elif gtype == "ellipse":
        chx, chy = _need_channels(gate, 2)
        cx_col, cy_col = _columns(store, sample_id, [chx, chy], comp_key, idx)
        ecx, ecy, erx, ery, ang = _ellipse_params(gate)
        sub = ellipse_mask(cx_col, cy_col, ecx, ecy, erx, ery, ang)
    elif gtype == "quadrant":
        chx, chy = _need_channels(gate, 2)
        cx_col, cy_col = _columns(store, sample_id, [chx, chy], comp_key, idx)
        split = gate.get("split")
        if split is not None:
            xs, ys = float(split[0]), float(split[1])
        else:
            xs, ys = float(gate["xsplit"]), float(gate["ysplit"])
        which = gate.get("quadrant") or gate.get("q")
        if which is None:
            raise ValueError(
                f"quadrant ゲート {gate.get('id')!r} は どの象限か（\"quadrant\": \"Q1\"..\"Q4\"）"
                "を指定する必要がある"
            )
        qs = quadrant_masks(cx_col, cy_col, xs, ys)
        key = str(which).upper()
        if key not in qs:
            raise ValueError(f"quadrant は Q1〜Q4 のいずれか（{which!r} が渡された）")
        sub = qs[key]
    else:  # pragma: no cover — normalize_gate_type が弾く
        raise ValueError(f"未対応のゲート種別: {gtype}")

    if idx is None:
        return sub
    out = np.zeros(n, dtype=bool)
    out[idx] = sub
    return out


# ---------------------------------------------------------------------------
# ゲート木
# ---------------------------------------------------------------------------


def _gate_deps(gate: Mapping[str, Any]) -> list[str]:
    """このゲートの評価に先立って必要なゲートID（親 + boolean の operands）。"""
    deps: list[str] = []
    parent = gate.get("parent")
    if parent:
        deps.append(str(parent))
    try:
        if normalize_gate_type(gate) == "boolean":
            deps.extend(gid for gid, _ in _boolean_operands(gate))
    except ValueError:
        pass
    return deps


def resolve_tree(gates: Sequence[Mapping[str, Any]]) -> list[str]:
    """親→子の順に並べたゲートID列を返す。循環参照は ValueError。

    boolean ゲートの operands も依存として扱う（operand が先に計算される順になる）。
    同一 id の重複、存在しない親/operand の参照も ValueError。
    """
    by_id: dict[str, Mapping[str, Any]] = {}
    order_in: list[str] = []
    for g in gates:
        gid = g.get("id")
        if gid is None:
            raise ValueError("id を持たない gate がある")
        gid = str(gid)
        if gid in by_id:
            raise ValueError(f"ゲートIDが重複している: {gid!r}")
        by_id[gid] = g
        order_in.append(gid)

    deps: dict[str, list[str]] = {}
    for gid, g in by_id.items():
        d = _gate_deps(g)
        for x in d:
            if x not in by_id:
                raise ValueError(f"ゲート {gid!r} が存在しないゲート {x!r} を参照している")
            if x == gid:
                raise ValueError(f"ゲート {gid!r} が自分自身を参照している（循環参照）")
        deps[gid] = d

    # 入力順を保つ深さ優先の topological sort（安定・決定的）
    WHITE, GRAY, BLACK = 0, 1, 2
    color: dict[str, int] = {gid: WHITE for gid in by_id}
    out: list[str] = []

    def visit(gid: str, stack: list[str]) -> None:
        c = color[gid]
        if c == BLACK:
            return
        if c == GRAY:
            cyc = stack[stack.index(gid) :] + [gid]
            raise ValueError("ゲートの循環参照: " + " -> ".join(cyc))
        color[gid] = GRAY
        stack.append(gid)
        for d in deps[gid]:
            visit(d, stack)
        stack.pop()
        color[gid] = BLACK
        out.append(gid)

    for gid in order_in:
        visit(gid, [])
    return out


def _descendants(gates: Sequence[Mapping[str, Any]], roots: Iterable[str]) -> set[str]:
    """指定ゲートとその子孫（parent 連鎖 + boolean で参照しているもの）の集合。"""
    children: dict[str, list[str]] = {}
    for g in gates:
        for d in _gate_deps(g):
            children.setdefault(d, []).append(str(g["id"]))
    seen: set[str] = set()
    stack = list(roots)
    while stack:
        gid = stack.pop()
        if gid in seen:
            continue
        seen.add(gid)
        stack.extend(children.get(gid, []))
    return seen


def _dependencies(gates: Sequence[Mapping[str, Any]], roots: Iterable[str]) -> set[str]:
    """指定ゲートと、その評価に先立って要る祖先（parent 連鎖 + boolean の operand）。

    :func:`_descendants` の逆向き。`recompute(need=...)` が「この1枚のプロットに
    要るゲートだけ」に木を刈り込むために使う。
    """
    by_id = {str(g["id"]): g for g in gates}
    seen: set[str] = set()
    stack = [str(r) for r in roots]
    while stack:
        gid = stack.pop()
        if gid in seen or gid not in by_id:
            continue
        seen.add(gid)
        stack.extend(_gate_deps(by_id[gid]))
    return seen


def _accepts_comp_key(fn: Any) -> bool:
    """その呼び出し可能オブジェクトが ``comp_key=`` を受け取れるか。

    store のマスクキャッシュは comp_key で分かれている**べき**だが、契約上
    get_mask / put_mask 自体が任意なので、最小実装の store（テスト用の
    :class:`_ArrayStore` など）に comp_key を渡すと TypeError になる。
    渡してよいかを署名で見てから決める。
    """
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):     # C 実装など署名が取れないもの
        return False
    if "comp_key" in params:
        return True
    return any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values())


def recompute(
    store: Any,
    sample_id: str,
    gates: Sequence[Mapping[str, Any]],
    comp_key: str | None,
    only: Sequence[str] | None = None,
    need: Sequence[str] | None = None,
) -> dict[str, np.ndarray]:
    """ゲート木を親から順に評価し {gate_id: 全イベント長 bool マスク} を返す。

    - `only` 指定時は **そのゲートと子孫のみ** 再計算する。再計算しない祖先の
      マスクは `store.get_mask(sample_id, gate_id, comp_key)` から取り、
      無ければその場で計算する。
    - `need` 指定時は **そのゲートと祖先（+ boolean の operand）だけ** を評価し、
      結果もその範囲に絞る。1枚のプロットに要るのは1ゲートなので、そのために
      木全体を回さない（api/deps.mask_for が使う）。
    - `store.put_mask(sample_id, gate_id, mask, comp_key)` があれば結果を書き戻す。
    - このサンプルに当てないゲート（:func:`gate_applies_to`）は **結果に含めない**。
      その子孫も（親マスクが取れないので）スキップする。

    ★マスクの読み書きには comp_key を必ず渡す（受け取れる store なら）。
      渡さないと、別の補正の下で計算したマスクを祖先として使ったり、
      明示 comp_key 指定の計算結果で現在のキャッシュを汚したりする。
    """
    if comp_key is None:
        # ★None は「現在の comp_key」。入口で1度だけ解決して、この呼び出しの間は
        #   同じ analysis space を見続ける。都度解決すると、途中で PUT /api/comp が
        #   入ったときに木の上半分と下半分が別の空間になる。
        #   comp_key を知らない store（テスト用の最小実装）は None のまま。
        comp_key = getattr(store, "comp_key", None)

    by_id = {str(g["id"]): g for g in gates}
    order = resolve_tree(gates)

    target: set[str] | None = None
    if only is not None:
        missing = [g for g in only if g not in by_id]
        if missing:
            raise ValueError(f"only に存在しないゲートID: {missing}")
        target = _descendants(gates, [str(g) for g in only])

    if need is not None:
        unknown = [g for g in need if g not in by_id]
        if unknown:
            raise ValueError(f"need に存在しないゲートID: {unknown}")
        keep = _dependencies(gates, [str(g) for g in need])
        order = [gid for gid in order if gid in keep]

    get_mask = getattr(store, "get_mask", None)
    put_mask = getattr(store, "put_mask", None)
    if callable(get_mask) and _accepts_comp_key(get_mask):
        get_mask = partial(get_mask, comp_key=comp_key)
    if callable(put_mask) and _accepts_comp_key(put_mask):
        put_mask = partial(put_mask, comp_key=comp_key)

    computed: dict[str, np.ndarray] = {}
    skipped: set[str] = set()
    result: dict[str, np.ndarray] = {}

    channels = _channels_of(store, sample_id)
    for gid in order:
        g = by_id[gid]
        if not gate_applies_to(g, sample_id, channels):
            skipped.add(gid)
            continue
        deps = _gate_deps(g)
        if any(d in skipped for d in deps):
            skipped.add(gid)
            continue

        parent = g.get("parent")
        parent_mask = computed.get(str(parent)) if parent else None

        reuse = target is not None and gid not in target
        if reuse and callable(get_mask):
            cached = get_mask(sample_id, gid)
            if cached is not None:
                m = np.asarray(cached, dtype=bool)
                computed[gid] = m
                result[gid] = m
                continue

        m = apply_gate(store, sample_id, g, parent_mask, comp_key, masks=computed)
        computed[gid] = m
        result[gid] = m
        if callable(put_mask):
            put_mask(sample_id, gid, m)

    return result


# ---------------------------------------------------------------------------
# comp_key の整合性チェック
# ---------------------------------------------------------------------------

def _is_fluor(name: str, fluor_channels: set[str] | None) -> bool:
    if fluor_channels is not None:
        return name in fluor_channels
    return role_of_name(name) in ("fluor", "detector")


def check_comp_keys(
    gates: Sequence[Mapping[str, Any]],
    comp_key: str | None,
    fluor_channels: set[str] | None = None,
    in_use: set[str] | None = None,
) -> list[dict[str, Any]]:
    """ゲートに記録された comp_key と現在の comp_key を突き合わせて警告を返す。

    補正行列を変えるとゲートは **正当に動く**（FlowJo も同じ）。動くこと自体は
    バグではないので再計算はするが、実験者が気づけるように UI に警告を出す。

    ★scatter 軸のみのゲート（FSC/SSC）は補正の影響を受けないので警告しない。
      `.Experiment` から取り込む P1(FSC-A×SSC-A) / P2(SSC-W×SSC-H) がこれに当たる。

    Parameters
    ----------
    fluor_channels : set[str], optional
        蛍光チャネル名（$PnN）の集合。`core/channels.classify_channels()` から渡すのが正。
        None のときは名前から決めた役割（core/channels.py）で代用する。
    in_use : set[str], optional
        いま使っている行列の鍵の集合（グループ別の補正があるとき）。
        省略すると ``{comp_key}``。

    Returns
    -------
    list[dict]
        [{"gate_id", "name", "code": "COMP_KEY_MISMATCH", "gate_comp_key",
          "current_comp_key", "channels": [...]}]
    """
    warnings: list[dict[str, Any]] = []
    in_use = {comp_key} if in_use is None else {comp_key, *in_use}
    for g in gates:
        recorded = g.get("comp_key")
        if recorded is None or recorded in in_use:
            continue
        chans = gate_channels(g)
        if not any(_is_fluor(c, fluor_channels) for c in chans):
            continue  # scatter / Time のみ → 補正非依存
        warnings.append(
            {
                "gate_id": str(g.get("id")),
                "name": g.get("name"),
                "code": "COMP_KEY_MISMATCH",
                "gate_comp_key": recorded,
                "current_comp_key": comp_key,
                "channels": chans,
                "detail": (
                    "このゲートは別の補正行列の下で引かれている。"
                    "補正を変えるとゲート内の母集団は正当に変化する。"
                ),
            }
        )
    return warnings
