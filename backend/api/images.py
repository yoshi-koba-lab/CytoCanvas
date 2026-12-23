"""api/images.py -- 細胞画像（BD FACSDiscover S8 / A8 の CellView）の API（/api/images）。

画像は FCS の中に無い。サンプルの FCS の隣を探し、見つかった出所（抽出 TIFF の
フォルダ・その zip・.cvw）を付ける。読み方は core/cellview.py。

★画素は**生の値**で返し、チャネルごとの「全幅」（表示の 100% にあたる値）を
  いっしょに渡す。明るさ・色・重ね合わせはブラウザがやる（密度プロットの配色と
  同じ方針: 見た目を変えるたびにサーバへ戻らない）。
★画素の運び方は密度グリッドと同じ base64(zlib(uint16 LE))。平面ごとに
  最小・最大で 16bit に詰める（符号付きの値もそのまま運べる）。
"""

from __future__ import annotations

import base64
import json
import threading
import zlib
from collections import OrderedDict
from typing import Any

import numpy as np
from fastapi import APIRouter

from core import cellview
from core.store import RAW_KEY

from . import deps
from .models import (AxisRequest, ImagesAttachRequest, ImagesEventsRequest,
                     ImagesLocateRequest, ImagesNearestRequest, ImagesPixelsRequest)

router = APIRouter(prefix="/api/images", tags=["images"])

#: 「全幅」を測るのに読む画像の数（満遍なく選ぶ）。
SCALE_SAMPLE = 48

_REG: dict[str, cellview.Attachment] = {}
_REG_LOCK = threading.Lock()
_SAMPLE_LOCKS: dict[str, threading.Lock] = {}
_CACHE = cellview.ImageCache()

#: 保存から戻した「手で選んだ出所」。サンプルの画像を初めて見るときに使う
#: ``{sample_id: (sha256, path)}``。★開いた時点では触らない（数十万枚の TIFF の
#: フォルダを、画像を見ないうちから数えに行かない）。
_WANTED: dict[str, tuple[str, str]] = {}

#: カーソル下の細胞を探すための display 値（画像のあるイベントだけ）。
#: ★ホバーは毎秒何十回も来るので、列の変換をリクエストごとにやり直さない。
_VALUES: OrderedDict[tuple, np.ndarray] = OrderedDict()
_VALUES_MAX = 8
_VALUES_LOCK = threading.Lock()


def _sample_lock(sample_id: str) -> threading.Lock:
    with _REG_LOCK:
        lk = _SAMPLE_LOCKS.get(sample_id)
        if lk is None:
            lk = _SAMPLE_LOCKS[sample_id] = threading.Lock()
        return lk


def _forget(sample_id: str) -> None:
    # ★_REG を触るときは必ず _REG_LOCK の中（_purge_closed が別スレッドで走査する）
    with _REG_LOCK:
        a = _REG.pop(sample_id, None)
    if a is not None and a.source is not None:
        a.source.close()
    _CACHE.drop((sample_id,))
    with _VALUES_LOCK:
        for k in [k for k in _VALUES if k[0] == sample_id]:
            _VALUES.pop(k, None)


def _purge_closed(store: deps.EventStore) -> None:
    """閉じたサンプルの出所を捨てる（zip のファイルハンドルを握ったままにしない）。"""
    with _REG_LOCK:
        gone = [sid for sid in _REG if not store.has(sid)]
    for sid in gone:
        with _sample_lock(sid):
            _forget(sid)


def reset_all() -> None:
    """テスト・セッション初期化用。"""
    with _REG_LOCK:
        sids = list(_REG)
        _WANTED.clear()
    for sid in sids:
        _forget(sid)
    _CACHE.clear()


def manual_sources() -> dict[str, str]:
    """手で選んだ出所（ワークシートと自動保存に載せる）。"""
    with _REG_LOCK:
        out = {sid: path for sid, (_sha, path) in _WANTED.items()}
        out.update({sid: a.source.path for sid, a in _REG.items()
                    if a.manual and a.source is not None})
    return out


