"""ほかの人から受け取ったファイルを、そのまま信じないための検査。

- ゲートの色は、画面と書き出す図の中に差し込まれる。色のふりをした命令を混ぜられないように、
  どこから来た文字列でも ``#rrggbb`` か ``None`` にそろえる。
- ZIP は、小さくても、広げると何十 GB にもなるように作れる。縮み方が普通でないものは、
  広げる前に断る。
"""

from __future__ import annotations

import os
import re
import zipfile
from typing import Any, Mapping

from PIL import ImageColor

#: 8 桁は ``#AARRGGBB``（BD FACSuite の書き方）。透け具合は使わない。
_HEX = re.compile(r"#(?:[0-9a-fA-F]{2})?([0-9a-fA-F]{6})")

#: 広げた大きさがこれより小さければ、縮み方は問わない。
_ALWAYS_OK = 64 << 20
#: 数字や文章が縮むのは、せいぜい数十分の1。作り物は千分の1になる。
_MAX_RATIO = 200


def gate_color(value: Any) -> str | None:
    """``#rrggbb``。色の名前（``Tomato`` など）も読む。読めなければ None（並びの順の色になる）。"""
    if not isinstance(value, str):
        return None
    if hit := _HEX.fullmatch(value):
        return f"#{hit[1].lower()}"
    if value.isascii() and value.isalpha():
        try:
            return "#{:02x}{:02x}{:02x}".format(*ImageColor.getrgb(value)[:3])
        except ValueError:
            pass
    return None


def clean_gate(gate: Mapping[str, Any]) -> dict[str, Any]:
    """書類のゲートの写し。色だけをそろえる。"""
    return {**gate, "color": gate_color(gate["color"])} if "color" in gate else dict(gate)


def member_info(z: zipfile.ZipFile, member: str | zipfile.ZipInfo) -> zipfile.ZipInfo:
    """広げてよい中身か確かめる（だめなら ``BadZipFile``）。

    ``zipfile`` は、索引に書かれた大きさまでしか広げない。だから索引だけを見ればよい。
    """
    info = member if isinstance(member, zipfile.ZipInfo) else z.getinfo(member)
    if info.file_size > max(_ALWAYS_OK, _MAX_RATIO * info.compress_size):
        raise zipfile.BadZipFile(
            f"{os.path.basename(info.filename)} は、広げると {info.file_size / (1 << 30):.1f} GB になる。"
            "壊れているか、細工されたファイルなので開かない")
    return info


def read_member(z: zipfile.ZipFile, member: str | zipfile.ZipInfo) -> bytes:
    return z.read(member_info(z, member))
