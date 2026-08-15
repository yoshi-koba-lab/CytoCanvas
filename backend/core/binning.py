"""密度グリッド（ARCHITECTURE.md §4.6）

散布図の描画は「サーバでビニング → uint16 グリッドだけを転送 → クライアントの
canvas で色付け」で行う（§8.5 R5/R6）。このモジュールはそのサーバ側を担当する。

パイプライン（§3 のデータフロー図）::

    analysis space の (x, y)
        │  transforms.py（描画のためだけ。ゲート計算には使わない）
        ▼
    display space の (x, y)
        │  bin2d()          np.bincount による 2D ヒストグラム
        ▼  counts (bins, bins) int64
        │  smooth()         gaussian σ=1.2 bin
        ▼  density float64
        │  density_rank()   equal-area（パーセンタイル）写像
        ▼  rank [0,1] float32     → encode_rank() → base64(zlib(uint16))
    outlier_bins()  count 1..2 の孤立ビンは別途 (row, col) で返し、
                    フロントの drawGrid が黒点で重ねる（§4.10）

座標規約（★フロントと必ず揃えること）::

    grid[ix, iy]   ix = x のビン番号（= row, 第0軸）
                   iy = y のビン番号（= col, 第1軸）
    row-major（C order）で直列化する。§4.6 の
    ``idx = ix*bins + iy`` → ``reshape(bins, bins)`` と同じ並び。
    outlier_bins() が返す (row, col) も同じ意味で row=x ビン / col=y ビン。

罠（§8.5）::

    R1  np.histogram2d を使わない（10^7 で 937.5ms vs 46.2ms＝約20倍遅い）
    R2  サブサンプリング禁止。密度は必ず全イベントで作る（20万点で24%ずれる）
    R3  σ をかけすぎない（1〜1.5 bin）。希少集団は outlier_bins() で別描画
    R4  密度→色は線形写像にしない。equal-area（パーセンタイル）写像を使う
    R5  生イベントをクライアントに送らない。512² グリッドは 144KB 固定
"""

from __future__ import annotations

import base64
import json
import os
import threading
import zlib
from dataclasses import dataclass, field
from typing import Any

import numpy as np

try:  # scipy は §10 の必須依存だが、無くても動くようにしておく
    from scipy.ndimage import gaussian_filter as _scipy_gaussian_filter

    _HAS_SCIPY = True
except ImportError:  # pragma: no cover
    _scipy_gaussian_filter = None
    _HAS_SCIPY = False


__all__ = [
    "bin2d",
    "smooth",
    "density_rank",
    "outlier_bins",
    "encode_grid",
    "encode_rank",
    "histogram1d",
    "auto_range",
    "suggest_bins",
    "density_result",
    "DensityResult",
    "FLOWJO_ANCHORS",
    "flowjo_colormap",
    "apply_colormap",
    "ColormapInfo",
    "COLORMAPS_PATH",
    "load_colormaps",
    "colormap_ids",
    "colormap_info",
    "colormap_lut",
    "resolve_background",
    "outlier_color",
]


# ---------------------------------------------------------------------------
# 内部ヘルパ
# ---------------------------------------------------------------------------
def _as_1d(a: Any, name: str) -> np.ndarray:
    """(N,) float64 の C 連続配列にする。コピーは必要なときだけ。"""
    arr = np.asarray(a)
    if arr.ndim != 1:
        arr = arr.reshape(-1)
    if arr.dtype != np.float64:
        arr = arr.astype(np.float64, copy=False)
    return arr


def _apply_mask(
    x: np.ndarray, y: np.ndarray | None, mask: np.ndarray | None
) -> tuple[np.ndarray, np.ndarray | None]:
    """bool マスク（全イベント長）または index 配列を適用する。"""
    if mask is None:
        return x, y
    m = np.asarray(mask)
    if m.dtype == np.bool_:
        if m.shape[0] != x.shape[0]:
            raise ValueError(
                f"mask length {m.shape[0]} != data length {x.shape[0]}"
            )
    elif not np.issubdtype(m.dtype, np.integer):
        raise TypeError("mask must be a bool mask or an integer index array")
    x = x[m]
    if y is not None:
        y = y[m]
    return x, y


def _edges(rng: tuple[float, float], name: str) -> tuple[float, float]:
    lo, hi = float(rng[0]), float(rng[1])
    if not (np.isfinite(lo) and np.isfinite(hi)):
        raise ValueError(f"{name} must be finite, got {rng!r}")
    if hi <= lo:
        # 退化レンジ（全イベントが同値など）。潰れないよう最小幅を与える。
        span = max(abs(lo), 1.0) * 1e-9
        hi = lo + span
    return lo, hi


