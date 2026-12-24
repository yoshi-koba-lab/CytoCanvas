"""密度グリッド

散布図の描画は「サーバでビニング → uint16 グリッドだけを転送 → クライアントの
canvas で色付け」で行う。このモジュールはそのサーバ側を担当する。

パイプライン（のデータフロー図）::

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

座標規約（★フロントと必ず揃えること）::

    grid[ix, iy]   ix = x のビン番号（= row, 第0軸）
                   iy = y のビン番号（= col, 第1軸）
    row-major（C order）で直列化する。
    ``idx = ix*bins + iy`` → ``reshape(bins, bins)`` と同じ並び。

落とし穴::

    - np.histogram2d を使わない（10^7 で 937.5ms vs 46.2ms＝約20倍遅い）
    - サブサンプリング禁止。密度は必ず全イベントで作る（20万点で24%ずれる）
    - σ をかけすぎない（1〜1.5 bin）。色を付けるのは細胞のあるビンだけなので、
      平滑で薄まった希少集団も消えない（density_rank の support）
    - 密度→色は線形写像にしない。equal-area（パーセンタイル）写像を使う
    - 生イベントをクライアントに送らない。512² グリッドは 144KB 固定
"""

from __future__ import annotations

import base64
import zlib
from dataclasses import dataclass
from typing import Any

import numpy as np

try:  # scipy は 必須依存だが、無くても動くようにしておく
    from scipy.ndimage import gaussian_filter as _scipy_gaussian_filter

    _HAS_SCIPY = True
except ImportError:  # pragma: no cover
    _scipy_gaussian_filter = None
    _HAS_SCIPY = False


