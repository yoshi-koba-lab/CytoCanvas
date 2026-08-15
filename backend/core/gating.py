"""core/gating.py — ゲート（母集団の切り出し）

設計書 `docs/ARCHITECTURE.md` §4.5 の契約実装。

★座標系（§3.1）
    ゲート頂点は **analysis space**（蛍光12ch=補正済み / scatter・Time=raw、
    単位はリニアチャネル値）で保持する。display space（logicle/asinh）には
    絶対に依存しない。したがって:

      - 表示変換（W, cofactor, 軸種別）を変えても **ゲートは動かない**
      - 補正行列を変えると **ゲートは正当に動く**（FlowJo と同じ挙動）
        → ゲートに引いた時点の ``comp_key`` を記録し、現在の行列と違えば
          `check_comp_keys()` が警告を返す。scatter 軸のみのゲートは
          補正の影響を受けないので警告しない。

★性能（実測。numpy 1.26.4 / Apple Silicon）
    10^6 点   polygon(6頂点)     10.7〜15.7ms  ← matplotlib.path は 24.3ms
              polygon(20頂点, 小)  2.4ms       ← bbox 絞り込み。絞らないと 47.9ms
              polygon(50頂点, 小)  2.2ms       ← 絞らないと 72.0ms
    10^7 点   polygon(6頂点) 128.3ms / rect 3.2ms / quadrant 5.4ms /
              ellipse 58.7ms / pack 0.4ms(1.25MB) / unpack 0.5ms

    多角形内外判定は ray casting（crossing number）を **辺ループ × 全点ベクトル化**
    で実装した。Python ループは頂点数だけで、点数には依存しない。
    matplotlib.path より速く、`Path.contains_points` との差分テストで
    **完全一致**（10^6 一様乱数点 + ランダム多角形200個/計2000万点で差分0件。
    自己交差・凹形・NaN/Inf を含む）。matplotlib には依存しない
    （設計書 §10 の依存リストにも入っていない。テスト時のオラクルとしてのみ使う）。

★階層（§8.5 R7）
    子ゲートは親マスクの True インデックス上でのみ計算する。
    全イベントに対して毎回計算しない。
    実測: 10^7 イベント・3段（親が 0.14%）で 18.4ms。全点計算だと 215.4ms（11.7倍）。

受入テスト（§7 段階3。`_selftest()` に実装）
    reference/experiment_gates.json の P1 を All.fcs に適用して 4583/10000 = 45.83%、
    その中で P2 が 4136 = 90.25% of P1。
"""

from __future__ import annotations

import inspect
from functools import partial
from typing import Any, Iterable, Literal, Mapping, Protocol, Sequence, runtime_checkable

import numpy as np

__all__ = [
    "GateType",
    "EventStoreLike",
    "rect_mask",
    "polygon_mask",
    "ellipse_mask",
    "range_mask",
    "interval_mask",
    "quadrant_masks",
    "boolean_mask",
    "apply_gate",
    "resolve_tree",
    "recompute",
    "pack",
    "unpack",
    "gate_applies_to",
    "check_comp_keys",
    "gate_channels",
    "normalize_gate_type",
]

GateType = Literal["rect", "polygon", "ellipse", "range", "quadrant", "boolean"]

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
}

# bbox 事前絞り込みを有効にするイベント数の下限。
# これ未満は全体でも 1ms 未満なので絞り込みのオーバーヘッドの方が大きい。
_BBOX_MIN_EVENTS = 65536
# 候補率がこれを超えるなら絞り込んでも得しないので全点で回す。
_BBOX_MAX_FRACTION = 0.6