def restore_sources(store: deps.EventStore, sources: Any) -> None:
    """保存されていた出所を覚える（実際に開くのは、画像を見るとき）。"""
    want: dict[str, tuple[str, str]] = {}
    for sid, path in (sources.items() if isinstance(sources, dict) else ()):
        if isinstance(path, str) and path and store.has(str(sid)):
            want[str(sid)] = (store.meta(str(sid)).sha256, path)
    with _REG_LOCK:
        _WANTED.clear()
        _WANTED.update(want)
        stale = [sid for sid, a in _REG.items() if sid in want or a.manual]
    for sid in stale:
        with _sample_lock(sid):
            _forget(sid)


def _attachment(store: deps.EventStore, sample_id: str, rescan: bool = False
                ) -> cellview.Attachment:
    """サンプルに付いた出所。まだなら FCS の隣を探して付ける。"""
    _purge_closed(store)
    meta = deps.require_sample(store, sample_id)
    with _sample_lock(sample_id):
        a = _REG.get(sample_id)
        if a is not None and a.sha256 == meta.sha256 and not (rescan and not a.manual):
            return a
        if a is not None:
            _forget(sample_id)
        with _REG_LOCK:
            wanted = _WANTED.get(sample_id)
        if wanted is not None and wanted[0] == meta.sha256:
            try:
                src = cellview.open_source(wanted[1], n_events=meta.n_events)
                a = cellview.Attachment(
                    sample_id=sample_id, sha256=meta.sha256, source=src,
                    candidates=[{"kind": src.kind, "path": src.path, "chosen": True}],
                    manual=True)
                with _REG_LOCK:
                    _WANTED.pop(sample_id, None)
                    _REG[sample_id] = a
                return a
            except (cellview.CellViewError, OSError):
                pass                 # 外付けが外れているなど。FCS の隣を探す
        cands = cellview.discover(meta.path)
        src = None
        err: str | None = None
        for c in cands:
            try:
                src = cellview.open_source(c["path"], n_events=meta.n_events)
                c["chosen"] = True
                break
            except Exception as exc:                     # 次の候補へ
                c["error"] = f"{type(exc).__name__}: {exc}"
                err = c["error"]
        a = cellview.Attachment(sample_id=sample_id, sha256=meta.sha256, source=src,
                                candidates=cands, manual=False,
                                error=None if src is not None else err)
        with _REG_LOCK:
            _REG[sample_id] = a
        return a


def _require_source(store: deps.EventStore, sample_id: str) -> cellview.Attachment:
    a = _attachment(store, sample_id)
    if a.source is None or not len(a.source.events):
        raise deps.not_found(
            "IMAGES_NOT_FOUND",
            "このサンプルには細胞の画像が見つかりません。FCS と同じ場所に、"
            "抽出 TIFF のフォルダ（<FCS名>_images_…）・その zip・.cvw のどれかを置くか、"
            "「画像」で場所を指定してください。",
            candidates=a.candidates)
    return a


def _read(sample_id: str, a: cellview.Attachment, event: int) -> cellview.CellImage:
    assert a.source is not None
    key = (sample_id, a.source.path, int(event))
    img = _CACHE.get(key)
    if img is None:
        img = a.source.read(int(event))
        _CACHE.put(key, img)
    return img


def _measure(sample_id: str, a: cellview.Attachment) -> None:
    """全幅と画像の大きさを測る（初回だけ）。読めない画像は飛ばす。"""
    src = a.source
    if src is None or a.scale is not None or not len(src.events):
        return
    imgs: list[cellview.CellImage] = []
    failed = 0
    for ev in cellview.spread(src.events, SCALE_SAMPLE):
        try:
            imgs.append(_read(sample_id, a, int(ev)))
        except Exception:
            failed += 1
    if failed:
        src.problems.append(f"見本に選んだ画像のうち {failed} 枚が読めなかった")
    if not imgs:
        a.scale = {}
        return
    a.scale = cellview.measure_scale(imgs, cellview.light_loss_slots(src.channels))
    a.first_shape = (imgs[0].rows, imgs[0].cols, imgs[0].aspect)


