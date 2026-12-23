"""core/axes.py -- 開いた直後の軸（目盛りの種類・上限・桁数）を決める。

$PnR は「書ける値の上限」で、装置によっては「測れる範囲」と違う。

  BD FACSLyric   $PnR = 262144         測定の範囲そのもの
  SONY SH800     $PnR = 1,000,000      面積の値はこれを何倍も超える
  MoFlo XDP      $PnR = 2^32           蛍光は下の方の数桁だけを使う
  BD S8 / A8     $PnR = 2^31（面積）   同上。形の特徴量は 40 や 1.1 のこともある

★範囲が信用できる装置（$PnR が 2^24 以下で、値が収まっている）では $PnR をそのまま
  使い、データを見て動かさない。測定ごとに軸が変わると見比べられなくなるため。
"""

from __future__ import annotations

import math

import numpy as np

from . import transforms
from .channels import ChannelMeta

#: これ以下の $PnR は「測れる範囲」とみなす（18〜24 bit の装置）。
TRUSTED_TOP = float(1 << 24)
#: これより大きい $PnR では、対数軸の下端をデータに合わせて伸ばす。
WIDE_TOP = 5e5

DEFAULT_DECADES = 4.5

_MAX_OVER_LINEAR = 0.02     # リニア軸で上にはみ出してよい割合
_MAX_OVER_LOG = 0.005       # 対数軸で上にはみ出してよい割合
#: 対数軸で下にはみ出してよい割合（正の値のうち）と、伸ばす限度の桁数。
#: SONY のように 0 のまわりにノイズが広がる装置で 2% まで追うと、雑音のための桁が増える
_UNDER_LOG = (0.10, 6.0)
_UNDER_LOG_WIDE = (0.02, 8.0)       # 正の値だけを書く 2^24 超の装置


def _nice_up(x: float) -> float:
    """x 以上で切りのよい数（1・2・5 × 10^k）。"""
    if not math.isfinite(x) or x <= 0:
        return 1.0
    k = math.floor(math.log10(x))
    for m in (1.0, 2.0, 5.0, 10.0):
        if x <= m * 10.0 ** k * (1 + 1e-9):
            return m * 10.0 ** k
    return 10.0 ** (k + 1)


def _linear_top(v: np.ndarray, ch: ChannelMeta) -> float:
    top = ch.top
    if not v.size:
        return top
    if float((v > top).mean()) > _MAX_OVER_LINEAR:
        t = top
        while float((v > t).mean()) > _MAX_OVER_LINEAR:
            t *= 2.0
        return t
    # 幅は、書ける値の上限（1,000 や 10,000）の数％しか使わない装置がある
    if ch.role in ("image", "other") or ch.feature == "width" or top > TRUSTED_TOP:
        p = float(np.quantile(v, 0.999))
        if 0 < p < top * 0.05:
            return _nice_up(p * 1.25)
    return top


def _log_window(v: np.ndarray, ch: ChannelMeta) -> tuple[float, float]:
    t = ch.top
    if not v.size:
        return t, DEFAULT_DECADES
    if float((v > t).mean()) > _MAX_OVER_LOG:
        for m in (2, 5, 10, 20, 50, 100, 200, 500, 1000):
            if float((v > t * m).mean()) <= _MAX_OVER_LOG:
                t *= m
                break
    elif t > TRUSTED_TOP:
        p = float(np.quantile(v, 0.999))
        if 0 < p < t / 30.0:
            t = _nice_up(p * 3.0)
    m = DEFAULT_DECADES
    if ch.top > WIDE_TOP:
        allowed, limit = _UNDER_LOG_WIDE if ch.top > TRUSTED_TOP else _UNDER_LOG
        pos = v[v > 0]
        while pos.size and m < limit and float((pos < t / 10.0 ** m).mean()) > allowed:
            m += 0.5
    return t, m


def default_axis(ch: ChannelMeta, values: np.ndarray) -> dict:
    """その列の既定の表示変換。``values`` は見本（未補正・リニア値）。

    ``{"type": "linear", "T": …}`` か ``{"type": "log", "T": …, "M": …}``。
    """
    if ch.role == "derived":
        return {"type": "linear", "T": float(ch.top)}
    v = np.asarray(values, dtype=np.float64).ravel()
    v = v[np.isfinite(v)]
    if ch.is_time:
        top = float(v.max()) if v.size else 0.0
        return {"type": "linear", "T": top if top > 0 else (ch.top or 1.0)}
    if ch.decades is not None and ch.is_log_scale:
        return {"type": "log", "T": float(ch.top), "M": float(ch.decades)}
    if not ch.is_log_scale:
        return {"type": "linear", "T": float(_linear_top(v, ch))}
    t, m = _log_window(v, ch)
    return {"type": "log", "T": float(t), "M": float(m)}


def pool(axes: list[dict]) -> dict | None:
    """何本かのサンプルの軸を、全部が収まる1つにまとめる（画面は同じ軸で見比べる）。"""
    axes = [a for a in axes if a]
    if not axes:
        return None
    kind = axes[0]["type"]
    axes = [a for a in axes if a["type"] == kind]
    top = max(a["T"] for a in axes)
    if kind != "log":
        return {"type": kind, "T": top}
    low = min(a["T"] / 10.0 ** a["M"] for a in axes)
    return {"type": "log", "T": top, "M": math.ceil(2 * math.log10(top / low) - 1e-9) / 2}


def with_linear_zone(kind: str, top: float, decades: float, negatives: np.ndarray) -> dict:
    """0 の近くだけ線形になる変換（``logicle`` か ``asinh``）。

    線形にする幅は負の値の広がりに合わせる。asinh は、0 での傾きが同じになる cofactor。
    """
    top, decades = float(top), float(decades)
    w = transforms.estimate_logicle_W(negatives, top, decades)
    w = min(math.floor(w * 100) / 100, decades / 2)
    if kind == "logicle":
        return {"type": "logicle", "T": top, "W": w, "M": decades, "A": 0.0}
    c = transforms.logicle_equivalent_cofactor(transforms.LogicleTransform(top, w, decades, 0.0))
    return {"type": "asinh", "T": top, "cofactor": float(f"{c:.2g}")}


__all__ = ["default_axis", "pool", "with_linear_zone", "DEFAULT_DECADES", "TRUSTED_TOP", "WIDE_TOP"]
