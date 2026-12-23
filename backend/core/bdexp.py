"""BD FACSuite ``.Experiment`` 取込。

``.Experiment`` は拡張子が違うだけの **OPC(ZIP)** パッケージで、中身は

- ``ExperimentMethodDocument`` … 独自バイナリ（マジック ``BDISMETHDOC``）
- ``<GUID>.fcs`` × N        … 取得した FCS の実体
- ``<GUID>``（拡張子なし）    … TubeSettings（WCF DataContract XML。BD 出荷時テンプレート）

このモジュールは ``ExperimentMethodDocument`` から
**ゲート階層 / プロット定義 / チューブ名⇔FCS(GUID) 対応 / スピルオーバー行列**
を取り出す。

読むだけ。``.Experiment`` に書き戻す機能は作らない。

気をつけること
--------------
- 型名は初出時のみ書かれる → 型名を数えてレコードを数えない。毎回現れる構造をアンカーにする。
- ファイル後半は Undo/Redo 履歴 → :func:`model_region_end` で切る。0x243DD をハードコードしない。
- kind=1 payload の型名有無は「サイズがぴったり合うか」で判定する。
- 4バイトハッシュが付くのは kind=1 のみ。
- payload は4バイト境界パディング。size をそのままデータ長にしない。
- ゲート頂点はリニアチャネル値。変換せずに analysis space でそのまま使う。
- EMD の行列は FCS ``$SPILLOVER`` の **転置** → 返す前に ``.T`` して FCS 向きに正規化する。
"""

from __future__ import annotations

import math
import os
import re
import struct
import zipfile
from typing import Any, Iterator

from .bdbin import (IDENT_RE, KIND_BOOL, KIND_OBJECT, KIND_STRING, MAGIC, find_type,
                    model_region_end, object_extent, payload_body, read_field_list,
                    read_printable_string, typename_table, u16, u32)
from .hostile import gate_color, read_member

# ゲート種別（EMD の文字列）→ ワークスペース JSON の type
GATE_TYPE_MAP: dict[str, str] = {
    "polygon": "polygon",
    "rectangle": "rect",
    "rect": "rect",
    "ellipse": "ellipse",
    "ellipsoid": "ellipse",
    "oval": "ellipse",
    "interval": "range",
    "range": "range",
    "histogramregion": "range",
    "quadrant": "quadrant",
    "quad": "quadrant",
}

_ZERO_GUID = "00000000-0000-0000-0000-000000000000"

_GUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
    r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


# --------------------------------------------------------------------------
# チューブ（TubeModel_v10）
# --------------------------------------------------------------------------
def _find_tubes(buf: bytes, limit: int) -> list[dict[str, Any]]:
    """チューブ名 ⇔ パッケージ内 FCS(GUID) の対応を取り出す。

    アンカーは「``Guid`` オブジェクト → チューブ名 → ``FCSInfoModel`` オブジェクト →
    ``C:\\...\\FCS Files\\<GUID>.fcs``」の並び。型名に頼らない。
    """
    tubes: list[dict[str, Any]] = []
    seen: set[int] = set()

    for m in re.finditer(rb"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
                         rb"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", buf, 0):
        g0, g1 = m.start(), m.end()
        if g1 > limit:
            break
        if g1 - g0 != 36 or g0 < 4 or u32(buf, g0 - 4) != 36:
            continue
        tube_id = m.group().decode("ascii")

        # Guid オブジェクトの hash(4) を飛ばした先がチューブ名
        p = g1 + 4
        got = read_printable_string(buf, p, limit, min_len=1, max_len=256)
        if got is None:
            continue
        tube_name, p = got

        # FCSInfoModel オブジェクト
        ext = object_extent(buf, p, limit)
        if ext is None:
            continue
        p0, p1, _nxt = ext
        _code, body, _nm = payload_body(buf, p0, p1, None)
        got = read_printable_string(buf, body, p1, min_len=8, max_len=1024)
        if got is None:
            # 型名が無い場合（2本目以降）
            got = read_printable_string(buf, p0 + 4, p1, min_len=8, max_len=1024)
            if got is None:
                continue
        path, _ = got
        if ".fcs" not in path.lower():
            continue

        part = os.path.basename(path.replace("\\", "/"))
        if g0 in seen:
            continue
        seen.add(g0)
        tubes.append({
            "name": tube_name,
            "tube_name": tube_name,          # 別名
            "tube_id": tube_id,
            "guid": tube_id,                 # 別名
            "fcs_part": part,
            "path": path,
            "offset": hex(g0 - 4),
            "record_offset": g0 - 4,
        })
    return tubes


