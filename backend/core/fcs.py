"""
core/fcs.py -- FCS (Flow Cytometry Standard) parser.

reference/ref_fcs.py の**無変更移植**（ARCHITECTURE.md §4.1 / 付録）。
flowio 1.4.0 と実データ17ファイルでビット完全一致まで検証済みのコードなので、
パース本体には手を入れない。移植で加えたのは以下のみ:

  * `FCSDataset.data_md5` / `FCSDataset.source_path` フィールドの追加
    （二重エクスポート検出に DATA セグメントの MD5 が要る。§8.1 P8/P9）
  * §4.1 のアダプタ層 `keyword` / `ChannelMeta` / `classify_channels` /
    `file_sha256` / `data_segment_md5` の追加
  * `parse_all_datasets` の `$NEXTDATA` 解釈の修正（`_next_base`）。
    ref_fcs.py は絶対オフセットとして読んでいたが、標準は「現在のデータセットの
    先頭からの相対」。★ここだけは意図的に移植元と挙動が違う（3本以上の連鎖で
    ref_fcs.py は壊れる）。単一データセット（実データ17本は全て $NEXTDATA=0）
    では結果は完全に同一。

パース挙動（デコード結果）は、上の $NEXTDATA 連鎖を除いて移植前後で同一。

Dependencies: numpy only (stdlib otherwise).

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
    parse_fcs(path_or_bytes, dataset=0)        -> FCSDataset
    parse_all_datasets(path_or_bytes)          -> list[FCSDataset]
    keyword(text, name)                        -> str | None
    classify_channels(ds)                      -> list[ChannelMeta]
    file_sha256(path)                          -> str
    data_segment_md5(ds)                       -> str
"""

from __future__ import annotations

import hashlib
import io
import os
import re
import struct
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
    data: np.ndarray                # shape (n_events, n_par), float64
    channels: list                  # list of dicts per parameter
    header: dict
    offsets: dict
    nextdata: int
    raw_data_bytes: int             # actual byte length of the DATA segment used
    warnings: list = field(default_factory=list)
    # --- 移植時に追加（§8.1 P8/P9: 二重エクスポート検出） -------------------
    data_md5: str = ""              # DATA セグメント "生バイト" の MD5
    source_path: str | None = None  # パス由来なら絶対パス、bytes 由来なら None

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

    def spillover(self):
        """Return (labels, matrix ndarray) or None."""
        for key in ("$SPILLOVER", "SPILLOVER", "$SPILL", "SPILL"):
            if key in self.text:
                return _parse_spillover(self.text[key])
        return None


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
        key = k.decode("utf-8", "replace").strip()
        val = v.decode("utf-8", "replace")
        if key:
            out[key] = val
    if len(tokens) % 2:
        # dangling key with no value -- record it as empty rather than lose it
        last = tokens[-1].decode("utf-8", "replace").strip()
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
    return arr.astype(np.float64)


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

def _read_segment(buf: bytes, begin: int, end: int) -> bytes:
    """FCS offsets are inclusive of the last byte."""
    if end < begin:
        return b""
    return buf[begin:end + 1]


