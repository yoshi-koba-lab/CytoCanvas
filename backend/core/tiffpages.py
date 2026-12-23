"""細胞画像の TIFF を読み書きする（BD CellView Image Extractor が書く形に足りるだけ）。

1つのファイルに、チャネルごとの float32 のページが入っている（PageName = チャネルの名前）。
この形なら自前で読む。圧縮などの知らない形のときだけ Pillow を使う。
"""

from __future__ import annotations

import io
import struct
import zlib
from dataclasses import dataclass
from typing import Sequence

import numpy as np


class CellViewError(ValueError):
    """画像の出所を読めない（形式違い・壊れている・見つからない）。"""


# ---------------------------------------------------------------------------
# TIFF（Image Extractor が書く形に足りるだけの読み手）
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class TiffPage:
    """1ページ = 1チャネル。``data`` はファイルの並びのまま ``(height, width)``。"""

    name: str
    data: np.ndarray
    x_resolution: float | None = None
    y_resolution: float | None = None


#: 1つの細胞の画像（全チャネル）は、大きくても数 MB。これを超えるものは作り物とみなす。
_MAX_BYTES = 64 << 20
_MAX_PAGES = 64


def _spend(room: int, width: int, height: int, itemsize: int = 4) -> int:
    """このページを読んだ後に残る枠。★読む前に呼ぶ（広げてからでは遅い）。"""
    room -= width * height * itemsize
    if room < 0:
        raise CellViewError(f"TIFF の画像が大きすぎる（{width}×{height}）")
    return room


class _NeedsPillow(Exception):
    """自前の読み手では読まない形（圧縮・タイル・多サンプル等）。Pillow に任せる。"""


_TYPE_SIZE = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8,
              11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8}

_TAG_WIDTH, _TAG_HEIGHT, _TAG_BITS, _TAG_COMPRESSION = 256, 257, 258, 259
_TAG_DESCRIPTION, _TAG_STRIP_OFFSETS, _TAG_SAMPLES = 270, 273, 277
_TAG_STRIP_COUNTS, _TAG_XRES, _TAG_YRES, _TAG_PLANAR = 279, 282, 283, 284
_TAG_PAGE_NAME, _TAG_PREDICTOR, _TAG_TILE_WIDTH, _TAG_SAMPLE_FORMAT = 285, 317, 322, 339


def _tag_values(buf: bytes, e: str, entry: tuple[int, int, int]) -> list[float]:
    typ, count, at = entry
    size = _TYPE_SIZE.get(typ, 1)
    if at + size * count > len(buf):
        raise CellViewError("TIFF のタグの値がファイルの外を指している")
    if typ in (5, 10):                      # RATIONAL / SRATIONAL
        code = "I" if typ == 5 else "i"
        raw = struct.unpack_from(f"{e}{2 * count}{code}", buf, at)
        return [raw[2 * i] / raw[2 * i + 1] if raw[2 * i + 1] else 0.0 for i in range(count)]
    code = {1: "B", 2: "B", 3: "H", 4: "I", 6: "b", 7: "B", 8: "h", 9: "i",
            11: "f", 12: "d", 13: "I", 16: "Q", 17: "q", 18: "Q"}.get(typ)
    if code is None:
        return []
    return list(struct.unpack_from(f"{e}{count}{code}", buf, at))


def _tag_text(buf: bytes, entry: tuple[int, int, int] | None) -> str:
    if entry is None or entry[0] != 2:
        return ""
    _typ, count, at = entry
    raw = buf[at: at + count].split(b"\x00", 1)[0]
    return raw.decode("utf-8", "replace").strip()


