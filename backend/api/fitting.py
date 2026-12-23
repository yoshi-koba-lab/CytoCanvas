"""細胞周期・分裂回数の当てはめを、開いているサンプルの集団に使う。図と統計の表で共通。

答えは細胞の値だけで決まる。軸を動かした描き直しや、図と表の両方で要るので、覚えておく。
"""

from __future__ import annotations

from collections import OrderedDict
from hashlib import blake2b
from threading import Lock
from typing import Any

import numpy as np

from core import fits
from . import deps
from .models import FitModel

#: 覚えておく数
KEPT = 512

_known: OrderedDict[tuple, fits.Fit | str] = OrderedDict()
_lock = Lock()


def _fit(x: np.ndarray, kind: str, at: float | None) -> fits.Fit:
    key = (kind, at, blake2b(x.tobytes(), digest_size=16).digest())
    with _lock:
        got = _known.get(key)
        if got is not None:
            _known.move_to_end(key)
    if got is None:
        try:
            got = (fits.cell_cycle if kind == "cycle" else fits.divisions)(x, at)
        except fits.FitError as e:
            got = str(e)
        with _lock:
            _known[key] = got
            while len(_known) > KEPT:
                _known.popitem(last=False)
    if isinstance(got, str):
        raise fits.FitError(got)
    return got


def fitted(store: deps.EventStore, state: deps.SessionState, sample_ids: list[str], gate_id: str | None,
           channel: str, comp_key: str, model: FitModel) -> fits.Fit:
    """集団への当てはめ。何本かのサンプルなら、細胞をまとめる。できなければ :class:`fits.FitError`。"""

    def cells(sid: str) -> np.ndarray:
        deps.require_channel(store, sid, channel)
        mask = deps.mask_for(store, state, sid, gate_id, comp_key)
        col = store.column(sid, channel, comp_key)
        return col if mask is None else col[mask]

    at = model.at
    if at is None and model.like:
        if not store.has(model.like):
            raise fits.FitError("位置を決めるサンプルが開かれていません")
        try:
            at = _fit(cells(model.like), model.kind, None).at
        except deps.ApiError as e:
            if e.status_code != 400:
                raise
            raise fits.FitError(f"位置を決めるサンプル：{e.detail['message']}") from e
        except fits.FitError as e:
            raise fits.FitError(f"位置を決めるサンプル：{e}") from e
    return _fit(np.concatenate([cells(sid) for sid in dict.fromkeys(sample_ids)]), model.kind, at)


def curves(fit: fits.Fit, edges: np.ndarray) -> list[dict[str, Any]]:
    """集団ごとの細胞の数と、図のマスごとの数（モデル）。"""
    return [{"id": k, "n": fit.parts[k], "counts": np.round(np.diff(v), 3).tolist()}
            for k, v in fit.below(edges).items()]
