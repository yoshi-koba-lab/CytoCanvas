"""FCS3.1 の書き出し（`POST /api/export/fcs` 専用）。

読み込みは `core/fcs.py`（flowio とビット一致検証済み）が担当。ここは
**書き出し専用**の最小実装で、core は一切変更しない。

守る規約:
- オフセットは終端バイトを **含む**（`end - begin + 1` が長さ）
- HEADER の8桁欄に入らないオフセットは `0` にして `$BEGINDATA`/`$ENDDATA` に載せる
  （FCS3.1 の規定）
- 区切り文字が値に含まれる場合は2連続にしてリテラル化する
- `APPLY COMPENSATION` は **書かない**（読み手を誤らせる）
"""

from __future__ import annotations

from typing import Any, Iterable, Sequence

import numpy as np

_DELIM = "|"
_OFFSET_WIDTH = 12          # $BEGINDATA / $ENDDATA のゼロ埋め幅（2パス用に固定）
_TEXT_START = 256           # HEADER(58B) の後ろに余白を置く


def _esc(s: Any, delim: str) -> str:
    return str(s).replace(delim, delim * 2)


def _text_bytes(pairs: Sequence[tuple[str, Any]], delim: str) -> bytes:
    out = [delim]
    for k, v in pairs:
        out.append(_esc(k, delim))
        out.append(delim)
        out.append(_esc(v, delim))
        out.append(delim)
    return "".join(out).encode("utf-8")


def _spillover_string(names: Sequence[str], S: np.ndarray) -> str:
    """$SPILLOVER 文字列。★カンマのみで区切る（ラベルが空白を含む）。"""
    n = len(names)
    parts = [str(n)] + list(names)
    for i in range(n):
        for j in range(n):
            parts.append(f"{float(S[i, j]):.6g}")
    return ",".join(parts)


def _plain(v: Any) -> str:
    """桁を落とさずに数を書く（``:g`` は 2^32 を 4.29497e+09 にしてしまう）。"""
    v = float(v)
    return str(int(v)) if v.is_integer() else repr(v)


def write_fcs(data: np.ndarray,
              channels: Sequence[dict[str, Any]],
              extra_text: dict[str, Any] | None = None,
              spillover: tuple[Sequence[str], np.ndarray] | None = None,
              delim: str = _DELIM) -> bytes:
    """(N, PAR) の配列を FCS3.1（$DATATYPE=F / float32 LE）で直列化する。

    channels の各要素: ``{"name", "stain", "pnr", "pnv", "pns"}``（name 以外は任意）
    """
    arr = np.ascontiguousarray(np.asarray(data, dtype="<f4"))
    if arr.ndim != 2:
        raise ValueError(f"data は (N, PAR) の2次元配列であること: shape={arr.shape}")
    n_events, par = arr.shape
    if par != len(channels):
        raise ValueError(f"列数 {par} と channels {len(channels)} が一致しない")
    data_bytes = arr.tobytes(order="C")

    pairs: list[tuple[str, Any]] = [
        ("$BEGINANALYSIS", "0"),
        ("$ENDANALYSIS", "0"),
        ("$BEGINSTEXT", "0"),
        ("$ENDSTEXT", "0"),
        ("$BEGINDATA", "0" * _OFFSET_WIDTH),
        ("$ENDDATA", "0" * _OFFSET_WIDTH),
        ("$BYTEORD", "1,2,3,4"),
        ("$DATATYPE", "F"),
        ("$MODE", "L"),
        ("$NEXTDATA", "0"),
        ("$PAR", str(par)),
        ("$TOT", str(n_events)),
    ]
    for i, ch in enumerate(channels, start=1):
        pairs.append((f"$P{i}N", ch.get("name", f"P{i}")))
        pairs.append((f"$P{i}B", "32"))
        pairs.append((f"$P{i}E", "0,0"))
        pairs.append((f"$P{i}R", _plain(ch.get("pnr", 262144.0))))
        stain = ch.get("stain") or ch.get("pns")
        if stain:
            pairs.append((f"$P{i}S", stain))
        if ch.get("pnv") is not None:
            pairs.append((f"$P{i}V", f"{float(ch['pnv']):g}"))

    if spillover is not None:
        names, S = spillover
        if len(names):
            pairs.append(("$SPILLOVER", _spillover_string(names,
                                                          np.asarray(S, dtype=float))))

    for k, v in (extra_text or {}).items():
        if v is None:
            continue
        ku = str(k).upper()
        if ku == "APPLY COMPENSATION" or ku == "$APPLY COMPENSATION":
            continue                      # ★書かない
        pairs.append((str(k), v))

    def build(begin: int, end: int) -> bytes:
        subst = []
        for k, v in pairs:
            if k == "$BEGINDATA":
                v = str(begin).zfill(_OFFSET_WIDTH)
            elif k == "$ENDDATA":
                v = str(end).zfill(_OFFSET_WIDTH)
            subst.append((k, v))
        return _text_bytes(subst, delim)

    seg = build(0, 0)
    text_begin = _TEXT_START
    text_end = text_begin + len(seg) - 1
    data_begin = text_end + 1
    data_end = data_begin + len(data_bytes) - 1
    seg = build(data_begin, data_end)       # 幅固定なので長さは変わらない
    assert text_end == text_begin + len(seg) - 1

    def hdr(v: int) -> bytes:
        s = str(v)
        if len(s) > 8:
            s = "0"                         # 8桁に入らない → $BEGINDATA/$ENDDATA を正とする
        return s.rjust(8).encode("ascii")

    header = b"FCS3.1" + b"    "
    header += hdr(text_begin) + hdr(text_end) + hdr(data_begin) + hdr(data_end)
    header += hdr(0) + hdr(0)
    pad = b" " * (text_begin - len(header))
    return header + pad + seg + data_bytes


def channels_from_meta(channels: Iterable[Any]) -> list[dict[str, Any]]:
    """`core.channels.ChannelMeta` の列 → write_fcs の channels 形式。"""
    out = []
    for c in channels:
        # ★書くのはリニアに直した値なので、$PnR も目盛りの上限（リニア値）を書く
        out.append({"name": c.name, "stain": c.stain, "pnr": c.top, "pnv": c.pnv})
    return out
