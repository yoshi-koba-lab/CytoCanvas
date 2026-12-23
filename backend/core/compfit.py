"""単染色の対照から、補正の行列を求める。掛ける・確かめる側は core/comp.py。

``S[i, j]`` は「主検出器が i の色素の単染色での、検出器 j 対 検出器 i の傾き」。
対照の明るさや本数で確かさが違うので、行ごとではなく**値ごとに**、測れたものだけを使う
（:func:`merge_matrices`）。測れなかった値はファイルの値のまま残し、出どころを一緒に返す。
"""

from __future__ import annotations

from typing import Any, Iterable, Mapping, Sequence

import numpy as np
from numpy.typing import ArrayLike, NDArray

from .comp import compensate, validate_matrix

SNR_MIN_DEFAULT: float = 5.0         # 単染色エントリ採用の SNR 下限
#: これ以上あれば、2つの測り方（回帰と中央値の差）の答えが揃ったときだけ採る。
#: 自家蛍光の違いを漏れ込みと取り違えたマスは、この2つが 1.6〜2.7 倍食い違う
SNR_MIN_AGREED: float = 2.0
AGREE_MAX: float = 0.25
BRIGHTNESS_MIN_DEFAULT: float = 10.0  # 未染色比。CD8 PE-Cy7 = 4.5 は使用不可
GATE_CV_MAX_DEFAULT: float = 0.25    # ゲート厳しさ 20/10/5/2/1% 間の CV 上限
GATE_STRINGENCY: tuple[float, ...] = (20.0, 10.0, 5.0, 2.0, 1.0)  # 上位 x%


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

    ★これ単体を信用しないこと。`median(pos) - median(neg)` は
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
    共通にかかって打ち消される。返り値は絶対値（正規化しない）。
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
    ★「採否は残差で判定する」に従い、既定をこちらにした。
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
        if xi.size >= 20:                        # 飽和・外れ値を回帰に入れない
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


def _median_shift(F: NDArray[np.float64], sc: NDArray[np.float64] | None,
                  pos: NDArray[np.bool_], neg: NDArray[np.bool_],
                  nb: tuple[int, int] = (4, 4)) -> NDArray[np.float64]:
    """陽性と陰性の中央値の差。scatter があれば、同じ大きさの細胞どうしで比べる。"""
    if sc is not None:
        return _binned_median_shift(F, _scatter_bins(sc, nb), pos, neg)
    if not pos.any() or not neg.any():
        return np.full(F.shape[1], np.nan)
    return np.median(F[pos], axis=0) - np.median(F[neg], axis=0)


def _null_shift(blank: NDArray[np.float64], sc: NDArray[np.float64] | None, i: int,
                frac: float, nb: tuple[int, int] = (4, 4)) -> NDArray[np.float64]:
    """染まっていない細胞から、同じ割合の「陽性」を選んだときに出る見かけの差。

    色素が無くても、自家蛍光の強い細胞ほど全部の検出器で明るいので 0 にならない。
    単染色で測った差がこれより十分大きいときだけ、漏れ込みとみなせる。
    """
    cut = np.quantile(blank[:, i], 1 - frac)
    hi = blank[:, i] > cut
    return _median_shift(blank, sc, hi, ~hi, nb)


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

    返り値 `(S, report)`。`report[k]['snr'][j]` を必ず見ること。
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
            d0 = _null_shift(U, usc, i, frac, nb)
            dS = _median_shift(F, sc, pos, neg, nb)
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
    飽和イベント（262143 に張り付いた 4〜21%）を回帰に入れないため。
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


