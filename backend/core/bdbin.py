"""BD FACSuite の ``ExperimentMethodDocument``（独自のバイナリ）を読むための、いちばん下の部品。

- kind=1 の payload に型名が付くかどうかは「大きさがぴったり合うか」で決める。
- 4バイトのハッシュが付くのは kind=1 だけ。
- payload は4バイト境界まで詰め物がある。size をそのまま中身の長さにしない。
- ファイルの後ろ半分は Undo / Redo の履歴 → :func:`model_region_end` で切る。
"""

from __future__ import annotations

import re
import struct
from typing import Any

MAGIC: bytes = b"BDISMETHDOC"

# フィールドの kind コード
KIND_OBJECT = 1
KIND_BOOL = 3
KIND_INT32 = 9
KIND_UINT32 = 10
KIND_FLOAT32 = 13
KIND_FLOAT64 = 14
KIND_STRING = 18

FIXED_KIND_SIZE: dict[int, int] = {
    KIND_BOOL: 1,
    KIND_INT32: 4,
    KIND_UINT32: 4,
    KIND_FLOAT32: 4,
    KIND_FLOAT64: 8,
}
TYPENAME_RE = re.compile(rb"[A-Za-z][A-Za-z0-9_.]{1,63}")
HISTORY_TYPE_RE = re.compile(rb"(?:Command|Action)(?:_aem)?_v[0-9]{1,3}")
IDENT_RE = re.compile(rb"^[A-Za-z_][A-Za-z0-9_.]*$")


# --------------------------------------------------------------------------
# 低レベル読み出し
# --------------------------------------------------------------------------
def u16(buf: bytes, off: int) -> int:
    return struct.unpack_from("<H", buf, off)[0]


def u32(buf: bytes, off: int) -> int:
    return struct.unpack_from("<I", buf, off)[0]


def i32(buf: bytes, off: int) -> int:
    return struct.unpack_from("<i", buf, off)[0]


def f32(buf: bytes, off: int) -> float:
    return struct.unpack_from("<f", buf, off)[0]


def f64(buf: bytes, off: int) -> float:
    return struct.unpack_from("<d", buf, off)[0]


def read_string(buf: bytes, off: int, limit: int | None = None,
                 max_len: int = 4096) -> tuple[str, int] | None:
    """``uint32 len + ASCII`` を読む。読めなければ ``None``。

    返り値は ``(文字列, 次のオフセット)``。NUL 終端は無い。
    """
    hi = len(buf) if limit is None else limit
    if off < 0 or off + 4 > hi:
        return None
    n = u32(buf, off)
    if n > max_len or off + 4 + n > hi:
        return None
    raw = buf[off + 4:off + 4 + n]
    try:
        s = raw.decode("ascii")
    except UnicodeDecodeError:
        try:
            s = raw.decode("utf-8")
        except UnicodeDecodeError:
            return None
    return s, off + 4 + n


def read_printable_string(buf: bytes, off: int, limit: int | None = None,
                           min_len: int = 1, max_len: int = 4096
                           ) -> tuple[str, int] | None:
    """印字可能文字だけからなる長さ前置文字列を読む（の偽陽性よけ）。"""
    got = read_string(buf, off, limit, max_len)
    if got is None:
        return None
    s, nxt = got
    if len(s) < min_len:
        return None
    if any(ord(c) < 32 or ord(c) == 127 for c in s):
        return None
    return s, nxt


def object_extent(buf: bytes, off: int, limit: int) -> tuple[int, int, int] | None:
    """``uint32 size | payload[size] | uint32 hash`` を読む。

    返り値 ``(payload_start, payload_end, next_off)``。
    """
    if off < 0 or off + 8 > limit:
        return None
    size = u32(buf, off)
    if size < 4 or off + 8 + size > limit:
        return None
    return off + 4, off + 4 + size, off + 8 + size


def payload_body(buf: bytes, p0: int, p1: int,
                  type_name: str | None) -> tuple[int, int, str | None]:
    """Object payload の先頭を解いて ``(type_code, body_off, 見つけた型名)`` を返す。

    ``payload := uint32 typeCode | [初出時のみ uint32 typeNameLen + typeName] | 値 | pad(4)``
    型名の有無は「後続が期待どおりに読めるか」で判定する。
    ここでは *型名らしき文字列が実際に置かれているか* だけを見て、
    最終的な整合はサイズ検算を行う呼び出し側に任せる。
    """
    code = u32(buf, p0)
    body = p0 + 4
    if body + 4 <= p1:
        n = u32(buf, body)
        if 2 <= n <= 64 and body + 4 + n <= p1:
            cand = buf[body + 4:body + 4 + n]
            if IDENT_RE.match(cand):
                name = cand.decode("ascii")
                if type_name is None or name == type_name:
                    return code, body + 4 + n, name
    return code, body, None