def _bin_index(
    v: np.ndarray, lo: float, hi: float, bins: int
) -> tuple[np.ndarray, np.ndarray | None]:
    """display 値 → [0, bins-1] のビン番号。

    レンジ外は端のビンにクリップする（★これが「合計 = 全イベント数」を保証する）。
    非有限値（NaN/Inf）だけは番号を作れないので keep マスクで落とす。
    実データ17ファイルでは NaN/Inf は0個（§1.1）なので通常は None が返る。
    """
    scale = bins / (hi - lo)
    idx = v - lo
    idx *= scale

    keep: np.ndarray | None = None
    if not np.isfinite(idx).all():
        keep = np.isfinite(idx)
        idx = idx[keep]

    np.clip(idx, 0.0, bins - 1, out=idx)
    return idx.astype(np.int32), keep


# ---------------------------------------------------------------------------
# §4.6 契約
# ---------------------------------------------------------------------------
def bin2d(
    x: Any,
    y: Any,
    xrange: tuple[float, float],
    yrange: tuple[float, float],
    bins: int = 512,
    mask: np.ndarray | None = None,
) -> np.ndarray:
    """2D ヒストグラム。★必ず np.bincount で実装する（§4.6 / §8.5 R1）。

    Parameters
    ----------
    x, y
        ★display space の値を渡すこと（軸が非線形なので analysis space で
        等間隔にビニングすると絵が変わる）。
    xrange, yrange
        display space での軸範囲。範囲外のイベントは端のビンにクリップされ、
        **落とされない**。したがって ``grid.sum() == len(x)``（マスク適用後）。
    bins
        1軸あたりのビン数。既定 512（512² で圧縮後 144KB・イベント数非依存）。
    mask
        全イベント長の bool マスク、または index 配列。ゲート内だけを描くときに使う。
        ★サブサンプリングには使わないこと（§8.5 R2）。

    Returns
    -------
    (bins, bins) int64。``grid[ix, iy]``、ix が x ビン（row）、iy が y ビン（col）。

    実測（このマシン, float64 入力）: 10^4=0.2ms / 10^5=0.9ms / 10^6=8.0ms /
    10^7=79ms。np.histogram2d は 10^7 で 937.5ms。
    """
    if bins < 1:
        raise ValueError("bins must be >= 1")
    bins = int(bins)

    x = _as_1d(x, "x")
    y = _as_1d(y, "y")
    if x.shape[0] != y.shape[0]:
        raise ValueError(f"x and y length mismatch: {x.shape[0]} vs {y.shape[0]}")
    x, y = _apply_mask(x, y, mask)

    if x.shape[0] == 0:
        return np.zeros((bins, bins), dtype=np.int64)

    x0, x1 = _edges(xrange, "xrange")
    y0, y1 = _edges(yrange, "yrange")

    ix, keep_x = _bin_index(x, x0, x1, bins)
    iy, keep_y = _bin_index(y, y0, y1, bins)

    # 片方だけ非有限だった場合に長さを揃える
    if keep_x is not None or keep_y is not None:
        if keep_x is None:
            ix = ix[keep_y]
        elif keep_y is None:
            iy = iy[keep_x]
        else:
            both = keep_x & keep_y
            ix = ix[both[keep_x]]
            iy = iy[both[keep_y]]

    flat = ix.astype(np.intp)
    flat *= bins
    flat += iy
    counts = np.bincount(flat, minlength=bins * bins)
    return counts.reshape(bins, bins)


def smooth(
    grid: np.ndarray,
    sigma: float = 1.2,
    mode: str = "reflect",
    truncate: float = 4.0,
) -> np.ndarray:
    """ガウス平滑。約2.4ms でイベント数に依存しない（グリッドサイズだけで決まる）。

    ★σは1〜1.5 bin に抑える（§8.5 R3）。かけすぎると希少集団が消える。
    消えた分は :func:`outlier_bins` が拾ってフロントが黒点で描く。

    ★境界条件は ``"reflect"``（scipy 既定）を採る。これは**実測で決めた**:
    All.fcs の FSC-A×SSC-A グリッドは端の1行に 21.2%、端の1列に 16.2% の
    イベントが積まれている（$PnR-1=262143 への飽和。§1.8）。
    ``mode="constant"`` だとこの飽和の壁のガウス質量が配列の外へこぼれ、
    グリッド総和が 10000 → 8705.5（**-12.95%**）になり、壁が実際より
    冷たい色で描かれる。飽和は UI で警告すべき事実（§8.5 R9）なので、
    描画で薄めてはいけない。``reflect`` は総和を**厳密に保存**する
    （実測 10000.0 / 損失 0.00%）。
    参考: nearest は +4.74%（端を過大に）、mirror は -11.66%、constant は -12.95%。
    """
    if sigma is None or sigma <= 0:
        return np.asarray(grid, dtype=np.float64)
    g = np.asarray(grid, dtype=np.float64)
    if _HAS_SCIPY:
        return _scipy_gaussian_filter(g, sigma=sigma, mode=mode, truncate=truncate,
                                      cval=0.0)
    return _gaussian_fallback(g, sigma=sigma, truncate=truncate, mode=mode)


