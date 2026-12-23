"""母集団統計

★統計は必ず **analysis space**（蛍光=補正済み・scatter/Time=raw、単位はリニア
チャネル値）で計算する。display space（logicle 変換後）で median や
mean を取ると表示パラメータを変えるたびに数字が動く。唯一の例外が gMFI で、
これは定義上 display space を経由する（下記）。

返り値は **JSON セーフ**（NaN / Inf を返さない）。母集団が空、median が 0 で
rCV が定義できない、といった場合は ``None`` を返す。NaN を混ぜると
``JSON.parse`` がフロントで失敗する。

用語（FlowJo に合わせる）::

    MFI   median fluorescence intensity = 中央値。フローの慣例で「MFI」は
          幾何平均でも算術平均でもなく **中央値** を指す。→ "median" / "mfi"
    CV    100 * SD / |mean|（通常の変動係数）
    rSD   ロバスト SD = 1.4826 * MAD（正規分布で SD に一致するスケーリング）
    rCV   100 * ½(P84.13 − P15.87) / |median|（FlowJo の Robust CV と同じ）
    rCV (MAD)  100 * rSD / |median|
    gMFI  幾何平均の代用（★下記の注意を必ず読むこと）

★rCV は正規分布なら2つの定義で同じになるが、分布が2つの山に分かれていると
  2〜13倍違う（実データで確認）。FlowJo と同じ名前で違う値を
  出さないために、FlowJo の定義を rCV とした。

★gMFI の定義に注意:
    蛍光chの 9.9〜18.1% が負値なので、生値の幾何平均は定義できない。
        gmfi = inverse(mean(transform(values)))
    として「対数に近い目盛りの上での平均を、元の値に戻したもの」を返す。
    目盛りは **表示の設定に関係なく固定**（logicle: T = 目盛りの上限, W=0.5, M=4.5。
    対数で保存された列は純粋な対数 = ふつうの幾何平均）。軸の表示を変えても数字は動かない。
    UI では列名を 'gMFI*' として通常の幾何平均と違うことを明示する。
"""

from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Collection, Sequence

import numpy as np

from . import transforms as core_transforms

__all__ = [
    "population_stats",
    "gate_stats",
    "geo_transform",
    "DEFAULT_PNR",
    "MAD_TO_SD",
]

_WORKERS = max(1, min(8, (os.cpu_count() or 2)))
#: 正規分布で中央 ±1 SD にあたる百分位
_PCT_LO, _PCT_HI = 15.87, 84.13

# $PnR = 262144、飽和値は 262143 = $PnR - 1。混同しないこと。
DEFAULT_PNR: float = 262144.0

# 正規分布で MAD を SD に合わせる定数 1/Phi^-1(0.75)
MAD_TO_SD: float = 1.4826


# ---------------------------------------------------------------------------
# 内部ヘルパ
# ---------------------------------------------------------------------------
def _f(v: Any) -> float | None:
    """JSON セーフな float 化。NaN / Inf / None は None にする。"""
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if not np.isfinite(f):
        return None
    return f


def _select(col: np.ndarray, mask: np.ndarray | None) -> np.ndarray:
    """bool マスク / index 配列 / None で値を取り出す。"""
    v = np.asarray(col)
    if v.ndim != 1:
        v = v.reshape(-1)
    if mask is None:
        return v
    m = np.asarray(mask)
    if m.dtype == np.bool_:
        if m.shape[0] != v.shape[0]:
            raise ValueError(
                f"mask length {m.shape[0]} != column length {v.shape[0]}"
            )
    elif not np.issubdtype(m.dtype, np.integer):
        raise TypeError("mask must be a bool mask or an integer index array")
    return v[m]


def _as_index(mask: np.ndarray | None, n_col: int | None) -> np.ndarray | None:
    """bool マスクを整数 index 配列に畳む（None と index 配列はそのまま返す）。

    ★1ゲートにつき1回だけ呼ぶこと。bool マスクのまま
    :func:`population_stats` に渡すと **チャネルごとに**全イベント長の
    boolean indexing が走る（15ゲート × 19ch で 10^7 要素を 285 回なめる）。
    先に index にしておけば全長を触るのは ``flatnonzero`` の1回だけで、
    残りは選択数ぶんの gather で済む。値は boolean indexing と完全に同一
    （順序も同じ）。
    """
    if mask is None:
        return None
    m = np.asarray(mask)
    if m.dtype == np.bool_:
        # ★長さ検査をここで済ませる（_select と同じ契約）。index にしてしまうと
        #   短いマスクが「たまたま通る」ようになり、取り違えに気付けなくなる。
        if m.ndim != 1:
            raise ValueError(f"mask must be 1-D, got shape {m.shape}")
        if n_col is not None and m.shape[0] != n_col:
            raise ValueError(f"mask length {m.shape[0]} != column length {n_col}")
        return np.flatnonzero(m)
    if not np.issubdtype(m.dtype, np.integer):
        raise TypeError("mask must be a bool mask or an integer index array")
    return m