def _parse_one(buf: bytes, base: int, apply_log: bool, apply_gain: bool):
    hdr = _parse_header(buf, base)
    version = hdr["version"]

    t_begin = base + hdr["text_begin"]
    t_end = base + hdr["text_end"]
    text_primary = _split_text(_read_segment(buf, t_begin, t_end))

    # supplemental TEXT
    text_supp = {}
    sb = text_primary.get("$BEGINSTEXT")
    se = text_primary.get("$ENDSTEXT")
    try:
        sb_i, se_i = int(sb), int(se)
    except (TypeError, ValueError):
        sb_i = se_i = 0
    if sb_i and se_i and se_i > sb_i:
        text_supp = _split_text(_read_segment(buf, base + sb_i, base + se_i))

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
    tot = int(float(text.get("$TOT", 0)))
    data_seg = _read_segment(buf, base + d_begin, base + d_end)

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
        analysis = _split_text(_read_segment(buf, base + a_begin, base + a_end))

    # ---- channel metadata ------------------------------------------------
    channels = []
    for i in range(par):
        p = i + 1
        channels.append({
            "index": p,
            "name": text.get("$P%dN" % p, "P%d" % p),
            "stain": text.get("$P%dS" % p, ""),
            "B": int(float(text.get("$P%dB" % p, 32))),
            "R": _num(text.get("$P%dR" % p), None),
            "E": _pne(text.get("$P%dE" % p)),
            "G": _num(text.get("$P%dG" % p), 1.0),
            "V": text.get("$P%dV" % p, ""),
            "D": text.get("P%dDISPLAY" % p, text.get("$P%dD" % p, "")),
        })

    arr = _decode_data(data_seg, text, par, tot, warnings)
    if apply_log:
        arr = _apply_log_scale(arr, channels)
    if apply_gain:
        g = np.array([c["G"] if c["G"] else 1.0 for c in channels], dtype=np.float64)
        if not np.allclose(g, 1.0):
            arr = arr / g

    try:
        nextdata = int(text.get("$NEXTDATA", "0").strip())
    except ValueError:
        nextdata = 0

    ds = FCSDataset(
        version=version,
        text=text,
        text_primary=text_primary,
        text_supplemental=text_supp,
        analysis=analysis,
        data=arr,
        channels=channels,
        header=hdr,
        offsets={"text": (t_begin, t_end),
                 "stext": (base + sb_i, base + se_i) if sb_i else None,
                 "data": (base + d_begin, base + d_end),
                 "data_offset_source": src,
                 "analysis": (base + a_begin, base + a_end) if a_end > a_begin else None},
        nextdata=nextdata,
        raw_data_bytes=len(data_seg),
        warnings=warnings,
        # data_seg はここでしか手元に無いので、この場でハッシュを取る。
        # デコード結果ではなく "生バイト" を見るのが要点（§8.1 P9）。
        data_md5=hashlib.md5(data_seg).hexdigest(),
    )
    return ds


def _source_path(src) -> str | None:
    """src がパス由来なら絶対パスを返す（bytes / file-like なら None）。"""
    if isinstance(src, (bytes, bytearray, memoryview)) or hasattr(src, "read"):
        return None
    try:
        return os.path.abspath(os.fspath(src))
    except TypeError:
        return None


def _looks_like_header(buf: bytes, base: int) -> bool:
    """``base`` から FCS の HEADER が始まっているか。magic だけを見る。

    ``_parse_header`` が受け付ける条件（58 バイト以上あって 'FCS' で始まる）と
    同じ判定にしてある。
    """
    if base < 0 or base + 58 > len(buf):
        return False
    return buf[base:base + 3].upper() == b"FCS"


def _next_base(buf: bytes, base: int, ds: FCSDataset) -> int | None:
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
    if _looks_like_header(buf, rel):
        return rel
    if nxt != rel and _looks_like_header(buf, nxt):
        ds.warnings.append(
            "$NEXTDATA=%d: 相対オフセット (%d) に HEADER が無いので"
            "絶対オフセットとして読んだ" % (nxt, rel))
        return nxt
    if rel >= len(buf):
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
        nxt = _next_base(buf, base, ds)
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
# §4.1 アダプタ層（移植で新規に追加した部分。ここから下がアプリ固有）
# --------------------------------------------------------------------------

@dataclass(frozen=True)
class ChannelMeta:
    """1チャネルの正規化メタデータ（ARCHITECTURE.md §4.1）。

    index は **data 配列の 0 始まり列インデックス**。
    FCS の $PnN の n（1始まり）とは違うので注意（index + 1 == n）。
    """
    index: int                      # data の列インデックス（0始まり）
    name: str                       # $PnN
    stain: str | None               # $PnS（空文字は None に正規化）
    pnr: float                      # $PnR = 262144.0（飽和値は 262143 = PnR-1）
    pnb: int                        # $PnB = 32
    pne: tuple[float, float]        # $PnE = (0.0, 0.0) ならリニア保存
    pnv: float | None               # $PnV 検出器電圧
    is_scatter: bool
    is_time: bool
    is_fluor: bool