__all__ = [
    "cells",
    "bin2d",
    "mean2d",
    "most2d",
    "centers",
    "smooth",
    "density_rank",
    "encode_grid",
    "encode_rank",
    "histogram1d",
    "auto_range",
    "density_result",
    "DensityResult",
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
    実データ17ファイルでは NaN/Inf は0個なので通常は None が返る。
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


def cells(
    x: Any, y: Any, xrange: tuple[float, float], yrange: tuple[float, float],
    bins: int, mask: np.ndarray | None,
) -> tuple[np.ndarray, np.ndarray | None]:
    """各イベントのマスの番号 ``ix*bins + iy`` と、番号の付いたイベントの印。

    印が None なら全部に付いている（NaN/Inf が無い）。
    """
    if bins < 1:
        raise ValueError("bins must be >= 1")
    x = _as_1d(x, "x")
    y = _as_1d(y, "y")
    if x.shape[0] != y.shape[0]:
        raise ValueError(f"x and y length mismatch: {x.shape[0]} vs {y.shape[0]}")
    x, y = _apply_mask(x, y, mask)
    if x.shape[0] == 0:
        return np.zeros(0, dtype=np.intp), None

    ix, keep_x = _bin_index(x, *_edges(xrange, "xrange"), bins)
    iy, keep_y = _bin_index(y, *_edges(yrange, "yrange"), bins)

    # 片方だけ非有限だった場合に長さを揃える
    keep: np.ndarray | None = None
    if keep_x is not None or keep_y is not None:
        n = x.shape[0]
        keep = ((np.ones(n, bool) if keep_x is None else keep_x)
                & (np.ones(n, bool) if keep_y is None else keep_y))
        ix = ix[keep if keep_x is None else keep[keep_x]]
        iy = iy[keep if keep_y is None else keep[keep_y]]

    flat = ix.astype(np.intp)
    flat *= bins
    flat += iy
    return flat, keep


# ---------------------------------------------------------------------------
# 契約
# ---------------------------------------------------------------------------
def bin2d(
    x: Any,
    y: Any,
    xrange: tuple[float, float],
    yrange: tuple[float, float],
    bins: int = 512,
    mask: np.ndarray | None = None,
) -> np.ndarray:
    """2D ヒストグラム。★必ず np.bincount で実装する。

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
        ★サブサンプリングには使わないこと。

    Returns
    -------
    (bins, bins) int64。``grid[ix, iy]``、ix が x ビン（row）、iy が y ビン（col）。

    実測（このマシン, float64 入力）: 10^4=0.2ms / 10^5=0.9ms / 10^6=8.0ms /
    10^7=79ms。np.histogram2d は 10^7 で 937.5ms。
    """
    bins = int(bins)
    flat, _ = cells(x, y, xrange, yrange, bins, mask)
    return np.bincount(flat, minlength=bins * bins).reshape(bins, bins)


def mean2d(
    x: Any,
    y: Any,
    z: Any,
    xrange: tuple[float, float],
    yrange: tuple[float, float],
    zrange: tuple[float, float],
    bins: int = 512,
    mask: np.ndarray | None = None,
) -> np.ndarray:
    """マスごとの z の平均を ``zrange`` の中の位置 (0, 1] に直したもの（空のマスは 0）。

    ★平均は display space で取る（z も display の値を渡す）。対数の軸の色を、
      マスの中の1個の明るい細胞に引っぱらせないため。
    """
    bins = int(bins)
    flat, keep = cells(x, y, xrange, yrange, bins, mask)
    v, _ = _apply_mask(_as_1d(z, "z"), None, mask)
    if keep is not None:
        v = v[keep]
    ok = np.isfinite(v)
    if not ok.all():
        flat, v = flat[ok], v[ok]
    n = np.bincount(flat, minlength=bins * bins)
    total = np.bincount(flat, weights=v, minlength=bins * bins)
    lo, hi = _edges(zrange, "zrange")
    out = np.zeros(bins * bins)
    some = n > 0
    out[some] = np.clip((total[some] / n[some] - lo) / (hi - lo), 1 / 65535, 1.0)
    return out.reshape(bins, bins)


def most2d(
    x: Any,
    y: Any,
    z: Any,
    xrange: tuple[float, float],
    yrange: tuple[float, float],
    bins: int = 512,
    mask: np.ndarray | None = None,
) -> np.ndarray:
    """マスごとに、いちばん多い z（display の 0〜1）。番号のように、平均に意味の無い値の色分けに使う。

    空のマスは 0、z の値が無い細胞だけのマスは、いちばん小さい正の値（1/65535）。
    """
    bins = int(bins)
    flat, keep = cells(x, y, xrange, yrange, bins, mask)
    v, _ = _apply_mask(_as_1d(z, "z"), None, mask)
    if keep is not None:
        v = v[keep]
    out = np.zeros(bins * bins)
    out[flat] = 1 / 65535
    ok = np.isfinite(v)
    kinds, who = np.unique(v[ok], return_inverse=True)
    if kinds.size:
        both, n = np.unique(flat[ok] * kinds.size + who, return_counts=True)
        both = both[np.argsort(n, kind="stable")]          # 多いものを、最後に書く
        out[both // kinds.size] = np.clip(kinds[both % kinds.size], 1 / 65535, 1.0)
    return out.reshape(bins, bins)


def centers(x: Any, y: Any, z: Any, mask: np.ndarray | None = None
            ) -> list[tuple[float, int, tuple[float, float], tuple[float, float]]]:
    """z の値ごとの ``(z, 細胞の数, 真ん中, 広がり)``（名前を置く場所を決めるため）。

    真ん中は、中央値にいちばん近い細胞のところ。広がりは、そこから9割の細胞が収まる幅。
    """
    x, y = _apply_mask(_as_1d(x, "x"), _as_1d(y, "y"), mask)
    v, _ = _apply_mask(_as_1d(z, "z"), None, mask)
    ok = np.isfinite(x) & np.isfinite(y) & np.isfinite(v)
    x, y, v = x[ok], y[ok], v[ok]
    order = np.argsort(v, kind="stable")
    x, y, v = x[order], y[order], v[order]
    kinds, start = np.unique(v, return_index=True)
    out = []
    for k, a, b in zip(kinds, start, [*start[1:], v.size]):
        px, py = x[a:b], y[a:b]
        i = int(np.argmin((px - np.median(px)) ** 2 + (py - np.median(py)) ** 2))
        out.append((float(k), int(b - a), (float(px[i]), float(py[i])),
                    (float(np.quantile(np.abs(px - px[i]), .9)), float(np.quantile(np.abs(py - py[i]), .9)))))
    return out


def smooth(
    grid: np.ndarray,
    sigma: float = 1.2,
    mode: str = "reflect",
    truncate: float = 4.0,
) -> np.ndarray:
    """ガウス平滑。約2.4ms でイベント数に依存しない（グリッドサイズだけで決まる）。

    ★σは1〜1.5 bin に抑える。

    ★境界条件は ``"reflect"``（scipy 既定）を採る。これは**実測で決めた**:
    All.fcs の FSC-A×SSC-A グリッドは端の1行に 21.2%、端の1列に 16.2% の
    イベントが積まれている（$PnR-1=262143 への飽和）。
    ``mode="constant"`` だとこの飽和の壁のガウス質量が配列の外へこぼれ、
    グリッド総和が 10000 → 8705.5（**-12.95%**）になり、壁が実際より
    冷たい色で描かれる。飽和は UI で警告すべき事実なので、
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
    """★密度→色の equal-area（パーセンタイル）写像。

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


def encode_grid(grid: np.ndarray) -> str:
    """uint16 にクリップ→little-endian bytes→zlib.compress(level=1)→base64。

    ★要点は「転送量が **イベント数に比例しない**」こと。
    非圧縮サイズは 512²×2B = 512KB で完全に固定、圧縮後は中身のエントロピー
    次第で多少動く。実測（512², base64 後）::

        10^4 イベント  27KB      （疎で 0 が多く良く縮む）
        10^6 イベント 139KB
        10^7 イベント 241KB      （生イベント 10^7×19ch = 760MB に対して）

    上限は base64 後 ~700KB で頭打ちになるので、localhost 転送では常に数ms。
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

    レスポンス ``"rank"`` フィールド用。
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
    """display space の自動レンジ。``"range": null`` の実装。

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


@dataclass
class DensityResult:
    """:func:`density_result` の返り値。レスポンスにそのまま流し込める。"""

    bins: int
    counts: np.ndarray  # (bins, bins) int64  平滑前の生カウント
    rank: np.ndarray | None  # (bins, bins) [0,1]。色の位置（0 は空のマス）。頼まれたときだけ
    x_range: tuple[float, float] = (0.0, 1.0)
    y_range: tuple[float, float] = (0.0, 1.0)
    n_events: int = 0
    grid_max: int = 0

    def to_payload(self) -> dict:
        """JSON レスポンス断片。"""
        return {
            "bins": self.bins,
            "x_range": [self.x_range[0], self.x_range[1]],
            "y_range": [self.y_range[0], self.y_range[1]],
            "n_events": int(self.n_events),
            "grid": encode_grid(self.counts),
            "grid_max": int(self.grid_max),
            "rank": None if self.rank is None else encode_rank(self.rank),
        }


def density_result(
    x: Any,
    y: Any,
    xrange: tuple[float, float],
    yrange: tuple[float, float],
    bins: int = 512,
    sigma: float = 1.2,
    mask: np.ndarray | None = None,
    rank: bool = True,
    z: tuple[Any, tuple[float, float]] | None = None,
    kinds: bool = False,
) -> DensityResult:
    """bin2d → smooth → density_rank を1回で回す（``rank=False`` なら数えるだけ）。

    ★support は生カウント（>0）で取る。平滑でにじんだ空ビンを背景のまま
    残すことで、疎な領域がドット・密な領域が塗りになり FlowJo に似る。

    ``z=(値, 範囲)`` を渡すと、色は密度ではなく z の平均になる。``kinds=True`` は、z が番号で
    平均に意味が無いとき（マスの中でいちばん多い番号の色にする）。
    """
    counts = bin2d(x, y, xrange, yrange, bins=bins, mask=mask)
    if z is not None and kinds:
        color = most2d(x, y, z[0], xrange, yrange, bins=bins, mask=mask)
    elif z is not None:
        color = mean2d(x, y, z[0], xrange, yrange, z[1], bins=bins, mask=mask)
    else:
        color = density_rank(smooth(counts, sigma=sigma), support=(counts > 0)) if rank else None
    return DensityResult(
        bins=int(bins),
        counts=counts,
        rank=color,
        x_range=(float(xrange[0]), float(xrange[1])),
        y_range=(float(yrange[0]), float(yrange[1])),
        n_events=int(counts.sum()),
        grid_max=int(counts.max()) if counts.size else 0,
    )