def _mask_count(mask: np.ndarray | None, n_total: int) -> int:
    if mask is None:
        return int(n_total)
    m = np.asarray(mask)
    if m.dtype == np.bool_:
        return int(np.count_nonzero(m))
    return int(m.size)


class LogMean:
    """純粋な対数（正の値だけの列に使う）。平均を戻すと、ふつうの幾何平均になる。"""

    def transform(self, x: Any) -> np.ndarray:
        with np.errstate(divide="ignore", invalid="ignore"):
            return np.log(np.asarray(x, dtype=np.float64))

    def inverse(self, y: Any) -> np.ndarray:
        return np.exp(np.asarray(y, dtype=np.float64))


def geo_transform(ch: Any) -> Any:
    """gMFI に使う目盛り（列ごとに固定。表示の設定は見ない）。"""
    if getattr(ch, "decades", None) is not None:
        return LogMean()
    top = float(getattr(ch, "top", 0) or getattr(ch, "pnr", 0) or DEFAULT_PNR)
    return core_transforms.LogicleTransform(T=top, W=0.5, M=4.5, A=0.0)


def _back(transform: Any, t: np.ndarray | None) -> float | None:
    """変換済みの値の平均を、元の値に戻す。"""
    if transform is None or t is None:
        return None
    t = t[np.isfinite(t)]
    if not t.size:
        return None
    try:
        back = np.asarray(transform.inverse(float(t.mean(dtype=np.float64))), dtype=np.float64)
    except Exception:  # pragma: no cover - 変換側の想定外エラーで統計を落とさない
        return None
    return _f(back.reshape(-1)[0])


def _quantiles(v: np.ndarray, qs: Sequence[float]) -> list[float]:
    """百分位（線形補間）。``np.percentile`` と同じ値を、並べ替えを1回で済ませて出す。"""
    n = v.size
    pos = [q / 100.0 * (n - 1) for q in qs]
    lo = [int(p) for p in pos]
    hi = [min(i + 1, n - 1) for i in lo]
    part = np.partition(v, sorted(set(lo + hi)))
    return [float(part[a]) + (float(part[b]) - float(part[a])) * (p - a)
            for p, a, b in zip(pos, lo, hi)]