def _read_page(buf: bytes, e: str, tags: dict[int, tuple[int, int, int]],
               room: int) -> TiffPage:
    def first(tag: int, default: float | None = None) -> float | None:
        if tag not in tags:
            return default
        v = _tag_values(buf, e, tags[tag])
        return v[0] if v else default

    width = int(first(_TAG_WIDTH, 0) or 0)
    height = int(first(_TAG_HEIGHT, 0) or 0)
    if width <= 0 or height <= 0:
        raise CellViewError("TIFF のページに大きさが無い")
    if _TAG_TILE_WIDTH in tags:
        raise _NeedsPillow()
    if int(first(_TAG_SAMPLES, 1) or 1) != 1:
        raise _NeedsPillow()
    compression = int(first(_TAG_COMPRESSION, 1) or 1)
    predictor = int(first(_TAG_PREDICTOR, 1) or 1)
    if compression not in (1, 8, 32946) or predictor != 1:
        raise _NeedsPillow()
    bits = int(first(_TAG_BITS, 1) or 1)
    fmt = int(first(_TAG_SAMPLE_FORMAT, 1) or 1)
    kind = {(3, 32): "f4", (3, 64): "f8", (1, 8): "u1", (1, 16): "u2", (1, 32): "u4",
            (2, 8): "i1", (2, 16): "i2", (2, 32): "i4"}.get((fmt, bits))
    if kind is None:
        raise _NeedsPillow()
    if _TAG_STRIP_OFFSETS not in tags:
        raise CellViewError("TIFF のページにストリップが無い")
    offsets = [int(v) for v in _tag_values(buf, e, tags[_TAG_STRIP_OFFSETS])]
    counts = ([int(v) for v in _tag_values(buf, e, tags[_TAG_STRIP_COUNTS])]
              if _TAG_STRIP_COUNTS in tags else [])
    dt = np.dtype(kind).newbyteorder(e)
    _spend(room, width, height, dt.itemsize)
    need = width * height * dt.itemsize
    raw = bytearray()
    for i, off in enumerate(offsets):
        if len(raw) >= need:
            break
        n = counts[i] if i < len(counts) else need
        if off + n > len(buf):
            raise CellViewError("TIFF のストリップがファイルの外にある")
        chunk = buf[off: off + n]
        raw += (chunk if compression == 1
                else zlib.decompressobj().decompress(chunk, need - len(raw)))
    if len(raw) < need:
        raise CellViewError("TIFF のストリップがページの大きさに足りない")
    data = np.frombuffer(raw, dtype=dt, count=width * height).reshape(height, width)
    xres = first(_TAG_XRES)
    yres = first(_TAG_YRES)
    return TiffPage(
        name=_tag_text(buf, tags.get(_TAG_PAGE_NAME)) or _tag_text(buf, tags.get(_TAG_DESCRIPTION)),
        data=data.astype(np.float32),
        x_resolution=float(xres) if xres else None,
        y_resolution=float(yres) if yres else None,
    )


def _pillow_pages(buf: bytes) -> list[TiffPage]:
    try:
        from PIL import Image
    except ImportError as exc:                       # pragma: no cover
        raise CellViewError(f"この TIFF には Pillow が要る: {exc}")
    try:
        im = Image.open(io.BytesIO(buf))
    except Exception as exc:
        raise CellViewError(f"TIFF として開けない: {exc}")
    pages: list[TiffPage] = []
    room = _MAX_BYTES
    for i in range(min(int(getattr(im, "n_frames", 1)), _MAX_PAGES)):
        im.seek(i)
        room = _spend(room, *im.size)
        arr = np.asarray(im)
        if arr.ndim != 2:
            raise CellViewError("1ページ1チャネルの TIFF ではない（カラー画像など）")
        tags = getattr(im, "tag_v2", {}) or {}

        def res(tag: int) -> float | None:
            v = tags.get(tag)
            try:
                return float(v) if v else None
            except (TypeError, ValueError):
                return None

        pages.append(TiffPage(name=str(tags.get(_TAG_PAGE_NAME) or tags.get(_TAG_DESCRIPTION) or ""),
                              data=arr.astype(np.float32),
                              x_resolution=res(_TAG_XRES), y_resolution=res(_TAG_YRES)))
    return pages