# --------------------------------------------------------------------------
# スピルオーバー（SpilloverSettingModel_aem_v2）
# --------------------------------------------------------------------------
def _find_spillovers(buf: bytes, limit: int) -> list[dict[str, Any]]:
    """``uint32 count | uint32 rows | uint32 cols | float64*count`` をアンカーにする。

    直前に ``uint32 nLabels | labels… | uint32 1 | "A"`` が置かれている。
    行列は FCS ``$SPILLOVER`` の **転置** で格納されている。
    ここでは *格納されたまま* を返し、向きの正規化は :func:`read_experiment` で行う。
    """
    out: list[dict[str, Any]] = []
    off = 0
    while off + 12 <= limit:
        count = u32(buf, off)
        rows = u32(buf, off + 4)
        cols = u32(buf, off + 8)
        if not (2 <= rows <= 128 and rows == cols and count == rows * cols):
            off += 1
            continue
        data_start = off + 12
        data_end = data_start + count * 8
        if data_end > limit:
            off += 1
            continue
        vals = struct.unpack_from("<%dd" % count, buf, data_start)
        if not all(math.isfinite(v) for v in vals):
            off += 1
            continue
        mat = [list(vals[i * cols:(i + 1) * cols]) for i in range(rows)]
        if any(abs(mat[i][i] - 1.0) > 1e-9 for i in range(rows)):
            off += 1
            continue

        labels, suffix = _labels_before(buf, off, rows)
        out.append({
            "offset": hex(off),
            "record_offset": off,
            "rows": rows,
            "cols": cols,
            "labels": labels,
            "suffix": suffix,
            "matrix_stored": mat,
        })
        off = data_end
    return out


def _labels_before(buf: bytes, anchor: int, n: int
                   ) -> tuple[list[str] | None, str | None]:
    """行列アンカーの手前にある ``uint32 n | labels… | uint32 1 | "A"`` を読む。

    後方から総当りすると曖昧なので、開始位置候補を前方に振って
    「ぴったり anchor に着地するもの」を採る。
    """
    lo = max(0, anchor - 8192)
    for start in range(anchor - 8, lo - 1, -1):
        if u32(buf, start) != n:
            continue
        p = start + 4
        labels: list[str] = []
        ok = True
        for _ in range(n):
            got = read_printable_string(buf, p, anchor + 12, min_len=1, max_len=128)
            if got is None:
                ok = False
                break
            s, p = got
            labels.append(s)
        if not ok:
            continue
        got = read_printable_string(buf, p, anchor + 12, min_len=0, max_len=16)
        if got is None:
            continue
        suffix, p = got
        if p == anchor:
            return labels, suffix
    return None, None


# --------------------------------------------------------------------------
# ゲート（GateModel_aem_v3）
# --------------------------------------------------------------------------
def _points_from_payload(buf: bytes, p0: int, p1: int) -> list[list[float]] | None:
    """``PointDs``（``uint32 count | float64 x,y × count``）を読む。

    型名の有無はサイズ検算で決める。payload は4バイト境界パディング。
    """
    size = p1 - p0
    for body in _body_candidates(buf, p0, p1):
        if body + 4 > p1:
            continue
        count = u32(buf, body)
        need = (body - p0) + 4 + count * 16
        if count > 100000 or need > size or size - need >= 4:
            continue
        vals = struct.unpack_from("<%dd" % (count * 2), buf, body + 4)
        return [[vals[2 * i], vals[2 * i + 1]] for i in range(count)]
    return None