# scipy.ndimage の境界モード名 → numpy.pad の対応する名前
_PAD_MODE = {
    "reflect": "symmetric",
    "constant": "constant",
    "nearest": "edge",
    "mirror": "reflect",
    "wrap": "wrap",
}


def _gaussian_fallback(g: np.ndarray, sigma: float, truncate: float,
                       mode: str = "reflect") -> np.ndarray:
    """scipy が無い環境用の可分ガウス畳み込み。境界は scipy と同じ意味にする。"""
    npmode = _PAD_MODE.get(mode)
    if npmode is None:
        raise ValueError(f"unsupported mode {mode!r}")
    radius = int(truncate * sigma + 0.5)
    k = np.exp(-(np.arange(-radius, radius + 1) ** 2) / (2.0 * sigma * sigma))
    k /= k.sum()
    out = g
    for axis in (0, 1):
        pad = [(0, 0), (0, 0)]
        pad[axis] = (radius, radius)
        p = np.pad(out, pad, mode=npmode)
        acc = np.zeros_like(out)
        n = out.shape[axis]
        for i, w in enumerate(k):
            sl = [slice(None), slice(None)]
            sl[axis] = slice(i, i + n)
            acc += w * p[tuple(sl)]
        out = acc
    return out


def density_rank(
    grid: np.ndarray,
    support: np.ndarray | None = None,
    method: str = "midrank",
) -> np.ndarray:
    """★密度→色の equal-area（パーセンタイル）写像（§8.5 R4）。

    非ゼロビンだけを順位付けして [0,1] に正規化する。線形写像だと最頻集団だけが
    赤で他が全部青になり FlowJo に似ない。sqrt/log でもまだ足りない。

    「equal-area」の意味: 出力ランクを N 段の色に等分したとき、**各色が占める
    プロット面積（=ビン数）がほぼ等しくなる**。これが FlowJo の pseudocolor に
    見た目が近い理由。

    Parameters
    ----------
    grid
        密度グリッド。通常は :func:`smooth` を通した float グリッド。
    support
        ランク付けの対象にするビンの bool マスク。既定（None）は ``grid > 0``。
        ★平滑後のグリッドを渡すときは ``support=(raw_counts > 0)`` を渡すと、
        平滑でにじんだ空ビンが背景のまま残り、疎な領域がドットとして見える
        （FlowJo の見た目に近い）。
    method
        ``"midrank"``（既定）: 同値グループに中央順位を与える。
        ``"cdf"``: 経験分布関数（同値グループの最大順位）。

    Returns
    -------
    (bins, bins) float32。背景（support 外）は 0.0、それ以外は (0, 1]。
    最高密度ビンが 1.0 になる。

    実測: 512² で 8.5ms（イベント数に依存しない）。
    """
    g = np.asarray(grid)
    if support is None:
        nz = g > 0
    else:
        nz = np.asarray(support, dtype=bool)
        if nz.shape != g.shape:
            raise ValueError(f"support shape {nz.shape} != grid shape {g.shape}")

    out = np.zeros(g.shape, dtype=np.float32)
    vals = g[nz]
    total = vals.size
    if total == 0:
        return out
    if total == 1:
        out[nz] = 1.0
        return out

    uniq, inv, counts = np.unique(vals, return_inverse=True, return_counts=True)
    if uniq.size == 1:
        out[nz] = 1.0
        return out

    cum = np.cumsum(counts)
    if method == "cdf":
        r = cum / total
    elif method == "midrank":
        r = (cum - 0.5 * counts) / total
        # 最高密度グループが必ず 1.0 に届くよう再正規化（色域を使い切る）
        r = r / r[-1]
    else:
        raise ValueError(f"unknown method {method!r}")

    out[nz] = r[inv].astype(np.float32)
    return out


