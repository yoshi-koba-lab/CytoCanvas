"""立体に描くときの高さと、細胞の集まり（画面の「等高線・模型・粒」）。

高さは、軸の範囲に入っている細胞だけの密度。範囲の外の細胞を端のマスに寄せて数えると、縁に高い壁が
立つ。割合の線（「外側に 10% の細胞がある」など）は全部の細胞から決め、1個も間引かない。

ぼかしの幅は、場所ごとに変える。細胞の多いところは細く（山の形を残す）、まばらなところは広く
（1個ずつの凹凸を消す）。細長い集団（FSC-A × FSC-H の対角線など）のある図では、全体を細くする。
"""

from __future__ import annotations

import base64
import zlib
from dataclasses import dataclass

import numpy as np
from scipy.fft import dctn, idctn

#: 割合の表の細かさ。密度の平方根を、この段に切る。
STEPS = 1024
#: 割合の表をならす幅（段）。細胞の数が段ごとに飛ぶと、線の太さがまだらになる。
_EVEN = 10

#: ぼかしの幅（軸を 1 とする）。細胞の多いところから順に。
_WIDTHS = (0.0092, 0.019, 0.034)
#: 1つ上の幅に替えていく、ぼかしの円の中の細胞の数。
_ENOUGH = ((80.0, 800.0), (10.0, 80.0))
#: 細長い集団のための縮め方と、「つぶれていない」とみなす、集まり具合の残り。
_NARROWER = (1.0, 0.72, 0.5, 0.36)
_KEPT = 0.72
#: 集まり具合を比べる元にする細かさ（軸を 1 とする）と、比べるのに要る、隣り合う細胞の組の数。
_NEAR = 0.0022
_PAIRS = 100


@dataclass
class Relief:
    #: いちばん高いところを 1 とした密度。並びは ``[ix, iy]``（binning.py と同じ）。
    density: np.ndarray
    #: 密度が ``(k / STEPS) ** 2`` より低いところにいる細胞の割合（0〜1、k = 0..STEPS）。
    share: np.ndarray

    def to_payload(self) -> dict[str, str]:
        root = np.rint(np.sqrt(self.density) * 65535).astype(np.uint16)
        # 隣との差にする。なめらかな面なので、小さく縮む
        root[1:] -= root[:-1].copy()
        root[:, 1:] -= root[:, :-1].copy()
        return {"density": _packed(root, "<u2"),
                "share": _packed(np.rint(self.share * 65535), "<u2")}


def _packed(a: np.ndarray, dtype: str) -> str:
    return base64.b64encode(zlib.compress(np.ascontiguousarray(a, dtype=dtype).tobytes(), 1)).decode("ascii")


def _step(lo: float, hi: float, v: np.ndarray) -> np.ndarray:
    t = np.clip((v - lo) / (hi - lo), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def _surface(counts: np.ndarray) -> np.ndarray:
    """ぼかした密度（1マスあたりの細胞の数）。枠の外へは漏らさず、折り返す。"""
    bins = counts.shape[0]
    n = float(counts.sum())
    wave = dctn(counts.astype(np.float32), norm="ortho")
    power = wave * wave
    omega = (np.pi * np.arange(bins, dtype=np.float32) / bins) ** 2

    def gauss(sigma: float) -> np.ndarray:
        return np.exp(-0.5 * sigma * sigma * omega)

    def gathered(sigma: float) -> float:
        """細胞どうしの集まり具合（密度の2乗の和から、自分自身の分を引いたもの）。"""
        g = gauss(sigma) ** 2
        return float(g @ power @ g) - n * float(g.mean()) ** 2

    near = bins * _NEAR
    whole = gathered(near)
    scale = 1.0
    if whole * 4 * np.pi * near * near > _PAIRS:
        scale = next((k for k in _NARROWER if gathered(bins * _WIDTHS[0] * k) >= _KEPT * whole), _NARROWER[-1])

    out = None
    for width, enough in reversed(list(zip(_WIDTHS, (*_ENOUGH, None)))):
        sigma = bins * width * scale
        g = gauss(sigma)
        blurred = np.maximum(idctn(wave * g[:, None] * g[None, :], norm="ortho"), 0.0)
        if out is None:
            out = blurred
        else:
            out += (blurred - out) * _step(*enough, 4 * np.pi * sigma * sigma * blurred)
    return out


def _share(root: np.ndarray, counts: np.ndarray) -> np.ndarray:
    """密度の段ごとの、それより低いところにいる細胞の割合。"""
    n = counts.sum()
    at = np.ceil(root * STEPS).astype(np.intp)
    below = np.cumsum(np.bincount(at.ravel(), weights=counts.ravel(), minlength=STEPS + 1)) / n
    padded = np.pad(below, _EVEN, mode="edge")
    even = np.convolve(padded, np.full(2 * _EVEN + 1, 1 / (2 * _EVEN + 1)), mode="valid")
    even[0] = 0.0
    return np.clip(even, 0.0, 1.0)


def relief(counts: np.ndarray) -> Relief:
    """``counts`` は、軸の範囲に入っている細胞の数（``binning.bin2d`` の形）。"""
    if not counts.any():
        return Relief(np.zeros(counts.shape, np.float32), np.zeros(STEPS + 1))
    d = _surface(counts)
    d /= d.max()
    return Relief(d, _share(np.sqrt(d), counts))


# ---------------------------------------------------------------------------
# 粒（1個 = 1細胞）
# ---------------------------------------------------------------------------
@dataclass
class Clusters:
    """同じマスにいる、同じ種類の細胞をまとめたもの。並びはマスの番号の順。"""

    #: マスの番号（``ix * bins + iy``）
    at: np.ndarray
    kind: np.ndarray
    n: np.ndarray

    def to_payload(self) -> dict[str, str]:
        return {"at": _packed(np.diff(self.at, prepend=0), "<u4"),
                "kind": _packed(self.kind, "u1"),
                "n": _packed(np.minimum(self.n, 65535), "<u2")}


def clusters(flat: np.ndarray, kind: np.ndarray, bins: int, kinds: int) -> Clusters:
    """``flat`` は細胞ごとのマスの番号、``kind`` は種類（0 .. kinds-1）。"""
    code = flat.astype(np.int64) * kinds + kind
    size = bins * bins * kinds
    if size <= 1 << 22:
        n = np.bincount(code, minlength=size)
        code = np.flatnonzero(n)
        n = n[code]
    else:
        code, n = np.unique(code, return_counts=True)
    return Clusters(code // kinds, code % kinds, n)
