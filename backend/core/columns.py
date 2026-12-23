"""core/columns.py -- イベントの表を列ごとに持つ。

(N, PAR) の行列をまるごとメモリに置かず、使う列だけを float32 の連続メモリで持つ。
BD FACSDiscover S8 / A8 は1イベント 430 列あまりで、1本が 2 GB を超える。画面で使うのは
そのうち数十列なので、残りは必要になったときにファイルから読む。
"""

from __future__ import annotations

import threading
from collections import OrderedDict
from typing import Callable, Iterable, Sequence

import numpy as np

#: あとから読んだ列を、表1つあたりここまで残す（古い順に捨てる）。
EXTRA_BYTES = 1 << 30
_BLOCK_COLUMNS = 64


class ColumnTable:
    """列ごとの表。``table[:, j]`` / ``table[a:b, [j, …]]`` で ndarray のように読める。"""

    dtype = np.dtype(np.float32)
    ndim = 2

    def __init__(self, n: int, par: int,
                 load: Callable[[Sequence[int]], np.ndarray],
                 keep: Iterable[int] | None = None,
                 extra_bytes: int = EXTRA_BYTES) -> None:
        """``load(js)`` は (N, len(js)) の float32（Fortran order）を返す。

        ``keep`` の列は最初に読んで、ずっと持つ。None なら全部。
        """
        self.shape = (int(n), int(par))
        self._load = load
        self._lock = threading.RLock()
        self._cols: dict[int, np.ndarray] = {}
        self._extra: "OrderedDict[int, None]" = OrderedDict()
        self._extra_bytes = int(extra_bytes)
        js = list(range(par)) if keep is None else sorted({int(j) for j in keep})
        self._put(js, self._load(js) if js else np.empty((n, 0), np.float32))

    def _put(self, js: Sequence[int], block: np.ndarray) -> None:
        block = np.asarray(block, dtype=np.float32, order="F")
        if block.shape != (self.shape[0], len(js)):
            raise ValueError(f"列の形が違う: {block.shape} != {(self.shape[0], len(js))}")
        block.flags.writeable = False
        for t, j in enumerate(js):
            self._cols[j] = block[:, t]

    # ---- 読み出し --------------------------------------------------------
    def ensure(self, js: Iterable[int]) -> None:
        """その列をまとめて読んでおく（1列ずつ読むとファイルを何度も舐める）。"""
        with self._lock:
            want = [int(j) for j in js]
            missing = sorted({j for j in want if j not in self._cols})
            for j in want:
                if j in self._extra:
                    self._extra.move_to_end(j)
            if not missing:
                return
            self._put(missing, self._load(missing))
            for j in missing:
                # ★1列ずつ捨てられるように、まとめて読んだ塊から切り離しておく
                if len(missing) > 1:
                    c = self._cols[j].copy()
                    c.flags.writeable = False
                    self._cols[j] = c
                self._extra[j] = None
            budget = max(self._extra_bytes, len(want) * self.shape[0] * 4)
            while len(self._extra) * self.shape[0] * 4 > budget:
                old, _ = self._extra.popitem(last=False)
                self._cols.pop(old, None)

    def col(self, j: int) -> np.ndarray:
        """1列（連続メモリ・読み取り専用）。"""
        j = int(j)
        got = self._cols.get(j)
        if got is None:
            with self._lock:
                self.ensure([j])
                got = self._cols[j]
        elif j in self._extra:
            with self._lock:
                if j in self._extra:
                    self._extra.move_to_end(j)
        return got

    def block(self, js: Sequence[int], rows: slice | np.ndarray | None = None) -> np.ndarray:
        """複数の列を (行, len(js)) の float32（Fortran order）で。"""
        js = [int(j) for j in js]
        n = self.shape[0] if rows is None else np.empty(self.shape[0], np.bool_)[rows].shape[0]
        out = np.empty((n, len(js)), dtype=np.float32, order="F")
        for a in range(0, len(js), _BLOCK_COLUMNS):     # 何百列でも、一度に持つのは少しだけ
            part = js[a:a + _BLOCK_COLUMNS]
            self.ensure(part)
            for t, j in enumerate(part, a):
                c = self.col(j)
                out[:, t] = c if rows is None else c[rows]
        return out

    def __getitem__(self, key):
        if isinstance(key, tuple) and len(key) == 2:
            rows, cols = key
            if isinstance(cols, (int, np.integer)):
                c = self.col(int(cols) % self.shape[1])
                return c if isinstance(rows, slice) and rows == slice(None) else c[rows]
            if isinstance(cols, slice):
                cols = range(*cols.indices(self.shape[1]))
            all_rows = isinstance(rows, slice) and rows == slice(None)
            return self.block([int(j) for j in cols], None if all_rows else rows)
        return self.block(range(self.shape[1]), key)

    def __array__(self, dtype=None, copy=None) -> np.ndarray:
        out = self.block(range(self.shape[1]))
        return out if dtype is None else out.astype(dtype)

    def __len__(self) -> int:
        return self.shape[0]

    # ---- 状態 ------------------------------------------------------------
    @property
    def loaded(self) -> list[int]:
        return sorted(self._cols)

    @property
    def nbytes(self) -> int:
        """いまメモリに載っている分。"""
        return len(self._cols) * self.shape[0] * 4


class OverlayTable(ColumnTable):
    """別の表の一部の列だけを差し替えた表（補正した蛍光の列 + 残りは元のまま）。"""

    def __init__(self, base: ColumnTable, js: Sequence[int], block: np.ndarray) -> None:
        self.shape = base.shape
        self._base = base
        self._lock = threading.RLock()
        self._cols = {}
        self._extra = OrderedDict()
        self._put([int(j) for j in js], block)

    def ensure(self, js: Iterable[int]) -> None:
        self._base.ensure([j for j in js if int(j) not in self._cols])

    def col(self, j: int) -> np.ndarray:
        got = self._cols.get(int(j))
        return got if got is not None else self._base.col(j)


class ExtendedTable(OverlayTable):
    """元の表のうしろに、ファイルには無い列（計算で作った値）を足した表。"""

    def __init__(self, base: ColumnTable, block: np.ndarray) -> None:
        par = base.shape[1]
        super().__init__(base, range(par, par + block.shape[1]), block)
        self.base = base
        self.shape = (base.shape[0], par + block.shape[1])

    @property
    def loaded(self) -> list[int]:
        return self.base.loaded + sorted(self._cols)

    @property
    def nbytes(self) -> int:
        return self.base.nbytes + super().nbytes


__all__ = ["ColumnTable", "ExtendedTable", "OverlayTable", "EXTRA_BYTES"]
