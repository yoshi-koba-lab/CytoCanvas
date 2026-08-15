"""母集団統計（ARCHITECTURE.md §4.7）

★統計は必ず **analysis space**（蛍光=補正済み・scatter/Time=raw、単位はリニア
チャネル値）で計算する（§3.1）。display space（logicle 変換後）で median や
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
    rCV   100 * rSD / |median|  ← §4.7 の契約どおり
    gMFI  幾何平均の代用（★下記の注意を必ず読むこと）

★gMFI の定義に注意（§4.7）:
    蛍光chの 9.9〜18.1% が負値（§1.8）なので、生値の幾何平均は定義できない。
    transform が与えられたときだけ
        gmfi = transform.inverse(mean(transform.transform(values)))
    として「display 空間の平均を逆変換した値」を返す。transform=None なら
    gmfi=None。UI では列名を 'gMFI*' として通常の幾何平均と違うことを明示する。
"""

from __future__ import annotations

from typing import Any, Iterable, Sequence

import numpy as np

__all__ = [
    "population_stats",
    "gate_stats",
    "saturation_report",
    "DEFAULT_PNR",
    "MAD_TO_SD",
]

# §1.1 / §2-F: $PnR = 262144、飽和値は 262143 = $PnR - 1。混同しないこと。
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


def _transform_values(transform: Any, v: np.ndarray) -> np.ndarray | None:
    """変換を掛けて有限値だけ返す。失敗したら None（gMFI を諦める）。"""
    if transform is None:
        return None
    try:
        t = np.asarray(transform.transform(v), dtype=np.float64)
    except Exception:  # pragma: no cover - 変換側の想定外エラーで統計を落とさない
        return None
    t = t[np.isfinite(t)]
    return t if t.size else None


