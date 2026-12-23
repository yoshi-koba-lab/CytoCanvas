"""
core/fcs.py -- FCS (Flow Cytometry Standard) parser.

読んだ値は、別の実装（flowio）とビット単位で同じになることを確かめてある
（tests/test_fcs.py）。★読み方を変えるときは、必ずそのテストを実データで通すこと。

Supports:
  * FCS2.0 / FCS3.0 / FCS3.1
  * $DATATYPE F (float32), D (float64), I (integer, per-channel $PnB bit width
    with $PnR-derived bit masking), A (ASCII, fixed/variable)
  * $BYTEORD both endiannesses (1,2,3,4 = little; 4,3,2,1 = big), and the
    2-byte / 8-byte variants
  * HEADER data offsets == 0 -> fall back to $BEGINDATA/$ENDDATA (required for
    FCS3.1 files > 99,999,999 bytes)
  * $NEXTDATA chaining -> multiple datasets per file
  * supplemental TEXT via $BEGINSTEXT/$ENDSTEXT
  * TEXT delimiter escaping: a doubled delimiter is a literal delimiter char
  * $PnE log-scale storage: value = 10**(f1 * x / (PnR)) * f2  (f2==0 -> 1.0)
  * $PnG linear gain (optional, applied only when requested)
  * $SPILLOVER / $SPILL / SPILL parsing into (labels, matrix)

Public API:
    parse_fcs(path_or_bytes, dataset=0)        -> FCSDataset（全データを float64 で展開）
    parse_all_datasets(path_or_bytes)          -> list[FCSDataset]
    parse_head(read, size, base=0)             -> FCSDataset（見出しだけ。data=None）
    keyword(text, name)                        -> str | None
    file_sha256(path)                          -> str
    data_segment_md5(ds)                       -> str
"""

from __future__ import annotations

import hashlib
import os
import re
from dataclasses import dataclass, field

import numpy as np


# --------------------------------------------------------------------------
# containers
# --------------------------------------------------------------------------

@dataclass
class FCSDataset:
    version: str
    text: dict                      # primary TEXT (+ supplemental merged)
    text_primary: dict
    text_supplemental: dict
    analysis: dict
    data: np.ndarray | None         # shape (n_events, n_par), float64（parse_head では None）
    channels: list                  # list of dicts per parameter
    header: dict
    offsets: dict
    nextdata: int
    raw_data_bytes: int             # actual byte length of the DATA segment used
    warnings: list = field(default_factory=list)
    # --- 移植時に追加（二重エクスポート検出） -------------------
    data_md5: str = ""              # DATA セグメント "生バイト" の MD5
    source_path: str | None = None  # パス由来なら絶対パス、bytes 由来なら None
    base: int = 0                   # このデータセットの先頭（ファイル内のバイト位置）
    data_range: tuple = (0, 0)      # DATA の [開始, 終端の次)（ファイル内のバイト位置）

    # --- convenience ---------------------------------------------------
    @property
    def par(self) -> int:
        return int(self.text["$PAR"])

    @property
    def tot(self) -> int:
        return int(self.text["$TOT"])

    @property
    def datatype(self) -> str:
        return self.text["$DATATYPE"].strip().upper()

    @property
    def channel_names(self) -> list:
        return [c["name"] for c in self.channels]

    @property
    def channel_labels(self) -> list:
        """$PnS if present else $PnN."""
        return [c["stain"] or c["name"] for c in self.channels]

    def spillover_raw(self):
        """書かれているままの (labels, matrix ndarray) か None。"""
        for key in ("$SPILLOVER", "SPILLOVER", "$SPILL", "SPILL"):
            if key in self.text:
                return _parse_spillover(self.text[key])
        return None

    def spillover(self):
        """(labels, matrix ndarray) か None。ラベルは $PnN に読み替えてある。

        ★MoFlo XDP（FCS3.0）はラベルをパラメータ番号（"10,12,14…"）で書く。
        """
        sp = self.spillover_raw()
        if sp is None or not sp[0]:
            return sp
        return resolve_spill_labels(sp[0], self.channels), sp[1]