def outlier_bins(grid: np.ndarray, max_count: int = 2,
                 max_points: int | None = None) -> np.ndarray:
    """count が 1〜max_count の低密度ビンの (row, col)。

    FlowJo の 'Show Outliers' 相当。平滑（§8.5 R3）で消える希少集団を
    フロントが黒点で別描画する（§4.10 ``drawGrid(ctx, img, outliers)``）。

    ★引数は **平滑前の生カウントグリッド** を渡すこと。平滑後の float を渡すと
    「count が 1〜2」という条件が意味を失う。

    ★★ビン数がイベント数に対して細かすぎると全ビンが外れ値になる（実測）:
    All.fcs（n=10000）を 512² でビニングすると占有 8775 ビンのうち
    **8615（98%）が count 1〜2** で、黒点がプロット全体を覆って
    pseudocolor が見えなくなる。128² なら 3645 ビン中 2260（62%）、
    count の最大は 6 → 22 に上がって密度構造が出る。
    → :func:`suggest_bins` でイベント数に合わせること。

    Parameters
    ----------
    max_points
        None（既定）なら全て返す。イベント数が多いと数万点になり JSON が
        膨らむので、API 層で上限を掛けたいときに指定する（等間隔で間引く。
        ★これは表示用オーバーレイの間引きであって密度のサブサンプリングでは
        ないので §8.5 R2 には抵触しない）。

    Returns
    -------
    (K, 2) int32。列は [row(=x ビン), col(=y ビン)]。
    """
    g = np.asarray(grid)
    sel = (g >= 1) & (g <= max_count)
    rows, cols = np.nonzero(sel)
    if max_points is not None and rows.size > max_points:
        step = int(np.ceil(rows.size / max_points))
        rows = rows[::step]
        cols = cols[::step]
    return np.stack([rows, cols], axis=1).astype(np.int32, copy=False)


def encode_grid(grid: np.ndarray) -> str:
    """uint16 にクリップ→little-endian bytes→zlib.compress(level=1)→base64。

    ★§8.5 R5 の要点は「転送量が **イベント数に比例しない**」こと。
    非圧縮サイズは 512²×2B = 512KB で完全に固定、圧縮後は中身のエントロピー
    次第で多少動く。実測（512², base64 後）::

        10^4 イベント  27KB      （疎で 0 が多く良く縮む）
        10^6 イベント 139KB
        10^7 イベント 241KB      （生イベント 10^7×19ch = 760MB に対して）

    設計書の「144KB 固定」は 10^6 前後での代表値。上限は base64 後 ~700KB で
    頭打ちになるので、localhost 転送では常に数ms。
    """
    g = np.asarray(grid)
    if g.dtype != np.uint16:
        g = np.clip(g, 0, 65535)
        # float の場合は四捨五入してから丸める（切り捨てだと薄い密度が消える）
        if np.issubdtype(g.dtype, np.floating):
            g = np.rint(g)
        g = g.astype(np.uint16)
    raw = np.ascontiguousarray(g).astype("<u2", copy=False).tobytes()
    return base64.b64encode(zlib.compress(raw, 1)).decode("ascii")


def encode_rank(rank: np.ndarray) -> str:
    """密度ランク [0,1] → uint16 0..65535 → :func:`encode_grid` と同じ符号化。

    §5.2 のレスポンス ``"rank"`` フィールド用。
    """
    r = np.asarray(rank, dtype=np.float64)
    q = np.rint(np.clip(r, 0.0, 1.0) * 65535.0).astype(np.uint16)
    return encode_grid(q)


def histogram1d(
    x: Any,
    xrange: tuple[float, float],
    bins: int = 256,
    mask: np.ndarray | None = None,
) -> np.ndarray:
    """1D ヒストグラム。FlowJo のヒストグラムは256bin（256px対応）。

    bin2d と同じくレンジ外はクリップするので ``counts.sum() == len(x)``。
    ★x は display space。

    Returns
    -------
    (bins,) int64
    """
    if bins < 1:
        raise ValueError("bins must be >= 1")
    bins = int(bins)
    x = _as_1d(x, "x")
    x, _ = _apply_mask(x, None, mask)
    if x.shape[0] == 0:
        return np.zeros(bins, dtype=np.int64)
    x0, x1 = _edges(xrange, "xrange")
    ix, _ = _bin_index(x, x0, x1, bins)
    return np.bincount(ix.astype(np.intp), minlength=bins)


