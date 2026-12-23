"""テスト用の小さな合成 FCS。実データが無くても走るテストはこれを使う。"""

from __future__ import annotations

from pathlib import Path

import numpy as np

CHANNELS = ["FSC-A", "SSC-A", "APC-A", "PE-A"]


def fcs_bytes(columns: dict[str, np.ndarray]) -> bytes:
    """チャネル名 → 値。"""
    from api.fcswrite import write_fcs

    data = np.column_stack(list(columns.values())).astype(np.float32)
    return write_fcs(data, [{"name": c, "pnr": 262144} for c in columns])


def synth_bytes(seed: int, n: int = 2_000, channels: list[str] | None = None) -> bytes:
    names = channels or CHANNELS
    rng = np.random.default_rng(seed)
    cols = [rng.normal(80_000, 15_000, n), rng.normal(55_000, 12_000, n)]
    for i in range(len(names) - 2):
        cols.append(np.concatenate([rng.normal(200, 400, n // 2),
                                    10 ** rng.normal(3.6 + 0.1 * i, 0.25, n - n // 2)]))
    return fcs_bytes(dict(zip(names, cols)))


def synth_file(path: Path, seed: int, **kw) -> Path:
    path.write_bytes(synth_bytes(seed, **kw))
    return path
