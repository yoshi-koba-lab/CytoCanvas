"""core/fcsfile.py -- FCS をファイルに置いたまま、見出しと必要な列だけを読む。

``core.fcs.parse_fcs`` は全データを float64 で展開するので、2 GB のファイルで
9 GB 使う。こちらは見出しだけを先に読み、列は float32 で必要な分だけ取り出す。
値は ``parse_fcs`` の結果を float32 にしたものと同じ（tests/test_fcsfile.py）。
"""

from __future__ import annotations

import hashlib
import os
import threading
import zipfile
from concurrent.futures import ThreadPoolExecutor
from typing import Sequence

import numpy as np

from . import fcs
from .hostile import read_member

#: 一度に読む量。小さくしすぎると読み込みの呼び出しが増え、大きいとメモリを食う。
_CHUNK_BYTES = 16 << 20
_WORKERS = max(1, min(8, (os.cpu_count() or 2)))


class SourceChanged(OSError):
    """開いた後に、元のファイルが無くなったか書き換わった。"""


class ByteSource:
    """FCS のバイト列の在り処。ファイル（またはその中の一部）か、メモリ上のバイト列。"""

    def __init__(self, path: str | None = None, buf: bytes | None = None,
                 start: int = 0, size: int | None = None) -> None:
        if (path is None) == (buf is None):
            raise ValueError("path か buf のどちらか一方を渡す")
        self.path = os.path.abspath(os.fspath(path)) if path is not None else None
        self._buf = memoryview(buf) if buf is not None else None
        self.start = int(start)
        if self.path is not None:
            st = os.stat(self.path)
            self._stamp = (st.st_size, st.st_mtime_ns)
            total = st.st_size
        else:
            self._stamp = None
            total = len(self._buf)
        self.size = int(size if size is not None else total - self.start)
        self._local = threading.local()

    # ---- 作り方 ----------------------------------------------------------
    @classmethod
    def of(cls, src) -> "ByteSource":
        if isinstance(src, ByteSource):
            return src
        if isinstance(src, (bytes, bytearray, memoryview)):
            return cls(buf=bytes(src))
        if hasattr(src, "read"):
            return cls(buf=src.read())
        return cls(path=src)

    @classmethod
    def in_zip(cls, path: str, member: str) -> "ByteSource":
        """ZIP の中の1本。無圧縮で入っていれば、取り出さずにその場所を直接読む。"""
        with zipfile.ZipFile(path) as z:
            info = z.getinfo(member)
            if info.compress_type != zipfile.ZIP_STORED:
                return cls(buf=read_member(z, info))
        with open(path, "rb") as fh:
            fh.seek(info.header_offset)
            head = fh.read(30)
            if head[:4] != b"PK\x03\x04":
                raise zipfile.BadZipFile(f"{member} の位置が壊れている")
            skip = int.from_bytes(head[26:28], "little") + int.from_bytes(head[28:30], "little")
        return cls(path=path, start=info.header_offset + 30 + skip, size=info.file_size)

    # ---- 読み出し --------------------------------------------------------
    def read(self, a: int, b: int) -> bytes:
        """[a, b) のバイト列（終わりを越えた分は無い）。"""
        a, b = max(0, int(a)), min(int(b), self.size)
        if b <= a:
            return b""
        if self._buf is not None:
            return bytes(self._buf[self.start + a:self.start + b])
        with open(self.path, "rb") as fh:
            fh.seek(self.start + a)
            return fh.read(b - a)

    def check(self) -> None:
        """開いたときと同じファイルか（後から列を読む前に確かめる）。"""
        if self.path is None:
            return
        try:
            st = os.stat(self.path)
        except OSError as exc:
            raise SourceChanged(
                f"元のファイルが見つからないので読めません: {self.path}") from exc
        if (st.st_size, st.st_mtime_ns) != self._stamp:
            raise SourceChanged(f"開いた後に元のファイルが書き換わっています: {self.path}")

    def digest(self, algorithm: str, a: int = 0, b: int | None = None) -> str:
        h = hashlib.new(algorithm)
        b = self.size if b is None else min(int(b), self.size)
        if self._buf is not None:
            h.update(self._buf[self.start + a:self.start + b])
            return h.hexdigest()
        with open(self.path, "rb") as fh:
            fh.seek(self.start + a)
            left = b - a
            view = memoryview(bytearray(min(_CHUNK_BYTES, max(left, 1))))
            while left > 0:
                got = fh.readinto(view[:min(len(view), left)])
                if not got:
                    break
                h.update(view[:got])
                left -= got
        return h.hexdigest()