def _waveform_flags(store: deps.EventStore, sample_id: str,
                    src: cellview.ImageSource) -> dict[str, Any] | None:
    """FCS の WaveformPresent（画像あり = 1）と、実際に画像があるイベントの突き合わせ。"""
    meta = store.meta(sample_id)
    if cellview.WAVEFORM_PRESENT not in meta.channel_names:
        return None
    col = np.asarray(store.column(sample_id, cellview.WAVEFORM_PRESENT, RAW_KEY))
    # ★0 以外を「画像あり」とする（store が整数のビットを 0/1 に直してあるが、
    #   直す前の値 1.4e-45 でも同じ答になるように）
    flagged = np.flatnonzero(col != 0)
    both = int(np.intersect1d(flagged, src.events, assume_unique=True).size)
    return {
        "column": cellview.WAVEFORM_PRESENT,
        "n_flagged": int(len(flagged)),
        "n_images": int(len(src.events)),
        "n_both": both,
        "only_flag": int(len(flagged) - both),
        "only_image": int(len(src.events) - both),
    }


def _status(store: deps.EventStore, sample_id: str, a: cellview.Attachment) -> dict[str, Any]:
    meta = store.meta(sample_id)
    src = a.source
    d: dict[str, Any] = {
        "sample_id": sample_id,
        "available": bool(src is not None and len(src.events)),
        "n_events": meta.n_events,
        "manual": a.manual,
        "candidates": a.candidates,
        "error": a.error,
        "has_waveform_present": cellview.WAVEFORM_PRESENT in meta.channel_names,
    }
    if src is None:
        return d
    d.update(src.summary())
    _measure(sample_id, a)
    display, origin = cellview.display_defaults(src.channels, meta.keywords)
    d["display"] = display
    d["display_source"] = origin
    d["mask"] = cellview.imaging_mask(meta.keywords)
    d["light_loss_slots"] = cellview.light_loss_slots(src.channels)
    d["scale"] = {str(k): float(v) for k, v in (a.scale or {}).items()}
    if a.first_shape:
        d["rows"], d["cols"], d["aspect"] = a.first_shape
    d["waveform_present"] = _waveform_flags(store, sample_id, src)
    d["problems"] = list(src.problems)
    return d


def encode_image(img: cellview.CellImage, slots: list[int] | None = None) -> dict[str, Any]:
    """1細胞 → JSON。平面ごとに [lo, hi] を 0..65535 に詰めて、まとめて zlib。"""
    use = [s for s in img.slots if slots is None or s in slots]
    lo: list[float] = []
    hi: list[float] = []
    parts: list[bytes] = []
    for s in use:
        p = img.plane(s)
        assert p is not None
        ok = np.isfinite(p)
        a = float(p[ok].min()) if ok.any() else 0.0
        b = float(p[ok].max()) if ok.any() else 0.0
        if b > a:
            q = np.round((np.where(ok, p, a) - a) * (65535.0 / (b - a)))
            q = np.clip(q, 0, 65535).astype("<u2")
        else:
            q = np.zeros(p.shape, dtype="<u2")
        lo.append(a)
        hi.append(b)
        parts.append(np.ascontiguousarray(q).tobytes())
    return {
        "event": int(img.event),
        "rows": int(img.rows),
        "cols": int(img.cols),
        "aspect": float(img.aspect),
        "slots": use,
        "lo": lo,
        "hi": hi,
        "data": base64.b64encode(zlib.compress(b"".join(parts), 1)).decode("ascii"),
    }


def _values(store: deps.EventStore, sample_id: str, channels: list[str],
            events: np.ndarray, comp_key: str) -> dict[str, list[float | None]]:
    out: dict[str, list[float | None]] = {}
    for ch in channels:
        deps.require_channel(store, sample_id, ch)
        col = np.asarray(store.column(sample_id, ch, comp_key))
        v = col[events]
        out[ch] = [float(x) if np.isfinite(x) else None for x in v]
    return out


def _gate_filter(store: deps.EventStore, sample_id: str, gate_id: str | None,
                 comp_key: str, events: np.ndarray) -> np.ndarray:
    if not gate_id:
        return events
    mask = deps.mask_for(store, deps.get_state(), sample_id, gate_id, comp_key)
    return events if mask is None else events[np.asarray(mask, dtype=bool)[events]]


def _spec_of(store: deps.EventStore, sample_id: str, ax: AxisRequest,
             comp_key: str) -> dict[str, Any]:
    if ax.display is not None:
        return ax.display.model_dump(exclude_none=True)
    return deps.display_spec_for(store, deps.get_state(), sample_id, ax.channel, comp_key, None)


