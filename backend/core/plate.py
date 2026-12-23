"""インデックスソートの記録（どの細胞を、どのウェルに分けたか）を読む。

書き方は装置で違う。どれも、分けた細胞のイベントそのものに対応が付いている。

- BD FACSDiva（Aria など）: キーワード ``INDEX SORTING LOCATIONS_1, _2, …`` に
  ``行,列;行,列;…``（0 始まり）が、イベントの順に並ぶ。
- BD FACSChorus（FACSDiscover S8 / A8）と Symphony S6: 列 ``Row`` ``Column``
  （1 始まり。分けていない細胞は 0 か -1）。S8 は ``Sorted`` の列もある。
- MoFlo Astrios: 列 ``Sort Classifier`` の 21〜26 ビット目が列、27〜32 ビット目が行（1 始まり）。
"""

from __future__ import annotations

import re
from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass

import numpy as np

#: ウェルの並び（行 × 列）。記録に大きさが無いとき、入るいちばん小さいものにする。
FORMATS = ((2, 3), (3, 4), (4, 6), (6, 8), (8, 12), (16, 24), (32, 48))
_PLACES = re.compile(r"^INDEX SORTING LOCATIONS_(\d+)$", re.I)
_SIZE = "INDEX SORTING DEVICE_DIMENSION"


@dataclass(frozen=True)
class Plate:
    rows: int
    cols: int
    #: イベントごとの、ウェルの番号（行 × 列の数 + 列。分けていない細胞は -1）
    well: np.ndarray

    def names(self, events: np.ndarray | None = None) -> list[str]:
        """細胞ごとのウェルの名前（``A1``。分けていない細胞は空）。"""
        table = [row_name(r) + str(c + 1) for r in range(self.rows) for c in range(self.cols)] + [""]
        return [table[w] for w in (self.well if events is None else self.well[events])]


def read(keywords: Mapping[str, str], names: Collection[str], n_events: int,
         column: Callable[[str], np.ndarray]) -> Plate | None:
    """ウェルの記録があれば返す。``column`` は、記録されたままの1列を返す関数。"""
    size = None
    places = sorted((int(m[1]), v) for k, v in keywords.items() if (m := _PLACES.match(k.strip())))
    if places:
        at = [p.split(",") for _, v in places for p in v.split(";") if p.strip()]
        try:
            row, col = np.array(at, dtype=np.int64).T
        except ValueError:
            return None
        if len(row) != n_events:                           # どの細胞のことか、決められない
            return None
        got = re.findall(r"\d+", keywords.get(_SIZE, ""))
        size = (int(got[0]), int(got[1])) if len(got) == 2 else None
    elif {"Row", "Column"} <= set(names):
        row, col = (_whole(column(c)) - 1 for c in ("Row", "Column"))
        if "Sorted" in names:
            row = np.where(column("Sorted") > 0, row, -1)
    elif "Sort Classifier" in names:
        bits = _whole(column("Sort Classifier"))
        row, col = (bits >> 26 & 63) - 1, (bits >> 20 & 63) - 1
    else:
        return None

    ok = (row >= 0) & (col >= 0)
    used = np.unique(np.column_stack([row[ok], col[ok]]), axis=0)
    if len(used) < 2:                                      # チューブに分けただけ
        return None
    top = used.max(axis=0) + 1
    if size is None or (np.asarray(size) < top).any():
        size = next((f for f in FORMATS if (np.asarray(f) >= top).all()), None)
        if size is None:
            return None
    return Plate(*size, np.where(ok, row * size[1] + col, -1).astype(np.int32))


def row_name(row: int) -> str:
    """A, B, …, Z, AA, AB, …（1536 ウェルは AF まで）。"""
    return ("" if row < 26 else chr(64 + row // 26)) + chr(65 + row % 26)


def _whole(v: np.ndarray) -> np.ndarray:
    v = np.asarray(v, dtype=np.float64)
    return np.where(np.isfinite(v), v, 0).astype(np.int64)