# ---------------------------------------------------------------------------
# 便利関数（契約の外。API 層が使いやすいように用意する）
# ---------------------------------------------------------------------------
def auto_range(
    v: Any, pad: float = 0.05, mask: np.ndarray | None = None
) -> tuple[float, float]:
    """display space の自動レンジ。§5.2 の ``"range": null`` の実装。

    実データの min/max を span の pad 倍だけ広げる。logicle なら概ね
    -0.05〜1.05 になる。非有限値は無視する。
    """
    a = _as_1d(v, "v")
    a, _ = _apply_mask(a, None, mask)
    if a.size:
        a = a[np.isfinite(a)]
    if a.size == 0:
        return (0.0, 1.0)
    lo = float(a.min())
    hi = float(a.max())
    span = hi - lo
    if span <= 0:
        span = max(abs(lo), 1.0) * 1e-3
    return (lo - pad * span, hi + pad * span)


def suggest_bins(n_events: int, max_bins: int = 512, min_bins: int = 64) -> int:
    """イベント数から適切なビン数（2の冪）を提案する。

    ★実装後の目視確認（§9.2「実装後に実データで目視確認する」）で分かったこと:
    ビン数がイベント数に対して細かすぎると、ほぼ全ビンが count 1 になり
    密度構造が消えて「ただの点描」になる。All.fcs（n=10000）を
    512² で描くと 1ビンあたり 0.04 イベント（占有率 3.35%）で密度が出ない。
    128² なら 0.61 イベント/ビンで FlowJo の pseudocolor らしい塊が見える。

    1ビンあたり約 0.6 イベントを狙って ``bins = sqrt(n / 0.6)`` を
    2の冪に丸め、``[min_bins, max_bins]`` にクリップする::

        n=10^4 -> 128    n=10^5 -> 512    n=10^6 -> 512(上限)   n=10^7 -> 512(上限)

    ★これは**表示解像度の選択**であって、サブサンプリング（§8.5 R2）ではない。
    ビン数をいくつにしても全イベントを必ずビニングする。
    """
    n = max(int(n_events), 1)
    ideal = np.sqrt(n / 0.6)
    b = int(2 ** int(round(np.log2(max(ideal, 1.0)))))
    return int(np.clip(b, min_bins, max_bins))


@dataclass
class DensityResult:
    """:func:`density_result` の返り値。§5.2 のレスポンスにそのまま流し込める。"""

    bins: int
    counts: np.ndarray  # (bins, bins) int64  平滑前の生カウント
    density: np.ndarray  # (bins, bins) float64 平滑後
    rank: np.ndarray  # (bins, bins) float32 [0,1]
    outliers: np.ndarray  # (K, 2) int32  [row, col]
    x_range: tuple[float, float] = (0.0, 1.0)
    y_range: tuple[float, float] = (0.0, 1.0)
    n_events: int = 0
    grid_max: int = 0
    n_occupied: int = 0  # count>0 のビン数
    timings_ms: dict = field(default_factory=dict)

    @property
    def outlier_frac(self) -> float:
        """占有ビンのうち外れ値ビンが占める割合。

        これが 0.9 を超えるならビンが細かすぎて黒点がプロットを覆う
        （:func:`suggest_bins` を使うか show_outliers を切ること）。
        """
        if not self.n_occupied:
            return 0.0
        return len(self.outliers) / self.n_occupied

    def to_payload(self) -> dict:
        """§5.2 の JSON レスポンス断片。"""
        return {
            "bins": self.bins,
            "x_range": [self.x_range[0], self.x_range[1]],
            "y_range": [self.y_range[0], self.y_range[1]],
            "n_events": int(self.n_events),
            "grid": encode_grid(self.counts),
            "grid_max": int(self.grid_max),
            "rank": encode_rank(self.rank),
            "outliers": self.outliers.tolist(),
        }


def density_result(
    x: Any,
    y: Any,
    xrange: tuple[float, float],
    yrange: tuple[float, float],
    bins: int | str = 512,
    sigma: float = 1.2,
    mask: np.ndarray | None = None,
    max_outlier_count: int = 2,
    max_outlier_points: int | None = None,
) -> DensityResult:
    """bin2d → smooth → density_rank → outlier_bins を1回で回す。

    ★support は生カウント（>0）で取る。平滑でにじんだ空ビンを背景のまま
    残すことで、疎な領域がドット・密な領域が塗りになり FlowJo に似る。

    bins に ``"auto"`` を渡すと :func:`suggest_bins` でイベント数から決める。
    """
    if isinstance(bins, str):
        if bins != "auto":
            raise ValueError(f"bins must be an int or 'auto', got {bins!r}")
        n = len(np.asarray(x)) if mask is None else int(
            np.count_nonzero(mask) if np.asarray(mask).dtype == np.bool_
            else np.asarray(mask).size
        )
        bins = suggest_bins(n)
    counts = bin2d(x, y, xrange, yrange, bins=bins, mask=mask)
    dens = smooth(counts, sigma=sigma)
    rank = density_rank(dens, support=(counts > 0))
    outs = outlier_bins(counts, max_count=max_outlier_count,
                        max_points=max_outlier_points)
    return DensityResult(
        bins=int(bins),
        counts=counts,
        density=dens,
        rank=rank,
        outliers=outs,
        x_range=(float(xrange[0]), float(xrange[1])),
        y_range=(float(yrange[0]), float(yrange[1])),
        n_events=int(counts.sum()),
        grid_max=int(counts.max()) if counts.size else 0,
        n_occupied=int(np.count_nonzero(counts)),
    )