def _rect_from_payload(buf: bytes, p0: int, p1: int) -> dict[str, float] | None:
    """``RectangleF``（float64 × 4 = X, Y, W, H）を読む。"""
    size = p1 - p0
    for body in _body_candidates(buf, p0, p1):
        need = (body - p0) + 32
        if need > size or size - need >= 4:
            continue
        x, y, w, h = struct.unpack_from("<4d", buf, body)
        return {"x": x, "y": y, "w": w, "h": h}
    return None


def _guid_from_payload(buf: bytes, p0: int, p1: int) -> str | None:
    """``Guid``（``uint32 36 | 36文字``）を読む。"""
    for body in _body_candidates(buf, p0, p1):
        got = read_printable_string(buf, body, p1, min_len=36, max_len=36)
        if got is None:
            continue
        s, _ = got
        if _GUID_RE.match(s):
            return s
    return None


def _body_candidates(buf: bytes, p0: int, p1: int) -> list[int]:
    """payload 本体の開始位置候補（型名なし / 型名あり）。"""
    cands = [p0 + 4]
    if p0 + 8 <= p1:
        n = u32(buf, p0 + 4)
        if 2 <= n <= 64 and p0 + 8 + n <= p1 and IDENT_RE.match(buf[p0 + 8:p0 + 8 + n]):
            cands.append(p0 + 8 + n)
    return cands


def _param_info_name(buf: bytes, p0: int, p1: int,
                     type_name: str | None) -> tuple[str | None, int | None]:
    """``ParamInfo_v4`` payload から ``($PnN 名, 種別フラグ)`` を取り出す。

    種別フラグは実測で scatter=1 / 蛍光=2（名称未確定）。
    軸パラメータは **必ず名前文字列で解決する**（パラメータ番号は SSC-A で
    期待値と食い違う）。
    """
    for body in _body_candidates(buf, p0, p1):
        if type_name is not None and body != p0 + 4:
            nm = buf[p0 + 8:body].decode("ascii", "replace")
            if nm != type_name:
                continue
        if body + 8 > p1:
            continue
        flag = u32(buf, body)
        if flag not in (0, 1, 2, 3):
            continue
        got = read_printable_string(buf, body + 4, p1, min_len=1, max_len=128)
        if got is None:
            continue
        return got[0], flag
    return None, None


def _find_gates(buf: bytes, limit: int,
                table: dict[str, tuple[int, int]]) -> list[dict[str, Any]]:
    """生きているゲートを取り出す。

    レコードの並び::

        uint32 size | uint32 typeCode | [初出のみ nameLen+typeName] | uint16 0xFFFF
        | Name | GateKind | 親ポピュレーション名 | Guidオブジェクト | GateKind(再掲)
        | uint32 フィールド数 | フィールド… | X の ParamInfo | Y の ParamInfo
    """
    found = find_type(table, "GateModel")
    if found is None:
        return []
    type_name, type_code, _ = found
    pi = find_type(table, "ParamInfo")
    pi_name, pi_code = (pi[0], pi[1]) if pi else (None, None)

    name_bytes = type_name.encode("ascii")
    key = struct.pack("<I", type_code)
    gates: list[dict[str, Any]] = []
    seen: set[int] = set()

    pos = 0
    while True:
        pos = buf.find(key, pos, limit)
        if pos < 0:
            break
        start = pos
        pos += 1
        if start < 4:
            continue
        size = u32(buf, start - 4)
        if size < 32 or start + size > limit:
            continue

        p = start + 4
        if buf[p:p + 4] == struct.pack("<I", len(name_bytes)) and \
           buf[p + 4:p + 4 + len(name_bytes)] == name_bytes:
            p += 4 + len(name_bytes)
        if u16(buf, p) != 0xFFFF:
            continue
        p += 2

        rec_end = start + size
        g = _parse_gate_record(buf, p, rec_end, pi_code, pi_name)
        if g is None:
            continue
        if start - 4 in seen:
            continue
        seen.add(start - 4)
        g["offset"] = hex(start - 4)
        g["record_offset"] = start - 4
        gates.append(g)

    gates.sort(key=lambda d: d["record_offset"])
    return gates