# --------------------------------------------------------------------------
# low level helpers
# --------------------------------------------------------------------------

_HEADER_STRUCT = [
    ("text_begin", 10, 18),
    ("text_end", 18, 26),
    ("data_begin", 26, 34),
    ("data_end", 34, 42),
    ("analysis_begin", 42, 50),
    ("analysis_end", 50, 58),
]


def _read_bytes(src) -> bytes:
    if isinstance(src, (bytes, bytearray, memoryview)):
        return bytes(src)
    if hasattr(src, "read"):
        return src.read()
    with open(src, "rb") as fh:
        return fh.read()


def _parse_header(buf: bytes, base: int = 0) -> dict:
    seg = buf[base:base + 58]
    if len(seg) < 58:
        raise ValueError("file too short for an FCS HEADER")
    version = seg[0:6].decode("ascii", "replace")
    if not version.upper().startswith("FCS"):
        raise ValueError("not an FCS file: magic=%r" % version)
    hdr = {"version": version.strip()}
    for name, a, b in _HEADER_STRUCT:
        field_txt = seg[a:b].decode("ascii", "replace").strip()
        hdr[name] = int(field_txt) if field_txt else 0
    return hdr


def decode_text(b: bytes) -> str:
    """TEXT の値を文字列にする。UTF-8 → Shift-JIS → Latin-1 の順に試す。

    ★FCS 3.1 は UTF-8 だが、日本語版 Windows の古いソフトは Shift-JIS で書く。
      Shift-JIS は 0xA1–0xDF を半角カナとして何でも読めてしまうので、
      半角カナしか出てこないとき（"µm" など）は Latin-1 とみなす。
    """
    try:
        return b.decode("utf-8")
    except UnicodeDecodeError:
        pass
    try:
        s = b.decode("cp932")
        if any(ord(c) > 0xFF and not 0xFF61 <= ord(c) <= 0xFF9F for c in s):
            return s
    except UnicodeDecodeError:
        pass
    return b.decode("latin-1")