def keyword(text: dict, name: str, default: str | None = None) -> str | None:
    """TEXT からキーワードを引く。'$' の有無を両方見る（§8.1 P5）。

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


def classify_channels(ds: FCSDataset) -> list[ChannelMeta]:
    """$PnN からスキャッタ / 蛍光 / Time を判定する（§4.1）。

    is_time   : 名前が 'Time'（大小無視）
    is_scatter: 名前が FSC/SSC で始まる
    is_fluor  : それ以外。ただし $SPILLOVER のラベルに載っていればそれを正とする

    ★列インデックスのハードコードは禁止（§8.1 P6）。列の解決は必ずこの関数と
      $PnN 名を通すこと。実データは 0-5 が scatter / 6-17 が蛍光 / 18 が Time
      という並びだが、これに依存したコードを書かない。
    """
    sp = ds.spillover()
    sp_labels: set[str] = set()
    if sp is not None and sp[0]:
        sp_labels = {str(x).strip() for x in sp[0]}

    out: list[ChannelMeta] = []
    for j, ch in enumerate(ds.channels):
        name = str(ch["name"]).strip()
        is_time = name.lower() == "time"
        upper = name.upper()
        is_scatter = upper.startswith("FSC") or upper.startswith("SSC")
        is_fluor = not (is_time or is_scatter)
        # $SPILLOVER のラベルに載っているチャネルは無条件に蛍光とみなす。
        # （ラベルは 'Alexa 488-A' のように空白を含むので strip 一致で見る）
        if name in sp_labels:
            is_fluor, is_scatter, is_time = True, False, False
        stain = ch.get("stain") or None
        pnv = _num(ch.get("V"), None)
        pnr = ch.get("R")
        out.append(ChannelMeta(
            index=j,
            name=name,
            stain=stain.strip() if isinstance(stain, str) else stain,
            pnr=float(pnr) if pnr is not None else 0.0,
            pnb=int(ch.get("B", 32)),
            pne=(float(ch["E"][0]), float(ch["E"][1])),
            pnv=pnv,
            is_scatter=is_scatter,
            is_time=is_time,
            is_fluor=is_fluor,
        ))
    return out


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
    """DATA セグメント **生バイト** のみの MD5（§8.1 P8/P9）。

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
        seg = fh.read(end - begin + 1)      # オフセットは終端を含む（§8.1 P3）
    return hashlib.md5(seg).hexdigest()


# --------------------------------------------------------------------------
# self-test: round-trip synthetic files for every supported code path
# --------------------------------------------------------------------------

def _build_fcs(version, datatype, byteord, arr, pnb=None, pnr=None, pne=None,
               delim=b"/", extra=None, zero_header_offsets=False,
               use_stext=False, nextdata_payload=None):
    """Construct a minimal but standards-conformant FCS file in memory."""
    n_ev, par = arr.shape
    pnb = pnb or [{"F": 32, "D": 64}.get(datatype, 32)] * par
    pnr = pnr or [262144] * par
    pne = pne or [(0, 0)] * par
    little = _byteord_is_little(byteord)

    kv = {"$BEGINANALYSIS": "0", "$ENDANALYSIS": "0",
          "$BYTEORD": byteord, "$DATATYPE": datatype, "$MODE": "L",
          "$NEXTDATA": "0", "$PAR": str(par), "$TOT": str(n_ev)}
    for i in range(par):
        kv["$P%dN" % (i + 1)] = "CH%d" % (i + 1)
        kv["$P%dB" % (i + 1)] = str(pnb[i])
        kv["$P%dR" % (i + 1)] = str(pnr[i])
        kv["$P%dE" % (i + 1)] = "%g,%g" % pne[i]
    if extra:
        kv.update(extra)

    # encode DATA
    if datatype == "F":
        payload = arr.astype("<f4" if little else ">f4").tobytes()
    elif datatype == "D":
        payload = arr.astype("<f8" if little else ">f8").tobytes()
    elif datatype == "I":
        chunks = []
        for r in range(n_ev):
            for j in range(par):
                b = pnb[j]
                v = int(arr[r, j])
                nb = b // 8
                chunks.append(v.to_bytes(nb, "little" if little else "big"))
        payload = b"".join(chunks)
    elif datatype == "A":
        payload = b",".join(b"%g" % v for v in arr.ravel())
    else:
        raise ValueError(datatype)

    # iterate to a fixed point on offsets
    text_begin = 256
    stext_kv = {}
    if use_stext:
        stext_kv = {"$SUPPKEY": "suppvalue", "$SUPPKEY2": "another"}

    for _ in range(8):
        def render(d):
            out = bytearray(delim)
            for k, v in d.items():
                out += k.encode().replace(delim, delim * 2) + delim
                out += v.encode().replace(delim, delim * 2) + delim
            return bytes(out)

        prim = render(kv)
        text_end = text_begin + len(prim) - 1
        stext = render(stext_kv) if stext_kv else b""
        stext_begin = text_end + 1 if stext else 0
        stext_end = stext_begin + len(stext) - 1 if stext else 0
        data_begin = (stext_end + 1) if stext else (text_end + 1)
        data_end = data_begin + len(payload) - 1
        newkv = dict(kv)
        newkv["$BEGINDATA"] = str(data_begin)
        newkv["$ENDDATA"] = str(data_end)
        newkv["$BEGINSTEXT"] = str(stext_begin)
        newkv["$ENDSTEXT"] = str(stext_end)
        if nextdata_payload is not None:
            newkv["$NEXTDATA"] = str(data_end + 1)
        if newkv == kv:
            break
        kv = newkv

    hdr = bytearray(b" " * text_begin)
    hdr[0:6] = version.ljust(6).encode()
    def put(v, a, b):
        hdr[a:b] = str(v).rjust(b - a).encode()
    put(text_begin, 10, 18)
    put(text_end, 18, 26)
    put(0 if zero_header_offsets else data_begin, 26, 34)
    put(0 if zero_header_offsets else data_end, 34, 42)
    put(0, 42, 50)
    put(0, 50, 58)

    out = bytes(hdr) + prim + stext + payload
    assert len(out) == data_end + 1, (len(out), data_end + 1)
    if nextdata_payload is not None:
        out = out + nextdata_payload
    return out