def merge_matrices(S_base: ArrayLike, S_meas: ArrayLike, report: Mapping[str, Any],
                   names: Sequence[str], snr_min: float = SNR_MIN_DEFAULT
                   ) -> tuple[NDArray[np.float64], list[list[str]]]:
    """★採用行列（`S_recommended`）の生成。

    `S_base`（通常はファイルの `$SPILLOVER`）を土台に、`S_meas` のうち
    `report[row]['snr'][col] >= snr_min` を満たすエントリだけを
    ★★行単位ではなくエントリ単位で★★ 上書きする。

    返り値 `(S, provenance)`。`provenance[i][j]` は
    ``"self"``（対角） / ``"file"``（土台のまま） / ``"measured"``（実測で上書き）。

    ★行ごと置換は禁止。`S_meas` の未測定エントリは 0 だが
      「スピルオーバーが無い」ではない。行ごと置換すると、たとえば APC 行の
      BV711(file 0.2646) / BV786(file 0.1349) という実在の漏れ込みが消える。
    ★非対角の負値は物理的にありえないので、実測値が負のエントリは上書きしない
      （土台の値を残す）。`validate_matrix` の NEGATIVE_OFFDIAG を避けるため。

    実測（このデータで信頼13エントリを上書きした場合）:
      cond 22.68 -> 16.15、恒等行 1 -> 0、A488->PE 0.0 -> 0.5737、
      BV711 のノイズ増幅 3.84 -> 3.10、19ペアの残差 RMS 0.276 -> 0.066。
    ★採否は cond ではなく残差で判定すること。cond だけで選ぶと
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
    """未染色比 = p99.5(対照の主検出器) / p99.5(未染色の同ch)。

    10 未満の対照から行を作らないこと。CD8 PE-Cy7 = 4.5 が該当。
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
    """ゲート厳しさ（主検出器の上位 x%）を変えたときの推定行の安定性。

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


def _stand_in(tubes: Sequence[tuple[str, NDArray[np.float64], NDArray[np.float64] | None]],
              prim: str, i: int
              ) -> tuple[NDArray[np.float64], NDArray[np.float64] | None] | None:
    """未染色の代わり。その色素の入っていない対照のうち、検出器 `i` がいちばん暗いもの。

    ★同じチューブの陰性の細胞では代わりにならない。自家蛍光の幅が広い組織では
      「陰性」が暗い方の半分になり、暗くて使えない対照まで通ってしまう
      （ある実データで、未染色ありの採用 11 マスが 30 マスに増えた）。
    """
    others = [(F, sc) for name, F, sc in tubes if name != prim and F.shape[0]]
    return min(others, key=lambda t: float(np.percentile(t[0][:, i], 99.5)), default=None)


def compute_from_controls(controls: Sequence[Mapping[str, Any]],
                          names: Sequence[str],
                          base: ArrayLike | None = None,
                          unstained: Mapping[str, Any] | tuple[ArrayLike, ArrayLike] | None = None,
                          method: str = "af_matched",
                          scatter_bins: tuple[int, int] = (4, 4),
                          snr_min: float | None = None,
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
              None なら単位行列を土台にするが、**単独使用は非推奨**。
              12行中8行に単染色が無く、非対角132中119が未検証のまま残る。
    unstained : 未染色チューブ `{"fluor":…, "scatter":…}` または `(fluor, scatter)`。
              SNR の null と未染色比の分母に使う。None なら `_stand_in` が、
              その色素の入っていない別の対照で代える。
    method  : ``"af_matched"``（既定）または ``"classical"``
    row_estimator : `method="af_matched"` のときの行の測り方。
              ``"regress"``（既定）= scatter ビン内で陰性ベースラインを引いた原点通過回帰。
              ``"median_shift"`` = `spillover_af_matched` と同じ中央値差の比。
              SNR と null はどちらでも `spillover_af_matched` から取る。
              ★実測の19ペア残差 RMS: regress 0.088 / median_shift 0.149
              （参照 `S_recommended` は 0.066）。「採否は残差で判定」に
              従って regress を既定にした。

    エントリの採用条件（3つを全て満たすこと）
      1. 対照の未染色比 >= `brightness_min`（既定10）
      2. SNR >= 5。または SNR >= 2 で、回帰と中央値の差の答えの食い違いが 25% 以内
         （`snr_min` を渡すと、その値だけで決める）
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

    tubes = [(str(c["primary_channel"]), np.asarray(c["fluor"], dtype=np.float64),
              None if c.get("scatter") is None else np.asarray(c["scatter"], dtype=np.float64))
             for c in controls]
    S_meas = np.eye(n)
    agg_snr = np.zeros((n, n))          # 全フィルタを通ったエントリのみ SNR を残す
    acc_vals: dict[tuple[int, int], list[float]] = {}
    per_control: list[dict[str, Any]] = []

    for spec, (prim, F, sc) in zip(controls, tubes):
        if prim not in names:
            raise ValueError(f"primary_channel が names に無い: {prim}")
        i = names.index(prim)
        key = str(spec.get("key", prim))
        if F.shape[1] != n:
            raise ValueError(f"{key}: fluor の列数 {F.shape[1]} が names の数 {n} と違う")

        pos, neg, thr = _split_pos_neg(F, F[:, i])
        info: dict[str, Any] = {"key": key, "primary_channel": prim,
                                "n_pos": int(pos.sum()), "n_neg": int(neg.sum()),
                                "threshold": float(thr)}

        # (1) 未染色比
        blank = (U_f, U_s) if U_f is not None else _stand_in(tubes, prim, i)
        lit = F[:, i]
        if blank is None:
            # 比べる相手が無いので、同じチューブの陰性と比べる。陽性の半分以上が
            # はっきり離れているとき（ビーズなど）だけ通るよう、中央値で見る
            blank = (F[neg], None if sc is None else sc[neg])
            lit = np.full(1, np.median(F[pos, i]) if pos.any() else 0.0)
        blank_f, blank_s = blank
        enough = blank_f.shape[0] >= min_pos
        br = brightness_ratio(lit, blank_f[:, i]) if enough else float("nan")
        info["brightness_ratio"] = br
        usable = True
        reason = None
        if int(pos.sum()) < min_pos:
            usable, reason = False, f"陽性イベントが {int(pos.sum())} 個（< {min_pos}）"
        elif not enough:
            usable, reason = False, (f"染まっていない細胞が {blank_f.shape[0]} 個（< {min_pos}）。"
                                     "未染色のサンプルが要る")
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
            S1, _ = spillover_af_matched({prim: (F, sc)}, names, nb=scatter_bins)
            row, other = _af_regress_row(F, sc, pos, neg, i, scatter_bins), S1[i].copy()
            row[i] = 1.0
            if row_estimator == "median_shift":
                row, other = other, row
        else:
            S1, _ = spillover_from_single_stains({prim: F}, list(range(n)), names,
                                                 min_pos=min_pos)
            row = S1[i].copy()
            other = _af_regress_row(F, sc, pos, neg, i, scatter_bins) if sc is not None else \
                np.full(n, np.nan)

        # (3) SNR = 測った差 ÷ 染まっていない細胞でも出る見かけの差
        if enough and pos.any():
            by_size = method == "af_matched" and sc is not None and blank_s is not None
            shift = _median_shift(F, sc if by_size else None, pos, neg, scatter_bins)
            null = _null_shift(blank_f, blank_s if by_size else None, i, float(pos.mean()),
                               scatter_bins)
            with np.errstate(invalid="ignore"):
                snr = np.abs(shift) / np.maximum(np.abs(null), 1e-9)
        else:
            snr = np.full(n, np.nan)
        with np.errstate(invalid="ignore"):
            agreed = np.abs(row - other) <= AGREE_MAX * np.maximum(np.abs(row), np.abs(other))
            if snr_min is None:
                trusted = (snr >= SNR_MIN_DEFAULT) | ((snr >= SNR_MIN_AGREED) & agreed)
            else:
                trusted = snr >= snr_min

        # (4) ゲート安定性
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
            ok = bool(usable and np.isfinite(row[j]) and row[j] >= 0.0 and trusted[j]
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
    # 採否はここまでに決めてある（採らなかったマスの S/N は 0 のまま）
    S, prov = merge_matrices(S_base, S_meas, report, names, snr_min=np.nextafter(0, 1))
    if base is None:
        prov = [["self" if i == j else ("measured" if prov[i][j] == "measured" else "default")
                 for j in range(n)] for i in range(n)]

    qc = validate_matrix(S, names)
    m = qc.get("metrics", {})
    qc_out: dict[str, Any] = {"ok": qc["ok"], "errors": qc["errors"], "warnings": qc["warnings"],
                              "cond_2": m.get("cond_2"), "det": m.get("det"),
                              "noise_gain_per_ch": m.get("noise_gain", {}),
                              "base": base_src}

    # 残差（★採否はこれで判定する）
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
