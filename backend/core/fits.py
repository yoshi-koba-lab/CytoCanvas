"""ヒストグラムへの当てはめ：DNA 量から細胞周期、色素の薄まりから分裂した回数。

どちらも「何種類かの細胞が混ざった分布」として解く。軸の表示や拡大とは関係なく、
補正済みの値だけから決まる。

細胞周期 (`cell_cycle`)
    G1 と G2/M は、同じ CV の正規分布。S は、その間に広がる3次式を同じ CV でぼかしたもの
    （Dean & Jett 1974, J Cell Biol 60:523 の2次式を、谷形にも合うように広げた）。
    G2/M と G1 の比はデータから決め、G2/M がほとんど無いときは、ふだんの値に寄せる。

分裂した回数 (`divisions`)
    1回分裂するごとに色素は半分になり、自家蛍光は残る。i 回分裂した細胞の明るさは
    F0 / 2^i + 自家蛍光 で、対数で見た幅はどの世代も同じとする。指標の定義は FlowJo と同じ。

割合は「その値の細胞が、どの集団のものか」の確率を、全部の細胞について足したもの。
"""

from __future__ import annotations

from dataclasses import dataclass
from math import comb
from typing import Callable

import numpy as np
from scipy.optimize import least_squares, nnls
from scipy.special import ndtr

__all__ = ["Fit", "FitError", "cell_cycle", "divisions", "indices"]

#: これより少ない細胞には当てはめない
FEWEST = 100
#: 数えるマスの数
BINS = 240


class FitError(ValueError):
    """当てはめられない理由（そのまま画面に出す）。"""


@dataclass(frozen=True)
class Fit:
    kind: str
    #: 基準の山（G1、または分裂していない細胞）の位置
    at: float
    #: 集団の名前と、細胞の数（確率の和なので、整数とは限らない）。モデルの外は "under" と "over"
    parts: dict[str, float]
    #: 全部の細胞の数
    n: int
    values: dict[str, float | None]
    #: 値の並び ``x`` → 集団ごとの、``x`` より小さい細胞の数（モデル）
    below: Callable[[np.ndarray], dict[str, np.ndarray]]


# ---------------------------------------------------------------------------
# 共通
# ---------------------------------------------------------------------------
def _amounts(shapes: np.ndarray, counts: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """集団ごとの細胞の数と、マスごとの外れ具合（よく合っていれば、SD 1 でばらつく）。

    ``shapes`` は (マス, 集団) で、各列は「1個の細胞がそのマスに入る確率」。数のばらつきは
    ポアソン分布なので、期待される数の平方根で重みを付けて、解き直しを繰り返す。
    """
    model = counts
    for _ in range(4):
        w = 1.0 / np.sqrt(np.maximum(model, 0.5))
        amount, _ = nnls(shapes * w[:, None], counts * w)
        model = shapes @ amount
    m = np.maximum(model, 1e-9)
    off = m - counts + np.where(counts > 0, counts * np.log(np.maximum(counts, 1.0) / m), 0.0)
    return amount, np.sign(counts - m) * np.sqrt(2.0 * np.maximum(off, 0.0))


def _shares(shapes: np.ndarray, amount: np.ndarray, counts: np.ndarray) -> np.ndarray:
    """数えた細胞を、確率に応じて集団に分けた数。"""
    each = shapes * amount
    total = each.sum(axis=1)
    some = total > 0
    return (each[some] / total[some, None] * counts[some, None]).sum(axis=0)


def _bell(sd: float) -> np.ndarray:
    r = max(1, int(np.ceil(4 * sd)))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sd) ** 2)
    return k / k.sum()


def _sharp(h: np.ndarray, sd: float) -> tuple[np.ndarray, np.ndarray]:
    """幅 ``sd`` の山の場所と、まわりより高い分。数のばらつきだけで出る凸凹は除く。"""
    k = -_bell(3.6 * sd)
    n = _bell(sd)
    m = (k.size - n.size) // 2
    k[m:m + n.size] += n
    r = k.size // 2
    y = np.convolve(np.pad(h, r), k, "valid")
    noise = np.sqrt(np.convolve(np.pad(h, r), k**2, "valid"))
    at = np.flatnonzero((y[1:-1] > y[:-2]) & (y[1:-1] >= y[2:]) & (y[1:-1] > 5 * noise[1:-1])) + 1
    return at, y[at]


def _finite(x: np.ndarray) -> np.ndarray:
    x = np.asarray(x, dtype=float)
    x = x[np.isfinite(x)]
    if np.count_nonzero(x > 0) < FEWEST:
        raise FitError(f"細胞が少なすぎます（{FEWEST} 個から）")
    return x