def read_field_list(buf: bytes, off: int, limit: int | None = None,
                     max_fields: int = 4096
                     ) -> list[tuple[str, int, Any, int]]:
    """:func:`_read_fields` と同じ走査を行い ``(name, kind, value, next_off)`` を返す。"""
    hi = len(buf) if limit is None else limit
    out: list[tuple[str, int, Any, int]] = []
    cur = off
    while len(out) < max_fields:
        got = read_printable_string(buf, cur, hi, min_len=2, max_len=128)
        if got is None:
            break
        name, p = got
        if not IDENT_RE.match(name.encode("ascii", "replace")):
            break
        if p + 4 > hi:
            break
        kind = u32(buf, p)
        p += 4
        value: Any
        if kind in FIXED_KIND_SIZE:
            n = FIXED_KIND_SIZE[kind]
            if p + n > hi:
                break
            if kind == KIND_BOOL:
                value = buf[p] != 0
            elif kind == KIND_INT32:
                value = i32(buf, p)
            elif kind == KIND_UINT32:
                value = u32(buf, p)
            elif kind == KIND_FLOAT32:
                value = f32(buf, p)
            else:
                value = f64(buf, p)
            p += n
        elif kind == KIND_STRING:
            got_s = read_string(buf, p, hi)
            if got_s is None:
                break
            value, p = got_s
        elif kind == KIND_OBJECT:
            ext = object_extent(buf, p, hi)
            if ext is None:
                break
            p0, p1, nxt = ext
            value = (p0, p1)
            p = nxt
        else:
            break
        out.append((name, kind, value, p))
        cur = p
    return out


# --------------------------------------------------------------------------
# 型名テーブル
# --------------------------------------------------------------------------
def typename_table(buf: bytes, limit: int) -> dict[str, tuple[int, int]]:
    """型名 → ``(typeCode, 型名文字列のオフセット)``。

    型名は初出時のみ書かれるので、これは「その型が最初に現れた場所」の表。
    レコードを数える用途には使えない。typeCode を引くためだけに使う。
    """
    table: dict[str, tuple[int, int]] = {}
    for m in TYPENAME_RE.finditer(buf, 0, limit):
        s, e = m.start(), m.end()
        if s < 12:
            continue
        n = e - s
        if u32(buf, s - 4) != n:
            continue
        code = u32(buf, s - 8)
        if not (0 < code < 4096):
            continue
        name = m.group().decode("ascii")
        if name not in table:
            table[name] = (code, s)
    return table


def find_type(table: dict[str, tuple[int, int]], pattern: str
               ) -> tuple[str, int, int] | None:
    """``^<pattern>(_aem)?_v\\d+$`` に一致する型名を1つ返す。"""
    rx = re.compile(r"^" + pattern + r"(?:_aem)?_v[0-9]+$")
    best: tuple[str, int, int] | None = None
    for name, (code, off) in table.items():
        if rx.match(name) and (best is None or off < best[2]):
            best = (name, code, off)
    return best


# --------------------------------------------------------------------------
# Undo/Redo 履歴の境界
# --------------------------------------------------------------------------
def model_region_end(buf: bytes) -> int:
    """★Undo/Redo 履歴の開始位置を求める。

    2つの独立した手掛かりの小さい方を採る。

    1. ヘッダ直後の uint32 = ルートオブジェクト ``experiment_aem_v13`` の payload サイズ。
       生きているモデルはすべてこのオブジェクトの中にある。
       （Experiment_002 では ``0x0F + 149640 = 0x24897``）
    2. 最初の ``*Command_aem_v*`` / ``*Action_aem_v*`` 型名レコードの開始位置。

    0x243DD はこのファイル固有の値なのでハードコードしない。
    """
    n = len(buf)
    end = n

    if n >= 19 and buf[:len(MAGIC)] == MAGIC:
        root_size = u32(buf, len(MAGIC))
        root_payload = len(MAGIC) + 4
        cand = root_payload + root_size
        if 0 < cand <= n:
            end = cand

    for m in HISTORY_TYPE_RE.finditer(buf, 0, end):
        e = m.end()
        for L in range(m.end() - m.start(), 80):
            s = e - L
            if s < 12:
                break
            if u32(buf, s - 4) != L:
                continue
            blob = buf[s:e]
            if not IDENT_RE.match(blob):
                continue
            # size(4) + typeCode(4) + nameLen(4) の手前がレコード先頭
            start = s - 12
            if 0 < start < end:
                end = start
            break
        break

    return end