def read_tiff_pages(buf: bytes) -> list[TiffPage]:
    """TIFF の全ページ（ファイルの並び順）。

    Image Extractor の書く形（非圧縮ストリップ・1ページ1チャネル・float32・どちらの
    バイト順も）は自前で読む。圧縮・タイル・BigTIFF などは Pillow に任せる。
    """
    if len(buf) < 8:
        raise CellViewError("TIFF ではない（短すぎる）")
    order = bytes(buf[:2])
    if order == b"II":
        e = "<"
    elif order == b"MM":
        e = ">"
    else:
        raise CellViewError("TIFF ではない（バイト順の印が無い）")
    magic = struct.unpack_from(f"{e}H", buf, 2)[0]
    if magic == 43:
        return _pillow_pages(buf)                    # BigTIFF
    if magic != 42:
        raise CellViewError("TIFF ではない（識別子が違う）")
    pages: list[TiffPage] = []
    offset = struct.unpack_from(f"{e}I", buf, 4)[0]
    seen: set[int] = set()
    room = _MAX_BYTES
    try:
        while offset and offset not in seen and len(pages) < _MAX_PAGES:
            seen.add(offset)
            if offset + 2 > len(buf):
                raise CellViewError("TIFF のディレクトリがファイルの外にある")
            n = struct.unpack_from(f"{e}H", buf, offset)[0]
            tags: dict[int, tuple[int, int, int]] = {}
            for i in range(n):
                at = offset + 2 + 12 * i
                if at + 12 > len(buf):
                    raise CellViewError("TIFF のディレクトリが途中で切れている")
                tag, typ, count = struct.unpack_from(f"{e}HHI", buf, at)
                size = _TYPE_SIZE.get(typ, 1) * count
                vat = at + 8 if size <= 4 else struct.unpack_from(f"{e}I", buf, at + 8)[0]
                tags[tag] = (typ, count, vat)
            pages.append(_read_page(buf, e, tags, room))
            room = _spend(room, *pages[-1].data.shape)
            nxt = offset + 2 + 12 * n
            offset = struct.unpack_from(f"{e}I", buf, nxt)[0] if nxt + 4 <= len(buf) else 0
    except _NeedsPillow:
        return _pillow_pages(buf)
    if not pages:
        raise CellViewError("TIFF に画像が無い")
    return pages


def write_tiff_pages(pages: Sequence[TiffPage], big_endian: bool = False) -> bytes:
    """非圧縮・1ストリップ・float32 の多ページ TIFF を書く（**テスト用**の見本作り）。"""
    e = ">" if big_endian else "<"
    out = bytearray(b"MM" if big_endian else b"II")
    out += struct.pack(f"{e}HI", 42, 8)
    for k, page in enumerate(pages):
        data = np.ascontiguousarray(np.asarray(page.data, dtype=np.dtype("f4").newbyteorder(e)))
        h, w = data.shape
        name = page.name.encode("utf-8") + b"\x00"
        entries: list[tuple[int, int, int, bytes | int]] = [
            (_TAG_WIDTH, 4, 1, w), (_TAG_HEIGHT, 4, 1, h), (_TAG_BITS, 3, 1, 32),
            (_TAG_COMPRESSION, 3, 1, 1), (262, 3, 1, 1), (_TAG_STRIP_OFFSETS, 4, 1, 0),
            (_TAG_SAMPLES, 3, 1, 1), (278, 4, 1, h), (_TAG_STRIP_COUNTS, 4, 1, data.nbytes),
            (_TAG_PLANAR, 3, 1, 1), (_TAG_PAGE_NAME, 2, len(name), name),
            (_TAG_SAMPLE_FORMAT, 3, 1, 3),
        ]
        if page.x_resolution:
            entries.append((_TAG_XRES, 5, 1, struct.pack(f"{e}II", int(round(page.x_resolution * 1000)), 1000)))
            entries.append((_TAG_YRES, 5, 1, struct.pack(f"{e}II", int(round((page.y_resolution or page.x_resolution) * 1000)), 1000)))
        entries.sort(key=lambda t: t[0])
        dir_at = len(out)
        extra_at = dir_at + 2 + 12 * len(entries) + 4
        extra = bytearray()
        values: list[bytes] = []
        strip_entry = -1
        for i, (tag, typ, count, value) in enumerate(entries):
            if isinstance(value, bytes):
                if len(value) <= 4:
                    values.append(value.ljust(4, b"\x00"))
                else:
                    values.append(struct.pack(f"{e}I", extra_at + len(extra)))
                    extra += value
                    if len(extra) % 2:
                        extra += b"\x00"
            elif typ == 3:
                values.append(struct.pack(f"{e}HH", value, 0))
            else:
                values.append(struct.pack(f"{e}I", value))
            if tag == _TAG_STRIP_OFFSETS:
                strip_entry = i
        data_at = extra_at + len(extra)
        values[strip_entry] = struct.pack(f"{e}I", data_at)
        next_at = data_at + data.nbytes if k + 1 < len(pages) else 0
        out += struct.pack(f"{e}H", len(entries))
        for (tag, typ, count, _v), raw in zip(entries, values):
            out += struct.pack(f"{e}HHI", tag, typ, count) + raw
        out += struct.pack(f"{e}I", next_at)
        out += extra
        out += data.tobytes()
    return bytes(out)