def _parse_gate_record(buf: bytes, p: int, rec_end: int,
                       pi_code: int | None,
                       pi_name: str | None) -> dict[str, Any] | None:
    got = read_printable_string(buf, p, rec_end, min_len=1, max_len=256)
    if got is None:
        return None
    name, p = got
    got = read_printable_string(buf, p, rec_end, min_len=2, max_len=64)
    if got is None:
        return None
    kind, p = got
    got = read_printable_string(buf, p, rec_end, min_len=1, max_len=256)
    if got is None:
        return None
    parent, p = got

    ext = object_extent(buf, p, rec_end)
    if ext is None:
        return None
    gid = _guid_from_payload(buf, ext[0], ext[1])
    if gid is None:
        return None
    p = ext[2]

    got = read_printable_string(buf, p, rec_end, min_len=2, max_len=64)
    if got is None or got[0] != kind:
        return None
    p = got[1]

    if p + 4 > rec_end:
        return None
    n_fields = u32(buf, p)
    if not (0 <= n_fields <= 512):
        return None
    p += 4

    fields = read_field_list(buf, p, rec_end, max_fields=n_fields)
    if len(fields) != n_fields:
        return None
    after = fields[-1][3] if fields else p

    vertices: list[list[float]] | None = None
    linear_vertices: list[list[float]] | None = None
    bounds: dict[str, float] | None = None
    tube_defined_on: str | None = None
    flags: dict[str, Any] = {}
    for fname, fkind, fval, _n in fields:
        if fkind == KIND_OBJECT:
            p0, p1 = fval
            if fname == "Vertices":
                vertices = _points_from_payload(buf, p0, p1)
            elif fname == "LinearVertices":
                linear_vertices = _points_from_payload(buf, p0, p1)
            elif fname == "Bounds":
                bounds = _rect_from_payload(buf, p0, p1)
            elif fname == "TubeDefinedOn":
                tube_defined_on = _guid_from_payload(buf, p0, p1)
        elif fkind in (KIND_BOOL, KIND_STRING):
            flags[fname] = fval

    if vertices is None:
        return None

    x_param, y_param = _gate_axes(buf, after, rec_end, pi_code, pi_name)

    return {
        "name": name,
        "type": kind,
        "parent_population": parent,
        "id": gid,
        "x_param": x_param,
        "y_param": y_param,
        "vertices": vertices,
        "linear_vertices": linear_vertices,
        "bounds": bounds,
        "tube_defined_on": tube_defined_on,
        "flags": flags,
        "vertex_space": "linear channel value, 0..262143 ($PnR-1)",
    }


def _gate_axes(buf: bytes, off: int, rec_end: int, pi_code: int | None,
               pi_name: str | None) -> tuple[str | None, str | None]:
    """ゲートレコード末尾に並ぶ2つの ``ParamInfo_v4`` から軸名を取る。"""
    if pi_code is None:
        return None, None
    key = struct.pack("<I", pi_code)
    names: list[str] = []
    pos = off
    while len(names) < 2:
        pos = buf.find(key, pos, rec_end)
        if pos < 0:
            break
        cur = pos
        pos += 1
        if cur < 4:
            continue
        size = u32(buf, cur - 4)
        if not (16 <= size <= 512) or cur + size > rec_end:
            continue
        nm, _flag = _param_info_name(buf, cur, cur + size, pi_name)
        if nm:
            names.append(nm)
            pos = cur + size
    while len(names) < 2:
        names.append(None)  # type: ignore[arg-type]
    return names[0], names[1]


