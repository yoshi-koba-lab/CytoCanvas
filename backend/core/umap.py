"""core/umap.py -- 多次元の近さを、2次元の図にする（UMAP）。

McInnes, Healy & Melville (2018) arXiv:1802.03426 の方法を、numpy と scipy だけで書いたもの。

1. それぞれの細胞の近くにいる ``neighbors`` 個を探し、近さを 0〜1 の強さに直す。
2. 主成分の図から始めて、強くつながる細胞どうしは引き寄せ、無作為に選んだ細胞とは離す。

★2 の動かし方だけが元の実装と違う。細胞を1個ずつ順に動かす代わりに、1巡ぶんの力を足し合わせて
  から全部を一度に動かす（歩幅は Adam で決める）。配列の計算だけで済み、乱数の種が同じなら
  使う CPU の数によらず同じ図になる。
"""

from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor
from typing import Callable

import numpy as np
from scipy.optimize import curve_fit
from scipy.sparse import csr_matrix
from scipy.spatial import cKDTree

#: 引き寄せ1回につき、離す相手の数（元の実装と同じ）。
_PUSH = 5.0
#: 1巡に、細胞ごとに引く「離す相手」の数。強さは _PUSH に合わせて配分する。
_DRAWS = 12
#: 1本の力の上限（元の実装と同じ）。
_CLIP = 4.0
_WORKERS = max(1, min(8, (os.cpu_count() or 2) - 2))


def _strengths(d: np.ndarray, k: int) -> np.ndarray:
    """距離（近い順。自分は除く）を、つながりの強さ 0〜1 に直す。

    いちばん近い細胞を 1 とし、強さの合計が log2(k) になるように、細胞ごとに広がりを決める。
    """
    near = np.where(d > 0, d, np.inf).min(axis=1)
    near = np.where(np.isfinite(near), near, 0.0)
    beyond = np.maximum(d - near[:, None], 0.0)
    lo, hi, width = np.zeros(len(d)), np.full(len(d), np.inf), np.ones(len(d))
    for _ in range(48):
        wide = np.exp(-beyond / width[:, None]).sum(axis=1) > np.log2(k)
        hi, lo = np.where(wide, width, hi), np.where(wide, lo, width)
        width = np.where(np.isinf(hi), width * 2.0, (lo + hi) / 2.0)
    floor = 1e-3 * np.where(near > 0, d.mean(axis=1), d.mean())
    return np.exp(-beyond / np.maximum(width, np.maximum(floor, 1e-12))[:, None])


def graph(X: np.ndarray, neighbors: int) -> csr_matrix:
    """つながりの強さ（対称な疎行列）。どちらか一方からでも近ければ、つながっているとみなす。"""
    n = len(X)
    k = min(neighbors, n - 1)
    d, near = cKDTree(X, balanced_tree=False).query(X, k + 1, workers=_WORKERS)
    # 同じ値の細胞があると、自分が先頭に来るとは限らない
    own = near == np.arange(n)[:, None]
    own[~own.any(axis=1), -1] = True
    d, near = d[~own].reshape(n, k), near[~own].reshape(n, k)
    one = csr_matrix((_strengths(d, k + 1).ravel(), near.ravel(), np.arange(0, n * k + 1, k)), shape=(n, n))
    both = one.T.tocsr()
    out = (one + both - one.multiply(both)).tocsr()
    out.eliminate_zeros()
    return out


def _curve(min_dist: float) -> tuple[float, float]:
    """図の上の距離 x での近さ 1/(1 + a x^2b)。``min_dist`` までは近さ 1、その先は指数で下がる形に合わせる。"""
    x = np.linspace(0, 3, 300)
    y = np.where(x <= min_dist, 1.0, np.exp(-(x - min_dist)))
    (a, b), _ = curve_fit(lambda x, a, b: 1 / (1 + a * x ** (2 * b)), x, y)
    return float(a), float(b)


