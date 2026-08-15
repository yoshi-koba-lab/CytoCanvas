"""
core/transforms.py -- 表示変換（display transforms）。numpy のみに依存。

移植元: reference/ref_transforms.py（brentq と 3.3e-16 一致、10^6点単調性検証済み）。
数値コアは無変更。追加したのは型ヒントと、ARCHITECTURE.md §4.2 の新規契約:

    build_transform(spec)              ワークスペースJSON の display spec -> 変換オブジェクト
    build_transform_for_data(spec, x)  上記 + LUT で包む（描画用。138ms -> 39ms）
    suggest_display(ch, col, ...)      実データから既定の display spec を提案

共通インタフェース（ARCHITECTURE.md §4.2）:

    .name                              -> str
    .transform(x: ArrayLike)           -> np.ndarray   analysis space -> display [0,1]
    .inverse(y: ArrayLike)             -> np.ndarray   display -> analysis space

座標系（§3.1）:
    * transform の入力は **analysis space**（蛍光は補正済み・リニアチャネル値）。
    * 出力は **display space**。1.0 が軸上端(T)、データ値 0 は x1=(W+A)/(M+A) に写る。
    * ★ゲート頂点は analysis space に保存する。ここの変換はゲート計算に使わない。

実装上の要点（§8.3 の罠）:
    T6  T = $PnR = 262144。**262143 ではない**（飽和値 262143 は display 0.999996）。
    T1  logicle は反射形。落とすと負イベントが 1024px 軸で最大65画素ずれる。
    T2/T3 x1 近傍は 16項 Taylor。ただし帯域を |x-x1| < w/4 に限る（外すと発散）。
    T5  LUT は必ず LUTTransform.for_data で実データ範囲に合わせる（固定レンジ禁止）。
    T9  PnDISPLAY=LOG は「対数っぽく見せろ」の意。log10 にすると A488 で 16.2% が消える。
    T12 per-channel W はゲートの可搬性を壊さない（ゲートは analysis space）。

LOGICLE 定義 (Moore & Parks, Cytometry A 2012 / GatingML 2.0 sec 6.3)
---------------------------------------------------------------------
パラメータ T(軸上端) W(線形化幅・decade) M(全decade数) A(追加の負decade数)

    w  = W / (M + A)
    x2 = A / (M + A)
    x1 = x2 + w                 <- データ値 0 の display 座標
    x0 = x2 + 2 w
    b  = (M + A) ln 10
    d  : 2 (ln d - ln b) + w (b + d) = 0 の (0, b) 上の根
    c_a  = exp(x0 (b + d))
    mf_a = exp(b x1) - c_a exp(-d x1)
    a    = T / ((exp(b) - mf_a) - c_a exp(-d))
    c    = c_a a
    f    = -mf_a a

    S(y) = a exp(b y) - c exp(-d y) + f

logicle の inverse（display -> data）は**反射した**双指数

    B(y) =  S(y)          , y >= x1
    B(y) = -S(2 x1 - y)   , y <  x1

d の根の条件は S''(x1) = 0 そのもので、これが反射を C^3 連続にする。
検算: B(1) = T かつ B(x1) = 0。陽性テストとして B''''(x1) = 0（反射しない S は 2.44e+05）。

forward は B(y) = value の根で、ベクトル化した safeguarded Newton で解く。B は
(x1, 0) について反対称なので常に y >= x1 の枝だけを v = |value| について解く。
そこでは g(y) = S(y) - v が増加かつ凸なので、g >= 0 の点から始めた Newton は
単調収束する。保険として二分法のブラケットを併走させる。
"""

from __future__ import annotations

from typing import Any, Iterable, Protocol

import numpy as np
import numpy.typing as npt

LN10: float = float(np.log(10.0))
_EPS: float = float(np.finfo(np.float64).eps)
_TAYLOR_LENGTH: int = 16

#: $PnR の実測値。飽和値は 262143 = T - 1（§2-F / 罠 T6）。混同しないこと。
DEFAULT_T: float = 262144.0
#: 既定の decade 数。log10 だと軸下端が T/10^4.5 = 8.29 になり負値が全部落ちる。
DEFAULT_M: float = 4.5
#: estimate_logicle_W が使う負値の分位点。
DEFAULT_W_QUANTILE: float = 0.05

ArrayLike = npt.ArrayLike


# --------------------------------------------------------------------------
# 共通インタフェース（構造的型。実行時 isinstance には使わない）
# --------------------------------------------------------------------------
class DisplayTransform(Protocol):
    """§4.2 の共通インタフェース。全変換クラスがこれを満たす。"""

    name: str

    def transform(self, x: ArrayLike) -> np.ndarray:
        """analysis space -> display [0,1]."""

    def inverse(self, y: ArrayLike) -> np.ndarray:
        """display -> analysis space."""


class ChannelMetaLike(Protocol):
    """core/fcs.py の ChannelMeta の、この module が使う部分だけ。

    ★実装依存を避けるため import はしない（構造的型 + getattr で読む）。
    """

    index: int
    name: str
    pnr: float
    is_scatter: bool
    is_time: bool
    is_fluor: bool