def _find_sector_colors(buf: bytes, limit: int,
                        table: dict[str, tuple[int, int]]) -> dict[str, str]:
    """``SectorModel_aem_v2``（プロット上の領域＋色）から ``{ゲート名: 色}`` を取る。

    実測値は CSS の名前付き色（``Tomato`` / ``Indigo``）または ``#AARRGGBB``。
    """
    found = find_type(table, "SectorModel")
    if found is None:
        return {}
    type_name, type_code, _ = found
    name_bytes = type_name.encode("ascii")
    key = struct.pack("<I", type_code)

    colors: dict[str, str] = {}
    pos = 0
    while True:
        pos = buf.find(key, pos, limit)
        if pos < 0:
            break
        start = pos
        pos += 1
        if start < 4:
            continue
        size = u32(buf, start - 4)
        if not (16 <= size <= 4096) or start + size > limit:
            continue
        p = start + 4
        if buf[p:p + 4] == struct.pack("<I", len(name_bytes)) and \
           buf[p + 4:p + 4 + len(name_bytes)] == name_bytes:
            p += 4 + len(name_bytes)
        got = read_printable_string(buf, p, start + size, min_len=1, max_len=128)
        if got is None:
            continue
        gate_name, p = got
        ext = object_extent(buf, p, start + size)
        if ext is None:
            continue
        p0, p1 = ext[0], ext[1]
        last: str | None = None
        q = p0
        while q < p1:
            g2 = read_printable_string(buf, q, p1, min_len=2, max_len=64)
            if g2 is None:
                q += 1
                continue
            last, q = g2
        if last and last != type_name and gate_name not in colors:
            colors[gate_name] = last
    return colors


# --------------------------------------------------------------------------
# プロット（WorksheetModel_v8 / OverlayPlotModel_v5 / LayerExtensionModel_aem_v5）
# --------------------------------------------------------------------------
def _find_plots(buf: bytes, limit: int,
                table: dict[str, tuple[int, int]]) -> list[dict[str, Any]]:
    """プロット定義を取り出す。

    アンカーは「``Guid`` オブジェクト2連 → ソースポピュレーション名 → フィールド数」。
    その手前に「X の ParamInfo → Y の ParamInfo → プロット種別文字列」が並ぶ。
    """
    pi = find_type(table, "ParamInfo")
    pi_name, pi_code = (pi[0], pi[1]) if pi else (None, None)

    out: list[dict[str, Any]] = []
    guid_objs = _guid_objects(buf, limit)
    by_start = {g[0]: g for g in guid_objs}

    for start, end, gid in guid_objs:
        nxt = by_start.get(end)
        if nxt is None:
            continue
        _s2, end2, gid2 = nxt
        p = end2
        if p + 4 > limit:
            continue
        p += 4  # 用途不明の uint32（実測 1）
        got = read_printable_string(buf, p, limit, min_len=1, max_len=256)
        if got is None:
            continue
        source_pop, p = got
        if p + 4 > limit:
            continue
        n_fields = u32(buf, p)
        if not (4 <= n_fields <= 256):
            continue
        fields = read_field_list(buf, p + 4, limit, max_fields=n_fields)
        if len(fields) != n_fields:
            continue

        # プロット種別文字列は Guid オブジェクトの直前で終わる
        kind = _string_ending_at(buf, start, min_len=3, max_len=64)
        if kind is None:
            continue
        kind_str, kind_start = kind

        x_param, y_param = _plot_axes(buf, kind_start, pi_code, pi_name)
        props = {f[0]: f[2] for f in fields if f[1] != KIND_OBJECT}

        out.append({
            "type": kind_str,
            "x_param": x_param,
            "y_param": y_param,
            "source_population": source_pop,
            "type_id": gid,
            "plot_id": gid2,
            "properties": props,
            "offset": hex(kind_start),
            "record_offset": kind_start,
        })
    out.sort(key=lambda d: d["record_offset"])
    return out


def _guid_objects(buf: bytes, limit: int) -> list[tuple[int, int, str]]:
    """``uint32 size | payload(Guid) | uint32 hash`` を列挙し ``(start, next, guid)``。"""
    out: list[tuple[int, int, str]] = []
    for m in re.finditer(rb"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
                         rb"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", buf, 0):
        g0, g1 = m.start(), m.end()
        if g1 > limit:
            break
        if g1 - g0 != 36 or g0 < 12 or u32(buf, g0 - 4) != 36:
            continue
        for hdr in (g0 - 12, g0 - 8):
            if hdr < 0:
                continue
            size = u32(buf, hdr)
            if hdr + 4 + size == g1:
                out.append((hdr, g1 + 4, m.group().decode("ascii")))
                break
    return out