# ---------------------------------------------------------------------------
# 契約
# ---------------------------------------------------------------------------
def population_stats(
    col: np.ndarray,
    mask: np.ndarray | None,
    transform: Any = None,
    pnr: float | None = DEFAULT_PNR,
    transformed: np.ndarray | None = None,
) -> dict:
    """1チャネル×1母集団の統計。

    Parameters
    ----------
    col
        ★analysis space の1チャネル分（``EventStore.column()`` の返り値）。
    mask
        全イベント長の bool マスク、または選択済みイベントの整数 index 配列
        （None なら全イベント）。★同じ母集団で複数チャネルを回すときは、
        呼ぶ前に :func:`_as_index` で index にしておくこと（bool のままだと
        チャネルごとに全長スキャンが走る）。
    transform
        gMFI に使う目盛り（:func:`geo_transform`）。None なら ``gmfi=None``。
    pnr
        そのチャネルの目盛りの上限。飽和判定は ``value >= pnr - 1``。
        None なら判定しない（値が上限を超える装置では、張り付きが見分けられない）。
    transformed
        ``transform.transform(col)`` を先に計算してあれば渡す（ゲートの数だけ
        同じ列を変換し直さないため）。

    Returns
    -------
    dict
        契約キー: ``n, median, mean, rcv, gmfi, pct_negative, pct_saturated``
        追加キー（UI 用。契約を壊さない範囲の追加）:
        ``mfi``(=median), ``sd``, ``cv``, ``rcv_mad``, ``rsd``, ``mad``, ``min``,
        ``max``, ``n_negative``, ``n_saturated``
    """
    v = _select(col, mask)
    known = np.isfinite(v)                    # 計算で作った列には、値の無い細胞がある
    if known.all():
        known = None
    else:
        v = v[known]
    n = int(v.size)
    empty = {
        "n": 0,
        "median": None,
        "mfi": None,
        "mean": None,
        "sd": None,
        "cv": None,
        "rcv": None,
        "rcv_mad": None,
        "rsd": None,
        "mad": None,
        "gmfi": None,
        "min": None,
        "max": None,
        "n_negative": 0,
        "n_saturated": 0,
        "pct_negative": None,
        "pct_saturated": None,
    }
    if n == 0:
        return empty

    p_lo, median, p_hi = _quantiles(v, (_PCT_LO, 50.0, _PCT_HI))
    v = np.asarray(v, dtype=np.float64)
    mean = float(v.mean())
    sd = float(v.std(ddof=1)) if n > 1 else 0.0
    mad = _quantiles(np.abs(v - median), (50.0,))[0]
    rsd = MAD_TO_SD * mad

    cv = 100.0 * sd / abs(mean) if mean != 0.0 else None
    rcv = 100.0 * 0.5 * (p_hi - p_lo) / abs(median) if median != 0.0 else None
    rcv_mad = 100.0 * rsd / abs(median) if median != 0.0 else None

    n_neg = int(np.count_nonzero(v < 0.0))
    n_sat = int(np.count_nonzero(v >= float(pnr) - 1.0)) if pnr is not None else 0

    if transform is not None and transformed is None:
        t = np.asarray(transform.transform(v), dtype=np.float64)
    else:
        t = None if transformed is None else _select(transformed, mask)
        t = t if t is None or known is None else t[known]
    gmfi = _back(transform, t)

    return {
        "n": n,
        "median": _f(median),
        "mfi": _f(median),  # フローの慣例で MFI = median
        "mean": _f(mean),
        "sd": _f(sd),
        "cv": _f(cv),
        "rcv": _f(rcv),
        "rcv_mad": _f(rcv_mad),
        "rsd": _f(rsd),
        "mad": _f(mad),
        "gmfi": gmfi,
        "min": _f(v.min()),
        "max": _f(v.max()),
        "n_negative": n_neg,
        "n_saturated": n_sat,
        "pct_negative": _f(100.0 * n_neg / n),
        "pct_saturated": _f(100.0 * n_sat / n) if pnr is not None else None,
    }


def _gate_id(g: dict) -> str:
    gid = g.get("id", g.get("gate_id"))
    if gid is None:
        raise ValueError(f"gate has no id: {g!r}")
    return str(gid)


def _ordered_gates(gates: Sequence[dict]) -> list[dict]:
    """親→子の順に並べ替える。循環／親欠落があっても落とさず末尾に回す。

    ``core/gating.resolve_tree`` と同じ順序だが、このモジュールを単体で
    使えるように依存を作らない（gating.py は別担当）。
    """
    by_id = {_gate_id(g): g for g in gates}
    out: list[dict] = []
    seen: set[str] = set()

    def visit(gid: str, stack: tuple[str, ...]) -> None:
        if gid in seen or gid in stack:
            return
        g = by_id.get(gid)
        if g is None:
            return
        parent = g.get("parent")
        if parent is not None and str(parent) in by_id:
            visit(str(parent), stack + (gid,))
        if gid not in seen:
            seen.add(gid)
            out.append(g)

    for g in gates:
        visit(_gate_id(g), ())
    for g in gates:  # 循環などで拾えなかったものを保険で追加
        if _gate_id(g) not in seen:
            seen.add(_gate_id(g))
            out.append(g)
    return out


def _ceiling(store: Any, sample_id: str, name: str, ch: Any) -> float | None:
    """飽和の判定に使う上限。値が上限を超えて書かれている列は None（判定できない）。

    ★SONY SH800 の面積は $PnR（100万）を何倍も超える。張り付いているのではないので、
      「飽和 17%」と出すと誤りになる。
    """
    top = float(getattr(ch, "top", 0) or getattr(ch, "pnr", 0) or DEFAULT_PNR)
    v = np.asarray(store.column(sample_id, name, "raw"))
    return top if not v.size or float(v.max()) <= top * 1.001 else None


def _n_total(store: Any, sample_id: str, masks: dict) -> int:
    try:
        return int(store.meta(sample_id).n_events)
    except Exception:
        for m in masks.values():
            arr = np.asarray(m)
            if arr.dtype == np.bool_:
                return int(arr.shape[0])
    return 0