@runtime_checkable
class EventStoreLike(Protocol):
    """`core/store.py` の EventStore が満たすべき最小契約（§4.4）。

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
# 1. プリミティブ（全て analysis space の値を受け取る）
# ---------------------------------------------------------------------------


def rect_mask(
    x: np.ndarray,
    y: np.ndarray,
    xmin: float,
    xmax: float,
    ymin: float,
    ymax: float,
) -> np.ndarray:
    """矩形ゲート。境界は **両端含む**（閉区間）。

    xmin > xmax のように順序が逆でも入れ替えて受け付ける
    （UI のドラッグは右下→左上にも引けるため）。
    """
    x = np.asarray(x)
    y = np.asarray(y)
    if x.shape != y.shape:
        raise ValueError(f"x と y の長さが違う: {x.shape} vs {y.shape}")
    if xmin > xmax:
        xmin, xmax = xmax, xmin
    if ymin > ymax:
        ymin, ymax = ymax, ymin
    m = x >= xmin
    m &= x <= xmax
    m &= y >= ymin
    m &= y <= ymax
    return m


def polygon_mask(x: np.ndarray, y: np.ndarray, vertices: np.ndarray) -> np.ndarray:
    """多角形ゲート。ray casting（crossing number）をベクトル化。

    頂点は **analysis space**。閉多角形として扱う（最後の点と最初の点を自動で結ぶ。
    明示的に閉じた頂点列を渡しても重複頂点は無視される）。

    アルゴリズム: 各点から +x 方向に半直線を飛ばし、辺との交差回数の偶奇を取る。
    辺ごとのループ（頂点数だけ回る = 通常6〜50回）を全点ベクトル演算で回すので、
    Python ループの回数は点数に依存しない。

      crosses = (y1 > y) != (y2 > y)          # 半開区間 [y1, y2) 判定で頂点の二重計上を防ぐ
      xint    = x1 + (y - y1) * (x2-x1)/(y2-y1)
      inside ^= crosses & (x < xint)

    水平辺（y1 == y2）は crosses が恒偽なのでスキップする（0除算も回避）。

    境界上の点の扱いは crossing number の規約に従う（左辺・下辺は内、右辺・上辺は外）。
    実データでは頂点座標と完全一致する浮動小数点は発生しないため実害はない。

    ★事前に bbox で絞り込む。頂点数が多い小さいゲートで 20倍以上効く（実測）。
      bbox 外の点は必ず外側になる（閉多角形なので x < xmin 側の交差数は必ず偶数）ので
      絞り込みは厳密に安全。
    """
    x = np.asarray(x)
    y = np.asarray(y)
    if x.shape != y.shape:
        raise ValueError(f"x と y の長さが違う: {x.shape} vs {y.shape}")
    n = int(x.shape[0])

    V = np.asarray(vertices, dtype=np.float64)
    if V.ndim != 2 or V.shape[1] != 2:
        raise ValueError(f"vertices は (K, 2) でなければならない: shape={V.shape}")
    # 明示的に閉じている場合は末尾の重複を落とす
    if V.shape[0] >= 2 and V[0, 0] == V[-1, 0] and V[0, 1] == V[-1, 1]:
        V = V[:-1]
    if V.shape[0] < 3:
        # 点・線分は面積0。全て外側とする
        return np.zeros(n, dtype=bool)
    if not np.isfinite(V).all():
        raise ValueError("vertices に NaN/Inf が含まれる")

    if n == 0:
        return np.zeros(0, dtype=bool)

    xmin, ymin = V.min(axis=0)
    xmax, ymax = V.max(axis=0)

    if n >= _BBOX_MIN_EVENTS:
        cand = x >= xmin
        cand &= x <= xmax
        cand &= y >= ymin
        cand &= y <= ymax
        n_cand = int(np.count_nonzero(cand))
        if n_cand == 0:
            return np.zeros(n, dtype=bool)
        if n_cand <= _BBOX_MAX_FRACTION * n:
            out = np.zeros(n, dtype=bool)
            out[cand] = _ray_cast(x[cand], y[cand], V)
            return out
    return _ray_cast(x, y, V)


def _ray_cast(x: np.ndarray, y: np.ndarray, V: np.ndarray) -> np.ndarray:
    """crossing number 本体。V は閉じていない (K,2) float64、K>=3 を前提。"""
    # float32 のまま演算すると交差座標が丸めで揺れるので float64 に統一する
    xf = x.astype(np.float64, copy=False)
    yf = y.astype(np.float64, copy=False)
    vx = V[:, 0]
    vy = V[:, 1]
    wx = np.roll(vx, -1)
    wy = np.roll(vy, -1)

    inside = np.zeros(xf.shape[0], dtype=bool)
    for x1, y1, x2, y2 in zip(vx, vy, wx, wy):
        if y1 == y2:
            continue  # 水平辺は交差判定に寄与しない
        slope = (x2 - x1) / (y2 - y1)
        crosses = (y1 > yf) != (y2 > yf)
        xint = x1 + (yf - y1) * slope
        inside ^= crosses & (xf < xint)
    return inside


def ellipse_mask(
    x: np.ndarray,
    y: np.ndarray,
    cx: float,
    cy: float,
    rx: float,
    ry: float,
    angle_rad: float = 0.0,
) -> np.ndarray:
    """楕円ゲート。`angle_rad` は x 軸から反時計回りの長軸角。

    ((dx cosθ + dy sinθ)/rx)^2 + ((-dx sinθ + dy cosθ)/ry)^2 <= 1
    境界は含む。
    """
    x = np.asarray(x)
    y = np.asarray(y)
    if x.shape != y.shape:
        raise ValueError(f"x と y の長さが違う: {x.shape} vs {y.shape}")
    if rx <= 0 or ry <= 0:
        raise ValueError(f"半径は正でなければならない: rx={rx}, ry={ry}")
    dx = x.astype(np.float64, copy=False) - float(cx)
    dy = y.astype(np.float64, copy=False) - float(cy)
    if angle_rad:
        c = float(np.cos(angle_rad))
        s = float(np.sin(angle_rad))
        u = (dx * c + dy * s) / rx
        v = (-dx * s + dy * c) / ry
    else:
        u = dx / rx
        v = dy / ry
    u *= u
    v *= v
    u += v
    return u <= 1.0


def range_mask(x: np.ndarray, lo: float, hi: float) -> np.ndarray:
    """1次元ゲート（ヒストグラム用の interval ゲート）。境界は両端含む。

    lo/hi に None または ±inf を渡すと片側開区間になる。
    """
    x = np.asarray(x)
    lo_f = -np.inf if lo is None else float(lo)
    hi_f = np.inf if hi is None else float(hi)
    if lo_f > hi_f:
        lo_f, hi_f = hi_f, lo_f
    m = x >= lo_f
    m &= x <= hi_f
    return m


# `.Experiment` / GatingML では interval という呼び方をするので別名を用意する
interval_mask = range_mask


def quadrant_masks(
    x: np.ndarray, y: np.ndarray, xsplit: float, ysplit: float
) -> dict[str, np.ndarray]:
    """四分割ゲート。{"Q1": 左上, "Q2": 右上, "Q3": 左下, "Q4": 右下}。

    分割線上の点は「右」「上」側に入れる（x >= xsplit, y >= ysplit）。
    4つのマスクは互いに排他で、和が全イベントになる（分割を漏らさない）。
    """
    x = np.asarray(x)
    y = np.asarray(y)
    if x.shape != y.shape:
        raise ValueError(f"x と y の長さが違う: {x.shape} vs {y.shape}")
    right = x >= float(xsplit)
    up = y >= float(ysplit)
    left = ~right
    down = ~up
    return {
        "Q1": left & up,
        "Q2": right & up,
        "Q3": left & down,
        "Q4": right & down,
    }


def boolean_mask(op: Literal["and", "or", "not"], masks: Sequence[np.ndarray]) -> np.ndarray:
    """ブール演算。

    and / or は2個以上（1個ならそのまま）、not はちょうど1個を受け取る。
    """
    op_l = str(op).lower()
    if not masks:
        raise ValueError("masks が空")
    lens = {int(np.asarray(m).shape[0]) for m in masks}
    if len(lens) != 1:
        raise ValueError(f"マスクの長さが揃っていない: {sorted(lens)}")

    if op_l == "not":
        if len(masks) != 1:
            raise ValueError(f"not は1個のマスクを取る（{len(masks)}個渡された）")
        return ~np.asarray(masks[0], dtype=bool)
    if op_l == "and":
        out = np.array(masks[0], dtype=bool, copy=True)
        for m in masks[1:]:
            out &= np.asarray(m, dtype=bool)
        return out
    if op_l == "or":
        out = np.array(masks[0], dtype=bool, copy=True)
        for m in masks[1:]:
            out |= np.asarray(m, dtype=bool)
        return out
    raise ValueError(f"未知のブール演算: {op!r}（and/or/not のいずれか）")


# ---------------------------------------------------------------------------
# 2. ゲート dict（ワークスペースJSON §6）の読み取り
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


def gate_applies_to(gate: Mapping[str, Any], sample_id: str) -> bool:
    """`applies_to`（"all" もしくは sample_id のリスト）を評価する。"""
    a = gate.get("applies_to", "all")
    if a is None or a == "all" or a == "*":
        return True
    if isinstance(a, str):
        return a == sample_id
    return sample_id in set(a)


# ---------------------------------------------------------------------------
# 3. 1ゲートの適用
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
    """必要な列だけ store から取り、親の True インデックスに絞って返す（§8.5 R7）。"""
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
      全イベントに対して毎回計算しない（階層が深いほど効く。§8.5 R7）。
      返り値は必ず全イベント長で、親で False の位置は False。

    Parameters
    ----------
    store : EventStoreLike
        `column(sample_id, ch_name, comp_key)` を持つもの。
    gate : dict
        ワークスペースJSON §6 の gates[] 要素。
    parent_mask : np.ndarray | None
        親母集団の bool マスク。None ならルート（全イベント）。
    comp_key : str | None
        使用する補正行列のキー。store.column にそのまま渡す。
    masks : dict[gate_id, mask], optional
        **契約への追加**（キーワード専用・既定 None）。type="boolean" のときだけ
        必要で、operands が指すゲートの既計算マスクを渡す。§4.5 の位置引数は変えていない。

    Notes
    -----
    ゲート頂点は analysis space（§3.1）。display 変換は一切適用しない。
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

    # --- ジオメトリゲート -------------------------------------------------
    if gtype == "range":
        (ch,) = _need_channels(gate, 1)
        (col,) = _columns(store, sample_id, [ch], comp_key, idx)
        lo, hi = _range_bounds(gate)
        sub = range_mask(col, lo, hi)
    elif gtype == "rect":
        chx, chy = _need_channels(gate, 2)
        cx_col, cy_col = _columns(store, sample_id, [chx, chy], comp_key, idx)
        xmin, xmax, ymin, ymax = _rect_bounds(gate)
        sub = rect_mask(cx_col, cy_col, xmin, xmax, ymin, ymax)
    elif gtype == "polygon":
        chx, chy = _need_channels(gate, 2)
        cx_col, cy_col = _columns(store, sample_id, [chx, chy], comp_key, idx)
        verts = gate.get("vertices")
        if verts is None:
            raise ValueError(f"polygon に vertices が無い: id={gate.get('id')!r}")
        sub = polygon_mask(cx_col, cy_col, np.asarray(verts, dtype=np.float64))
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
# 4. ゲート木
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

    store のマスクキャッシュは comp_key で分かれている**べき**だが、§4.4 の契約上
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
    - `applies_to` がこのサンプルを含まないゲートは **結果に含めない**。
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

    for gid in order:
        g = by_id[gid]
        if not gate_applies_to(g, sample_id):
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
# 5. マスクの直列化（§4.4 で store が np.packbits で持つ）
# ---------------------------------------------------------------------------


def pack(mask: np.ndarray) -> bytes:
    """bool マスク -> ビットセット bytes（10^7 イベントで 1.25MB）。"""
    m = np.asarray(mask)
    if m.dtype != np.bool_:
        m = m.astype(bool)
    return np.packbits(m).tobytes()


def unpack(buf: bytes, n: int) -> np.ndarray:
    """`pack()` の逆。n はイベント数（パディングビットを捨てるのに必要）。"""
    arr = np.frombuffer(buf, dtype=np.uint8)
    need = (n + 7) // 8
    if arr.shape[0] < need:
        raise ValueError(f"バッファが短い: {arr.shape[0]} バイト、{need} バイト必要")
    return np.unpackbits(arr[:need], count=n).astype(bool)


# ---------------------------------------------------------------------------
# 6. comp_key の整合性チェック（§3.1）
# ---------------------------------------------------------------------------

# 蛍光チャネルの判定に使う既定のプレフィックス。
# ★本番では core/fcs.classify_channels() の結果を fluor_channels= で渡すこと。
_NON_FLUOR_PREFIXES = ("FSC", "SSC")


def _is_fluor(name: str, fluor_channels: set[str] | None) -> bool:
    if fluor_channels is not None:
        return name in fluor_channels
    up = name.upper()
    if up.startswith(_NON_FLUOR_PREFIXES):
        return False
    if up == "TIME" or up.startswith("TIME"):
        return False
    return True


def check_comp_keys(
    gates: Sequence[Mapping[str, Any]],
    comp_key: str | None,
    fluor_channels: set[str] | None = None,
) -> list[dict[str, Any]]:
    """ゲートに記録された comp_key と現在の comp_key を突き合わせて警告を返す（§3.1）。

    補正行列を変えるとゲートは **正当に動く**（FlowJo も同じ）。動くこと自体は
    バグではないので再計算はするが、実験者が気づけるように UI に警告を出す。

    ★scatter 軸のみのゲート（FSC/SSC）は補正の影響を受けないので警告しない。
      `.Experiment` から取り込む P1(FSC-A×SSC-A) / P2(SSC-W×SSC-H) がこれに当たる。

    Parameters
    ----------
    fluor_channels : set[str], optional
        蛍光チャネル名（$PnN）の集合。`core/fcs.classify_channels()` から渡すのが正。
        None のときは名前が FSC/SSC/Time で始まるかどうかで代用する。

    Returns
    -------
    list[dict]
        [{"gate_id", "name", "code": "COMP_KEY_MISMATCH", "gate_comp_key",
          "current_comp_key", "channels": [...]}]
    """
    warnings: list[dict[str, Any]] = []
    for g in gates:
        recorded = g.get("comp_key")
        if recorded is None or recorded == comp_key:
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


# ---------------------------------------------------------------------------
# 7. 自己テスト（★受入テスト: P1 = 45.83% / P2 = 90.25% of P1）
# ---------------------------------------------------------------------------


class _ArrayStore:
    """テスト用の最小 EventStore。`core/store.py` 完成前に gating を検証するため。"""

    def __init__(self, data: np.ndarray, names: Sequence[str]) -> None:
        self._data = np.asarray(data)
        self._names = list(names)
        # 本物の store と同じく comp_key ごとに分ける（補正が違えば別のマスク）
        self._masks: dict[tuple[str, str | None, str], np.ndarray] = {}

    def n_events(self, sample_id: str) -> int:
        return int(self._data.shape[0])

    def column(self, sample_id: str, ch_name: str, comp_key: str | None = None) -> np.ndarray:
        try:
            j = self._names.index(ch_name)
        except ValueError:
            raise KeyError(f"チャネルが無い: {ch_name!r}") from None
        return self._data[:, j]

    def put_mask(self, sample_id: str, gate_id: str, mask: np.ndarray,
                 comp_key: str | None = None) -> None:
        self._masks[(sample_id, comp_key, gate_id)] = mask

    def get_mask(self, sample_id: str, gate_id: str,
                 comp_key: str | None = None) -> np.ndarray | None:
        return self._masks.get((sample_id, comp_key, gate_id))


def _bd_gate_to_workspace(bd: Mapping[str, Any], parent: str | None) -> dict[str, Any]:
    """`.Experiment` 抽出形式 -> ワークスペースJSON 形式（自己テスト用の最小変換）。

    本番の変換は `core/bdexp.py` の担当。ここでは受入テストのためだけに使う。
    """
    return {
        "id": str(bd["id"]),
        "parent": parent,
        "name": bd["name"],
        "type": str(bd["type"]).lower(),
        "channels": [bd["x_param"], bd["y_param"]],
        "vertices": bd["vertices"],
        "space": "analysis",
        "applies_to": "all",
        "imported_from": f".Experiment:{bd['id']}",
    }


def _selftest() -> int:  # noqa: C901 — 検証項目を1か所にまとめる
    import json
    import os
    import sys
    import time

    here = os.path.dirname(os.path.abspath(__file__))
    root = os.path.abspath(os.path.join(here, "..", ".."))
    ref = os.path.join(root, "reference")
    fails: list[str] = []
    n_ok = 0

    def check(cond: bool, label: str, extra: str = "") -> None:
        nonlocal n_ok
        if cond:
            n_ok += 1
            print(f"  ok   {label}" + (f"  [{extra}]" if extra else ""))
        else:
            fails.append(label)
            print(f"  FAIL {label}" + (f"  [{extra}]" if extra else ""))

    print("== プリミティブ ==")
    x = np.array([0.0, 1.0, 2.0, 3.0, 4.0])
    y = np.array([0.0, 1.0, 2.0, 3.0, 4.0])
    check(rect_mask(x, y, 1, 3, 1, 3).tolist() == [False, True, True, True, False], "rect 閉区間")
    check(
        rect_mask(x, y, 3, 1, 3, 1).tolist() == rect_mask(x, y, 1, 3, 1, 3).tolist(),
        "rect min/max 逆順を吸収",
    )
    check(range_mask(x, 1, 3).sum() == 3, "range 閉区間")
    check(range_mask(x, None, 2).sum() == 3, "range 片側開区間")
    check(interval_mask is range_mask, "interval_mask は range_mask の別名")

    sq = np.array([[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]])
    px = np.array([5.0, -1.0, 11.0, 5.0, 5.0])
    py = np.array([5.0, 5.0, 5.0, -1.0, 11.0])
    check(polygon_mask(px, py, sq).tolist() == [True, False, False, False, False], "polygon 正方形")
    sq_closed = np.vstack([sq, sq[:1]])
    check(
        np.array_equal(polygon_mask(px, py, sq_closed), polygon_mask(px, py, sq)),
        "polygon 明示的に閉じた頂点列でも同じ",
    )
    # 凹多角形（Cの字）: ray casting が凸性に依存しないことの確認
    concave = np.array(
        [[0.0, 0.0], [10.0, 0.0], [10.0, 3.0], [3.0, 3.0], [3.0, 7.0], [10.0, 7.0],
         [10.0, 10.0], [0.0, 10.0]]
    )
    cx = np.array([1.0, 6.0, 6.0, 6.0])
    cy = np.array([5.0, 1.0, 5.0, 9.0])
    check(
        polygon_mask(cx, cy, concave).tolist() == [True, True, False, True],
        "polygon 凹多角形（Cの字の窪みが外側）",
    )
    # 水平辺だけの退化ケースで例外を出さない
    check(polygon_mask(px, py, np.array([[0.0, 0.0], [1.0, 0.0], [2.0, 0.0]])).sum() == 0,
          "polygon 退化（全て水平辺）でも落ちない")

    ex = np.array([0.0, 2.0, 0.0, 3.1])
    ey = np.array([0.0, 0.0, 1.0, 0.0])
    check(
        ellipse_mask(ex, ey, 0, 0, 3, 1, 0.0).tolist() == [True, True, True, False],
        "ellipse 軸平行",
    )
    rot = ellipse_mask(np.array([0.0, 1.0]), np.array([2.9, 0.0]), 0, 0, 3, 1, np.pi / 2)
    check(rot.tolist() == [True, True], "ellipse 90度回転")

    qx = np.array([0.0, 2.0, 0.0, 2.0, 1.0])
    qy = np.array([0.0, 0.0, 2.0, 2.0, 1.0])
    qs = quadrant_masks(qx, qy, 1.0, 1.0)
    check(
        qs["Q1"].tolist() == [False, False, True, False, False]
        and qs["Q2"].tolist() == [False, False, False, True, True]
        and qs["Q3"].tolist() == [True, False, False, False, False]
        and qs["Q4"].tolist() == [False, True, False, False, False],
        "quadrant Q1=左上 Q2=右上 Q3=左下 Q4=右下",
    )
    total = qs["Q1"].astype(int) + qs["Q2"] + qs["Q3"] + qs["Q4"]
    check(bool((total == 1).all()), "quadrant は排他かつ全体を覆う")

    a = np.array([True, True, False, False])
    b = np.array([True, False, True, False])
    check(boolean_mask("and", [a, b]).tolist() == [True, False, False, False], "boolean AND")
    check(boolean_mask("or", [a, b]).tolist() == [True, True, True, False], "boolean OR")
    check(boolean_mask("not", [a]).tolist() == [False, False, True, True], "boolean NOT")

    m = np.zeros(10007, dtype=bool)
    m[::3] = True
    check(np.array_equal(unpack(pack(m), m.shape[0]), m), "pack/unpack 往復（非8の倍数長）",
          f"{len(pack(m))} bytes")

    print("\n== ゲート木 ==")
    tree = [
        {"id": "g3", "parent": "g2", "type": "range", "channels": ["A"], "range": [0, 1]},
        {"id": "g1", "parent": None, "type": "rect", "channels": ["A", "B"],
         "xmin": 0, "xmax": 1, "ymin": 0, "ymax": 1},
        {"id": "g2", "parent": "g1", "type": "range", "channels": ["A"], "range": [0, 1]},
    ]
    order = resolve_tree(tree)
    check(order.index("g1") < order.index("g2") < order.index("g3"), "resolve_tree 親が先",
          str(order))
    cyc = [
        {"id": "a", "parent": "b", "type": "range", "channels": ["A"], "range": [0, 1]},
        {"id": "b", "parent": "a", "type": "range", "channels": ["A"], "range": [0, 1]},
    ]
    try:
        resolve_tree(cyc)
        check(False, "resolve_tree 循環参照で ValueError")
    except ValueError as e:
        check(True, "resolve_tree 循環参照で ValueError", str(e))
    try:
        resolve_tree([{"id": "a", "parent": "zzz", "type": "range", "channels": ["A"],
                       "range": [0, 1]}])
        check(False, "resolve_tree 親不在で ValueError")
    except ValueError:
        check(True, "resolve_tree 親不在で ValueError")
    bool_tree = [
        {"id": "gb", "parent": None, "type": "boolean", "op": "and", "operands": ["ga", "!gc"]},
        {"id": "ga", "parent": None, "type": "range", "channels": ["A"], "range": [0, 1]},
        {"id": "gc", "parent": None, "type": "range", "channels": ["A"], "range": [0, 1]},
    ]
    ob = resolve_tree(bool_tree)
    check(ob.index("ga") < ob.index("gb") and ob.index("gc") < ob.index("gb"),
          "resolve_tree boolean の operands も依存として並べる", str(ob))

    print("\n== 合成データでの階層 / boolean ==")
    rng = np.random.default_rng(42)
    synth = np.column_stack([rng.uniform(0, 10, 20000), rng.uniform(0, 10, 20000)])
    st = _ArrayStore(synth, ["A", "B"])
    gates = [
        {"id": "p", "parent": None, "name": "P", "type": "rect", "channels": ["A", "B"],
         "xmin": 0, "xmax": 5, "ymin": 0, "ymax": 10},
        {"id": "c", "parent": "p", "name": "C", "type": "rect", "channels": ["A", "B"],
         "xmin": 0, "xmax": 10, "ymin": 0, "ymax": 5},
        {"id": "n", "parent": None, "name": "N", "type": "boolean", "op": "not",
         "operands": ["p"]},
        {"id": "x", "parent": None, "name": "X", "type": "boolean", "op": "and",
         "operands": ["c", "!n"]},
    ]
    res = recompute(st, "s1", gates, "raw")
    direct = rect_mask(synth[:, 0], synth[:, 1], 0, 5, 0, 10) & rect_mask(
        synth[:, 0], synth[:, 1], 0, 10, 0, 5
    )
    check(np.array_equal(res["c"], direct), "子ゲート = 親サブセット上の計算が全点計算と一致",
          f"n={int(res['c'].sum())}")
    check(bool((res["c"] & ~res["p"]).sum() == 0), "子は親の部分集合")
    check(np.array_equal(res["n"], ~res["p"]), "boolean NOT")
    check(np.array_equal(res["x"], res["c"]), "boolean AND + 否定 operand")
    check(np.array_equal(st.get_mask("s1", "c", "raw"), res["c"]),
          "put_mask で store に書き戻す（comp_key 付き）")
    check(st.get_mask("s1", "c", "other") is None,
          "★別の comp_key のマスクは見えない")

    # only= による部分再計算
    res2 = recompute(st, "s1", gates, "raw", only=["c"])
    check("c" in res2 and np.array_equal(res2["c"], res["c"]), "only= で対象を再計算")
    check("x" in res2, "only= が子孫（boolean 依存先）も含む")

    # need= で1ゲート分に刈り込む（祖先は入るが無関係なゲートは入らない）
    res_need = recompute(st, "s1", gates, "raw", need=["c"])
    check(set(res_need) == {"p", "c"}, "need= は対象と祖先だけを評価する",
          str(sorted(res_need)))
    check(np.array_equal(res_need["c"], res["c"]), "need= でも結果は同じ")

    # applies_to
    gates_at = [dict(gates[0], applies_to=["s2"]), dict(gates[1])]
    res3 = recompute(st, "s1", gates_at, "raw")
    check("p" not in res3 and "c" not in res3, "applies_to 対象外はスキップ（子孫も）")

    print("\n== comp_key 警告 ==")
    w = check_comp_keys(
        [
            {"id": "g1", "name": "P1", "channels": ["FSC-A", "SSC-A"], "comp_key": "old"},
            {"id": "g2", "name": "CD3+", "channels": ["FSC-A", "APC-Cy7-A"], "comp_key": "old"},
            {"id": "g3", "name": "cur", "channels": ["PE-A"], "comp_key": "new"},
        ],
        "new",
    )
    check(len(w) == 1 and w[0]["gate_id"] == "g2", "scatter のみのゲートは警告しない",
          str([d["gate_id"] for d in w]))

    print("\n== 性能（10^6 イベント）==")
    big = rng.uniform(0, 262143, 10**6)
    big2 = rng.uniform(0, 262143, 10**6)
    hexv = np.array([[156244.0, 17221.0], [50345.0, 3826.0], [45137.0, 166470.0],
                     [79858.0, 262143.0], [258670.0, 260229.0], [256934.0, 51663.0]])
    polygon_mask(big[:10], big2[:10], hexv)
    t0 = time.perf_counter()
    mm = polygon_mask(big, big2, hexv)
    dt = (time.perf_counter() - t0) * 1e3
    check(dt < 100.0, "polygon 10^6 点が 100ms 未満", f"{dt:.1f}ms, n={int(mm.sum())}")

    try:
        from matplotlib.path import Path  # type: ignore

        ref_mask = Path(hexv).contains_points(np.column_stack([big, big2]))
        check(np.array_equal(mm, ref_mask), "ray casting が matplotlib.path と完全一致（10^6点）",
              f"差分 {int((mm != ref_mask).sum())} 件")

        # ランダム多角形での差分テスト（自己交差・凹・頂点数バラバラを含む）
        drng = np.random.default_rng(2026)
        diff = 0
        npts = 0
        for _ in range(20):
            k = int(drng.integers(3, 25))
            Vr = drng.uniform(-1e5, 3e5, (k, 2))
            # bbox 経路と全点経路の両方を踏ませる
            for nn in (20000, _BBOX_MIN_EVENTS + 4096):
                rx = drng.uniform(-1e5, 3e5, nn)
                ry = drng.uniform(-1e5, 3e5, nn)
                diff += int(
                    (polygon_mask(rx, ry, Vr)
                     != Path(Vr).contains_points(np.column_stack([rx, ry]))).sum()
                )
                npts += nn
        check(diff == 0, "ランダム多角形20個でも matplotlib と完全一致",
              f"総点数 {npts}, 差分 {diff} 件")
    except ImportError:
        print("  skip matplotlib 未導入のためクロスチェックを省略")

    print("\n== ★受入テスト: .Experiment の P1/P2 を All.fcs に適用 ==")
    fcs_path = "/Volumes/DATA/experiment_001/All.fcs"
    gj = os.path.join(ref, "experiment_gates.json")
    if not (os.path.exists(fcs_path) and os.path.exists(gj)):
        print(f"  skip 実データが無い（{fcs_path} / {gj}）")
    else:
        sys.path.insert(0, ref)
        import ref_fcs  # type: ignore

        ds = ref_fcs.parse_fcs(fcs_path)
        names = ds.channel_names
        # ★列インデックスのハードコード禁止（§4.1）。名前で解決していることの確認
        check(names.index("SSC-W") == 4 and names.index("SSC-H") == 5,
              "All.fcs の scatter 列順は設計書の記述と違う（名前解決が必須）",
              f"SSC-W={names.index('SSC-W')}, SSC-H={names.index('SSC-H')}")

        # scatter ゲートなので analysis space = raw（補正は蛍光12chのみ）
        store = _ArrayStore(ds.data.astype(np.float32), names)
        bd = json.load(open(gj, encoding="utf-8"))["gates"]
        wgates = [
            _bd_gate_to_workspace(bd[0], None),
            _bd_gate_to_workspace(bd[1], bd[0]["id"]),
        ]
        check(normalize_gate_type(wgates[0]) == "polygon"
              and normalize_gate_type(wgates[1]) == "rect",
              "`.Experiment` の 'Polygon'/'Rectangle' を型正規化",
              f"{wgates[0]['type']!r}, {wgates[1]['type']!r}")

        t0 = time.perf_counter()
        masks = recompute(store, "All", wgates, "raw")
        dt = (time.perf_counter() - t0) * 1e3

        n_tot = ds.data.shape[0]
        n_p1 = int(masks[wgates[0]["id"]].sum())
        n_p2 = int(masks[wgates[1]["id"]].sum())
        pct_p1 = n_p1 / n_tot * 100.0
        pct_p2 = n_p2 / n_p1 * 100.0
        print(f"  n_total={n_tot}  P1={n_p1} ({pct_p1:.2f}%)  P2={n_p2} ({pct_p2:.2f}% of P1)"
              f"  [{dt:.1f}ms]")
        check(n_p1 == 4583, "P1 = 4583 events", f"{n_p1}")
        check(abs(pct_p1 - 45.83) < 0.005, "P1 = 45.83%", f"{pct_p1:.4f}%")
        check(n_p2 == 4136, "P2 = 4136 events", f"{n_p2}")
        check(abs(pct_p2 - 90.25) < 0.005, "P2 = 90.25% of P1", f"{pct_p2:.4f}%")
        check(bool((masks[wgates[1]["id"]] & ~masks[wgates[0]["id"]]).sum() == 0),
              "P2 は P1 の部分集合")

        # float64 のまま入れても同じ結果になる（dtype 非依存）
        store64 = _ArrayStore(ds.data, names)
        m64 = recompute(store64, "All", wgates, "raw")
        check(int(m64[wgates[0]["id"]].sum()) == 4583
              and int(m64[wgates[1]["id"]].sum()) == 4136,
              "float32 / float64 のどちらでも同一結果")

        # ★§3.1 の根拠を数値で固定する
        x = store.column("All", "FSC-A")
        y = store.column("All", "SSC-A")
        V = np.asarray(wgates[0]["vertices"], dtype=np.float64)

        # (a) アフィン変換（linear 表示のスケール変更）なら頂点も一緒に写せば厳密に不変
        Va = np.column_stack([V[:, 0] / 262144.0 * 3.0 - 1.0, V[:, 1] / 262144.0 * 3.0 - 1.0])
        check(
            int(polygon_mask(x / 262144.0 * 3.0 - 1.0, y / 262144.0 * 3.0 - 1.0, Va).sum()) == 4583,
            "アフィン変換なら頂点ごと写しても厳密に不変",
        )

        # (b) 非線形変換（asinh/logicle）だと直線の辺が曲がるので、頂点を一緒に写しても
        #     母集団は変わる。→ ゲート頂点を display space に置いてはいけない決定的理由。
        disp = np.arcsinh(x / 150.0)
        dispy = np.arcsinh(y / 150.0)
        Vd = np.column_stack([np.arcsinh(V[:, 0] / 150.0), np.arcsinh(V[:, 1] / 150.0)])
        n_bent = int(polygon_mask(disp, dispy, Vd).sum())
        check(n_bent != 4583,
              "非線形変換は頂点ごと写しても不変にならない（辺が曲がる）",
              f"{n_bent} events（analysis space の 4583 に対して {n_bent - 4583:+d}）")

        # (c) 頂点だけ analysis space に置き忘れてデータを display にすると完全に壊れる
        n_broken = int(polygon_mask(disp, dispy, V).sum())
        check(n_broken != 4583,
              "データだけ display 空間にすると壊れる（★頂点を display に置いてはいけない）",
              f"{n_broken} events")

        # (d) 実装が display 変換に一切触れないことの確認: 同じゲートを何度評価しても同一
        again = recompute(store, "All", wgates, "raw")
        check(np.array_equal(again[wgates[0]["id"]], masks[wgates[0]["id"]]),
              "同一入力で決定的（再評価しても同じマスク）")

    print(f"\n{n_ok} 項目 ok / {len(fails)} 項目 FAIL")
    if fails:
        for f in fails:
            print(f"  FAILED: {f}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(_selftest())