class FCSFile:
    """1データセット分の FCS。見出しは読み済み、列は :meth:`read` で取り出す。"""

    def __init__(self, src, base: int = 0) -> None:
        self.source = ByteSource.of(src)
        #: ファイルの中で何番目のデータセットか（0 始まり）と、その総数
        self.index, self.count = 0, 1
        self.ds = fcs.parse_head(self.source.read, self.source.size, base)
        self.ds.source_path = self.source.path
        ds = self.ds
        self.par = len(ds.channels)
        self._begin, end = ds.data_range
        nbytes = max(0, end - self._begin)
        text = ds.text
        kind = text.get("$DATATYPE", "F").strip().upper()
        end_ch = "<" if fcs._byteord_is_little(text.get("$BYTEORD", "1,2,3,4")) else ">"
        bits = [int(c["B"]) for c in ds.channels]
        self.dt: np.dtype | None = None
        if kind == "F":
            self.dt = np.dtype(end_ch + "f4")
        elif kind == "D":
            self.dt = np.dtype(end_ch + "f8")
        elif kind == "I" and len(set(bits)) == 1 and bits[0] in (8, 16, 32, 64):
            self.dt = np.dtype(f"{end_ch}u{bits[0] // 8}")
        self._decoded: np.ndarray | None = None
        if self.dt is None:
            # 列の幅がばらばらな整数・ASCII。まとめてほどく（古い形式で、ファイルは小さい）
            self._decoded = fcs._apply_log_scale(
                fcs._decode_data(self.source.read(*ds.data_range), text, self.par,
                                 self._tot(), ds.warnings), ds.channels)
            self.n = int(self._decoded.shape[0])
            self.row = 0
        else:
            self.row = self.par * self.dt.itemsize
            self.n = nbytes // self.row if self.row else 0
            tot = self._tot()
            if tot and self.n != tot:
                ds.warnings.append("$TOT=%d だが、読み出せるイベントは %d 件" % (tot, self.n))
            elif nbytes % self.row:
                ds.warnings.append("DATA の長さ %d が、1イベントの長さ %d で割り切れない"
                                   % (nbytes, self.row))
        #: 整数のまま float に入っていたので読み直した列（S8 / A8 の WaveformPresent）
        self.fixed: set[int] = set()
        self._int_cols = self._integer_columns(kind)

    def _tot(self) -> int:
        try:
            return int(float(self.ds.text.get("$TOT", 0)))
        except ValueError:
            return 0

    def _integer_columns(self, kind: str) -> set[int]:
        """FCS 3.2 の $PnDATATYPE=I（float のファイルに混じる整数の列）。"""
        if kind not in ("F", "D") or self.dt is None:
            return set()
        out = set()
        for j, c in enumerate(self.ds.channels):
            t = str(self.ds.text.get("$P%dDATATYPE" % (j + 1), "")).strip().upper()
            if t != "I":
                continue
            if int(c["B"]) != self.dt.itemsize * 8:
                self.ds.warnings.append(
                    "$P%dDATATYPE=I だが $P%dB=%d（列の幅 %d と違う）。読み直さない"
                    % (j + 1, j + 1, c["B"], self.dt.itemsize * 8))
                continue
            out.add(j)
        return out

    # ---- 値 --------------------------------------------------------------
    def _special(self, j: int) -> bool:
        """そのまま float32 にできない列か（対数・ビットの切り出し・整数の混在）。"""
        c = self.ds.channels[j]
        return j in self._int_cols or c["E"][0] > 0 or self._mask_bits(j) is not None

    def _mask_bits(self, j: int) -> int | None:
        """$PnR から決まる有効ビット数（FCS3.x。幅より短いときだけ）。"""
        if self.dt is None or self.dt.kind != "u":
            return None
        r = self.ds.channels[j]["R"]
        if r is None or r <= 0:
            return None
        need = int(np.ceil(np.log2(r))) if r > 1 else 1
        return need if need < self.dt.itemsize * 8 else None

    def _convert(self, col: np.ndarray, j: int) -> np.ndarray:
        if j in self._int_cols:
            udt = np.dtype(self.dt.str.replace("f", "u"))
            v = np.ascontiguousarray(col).view(udt).astype(np.float64)
        else:
            v = col.astype(np.float64)
            need = self._mask_bits(j)
            if need is not None:
                v = np.bitwise_and(v.astype(np.uint64), np.uint64((1 << need) - 1)).astype(np.float64)
        f1, f2 = self.ds.channels[j]["E"]
        if f1 > 0:
            r = self.ds.channels[j]["R"] or 1.0
            v = (10.0 ** (f1 * v / r)) * (f2 if f2 != 0 else 1.0)
        return v

    def _fill(self, out: np.ndarray, js: Sequence[int], a: int, b: int) -> None:
        """[a, b) 行の js 列を out[a:b] に書く。"""
        plain = [(t, j) for t, j in enumerate(js) if not self._special(j)]
        special = [(t, j) for t, j in enumerate(js) if self._special(j)]
        buf = self.source.read(self._begin + a * self.row, self._begin + b * self.row)
        rows = np.frombuffer(buf, dtype=self.dt).reshape(b - a, self.par)
        step = max(256, (1 << 20) // max(self.row, 1))      # 行を小分けにしてキャッシュに乗せる
        pj = np.array([j for _, j in plain], dtype=np.intp)
        whole = len(pj) == self.par
        for x in range(0, b - a, step):
            y = min(x + step, b - a)
            part = rows[x:y]
            if len(pj):
                got = part if whole else part[:, pj]
                got = got.astype(np.float32, copy=False)
                for k, (t, _) in enumerate(plain):
                    out[a + x:a + y, t] = got[:, k]
            for t, j in special:
                out[a + x:a + y, t] = self._convert(part[:, j], j)

    def read(self, js: Sequence[int]) -> np.ndarray:
        """js の列を (N, len(js)) の float32（Fortran order）で。"""
        js = [int(j) for j in js]
        if self._decoded is not None:
            out = np.asarray(self._decoded[:, js], dtype=np.float32, order="F")
        else:
            self.source.check()
            out = np.empty((self.n, len(js)), dtype=np.float32, order="F")
            size = max(1, _CHUNK_BYTES // max(self.row, 1))
            spans = [(a, min(a + size, self.n)) for a in range(0, self.n, size)]
            if len(spans) <= 1:
                for a, b in spans:
                    self._fill(out, js, a, b)
            else:
                with ThreadPoolExecutor(max_workers=_WORKERS) as pool:
                    list(pool.map(lambda s: self._fill(out, js, *s), spans))
        for t, j in enumerate(js):
            if fix_integer_bits(out[:, t]):
                self.fixed.add(j)
        return out

    def sample(self, n: int = 16384, pieces: int = 16) -> np.ndarray:
        """全列の見本（ファイル全体から均等に取った行）。既定の軸を決めるのに使う。"""
        if self._decoded is not None:
            idx = np.linspace(0, max(self.n - 1, 0), min(n, self.n)).astype(np.int64)
            return np.asarray(self._decoded[idx], dtype=np.float32)
        if self.n <= n:
            return self.read(range(self.par))
        size = max(1, n // pieces)
        out = np.empty((size * pieces, self.par), dtype=np.float32, order="F")
        js = list(range(self.par))
        for k in range(pieces):
            a = round(k * (self.n - size) / max(pieces - 1, 1))
            tmp = np.empty((size, self.par), dtype=np.float32, order="F")
            buf = self.source.read(self._begin + a * self.row, self._begin + (a + size) * self.row)
            rows = np.frombuffer(buf, dtype=self.dt).reshape(size, self.par)
            for j in js:
                tmp[:, j] = self._convert(rows[:, j], j) if self._special(j) else rows[:, j]
            out[k * size:(k + 1) * size] = tmp
        for j in js:
            fix_integer_bits(out[:, j])
        return out

    # ---- 同一性 ----------------------------------------------------------
    def data_md5(self) -> str:
        """DATA セグメントの生バイトの MD5（二重エクスポートの検出用）。"""
        return self.source.digest("md5", *self.ds.data_range)

    def file_sha256(self) -> str:
        return self.source.digest("sha256")


def fix_integer_bits(col: np.ndarray) -> bool:
    """**整数のビットのまま float32 に入っている列**を、その場で値に直す。

    ★BD FACSChorus（S8 / A8）の FCS は $DATATYPE=F なのに、WaveformPresent を
      整数の 1 のビットで書く。float として読むと 1.4e-45（最小の非正規化数）に
      なり、0/1 のつもりの列が全部 0 に見える（公開データ Zenodo 15726118 で確認）。
    ★判定は「0 以外の値が全部 float32 の非正規化数で、uint32 として見ると
      2^24 以下の正の整数」。実測の値が非正規化数だけで埋まることは無いので、
      ふつうの列を誤って直すことはない。
    """
    if col.dtype != np.float32 or not col.size:
        return False
    tiny = np.finfo(np.float32).tiny
    head = col[:4096]
    if (np.abs(head) >= tiny).any() or not (np.abs(col) < tiny).all():
        return False
    bits = np.ascontiguousarray(col).view(np.uint32)
    nz = bits[bits != 0]
    nz = nz[nz != 0x80000000]           # -0.0
    if not nz.size or nz.max() > (1 << 24):
        return False
    col[:] = np.where(bits == 0x80000000, 0, bits).astype(np.float32)
    return True


def datasets(src, limit: int = 256) -> list[FCSFile]:
    """ファイルに入っているデータセットを全部（$NEXTDATA を辿る）。

    ★Beckman Coulter の .LMD は、**同じイベント**を FCS2.0（粗い）と FCS3.0（細かい）で
      2回書く。別のサンプルとして開くと二重になるので、細かい方だけを返す。
    """
    source = ByteSource.of(src)
    out: list[FCSFile] = []
    base = 0
    seen: set[int] = set()
    while base not in seen and len(out) < limit:
        seen.add(base)
        f = FCSFile(source, base)
        out.append(f)
        if f.ds.nextdata <= 0:
            break
        nxt = fcs.next_base(source.read, source.size, base, f.ds)
        if nxt is None:
            break
        base = nxt
    if len(out) == 2:
        a, b = out
        if a.n == b.n and a.ds.version == "FCS2.0" and b.ds.version > a.ds.version:
            b.ds.warnings.append("同じイベントが2通りの細かさで入っていたので、細かい方を読んだ")
            b.index = 1
            return [b]
    for k, f in enumerate(out):
        f.index, f.count = k, len(out)
    return out


__all__ = ["ByteSource", "FCSFile", "SourceChanged", "datasets", "fix_integer_bits"]