def _selftest():
    rng = np.random.default_rng(7)
    ok = 0

    # 1. float32 little / big endian, FCS3.1
    a = (rng.random((50, 6)) * 1000 - 200).astype(np.float32).astype(np.float64)
    for bo in ("1,2,3,4", "4,3,2,1"):
        b = _build_fcs("FCS3.1", "F", bo, a)
        d = parse_fcs(b)
        assert d.data.shape == (50, 6)
        assert np.allclose(d.data, a, atol=1e-4), bo
        ok += 1

    # 2. float64
    a2 = rng.random((30, 4)) * 1e5 - 5e4
    for bo in ("1,2,3,4,5,6,7,8", "8,7,6,5,4,3,2,1"):
        d = parse_fcs(_build_fcs("FCS3.0", "D", bo, a2))
        assert np.allclose(d.data, a2), bo
        ok += 1

    # 3. integer, uniform 16-bit, both endians, with $PnR mask (R=1024 -> 10 bits)
    ai = rng.integers(0, 1024, size=(40, 5)).astype(np.float64)
    for bo in ("1,2,3,4", "4,3,2,1"):
        d = parse_fcs(_build_fcs("FCS2.0", "I", bo, ai, pnb=[16] * 5,
                                 pnr=[1024] * 5))
        assert np.array_equal(d.data, ai), bo
        ok += 1
    # masking actually bites: store 1023+2048 but R=1024 -> low 10 bits kept
    big = np.full((5, 2), 3071.0)
    d = parse_fcs(_build_fcs("FCS3.0", "I", "1,2,3,4", big, pnb=[16] * 2,
                             pnr=[1024] * 2))
    assert np.all(d.data == 1023.0), d.data[:1]
    ok += 1

    # 4. integer, mixed bit widths (8/16/32), both endians
    mixed = np.stack([rng.integers(0, 256, 25),
                      rng.integers(0, 65536, 25),
                      rng.integers(0, 2 ** 20, 25)], axis=1).astype(np.float64)
    for bo in ("1,2,3,4", "4,3,2,1"):
        d = parse_fcs(_build_fcs("FCS3.1", "I", bo, mixed, pnb=[8, 16, 32],
                                 pnr=[256, 65536, 2 ** 20]))
        assert np.array_equal(d.data, mixed), (bo, d.data[:2], mixed[:2])
        ok += 1

    # 5. ASCII datatype
    aa = np.round(rng.random((12, 3)) * 100, 0)
    d = parse_fcs(_build_fcs("FCS3.0", "A", "1,2,3,4", aa))
    assert np.allclose(d.data, aa)
    ok += 1

    # 6. HEADER offsets zeroed -> $BEGINDATA/$ENDDATA fallback
    d = parse_fcs(_build_fcs("FCS3.1", "F", "1,2,3,4", a, zero_header_offsets=True))
    assert np.allclose(d.data, a, atol=1e-4)
    assert d.offsets["data_offset_source"] == "$BEGINDATA/$ENDDATA"
    ok += 1

    # 7. supplemental TEXT
    d = parse_fcs(_build_fcs("FCS3.1", "F", "1,2,3,4", a, use_stext=True))
    assert d.text["$SUPPKEY"] == "suppvalue" and d.text_supplemental
    assert "$SUPPKEY" not in d.text_primary
    ok += 1

    # 8. delimiter escaping: value containing the delimiter, doubled
    d = parse_fcs(_build_fcs("FCS3.1", "F", "1,2,3,4", a, delim=b"/",
                             extra={"$CYT": "A/B/C", "WEIRD/KEY": "x"}))
    assert d.text["$CYT"] == "A/B/C", d.text["$CYT"]
    assert d.text["WEIRD/KEY"] == "x"
    ok += 1
    # non-'/' delimiter too
    d = parse_fcs(_build_fcs("FCS3.0", "F", "1,2,3,4", a, delim=b"\x0c",
                             extra={"$CYT": "form\x0cfeed"}))
    assert d.text["$CYT"] == "form\x0cfeed"
    ok += 1

    # 9. $PnE log storage round trip: stored x -> 10**(f1*x/R)*f2
    f1, f2, R = 4.0, 1.0, 1024.0
    stored = rng.integers(0, 1024, size=(20, 2)).astype(np.float64)
    expect = 10.0 ** (f1 * stored / R) * f2
    d = parse_fcs(_build_fcs("FCS2.0", "I", "1,2,3,4", stored, pnb=[16] * 2,
                             pnr=[int(R)] * 2, pne=[(f1, f2)] * 2))
    assert np.allclose(d.data, expect), (d.data[:2], expect[:2])
    # f2 == 0 must be treated as 1.0
    d = parse_fcs(_build_fcs("FCS2.0", "I", "1,2,3,4", stored, pnb=[16] * 2,
                             pnr=[int(R)] * 2, pne=[(f1, 0)] * 2))
    assert np.allclose(d.data, expect)
    # apply_log=False leaves raw
    d = parse_fcs(_build_fcs("FCS2.0", "I", "1,2,3,4", stored, pnb=[16] * 2,
                             pnr=[int(R)] * 2, pne=[(f1, f2)] * 2), apply_log=False)
    assert np.array_equal(d.data, stored)
    ok += 1

    # 10. $NEXTDATA chaining
    # ★3本つなぐ。2本だと base=0 のせいで $NEXTDATA を絶対と誤読しても通って
    #   しまい、_next_base の相対解釈を検証できない（3本目で初めて差が出る）。
    a3 = (rng.random((17, 6)) * 500).astype(np.float32).astype(np.float64)
    third = _build_fcs("FCS3.1", "F", "1,2,3,4", a3)
    second = _build_fcs("FCS3.1", "F", "1,2,3,4", a2.astype(np.float32).astype(np.float64),
                        nextdata_payload=third)
    first = _build_fcs("FCS3.1", "F", "1,2,3,4", a, nextdata_payload=second)
    dss = parse_all_datasets(first)
    assert len(dss) == 3, len(dss)
    assert np.allclose(dss[0].data, a, atol=1e-4)
    assert np.allclose(dss[1].data, a2, atol=1e-1)
    assert np.allclose(dss[2].data, a3, atol=1e-4)
    assert all(not d.warnings for d in dss), [d.warnings for d in dss]
    ok += 1

    # 11. spillover parsing
    sp = "3,A,B,C,1,0.1,0.02,0,1,0.05,0,0,1"
    d = parse_fcs(_build_fcs("FCS3.1", "F", "1,2,3,4", a, extra={"$SPILLOVER": sp}))
    labels, M = d.spillover()
    assert labels == ["A", "B", "C"] and M.shape == (3, 3) and M[0, 1] == 0.1
    ok += 1
    # labels containing spaces + E-notation values (real BD FACSuite form)
    sp2 = ("2,Alexa 488-A,V500-C-A,1,1.08321637480827E-05,"
           "2.66715651378036E-05,1")
    labels, M = _parse_spillover(sp2)
    assert labels == ["Alexa 488-A", "V500-C-A"], labels
    assert M.shape == (2, 2) and abs(M[0, 1] - 1.08321637480827e-05) < 1e-18
    ok += 1
    # whitespace-separated fallback (no commas anywhere)
    labels, M = _parse_spillover("2 A B 1 0.5 0.25 1")
    assert labels == ["A", "B"] and M[1, 0] == 0.25
    ok += 1

    print("ref_fcs self-test: %d checks passed" % ok)


if __name__ == "__main__":
    _selftest()
