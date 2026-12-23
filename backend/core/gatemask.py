"""ゲートの形に入っている細胞を求める（形 → 真偽の配列）。値も形も analysis space。

多角形の内外は、辺ごとに全点をまとめて調べる ray casting。頂点の数だけのループなので、
細胞が増えても遅くならない（10^6 点・6頂点で 10〜16 ms。matplotlib.path は 24 ms）。
結果は ``matplotlib.path`` と完全に一致する（tests/test_gating.py）。
"""

from __future__ import annotations

from typing import Literal, Sequence

import numpy as np

# bbox 事前絞り込みを有効にするイベント数の下限。
# これ未満は全体でも 1ms 未満なので絞り込みのオーバーヘッドの方が大きい。
_BBOX_MIN_EVENTS = 65536
# 候補率がこれを超えるなら絞り込んでも得しないので全点で回す。
_BBOX_MAX_FRACTION = 0.6


# ---------------------------------------------------------------------------
# 形ごと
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
# 詰めた形（store はこの形で持つ。1細胞 = 1ビット）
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