# ---------------------------------------------------------------------------
# カラーマップ
#
# 本番の色付けはクライアント canvas で行う（§8.5 R6: カラーマップ変更で
# 往復させない）。ここに置くのは /api/export/png と /api/export/page（§5.6）で
# サーバ側 PNG を焼くときに同じ色が要るため。
#
# ★色の一致はアンカーの二重管理ではなく **共有 LUT ファイル** で保証する。
#   ``shared/colormaps.json`` を frontend/src/render/colormap.ts と
#   このモジュールの両方が読み、256 段の RGB をバイトそのまま使う。
#   （アンカー補間はブラウザと numpy で丸めが1ずれ得る。LUT なら差は原理的に0。）
#
#   形式: ``{"order": [id...],
#            "maps": {id: {"label","desc","bg":"light"|"dark",
#                          "lut": base64(256*3 uint8 RGB)}}}``
#
# ★JSON は生成物。手で編集しない。
# ---------------------------------------------------------------------------

#: ``shared/colormaps.json`` の位置。**このファイルからの相対**で解決する
#: （cwd に依存させない。backend/core/ → リポジトリ直下 → shared/）。
COLORMAPS_PATH = os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "shared",
    "colormaps.json"))

LUT_N = 256
"""LUT の段数。JSON の ``_n`` と一致していること。"""

#: 背景の指定 → RGB。``"light"`` は白、``"dark"`` は黒。
_BG_RGB: dict[str, tuple[int, int, int]] = {
    "light": (255, 255, 255),
    "dark": (0, 0, 0),
}

FLOWJO_ANCHORS: list[tuple[float, tuple[int, int, int]]] = [
    (0.00, (0, 150, 200)),  # 青緑（低）
    (0.25, (0, 180, 60)),  # 緑
    (0.50, (230, 225, 0)),  # 黄
    (0.75, (255, 130, 0)),  # 橙
    (1.00, (215, 20, 20)),  # 赤（高）
]
"""FlowJo 風の色アンカー。

★もう色の正本ではない（正本は ``shared/colormaps.json`` の ``flowjo``）。
  ここに残すのは **JSON が読めなかったときのフォールバック**のためだけ。
  配布物から shared/ が抜けても図が真っ黒にならないようにする。
  JSON の flowjo LUT はこのアンカーの補間と**バイト完全一致**（実測 maxdiff=0）
  なので、どちらの経路でも既存の図の色は変わらない。
"""


@dataclass(frozen=True)
class ColormapInfo:
    """カラーマップ1つ。``lut`` は (256, 3) uint8 の**読み取り専用**配列。"""

    id: str
    label: str
    desc: str
    bg: str                 # "light" | "dark"（推奨背景）
    lut: np.ndarray         # (LUT_N, 3) uint8, writeable=False

    def preview(self, steps: int = 16) -> list[list[int]]:
        """UI のプレビュー用に間引いた RGB 列（``steps`` 点、両端を含む）。"""
        k = int(np.clip(steps, 2, LUT_N))
        idx = np.rint(np.linspace(0, LUT_N - 1, k)).astype(np.int32)
        return self.lut[idx].tolist()


_CM_LOCK = threading.Lock()
_CM_CACHE: dict[str, Any] | None = None      # 起動時に1回だけ作る


def _freeze(lut: np.ndarray) -> np.ndarray:
    """キャッシュに載せる LUT は書き換え不可にする（呼び手の事故で色が壊れない）。"""
    a = np.ascontiguousarray(lut, dtype=np.uint8)
    a.flags.writeable = False
    return a