# --------------------------------------------------------------------------
# trivial scales
# --------------------------------------------------------------------------
class LinearTransform:
    """display = (x - A) / (T - A)。GatingML 'flin'。"""

    name = "linear"

    def __init__(self, T: float = DEFAULT_T, A: float = 0.0) -> None:
        self.T = float(T)
        self.A = float(A)
        if self.T <= self.A:
            raise ValueError("T must exceed A")

    def transform(self, x: ArrayLike) -> np.ndarray:
        x = np.asarray(x, dtype=np.float64)
        return (x - self.A) / (self.T - self.A)

    def inverse(self, y: ArrayLike) -> np.ndarray:
        y = np.asarray(y, dtype=np.float64)
        return y * (self.T - self.A) + self.A

    def spec(self) -> dict[str, Any]:
        return {"type": "linear", "T": self.T, "A": self.A}

    def __repr__(self) -> str:
        return f"LinearTransform(T={self.T:g}, A={self.A:g})"


class LogTransform:
    """
    display = log10(x / offset) / decades == GatingML 'flog'（T, M 指定）。

    offset = T / 10**M なので x = T -> 1.0、x = T/10**M -> 0.0。
    非正値は log10 が未定義なので `clip_display`（既定 0.0 = 軸下端）にクリップする。
    `clip_display=None` なら NaN を返す（描画から落としたいときはこちら）。

    ★このデータでは使えない: M=4.5 の軸下端は T/10^4.5 = 8.29 で、
      Alexa 488-A は合計 16.2% が描画不能になる（§1.8）。
    """

    name = "log10"

    def __init__(
        self,
        T: float = DEFAULT_T,
        M: float = DEFAULT_M,
        clip_display: float | None = 0.0,
    ) -> None:
        self.T = float(T)
        self.M = float(M)
        self.clip_display = clip_display
        self.offset = self.T / 10.0**self.M

    def transform(self, x: ArrayLike) -> np.ndarray:
        x = np.asarray(x, dtype=np.float64)
        bad = ~(x > 0.0)
        safe = np.where(bad, 1.0, x)
        y = np.log10(safe / self.T) / self.M + 1.0
        fill = np.nan if self.clip_display is None else self.clip_display
        return np.where(bad, fill, y)

    def inverse(self, y: ArrayLike) -> np.ndarray:
        y = np.asarray(y, dtype=np.float64)
        return self.T * 10.0 ** (self.M * (y - 1.0))

    def spec(self) -> dict[str, Any]:
        return {"type": "log", "T": self.T, "M": self.M}

    def __repr__(self) -> str:
        return f"LogTransform(T={self.T:g}, M={self.M:g})"


class AsinhTransform:
    """
    display = arcsinh(x / cofactor) / arcsinh(T / cofactor)

    閉形式の逆変換を持ち、負値を含む全実数で定義される。CyTOF/Cytobank の
    cofactor=5、BD 蛍光では 150 が慣用。

    ★logicle の見た目は再現できない（§1.7）。0 と T を揃えた shape-matched
      比較でも max|Δy| = 0.035 = 1024px 軸で約36画素ずれる。
    ★data 0 -> display 0 なので、[0,1] にそのまま描くと負イベント 10〜18% が
      軸外になる（罠 T10）。軸下端を transform(min(data)) まで下げること。
    """

    name = "asinh"

    def __init__(self, T: float = DEFAULT_T, cofactor: float = 150.0) -> None:
        self.T = float(T)
        self.cofactor = float(cofactor)
        if self.cofactor <= 0:
            raise ValueError("cofactor must be positive")
        self._norm = float(np.arcsinh(self.T / self.cofactor))

    def transform(self, x: ArrayLike) -> np.ndarray:
        x = np.asarray(x, dtype=np.float64)
        return np.arcsinh(x / self.cofactor) / self._norm

    def inverse(self, y: ArrayLike) -> np.ndarray:
        y = np.asarray(y, dtype=np.float64)
        return np.sinh(y * self._norm) * self.cofactor

    def spec(self) -> dict[str, Any]:
        return {"type": "asinh", "T": self.T, "cofactor": self.cofactor}

    def __repr__(self) -> str:
        return f"AsinhTransform(T={self.T:g}, cofactor={self.cofactor:g})"


# --------------------------------------------------------------------------
# logicle
# --------------------------------------------------------------------------
def _solve_d(b: float, w: float) -> float:
    """
    h(d) = 2 (ln d - ln b) + w (b + d) の (0, b) 上の根。

    h(0+) = -inf、h(b) = 2 w b > 0、h' = 2/d + w > 0 なので根は一意。
    参照 C++ 実装と同じ safeguarded Newton (RTSAFE)。
    """
    if w == 0.0:
        return b  # 退化: 実質 arcsinh

    tol = 2.0 * b * _EPS
    d_lo, d_hi = 0.0, b
    d = 0.5 * (d_lo + d_hi)
    last_delta = d_hi - d_lo

    f_b = -2.0 * np.log(b) + w * b
    f = 2.0 * np.log(d) + w * d + f_b

    for _ in range(100):
        df = 2.0 / d + w
        # Newton がブラケットを出る、または縮小が遅いときは二分法
        if ((d - d_hi) * df - f) * ((d - d_lo) * df - f) >= 0.0 or abs(
            1.9 * f
        ) > abs(last_delta * df):
            last_delta = 0.5 * (d_hi - d_lo)
            d_new = d_lo + last_delta
            if d_new == d_lo:
                return d_new
            d = d_new
        else:
            last_delta = f / df
            t = d
            d = d - last_delta
            if d == t:
                return d
        if abs(last_delta) < tol:
            return d
        f = 2.0 * np.log(d) + w * d + f_b
        if f == 0.0:
            return d
        if f < 0.0:
            d_lo = d
        else:
            d_hi = d
    raise RuntimeError("_solve_d did not converge")