def _display_of(spec: dict[str, Any], col: np.ndarray) -> np.ndarray:
    exact = deps.build_display(spec, None, lut=False)
    return np.asarray(exact.transform(np.asarray(col, dtype=np.float64)), dtype=np.float64)


def _imaged_display(store: deps.EventStore, sample_id: str, a: cellview.Attachment,
                    ax: AxisRequest, comp_key: str) -> np.ndarray:
    """画像のあるイベント（``a.source.events`` の順）の display 値。"""
    assert a.source is not None
    deps.require_channel(store, sample_id, ax.channel)
    spec = _spec_of(store, sample_id, ax, comp_key)
    key = (sample_id, a.sha256, a.source.path, ax.channel, comp_key,
           json.dumps(spec, sort_keys=True, default=str))
    with _VALUES_LOCK:
        hit = _VALUES.get(key)
        if hit is not None:
            _VALUES.move_to_end(key)
            return hit
    col = np.asarray(store.column(sample_id, ax.channel, comp_key))[a.source.events]
    vals = _display_of(spec, col)
    with _VALUES_LOCK:
        _VALUES[key] = vals
        while len(_VALUES) > _VALUES_MAX:
            _VALUES.popitem(last=False)
    return vals


# ---------------------------------------------------------------------------
# ルート
# ---------------------------------------------------------------------------

@router.get("/{sample_id}")
def status(sample_id: str, rescan: bool = False) -> Any:
    """画像の出所・チャネル・表示の既定・全幅・WaveformPresent との突き合わせ。"""
    store = deps.get_store()
    a = _attachment(store, sample_id, rescan=rescan)
    return deps.jsonable(_status(store, sample_id, a))


@router.post("/{sample_id}/attach")
def attach(sample_id: str, req: ImagesAttachRequest) -> Any:
    """出所を手で付ける。名前の規則（naming）を直して付け直すのにも使う。"""
    store = deps.get_store()
    meta = deps.require_sample(store, sample_id)
    try:
        naming = cellview.Naming.from_dict(req.naming.model_dump()) if req.naming else None
        src = cellview.open_source(req.path, naming=naming, transpose=req.transpose,
                                   n_events=meta.n_events)
    except cellview.CellViewError as exc:
        raise deps.bad_request("IMAGES_OPEN_FAILED", str(exc), path=req.path)
    except OSError as exc:
        raise deps.bad_request("IMAGES_OPEN_FAILED", f"{type(exc).__name__}: {exc}",
                               path=req.path)
    with _sample_lock(sample_id):
        _forget(sample_id)
        a = cellview.Attachment(sample_id=sample_id, sha256=meta.sha256, source=src,
                                candidates=[{"kind": src.kind, "path": src.path, "chosen": True}],
                                manual=True)
        with _REG_LOCK:
            _WANTED.pop(sample_id, None)
            _REG[sample_id] = a
    return deps.jsonable(_status(store, sample_id, a))


@router.delete("/{sample_id}/attach")
def detach(sample_id: str) -> Any:
    """手で付けた出所を外す（次に見たときに FCS の隣を探し直す）。"""
    store = deps.get_store()
    deps.require_sample(store, sample_id)
    with _sample_lock(sample_id):
        with _REG_LOCK:
            _WANTED.pop(sample_id, None)
        _forget(sample_id)
    return deps.jsonable({"ok": True, "sample_id": sample_id})


@router.post("/events")
def events(req: ImagesEventsRequest) -> Any:
    """画像のあるイベントを母集団で絞り、並べ替えて1ページぶん返す。"""
    store = deps.get_store()
    a = _require_source(store, req.sample_id)
    assert a.source is not None
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    ev = _gate_filter(store, req.sample_id, req.gate_id, comp_key, a.source.events)
    total = int(len(ev))
    if req.sort_by == "event":
        order = ev[::-1] if req.descending else ev
    elif req.sort_by == "random":
        order = ev[np.random.default_rng(req.seed).permutation(total)]
    else:
        deps.require_channel(store, req.sample_id, req.sort_by)
        v = np.asarray(store.column(req.sample_id, req.sort_by, comp_key))[ev].astype(np.float64)
        # ★値の無い（NaN）イベントは向きによらず最後に回す
        key = np.where(np.isfinite(v), -v if req.descending else v, np.inf)
        order = ev[np.argsort(key, kind="stable")]
    page = order[req.offset: req.offset + req.limit]
    return deps.jsonable({
        "sample_id": req.sample_id,
        "total": total,
        "offset": req.offset,
        "limit": req.limit,
        "events": [int(x) for x in page],
        "values": _values(store, req.sample_id, req.value_channels, page, comp_key),
    })


