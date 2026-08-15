#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""core/comp.py — 蛍光補正（コンペンセーション）

`reference/ref_comp.py` の検証済み実装を移植し、ARCHITECTURE.md §4.3 の
★新規関数（`validate_matrix` / `detect_compensation_state` / `merge_matrices` /
`compute_from_controls`）を追加したもの。FCS パースは `core/fcs.py` の担当なので
このモジュールは **numpy 配列と TEXT dict しか受け取らない**（相互依存を作らない）。

`$SPILLOVER` の規約（FCS3.1 spec, Spidlen et al. Cytometry A 77A:97-100, 2010）:

    $SPILLOVER/n,p1,p2,...,pn,s11,s12,...,s1n,s21,...,snn/

  - n       : 行列に含まれるチャネル数（$PAR とは違う。scatter/Time は入らない）
  - p1..pn  : そのチャネルの `$PnN` 短縮名。**行列の並び順を定義する**
  - s11..snn: n*n 個の値、**row-major**

  意味: `S[i, j]` = 主検出器が i の色素が、検出器 j に漏れ込む割合。対角=1.0。
  イベントを行ベクトルとすると      OBSERVED = TRUE @ S
  したがって                        TRUE     = OBSERVED @ inv(S)

  同値な言い方: `S[i, j]` は「主検出器が i の色素の単染色対照における
  （検出器 j 対 検出器 i）の傾き」。`spillover_from_single_stains()` /
  `spillover_af_matched()` が測っているのはまさにこの傾き。

★踏んではいけない罠（ARCHITECTURE §2-A / §8.2-C11）:
  **非対角が 1 を超えるのは異常ではない**。このデータでは
  PerCP-Cy5.5 → BV711 = 2.86 が実測されている。「非対角<1」を検証条件に
  入れると正しい行列を棄却する。`validate_matrix` は意図的にその判定をしない。
