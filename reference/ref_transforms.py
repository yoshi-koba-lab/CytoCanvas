"""
ref_transforms.py -- Flow cytometry display-scale transforms, numpy only.

Implements, with FlowJo / flowCore / GatingML 2.0 compatible semantics:

    linear      : x -> (x - a) / (d - a)                    [display 0..1]
    log10       : x -> log10(x/offset) / decades            [display 0..1]
    asinh       : x -> arcsinh(x/cofactor) / arcsinh(T/cofactor)
    logicle     : Moore & Parks, Cytometry A 2012 (biexponential)
    hyperlog    : Bagwell 2005 / GatingML 2.0

Convention used throughout:
    * "transform"  (a.k.a. scale)   : data value -> display coordinate in [0, 1]
    * "inverse"                     : display coordinate -> data value
    * display 1.0 == top of scale (T), display of data value 0 == x1 == (W+A)/(M+A)

LOGICLE DEFINITION (Moore & Parks 2012, GatingML 2.0 sec. 6.3)
--------------------------------------------------------------
Parameters T (top of scale), W (linearization width in decades),
M (total number of decades), A (additional negative decades).

    w  = W / (M + A)
    x2 = A / (M + A)
    x1 = x2 + w                 <- display coordinate of data value 0
    x0 = x2 + 2 w
    b  = (M + A) ln 10
    d  : root of   2 (ln d - ln b) + w (b + d) = 0     on (0, b)
    c_a  = exp(x0 (b + d))
    mf_a = exp(b x1) - c_a exp(-d x1)
    a    = T / ((exp(b) - mf_a) - c_a exp(-d))
    c    = c_a a
    f    = -mf_a a

    S(y) = a exp(b y) - c exp(-d y) + f

and the logicle inverse (display -> data) is the *reflected* biexponential

    B(y) =  S(y)               , y >= x1
    B(y) = -S(2 x1 - y)        , y <  x1

The root equation for d is exactly the condition S''(x1) = 0, which is what
makes the reflection C^3-smooth at y = x1.  Sanity checks:
    B(1) = T   and   B(x1) = 0.

The forward transform is the root of B(y) - value, found here by a
*vectorized* safeguarded Newton iteration.  Because B is antisymmetric about
(x1, 0) we only ever solve on the branch y >= x1 (with v = |value|), where
g(y) = S(y) - v is increasing AND convex, so Newton started from a point with
g >= 0 converges monotonically. A bisection bracket is carried alongside as a
hard guarantee.

Near y = x1 the closed form a e^{by} - c e^{-dy} + f suffers catastrophic
cancellation; a Taylor series about x1 is used for y < x1 + w/4, as in the
reference C++ implementation.
"""

from __future__ import annotations

import numpy as np

LN10 = np.log(10.0)
_EPS = np.finfo(np.float64).eps
_TAYLOR_LENGTH = 16


# --------------------------------------------------------------------------
# trivial scales
# --------------------------------------------------------------------------
class LinearTransform:
    """display = (x - a) / (d - a).  GatingML 'flin'."""

    name = "linear"

    def __init__(self, T: float = 262144.0, A: float = 0.0):
        self.T = float(T)
        self.A = float(A)
        if self.T <= self.A:
            raise ValueError("T must exceed A")

    def transform(self, x):
        x = np.asarray(x, dtype=np.float64)
        return (x - self.A) / (self.T - self.A)

    def inverse(self, y):
        y = np.asarray(y, dtype=np.float64)
        return y * (self.T - self.A) + self.A

    def __repr__(self):
        return f"LinearTransform(T={self.T:g}, A={self.A:g})"


class LogTransform:
    """
    display = log10(x / offset) / decades  == GatingML 'flog' with T, M.

    offset = T / 10**M, so x = T -> 1.0 and x = T/10**M -> 0.0.
    Non-positive values are clipped to `clip_display` (default 0.0, i.e. the
    bottom of the axis) because log10 is undefined there. `clip_display=None`
    gives NaN instead, which is what you want if you intend to *drop* them.
    """

    name = "log10"

    def __init__(self, T: float = 262144.0, M: float = 4.5, clip_display=0.0):
        self.T = float(T)
        self.M = float(M)
        self.clip_display = clip_display
        self.offset = self.T / 10.0**self.M

    def transform(self, x):
        x = np.asarray(x, dtype=np.float64)
        bad = ~(x > 0.0)
        safe = np.where(bad, 1.0, x)
        y = np.log10(safe / self.T) / self.M + 1.0
        fill = np.nan if self.clip_display is None else self.clip_display
        return np.where(bad, fill, y)

    def inverse(self, y):
        y = np.asarray(y, dtype=np.float64)
        return self.T * 10.0 ** (self.M * (y - 1.0))

    def __repr__(self):
        return f"LogTransform(T={self.T:g}, M={self.M:g})"