def _string_ending_at(buf: bytes, end: int, min_len: int = 1,
                      max_len: int = 256) -> tuple[str, int] | None:
    """終端オフセットがわかっている長さ前置文字列を後ろから読む。"""
    for L in range(min_len, max_len + 1):
        s = end - L
        if s - 4 < 0:
            break
        if u32(buf, s - 4) != L:
            continue
        raw = buf[s:end]
        if all(32 <= c < 127 for c in raw):
            return raw.decode("ascii"), s - 4
    return None


def _plot_axes(buf: bytes, before: int, pi_code: int | None,
               pi_name: str | None) -> tuple[str | None, str | None]:
    """プロット種別文字列の手前に並ぶ2つの ``ParamInfo_v4`` を後ろから読む。"""
    if pi_code is None:
        return None, None
    names: list[str] = []
    end = before
    for _ in range(2):
        hit = None
        for hdr, p0, p1 in _objects_ending_at(buf, end, max_size=1024):
            if u32(buf, p0) != pi_code:
                continue
            nm, _flag = _param_info_name(buf, p0, p1, pi_name)
            if nm is None:
                continue
            hit = (hdr, nm)
            break
        if hit is None:
            break
        names.append(hit[1])
        end = hit[0]
    names.reverse()
    while len(names) < 2:
        names.insert(0, None)  # type: ignore[arg-type]
    return names[0], names[1]


def _objects_ending_at(buf: bytes, end: int,
                       max_size: int = 4096) -> Iterator[tuple[int, int, int]]:
    """終端（次レコード先頭）がわかっているオブジェクト候補を後ろから列挙する。

    ``uint32 size | payload[size] | uint32 hash`` なので
    ``hdr + 4 + size + 4 == end`` を満たす ``hdr`` をサイズの小さい順に返す。
    複数候補が出るので、呼び出し側が typeCode 等で確定させること。
    """
    for size in range(8, max_size + 1, 4):
        hdr = end - 8 - size
        if hdr < 0:
            break
        if u32(buf, hdr) == size:
            yield hdr, hdr + 4, hdr + 4 + size


# --------------------------------------------------------------------------
# 公開 API
# --------------------------------------------------------------------------
def list_parts(path: str) -> dict[str, Any]:
    """OPC パッケージのパート一覧と ``_rels/.rels`` の Relationship Type を返す。"""
    with zipfile.ZipFile(path, "r") as z:
        names = z.namelist()
        sizes = {n: z.getinfo(n).file_size for n in names}
        rels_xml = ""
        if "_rels/.rels" in names:
            rels_xml = read_member(z, "_rels/.rels").decode("utf-8-sig", "replace")
    rels: list[dict[str, str]] = []
    for m in re.finditer(r'<Relationship\b([^>]*)/>', rels_xml):
        attrs = dict(re.findall(r'(\w+)="([^"]*)"', m.group(1)))
        rels.append({
            "type": attrs.get("Type", ""),
            "target": attrs.get("Target", "").lstrip("/"),
            "id": attrs.get("Id", ""),
        })
    return {
        "parts": [{"name": n, "size": sizes[n]} for n in names],
        "relationships": rels,
        "method_document": next(
            (r["target"] for r in rels if r["type"] == "MethodDocument"),
            "ExperimentMethodDocument"),
        "fcs_parts": [r["target"] for r in rels if r["type"] == "FcsFile"],
        "tube_settings": [r["target"] for r in rels if r["type"] == "TubeSettings"],
    }


def read_method_document(path: str) -> bytes:
    """``.Experiment`` から ``ExperimentMethodDocument`` のバイト列を取り出す（読み取りのみ）。"""
    parts = list_parts(path)
    with zipfile.ZipFile(path, "r") as z:
        return read_member(z, parts["method_document"])