# ---------------------------------------------------------------------------
# 細胞周期
# ---------------------------------------------------------------------------
_T, _W = np.polynomial.legendre.leggauss(40)
_T, _W = (_T + 1) / 2, _W / 2
#: S の DNA 量の分布。0（G1）〜1（G2/M）の上の3次式を、負にならない4つの山の和で表す
_S = np.stack([4 * comb(3, k) * _T**k * (1 - _T) ** (3 - k) for k in range(4)], axis=1) * _W[:, None]
#: G2/M と G1 の比の、ふだんの値と幅
_RATIO, _RATIO_SD = 1.95, 0.06


def _phases(x: np.ndarray, g1: float, cv: float, ratio: float) -> np.ndarray:
    """値が ``x`` より小さい確率。列は G1、S（4つ）、G2/M。"""
    u = g1 * np.concatenate([[1.0], 1 + (ratio - 1) * _T, [ratio]])
    c = ndtr((np.asarray(x, dtype=float)[:, None] - u) / (cv * u))
    return np.column_stack([c[:, 0], c[:, 1:-1] @ _S, c[:, -1]])


def _g1(x: np.ndarray) -> float:
    """G1 の山の位置。いちばん高い山か、その半分のところに山があれば、そちら。"""
    step = 0.005
    u = np.log(x)
    lo, hi = np.quantile(u, [0.001, 0.999])
    h, edges = np.histogram(u, np.arange(lo - 0.3, hi + 0.3 + step, step))
    for sd in (0.025, 0.05, 0.1):  # CV の小さい山から
        at, high = _sharp(h, sd / step)
        if at.size:
            break
    else:
        raise FitError("山が見つかりません")
    main = np.argmax(high)
    half = (np.abs(at - at[main] + np.log(_RATIO) / step) < 0.08 / step) & (high > 0.015 * high[main])
    best = np.argmax(np.where(half, high, 0)) if half.any() else main
    return float(np.exp(edges[at[best]] + step / 2))


def cell_cycle(x: np.ndarray, at: float | None = None) -> Fit:
    """細胞周期の当てはめ。``at`` は、分かっているときの G1 の位置（その近くを探す）。"""
    x = _finite(x)
    g1 = at or _g1(x[x > 0])
    near, cv, ratio = np.log(g1), 0.05, _RATIO

    def counted(wide: float) -> tuple[np.ndarray, np.ndarray]:
        edges = np.linspace(g1 * (1 - wide * cv), g1 * ratio * (1 + wide * cv), BINS + 1)
        return edges, np.histogram(x, edges)[0].astype(float)

    for _ in range(3):  # 数える範囲は CV で決まるので、CV が落ち着くまで
        edges, counts = counted(3.5)

        def off(p: np.ndarray) -> np.ndarray:
            shapes = np.diff(_phases(edges, np.exp(p[0]), np.exp(p[1]), p[2]), axis=0)
            return np.append(_amounts(shapes, counts)[1], (p[2] - _RATIO) / _RATIO_SD)

        before = cv
        p = least_squares(off, [np.log(g1), np.log(cv), ratio], x_scale=[0.01, 0.1, 0.02], diff_step=1e-4, max_nfev=30,
                          bounds=([near - 0.08, np.log(0.005), 1.7], [near + 0.08, np.log(0.2), 2.2])).x
        g1, cv, ratio = float(np.exp(p[0])), float(np.exp(p[1])), float(p[2])
        if abs(cv / before - 1) < 0.1:
            break

    edges, counts = counted(3.0)
    shapes = np.diff(_phases(edges, g1, cv, ratio), axis=0)
    amount, _ = _amounts(shapes, counts)
    if not amount.any():
        raise FitError("当てはまりません")
    share = _shares(shapes, amount, counts)
    parts = {"under": float(np.count_nonzero(x < edges[0])), "g1": float(share[0]), "s": float(share[1:-1].sum()),
             "g2m": float(share[-1]), "over": float(np.count_nonzero(x > edges[-1]))}

    def below(at: np.ndarray) -> dict[str, np.ndarray]:
        c = _phases(at, g1, cv, ratio) * amount
        return {"g1": c[:, 0], "s": c[:, 1:-1].sum(axis=1), "g2m": c[:, -1]}

    return Fit("cycle", g1, parts, x.size, {
        **{k: 100 * v / x.size for k, v in parts.items()}, "cv": 100 * cv, "ratio": ratio,
    }, below)


# ---------------------------------------------------------------------------
# 分裂した回数
# ---------------------------------------------------------------------------
#: いちばん多い分裂の回数（色素はこのあたりで自家蛍光に埋もれる）
MOST = 8
#: 分裂した細胞がこれより少なければ、その細胞だけの指標は出さない
FEW = 20
#: 明るい側の山が、次の世代のこの割合より少なければ、2個くっついた細胞とみなす
_PAIRS = 0.04