@router.post("/pixels")
def pixels(req: ImagesPixelsRequest) -> Any:
    """指定イベントの画素（生の値）。読めなかったものは missing に入れる。"""
    store = deps.get_store()
    a = _require_source(store, req.sample_id)
    assert a.source is not None
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    images: list[dict[str, Any]] = []
    missing: list[dict[str, Any]] = []
    want_pixels = req.slots is None or len(req.slots) > 0
    for ev in req.events:
        if not want_pixels:
            break                  # ★値だけ欲しいとき（細胞の詳細の表）は画像を読まない
        if not a.source.has(int(ev)):
            missing.append({"event": int(ev), "reason": "no_image"})
            continue
        try:
            img = _read(req.sample_id, a, int(ev))
        except Exception as exc:
            missing.append({"event": int(ev), "reason": f"{type(exc).__name__}: {exc}"})
            continue
        images.append(encode_image(img, req.slots))
    meta = store.meta(req.sample_id)
    valid = np.asarray([e for e in req.events if 0 <= e < meta.n_events], dtype=np.int64)
    return deps.jsonable({
        "sample_id": req.sample_id,
        "images": images,
        "missing": missing,
        "approximate": a.source.approximate,
        "values_events": [int(x) for x in valid],
        "values": _values(store, req.sample_id, req.value_channels, valid, comp_key),
    })


@router.post("/nearest")
def nearest(req: ImagesNearestRequest) -> Any:
    """プロット上の点にいちばん近い、画像のあるイベント（母集団の中だけ）。"""
    store = deps.get_store()
    a = _require_source(store, req.sample_id)
    assert a.source is not None
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    ev = _gate_filter(store, req.sample_id, req.gate_id, comp_key, a.source.events)
    if not len(ev):
        return deps.jsonable({"event": None, "distance_px": None})
    pos = np.searchsorted(a.source.events, ev)
    xv = _imaged_display(store, req.sample_id, a, req.x, comp_key)[pos]
    yv = _imaged_display(store, req.sample_id, a, req.y, comp_key)[pos]
    sx, sy = float(req.px_per_unit[0]), float(req.px_per_unit[1])
    dx = (xv - float(req.point[0])) * sx
    dy = (yv - float(req.point[1])) * sy
    d2 = dx * dx + dy * dy
    d2[~np.isfinite(d2)] = np.inf
    i = int(np.argmin(d2))
    dist = float(np.sqrt(d2[i]))
    if not np.isfinite(dist) or dist > req.radius_px:
        return deps.jsonable({"event": None, "distance_px": dist if np.isfinite(dist) else None})
    return deps.jsonable({"event": int(ev[i]), "distance_px": dist,
                          "x": float(xv[i]), "y": float(yv[i])})


@router.post("/locate")
def locate(req: ImagesLocateRequest) -> Any:
    """イベントの display space の座標（プロット上に印を付けるため）。"""
    store = deps.get_store()
    meta = deps.require_sample(store, req.sample_id)
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    ev = np.asarray([e for e in req.events if 0 <= e < meta.n_events], dtype=np.int64)
    deps.require_channel(store, req.sample_id, req.x.channel)
    xs = _display_of(_spec_of(store, req.sample_id, req.x, comp_key),
                     np.asarray(store.column(req.sample_id, req.x.channel, comp_key))[ev])
    ys = None
    if req.y is not None:
        deps.require_channel(store, req.sample_id, req.y.channel)
        ys = _display_of(_spec_of(store, req.sample_id, req.y, comp_key),
                         np.asarray(store.column(req.sample_id, req.y.channel, comp_key))[ev])
    points = []
    for i, e in enumerate(ev):
        x = float(xs[i]) if np.isfinite(xs[i]) else None
        y = (float(ys[i]) if np.isfinite(ys[i]) else None) if ys is not None else None
        points.append({"event": int(e), "x": x, "y": y})
    return deps.jsonable({"sample_id": req.sample_id, "points": points})