"""

from __future__ import annotations

from typing import Any, Iterable, Mapping, Sequence

import numpy as np
from numpy.typing import ArrayLike, NDArray

__all__ = [
    "parse_spillover",
    "compensate",
    "uncompensate",
    "check_matrix",
    "spillover_from_single_stains",
    "spillover_af_matched",
    "slope",
    "validate_matrix",
    "detect_compensation_state",
    "merge_matrices",
    "compute_from_controls",
    "residual_spillover",
    "brightness_ratio",
]


# ---------------------------------------------------------------------------
# 判定に使う定数（すべて ARCHITECTURE.md の実測値に基づく）
# ---------------------------------------------------------------------------

DIAG_ATOL: float = 1e-9              # 対角=1.0 の許容誤差
NEG_OFFDIAG_ATOL: float = 1e-12      # 非対角の負値判定（float ノイズの吸収のみ）
IDENTITY_ROW_ATOL: float = 1e-12     # 非対角が全ゼロ＝恒等行
SINGULAR_RATIO: float = 1e-12        # sv_min < SINGULAR_RATIO * sv_max で特異
NOISE_GAIN_WARN: float = 3.0         # inv(S) の列ノルム。file行列の BV711 = 3.84
COND_WARN: float = 50.0              # cond_2 の警告閾値

LATTICE_TOL: float = 0.05            # |v/q - round(v/q)| がこれ未満なら「格子上」
LATTICE_MED_MAX: float = 0.01        # 格子上と見なすチャネルの偏差中央値の上限
LATTICE_FRAC_MIN: float = 0.90       # 同・格子上イベント割合の下限
LATTICE_FRAC_COMPED: float = 0.30    # 補正済みと見なす割合の上限（一様なら約0.10）
LATTICE_CH_FRAC_RAW: float = 0.75    # 未補正判定に必要な「格子上チャネル」の割合

SNR_MIN_DEFAULT: float = 5.0         # 単染色エントリ採用の SNR 下限（§8.2-C9）
BRIGHTNESS_MIN_DEFAULT: float = 10.0  # 未染色比。CD8 PE-Cy7 = 4.5 は使用不可
GATE_CV_MAX_DEFAULT: float = 0.25    # ゲート厳しさ 20/10/5/2/1% 間の CV 上限
GATE_STRINGENCY: tuple[float, ...] = (20.0, 10.0, 5.0, 2.0, 1.0)  # 上位 x%


# ---------------------------------------------------------------------------
# $SPILLOVER のパース
# ---------------------------------------------------------------------------

def parse_spillover(s: str) -> tuple[list[str], NDArray[np.float64]]:
    """FCS3.1 の `$SPILLOVER` 値文字列 -> `(names, S)`。

    S は row-major、行=送り出す色素の主検出器 / 列=受ける検出器、対角=1.0。

    ★カンマのみで分割すること（§8.1-P1）。ラベル 'Alexa 488-A' は空白を含むので
      `\\s*,\\s*` 以外の正規表現で割ると壊れる。カンマが1つも無い場合に限り
      空白区切りにフォールバックする。
    """
    txt = s.strip()
    if "," in txt:
        toks = [t.strip() for t in txt.split(",")]
    else:
        toks = txt.split()
    if not toks:
        raise ValueError("$SPILLOVER: 空の値")
    n = int(float(toks[0]))
    if n <= 0:
        raise ValueError(f"$SPILLOVER: チャネル数が不正 ({n})")
    names = toks[1:1 + n]
    if len(names) != n:
        raise ValueError(f"$SPILLOVER: ラベルが {len(names)} 個しかない（{n} 必要）")
    vals = np.array([float(x) for x in toks[1 + n:1 + n + n * n]], dtype=np.float64)
    if vals.size != n * n:
        raise ValueError(f"$SPILLOVER: 値が {vals.size} 個（{n * n} 必要）")
    S = vals.reshape(n, n)          # ROW-MAJOR（spec 通り）
    return names, S


# ---------------------------------------------------------------------------
# 補正の適用
# ---------------------------------------------------------------------------

def compensate(data: ArrayLike, S: ArrayLike, chan_idx: Sequence[int],
               dtype: np.dtype | str | None = None) -> NDArray[np.floating]:
    """`TRUE = OBS @ inv(S)`。`chan_idx` の列だけ置換したコピーを返す。

    - `data`     : (N, PAR) の生（または analysis 空間）配列。scatter/Time も含んでよい
    - `S`        : (n, n) スピルオーバー行列
    - `chan_idx` : `S` の行/列に対応する `data` の列インデックス（行列の並び順）
    - `dtype`    : 出力 dtype。既定 None は float64（ref_comp 互換）。
                   10^7 イベントでメモリを詰めたいときに float32 を渡す。

    ★`inv(S)` を明示的に作らない（§8.2-C13）。`np.linalg.solve(S.T, obs.T)` を使う。
    ★`data @ S` は逆向き（＝uncompensate）。混同すると漏れ込みが約2倍になる（§8.2-C3）。
    ★scatter / Time は素通し（`$SPILLOVER` は蛍光chのみ。§8.2-C4）。
    """
    S = np.asarray(S, dtype=np.float64)
    idx = list(chan_idx)
    if S.ndim != 2 or S.shape[0] != S.shape[1]:
        raise ValueError(f"S は正方行列でなければならない: shape={S.shape}")
    if len(idx) != S.shape[0]:
        raise ValueError(f"chan_idx の長さ {len(idx)} が S の次元 {S.shape[0]} と違う")
    src = np.asarray(data)
    out_dtype = np.dtype(dtype) if dtype is not None else np.float64
    out = np.array(src, dtype=out_dtype, copy=True)
    obs = np.asarray(src[:, idx], dtype=np.float64)
    # OBS = TRUE @ S  ->  S.T @ TRUE.T = OBS.T
    true_T = np.linalg.solve(S.T, obs.T)
    out[:, idx] = true_T.T.astype(out_dtype, copy=False)
    return out


def uncompensate(data: ArrayLike, S: ArrayLike, chan_idx: Sequence[int],
                 dtype: np.dtype | str | None = None) -> NDArray[np.floating]:
    """`compensate` の逆（`OBS = TRUE @ S`）。向きを取り違えないよう別関数にしてある。"""
    S = np.asarray(S, dtype=np.float64)
    idx = list(chan_idx)
    if len(idx) != S.shape[0]:
        raise ValueError(f"chan_idx の長さ {len(idx)} が S の次元 {S.shape[0]} と違う")
    src = np.asarray(data)
    out_dtype = np.dtype(dtype) if dtype is not None else np.float64
    out = np.array(src, dtype=out_dtype, copy=True)
    out[:, idx] = (np.asarray(src[:, idx], dtype=np.float64) @ S).astype(out_dtype, copy=False)
    return out


# ---------------------------------------------------------------------------
# 行列の数値的健全性
# ---------------------------------------------------------------------------

def check_matrix(S: ArrayLike, names: Sequence[str] | None = None) -> dict[str, Any]:
    """スピルオーバー行列の数値指標。判定はせず値だけ返す（判定は `validate_matrix`）。

    返り値のキー: n, diag_min, diag_max, diag_is_unit, offdiag_min, offdiag_max,
    det, cond_2, cond_inf, sv_min, sv_max, max_row_offdiag_sum, diag_dominant,
    singular, inv_row_absmax, noise_gain_per_ch(=inv(S) の列ノルム)。
    `names` を渡すと `noise_gain` にチャネル名キーの dict も付ける。
    """
    S = np.asarray(S, dtype=np.float64)
    n = S.shape[0]
    info: dict[str, Any] = {}
    info["n"] = n
    info["diag_min"] = float(np.min(np.diag(S)))
    info["diag_max"] = float(np.max(np.diag(S)))
    info["diag_is_unit"] = bool(np.allclose(np.diag(S), 1.0, atol=DIAG_ATOL))
    info["offdiag_min"] = float(np.min(S - np.diag(np.diag(S))))
    info["offdiag_max"] = float(np.max(S - np.diag(np.diag(S))))
    info["det"] = float(np.linalg.det(S))
    info["cond_2"] = float(np.linalg.cond(S, 2))
    info["cond_inf"] = float(np.linalg.cond(S, np.inf))
    sv = np.linalg.svd(S, compute_uv=False)
    info["sv_min"] = float(sv.min())
    info["sv_max"] = float(sv.max())
    # 行の対角優位性（補正問題が良設定かの目安。★満たさなくても不正ではない）
    off_row = np.sum(np.abs(S), axis=1) - np.abs(np.diag(S))
    info["row_offdiag_sum"] = off_row
    info["max_row_offdiag_sum"] = float(off_row.max())
    info["diag_dominant"] = bool(np.all(np.abs(np.diag(S)) > off_row))
    info["singular"] = bool(info["sv_min"] < SINGULAR_RATIO * info["sv_max"])
    # 補正によるノイズ増幅 = inv(S) の列ノルム（チャネルごと）
    # ★特異行列でも例外を出さない（validate_matrix が SINGULAR として棄却する）
    try:
        Sinv = np.linalg.inv(S)
    except np.linalg.LinAlgError:
        Sinv = np.full((n, n), np.inf)
    info["inv_row_absmax"] = float(np.abs(Sinv).max())
    info["noise_gain_per_ch"] = np.linalg.norm(Sinv, axis=0)
    if names is not None:
        info["noise_gain"] = {nm: float(v) for nm, v in zip(names, info["noise_gain_per_ch"])}
    return info


# ---------------------------------------------------------------------------
# 単染色からのスピルオーバー推定
# ---------------------------------------------------------------------------

def _split_pos_neg(x: NDArray[np.float64], primary: NDArray[np.float64]
                   ) -> tuple[NDArray[np.bool_], NDArray[np.bool_], float]:
    """単染色対照を主検出器の値で陽性/陰性に割る（asinh 空間の Otsu 閾値）。

    返り値 `(pos, neg, thr)`。`thr` は元の線形スケールでの閾値。
    """
    v = primary
    # 外れ値に閾値が引っ張られないよう rank/asinh 的なスケールで評価する
    a = np.arcsinh(v / 150.0)
    lo, hi = np.percentile(a, [0.5, 99.5])
    a_c = np.clip(a, lo, hi)
    # Otsu（512ビン）
    hist, edges = np.histogram(a_c, bins=512)
    p = hist / hist.sum()
    centers = 0.5 * (edges[:-1] + edges[1:])
    w0 = np.cumsum(p)
    w1 = 1 - w0
    m0 = np.cumsum(p * centers) / np.maximum(w0, 1e-12)
    mT = (p * centers).sum()
    m1 = (mT - np.cumsum(p * centers)) / np.maximum(w1, 1e-12)
    sb = w0 * w1 * (m0 - m1) ** 2
    k = int(np.nanargmax(sb))
    thr_a = centers[k]
    thr = float(np.sinh(thr_a) * 150.0)
    pos = v > thr
    neg = v <= thr
    return pos, neg, thr


def spillover_from_single_stains(controls: Mapping[str, NDArray[np.float64]],
                                 fluor_idx: Sequence[int],
                                 fluor_names: Sequence[str],
                                 min_pos: int = 100,
                                 method: str = "median"
                                 ) -> tuple[NDArray[np.float64], dict[str, Any]]:
    """古典的な単染色スピルオーバー推定。

    controls    : {主検出器名: (N, PAR) 配列}
    fluor_idx   : 蛍光chの列インデックス（行列の並び順）
    fluor_names : 対応する名前。行列の並び順を定義する

    返り値 `(S, report)`。`S[i, j]` = 主検出器 `fluor_names[i]` の色素が
    検出器 `fluor_names[j]` に漏れる割合、`S[i,i] = 1`。対照が無い行は恒等のまま。

    ★これ単体を信用しないこと（§8.2-C8）。`median(pos) - median(neg)` は
      自家蛍光に支配され、色素ゼロの未染色チューブでも偽のスピルが出る。
      既定は `spillover_af_matched` を使い、これは比較用に残す。
    """
    n = len(fluor_idx)
    S = np.eye(n)
    report: dict[str, Any] = {}
    fluor_names = list(fluor_names)
    for prim_name, data in controls.items():
        i = fluor_names.index(prim_name)
        F = np.asarray(data, dtype=np.float64)[:, list(fluor_idx)]
        pos, neg, thr = _split_pos_neg(F, F[:, i])
        if pos.sum() < min_pos:
            report[prim_name] = dict(error=f"陽性イベントが {int(pos.sum())} 個しかない")
            continue
        if method == "median":
            mpos = np.median(F[pos], axis=0)
            mneg = np.median(F[neg], axis=0)
            num = mpos - mneg
            den = num[i]
            row = num / den
        elif method == "regress":
            # 陰性中央値を引いた上での ch j 対 ch i の原点通過回帰
            mneg = np.median(F[neg], axis=0)
            X = F[pos] - mneg
            xi = X[:, i]
            row = (X * xi[:, None]).sum(0) / (xi * xi).sum()
        else:
            raise ValueError(method)
        row[i] = 1.0
        S[i] = row
        report[prim_name] = dict(n_pos=int(pos.sum()), n_neg=int(neg.sum()),
                                 thr=float(thr),
                                 med_pos=np.median(F[pos], axis=0),
                                 med_neg=np.median(F[neg], axis=0))
    return S, report


def _scatter_bins(sc: NDArray[np.float64], nb: tuple[int, int] = (4, 4)) -> NDArray[np.int_]:
    """scatter 2列の分位ビン -> イベントごとの整数ビンID。"""
    sc = np.asarray(sc, dtype=np.float64)
    q0 = np.quantile(sc[:, 0], np.linspace(0, 1, nb[0] + 1)[1:-1])
    b0 = np.digitize(sc[:, 0], q0)
    q1 = np.quantile(sc[:, 1], np.linspace(0, 1, nb[1] + 1)[1:-1])
    b1 = np.digitize(sc[:, 1], q1)
    return b0 * nb[1] + b1


def _binned_median_shift(F: NDArray[np.float64], bid: NDArray[np.int_],
                         pos: NDArray[np.bool_], neg: NDArray[np.bool_],
                         min_n: int = 15) -> NDArray[np.float64]:
    """scatter ビン内の (陽性中央値 - 陰性中央値) を重み付き平均したシフト量。

    ビン内で取ることで、細胞サイズ・顆粒度で決まる自家蛍光が pos/neg 両方に
    共通にかかって打ち消される（§8.2-C8）。返り値は絶対値（正規化しない）。
    """
    num = np.zeros(F.shape[1])
    wtot = 0.0
    for b in np.unique(bid):
        m = bid == b
        p, q = m & pos, m & neg
        if p.sum() < min_n or q.sum() < min_n:
            continue
        w = float(min(p.sum(), q.sum()))
        num += w * (np.median(F[p], axis=0) - np.median(F[q], axis=0))
        wtot += w
    if wtot == 0:
        return np.full(F.shape[1], np.nan)
    return num / wtot


def _af_slopes(F: NDArray[np.float64], sc: NDArray[np.float64],
               pos: NDArray[np.bool_], neg: NDArray[np.bool_], i: int,
               nb: tuple[int, int] = (4, 4), min_n: int = 15) -> NDArray[np.float64]:
    """自家蛍光整合した中央値差から、主検出器 i を 1 に正規化した行を作る。"""
    bid = _scatter_bins(sc, nb)
    d = _binned_median_shift(F, bid, pos, neg, min_n)
    if not np.isfinite(d[i]) or d[i] == 0:
        return np.full(F.shape[1], np.nan)
    return d / d[i]


def _af_regress_row(F: NDArray[np.float64], sc: NDArray[np.float64],
                    pos: NDArray[np.bool_], neg: NDArray[np.bool_], i: int,
                    nb: tuple[int, int] = (4, 4), min_n: int = 15) -> NDArray[np.float64]:
    """自家蛍光整合した**回帰**で行を作る（`compute_from_controls` の既定）。

    scatter 分位ビンごとに陰性中央値を引いてから原点通過の最小二乗を取り、
    全ビンを分母ごと足し合わせる。`S[i,j]` の定義（検出器 j 対 i の傾き）
    そのものを測っているので、残差（同じく傾きで測る）と整合する。

    実測（19ペア残差 RMS、base=S_file にマージ後）:
      この回帰 0.0883 / `_af_slopes` の中央値差比 0.1493 / 参照 S_recommended 0.0664。
    ★§8.2-C16 の「採否は残差で判定する」に従い、既定をこちらにした。
      `_af_slopes`（＝`spillover_af_matched` と同じ）も選べる。
    """
    bid = _scatter_bins(sc, nb)
    num = np.zeros(F.shape[1])
    den = 0.0
    for b in np.unique(bid):
        m = bid == b
        p, q = m & pos, m & neg
        if p.sum() < min_n or q.sum() < min_n:
            continue
        X = F[p] - np.median(F[q], axis=0)      # ビン内の自家蛍光ベースラインを除去
        xi = X[:, i]
        if xi.size >= 20:                        # 飽和・外れ値を回帰に入れない（§8.3-T13）
            keep = (xi > np.percentile(xi, 0.5)) & (xi < np.percentile(xi, 99.5))
            X, xi = X[keep], xi[keep]
        num += (X * xi[:, None]).sum(0)
        den += float((xi * xi).sum())
    if den <= 0:
        return np.full(F.shape[1], np.nan)
    r = num / den
    if not np.isfinite(r[i]) or r[i] == 0:
        return np.full(F.shape[1], np.nan)
    return r / r[i]


def spillover_af_matched(controls: Mapping[str, tuple[NDArray[np.float64], NDArray[np.float64]]],
                         names: Sequence[str],
                         unstained: tuple[NDArray[np.float64], NDArray[np.float64]] | None = None,
                         nb: tuple[int, int] = (4, 4)
                         ) -> tuple[NDArray[np.float64], dict[str, Any]]:
    """自家蛍光整合スピルオーバー推定（アーティファクト null 付き）。★既定の推定法。

    controls  : {主検出器名: (蛍光行列(N,n), scatter行列(N,2))}
    unstained : 未染色チューブの (蛍光行列, scatter行列)。同じ割合のゲートを
                未染色に当てたときのシフト量を「色素ゼロのときのアーティファクト」
                として null に置き、SNR = |実測シフト| / |null シフト| を出す。

    返り値 `(S, report)`。`report[k]['snr'][j]` を必ず見ること（§8.2-C9）。
    SNR を見ないと、CD4-APC の APC→V500-C のような「ゲート安定だが
    SNR 2.9 の純アーティファクト」を実在のスピルとして採用してしまう。
    """
    names = list(names)
    n = len(names)
    S = np.eye(n)
    report: dict[str, Any] = {}
    for k, (F, sc) in controls.items():
        F = np.asarray(F, dtype=np.float64)
        sc = np.asarray(sc, dtype=np.float64)
        i = names.index(k)
        pos, neg, thr = _split_pos_neg(F, F[:, i])
        row = _af_slopes(F, sc, pos, neg, i, nb)
        frac = float(pos.mean())

        d0: NDArray[np.float64] | None = None
        dS: NDArray[np.float64] | None = None
        if unstained is not None:
            U, usc = np.asarray(unstained[0], dtype=np.float64), np.asarray(unstained[1], dtype=np.float64)
            # 未染色に「同じ陽性割合」のゲートを当てる = 色素ゼロのときの見かけシフト
            cut = np.quantile(U[:, i], 1 - frac)
            up, un = U[:, i] > cut, U[:, i] <= cut
            d0 = _binned_median_shift(U, _scatter_bins(usc, nb), up, un)
            dS = _binned_median_shift(F, _scatter_bins(sc, nb), pos, neg)
            with np.errstate(invalid="ignore", divide="ignore"):
                snr = np.abs(dS) / np.maximum(np.abs(d0), 1e-9)
            snr[i] = np.inf
        else:
            snr = np.full(n, np.inf)

        row = np.asarray(row, dtype=np.float64)
        row[i] = 1.0
        S[i] = row
        report[k] = dict(n_pos=int(pos.sum()), n_neg=int(neg.sum()), frac=frac,
                         thr=float(thr), snr=snr, shift=dS, null_shift=d0,
                         ok=bool(np.all(np.isfinite(row))))
    return S, report


def slope(x: ArrayLike, y: ArrayLike, robust: bool = True) -> tuple[float, float]:
    """`y` の `x` に対する最小二乗の傾きと切片。残留スピルオーバーの定量に使う。

    `robust=True` では中央99%（0.5〜99.5パーセンタイル）だけを使う。
    飽和イベント（262143 に張り付いた 4〜21%）を回帰に入れないため（§8.3-T13）。
    """
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    if x.size == 0:
        return np.nan, np.nan
    if robust:
        keep = (x > np.percentile(x, 0.5)) & (x < np.percentile(x, 99.5))
        x, y = x[keep], y[keep]
    if x.size < 2:
        return np.nan, np.nan
    xm, ym = x.mean(), y.mean()
    sxx = ((x - xm) ** 2).sum()
    if sxx <= 0:
        return np.nan, np.nan
    b = ((x - xm) * (y - ym)).sum() / sxx
    a = ym - b * xm
    return float(b), float(a)


# ===========================================================================
# ★ここから新規（ARCHITECTURE §4.3）
# ===========================================================================

def validate_matrix(S: ArrayLike, names: Sequence[str]) -> dict[str, Any]:
    """補正行列の受入判定。

    返り値::

        {"ok": bool,
         "errors":   [{"code":..., "ch":..., "detail":...}],   # ok=False にする
         "warnings": [{"code":..., "ch":..., "detail":...}],   # 表示のみ
         "metrics":  check_matrix() の結果 + noise_gain(名前キー)}

    errors（棄却）
      ``NOT_SQUARE``        正方行列でない / 名前の数と合わない
      ``NOT_FINITE``        NaN / Inf を含む
      ``DIAG_NOT_ONE``      対角が 1.0 でない（atol=1e-9）
      ``SINGULAR``          sv_min < 1e-12 * sv_max
      ``NEGATIVE_OFFDIAG``  非対角に負値（物理的にありえない）

    warnings（表示して実験者に判断させる）
      ``IDENTITY_ROW``      非対角が全ゼロの行。対応する単染色があれば実測を促す
                            （このデータの Alexa 488-A が該当。実測 0.574 が存在する）
      ``HIGH_NOISE_GAIN``   noise_gain_per_ch > 3.0（file 行列の BV711 = 3.84）
      ``ILL_CONDITIONED``   cond_2 > 50
      ``NOT_DIAG_DOMINANT`` 行の非対角絶対値和が対角以上

    ★★ 非対角が 1 を超えることは errors にも warnings にもしない。
       PerCP-Cy5.5→BV711 = 2.86 は実測で確認された正当な値であり、
       「非対角<1」を検証条件にすると正しい行列を誤って棄却する（§2-A / §8.2-C11）。
    """
    A = np.asarray(S, dtype=np.float64)
    names = list(names)
    errors: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    def err(code: str, ch: str | None, detail: str) -> None:
        errors.append({"code": code, "ch": ch, "detail": detail})

    def warn(code: str, ch: str | None, detail: str) -> None:
        warnings.append({"code": code, "ch": ch, "detail": detail})

    if A.ndim != 2 or A.shape[0] != A.shape[1]:
        err("NOT_SQUARE", None, f"shape={A.shape}")
        return {"ok": False, "errors": errors, "warnings": warnings, "metrics": {}}
    n = A.shape[0]
    if len(names) != n:
        err("NOT_SQUARE", None, f"names={len(names)} 個, 行列={n}x{n}")
        return {"ok": False, "errors": errors, "warnings": warnings, "metrics": {}}
    if not np.all(np.isfinite(A)):
        bad = np.argwhere(~np.isfinite(A))
        err("NOT_FINITE", None,
            "非有限値 %d 個 (例: %s)" % (len(bad), ", ".join(
                f"{names[i]}->{names[j]}" for i, j in bad[:5])))
        return {"ok": False, "errors": errors, "warnings": warnings, "metrics": {}}

    m = check_matrix(A, names)

    # --- errors -----------------------------------------------------------
    d = np.diag(A)
    for i in np.flatnonzero(np.abs(d - 1.0) > DIAG_ATOL):
        err("DIAG_NOT_ONE", names[i], f"{d[i]:.6g}")
    if m["singular"]:
        err("SINGULAR", None, f"sv_min={m['sv_min']:.3e} sv_max={m['sv_max']:.3e}")
    off = A - np.diag(d)
    for i, j in np.argwhere(off < -NEG_OFFDIAG_ATOL):
        err("NEGATIVE_OFFDIAG", names[i], f"{names[i]}->{names[j]} = {A[i, j]:.6g}")

    # --- warnings ---------------------------------------------------------
    for i in range(n):
        if np.allclose(off[i], 0.0, atol=IDENTITY_ROW_ATOL):
            warn("IDENTITY_ROW", names[i],
                 "非対角が全ゼロ。単染色対照があれば実測して上書きすること")
    ng = m["noise_gain_per_ch"]
    for j in np.flatnonzero(ng > NOISE_GAIN_WARN):
        warn("HIGH_NOISE_GAIN", names[j], f"{ng[j]:.2f}")
    if m["cond_2"] > COND_WARN:
        warn("ILL_CONDITIONED", None, f"cond_2={m['cond_2']:.2f}")
    for i in np.flatnonzero(m["row_offdiag_sum"] >= np.abs(d)):
        warn("NOT_DIAG_DOMINANT", names[i],
             f"非対角和={m['row_offdiag_sum'][i]:.3f} >= 対角={d[i]:.3f}")

    return {"ok": len(errors) == 0, "errors": errors, "warnings": warnings, "metrics": m}


def _keyword(text: Mapping[str, Any], name: str) -> str | None:
    """TEXT から `$` の有無・大小文字を問わずキーワードを引く（§8.1-P5）。"""
    if not text:
        return None
    for k in (name, "$" + name, name.upper(), "$" + name.upper(),
              name.lstrip("$"), name.lstrip("$").upper()):
        if k in text:
            v = text[k]
            return v if v is None else str(v)
    lower = {str(k).lstrip("$").upper(): v for k, v in text.items()}
    key = name.lstrip("$").upper()
    if key in lower:
        v = lower[key]
        return v if v is None else str(v)
    return None


def _laser_quanta(text: Mapping[str, Any], max_lasers: int = 8) -> dict[str, float]:
    """TEXT から `LASERnASF`（レーザごとの量子）を集める。

    実測: LASER1ASF(Blue)=0.6392929 / LASER2ASF(Red)=0.7715072 /
    LASER3ASF(Violet)=0.8291656。どのchがどのレーザかを示すキーワードは
    このデータには無いので、チャネルごとに全候補を試して最も合う q を採る。
    """
    out: dict[str, float] = {}
    for n in range(1, max_lasers + 1):
        v = _keyword(text, f"LASER{n}ASF")
        if v is None:
            continue
        try:
            q = float(str(v).strip())
        except ValueError:
            continue
        if np.isfinite(q) and q > 0:
            nm = _keyword(text, f"LASER{n}NAME")
            label = f"LASER{n}ASF({nm})" if nm else f"LASER{n}ASF"
            out[label] = q
    return out


def detect_compensation_state(data: ArrayLike, fluor_idx: Sequence[int],
                              text: Mapping[str, Any],
                              tol: float = LATTICE_TOL) -> dict[str, Any]:
    """量子化格子テストでデータが補正済みかを判定する（§1.4）。

    FCS の値は float32 で書かれているが実体は「ADCカウント × 定数 q」なので、
    未補正なら `v/q` が整数格子に乗る。q は TEXT の `LASER1ASF` /
    `LASER2ASF` / `LASER3ASF`（実測 0.6392929 / 0.7715072 / 0.8291656）。
    補正すると 12個の異なる格子の線形結合になり、`|v/q - round(v/q)|` は
    [0, 0.5] の一様分布になって格子が消える。

    返り値::

        {"state": "raw"|"compensated"|"unknown",
         "per_channel": {ch_index: {"q":..., "max_dev":..., "frac_near_zero":...,
                                    "median_dev":..., "n_used":..., "on_lattice":...}},
         "evidence": str}

    ★`APPLY COMPENSATION` キーワードは判定に使わない（§8.2-C1）。値が
      'TRUE'/'True' とファイルで揺れるうえ、意味は「読み手が適用せよ」であって
      補正済みという記録ではない。
    ★負値の有無も判定に使わない（未補正でも 6.7〜18% が負。§8.2-C2）。
    ★飽和イベント（`$PnR`-1 = 262143）は格子から外れるので除外して測る。
    """
    X = np.asarray(data)
    idx = list(fluor_idx)
    quanta = _laser_quanta(text)
    per_channel: dict[int, dict[str, Any]] = {}

    if not quanta:
        return {"state": "unknown", "per_channel": {},
                "evidence": "TEXT に LASERnASF が無く量子が決められない。"
                            "量子化格子テストは実行できない"}

    qvals = np.array(sorted(set(quanta.values())), dtype=np.float64)
    n_on = 0
    n_off = 0
    for c in idx:
        v = np.asarray(X[:, c], dtype=np.float64)
        keep = np.isfinite(v)
        pnr = _keyword(text, f"$P{c + 1}R")
        if pnr is not None:
            try:
                sat = float(pnr) - 1.0
                keep &= np.abs(v) < sat          # ADC天井は格子から外れる
            except ValueError:
                pass
        vv = v[keep]
        if vv.size < 50:
            per_channel[c] = {"q": None, "max_dev": None, "frac_near_zero": None,
                              "median_dev": None, "n_used": int(vv.size),
                              "on_lattice": None}
            continue
        best: tuple[float, float, float, float] | None = None   # (med, q, max, frac)
        for q in qvals:
            dev = np.abs(vv / q - np.round(vv / q))
            med = float(np.median(dev))
            if best is None or med < best[0]:
                best = (med, float(q), float(dev.max()), float((dev < tol).mean()))
        assert best is not None
        med, q, mx, frac = best
        on = bool(frac >= LATTICE_FRAC_MIN and med <= LATTICE_MED_MAX)
        per_channel[c] = {"q": q, "max_dev": mx, "frac_near_zero": frac,
                          "median_dev": med, "n_used": int(vv.size), "on_lattice": on}
        if on:
            n_on += 1
        elif frac <= LATTICE_FRAC_COMPED:
            n_off += 1

    n_ch = len([c for c in idx if per_channel[c]["q"] is not None])
    if n_ch == 0:
        return {"state": "unknown", "per_channel": per_channel,
                "evidence": "有効なイベントが少なすぎて判定できない"}

    q_list = ", ".join(f"{k}={v:.7g}" for k, v in sorted(quanta.items()))
    if n_on >= LATTICE_CH_FRAC_RAW * n_ch:
        med_max = max(per_channel[c]["median_dev"] for c in idx
                      if per_channel[c]["on_lattice"])
        state = "raw"
        ev = (f"{n_on}/{n_ch} 蛍光chが LASERnASF の整数格子に乗る"
              f"（偏差中央値 <= {med_max:.2e} q）。量子: {q_list}。"
              "補正済みなら12個の異なる格子の線形結合になり共通の量子は残らない")
    elif n_off == n_ch:
        state = "compensated"
        ev = (f"{n_ch}/{n_ch} 蛍光chで格子が消えている"
              f"（|v/q - round| が [0,0.5] にほぼ一様）。量子: {q_list}")
    else:
        state = "unknown"
        ev = (f"格子上 {n_on}ch / 格子なし {n_off}ch / 全 {n_ch}ch と判定が割れた。"
              f"量子: {q_list}")
    return {"state": state, "per_channel": per_channel, "evidence": ev}


def merge_matrices(S_base: ArrayLike, S_meas: ArrayLike, report: Mapping[str, Any],
                   names: Sequence[str], snr_min: float = SNR_MIN_DEFAULT
                   ) -> tuple[NDArray[np.float64], list[list[str]]]:
    """★採用行列（`S_recommended`）の生成。

    `S_base`（通常はファイルの `$SPILLOVER`）を土台に、`S_meas` のうち
    `report[row]['snr'][col] >= snr_min` を満たすエントリだけを
    ★★行単位ではなくエントリ単位で★★ 上書きする。

    返り値 `(S, provenance)`。`provenance[i][j]` は
    ``"self"``（対角） / ``"file"``（土台のまま） / ``"measured"``（実測で上書き）。

    ★行ごと置換は禁止（§8.2-C17）。`S_meas` の未測定エントリは 0 だが
      「スピルオーバーが無い」ではない。行ごと置換すると、たとえば APC 行の
      BV711(file 0.2646) / BV786(file 0.1349) という実在の漏れ込みが消える。
    ★非対角の負値は物理的にありえないので、実測値が負のエントリは上書きしない
      （土台の値を残す）。`validate_matrix` の NEGATIVE_OFFDIAG を避けるため。

    実測（このデータで信頼13エントリを上書きした場合）:
      cond 22.68 -> 16.15、恒等行 1 -> 0、A488->PE 0.0 -> 0.5737、
      BV711 のノイズ増幅 3.84 -> 3.10、19ペアの残差 RMS 0.276 -> 0.066。
    ★採否は cond ではなく残差で判定すること（§8.2-C16）。cond だけで選ぶと
      S_hybrid(cond 13.39, 残差RMS 0.87) のような劣った行列を掴む。
    """
    B = np.array(S_base, dtype=np.float64, copy=True)
    M = np.asarray(S_meas, dtype=np.float64)
    names = list(names)
    n = len(names)
    if B.shape != (n, n) or M.shape != (n, n):
        raise ValueError(f"行列の形が名前の数と合わない: base={B.shape} meas={M.shape} names={n}")

    prov = [["self" if i == j else "file" for j in range(n)] for i in range(n)]
    for row_name, entry in (report or {}).items():
        if row_name not in names:
            continue
        if not isinstance(entry, Mapping):
            continue
        if entry.get("error") or entry.get("usable") is False:
            continue
        i = names.index(row_name)
        snr_raw = entry.get("snr")
        if snr_raw is None:
            continue
        if isinstance(snr_raw, Mapping):
            snr = np.array([float(snr_raw.get(nm, -np.inf)) for nm in names], dtype=np.float64)
        else:
            snr = np.asarray(snr_raw, dtype=np.float64).ravel()
            if snr.size != n:
                continue
        for j in range(n):
            if j == i:
                continue
            if not np.isfinite(snr[j]) or snr[j] < snr_min:
                continue
            val = M[i, j]
            if not np.isfinite(val) or val < 0.0:
                continue                      # 非物理な実測値は採らない
            B[i, j] = val
            prov[i][j] = "measured"
    np.fill_diagonal(B, 1.0)
    return B, prov


# ---------------------------------------------------------------------------
# 対照からの一括推定（/api/comp/estimate の中身）
# ---------------------------------------------------------------------------

def brightness_ratio(control_primary: ArrayLike, unstained_primary: ArrayLike,
                     pct: float = 99.5) -> float:
    """未染色比 = p99.5(対照の主検出器) / p99.5(未染色の同ch)（§1.3）。

    10 未満の対照から行を作らないこと（§8.2-C10）。CD8 PE-Cy7 = 4.5 が該当。
    """
    a = np.asarray(control_primary, dtype=np.float64)
    b = np.asarray(unstained_primary, dtype=np.float64)
    pb = float(np.percentile(b, pct))
    if pb == 0:
        return float("inf")
    return float(np.percentile(a, pct) / pb)


def _gate_stability(F: NDArray[np.float64], sc: NDArray[np.float64], i: int,
                    neg: NDArray[np.bool_], nb: tuple[int, int],
                    levels: Sequence[float] = GATE_STRINGENCY,
                    estimator: str = "regress"
                    ) -> tuple[dict[str, NDArray[np.float64]], NDArray[np.float64]]:
    """ゲート厳しさ（主検出器の上位 x%）を変えたときの推定行の安定性（§8.2-C8(c)）。

    返り値 `(per_level, cv)`。`cv[j]` = 各水準での推定値の標準偏差/|平均|。
    行の推定には本体と同じ estimator を使う（ズレた指標で安定性を見ない）。
    """
    per_level: dict[str, NDArray[np.float64]] = {}
    rows = []
    v = F[:, i]
    for p in levels:
        cut = np.percentile(v, 100.0 - p)
        pos_p = v > cut
        if estimator == "regress":
            row = _af_regress_row(F, sc, pos_p, neg, i, nb)
        else:
            row = _af_slopes(F, sc, pos_p, neg, i, nb)
        per_level[f"p{p:g}"] = row
        rows.append(row)
    R = np.vstack(rows)
    with np.errstate(invalid="ignore", divide="ignore"):
        mean = np.nanmean(R, axis=0)
        sd = np.nanstd(R, axis=0)
        cv = np.abs(sd / np.where(np.abs(mean) > 1e-12, mean, np.nan))
    return per_level, cv


def compute_from_controls(controls: Sequence[Mapping[str, Any]],
                          names: Sequence[str],
                          base: ArrayLike | None = None,
                          unstained: Mapping[str, Any] | tuple[ArrayLike, ArrayLike] | None = None,
                          method: str = "af_matched",
                          scatter_bins: tuple[int, int] = (4, 4),
                          snr_min: float = SNR_MIN_DEFAULT,
                          brightness_min: float = BRIGHTNESS_MIN_DEFAULT,
                          gate_cv_max: float = GATE_CV_MAX_DEFAULT,
                          min_pos: int = 100,
                          row_estimator: str = "regress") -> dict[str, Any]:
    """単染色対照から補正行列を作る一連の処理（`POST /api/comp/estimate` の中身）。

    引数
    ----
    controls : 対照のリスト。各要素は::

        {"key": "s3",                       # sample_id など識別子（省略可）
         "primary_channel": "Alexa 488-A",  # この対照の色素の主検出器
         "fluor":   (N, n) 配列,            # 蛍光ch。列は `names` の順
         "scatter": (N, 2) 配列}            # FSC-A, SSC-A（af_matched に必要）

    names   : 行列の並び順（`$SPILLOVER` のラベル順）
    base    : 土台にする行列（通常はファイルの `$SPILLOVER`）。
              None なら単位行列を土台にするが、**単独使用は非推奨**（§8.2-C18）。
              12行中8行に単染色が無く、非対角132中119が未検証のまま残る。
    unstained : 未染色チューブ `{"fluor":…, "scatter":…}` または `(fluor, scatter)`。
              SNR の null と未染色比の分母に使う。None だと SNR が出せないので
              全エントリが SNR=inf 扱いになり、アーティファクトを弾けなくなる。
    method  : ``"af_matched"``（既定）または ``"classical"``
    row_estimator : `method="af_matched"` のときの行の測り方。
              ``"regress"``（既定）= scatter ビン内で陰性ベースラインを引いた原点通過回帰。
              ``"median_shift"`` = `spillover_af_matched` と同じ中央値差の比。
              SNR と null はどちらでも `spillover_af_matched` から取る。
              ★実測の19ペア残差 RMS: regress 0.088 / median_shift 0.149
              （参照 `S_recommended` は 0.066）。§8.2-C16「採否は残差で判定」に
              従って regress を既定にした。

    エントリの採用条件（3つを全て満たすこと。§8.2-C8/C9/C10）
      1. 対照の未染色比 >= `brightness_min`（既定10）
      2. SNR >= `snr_min`（既定5）
      3. ゲート厳しさ 20/10/5/2/1% 間の CV <= `gate_cv_max`（既定0.25）

    返り値::

        {"channels": [...], "matrix": (n,n) ndarray, "provenance": [[...]],
         "measured": (n,n) ndarray,          # 採用前の実測行列
         "qc": {"ok":…, "errors":[…], "warnings":[…], "cond_2":…, "det":…,
                "noise_gain_per_ch": {ch: …}, "residual_rms":…, "residual_max":…},
         "per_control": [{"key":…, "primary_channel":…, "n_pos":…, "threshold":…,
                          "brightness_ratio":…, "usable":…, "row":{ch:val},
                          "snr":{ch:val}, "gate_stability":{ch:{…,"cv":…}},
                          "accepted":{ch:bool}, "reason":…}]}
    """
    names = list(names)
    n = len(names)
    if method not in ("af_matched", "classical"):
        raise ValueError(f"method は af_matched か classical: {method!r}")
    if row_estimator not in ("regress", "median_shift"):
        raise ValueError(f"row_estimator は regress か median_shift: {row_estimator!r}")

    if unstained is None:
        U_f = U_s = None
    elif isinstance(unstained, Mapping):
        U_f = np.asarray(unstained["fluor"], dtype=np.float64)
        U_s = np.asarray(unstained["scatter"], dtype=np.float64) if unstained.get("scatter") is not None else None
    else:
        U_f = np.asarray(unstained[0], dtype=np.float64)
        U_s = np.asarray(unstained[1], dtype=np.float64)

    S_meas = np.eye(n)
    agg_snr = np.zeros((n, n))          # 全フィルタを通ったエントリのみ SNR を残す
    acc_vals: dict[tuple[int, int], list[float]] = {}
    per_control: list[dict[str, Any]] = []

    for spec in controls:
        prim = str(spec["primary_channel"])
        if prim not in names:
            raise ValueError(f"primary_channel が names に無い: {prim}")
        i = names.index(prim)
        F = np.asarray(spec["fluor"], dtype=np.float64)
        sc = spec.get("scatter")
        sc = None if sc is None else np.asarray(sc, dtype=np.float64)
        key = str(spec.get("key", prim))
        if F.shape[1] != n:
            raise ValueError(f"{key}: fluor の列数 {F.shape[1]} が names の数 {n} と違う")

        pos, neg, thr = _split_pos_neg(F, F[:, i])
        info: dict[str, Any] = {"key": key, "primary_channel": prim,
                                "n_pos": int(pos.sum()), "n_neg": int(neg.sum()),
                                "threshold": float(thr)}

        # (1) 未染色比
        if U_f is not None:
            br = brightness_ratio(F[:, i], U_f[:, i])
        else:
            br = float("nan")
        info["brightness_ratio"] = br
        usable = True
        reason = None
        if int(pos.sum()) < min_pos:
            usable, reason = False, f"陽性イベントが {int(pos.sum())} 個（< {min_pos}）"
        elif np.isfinite(br) and br < brightness_min:
            usable, reason = False, (f"p99.5/未染色 = {br:.1f} (< {brightness_min:g})。"
                                     "輝度不足で行を測定できない")
        info["usable"] = usable
        if reason:
            info["reason"] = reason

        # (2) 行の推定
        if method == "af_matched":
            if sc is None:
                raise ValueError(f"{key}: af_matched には scatter が要る")
            ctrl = {prim: (F, sc)}
            uns = (U_f, U_s) if (U_f is not None and U_s is not None) else None
            S1, rep1 = spillover_af_matched(ctrl, names, unstained=uns, nb=scatter_bins)
            snr = np.asarray(rep1[prim]["snr"], dtype=np.float64)
            if row_estimator == "regress":
                row = _af_regress_row(F, sc, pos, neg, i, scatter_bins)
                row[i] = 1.0
            else:
                row = S1[i].copy()
        else:
            S1, rep1 = spillover_from_single_stains({prim: F}, list(range(n)), names,
                                                    min_pos=min_pos)
            row = S1[i].copy()
            snr = np.full(n, np.inf)

        # (3) ゲート安定性
        if sc is not None:
            per_level, cv = _gate_stability(F, sc, i, neg, scatter_bins,
                                            estimator=row_estimator)
            info["gate_stability"] = {
                names[j]: {**{k: (float(v[j]) if np.isfinite(v[j]) else None)
                              for k, v in per_level.items()},
                           "cv": (float(cv[j]) if np.isfinite(cv[j]) else None)}
                for j in range(n) if j != i}
        else:
            cv = np.full(n, np.nan)

        info["row"] = {names[j]: (float(row[j]) if np.isfinite(row[j]) else None)
                       for j in range(n) if j != i}
        info["snr"] = {names[j]: (float(snr[j]) if np.isfinite(snr[j]) else None)
                       for j in range(n) if j != i}

        accepted: dict[str, bool] = {}
        for j in range(n):
            if j == i:
                continue
            ok = bool(usable and np.isfinite(row[j]) and row[j] >= 0.0
                      and np.isfinite(snr[j]) and snr[j] >= snr_min
                      and (not np.isfinite(cv[j]) or cv[j] <= gate_cv_max))
            accepted[names[j]] = ok
            if ok:
                acc_vals.setdefault((i, j), []).append(float(row[j]))
                agg_snr[i, j] = max(agg_snr[i, j], float(snr[j]))
        info["accepted"] = accepted
        per_control.append(info)

    # 同じ主検出器の対照が複数あるときは中央値でまとめる
    for (i, j), vals in acc_vals.items():
        S_meas[i, j] = float(np.median(vals))

    # 土台にエントリ単位でマージ
    if base is None:
        S_base = np.eye(n)
        base_src = "identity"
    else:
        S_base = np.asarray(base, dtype=np.float64)
        base_src = "base"
    report = {names[i]: {"snr": agg_snr[i]} for i in range(n) if agg_snr[i].max() > 0}
    S, prov = merge_matrices(S_base, S_meas, report, names, snr_min=snr_min)
    if base is None:
        prov = [["self" if i == j else ("measured" if prov[i][j] == "measured" else "none")
                 for j in range(n)] for i in range(n)]

    qc = validate_matrix(S, names)
    m = qc.get("metrics", {})
    qc_out: dict[str, Any] = {"ok": qc["ok"], "errors": qc["errors"], "warnings": qc["warnings"],
                              "cond_2": m.get("cond_2"), "det": m.get("det"),
                              "noise_gain_per_ch": m.get("noise_gain", {}),
                              "base": base_src}

    # 残差（★採否はこれで判定する。§8.2-C16）
    pairs = [(names[i], names[j]) for (i, j) in sorted(acc_vals)]
    if pairs:
        res = residual_spillover(controls, names, S, chan_pairs=pairs)
        qc_out["residual_rms"] = res["rms_comp"]
        qc_out["residual_max"] = res["max_comp"]
        qc_out["residual_rms_raw"] = res["rms_raw"]
        qc_out["residual_max_raw"] = res["max_raw"]
        qc_out["residual_entries"] = res["entries"]
    return {"channels": names, "matrix": S, "provenance": prov, "measured": S_meas,
            "qc": qc_out, "per_control": per_control}


def residual_spillover(controls: Sequence[Mapping[str, Any]], names: Sequence[str],
                       S: ArrayLike | None = None,
                       chan_pairs: Iterable[tuple[str, str]] | None = None,
                       min_pos: int = 100) -> dict[str, Any]:
    """補正後に残ったスピルオーバーの実測（`POST /api/comp/residuals` の中身）。

    各対照について主検出器で陽性ゲートを引き（★ゲートは常に **生データ** で引く。
    行列を変えてもゲートが動かないようにするため）、補正前後で
    「検出器 j 対 主検出器 i の傾き」を測る。理想は 0。

    chan_pairs : 測る (送り手, 受け手) の組。None なら各対照の主検出器から
                 他の全chへ（対照ごとに n-1 本）。

    返り値::

        {"entries": [{"control":…, "from":…, "to":…, "slope_raw":…, "slope_comp":…}],
         "rms_raw":…, "max_raw":…, "rms_comp":…, "max_comp":…, "n":…}

    ★実測（このデータ・信頼13エントリ×対照5本=19ペア）:
      生 RMS 1.3546 / max 3.1083 → S_file 0.2756 / 0.6717 → S_recommended 0.0664 / 0.2013
    """
    names = list(names)
    n = len(names)
    want: set[tuple[int, int]] | None = None
    if chan_pairs is not None:
        want = set()
        for a, b in chan_pairs:
            ia = a if isinstance(a, int) else names.index(a)
            ib = b if isinstance(b, int) else names.index(b)
            want.add((int(ia), int(ib)))

    entries: list[dict[str, Any]] = []
    for spec in controls:
        prim = str(spec["primary_channel"])
        if prim not in names:
            continue
        i = names.index(prim)
        F = np.asarray(spec["fluor"], dtype=np.float64)
        key = str(spec.get("key", prim))
        pos, _, _ = _split_pos_neg(F, F[:, i])
        if pos.sum() < min_pos:
            continue
        C = F if S is None else compensate(F, S, list(range(n)))
        for j in range(n):
            if j == i:
                continue
            if want is not None and (i, j) not in want:
                continue
            s_raw = slope(F[pos, i], F[pos, j])[0]
            s_cmp = slope(C[pos, i], C[pos, j])[0] if S is not None else s_raw
            entries.append({"control": key, "from": names[i], "to": names[j],
                            "slope_raw": float(s_raw), "slope_comp": float(s_cmp)})

    def _rms(vals: list[float]) -> tuple[float, float]:
        a = np.asarray([v for v in vals if np.isfinite(v)], dtype=np.float64)
        if a.size == 0:
            return float("nan"), float("nan")
        return float(np.sqrt((a ** 2).mean())), float(np.abs(a).max())

    rms_raw, max_raw = _rms([e["slope_raw"] for e in entries])
    rms_cmp, max_cmp = _rms([e["slope_comp"] for e in entries])
    return {"entries": entries, "rms_raw": rms_raw, "max_raw": max_raw,
            "rms_comp": rms_cmp, "max_comp": max_cmp, "n": len(entries)}