def read_experiment(path: str) -> dict[str, Any]:
    """OPC(ZIP) を開き、ゲート/プロット/チューブ/補正行列を返す。

    返り値は ``reference/experiment_gates.json`` と同じ形（キー名も同じ）に、
    実装で必要な補助キーを足したもの::

        {"worksheet": str,
         "gate_hierarchy": {parent_name: [child_name]},
         "gates": [{"name","type","parent_population","id",
                    "x_param","y_param","vertices":[[x,y]],"bounds":{...}}],
         "plots": [...],
         "tubes": [{"name"/"tube_name","tube_id"/"guid","fcs_part","path","spillover"}],
         "spillover_labels": [...],           # EMD の生ラベル（"-A" 抜き）
         "spillover_channels": [...],         # FCS $PnN と同じ "Alexa 488-A" 形式
         "spillover": {"names","matrix","shared_by"},   # 多数派の代表行列
         "spillover_per_tube": [{"tube","matrix"}]}

    ★頂点はリニアチャネル値（0〜262143）。変換不要でそのまま analysis space。
    ★補正行列は FCS ``$SPILLOVER`` の転置で格納されているので、返す前に転置して
      FCS と同じ向き（行=送り出す色素 / 列=受ける検出器）に正規化してある。
      格納されたままの向きが要るときは ``matrix_stored`` を見ること。
    """
    parts = list_parts(path)
    buf = read_method_document(path)
    warnings: list[str] = []

    if not buf.startswith(MAGIC):
        raise ValueError(
            f"ExperimentMethodDocument のマジックが {MAGIC!r} ではない: {buf[:16]!r}")

    limit = model_region_end(buf)
    if limit >= len(buf):
        warnings.append(
            "Undo/Redo 履歴の境界を同定できなかった。全域を生きているモデルとして読んだ")
    table = typename_table(buf, limit)

    tubes = _find_tubes(buf, limit)
    spills = _find_spillovers(buf, limit)
    gates = _find_gates(buf, limit, table)
    plots = _find_plots(buf, limit, table)
    colors = _find_sector_colors(buf, limit, table)
    for g in gates:
        g["color"] = colors.get(g["name"])

    # チューブ ⇔ 行列（行列はそのチューブのレコード内にある = 直前のチューブに属する）
    per_tube: list[dict[str, Any]] = []
    for sp in spills:
        owner = None
        for t in tubes:
            if t["record_offset"] < sp["record_offset"]:
                owner = t
            else:
                break
        stored = sp["matrix_stored"]
        n = sp["rows"]
        fcs_oriented = [[stored[j][i] for j in range(n)] for i in range(n)]
        entry = {
            "tube": owner["name"] if owner else None,
            "offset": sp["offset"],
            "labels": sp["labels"],
            "suffix": sp["suffix"],
            "matrix": fcs_oriented,
            "matrix_stored": stored,
        }
        per_tube.append(entry)
        if owner is not None and "spillover" not in owner:
            owner["spillover"] = fcs_oriented
            owner["spillover_stored"] = stored

    labels: list[str] | None = None
    suffix: str | None = None
    for sp in spills:
        if sp["labels"]:
            labels = sp["labels"]
            suffix = sp["suffix"]
            break
    channels: list[str] | None = None
    if labels is not None:
        if suffix:
            channels = [f"{lab}-{suffix}" for lab in labels]
        else:
            channels = list(labels)

    hierarchy: dict[str, list[str]] = {}
    for g in gates:
        hierarchy.setdefault(g["parent_population"], []).append(g["name"])

    worksheet = _worksheet_name(buf, limit, table)

    # 取込 APIが使う代表行列。多数のチューブが共有している行列を採る。
    # このデータでは単染色7本＋Tube_001 が同一行列を共有し、"All" だけ別。
    consensus: dict[str, Any] | None = None
    if per_tube and channels is not None:
        counts: list[tuple[int, list[str], list[list[float]]]] = []
        for cand in per_tube:
            same = [o["tube"] for o in per_tube if o["matrix"] == cand["matrix"]]
            counts.append((len(same), same, cand["matrix"]))
        counts.sort(key=lambda t: -t[0])
        consensus = {
            "names": channels,
            "matrix": counts[0][2],
            "shared_by": counts[0][1],
            "note": ("チューブごとに行列が違う場合がある（このデータでは All だけ別）。"
                     "サンプル単位で選ばせること"),
        }

    if not gates:
        warnings.append("生きているゲートが見つからなかった")
    if not per_tube:
        warnings.append("スピルオーバー行列が見つからなかった")
    if consensus is not None and len(consensus["shared_by"]) < len(per_tube):
        others = [o["tube"] for o in per_tube if o["tube"] not in consensus["shared_by"]]
        warnings.append(
            f"チューブごとに補正行列が異なる。多数派={consensus['shared_by']} / "
            f"別行列={others}")
    warnings.append(
        "FACSuite のゲートは未補正データに対して引かれている。"
        "scatter ゲートはそのまま analysis space に載るが、"
        "蛍光軸のゲートは補正状態の突き合わせが要る")

    return {
        "source": f"{path} -> {parts['method_document']}",
        "container": ("OPC/ZIP (OpenXML package). "
                      f"parts={len(parts['parts'])}, fcs={len(parts['fcs_parts'])}"),
        "method_document_bytes": len(buf),
        "model_region_end": limit,
        "worksheet": worksheet,
        "gate_hierarchy": hierarchy,
        "gates": gates,
        "plots": plots,
        "tubes": tubes,
        "spillover_note": ("EMD には FCS $SPILLOVER の転置で格納されている。"
                           "ここで返す matrix は FCS と同じ向き"
                           "（行=送り出す色素 / 列=受ける検出器）に正規化済み"),
        "spillover_orientation": "row=source,col=detector",
        "spillover_labels": labels,
        "spillover_channels": channels,
        "spillover": consensus,
        "spillover_per_tube": per_tube,
        "parts": parts,
        "warnings": warnings,
    }