def _fallback_colormaps() -> dict[str, Any]:
    """``shared/colormaps.json`` が無い/壊れているときの最小構成。

    flowjo だけを内蔵アンカーから作る。**落とさない**のが目的
    （配布時に shared/ を入れ忘れても書き出しは動き、色も従来どおり）。
    """
    pos = np.array([p for p, _ in FLOWJO_ANCHORS], dtype=np.float64)
    cols = np.array([c for _, c in FLOWJO_ANCHORS], dtype=np.float64)
    t = np.linspace(0.0, 1.0, LUT_N)
    lut = np.empty((LUT_N, 3), dtype=np.float64)
    for ch in range(3):
        lut[:, ch] = np.interp(t, pos, cols[:, ch])
    info = ColormapInfo(id="flowjo", label="FlowJo風",
                        desc="青緑→緑→黄→橙→赤（内蔵フォールバック）",
                        bg="light", lut=_freeze(np.rint(lut).astype(np.uint8)))
    return {"order": ["flowjo"], "maps": {"flowjo": info},
            "source": None, "fallback": True}


def _parse_colormaps(doc: dict[str, Any]) -> dict[str, Any]:
    maps: dict[str, ColormapInfo] = {}
    raw = doc.get("maps") or {}
    for cid, m in raw.items():
        b64 = m.get("lut")
        if not b64:
            continue
        buf = base64.b64decode(b64)
        if len(buf) != LUT_N * 3:
            raise ValueError(
                f"colormap {cid!r}: lut は {LUT_N * 3} バイト必要（受信 {len(buf)}）")
        lut = np.frombuffer(buf, dtype=np.uint8).reshape(LUT_N, 3)
        bg = str(m.get("bg") or "light")
        if bg not in _BG_RGB:
            bg = "light"
        maps[str(cid)] = ColormapInfo(
            id=str(cid), label=str(m.get("label") or cid),
            desc=str(m.get("desc") or ""), bg=bg, lut=_freeze(lut))
    if not maps:
        raise ValueError("maps が空")
    order = [str(c) for c in (doc.get("order") or []) if str(c) in maps]
    order += [c for c in maps if c not in order]
    return {"order": order, "maps": maps, "fallback": False}