def gate_stats(
    store: Any,
    sample_id: str,
    gates: Sequence[dict],
    masks: dict[str, np.ndarray],
    channels: Sequence[str],
    comp_key: str,
    transforms: dict | None = None,
    include_root: bool = False,
    root_name: str = "All Events",
    only: Collection[str] | None = None,
) -> list[dict]:
    """ゲート木の統計を一括。``only`` を渡すと、そのゲートの行だけを作る。

    Parameters
    ----------
    store
        ``EventStore``。``column(sample_id, ch_name, comp_key)`` と
        ``meta(sample_id)`` を使う（★列インデックス指定は禁止）。
    gates
        ワークスペース JSON の gates 配列（``id`` / ``parent`` / ``name``）。
    masks
        ``{gate_id: 全イベント長の bool マスク}``。``core/gating.recompute()`` の返り値。
    channels
        統計を出すチャネル名（``$PnN``）。
    comp_key
        ``store.column`` に渡す補正キー。
    transforms
        ``{channel_name: transform}``。gMFI の計算にだけ使う（:func:`geo_transform`）。
    include_root
        True なら「全イベント」行を先頭に足す（gate_id=None）。既定 False。

    Returns
    -------
    list[dict]
        ``{"gate_id","name","parent","n","pct_parent","pct_total","channels":{...}}``
        の配列。親→子の順に並ぶ。

    ★%parent の分母は親マスクの count。ルート（parent=None）は全イベント。
    ★チャネルごとに並行して計算する。列の変換（gMFI 用）は1回だけ、マスクは
      1ゲートにつき1回だけ index 配列に畳む（:func:`_as_index`）。
    """
    transforms = transforms or {}
    channels = list(channels)
    n_total = _n_total(store, sample_id, masks)
    try:
        metas = {str(c.name): c for c in store.meta(sample_id).channels}
    except Exception:  # pragma: no cover - meta を持たない最小の store
        metas = {}

    # チャネル列は全ゲートで共有する（1回だけ取得）
    cols: dict[str, np.ndarray] = {}
    for ch in channels:
        cols[ch] = np.asarray(store.column(sample_id, ch, comp_key))
    n_col = int(next(iter(cols.values())).shape[0]) if cols else None

    index: dict[str | None, np.ndarray | None] = {None: None}
    for g in gates:
        gid = _gate_id(g)
        m = masks.get(gid)
        if m is not None and (only is None or gid in only):
            index[gid] = _as_index(m, n_col)
    wanted = [k for k in index if k is not None or include_root]

    def channel_job(ch: str) -> dict[str | None, dict]:
        tr = transforms.get(ch)
        full = None
        if tr is not None and cols[ch].size:
            fast = tr if isinstance(tr, LogMean) else \
                core_transforms.LUTTransform.for_data(tr, cols[ch])
            full = np.asarray(fast.transform(cols[ch]), dtype=np.float64)
        pnr = _ceiling(store, sample_id, ch, metas[ch]) if ch in metas else DEFAULT_PNR
        return {k: population_stats(cols[ch], index[k], transform=tr, pnr=pnr,
                                    transformed=full)
                for k in wanted}

    if len(channels) > 1:
        with ThreadPoolExecutor(max_workers=_WORKERS) as pool:
            by_channel = dict(zip(channels, pool.map(channel_job, channels)))
    else:
        by_channel = {ch: channel_job(ch) for ch in channels}

    def row_for(gid: str | None, name: str, parent: str | None,
                n_parent: int | None) -> dict:
        n = _mask_count(index[gid], n_total)
        return {
            "sample_id": sample_id,
            "gate_id": gid,
            "name": name,
            "parent": parent,
            "n": n,
            "pct_parent": _f(100.0 * n / n_parent) if n_parent else None,
            "pct_total": _f(100.0 * n / n_total) if n_total else None,
            "channels": {ch: by_channel[ch][gid] for ch in channels},
        }

    rows: list[dict] = []
    if include_root:
        rows.append(row_for(None, root_name, None, n_total))

    counts: dict[str, int] = {}
    for g in _ordered_gates(gates):
        gid = _gate_id(g)
        if only is not None and gid not in only:
            if gid in masks:
                counts[gid] = _mask_count(masks[gid], n_total)
            continue
        if gid not in index:
            # マスク未計算のゲートは統計を出さない（黙って0にしない）
            rows.append({
                "sample_id": sample_id,
                "gate_id": gid,
                "name": g.get("name", gid),
                "parent": g.get("parent"),
                "n": None,
                "pct_parent": None,
                "pct_total": None,
                "channels": {},
                "error": "mask not computed",
            })
            continue
        parent = g.get("parent")
        parent = str(parent) if parent is not None else None
        # 親の n が取れないときは %parent を None にする。
        # ★n_total で代用すると「親に対する割合」を騙ることになる。
        n_parent = counts.get(parent) if parent else n_total
        row = row_for(gid, g.get("name", gid), parent, n_parent)
        counts[gid] = row["n"]
        rows.append(row)
    return rows