def _worksheet_name(buf: bytes, limit: int,
                    table: dict[str, tuple[int, int]]) -> str | None:
    found = find_type(table, "WorksheetModel")
    if found is None:
        return None
    _name, _code, off = found
    p = off + len(_name)
    got = read_printable_string(buf, p, limit, min_len=1, max_len=256)
    return got[0] if got else None


def to_workspace_gates(exp: dict[str, Any],
                       sample_map: dict[str, str]) -> list[dict[str, Any]]:
    """:func:`read_experiment` の結果をワークスペース JSON の ``gates`` 配列に変換。

    ``sample_map`` は ``{tube_name: sample_id}``。

    - ゲート ID は ``.Experiment`` の GUID をそのまま使う（安定・衝突しない）。
    - ``parent`` は親ポピュレーション名から解決する。ルート（"All Events" 等）は ``None``。
    - ``space`` は常に ``"analysis"``（頂点はリニアチャネル値のまま）。
    - ``comp_key`` は ``None``。FACSuite は未補正データに対してゲートを引いているので、
      取り込んだ側で現在の補正行列と突き合わせて警告を出すこと。
    """
    by_name = {g["name"]: g for g in exp.get("gates", [])}
    tube_by_id = {t.get("tube_id"): t for t in exp.get("tubes", [])}

    out: list[dict[str, Any]] = []
    for g in exp.get("gates", []):
        parent_pop = g.get("parent_population")
        parent_gate = by_name.get(parent_pop)
        gtype = GATE_TYPE_MAP.get(str(g.get("type", "")).lower(),
                                  str(g.get("type", "")).lower())

        applies_to: Any = "all"
        tdo = g.get("tube_defined_on")
        if tdo and tdo != _ZERO_GUID:
            tube = tube_by_id.get(tdo)
            sid = sample_map.get(tube["name"]) if tube else None
            applies_to = [sid] if sid else "all"

        channels = [c for c in (g.get("x_param"), g.get("y_param")) if c]
        entry: dict[str, Any] = {
            "id": g["id"],
            "parent": parent_gate["id"] if parent_gate else None,
            "name": g["name"],
            "type": gtype,
            "channels": channels,
            "vertices": g.get("vertices"),
            "space": "analysis",
            "comp_key": None,
            "applies_to": applies_to,
            "color": gate_color(g.get("color")),
            "imported_from": f".Experiment:{g['id']}",
        }
        if gtype == "rect":
            xs = [v[0] for v in g.get("vertices") or []]
            ys = [v[1] for v in g.get("vertices") or []]
            if xs and ys:
                entry["xmin"] = min(xs)
                entry["xmax"] = max(xs)
                entry["ymin"] = min(ys)
                entry["ymax"] = max(ys)
        out.append(entry)
    return out