def load_colormaps(path: str | None = None, reload: bool = False) -> dict[str, Any]:
    """``shared/colormaps.json`` を読んでキャッシュする。

    ★**プロセスで1回しか読まない**。リクエストごとに JSON を開いて base64 を
      展開すると 14 × 768B の decode が描画のたびに走る（往復は増えないが無駄）。
      色定義は実行中に変わらないので、最初の呼び出しでキャッシュして使い回す。

    ファイルが無い / 壊れている場合は :func:`_fallback_colormaps`（flowjo のみ、
    内蔵アンカー）に落ちる。**例外は投げない**（配布時に shared/ が欠けても
    書き出しが全滅しないようにする）。

    Returns
    -------
    ``{"order": [id...], "maps": {id: ColormapInfo}, "source": path|None,
       "fallback": bool, "error": str|None}``
    """
    global _CM_CACHE
    if _CM_CACHE is not None and not reload and path is None:
        return _CM_CACHE

    p = path or COLORMAPS_PATH
    try:
        with open(p, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
        got = _parse_colormaps(doc)
        got["source"] = p
        got["error"] = None
    except Exception as exc:                      # 読めない → 内蔵で動かす
        got = _fallback_colormaps()
        got["error"] = f"{type(exc).__name__}: {exc}"

    if path is None:
        with _CM_LOCK:
            if _CM_CACHE is None or reload:
                _CM_CACHE = got
            return _CM_CACHE
    return got


def colormap_ids() -> list[str]:
    """選べる配色 id を JSON の ``order`` 順で返す。"""
    return list(load_colormaps()["order"])


def colormap_info(name: str = "flowjo") -> ColormapInfo:
    """配色1つのメタ + LUT。未知の名前は :class:`ValueError`。"""
    cm = load_colormaps()
    key = str(name or "flowjo")
    info = cm["maps"].get(key)
    if info is None:
        raise ValueError(
            f"未知のカラーマップ {key!r}（選べるのは {', '.join(cm['order'])}）")
    return info


def colormap_lut(name: str = "flowjo", reverse: bool = False) -> np.ndarray:
    """(256, 3) uint8 の LUT。``reverse=True`` で上下反転（低密度側と高密度側が入れ替わる）。

    ★返る配列は**読み取り専用**（キャッシュの実体・またはその view）。
      書き換えたいときは呼び手が ``.copy()`` すること。
    """
    lut = colormap_info(name).lut
    return lut[::-1] if reverse else lut


def _resample(lut: np.ndarray, n: int) -> np.ndarray:
    """LUT を n 段に引き伸ばす/間引く（``n != 256`` の後方互換のためだけ）。"""
    if n == lut.shape[0]:
        return lut
    if n < 1:
        raise ValueError(f"n は 1 以上（受信 {n}）")
    idx = np.rint(np.linspace(0, lut.shape[0] - 1, n)).astype(np.int32)
    return lut[idx]


def resolve_background(cmap: str = "flowjo",
                       background: Any = None) -> tuple[int, int, int]:
    """背景色を決める。

    Parameters
    ----------
    background
        ``None`` / ``"auto"``
            その配色の推奨背景（JSON の ``bg``）に従う。magma/inferno などは黒。
        ``"light"`` / ``"white"``  → 白、``"dark"`` / ``"black"`` → 黒
        ``(r, g, b)``
            そのまま使う（旧 API 互換）。
    """
    if background is None or (isinstance(background, str)
                              and background.lower() in ("auto", "")):
        try:
            return _BG_RGB[colormap_info(cmap).bg]
        except ValueError:
            return _BG_RGB["light"]
    if isinstance(background, str):
        key = background.lower()
        key = {"white": "light", "black": "dark"}.get(key, key)
        if key not in _BG_RGB:
            raise ValueError(
                f"background は light / dark / auto / (r,g,b)（受信 {background!r}）")
        return _BG_RGB[key]
    rgb = np.asarray(background, dtype=np.int64).reshape(-1)
    if rgb.size != 3:
        raise ValueError(f"background の RGB は3要素（受信 {background!r}）")
    return tuple(int(np.clip(v, 0, 255)) for v in rgb)      # type: ignore[return-value]


def outlier_color(background: tuple[int, int, int]) -> tuple[int, int, int]:
    """外れ値ビン（§4.10 の黒点）の色。

    ★背景が黒のとき黒点を打つと**何も見えない**。背景の明るさで反転させる。
    """
    r, g, b = (int(v) for v in background)
    lum = 0.299 * r + 0.587 * g + 0.114 * b      # ITU-R BT.601
    return (25, 25, 25) if lum >= 128 else (235, 235, 235)


def flowjo_colormap(n: int = LUT_N) -> np.ndarray:
    """FlowJo 風 LUT (n, 3) uint8。**後方互換のために残してある**。

    中身は :func:`colormap_lut` ("flowjo") の参照。JSON が読めない環境では
    内蔵アンカーの補間に落ちるが、両者はバイト完全一致なので結果は変わらない。
    新しいコードは :func:`colormap_lut` を使うこと。
    """
    return _resample(colormap_lut("flowjo"), int(n))


def apply_colormap(
    rank: np.ndarray,
    cmap: Any = "flowjo",
    reverse: bool = False,
    background: Any = None,
    n: int = LUT_N,
) -> np.ndarray:
    """密度ランク [0,1] → RGB uint8。rank==0 のビンは背景色。

    Parameters
    ----------
    cmap
        配色 id（:func:`colormap_ids`）。未知なら :class:`ValueError`。
    reverse
        LUT を逆順にする。14種 × 2 で実質28通り。
    background
        ``None``（既定）なら配色ごとの推奨背景（JSON の ``bg``）を自動で当てる。
        明示するなら ``"light"`` / ``"dark"``。RGB タプルも受ける。

    ★引数を省略すると ``flowjo`` + 白背景 = 従来と**同じ絵**になる
      （flowjo の LUT は旧アンカー補間とバイト完全一致、bg は "light"）。

    Returns
    -------
    (H, W, 3) uint8
    """
    # 旧シグネチャ ``apply_colormap(rank, background_rgb)`` の位置引数を拾う
    if cmap is not None and not isinstance(cmap, str):
        cmap, background = "flowjo", cmap

    r = np.asarray(rank, dtype=np.float64)
    lut = _resample(colormap_lut(cmap, reverse=reverse), int(n))
    bg = resolve_background(cmap, background)

    idx = np.rint(np.clip(r, 0.0, 1.0) * (lut.shape[0] - 1)).astype(np.int32)
    img = lut[idx]                                   # fancy index → 書き換え可能な複製
    img[r <= 0.0] = np.asarray(bg, dtype=np.uint8)
    return img


# ★起動時に1回だけ読む。以降 apply_colormap / colormap_lut はキャッシュだけを見る
#   （リクエストごとに 16KB の JSON を開いて base64 を14回展開する、をしない）。
#   読めなくても例外は出ない（flowjo の内蔵フォールバックに落ちる）。
load_colormaps()