def _split_text(segment: bytes) -> dict:
    """Parse a TEXT segment honouring doubled-delimiter escaping."""
    if not segment:
        return {}
    delim = segment[0:1]
    body = segment[1:]
    # trailing delimiter is conventional but not guaranteed
    if body.endswith(delim):
        body = body[:-1]
    if not body:
        return {}

    # Split on runs of the delimiter. A run of length n contributes n//2
    # literal delimiter characters; an odd run means a real separator.
    tokens = []
    cur = bytearray()
    i = 0
    n = len(body)
    d = delim[0]
    while i < n:
        if body[i] == d:
            run = 0
            while i < n and body[i] == d:
                run += 1
                i += 1
            cur.extend(delim * (run // 2))
            if run % 2:
                tokens.append(bytes(cur))
                cur = bytearray()
        else:
            cur.append(body[i])
            i += 1
    tokens.append(bytes(cur))

    out = {}
    for k, v in zip(tokens[0::2], tokens[1::2]):
        key = decode_text(k).strip()
        val = decode_text(v)
        if key:
            out[key] = val
    if len(tokens) % 2:
        # dangling key with no value -- record it as empty rather than lose it
        last = decode_text(tokens[-1]).strip()
        if last:
            out.setdefault(last, "")
    return out


def _byteord_is_little(byteord: str) -> bool:
    b = byteord.strip()
    parts = [p for p in re.split(r"[,\s]+", b) if p]
    if not parts:
        return True
    try:
        nums = [int(p) for p in parts]
    except ValueError:
        return True
    # little-endian: ascending 1,2,3,4 ; big-endian: descending 4,3,2,1
    return nums[0] < nums[-1] if len(nums) > 1 else True


def _parse_spillover(raw: str):
    # Real BD/FACSuite files put spaces INSIDE channel labels
    # (e.g. "Alexa 488-A", "APC-R700-A"), so the separator must be the comma
    # alone.  Only fall back to whitespace splitting when no comma is present
    # (some older/vendor variants use tabs).
    s = raw.strip()
    if "," in s:
        toks = [t.strip() for t in s.split(",")]
        toks = [t for t in toks if t != ""]
    else:
        toks = [t for t in re.split(r"\s+", s) if t != ""]
    if not toks:
        return None
    n = int(float(toks[0]))
    labels = toks[1:1 + n]
    vals = [float(x) for x in toks[1 + n:1 + n + n * n]]
    if len(vals) != n * n:
        return labels, None
    return labels, np.array(vals, dtype=np.float64).reshape(n, n)


def resolve_spill_labels(labels, channels) -> list:
    """$SPILLOVER のラベルを $PnN に読み替える。読み替えられない物はそのまま返す。

    そのまま一致 → パラメータ番号（1 始まり）→ $PnS → 大文字小文字だけの違い、の順。
    """
    names = [str(c["name"]).strip() for c in channels]
    have = set(names)
    folded = {n.casefold(): n for n in names}
    stains: dict[str, str | None] = {}
    for c, n in zip(channels, names):
        s = str(c.get("stain") or "").strip()
        if s:
            stains[s] = None if s in stains else n      # 同じ $PnS が2つあれば使わない
    out = []
    for raw in labels:
        s = str(raw).strip()
        if s in have:
            out.append(s)
        elif s.isdigit() and 1 <= int(s) <= len(names):
            out.append(names[int(s) - 1])
        else:
            out.append(stains.get(s) or folded.get(s.casefold()) or s)
    return out


def _pne(raw: str):
    if raw is None:
        return (0.0, 0.0)
    parts = [p for p in re.split(r"[,\s]+", raw.strip()) if p]
    if len(parts) < 2:
        return (0.0, 0.0)
    try:
        return (float(parts[0]), float(parts[1]))
    except ValueError:
        return (0.0, 0.0)


def _num(raw, default=None):
    if raw is None:
        return default
    try:
        return float(raw)
    except (TypeError, ValueError):
        return default


# --------------------------------------------------------------------------
# DATA decoding
# --------------------------------------------------------------------------

def _decode_ascii(seg: bytes, par: int, tot: int, warnings: list) -> np.ndarray:
    toks = [t for t in re.split(rb"[\s,]+", seg.strip()) if t]
    vals = np.array([float(t) for t in toks], dtype=np.float64)
    if tot and vals.size != par * tot:
        warnings.append("ASCII token count %d != $PAR*$TOT=%d" % (vals.size, par * tot))
    n_ev = vals.size // par
    return vals[:n_ev * par].reshape(n_ev, par)


def _decode_int(seg: bytes, par: int, tot: int, bits: list, ranges: list,
                little: bool, warnings: list) -> np.ndarray:
    uniform = len(set(bits)) == 1
    if uniform and bits[0] in (8, 16, 32, 64):
        b = bits[0]
        dt = np.dtype("%su%d" % ("<" if little else ">", b // 8))
        nb = b // 8
        row = par * nb
        n_ev = len(seg) // row
        if tot and n_ev != tot:
            warnings.append("integer decode: %d events available, $TOT=%d" % (n_ev, tot))
        arr = np.frombuffer(seg[:n_ev * row], dtype=dt).reshape(n_ev, par)
        arr = arr.astype(np.float64)
    else:
        # Non-uniform or non-byte-aligned widths: bit-level unpack per row.
        total_bits = sum(bits)
        if total_bits % 8:
            raise ValueError("non byte-aligned event width (%d bits) unsupported"
                             % total_bits)
        row = total_bits // 8
        n_ev = len(seg) // row
        if tot and n_ev != tot:
            warnings.append("integer decode: %d events available, $TOT=%d" % (n_ev, tot))
        raw = np.frombuffer(seg[:n_ev * row], dtype=np.uint8).reshape(n_ev, row)
        bitsarr = np.unpackbits(raw, axis=1)          # MSB-first within each byte
        if little:
            # reverse byte order inside each parameter field
            pass
        out = np.empty((n_ev, par), dtype=np.float64)
        pos = 0
        for j, b in enumerate(bits):
            chunk = bitsarr[:, pos:pos + b]
            if little and b % 8 == 0 and b > 8:
                nbytes = b // 8
                chunk = chunk.reshape(n_ev, nbytes, 8)[:, ::-1, :].reshape(n_ev, b)
            weights = (1 << np.arange(b - 1, -1, -1)).astype(np.float64)
            out[:, j] = chunk.astype(np.float64) @ weights
            pos += b
        arr = out

    # $PnR bit-mask: keep only the low ceil(log2(PnR)) bits (FCS3.x rule)
    for j, r in enumerate(ranges):
        if r is None or r <= 0:
            continue
        need = int(np.ceil(np.log2(r))) if r > 1 else 1
        if need < bits[j]:
            mask = (1 << need) - 1
            arr[:, j] = np.bitwise_and(arr[:, j].astype(np.uint64), np.uint64(mask))
    return arr


def _decode_data(seg: bytes, text: dict, par: int, tot: int,
                 warnings: list) -> np.ndarray:
    dtyp = text.get("$DATATYPE", "F").strip().upper()
    little = _byteord_is_little(text.get("$BYTEORD", "1,2,3,4"))
    bits = [int(float(text.get("$P%dB" % (i + 1), 32))) for i in range(par)]
    ranges = [_num(text.get("$P%dR" % (i + 1)), None) for i in range(par)]

    if dtyp == "F":
        dt = np.dtype("<f4" if little else ">f4")
        itemsize = 4
    elif dtyp == "D":
        dt = np.dtype("<f8" if little else ">f8")
        itemsize = 8
    elif dtyp == "I":
        return _decode_int(seg, par, tot, bits, ranges, little, warnings)
    elif dtyp == "A":
        return _decode_ascii(seg, par, tot, warnings)
    else:
        raise ValueError("unsupported $DATATYPE %r" % dtyp)

    row = par * itemsize
    n_ev = len(seg) // row
    if tot and n_ev != tot:
        warnings.append("float decode: %d events available, $TOT=%d" % (n_ev, tot))
    if len(seg) % row:
        warnings.append("DATA length %d is not a multiple of event size %d"
                        % (len(seg), row))
    arr = np.frombuffer(seg[:n_ev * row], dtype=dt).reshape(n_ev, par)
    out = arr.astype(np.float64)
    _apply_param_datatypes(out, arr, text, par, itemsize, little, warnings)
    return out


def _apply_param_datatypes(out: np.ndarray, arr: np.ndarray, text: dict, par: int,
                           itemsize: int, little: bool, warnings: list) -> None:
    """FCS 3.2 の **$PnDATATYPE**（列ごとの型）に従って、整数の列を読み直す。

    ★BD FACSChorus（S8 / A8）の FCS は $DATATYPE=F のまま、WaveformPresent・
      EventNumber0・PlateLocationX などを $PnDATATYPE=I（符号なし整数）で書く
      （公開データ Zenodo 15726118 / 19221995 で確認）。float として読むと
      1 が 1.4e-45 になり、0/1 の列が全部 0 に見える。
    ★幅が同じ（$PnB = 列の幅）ものだけ読み直す。違う幅の混在は行の長さが
      変わるので、ここでは扱わない（警告だけ出す）。
    """
    want: list[int] = []
    for j in range(par):
        t = str(text.get("$P%dDATATYPE" % (j + 1), "")).strip().upper()
        if t != "I":
            continue
        b = int(float(text.get("$P%dB" % (j + 1), itemsize * 8)))
        if b != itemsize * 8:
            warnings.append("$P%dDATATYPE=I だが $P%dB=%d（列の幅 %d と違う）。読み直さない"
                            % (j + 1, j + 1, b, itemsize * 8))
            continue
        want.append(j)
    if not want:
        return
    udt = np.dtype("%su%d" % ("<" if little else ">", itemsize))
    for j in want:
        out[:, j] = np.ascontiguousarray(arr[:, j]).view(udt).astype(np.float64)


def _apply_log_scale(arr: np.ndarray, channels: list) -> np.ndarray:
    """Undo $PnE log storage. value = 10**(f1*x/PnR) * f2 (f2==0 => 1.0)."""
    out = arr
    touched = False
    for j, ch in enumerate(channels):
        f1, f2 = ch["E"]
        if f1 <= 0:
            continue
        if not touched:
            out = arr.copy()
            touched = True
        r = ch["R"] or 1.0
        f2eff = f2 if f2 != 0 else 1.0
        out[:, j] = (10.0 ** (f1 * out[:, j] / r)) * f2eff
    return out


# --------------------------------------------------------------------------
# main entry points
# --------------------------------------------------------------------------

def parse_head(read, size: int, base: int = 0) -> FCSDataset:
    """見出し（HEADER・TEXT・ANALYSIS）だけを読む。イベントは読まない。

    ``read(a, b)`` は [a, b) のバイト列を返す関数（ファイルの終わりを越えた分は無い）。
    返り値の ``data`` は None、``data_range`` が DATA の場所。
    """
    def segment(begin: int, end: int) -> bytes:
        """FCS offsets are inclusive of the last byte."""
        return b"" if end < begin else read(begin, end + 1)

    hdr = _parse_header(read(base, base + 58))
    version = hdr["version"]

    t_begin = base + hdr["text_begin"]
    t_end = base + hdr["text_end"]
    text_primary = _split_text(segment(t_begin, t_end))

    # supplemental TEXT
    text_supp = {}
    sb = text_primary.get("$BEGINSTEXT")
    se = text_primary.get("$ENDSTEXT")
    try:
        sb_i, se_i = int(sb), int(se)
    except (TypeError, ValueError):
        sb_i = se_i = 0
    if sb_i and se_i and se_i > sb_i:
        text_supp = _split_text(segment(base + sb_i, base + se_i))

    text = dict(text_primary)
    text.update(text_supp)

    warnings = []

    # ---- DATA offsets: HEADER first, fall back to $BEGINDATA/$ENDDATA -----
    d_begin = hdr["data_begin"]
    d_end = hdr["data_end"]
    src = "HEADER"
    if d_begin == 0 or d_end == 0:
        try:
            d_begin = int(text.get("$BEGINDATA", "0").strip())
            d_end = int(text.get("$ENDDATA", "0").strip())
            src = "$BEGINDATA/$ENDDATA"
        except ValueError:
            d_begin = d_end = 0
    else:
        # cross-check when both are present
        try:
            tb = int(text.get("$BEGINDATA", "").strip())
            te = int(text.get("$ENDDATA", "").strip())
            if (tb, te) != (d_begin, d_end) and tb and te:
                warnings.append(
                    "HEADER DATA (%d,%d) != $BEGINDATA/$ENDDATA (%d,%d); used HEADER"
                    % (d_begin, d_end, tb, te))
        except ValueError:
            pass
    if d_end <= d_begin:
        raise ValueError("no usable DATA offsets (begin=%d end=%d)" % (d_begin, d_end))

    par = int(float(text["$PAR"]))
    data_range = (min(base + d_begin, size), min(base + d_end + 1, size))

    # ---- ANALYSIS --------------------------------------------------------
    a_begin, a_end = hdr["analysis_begin"], hdr["analysis_end"]
    if a_begin == 0 or a_end == 0:
        try:
            a_begin = int(text.get("$BEGINANALYSIS", "0").strip())
            a_end = int(text.get("$ENDANALYSIS", "0").strip())
        except ValueError:
            a_begin = a_end = 0
    analysis = {}
    if a_end > a_begin > 0:
        analysis = _split_text(segment(base + a_begin, base + a_end))

    # ---- channel metadata ------------------------------------------------
    channels = []
    for i in range(par):
        p = i + 1
        channels.append({
            "index": p,
            "name": text.get("$P%dN" % p, "").strip() or "P%d" % p,
            "stain": text.get("$P%dS" % p, ""),
            "B": int(float(text.get("$P%dB" % p, 32))),
            "R": _num(text.get("$P%dR" % p), None),
            "E": _pne(text.get("$P%dE" % p)),
            "G": _num(text.get("$P%dG" % p), 1.0),
            "V": text.get("$P%dV" % p, ""),
            "D": text.get("P%dDISPLAY" % p, text.get("$P%dD" % p, "")),
        })
    _dedupe_names(channels, warnings)

    try:
        nextdata = int(text.get("$NEXTDATA", "0").strip())
    except ValueError:
        nextdata = 0

    return FCSDataset(
        version=version,
        text=text,
        text_primary=text_primary,
        text_supplemental=text_supp,
        analysis=analysis,
        data=None,
        channels=channels,
        header=hdr,
        offsets={"text": (t_begin, t_end),
                 "stext": (base + sb_i, base + se_i) if sb_i else None,
                 "data": (base + d_begin, base + d_end),
                 "data_offset_source": src,
                 "analysis": (base + a_begin, base + a_end) if a_end > a_begin else None},
        nextdata=nextdata,
        raw_data_bytes=data_range[1] - data_range[0],
        warnings=warnings,
        base=base,
        data_range=data_range,
    )


def _dedupe_names(channels: list, warnings: list) -> None:
    """同じ $PnN が2回出てきたら、後の方に番号を足す。

    ★列は名前で引く。同じ名前のままだと後の列しか選べず、しかも気付けない。
    """
    seen: dict[str, int] = {}
    used = {c["name"] for c in channels}
    for c in channels:
        n = c["name"]
        seen[n] = seen.get(n, 0) + 1
        if seen[n] == 1:
            continue
        k = seen[n]
        while f"{n} ({k})" in used:
            k += 1
        c["name"] = f"{n} ({k})"
        used.add(c["name"])
        warnings.append("列の名前 %r が2つ以上あるので、%d 列目を %r とした"
                        % (n, c["index"], c["name"]))


def _parse_one(buf: bytes, base: int, apply_log: bool, apply_gain: bool):
    ds = parse_head(lambda a, b: buf[a:b], len(buf), base)
    data_seg = buf[ds.data_range[0]:ds.data_range[1]]
    par, tot = len(ds.channels), int(float(ds.text.get("$TOT", 0)))
    arr = _decode_data(data_seg, ds.text, par, tot, ds.warnings)
    if apply_log:
        arr = _apply_log_scale(arr, ds.channels)
    if apply_gain:
        g = np.array([c["G"] if c["G"] else 1.0 for c in ds.channels], dtype=np.float64)
        if not np.allclose(g, 1.0):
            arr = arr / g
    ds.data = arr
    # data_seg はここでしか手元に無いので、この場でハッシュを取る。
    # デコード結果ではなく "生バイト" を見るのが要点。
    ds.data_md5 = hashlib.md5(data_seg).hexdigest()
    return ds


def _source_path(src) -> str | None:
    """src がパス由来なら絶対パスを返す（bytes / file-like なら None）。"""
    if isinstance(src, (bytes, bytearray, memoryview)) or hasattr(src, "read"):
        return None
    try:
        return os.path.abspath(os.fspath(src))
    except TypeError:
        return None


def _looks_like_header(read, size: int, base: int) -> bool:
    """``base`` から FCS の HEADER が始まっているか。magic だけを見る。

    ``_parse_header`` が受け付ける条件（58 バイト以上あって 'FCS' で始まる）と
    同じ判定にしてある。
    """
    if base < 0 or base + 58 > size:
        return False
    return read(base, base + 3).upper() == b"FCS"


def next_base(read, size: int, base: int, ds: FCSDataset) -> int | None:
    """``$NEXTDATA`` から次のデータセットの先頭オフセットを出す（無ければ None）。

    ★``$NEXTDATA`` は「**今のデータセットの先頭からの**相対バイト数」であって
      ファイル先頭からの絶対位置ではない。FCS2.0 がそう明記しており、
      flowio 1.4.0 も足し込む（``nextdata_offset += next_data``）。3.0/3.1 は
      この機能を deprecate したうえ基準を書いていないので 2.0 の定義に従う。
      1本目は base=0 なので相対と絶対が一致してしまい、**2本目までは取り違えても
      正しく読めて 3本目から壊れる**（HEADER でない場所を読んで ValueError）。
    ★ただし絶対値で書く実装が現実に居るとされる。手元の実データ17本は全て
      $NEXTDATA=0 でどちらとも判定できないので、相対で飛んだ先が HEADER に
      見えないときだけ絶対として読み直し、そのことを warnings に残す。
    """
    nxt = int(ds.nextdata)
    rel = base + nxt
    if _looks_like_header(read, size, rel):
        return rel
    if nxt != rel and _looks_like_header(read, size, nxt):
        ds.warnings.append(
            "$NEXTDATA=%d: 相対オフセット (%d) に HEADER が無いので"
            "絶対オフセットとして読んだ" % (nxt, rel))
        return nxt
    if rel >= size:
        ds.warnings.append("$NEXTDATA=%d beyond EOF" % nxt)
    else:
        ds.warnings.append("$NEXTDATA=%d: 次のデータセットが見つからない"
                           "（オフセット %d は FCS HEADER でない）" % (nxt, rel))
    return None


def parse_all_datasets(src, apply_log: bool = True, apply_gain: bool = False,
                       max_datasets: int = 64):
    buf = _read_bytes(src)
    path = _source_path(src)
    out = []
    base = 0
    seen = set()
    while True:
        if base in seen:
            break
        seen.add(base)
        ds = _parse_one(buf, base, apply_log, apply_gain)
        ds.source_path = path
        out.append(ds)
        if ds.nextdata <= 0 or len(out) >= max_datasets:
            break
        nxt = next_base(lambda a, b: buf[a:b], len(buf), base, ds)
        if nxt is None:
            break
        base = nxt
    return out


def parse_fcs(src, dataset: int = 0, apply_log: bool = True,
              apply_gain: bool = False) -> FCSDataset:
    if dataset == 0:
        buf = _read_bytes(src)
        ds = _parse_one(buf, 0, apply_log, apply_gain)
        ds.source_path = _source_path(src)
        return ds
    return parse_all_datasets(src, apply_log, apply_gain)[dataset]


# --------------------------------------------------------------------------
# アダプタ層（移植で新規に追加した部分。ここから下がアプリ固有）
# --------------------------------------------------------------------------

def keyword(text: dict, name: str, default: str | None = None) -> str | None:
    """TEXT からキーワードを引く。'$' の有無を両方見る。

    BD FACSuite の 'TUBE NAME' / 'GUID' / 'APPLY COMPENSATION' は非標準キーワードで
    '$' が付かない。逆に他社が '$TUBE NAME' で書く可能性もあるので両方試す。
    最後に大文字小文字を無視した一致も見る（BD は全て大文字だが保証は無い）。
    """
    if name in text:
        return text[name]
    alt = name[1:] if name.startswith("$") else "$" + name
    if alt in text:
        return text[alt]
    lowered = {k.lower(): v for k, v in text.items()}
    for cand in (name.lower(), alt.lower()):
        if cand in lowered:
            return lowered[cand]
    return default


def file_sha256(path: str, chunk: int = 1 << 20) -> str:
    """ファイル全体の SHA-256（ワークスペースの同一性検証用）。読み取り専用。"""
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            b = fh.read(chunk)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def data_segment_md5(ds: FCSDataset) -> str:
    """DATA セグメント **生バイト** のみの MD5。

    二重エクスポート検出用。TEXT が違っても（$BEGINDATA / $FIL /
    'APPLY COMPENSATION' の TRUE vs True など）データが同じなら一致する。
    通常はパース時に計算済みの値を返すだけ。空のときだけ source_path から
    DATA セグメントを読み直す。
    """
    if ds.data_md5:
        return ds.data_md5
    if ds.source_path is None:
        raise ValueError("data_md5 が未計算で source_path も無い")
    begin, end = ds.offsets["data"]
    with open(ds.source_path, "rb") as fh:
        fh.seek(begin)
        seg = fh.read(end - begin + 1)      # オフセットは終端を含む
    return hashlib.md5(seg).hexdigest()