class AsinhTransform:
    """
    display = arcsinh(x / cofactor) / arcsinh(T / cofactor)

    Exact, closed-form inverse, defined for all reals including negatives.
    This is the 'biexponential-lite' used by CyTOF/Cytobank (cofactor 5)
    and commonly with cofactor 150 for BD fluorescence data.
    """

    name = "asinh"

    def __init__(self, T: float = 262144.0, cofactor: float = 150.0):
        self.T = float(T)
        self.cofactor = float(cofactor)
        if self.cofactor <= 0:
            raise ValueError("cofactor must be positive")
        self._norm = np.arcsinh(self.T / self.cofactor)

    def transform(self, x):
        x = np.asarray(x, dtype=np.float64)
        return np.arcsinh(x / self.cofactor) / self._norm

    def inverse(self, y):
        y = np.asarray(y, dtype=np.float64)
        return np.sinh(y * self._norm) * self.cofactor

    def __repr__(self):
        return f"AsinhTransform(T={self.T:g}, cofactor={self.cofactor:g})"


# --------------------------------------------------------------------------
# logicle
# --------------------------------------------------------------------------
def _solve_d(b: float, w: float) -> float:
    """
    Root of  h(d) = 2 (ln d - ln b) + w (b + d)  on (0, b).

    h(0+) = -inf, h(b) = 2 w b > 0, h' = 2/d + w > 0  =>  unique root.
    Safeguarded Newton (RTSAFE) exactly as in the reference implementation.
    """
    if w == 0.0:
        return b  # degenerate: pure arcsinh-like

    tol = 2.0 * b * _EPS
    d_lo, d_hi = 0.0, b
    d = 0.5 * (d_lo + d_hi)
    last_delta = d_hi - d_lo

    f_b = -2.0 * np.log(b) + w * b
    f = 2.0 * np.log(d) + w * d + f_b

    for _ in range(100):
        df = 2.0 / d + w
        # Newton would leave the bracket, or is not shrinking fast enough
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
    Moore & Parks logicle.  T top of scale, W linearization width (decades),
    M total decades, A additional negative decades.

    Constraints (same as reference): T>0, W>=0, M>0, 2W<=M, -A<=W, A+W<=M-W.
    """

    name = "logicle"

    def __init__(
        self,
        T: float = 262144.0,
        W: float = 0.5,
        M: float = 4.5,
        A: float = 0.0,
        bins: int = 0,
    ):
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

        if bins > 0:  # put data zero on a bin boundary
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

        # Taylor series of S about x1 (coefficient i is for (x-x1)**(i+1))
        self.xTaylor = self.x1 + self.w / 4.0
        taylor = np.empty(_TAYLOR_LENGTH, dtype=np.float64)
        pos, neg = self._P, -self._N
        for i in range(_TAYLOR_LENGTH):
            pos *= self.b / (i + 1)
            neg *= -self.d / (i + 1)
            taylor[i] = pos + neg
        taylor[1] = 0.0  # exact: the logicle condition S''(x1) = 0
        self.taylor = taylor
        self.slope0 = taylor[0]  # dS/dx at data zero

    # -- helpers ---------------------------------------------------------
    def _series(self, x):
        """S(x) via Taylor about x1 (accurate near data zero)."""
        t = np.asarray(x, dtype=np.float64) - self.x1
        acc = np.zeros_like(t)
        for co in self.taylor[::-1]:
            acc = (acc + co) * t
        return acc

    def _S_dS(self, x):
        """(S(x), S'(x)) sharing the two exponentials -- the hot path."""
        ebx = np.exp(self.b * x)
        emdx = np.exp(-self.d * x)
        s = (self.a * ebx + self.f) - self.c * emdx
        ds = (self.a * self.b) * ebx + (self.c * self.d) * emdx
        # solver only ever evaluates on x >= x1, so a one-sided band suffices
        near = x < self.xTaylor
        if near.any():
            s[near] = self._series(x[near])
        return s, ds

    def _S(self, x):
        """
        Un-reflected biexponential S(x), accurate everywhere.

        The Taylor series is only valid in a band around x1; outside it the
        16-term polynomial diverges, so restrict it to |x - x1| < w/4 and use
        the closed form elsewhere (where there is no cancellation anyway).
        """
        x = np.asarray(x, dtype=np.float64)
        out = (self.a * np.exp(self.b * x) + self.f) - self.c * np.exp(-self.d * x)
        near = (x < self.xTaylor) & (x > self.x1 - self.w / 4.0)
        if near.any():
            out = np.where(near, self._series(x), out)
        return out

    def _dS(self, x):
        return self.a * self.b * np.exp(self.b * x) + self.c * self.d * np.exp(
            -self.d * x
        )

    # -- public API ------------------------------------------------------
    def inverse(self, y):
        """display coordinate -> data value (the reflected biexponential B)."""
        y = np.asarray(y, dtype=np.float64)
        neg = y < self.x1
        yy = np.where(neg, 2.0 * self.x1 - y, y)
        v = self._S(yy)
        return np.where(neg, -v, v)

    def transform(self, value, tol: float = 1e-14, max_iter: int = 60,
                  _report=False):
        """
        data value -> display coordinate.  Vectorized safeguarded Newton.

        Solves S(x) = |value| on x >= x1 (g increasing & convex there), then
        reflects for negative input.  Bisection bracket guarantees progress.
        """
        value = np.asarray(value, dtype=np.float64)
        shape = value.shape
        v = np.abs(value.ravel())
        neg = (value.ravel() < 0.0)

        # Two upper bounds on the root, both with g >= 0:
        #  (1) log guess : S(x) >= a e^{bx} - N + f = a e^{bx} - P (x >= x1)
        #      so a e^{bx} = v + P; v = 0 reproduces x1 exactly.
        #  (2) linear guess : convexity => tangent at x1 lies below S, so
        #      S(x1 + v/S'(x1)) >= v.
        # Take the tighter (smaller) one.
        x = np.minimum(
            np.log((v + self._P) / self.a) / self.b, self.x1 + v / self.slope0
        )
        x = np.maximum(x, self.x1)

        lo = np.full_like(x, self.x1)
        hi = x.copy()  # g(hi) >= 0 by construction
        used = max_iter

        for it in range(max_iter):
            g, dg = self._S_dS(x)
            g -= v
            # maintain bracket
            neg_g = g < 0.0
            lo = np.where(neg_g, np.maximum(lo, x), lo)
            hi = np.where(neg_g, hi, np.minimum(hi, x))

            xn = x - g / dg

            # fall back to bisection if Newton leaves the bracket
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

    def __repr__(self):
        return (
            f"LogicleTransform(T={self.T:g}, W={self.W:g}, M={self.M:g}, "
            f"A={self.A:g})"
        )


# --------------------------------------------------------------------------
# hyperlog
# --------------------------------------------------------------------------
class HyperlogTransform:
    """
    Hyperlog (Bagwell 2005; GatingML 2.0 sec 6.5).

        EH(y) = a exp(b y) + c y - f          , y >= x1
        EH(y) = -(a exp(b(2x1-y)) + c(2x1-y) - f) , y < x1

        w = W/(M+A), x2 = A/(M+A), x1 = x2+w, x0 = x2+2w
        b = (M+A) ln10 ; e0 = exp(b x0) ; c_a = e0/w
        f_a = exp(b x1) + c_a x1 ; a = T/(exp(b) + c_a - f_a)
        c = c_a a ; f = f_a a

    EH(1) = T, EH(x1) = 0.
    """

    name = "hyperlog"

    def __init__(
        self, T: float = 262144.0, W: float = 0.5, M: float = 4.5, A: float = 0.0
    ):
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
        taylor[0] += self.c  # linear term picks up c
        self.taylor = taylor
        self.slope0 = taylor[0]

    def _series(self, x):
        t = np.asarray(x, dtype=np.float64) - self.x1
        acc = np.zeros_like(t)
        for co in self.taylor[::-1]:
            acc = (acc + co) * t
        return acc

    def _E_dE(self, x):
        ebx = np.exp(self.b * x)
        e = (self.a * ebx - self.f) + self.c * x
        de = (self.a * self.b) * ebx + self.c
        near = x < self.xTaylor
        if near.any():
            e[near] = self._series(x[near])
        return e, de

    def _E(self, x):
        x = np.asarray(x, dtype=np.float64)
        out = (self.a * np.exp(self.b * x) - self.f) + self.c * x
        near = (x < self.xTaylor) & (x > self.x1 - self.w / 4.0)
        if near.any():
            out = np.where(near, self._series(x), out)
        return out

    def _dE(self, x):
        return self.a * self.b * np.exp(self.b * x) + self.c

    def inverse(self, y):
        y = np.asarray(y, dtype=np.float64)
        neg = y < self.x1
        yy = np.where(neg, 2.0 * self.x1 - y, y)
        v = self._E(yy)
        return np.where(neg, -v, v)

    def transform(self, value, tol: float = 1e-14, max_iter: int = 60,
                  _report=False):
        value = np.asarray(value, dtype=np.float64)
        shape = value.shape
        v = np.abs(value.ravel())
        neg = (value.ravel() < 0.0)

        # EH(x) >= a e^{bx} + c x1 - f = a e^{bx} - P for x >= x1
        # (f - c x1 == P exactly), and EH is convex => tangent bound too.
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

    def __repr__(self):
        return (
            f"HyperlogTransform(T={self.T:g}, W={self.W:g}, M={self.M:g}, "
            f"A={self.A:g})"
        )


# --------------------------------------------------------------------------
# fast path: monotone lookup table + linear interpolation
# --------------------------------------------------------------------------
class LUTTransform:
    """
    Wrap any transform above in a monotone lookup table over data space.

    Table is built in *display* space (uniform in y, which is where the visual
    resolution lives), then np.interp maps data->display.  This is what FlowJo
    effectively does with its `bins` argument.  Exact at the knots, and the
    interpolation error is bounded by the curvature over one display bin.
    """

    def __init__(self, base, n: int = 4096, y_lo: float = -1.0, y_hi: float = 1.05):
        self.base = base
        self.name = base.name + "_lut"
        self.y = np.linspace(y_lo, y_hi, n)
        self.x = np.asarray(base.inverse(self.y), dtype=np.float64)
        if not np.all(np.diff(self.x) > 0):
            raise ValueError("LUT knots are not strictly increasing")

    @classmethod
    def for_data(cls, base, data, n: int = 4096, pad: float = 0.05):
        """Build a LUT whose knots bracket the actual data range."""
        data = np.asarray(data, dtype=np.float64)
        lo = float(base.transform(np.array([np.nanmin(data)]))[0])
        hi = float(base.transform(np.array([np.nanmax(data)]))[0])
        span = max(hi - lo, 1e-9)
        return cls(base, n=n, y_lo=lo - pad * span, y_hi=hi + pad * span)

    def transform(self, value):
        """
        NOTE: values outside the table's data range are CLAMPED to the end
        knots (np.interp semantics).  Size the table with `for_data` or a
        wide enough y range, or the extreme tails will pile up at the edge.
        """
        value = np.asarray(value, dtype=np.float64)
        return np.interp(value, self.x, self.y)

    def inverse(self, y):
        return self.base.inverse(y)

    def __repr__(self):
        return f"LUTTransform({self.base!r}, n={len(self.y)})"


# --------------------------------------------------------------------------
# parameter estimation (flowCore estimateLogicle equivalent)
# --------------------------------------------------------------------------
def estimate_logicle_W(x, T: float = 262144.0, M: float = 4.5, q: float = 0.05,
                       W_max: float = None):
    """
    flowCore::estimateLogicle:  W = (M - log10(T / |r|)) / 2
    where r is the q-quantile of the *negative* values of x.

    Returns W clipped to [0.1, M/2].  If there are no negative values,
    returns 0.1 (essentially a log scale).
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
    asinh cofactor that reproduces the logicle slope at data zero.

    asinh(x/cf)/asinh(T/cf) has slope 1/(cf * asinh(T/cf)) at x=0;
    logicle has slope 1/lg.slope0.  Solve for cf by bisection.
    """
    target = lg.slope0  # d(data)/d(display) at zero

    def g(cf):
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
# minimal FCS 3.x reader (float32 list mode) -- for validation only
# --------------------------------------------------------------------------
def read_fcs(path):
    raw = open(path, "rb").read()

    def _i(a, b):
        return int(raw[a:b].decode("ascii").strip() or 0)

    tb, te = _i(10, 18), _i(18, 26)
    db, de = _i(26, 34), _i(34, 42)
    txt = raw[tb : te + 1].decode("latin-1")
    delim = txt[0]
    parts = txt[1:].split(delim)
    kv = dict(zip(parts[0::2], parts[1::2]))
    if db == 0:
        db, de = int(kv["$BEGINDATA"]), int(kv["$ENDDATA"])

    npar, ntot = int(kv["$PAR"]), int(kv["$TOT"])
    if kv["$DATATYPE"].strip().upper() != "F":
        raise NotImplementedError("only $DATATYPE=F supported here")
    order = kv["$BYTEORD"].strip()
    dt = "<f4" if order.startswith("1,2") else ">f4"
    buf = np.frombuffer(raw[db : de + 1], dtype=dt, count=npar * ntot)
    data = buf.reshape(ntot, npar).astype(np.float64)
    names = [kv.get(f"$P{i}N", f"P{i}") for i in range(1, npar + 1)]
    return kv, names, data


__all__ = [
    "LinearTransform",
    "LogTransform",
    "AsinhTransform",
    "LogicleTransform",
    "HyperlogTransform",
    "LUTTransform",
    "estimate_logicle_W",
    "logicle_equivalent_cofactor",
    "read_fcs",
]
