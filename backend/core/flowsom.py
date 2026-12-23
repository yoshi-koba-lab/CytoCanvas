"""core/flowsom.py -- 細胞を、似たものどうしの集団に分ける（FlowSOM の方法）。

Van Gassen et al. (2015) Cytometry A 87:636-645 の手順を、numpy と scipy だけで書いたもの。

1. 10×10 の節を持つ自己組織化マップで、細胞を細かく分ける。
2. 節どうしを、合意クラスタリング（Monti et al. 2003）で、決めた数の集団にまとめる。

★2 の1回ごとの階層クラスタリングは、元の実装の平均連結ではなく Ward 法にしてある。平均連結は、
  離れた節を1つだけの集団にしやすく、その分だけ大きい集団がまとめられてしまう。
"""

from __future__ import annotations

from typing import Callable

import numpy as np
from scipy.cluster.hierarchy import fcluster, linkage
from scipy.spatial.distance import pdist, squareform

SIDE = 10
_ROUNDS = 40
_BLOCK = 50_000


def nearest(X: np.ndarray, codes: np.ndarray) -> np.ndarray:
    """それぞれの細胞に、いちばん近い節の番号。"""
    out = np.empty(len(X), dtype=np.int32)
    size = np.einsum("ij,ij->i", codes, codes)
    for a in range(0, len(X), _BLOCK):
        out[a:a + _BLOCK] = np.argmin(size - 2 * (X[a:a + _BLOCK] @ codes.T), axis=1)
    return out


def train(X: np.ndarray, progress: Callable[[float], None] = lambda _: None) -> np.ndarray:
    """節の値 (100, d)。

    1巡ごとに、近い細胞の平均へ節を動かす。はじめは格子の上の隣どうしも一緒に動かして
    全体に広げ、範囲を少しずつ狭めて、最後は節ごとに動かす。
    """
    X = np.asarray(X, dtype=np.float32)
    at = np.stack(np.meshgrid(np.arange(SIDE), np.arange(SIDE), indexing="ij"), -1).reshape(-1, 2)
    apart = squareform(pdist(at, "chebyshev"))
    # 主成分の面に沿って並べた格子から始める
    mid = X.mean(axis=0)
    C = X - mid
    value, axis = np.linalg.eigh(C.T @ C / len(X))
    spread = np.sqrt(np.maximum(value[-2:], 0))
    codes = mid + (at / (SIDE - 1) * 4 - 2) @ (axis[:, -2:] * spread).T
    for r in range(_ROUNDS):
        who = nearest(X, codes.astype(np.float32))
        n = np.bincount(who, minlength=len(codes)).astype(np.float64)
        total = np.stack([np.bincount(who, weights=X[:, j], minlength=len(codes)) for j in range(X.shape[1])], 1)
        reach = 4.0 * max(0.0, 1 - r / (_ROUNDS * 0.75))
        near = np.exp(-(apart / max(reach, 0.25)) ** 2 / 2)
        weight = near @ n
        codes = np.where(weight[:, None] > 1e-6, near @ total / np.maximum(weight, 1e-6)[:, None], codes)
        progress((r + 1) / _ROUNDS)
    return codes.astype(np.float32)


def merge(codes: np.ndarray, k: int, seed: int = 0, repeats: int = 100) -> np.ndarray:
    """節を ``k`` 個にまとめる（節ごとの番号 0〜）。

    節の 9 割を無作為に選んでまとめることを繰り返し、いつも一緒になる節どうしを1つにする。
    """
    n = len(codes)
    if k >= n:
        return np.arange(n)
    rng = np.random.default_rng(seed)
    together, tried = np.zeros((n, n)), np.zeros((n, n))
    for _ in range(repeats):
        at = np.sort(rng.choice(n, max(k, int(round(0.9 * n))), replace=False))
        group = fcluster(linkage(codes[at], "ward"), k, "maxclust")
        together[np.ix_(at, at)] += group[:, None] == group
        tried[np.ix_(at, at)] += 1
    apart = 1 - together / np.maximum(tried, 1)
    np.fill_diagonal(apart, 0)
    return fcluster(linkage(squareform(apart, checks=False), "average"), k, "maxclust") - 1


def natural_count(codes: np.ndarray, most: int = 40) -> int:
    """節のまとまりがいちばんはっきりする集団の数（シルエット係数の平均が最大になる数。3 以上）。"""
    n = len(codes)
    if n <= 4:
        return max(1, n - 1)
    d = squareform(pdist(codes))
    tree = linkage(codes, "ward")
    best = (-np.inf, 3)
    for k in range(3, min(most, n - 1) + 1):
        group = fcluster(tree, k, "maxclust") - 1
        size = np.bincount(group, minlength=k)
        mean = np.stack([d[:, group == j].sum(axis=1) for j in range(k)], 1)
        inside = mean[np.arange(n), group] / np.maximum(size[group] - 1, 1)
        mean = mean / size
        mean[np.arange(n), group] = np.inf
        near = mean.min(axis=1)
        score = np.where(size[group] > 1, (near - inside) / np.maximum(np.maximum(near, inside), 1e-12), 0)
        best = max(best, (float(score.mean()), k), key=lambda b: b[0])
    return best[1]


__all__ = ["SIDE", "merge", "natural_count", "nearest", "train"]