# ---------------------------------------------------------------------------
# §4.7 契約
# ---------------------------------------------------------------------------
def population_stats(
    col: np.ndarray,
    mask: np.ndarray | None,
    transform: Any = None,
    pnr: float = DEFAULT_PNR,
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
        display 変換オブジェクト（``.transform`` / ``.inverse`` を持つもの）。
        gMFI の計算にだけ使う。None なら ``gmfi=None``。
    pnr
        そのチャネルの ``$PnR``。飽和判定は ``value >= pnr - 1``。

    Returns
    -------
    dict
        契約キー: ``n, median, mean, rcv, gmfi, pct_negative, pct_saturated``
        追加キー（UI 用。契約を壊さない範囲の追加）:
        ``mfi``(=median), ``sd``, ``cv``, ``rsd``, ``mad``, ``min``, ``max``,
        ``n_negative``, ``n_saturated``
    """
    v = _select(col, mask)
    n = int(v.size)
    empty = {
        "n": 0,
        "median": None,
        "mfi": None,
        "mean": None,
        "sd": None,
        "cv": None,
        "rcv": None,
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

    v = np.asarray(v, dtype=np.float64)

    median = float(np.median(v))
    mean = float(v.mean())
    sd = float(v.std(ddof=1)) if n > 1 else 0.0
    mad = float(np.median(np.abs(v - median)))
    rsd = MAD_TO_SD * mad

    cv = 100.0 * sd / abs(mean) if mean != 0.0 else None
    rcv = 100.0 * rsd / abs(median) if median != 0.0 else None

    sat_value = float(pnr) - 1.0
    n_neg = int(np.count_nonzero(v < 0.0))
    n_sat = int(np.count_nonzero(v >= sat_value))

    gmfi: float | None = None
    tv = _transform_values(transform, v)
    if tv is not None:
        try:
            back = np.asarray(transform.inverse(float(tv.mean())), dtype=np.float64)
            gmfi = _f(back.reshape(-1)[0] if back.ndim else back)
        except Exception:  # pragma: no cover
            gmfi = None

    return {
        "n": n,
        "median": _f(median),
        "mfi": _f(median),  # フローの慣例で MFI = median
        "mean": _f(mean),
        "sd": _f(sd),
        "cv": _f(cv),
        "rcv": _f(rcv),
        "rsd": _f(rsd),
        "mad": _f(mad),
        "gmfi": gmfi,
        "min": _f(v.min()),
        "max": _f(v.max()),
        "n_negative": n_neg,
        "n_saturated": n_sat,
        "pct_negative": _f(100.0 * n_neg / n),
        "pct_saturated": _f(100.0 * n_sat / n),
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


def _channel_pnr(store: Any, sample_id: str) -> dict[str, float]:
    """$PnN → $PnR。store が meta を出せない場合は既定値にフォールバック。"""
    try:
        meta = store.meta(sample_id)
        return {
            str(ch.name): float(getattr(ch, "pnr", DEFAULT_PNR) or DEFAULT_PNR)
            for ch in meta.channels
        }
    except Exception:  # pragma: no cover
        return {}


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
) -> list[dict]:
    """ゲート木全体の統計を一括。

    Parameters
    ----------
    store
        ``EventStore``。``column(sample_id, ch_name, comp_key)`` と
        ``meta(sample_id)`` を使う（★列インデックス指定は禁止・§8.1 P6）。
    gates
        ワークスペース JSON の gates 配列（``id`` / ``parent`` / ``name``）。
    masks
        ``{gate_id: 全イベント長の bool マスク}``。``core/gating.recompute()`` の返り値。
    channels
        統計を出すチャネル名（``$PnN``）。
    comp_key
        ``store.column`` に渡す補正キー。
    transforms
        ``{channel_name: transform}``。gMFI の計算にだけ使う。
    include_root
        True なら「全イベント」行を先頭に足す（gate_id=None）。既定 False。

    Returns
    -------
    list[dict]
        ``{"gate_id","name","parent","n","pct_parent","pct_total","channels":{...}}``
        の配列。親→子の順に並ぶ。

    ★%parent の分母は親マスクの count。ルート（parent=None）は全イベント。
    ★チャネル列は1ゲートにつき1回だけ ``store.column`` を呼ぶ
      （補正済み配列はキャッシュされているが、ここでの再取得も無駄なので
      チャネル単位でループの外に出してある）。
    ★マスクも同じ理由で1ゲートにつき1回だけ index 配列に畳む（:func:`_as_index`）。
    """
    transforms = transforms or {}
    channels = list(channels)
    n_total = _n_total(store, sample_id, masks)
    pnr_map = _channel_pnr(store, sample_id)

    # チャネル列は全ゲートで共有する（1回だけ取得）
    cols: dict[str, np.ndarray] = {}
    for ch in channels:
        cols[ch] = np.asarray(store.column(sample_id, ch, comp_key))
    n_col = int(next(iter(cols.values())).shape[0]) if cols else None

    def row_for(gid: str | None, name: str, parent: str | None,
                mask: np.ndarray | None, n_parent: int | None) -> dict:
        # 全長を走るのはここの1回だけ。以降のチャネルループは gather になる。
        idx = _as_index(mask, n_col)
        n = _mask_count(idx, n_total)
        ch_stats: dict[str, dict] = {}
        for ch in channels:
            ch_stats[ch] = population_stats(
                cols[ch], idx,
                transform=transforms.get(ch),
                pnr=pnr_map.get(ch, DEFAULT_PNR),
            )
        return {
            "sample_id": sample_id,
            "gate_id": gid,
            "name": name,
            "parent": parent,
            "n": n,
            "pct_parent": _f(100.0 * n / n_parent) if n_parent else None,
            "pct_total": _f(100.0 * n / n_total) if n_total else None,
            "channels": ch_stats,
        }

    rows: list[dict] = []
    if include_root:
        rows.append(row_for(None, root_name, None, None, n_total))

    counts: dict[str, int] = {}
    for g in _ordered_gates(gates):
        gid = _gate_id(g)
        mask = masks.get(gid)
        if mask is None:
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
        row = row_for(gid, g.get("name", gid), parent, mask, n_parent)
        counts[gid] = row["n"]
        rows.append(row)
    return rows


def saturation_report(store: Any, sample_id: str,
                      channels: Iterable[str] | None = None) -> dict:
    """チャネルごとの飽和率・負値率。★UI に常時表示する（§8.5 R9）。

    実データ All.fcs: FSC-A 21.19% / SSC-A 16.16% / APC-Cy7-A 4.43% が
    262143 に張り付いている（§1.8）。黙って通すと分画比率が歪む。

    ★raw space（未補正）で測る。補正後は値が動いて「上限に張り付いている」
    という取得時の事実が見えなくなるため。

    Returns
    -------
    ``{ch_name: {"pct_at_max": float, "pct_negative": float, "pnr": float,
                 "n_at_max": int, "n_negative": int, "max": float, "min": float}}``
    """
    meta = store.meta(sample_id)
    metas = {str(c.name): c for c in meta.channels}
    names = list(channels) if channels is not None else list(metas.keys())

    data = None
    try:
        data = np.asarray(store.raw(sample_id))
    except Exception:  # pragma: no cover - raw が無い store でも動くように
        data = None

    out: dict[str, dict] = {}
    for name in names:
        cm = metas.get(name)
        if cm is None:
            continue
        pnr = float(getattr(cm, "pnr", DEFAULT_PNR) or DEFAULT_PNR)
        if data is not None:
            v = np.asarray(data[:, int(cm.index)], dtype=np.float64)
        else:
            v = np.asarray(store.column(sample_id, name, "raw"), dtype=np.float64)
        n = int(v.size)
        if n == 0:
            continue
        sat_value = pnr - 1.0
        n_max = int(np.count_nonzero(v >= sat_value))
        n_neg = int(np.count_nonzero(v < 0.0))
        out[name] = {
            "pct_at_max": _f(100.0 * n_max / n),
            "pct_negative": _f(100.0 * n_neg / n),
            "pnr": pnr,
            "saturation_value": sat_value,
            "n": n,
            "n_at_max": n_max,
            "n_negative": n_neg,
            "min": _f(v.min()),
            "max": _f(v.max()),
        }
    return out