def _start(X: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """主成分の図（幅 10）。同じ値の細胞が重なったままにならないよう、わずかに散らす。"""
    C = X - X.mean(axis=0)
    _, axes = np.linalg.eigh(C.T @ C)
    Y = C @ axes[:, :-3:-1]
    if Y.shape[1] < 2:
        Y = np.column_stack([Y, np.zeros(len(Y))])
    Y = Y * (10.0 / max(float(np.ptp(Y)), 1e-12))
    return (Y + rng.normal(scale=1e-2, size=Y.shape)).astype(np.float32)


def layout(X: np.ndarray, neighbors: int = 15, min_dist: float = 0.3, epochs: int | None = None,
           seed: int = 0, progress: Callable[[float], None] = lambda _: None) -> np.ndarray:
    """(N, d) の値から、(N, 2) の図の座標を作る。``progress`` には 0〜1 を渡す（例外を投げれば止まる）。"""
    X = np.asarray(X, dtype=np.float32)
    n = len(X)
    if n < 4:
        raise ValueError("細胞が少なすぎる")
    rng = np.random.default_rng(seed)
    a, b = _curve(min_dist)
    G = graph(X, neighbors)
    progress(0.1)
    epochs = epochs or (500 if n <= 10_000 else 300)

    link = np.asarray(G.data / G.data.max(), dtype=np.float32)
    ends, first = G.indices, G.indptr
    push = np.add.reduceat(link, first[:-1]) * np.float32(_PUSH / _DRAWS)
    own = np.repeat(np.arange(n, dtype=np.int32), np.diff(first))
    # 細胞を、つながりの数がほぼ同じになるように分けて、別々のスレッドで力を計算する
    pieces = max(1, min(2 * _WORKERS, (len(ends) + _DRAWS * n) // 80_000))
    cut = np.unique(np.searchsorted(first, np.linspace(0, first[-1], pieces + 1)).clip(0, n))
    parts = list(zip(cut[:-1], cut[1:]))

    Y = _start(X, rng).T.copy()                             # 軸ごとに並べる（読み書きが速い）
    F, m, v = np.zeros_like(Y), np.zeros_like(Y), np.zeros_like(Y)

    def pull(here: np.ndarray, there: np.ndarray, weight: np.ndarray, near: bool) -> np.ndarray:
        """``there`` から受ける力（軸ごと）。``near`` なら引き寄せ、でなければ離す。"""
        d = there - here
        d2 = np.einsum("a...,a...->...", d, d) + np.float32(1e-9)
        t = np.exp(np.log(d2) * np.float32(b))              # d^2b
        c = (2 * a * b * t / (d2 * (1 + a * t)) if near
             else -2 * b / ((np.float32(0.001) + d2) * (1 + a * t)))
        d *= c
        np.clip(d, -_CLIP, _CLIP, out=d)
        d *= weight
        return d

    def forces(part: tuple[int, int]) -> None:
        lo, hi = part
        e = slice(first[lo], first[hi])
        near = pull(Y[:, own[e]], Y[:, ends[e]], 2 * link[e], True)
        np.add.reduceat(near, first[lo:hi] - first[lo], axis=1, out=F[:, lo:hi])
        far = pull(Y[:, None, lo:hi], Y[:, order[(np.arange(lo, hi) + shifts) % n]], push[lo:hi], False)
        F[:, lo:hi] += far.sum(axis=1)

    with ThreadPoolExecutor(min(_WORKERS, len(parts))) as pool:
        for epoch in range(epochs):
            order = rng.permutation(n)
            shifts = rng.integers(0, n, (_DRAWS, 1))
            list(pool.map(forces, parts))
            m += 0.5 * (F - m)
            v += 0.1 * (F * F - v)
            step = (1 - epoch / epochs) / (1 - 0.5 ** (epoch + 1)) * np.sqrt(1 - 0.9 ** (epoch + 1))
            Y += np.float32(step) * m / (np.sqrt(v) + 1e-7)
            progress(0.1 + 0.9 * (epoch + 1) / epochs)
    return Y.T.copy()


__all__ = ["graph", "layout"]
