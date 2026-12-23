"""core/autogate.py — 細胞の集まり方から、ゲートの形を決める。

    cluster()   指した山を囲む多角形
    interval()  指した山の、谷から谷まで
    singlets()  A×H・A×W の、1個ずつ流れた細胞の帯
    unsteady()  取り込みが乱れていた時間
    drift()     2つのサンプルの間の、集団の位置のずれ

★返すのは、手で引いたのと同じ「ふつうの形」だけ。作ったあとは自由に直せる。
★密度は全イベントから作る。ならす幅は交差検証で決め、山と山を分けるのは、偶然の
  揺らぎでは説明できない谷だけにする。細胞数が違っても、同じ基準で働く。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Sequence

import numpy as np
from scipy import fft, ndimage

from . import transforms

__all__ = ["Space", "cluster", "interval", "singlets", "unsteady", "drift"]

BINS = {1: 512, 2: 256}
#: ならす幅の候補（マス）。
WIDTHS = tuple(2.0 ** (k / 2) for k in range(9))          # 1 … 16
#: ならす幅の下限（1個の細胞のまわりを、平均で何個の細胞と一緒にならすか）。
COMPANY = 20
#: 谷とみなすのは、低い方の山の高さの、この割合より深いところ。
VALLEY = {1: 0.95, 2: 0.9}
#: UMAP の図では、島の中にも濃い薄いがある。ほとんど途切れているところだけを、島の境とみなす。
STRAIT = 0.15
#: 谷の深さが、偶然の揺らぎの何倍あるか（1次元は、偶然の谷ができやすいので厳しくする）。
SIGMAS = {1: 3.0, 2: 1.5}
#: 山のどの高さまでを囲むか（峰に対する割合）。正規分布なら、2次元で 95%。
FOOT = 0.05
#: 1次元で、隣に山が無い側の裾を、どの高さまでたどって確かめるか（ここまで素直に下がれば、裾の先まで入れる）。
TAIL = 0.01
#: 1次元で、下の端に「すぐ近い」とみなす幅（見えている範囲に対する割合）。
EDGE = 0.1
#: 1次元で、山の範囲がならす幅の何倍あれば、細かく数え直さなくてよいか（正規分布の ±3σ ÷ 0.5σ）。
CLEAR = 12
#: 高さを下げたときの広がり方が、正規分布のこの倍を超えたら、そこで止める（裾ではなく背景）。
SPREAD = 2.5
#: これより少ない細胞からは決めない。
MIN_EVENTS = 50

Box = list[tuple[float, float]]


# ---------------------------------------------------------------------------
# 数える空間
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class Space:
    """1本の軸の、密度を作る空間。

    画面の軸のままだと、山の幅がそろわない。対数の軸では、陰性の細胞の多くが 0 以下にあって
    枠に並ぶので、1つの集団が「枠の線」と「中の山」に割れる。リニアの軸では、明るい集団ほど
    広がる。どちらも asinh（0 の近くがリニア、離れれば対数）で数えてから、画面の軸に戻す。
    """

    display: Any
    work: Any
    #: 密度を作る範囲（この空間の値）
    lo: float
    hi: float
    #: 画面に出している範囲（画面の軸の値）
    shown: tuple[float, float]

    @classmethod
    def of(cls, spec: dict[str, Any], values: np.ndarray, shown: tuple[float, float]) -> "Space":
        """``values`` は、対象の集団のこの軸の値（analysis）。"""
        display = work = transforms.build_transform(spec)
        kind, v = spec.get("type"), values[np.isfinite(values)]
        if kind == "log":
            work = transforms.AsinhTransform(T=display.T, cofactor=_zero_width(v, display.offset))
        elif kind == "linear":
            work = transforms.AsinhTransform(T=display.T, cofactor=display.T / 50)
        # 画面の外の細胞も数える（山の途中で画面が切れていても、形は変わらない）
        lo, hi = (float(e) for e in work.transform(display.inverse(np.asarray(shown, dtype=float))))
        if v.size:
            q = np.quantile(work.transform(v), [0.001, 0.999])
            pad = 0.02 * (hi - lo)
            lo, hi = min(lo, float(q[0]) - pad), max(hi, float(q[1]) + pad)
        return cls(display, work, lo, hi, (float(shown[0]), float(shown[1])))

    def place(self, values: np.ndarray) -> np.ndarray:
        """analysis の値 → この空間の値。上限に張り付いた細胞は NaN（山の形を持たない）。"""
        u = np.array(self.work.transform(values), dtype=np.float64)
        if values.size:
            full = values == np.nanmax(values)
            if np.count_nonzero(full) > max(10, 0.0005 * values.size):
                u[full] = np.nan
        return u

    def spot(self, on_screen: float) -> float:
        """画面の軸の値 → この空間の値。"""
        return float(self.work.transform(self.display.inverse(np.asarray([on_screen], dtype=float)))[0])

    def value(self, u: np.ndarray) -> np.ndarray:
        """この空間の値 → analysis の値。"""
        return np.asarray(self.work.inverse(np.asarray(u, dtype=np.float64)), dtype=np.float64)

    def screen(self, u: np.ndarray) -> np.ndarray:
        """この空間の値 → 画面の軸の値。"""
        s = np.asarray(self.display.transform(self.value(u)), dtype=np.float64)
        # 対数の軸は、下の端より小さい値を端に並べて描く
        return np.maximum(s, 0.0) if self.display.name == "log10" else s


def _zero_width(values: np.ndarray, least: float) -> float:
    """0 のまわりの広がり（陰性の細胞が1つの山にまとまる asinh の幅）。"""
    below = -values[values < 0]
    # 0 を中心にした正規分布なら |v| の中央値は 0.67σ
    sd = float(np.median(below)) / 0.6745 if below.size >= 20 else 0.0
    return max(sd, least, 1e-6)


# ---------------------------------------------------------------------------
# 密度と、山の分け方（1次元・2次元で共通）
# ---------------------------------------------------------------------------
def _counts(points: Sequence[np.ndarray], box: Box) -> np.ndarray:
    """``box`` の中を等分したマスごとの細胞数。"""
    n = BINS[len(points)]
    index, ok = 0, True
    for u, (lo, hi) in zip(points, box):
        with np.errstate(invalid="ignore"):
            t = (u - lo) / (hi - lo) * n
            ok = ok & (t >= 0) & (t < n)                  # NaN は入らない
        index = index * n + np.where(ok, t, 0).astype(np.int64)
    return np.bincount(index[ok], minlength=n ** len(points)).reshape((n,) * len(points))


def _flatten_piles(counts: np.ndarray) -> np.ndarray:
    """まわりより極端に多いマス（同じ値の細胞が、点や線になって並んだもの）を、まわりに合わせる。"""
    near = ndimage.median_filter(counts, size=5, mode="reflect")
    return np.where(counts > 4 * near + 8, near, counts)


def _smooth_width(counts: np.ndarray) -> float:
    """ならす幅（マス）。1つ抜きの交差検証で、2乗誤差がいちばん小さくなるものを選ぶ。

    峰と谷の位置を知るには、密度そのものを知るときより広くならす（最適な幅が細胞数の
    -1/(次元+4) 乗ではなく -1/(次元+6) 乗で縮むので、その分だけ広げる）。

    細胞が少ないと、この選び方は偶然に振り回されて狭すぎる幅を選びやすい。数個ずつの塊に
    分かれないよう、``COMPANY`` を下限にする。
    """
    n = float(counts.sum())
    if n < 2:
        return WIDTHS[-1]
    shape = [fft.next_fast_len(2 * s, real=True) for s in counts.shape]
    power = np.abs(fft.rfftn(counts, shape)) ** 2
    freqs = [fft.fftfreq(s) for s in shape[:-1]] + [fft.rfftfreq(shape[-1])]
    f2 = sum(np.square(f).reshape([-1 if i == k else 1 for i in range(len(freqs))])
             for k, f in enumerate(freqs))
    twice = np.full(power.shape[-1], 2.0)                 # rfft は片側だけなので
    twice[0] = 1.0
    if shape[-1] % 2 == 0:
        twice[-1] = 1.0
    size = float(np.prod(shape))
    best = (np.inf, WIDTHS[-1])
    for h in WIDTHS:
        kernel = np.exp(-2 * np.pi ** 2 * h * h * f2)
        within = float((power * kernel ** 2 * twice).sum()) / size / n ** 2
        pairs = float((power * kernel * twice).sum()) / size
        alone = float((kernel * twice).sum()) / size      # 自分自身との組は除く
        if pairs < COMPANY * n * alone:
            continue
        best = min(best, (within - 2 * (pairs - n * alone) / (n * (n - 1)), h))
    dim = counts.ndim
    return best[1] * n ** (1 / (dim + 4) - 1 / (dim + 6))


def _steps(ndim: int) -> list[tuple[int, ...]]:
    """隣のマスへの向き（反対向きの片方だけ）。"""
    return [(1,)] if ndim == 1 else [(0, 1), (1, 0), (1, 1), (1, -1)]


def _pair(shape: tuple[int, ...], step: tuple[int, ...]) -> tuple[tuple, tuple]:
    """``step`` だけ離れた2つのマスの、切り出し方。"""
    a = tuple(slice(max(0, -s), n - max(0, s)) for s, n in zip(step, shape))
    b = tuple(slice(max(0, s), n + min(0, s)) for s, n in zip(step, shape))
    return a, b


def _hills(counts: np.ndarray, valley: float) -> tuple[np.ndarray, np.ndarray, float]:
    """(ならした密度, どのマスがどの山に属すか, ならした幅)。山の番号の 0 は「どれでもない」。"""
    c = _flatten_piles(counts.astype(np.float64))
    h, dim = _smooth_width(c), c.ndim
    d = ndimage.gaussian_filter(c, h, mode="reflect")
    alone = (2 * np.pi * h * h) ** (-dim / 2)             # 細胞1個ぶんの高さ
    noise = (4 * np.pi * h * h) ** (-dim / 2)             # 密度 d の分散 = d × noise

    # それぞれのマスから、いちばん高い隣へ登る
    flat = np.arange(d.size).reshape(d.shape)
    top, to = d.copy(), flat.copy()
    for step in _steps(dim):
        a, b = _pair(d.shape, step)
        for here, there in ((a, b), (b, a)):
            higher = d[there] > top[here]
            top[here][higher] = d[there][higher]
            to[here][higher] = flat[there][higher]
    to = to.ravel()
    while True:
        far = to[to]
        if np.array_equal(far, to):
            break
        to = far
    summits, label = np.unique(to, return_inverse=True)
    label = (label.reshape(d.shape) + 1) * (d > 1.5 * alone)
    height = np.concatenate([[0.0], d.ravel()[summits]])
    return d, _merged(d, label, height, noise, valley)[label], h


def _merged(d: np.ndarray, label: np.ndarray, height: np.ndarray, noise: float,
            valley: float) -> np.ndarray:
    """谷が浅い山どうしを1つにする。山の番号 → まとめた後の番号。"""
    k = height.size
    keys, passes = [], []
    for step in _steps(d.ndim):
        a, b = _pair(d.shape, step)
        la, lb = label[a], label[b]
        m = (la != lb) & (la > 0) & (lb > 0)
        keys.append(np.minimum(la[m], lb[m]).astype(np.int64) * k + np.maximum(la[m], lb[m]))
        passes.append(np.minimum(d[a][m], d[b][m]))
    key, where = np.unique(np.concatenate(keys), return_inverse=True)
    saddle = np.zeros(key.size)
    np.maximum.at(saddle, where, np.concatenate(passes))

    root = np.arange(k)

    def find(i: int) -> int:
        while root[i] != i:
            root[i] = root[root[i]]
            i = root[i]
        return i

    for i in np.argsort(-saddle):                         # 高い峠から順に
        a, b = find(int(key[i] // k)), find(int(key[i] % k))
        if a == b:
            continue
        low, high = (a, b) if height[a] < height[b] else (b, a)
        p, s = height[low], saddle[i]
        if s > valley * p or p - s < SIGMAS[d.ndim] * np.sqrt((p + s) * noise):
            root[low] = high
    return np.array([find(i) for i in range(k)])


def _hill(d: np.ndarray, label: np.ndarray, at: Sequence[float]) -> np.ndarray | None:
    """``at``（マスの位置）にある山だけの密度。何も無ければ None。"""
    spot = tuple(int(np.clip(p, 0, n - 1)) for p, n in zip(at, d.shape))
    if not label[spot]:
        # 山の裾から少し外れて指したときは、すぐ近くの山
        if not label.any():
            return None
        dist, near = ndimage.distance_transform_edt(label == 0, return_indices=True)
        if dist[spot] > 0.04 * max(d.shape):
            return None
        spot = tuple(int(i[spot]) for i in near)
    return np.where(label == label[spot], d, 0.0)


def _span(d: np.ndarray, label: np.ndarray, at: Sequence[float]) -> np.ndarray | None:
    """1次元の図で、``at`` にある山の範囲。左右を別々に決める。

    隣に山があれば、その谷まで。無ければ裾の先まで。ただし、裾が山の幅に合わないほど長く
    尾を引いて、そこに細胞がまとまっているなら、その手前まで。
    """
    mine = _hill(d, label, at)
    if mine is None:
        return None
    summit = int(np.argmax(mine))
    ends = []
    for way in (-1, 1):
        side = mine[summit::way]                          # 峰から外へ
        reach = int(np.argmin(side > 0)) if not side.all() else side.size
        beyond = summit + way * reach
        if not (0 <= beyond < d.size and label[beyond]):  # 隣に山が無い
            far = lambda q: float(np.argmin(np.append(side[:reach], 0.0) >= q * side[0]))  # noqa: E731,B023
            grown = lambda q: np.log(1 / q) ** 0.5        # noqa: E731
            q, size = 0.25, far(0.25)
            while q > TAIL:
                lower = max(TAIL, q * 0.7)
                fast = (far(lower) - size) / (grown(lower) - grown(q)) > SPREAD * max(size, 1.0) / grown(q)
                if fast and side[int(size):reach].sum() > max(COMPANY, 0.05 * side[:reach].sum()):
                    reach = int(size)
                    break
                q, size = lower, far(lower)
        ends.append(summit + way * reach)
    body = np.zeros(d.shape, dtype=bool)
    body[ends[0] + 1:ends[1]] = True
    return body


def _body(d: np.ndarray, label: np.ndarray, at: Sequence[float], whole: bool) -> np.ndarray | None:
    """``at``（マスの位置）にある山の、囲むところ（``whole`` なら裾の先まで）。何も無ければ None。"""
    mine = _hill(d, label, at)
    if mine is None:
        return None
    summit = np.unravel_index(np.argmax(mine), d.shape)

    def above(q: float) -> np.ndarray:
        parts, _ = ndimage.label((mine > 0) & (mine >= q * mine[summit]))
        return parts == parts[summit]

    if whole:
        return ndimage.binary_fill_holes(above(0.0))
    # 正規分布なら、広さは log(1/q) の（次元/2）乗に比例する。それより急に広がり始めたら止める
    grown = lambda q: np.log(1 / q) ** (d.ndim / 2)       # noqa: E731
    q, size = 0.25, float(np.count_nonzero(above(0.25)))
    while q > FOOT:
        lower = max(FOOT, q * 0.85)
        wider = float(np.count_nonzero(above(lower)))
        if (wider - size) / (grown(lower) - grown(q)) > SPREAD * size / grown(q):
            break
        q, size = lower, wider
    return ndimage.binary_fill_holes(above(q))


def _find(points: Sequence[np.ndarray], spaces: Sequence[Space], at: Sequence[float],
          island: bool = False) -> tuple[np.ndarray, Box] | None:
    """``at``（この空間の値）にある山の、囲むところと、それを数えた範囲。

    2回数える。1回目で山の場所を決め、2回目はそのまわりだけを細かく数え直す（ならす幅が、
    ほかの大きな山や、枠に並んだ細胞ではなく、その山に合う）。
    """
    box: Box = [(s.lo, s.hi) for s in spaces]
    found = None
    for _ in range(2):
        counts = _counts(points, box)
        if counts.sum() < MIN_EVENTS:
            break
        n = counts.shape[0]
        spot = [(p - lo) / (hi - lo) * n for p, (lo, hi) in zip(at, box)]
        d, label, h = _hills(counts, STRAIT if island else VALLEY[counts.ndim])
        body = _span(d, label, spot) if counts.ndim == 1 else _body(d, label, spot, island)
        if body is None:
            break
        found, seen = (body, box), box
        if counts.ndim == 1 and np.count_nonzero(body) > CLEAR * h:
            break
        box = []
        for k, (lo, hi) in enumerate(seen):
            on = np.flatnonzero(body.any(axis=tuple(j for j in range(body.ndim) if j != k)))
            room = 0.5 * (on[-1] - on[0]) + 2
            box.append((lo + (hi - lo) * (on[0] - room) / n, lo + (hi - lo) * (on[-1] + 1 + room) / n))
    return found


# ---------------------------------------------------------------------------
# 山を囲む
# ---------------------------------------------------------------------------
def cluster(x: np.ndarray, y: np.ndarray, sx: Space, sy: Space, at: tuple[float, float],
            island: bool = False) -> np.ndarray | None:
    """``at``（画面の軸の値）にある山を囲む多角形の角。画面の軸の値で返す。

    ``island`` は、UMAP のように細胞が島に分かれる図。島を丸ごと囲む。
    """
    found = _find([sx.place(x), sy.place(y)], [sx, sy], [sx.spot(at[0]), sy.spot(at[1])], island)
    if found is None:
        return None
    body, box = found
    # 細かなぎざぎざは、境目の偶然の揺らぎ
    even = ndimage.gaussian_filter(body.astype(np.float64), 3, mode="nearest") > 0.5
    parts, k = ndimage.label(even)
    if k > 1:
        even = parts == 1 + int(np.argmax(np.bincount(parts.ravel())[1:]))
    ring = _outline(even if k else body)
    ends = [s.screen(lo + (hi - lo) * ring[:, k] / body.shape[k])
            for k, (s, (lo, hi)) in enumerate(zip((sx, sy), box))]
    return _simplified(np.column_stack(ends), [s.shown[1] - s.shown[0] for s in (sx, sy)])


def _outline(body: np.ndarray) -> np.ndarray:
    """塗ったところの外周（マスの角をたどる閉じた線を、段がならされる程度に平均したもの）。"""
    m = np.pad(body, 1)
    ahead: dict[tuple[int, int], list[tuple[int, int]]] = {}
    # 内側を同じ手に見て、一周する辺
    for (di, dj), start, end in (((0, -1), (0, 0), (1, 0)), ((1, 0), (1, 0), (1, 1)),
                                 ((0, 1), (1, 1), (0, 1)), ((-1, 0), (0, 1), (0, 0))):
        outside = m[1 + di:m.shape[0] - 1 + di, 1 + dj:m.shape[1] - 1 + dj]
        for i, j in np.argwhere(body & ~outside):
            ahead.setdefault((int(i) + start[0], int(j) + start[1]), []).append(
                (int(i) + end[0], int(j) + end[1]))
    first = min(ahead)
    ring, here, came = [first], first, (0, 0)
    while True:
        ends = ahead[here]
        # 角だけで接しているところでは、同じ塗りの中に留まる向きへ折れる
        turns = [came[0] * (e[1] - here[1]) - came[1] * (e[0] - here[0]) for e in ends]
        there = ends.pop(int(np.argmax(turns)))
        came = (there[0] - here[0], there[1] - here[1])
        if there == first:
            break
        ring.append(there)
        here = there
    line = np.asarray(ring, dtype=np.float64)
    even = ndimage.uniform_filter1d(line, 7, axis=0, mode="wrap")
    # 数えた範囲の端にある辺は、端のまま
    edge = (line == 0) | (line == np.asarray(body.shape))
    return np.where(edge, line, even)


def _simplified(points: np.ndarray, span: Sequence[float], tolerance: float = 0.01,
                most: int = 16) -> np.ndarray:
    """手で直しやすい数まで、角を減らす（Douglas–Peucker）。``tolerance`` は画面の幅に対する割合。"""
    loop = np.vstack([points, points[:1]]) / np.asarray(span)
    tolerance = min(tolerance, 0.06 * float(np.ptp(loop, axis=0).max()))   # 小さい囲みをつぶさない
    far = int(np.argmax(np.square(loop - loop[0]).sum(axis=1)))
    while True:
        keep, todo = {0, far}, [(0, far), (far, len(points))]
        while todo:
            a, b = todo.pop()
            if b - a < 2:
                continue
            v, w = loop[b] - loop[a], loop[a + 1:b] - loop[a]
            length = float(np.hypot(*v))
            off = (np.abs(v[0] * w[:, 1] - v[1] * w[:, 0]) / length if length > 1e-12
                   else np.hypot(w[:, 0], w[:, 1]))
            k = int(np.argmax(off))
            if off[k] > tolerance:
                keep.add(a + 1 + k)
                todo += [(a, a + 1 + k), (a + 1 + k, b)]
        if len(keep) <= most:
            return points[sorted(keep)]
        tolerance *= 1.25


def interval(x: np.ndarray, sx: Space, at: float) -> tuple[float, float] | None:
    """``at``（画面の軸の値）にある山の、谷から谷（または裾）まで。画面の軸の値で返す。"""
    found = _find([sx.place(x)], [sx], [sx.spot(at)])
    if found is None:
        return None
    body, [(lo, hi)] = found
    on = np.flatnonzero(body)
    low, high = (float(e) for e in sx.screen(lo + (hi - lo) * np.asarray([on[0], on[-1] + 1]) / body.size))
    if sx.display.name == "linear":
        return low, high
    first, last = sx.shown
    # 下の端には、0 の近くの細胞が並ぶ。そのすぐ手前で切らず、端まで入れる
    if low < first + EDGE * (last - first):
        return min(low, first), high
    # いちばん明るい山は、上の端まで（ほかのサンプルで、もっと明るくなっても入るように）
    u = np.asarray(sx.display.transform(x))
    below, beyond = np.count_nonzero(u < low), np.count_nonzero(u > high)
    few = max(5, 0.002 * (u.size - below - beyond))
    return low, max(high, last) if below > few >= beyond else high


# ---------------------------------------------------------------------------
# 1個ずつ流れた細胞
# ---------------------------------------------------------------------------
#: 帯の幅（ばらつきの何倍まで）。
BAND = 3.0


def singlets(x: np.ndarray, y: np.ndarray, sx: Space, sy: Space, by_height: bool) -> np.ndarray | None:
    """面積（x）に対する高さ・幅（y）の、1個の細胞が並ぶ帯。画面の軸の値で、多角形の角を返す。

    面積と高さ・幅の関係は、機種によっては直線にならない。べき乗の関係（両対数で直線）に
    すると、比例する機種にも、曲がる機種にも合う。

    2個くっついて流れた細胞は、同じ面積でも高さが低く（幅が広く）なる。そちら側へは
    分布が尾を引くので、中心は最頻のところ、ばらつきは反対側だけから測る。
    """
    ok = np.isfinite(sx.place(x)) & np.isfinite(sy.place(y)) & (x > 0) & (y > 0)
    if np.count_nonzero(ok) < 10 * MIN_EVENTS:
        return None
    u, v = np.log(x[ok].astype(np.float64)), np.log(y[ok].astype(np.float64))
    clean = 1.0 if by_height else -1.0                    # くっついた細胞が混ざらない側

    # 面積の順に等分し、それぞれで、いちばん混んでいるところと、混ざらない側の広がりを測る
    parts = np.array_split(np.argsort(u, kind="stable"), int(np.clip(u.size // 400, 8, 40)))
    at = np.array([np.median(u[i]) for i in parts])
    slope, start = _line(at, np.array([_densest(v[i]) for i in parts]))
    for _ in range(3):
        off = v - (start + slope * u)
        wide = np.array([_half_width(clean * off[i]) for i in parts])
        grow, least = _line(at, wide)
        floor = max(0.25 * float(np.median(wide)), 1e-9)
        spread = np.maximum(least + grow * u, floor)
        near = np.abs(off) < 2 * spread                   # 帯の中の細胞だけで、引き直す
        slope, start = (float(c) for c in np.polyfit(u[near], v[near], 1, w=1 / spread[near]))

    last = float(sx.value(np.array([sx.spot(sx.shown[1])]))[0])
    t = np.linspace(np.log(max(float(np.exp(np.quantile(u, 0.0005))), last * 1e-3)), np.log(last), 9)
    wide = BAND * np.maximum(least + grow * t, floor)
    low, high = (np.column_stack([sx.display.transform(np.exp(t)),
                                  sy.display.transform(np.exp(start + slope * t + k * wide))])
                 for k in (-1, 1))
    band = _clipped(np.concatenate([low, high[::-1]]).astype(np.float64), sx.shown, sy.shown)
    return _simplified(band, [e.shown[1] - e.shown[0] for e in (sx, sy)]) if len(band) >= 3 else None


def _densest(v: np.ndarray) -> float:
    """いちばん混んでいるところ（半数が入る、いちばん狭い範囲を繰り返し選ぶ）。"""
    v = np.sort(v)
    while v.size > 3:
        half = (v.size + 1) // 2
        k = int(np.argmin(v[half - 1:] - v[:v.size - half + 1]))
        v = v[k:k + half]
    return float(v.mean())


def _half_width(off: np.ndarray) -> float:
    """0 より大きい側だけから測った標準偏差。"""
    side = off[off > 0]
    return float(np.median(side)) / 0.6745 if side.size else 0.0


def _line(x: np.ndarray, y: np.ndarray) -> tuple[float, float]:
    """外れ値に強い直線（2点を結ぶ傾きの中央値）。(傾き, 切片)。"""
    i, j = np.triu_indices(x.size, 1)
    apart = x[j] - x[i]
    far = apart > 1e-9
    slope = float(np.median((y[j] - y[i])[far] / apart[far])) if far.any() else 0.0
    return slope, float(np.median(y - slope * x))


def _clipped(points: np.ndarray, xr: tuple[float, float], yr: tuple[float, float]) -> np.ndarray:
    """多角形の、枠の中だけ。"""
    for axis, (lo, hi) in enumerate((xr, yr)):
        for bound, sign in ((lo, 1.0), (hi, -1.0)):
            inside = sign * (points[:, axis] - bound) >= 0
            out = []
            for k in range(len(points)):
                a, b = points[k - 1], points[k]
                if inside[k - 1] != inside[k]:
                    t = (bound - a[axis]) / (b[axis] - a[axis])
                    cut = a + t * (b - a)
                    cut[axis] = bound
                    out.append(cut)
                if inside[k]:
                    out.append(b)
            points = np.asarray(out, dtype=np.float64).reshape(-1, 2)
    return points


# ---------------------------------------------------------------------------
# 取り込みが乱れていた時間
# ---------------------------------------------------------------------------
#: 時間で切り分けた1区切りの細胞数と、区切りの数の上限。
BLOCK, BLOCKS = 200, 200
#: 乱れとみなすずれ（区切りごとの中央値の、ふだんの揺らぎの何倍か／細胞の広がりの何割か）。
JUMP, EFFECT = 6.0, 0.25
#: 流れる速さが、ふだんのこの倍を超えて変わったら乱れとみなす。
RATE = 5.0
#: 安定した時間が、全体のこの割合より短ければ決めない（どれがふだんなのか分からない）。
STEADY = 0.25


def unsteady(time: np.ndarray, channels: Sequence[np.ndarray]) -> list[tuple[float, float]] | None:
    """信号の位置か流れる速さが、ふだんから外れていた時間（始まり, 終わり）。

    ``channels`` は、画面の軸の値（差を測れる目盛り）。乱れが無ければ空、決められなければ None。
    """
    order = np.argsort(time, kind="stable")
    t = time[order].astype(np.float64)
    size = max(BLOCK, -(-t.size // BLOCKS))
    count = t.size // size
    if count < 10:
        return []
    edge = np.linspace(0, t.size, count + 1).astype(int)
    bad = np.zeros(count, dtype=bool)
    levels, noises, spreads = [], [], []
    for values in channels:
        v = np.asarray(values, dtype=np.float64)[order]
        level = np.array([np.nanmedian(v[a:b]) for a, b in zip(edge[:-1], edge[1:])])
        levels.append(level)
        # 揺らぎは隣どうしの差から測る（乱れた時間があっても、大きく見積もらない）
        noises.append(1.4826 * float(np.median(np.abs(np.diff(level)))) / np.sqrt(2))
        spreads.append(float(np.subtract(*np.nanquantile(v, [0.75, 0.25]))) / 1.349)
    if levels:
        level, noise, spread = np.array(levels), np.array(noises)[:, None], np.array(spreads)[:, None]
        least = np.maximum(np.maximum(noise, EFFECT * spread / JUMP), 1e-9)
        # ふだんの位置は、どのチャンネルも動いていない、ひと続きの時間から決める
        wide = max(5, int(count * STEADY))
        seen = np.lib.stride_tricks.sliding_window_view(level / least, wide, axis=1)
        calm = int(np.argmin(np.square(seen - np.median(seen, axis=2, keepdims=True)).mean(axis=(0, 2))))
        level = level - np.median(level[:, calm:calm + wide], axis=1, keepdims=True)
        # 小さなずれは、続けて起きているときに見つかる（4区切りの平均なら、揺らぎは半分）
        for run in (1, 4):
            away = np.abs(ndimage.uniform_filter1d(level, run, axis=1, mode="nearest"))
            bad |= ((away > JUMP * noise / np.sqrt(run)) & (away > EFFECT * spread) & (away > 1e-9)).any(axis=0)
    took = np.diff(np.append(t[edge[:-1]], t[-1]))
    usual = float(np.median(took))
    if usual > 0:
        bad |= (took > RATE * usual) | (took < usual / RATE)
    # 乱れた区切りに挟まれた、1つ2つの区切りも乱れに含める
    joined = ndimage.binary_closing(np.pad(bad, 3), np.ones(5, dtype=bool))[3:-3] | bad
    if joined.mean() > 1 - STEADY:
        return None
    runs, k = ndimage.label(joined)
    out = []
    for i in range(1, k + 1):
        on = np.flatnonzero(runs == i)
        out.append((float(t[edge[on[0]]]), float(t[min(edge[on[-1] + 1], t.size - 1)])))
    return out


# ---------------------------------------------------------------------------
# サンプルの間の、位置のずれ
# ---------------------------------------------------------------------------
#: 動かすのは、軸の長さのこの割合まで。
REACH = 0.15
#: ずらした先が、これ以上よく似ていて、動かさないときよりこれ以上似ているときだけ動かす。
ALIKE, BETTER = 0.6, 0.04


def drift(here: Sequence[np.ndarray], there: Sequence[np.ndarray], spaces: Sequence[Space],
          box: Box) -> list[float] | None:
    """``box``（この空間の値）の中の分布が、``there`` ではどれだけずれているか。軸ごとの差。

    似ているところが見つからない（その集団を持たないサンプルなど）、または動かしても
    ほとんど変わらないときは None。
    """
    n = 256 if len(box) == 1 else 128
    step = [(hi - lo) / n for lo, hi in box]
    room = [int(np.ceil(REACH * (s.hi - s.lo) / d)) for s, d in zip(spaces, step)]
    near = _even(here, [(lo, hi) for lo, hi in box], [n] * len(box))
    far = _even(there, [(lo - r * d, hi + r * d) for (lo, hi), r, d in zip(box, room, step)],
                [n + 2 * r for r in room])
    if near is None or far is None:
        return None
    # 平均と大きさをそろえた、重なりの良さ（細胞数の違いは効かない）
    window, size = np.ones(near.shape), float(near.size)
    like = near - near.mean()
    over = _slide(far, like)
    mean = _slide(far, window) / size
    var = np.maximum(_slide(far * far, window) - size * mean ** 2, 0)
    score = over / np.maximum(np.sqrt(var * float((like * like).sum())), 1e-12)
    best = np.unravel_index(np.argmax(score), score.shape)
    if score[best] < ALIKE or score[best] - score[tuple(room)] < BETTER:
        return None
    if any(b in (0, 2 * r) for b, r in zip(best, room)):
        return None                                        # 動かせる限界まで似ていく = 合うところが無い
    return [float((b - r) * d) for b, r, d in zip(best, room, step)]


def _even(points: Sequence[np.ndarray], box: Box, bins: list[int]) -> np.ndarray | None:
    """``box`` の中の、ならした密度（対数に近い目盛りで。多い山と少ない山の差を縮める）。"""
    ok = np.logical_and.reduce([np.isfinite(p) for p in points])
    c, _ = np.histogramdd([p[ok] for p in points], bins=bins, range=box)
    if c.sum() < MIN_EVENTS:
        return None
    c = _flatten_piles(c)
    c = ndimage.gaussian_filter(c, max(_smooth_width(c), 0.02 * min(bins)), mode="nearest")
    return np.log1p(c / (0.02 * c.max()))


def _slide(far: np.ndarray, near: np.ndarray) -> np.ndarray:
    """``near`` を ``far`` の上でずらしながら掛けて足す（はみ出さない位置だけ）。"""
    shape = [fft.next_fast_len(k, real=True) for k in far.shape]
    out = fft.irfftn(fft.rfftn(far, shape) * np.conj(fft.rfftn(near, shape)), shape)
    return out[tuple(slice(0, a - b + 1) for a, b in zip(far.shape, near.shape))]