def _generations(x: np.ndarray, top: float, sd: float, own: float, count: int) -> np.ndarray:
    """値が ``x`` より小さい確率。列は 0, 1, 2, … 回分裂した細胞。``top`` は 0 回の明るさ、``own`` は自家蛍光。"""
    centre = np.log2(top * 0.5 ** np.arange(count) + own)
    return ndtr((np.log2(np.maximum(np.asarray(x, dtype=float), 1e-12))[:, None] - centre) / sd)


def divisions(x: np.ndarray, at: float | None = None) -> Fit:
    """分裂した回数の当てはめ。``at`` は、分かっているときの、分裂していない細胞の明るさ。

    分からなければ、細胞が残っている中でいちばん明るい山を、分裂していない細胞とする。
    """
    x = _finite(x)
    y = np.log2(x[x > 0])
    lo, hi = np.quantile(y, [0.002, 0.999])
    top = np.log2(at) if at else hi
    #: 自動のときは、明るい側に余分に並べておいて、あとで空の世代を外す
    count = int(np.clip(np.ceil(top - lo) + 1, 1, MOST + 1 if at else MOST + 4))
    edges = np.linspace(max(lo, top - count) - 0.5, (top if at else hi) + 0.8, BINS + 1)
    counts = np.histogram(y, edges)[0].astype(float)
    raw = np.exp2(edges)

    def off(p: np.ndarray) -> np.ndarray:
        shapes = np.diff(_generations(raw, np.exp2(p[0]), np.exp(p[1]), np.exp2(p[0]) * p[2], count), axis=0)
        return np.append(_amounts(shapes, counts)[1], p[2] / 0.01)

    wide = 0.25 if at else 0.55
    best = min((least_squares(off, [top + d, np.log(0.22), 0.002], x_scale=[0.05, 0.1, 0.002], diff_step=1e-3, max_nfev=30,
                              bounds=([top - wide, np.log(0.05), 0.0], [top + wide, np.log(0.6), 0.05]))
                for d in ((0.0,) if at else (-0.4, -0.2, 0.0, 0.2, 0.4))), key=lambda r: r.cost)
    top, sd, own = float(np.exp2(best.x[0])), float(np.exp(best.x[1])), float(np.exp2(best.x[0]) * best.x[2])
    amount, _ = _amounts(np.diff(_generations(raw, top, sd, own, count), axis=0), counts)
    if not amount.any():
        raise FitError("当てはまりません")
    if not at:
        first = next(i for i in range(count) if amount[i] > max(_PAIRS * amount[i + 1:i + 2].sum(), 0.002 * x.size, 5))
        top, amount = top * 0.5**first, amount[first:first + MOST + 1]
    count = amount.size
    centre = np.log2(top * 0.5 ** np.arange(count) + own)
    raw = np.exp2(np.linspace(centre[-1] - 3 * sd, centre[0] + 3 * sd, BINS + 1))
    counts = np.histogram(x, raw)[0].astype(float)
    share = _shares(np.diff(_generations(raw, top, sd, own, count), axis=0), amount, counts)
    parts = {"under": float(np.count_nonzero(x < raw[0])), **{str(i): float(v) for i, v in enumerate(share)},
             "over": float(np.count_nonzero(x > raw[-1]))}

    def below(at: np.ndarray) -> dict[str, np.ndarray]:
        c = _generations(at, top, sd, own, count) * amount
        return {str(i): c[:, i] for i in range(count)}

    each = {str(i): 100 * parts.get(str(i), 0.0) / x.size for i in range(MOST + 1)}
    return Fit("cfse", float(np.exp2(centre[0])), parts, x.size, {**indices(share), **each, "sd": sd, "own": own}, below)


def indices(cells: np.ndarray) -> dict[str, float | None]:
    """世代ごとの細胞の数から、FlowJo と同じ定義の指標。"""
    cells = np.asarray(cells, dtype=float)
    i = np.arange(cells.size)
    start = cells / 2.0**i  # はじめにいた細胞の数に戻したもの
    ratio = lambda a, b: float(a / b) if b > 0 else None  # noqa: E731
    share = ratio(start[1:].sum(), start.sum())
    # 分裂した細胞だけの指標は、その細胞がほとんどいなければ、当てはめの端数になる
    few = cells[1:].sum() < max(FEW, 0.005 * cells.sum())
    return {
        "divided": None if share is None else 100 * share,
        "division_index": ratio((i * start).sum(), start.sum()),
        "proliferation_index": None if few else ratio((i * start).sum(), start[1:].sum()),
        "expansion_index": ratio(cells.sum(), start.sum()),
        "replication_index": None if few else ratio(cells[1:].sum(), start[1:].sum()),
    }