class LogicleTransform:
    """
    Moore & Parks logicle。T=軸上端、W=線形化幅(decade)、M=全decade、A=追加の負decade。

    制約（参照実装と同じ）: T>0, W>=0, M>0, 2W<=M, -A<=W, A+W<=M-W。
    M=4.5 なら W の上限は 2.25（罠 T7）。
    """

    name = "logicle"

    def __init__(
        self,
        T: float = DEFAULT_T,
        W: float = 0.5,
        M: float = DEFAULT_M,
        A: float = 0.0,
        bins: int = 0,
    ) -> None:
        T, W, M, A = float(T), float(W), float(M), float(A)
        if T <= 0:
            raise ValueError("T must be positive")
        if W < 0:
            raise ValueError("W must be non-negative")
        if M <= 0:
            raise ValueError("M must be positive")
        if 2 * W > M:
            raise ValueError("W is too large (2W > M)")
        if -A > W or A + W > M - W:
            raise ValueError("A is out of range")

        if bins > 0:  # データ値 0 をビン境界に載せる
            zero = (W + A) / (M + A)
            zero = np.floor(zero * bins + 0.5) / bins
            A = (M * zero - W) / (1.0 - zero)

        self.T, self.W, self.M, self.A = T, W, M, A

        self.w = W / (M + A)
        self.x2 = A / (M + A)
        self.x1 = self.x2 + self.w
        self.x0 = self.x2 + 2.0 * self.w
        self.b = (M + A) * LN10
        self.d = _solve_d(self.b, self.w)

        c_a = np.exp(self.x0 * (self.b + self.d))
        mf_a = np.exp(self.b * self.x1) - c_a / np.exp(self.d * self.x1)
        self.a = T / ((np.exp(self.b) - mf_a) - c_a / np.exp(self.d))
        self.c = c_a * self.a
        self.f = -mf_a * self.a

        # P = a e^{b x1}, N = c e^{-d x1};  S(x1) = P - N + f = 0
        self._P = self.a * np.exp(self.b * self.x1)
        self._N = self.c / np.exp(self.d * self.x1)

        # x1 まわりの S の Taylor 係数（i 番目は (x-x1)**(i+1) の係数）
        self.xTaylor = self.x1 + self.w / 4.0
        taylor = np.empty(_TAYLOR_LENGTH, dtype=np.float64)
        pos, neg = self._P, -self._N
        for i in range(_TAYLOR_LENGTH):
            pos *= self.b / (i + 1)
            neg *= -self.d / (i + 1)
            taylor[i] = pos + neg
        taylor[1] = 0.0  # 厳密: logicle の条件 S''(x1) = 0
        self.taylor = taylor
        self.slope0 = float(taylor[0])  # データ値 0 における dS/dx

    # -- helpers ---------------------------------------------------------
    def _series(self, x: np.ndarray) -> np.ndarray:
        """x1 まわりの Taylor による S(x)（データ値 0 近傍で正確）。"""
        t = np.asarray(x, dtype=np.float64) - self.x1
        acc = np.zeros_like(t)
        for co in self.taylor[::-1]:
            acc = (acc + co) * t
        return acc

    def _S_dS(self, x: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """(S(x), S'(x))。2つの exp を共有するホットパス。"""
        ebx = np.exp(self.b * x)
        emdx = np.exp(-self.d * x)
        s = (self.a * ebx + self.f) - self.c * emdx
        ds = (self.a * self.b) * ebx + (self.c * self.d) * emdx
        # ソルバは x >= x1 でしか評価しないので片側の帯だけで足りる
        near = x < self.xTaylor
        if near.any():
            s[near] = self._series(x[near])
        return s, ds

    def _S(self, x: ArrayLike) -> np.ndarray:
        """
        反射前の双指数 S(x)。全域で正確。

        Taylor 級数は x1 まわりの帯でのみ有効で、外では16項多項式が発散する。
        よって |x - x1| < w/4 に限定し、それ以外は閉形式（そこでは桁落ちしない）。
        """
        x = np.asarray(x, dtype=np.float64)
        out = (self.a * np.exp(self.b * x) + self.f) - self.c * np.exp(-self.d * x)
        near = (x < self.xTaylor) & (x > self.x1 - self.w / 4.0)
        if near.any():
            out = np.where(near, self._series(x), out)
        return out

    def _dS(self, x: ArrayLike) -> np.ndarray:
        x = np.asarray(x, dtype=np.float64)
        return self.a * self.b * np.exp(self.b * x) + self.c * self.d * np.exp(
            -self.d * x
        )

    # -- public API ------------------------------------------------------
    def inverse(self, y: ArrayLike) -> np.ndarray:
        """display 座標 -> データ値（反射双指数 B）。"""
        y = np.asarray(y, dtype=np.float64)
        neg = y < self.x1
        yy = np.where(neg, 2.0 * self.x1 - y, y)
        v = self._S(yy)
        return np.where(neg, -v, v)

    def transform(
        self,
        value: ArrayLike,
        tol: float = 1e-14,
        max_iter: int = 60,
        _report: bool = False,
    ) -> np.ndarray | tuple[np.ndarray, int]:
        """
        データ値 -> display 座標。ベクトル化 safeguarded Newton。

        x >= x1（g は増加かつ凸）で S(x) = |value| を解き、負入力は反射する。
        二分法ブラケットが進捗を保証する。
        """
        value = np.asarray(value, dtype=np.float64)
        shape = value.shape
        v = np.abs(value.ravel())
        neg = value.ravel() < 0.0

        # 根の上界を2つ作る（どちらも g >= 0）:
        #  (1) 対数推定: x >= x1 で S(x) >= a e^{bx} - N + f = a e^{bx} - P
        #      よって a e^{bx} = v + P。v = 0 で x1 を厳密に再現する。
        #  (2) 線形推定: 凸性より x1 での接線は S の下にあるので
        #      S(x1 + v/S'(x1)) >= v。
        # タイトな方（小さい方）を採る。
        x = np.minimum(
            np.log((v + self._P) / self.a) / self.b, self.x1 + v / self.slope0
        )
        x = np.maximum(x, self.x1)

        lo = np.full_like(x, self.x1)
        hi = x.copy()  # 構成上 g(hi) >= 0
        used = max_iter

        for it in range(max_iter):
            g, dg = self._S_dS(x)
            g -= v
            # ブラケットを維持
            neg_g = g < 0.0
            lo = np.where(neg_g, np.maximum(lo, x), lo)
            hi = np.where(neg_g, hi, np.minimum(hi, x))

            xn = x - g / dg

            # Newton がブラケットを出たら二分法に落とす
            bad = ~np.isfinite(xn) | (xn < lo) | (xn > hi)
            if bad.any():
                xn = np.where(bad, 0.5 * (lo + hi), xn)

            delta = np.abs(xn - x)
            x = xn
            if np.all(delta <= tol * np.maximum(1.0, np.abs(x))):
                used = it + 1
                break

        x = np.where(neg, 2.0 * self.x1 - x, x)
        x = x.reshape(shape)
        return (x, used) if _report else x

    def spec(self) -> dict[str, Any]:
        return {"type": "logicle", "T": self.T, "W": self.W, "M": self.M, "A": self.A}

    def __repr__(self) -> str:
        return (
            f"LogicleTransform(T={self.T:g}, W={self.W:g}, M={self.M:g}, "
            f"A={self.A:g})"
        )


# --------------------------------------------------------------------------
# hyperlog
# --------------------------------------------------------------------------
class HyperlogTransform:
    """
    Hyperlog (Bagwell 2005; GatingML 2.0 sec 6.5)。

        EH(y) = a exp(b y) + c y - f              , y >= x1
        EH(y) = -(a exp(b(2x1-y)) + c(2x1-y) - f) , y <  x1

        w = W/(M+A), x2 = A/(M+A), x1 = x2+w, x0 = x2+2w
        b = (M+A) ln10 ; e0 = exp(b x0) ; c_a = e0/w
        f_a = exp(b x1) + c_a x1 ; a = T/(exp(b) + c_a - f_a)
        c = c_a a ; f = f_a a

    EH(1) = T, EH(x1) = 0。★W > 0 が必須（罠 T8）。
    """

    name = "hyperlog"

    def __init__(
        self,
        T: float = DEFAULT_T,
        W: float = 0.5,
        M: float = DEFAULT_M,
        A: float = 0.0,
    ) -> None:
        T, W, M, A = float(T), float(W), float(M), float(A)
        if T <= 0:
            raise ValueError("T must be positive")
        if W <= 0:
            raise ValueError("W must be positive for hyperlog")
        if M <= 0:
            raise ValueError("M must be positive")
        if 2 * W > M:
            raise ValueError("W is too large")
        if -A > W or A + W > M - W:
            raise ValueError("A is out of range")

        self.T, self.W, self.M, self.A = T, W, M, A
        self.w = W / (M + A)
        self.x2 = A / (M + A)
        self.x1 = self.x2 + self.w
        self.x0 = self.x2 + 2.0 * self.w
        self.b = (M + A) * LN10

        e0 = np.exp(self.b * self.x0)
        c_a = e0 / self.w
        f_a = np.exp(self.b * self.x1) + c_a * self.x1
        self.a = T / (np.exp(self.b) + c_a - f_a)
        self.c = c_a * self.a
        self.f = f_a * self.a

        self._P = self.a * np.exp(self.b * self.x1)
        self.xTaylor = self.x1 + self.w / 4.0
        taylor = np.empty(_TAYLOR_LENGTH, dtype=np.float64)
        pos = self._P
        for i in range(_TAYLOR_LENGTH):
            pos *= self.b / (i + 1)
            taylor[i] = pos
        taylor[0] += self.c  # 線形項が c を拾う
        self.taylor = taylor
        self.slope0 = float(taylor[0])

    def _series(self, x: np.ndarray) -> np.ndarray:
        t = np.asarray(x, dtype=np.float64) - self.x1
        acc = np.zeros_like(t)
        for co in self.taylor[::-1]:
            acc = (acc + co) * t
        return acc

    def _E_dE(self, x: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        ebx = np.exp(self.b * x)
        e = (self.a * ebx - self.f) + self.c * x
        de = (self.a * self.b) * ebx + self.c
        near = x < self.xTaylor
        if near.any():
            e[near] = self._series(x[near])
        return e, de

    def _E(self, x: ArrayLike) -> np.ndarray:
        x = np.asarray(x, dtype=np.float64)
        out = (self.a * np.exp(self.b * x) - self.f) + self.c * x
        near = (x < self.xTaylor) & (x > self.x1 - self.w / 4.0)
        if near.any():
            out = np.where(near, self._series(x), out)
        return out

    def _dE(self, x: ArrayLike) -> np.ndarray:
        x = np.asarray(x, dtype=np.float64)
        return self.a * self.b * np.exp(self.b * x) + self.c

    def inverse(self, y: ArrayLike) -> np.ndarray:
        y = np.asarray(y, dtype=np.float64)
        neg = y < self.x1
        yy = np.where(neg, 2.0 * self.x1 - y, y)
        v = self._E(yy)
        return np.where(neg, -v, v)

    def transform(
        self,
        value: ArrayLike,
        tol: float = 1e-14,
        max_iter: int = 60,
        _report: bool = False,
    ) -> np.ndarray | tuple[np.ndarray, int]:
        value = np.asarray(value, dtype=np.float64)
        shape = value.shape
        v = np.abs(value.ravel())
        neg = value.ravel() < 0.0

        # x >= x1 で EH(x) >= a e^{bx} + c x1 - f = a e^{bx} - P
        # （f - c x1 == P は厳密）。EH は凸なので接線による上界も使える。
        x = np.minimum(
            np.log((v + self._P) / self.a) / self.b, self.x1 + v / self.slope0
        )
        x = np.maximum(x, self.x1)

        lo = np.full_like(x, self.x1)
        hi = x.copy()
        used = max_iter

        for it in range(max_iter):
            g, dg = self._E_dE(x)
            g -= v
            neg_g = g < 0.0
            lo = np.where(neg_g, np.maximum(lo, x), lo)
            hi = np.where(neg_g, hi, np.minimum(hi, x))

            xn = x - g / dg
            bad = ~np.isfinite(xn) | (xn < lo) | (xn > hi)
            if bad.any():
                xn = np.where(bad, 0.5 * (lo + hi), xn)

            delta = np.abs(xn - x)
            x = xn
            if np.all(delta <= tol * np.maximum(1.0, np.abs(x))):
                used = it + 1
                break

        x = np.where(neg, 2.0 * self.x1 - x, x)
        x = x.reshape(shape)
        return (x, used) if _report else x

    def spec(self) -> dict[str, Any]:
        return {"type": "hyperlog", "T": self.T, "W": self.W, "M": self.M, "A": self.A}

    def __repr__(self) -> str:
        return (
            f"HyperlogTransform(T={self.T:g}, W={self.W:g}, M={self.M:g}, "
            f"A={self.A:g})"
        )


# --------------------------------------------------------------------------
# fast path: 単調ルックアップテーブル + 線形補間
# --------------------------------------------------------------------------
class LUTTransform:
    """
    任意の変換を単調 LUT で包む。**描画専用**（logicle 138ms -> 39ms / 10^6点）。

    テーブルは display 空間で等間隔に張り（視覚的な解像度はそこにある）、
    np.interp が data -> display を写す。節点では厳密で、補間誤差は
    display 1ビン分の曲率で抑えられる（n=4096 で 2.00e-07 = 1024px 軸の 1/5000画素）。

    ★罠 T5: np.interp は範囲外を端点にクランプする。固定レンジの LUT を作ると
      max|Δy| = 0.26（軸の1/4）ずれる。必ず `for_data` で実データ範囲に合わせること。
    ★統計・ゲートには使わない（display 専用）。
    """

    def __init__(
        self,
        base: DisplayTransform,
        n: int = 4096,
        y_lo: float = -1.0,
        y_hi: float = 1.05,
    ) -> None:
        self.base = base
        self.name = base.name + "_lut"
        self.y = np.linspace(y_lo, y_hi, n)
        self.x = np.asarray(base.inverse(self.y), dtype=np.float64)
        if not np.all(np.diff(self.x) > 0):
            raise ValueError("LUT knots are not strictly increasing")

    @classmethod
    def for_data(
        cls,
        base: DisplayTransform,
        data: ArrayLike,
        n: int = 4096,
        pad: float = 0.05,
    ) -> "LUTTransform":
        """実データ範囲を包む節点で LUT を張る。"""
        data = np.asarray(data, dtype=np.float64)
        finite = data[np.isfinite(data)]
        if finite.size == 0:
            return cls(base, n=n)
        lo = float(np.asarray(base.transform(np.array([finite.min()]))).ravel()[0])
        hi = float(np.asarray(base.transform(np.array([finite.max()]))).ravel()[0])
        # ★移植時の追加ガード: 全イベントが同値のチャネル（未使用ch など）で
        #   span が 0 になると節点が単調にならず ValueError になる。下限を置く。
        span = max(hi - lo, 1e-6)
        return cls(base, n=n, y_lo=lo - pad * span, y_hi=hi + pad * span)

    def transform(self, value: ArrayLike) -> np.ndarray:
        """
        ★テーブルの data 範囲外は端点にクランプされる（np.interp の仕様）。
        `for_data` か十分広い y 範囲でテーブルを作らないと裾が端に積み上がる。
        """
        value = np.asarray(value, dtype=np.float64)
        return np.interp(value, self.x, self.y)

    def inverse(self, y: ArrayLike) -> np.ndarray:
        return self.base.inverse(y)

    def spec(self) -> dict[str, Any]:
        fn = getattr(self.base, "spec", None)
        return fn() if fn is not None else {}

    def __repr__(self) -> str:
        return f"LUTTransform({self.base!r}, n={len(self.y)})"


# --------------------------------------------------------------------------
# パラメータ推定（flowCore estimateLogicle 相当）
# --------------------------------------------------------------------------
def estimate_logicle_W(
    x: ArrayLike,
    T: float = DEFAULT_T,
    M: float = DEFAULT_M,
    q: float = DEFAULT_W_QUANTILE,
    W_max: float | None = None,
) -> float:
    """
    flowCore::estimateLogicle:  W = (M - log10(T / |r|)) / 2
    r は x の**負値**の q 分位点。

    [0.1, M/2] にクリップして返す。負値が10個未満なら 0.1（実質 log スケール）。
    実データ12ch では 0.297〜0.687（median 0.432）。
    """
    x = np.asarray(x, dtype=np.float64)
    x = x[np.isfinite(x)]
    negs = x[x < 0]
    if W_max is None:
        W_max = M / 2.0
    if negs.size < 10:
        return 0.1
    r = np.quantile(negs, q)
    if r >= 0:
        return 0.1
    W = (M - np.log10(T / abs(r))) / 2.0
    return float(np.clip(W, 0.1, W_max))


def logicle_equivalent_cofactor(lg: LogicleTransform) -> float:
    """
    データ値 0 における logicle の傾きを再現する asinh の cofactor。

    asinh(x/cf)/asinh(T/cf) は x=0 で傾き 1/(cf * asinh(T/cf))、
    logicle は 1/lg.slope0。二分法で cf を解く。
    実測: W=0.5 -> 104.8、W=1.0 -> 662.2。
    """
    target = lg.slope0  # x=0 での d(data)/d(display)

    def g(cf: float) -> float:
        return cf * np.arcsinh(lg.T / cf) - target

    lo, hi = 1e-6, lg.T
    for _ in range(200):
        mid = np.sqrt(lo * hi)
        if g(mid) < 0:
            lo = mid
        else:
            hi = mid
    return float(np.sqrt(lo * hi))


# --------------------------------------------------------------------------
# ワークスペース spec <-> 変換オブジェクト（§4.2 新規）
# --------------------------------------------------------------------------
#: suggest_display が付ける診断キー。display spec 本体ではない。
DIAGNOSTIC_KEYS: frozenset[str] = frozenset(
    {
        "estimated_W",
        "pct_offscale",
        "pct_negative",
        "pct_saturated",
        "n_events",
        "data_min",
        "data_max",
        "display_min",
        "display_max",
        "pndisplay",
        "reason",
    }
)

_SPEC_ARGS: dict[str, tuple[str, ...]] = {
    "linear": ("T", "A"),
    "log": ("T", "M", "clip_display"),
    "log10": ("T", "M", "clip_display"),
    "asinh": ("T", "cofactor"),
    "logicle": ("T", "W", "M", "A", "bins"),
    "hyperlog": ("T", "W", "M", "A"),
}

_SPEC_CLASSES: dict[str, type] = {
    "linear": LinearTransform,
    "log": LogTransform,
    "log10": LogTransform,
    "asinh": AsinhTransform,
    "logicle": LogicleTransform,
    "hyperlog": HyperlogTransform,
}


def build_transform(spec: dict[str, Any]) -> DisplayTransform:
    """
    ワークスペースJSON の display spec から変換オブジェクトを構築する。

        spec = {"type":"logicle","T":262144,"W":0.5,"M":4.5,"A":0.0}
             | {"type":"asinh","T":262144,"cofactor":500}
             | {"type":"linear","T":262144}
             | {"type":"log","T":262144,"M":4.5}
             | {"type":"hyperlog","T":262144,"W":0.5,"M":4.5,"A":0.0}

    suggest_display が付ける診断キー（estimated_W / pct_offscale など）は
    無視するので、提案 dict をそのまま渡してよい。未知キーも黙って捨てる。

    ★描画用途では必ず LUTTransform.for_data で包むこと（138ms -> 39ms）。
      `build_transform_for_data(spec, col)` がその形。
    """
    if not isinstance(spec, dict):
        raise TypeError(f"spec must be a dict, got {type(spec).__name__}")
    kind = str(spec.get("type", "")).strip().lower()
    if kind not in _SPEC_CLASSES:
        raise ValueError(
            f"unknown transform type {spec.get('type')!r}; "
            f"expected one of {sorted(set(_SPEC_CLASSES))}"
        )
    cls = _SPEC_CLASSES[kind]
    kwargs = {k: spec[k] for k in _SPEC_ARGS[kind] if k in spec and spec[k] is not None}
    return cls(**kwargs)


def build_transform_for_data(
    spec: dict[str, Any],
    data: ArrayLike,
    n: int = 4096,
    pad: float = 0.05,
) -> LUTTransform:
    """
    描画用。`build_transform` の結果を実データ範囲に合わせた LUT で包む（罠 T5）。
    logicle 10^6点で 138ms -> 39ms、誤差 2.0e-07（1024px 軸の 1/5000画素）。
    """
    return LUTTransform.for_data(build_transform(spec), data, n=n, pad=pad)


def display_spec(suggestion: dict[str, Any]) -> dict[str, Any]:
    """
    `suggest_display` の返り値から診断キーを落とし、ワークスペースJSON の
    `channels[].display` にそのまま入る最小形にする。
    """
    return {k: v for k, v in suggestion.items() if k not in DIAGNOSTIC_KEYS}


# --------------------------------------------------------------------------
# 既定軸の提案
# --------------------------------------------------------------------------
def _pndisplay(
    ch: ChannelMetaLike | None,
    text: dict | None,
    explicit: str | None,
) -> str | None:
    """PnDISPLAY を解決する。BD は '$' を付けない（'P7DISPLAY'）ので両方見る。"""
    if explicit:
        return str(explicit).strip().upper()
    v = getattr(ch, "pndisplay", None)
    if v:
        return str(v).strip().upper()
    if text and ch is not None:
        n = int(getattr(ch, "index", -1)) + 1  # $PnN の n は1始まり
        for key in (f"P{n}DISPLAY", f"$P{n}DISPLAY"):
            if key in text and text[key]:
                return str(text[key]).strip().upper()
    return None


def _axis_span(tr: DisplayTransform) -> tuple[float, float]:
    """display [0,1] に対応する analysis space の下端・上端。"""
    lo = float(np.asarray(tr.inverse(0.0)).ravel()[0])
    hi = float(np.asarray(tr.inverse(1.0)).ravel()[0])
    return lo, hi


def _pct_offscale(tr: DisplayTransform, col: np.ndarray) -> float:
    """
    display **[0,1] を厳密な軸範囲としたとき**に外れるイベントの割合[%]。

    変換は単調なので inverse(0)/inverse(1) との比較だけで厳密に求まる。
    10^6点の logicle を実際に流す必要がない（134ms -> 数ms）。

    ★これは「描画不能」の意味ではない。estimate_logicle_W は負値の5%分位点を
      軸下端に合わせる規則なので、負イベントのほぼ 5%（＝全体の 0.04〜0.72%）は
      構造的に display < 0 に出る。軸下端を `display_min` まで下げれば全点入る
      （罠 T10）。この値は「軸を [0,1] に固定したときの見積り」として UI に出す。
    """
    if col.size == 0:
        return 0.0
    lo, hi = _axis_span(tr)
    bad = (col < lo) | (col > hi) | ~np.isfinite(col)
    if isinstance(tr, LogTransform):
        bad |= col <= 0.0
    return float(100.0 * np.count_nonzero(bad) / col.size)


def suggest_display(
    ch: ChannelMetaLike,
    col: ArrayLike,
    *,
    text: dict | None = None,
    pndisplay: str | None = None,
    M: float = DEFAULT_M,
    A: float = 0.0,
    q: float = DEFAULT_W_QUANTILE,
    W: float | None = None,
) -> dict[str, Any]:
    """
    チャネルの実データから既定の display spec を提案する（§4.2）。

        is_scatter -> linear（PnDISPLAY=LOG かつ負値が有意なら logicle）
        is_time    -> linear
        is_fluor   -> logicle(T=$PnR, M=4.5, A=0, W=estimate_logicle_W(col))

    判断材料は3つ:
      1. **$PnR**（= T = 262144。飽和値 262143 ではない。罠 T6）
      2. **PnDISPLAY** キーワード（LIN/LOG）。★LOG は log10 の指定ではなく
         「対数っぽく見せろ」の意（罠 T9）。log10 を使うと Alexa 488-A で
         16.2% が描画不能になるので、LOG は **logicle** に写す。
      3. **実データの負値割合**。負値があるほど W が大きくなり線形域が広がる。
         負値10個未満なら W=0.1（実質 log スケール）。

    返り値はそのままワークスペースJSON の `channels[].display` に入る形
    （+ 診断キー。`display_spec()` で落とせる）:

        {"type":"logicle","T":262144.0,"W":0.4249,"M":4.5,"A":0.0,
         "estimated_W":0.4249,"pct_offscale":0.25,"pct_negative":10.86,
         "pct_saturated":0.02,"n_events":10000,
         "data_min":-95.25,"data_max":262143.0,
         "display_min":-0.0239,"display_max":1.0,
         "pndisplay":"LOG","reason":"fluorescence; 10.9% negative -> logicle W=0.425"}

    `W` を明示すると estimate_logicle_W の代わりに使う（全ch共通 W を使いたい場合）。
    ただし既定は **per-channel W**（§9.2 の裁定。共通 W=0.5 だと V450-A / V500-C-A で
    1.67% / 2.02% が軸外になるが、per-channel なら実測 0.04〜0.72%）。

    ★`display_min` / `display_max` は実データ min/max の display 座標。
      **描画側はここを軸範囲に使うこと**（罠 T10）。[0,1] に固定すると
      `pct_offscale` 分（負イベントの約5%）が軸下端に積み上がる。
    """
    col = np.asarray(col, dtype=np.float64).ravel()
    n = int(col.size)
    finite = col[np.isfinite(col)]

    pnr = float(getattr(ch, "pnr", DEFAULT_T) or DEFAULT_T)
    if not np.isfinite(pnr) or pnr <= 0:
        pnr = DEFAULT_T
    T = pnr  # ★$PnR そのもの。262143 にしない（罠 T6 / §2-F）

    is_time = bool(getattr(ch, "is_time", False))
    is_scatter = bool(getattr(ch, "is_scatter", False))
    is_fluor = bool(getattr(ch, "is_fluor", not (is_time or is_scatter)))

    disp = _pndisplay(ch, text, pndisplay)

    n_neg = int(np.count_nonzero(finite < 0.0))
    pct_negative = 100.0 * n_neg / n if n else 0.0
    sat = T - 1.0  # 飽和値 262143 = $PnR - 1
    pct_saturated = (100.0 * np.count_nonzero(finite >= sat) / n) if n else 0.0

    est_W: float | None = None
    if is_time:
        spec: dict[str, Any] = {"type": "linear", "T": T, "A": 0.0}
        reason = "time channel -> linear"
    elif is_scatter and not (disp == "LOG" and pct_negative >= 1.0):
        # 既定は linear。SSC-A の 0.05% 負値は軸下端を min まで下げて吸収する
        # （§9.2）。PnDISPLAY=LOG かつ負値が 1% を超える散乱chだけ logicle。
        spec = {"type": "linear", "T": T, "A": 0.0}
        reason = f"scatter -> linear (PnDISPLAY={disp}, {pct_negative:.2f}% negative)"
    else:
        est_W = float(W) if W is not None else estimate_logicle_W(finite, T=T, M=M, q=q)
        spec = {"type": "logicle", "T": T, "W": round(est_W, 4), "M": M, "A": A}
        kind = "fluorescence" if is_fluor else "scatter(PnDISPLAY=LOG)"
        reason = (
            f"{kind}; {pct_negative:.1f}% negative -> logicle W={est_W:.3f}"
            f"{' (given)' if W is not None else ' (estimateLogicle)'}"
        )

    tr = build_transform(spec)
    out: dict[str, Any] = dict(spec)
    if est_W is not None:
        out["estimated_W"] = round(est_W, 4)
    out["pct_offscale"] = round(_pct_offscale(tr, finite), 4)
    out["pct_negative"] = round(pct_negative, 4)
    out["pct_saturated"] = round(pct_saturated, 4)
    out["n_events"] = n
    if finite.size:
        dmin, dmax = float(finite.min()), float(finite.max())
        ends = np.asarray(tr.transform(np.array([dmin, dmax]))).ravel()
        out["data_min"], out["data_max"] = dmin, dmax
        out["display_min"] = float(ends[0])
        out["display_max"] = float(ends[1])
    else:
        out["data_min"] = out["data_max"] = None
        out["display_min"], out["display_max"] = 0.0, 1.0
    out["pndisplay"] = disp
    out["reason"] = reason
    return out


def suggest_display_all(
    channels: Iterable[ChannelMetaLike],
    data: np.ndarray,
    *,
    text: dict | None = None,
    **kwargs: Any,
) -> dict[str, dict[str, Any]]:
    """
    全チャネル分の `suggest_display` を `{$PnN: spec}` で返す。
    `POST /api/transform/suggest` のレスポンスそのもの（§5.6）。

    data は analysis space の (N, PAR)。列は `ch.index` で引く。
    """
    out: dict[str, dict[str, Any]] = {}
    for ch in channels:
        out[str(ch.name)] = suggest_display(
            ch, data[:, int(ch.index)], text=text, **kwargs
        )
    return out


__all__ = [
    "DEFAULT_T",
    "DEFAULT_M",
    "DIAGNOSTIC_KEYS",
    "DisplayTransform",
    "ChannelMetaLike",
    "LinearTransform",
    "LogTransform",
    "AsinhTransform",
    "LogicleTransform",
    "HyperlogTransform",
    "LUTTransform",
    "estimate_logicle_W",
    "logicle_equivalent_cofactor",
    "build_transform",
    "build_transform_for_data",
    "display_spec",
    "suggest_display",
    "suggest_display_all",
]
