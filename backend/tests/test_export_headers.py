"""書き出しの ``Content-Disposition`` が日本語の tube 名で壊れないこと。

★HTTP ヘッダは **latin-1 しか通らない**。`str.isalnum()` は日本語も True を
  返すので、素朴なサニタイズだと日本語の tube 名がそのままヘッダに載り、
  `UnicodeEncodeError` で **500** になる（CSV / PNG / FCS が全滅する）。
  ASCII の ``filename`` と UTF-8 の ``filename*``（RFC 5987）を両方出すこと。

実データを使わない純粋な単体テスト。
"""

from __future__ import annotations

import pytest

from api.export import _disposition, _safe_name
from api.export_page import _disposition as _page_disposition
from api.export_page import _safe_name as _page_safe_name

# 実際に出てくる名前（tube 名・ゲート名は日本語で付けられる）
NAMES = [
    "Tube_001",
    "全イベント",
    "CD45陽性_リンパ球.csv",
    "P1／P2",
    "Ａ４８８",          # 全角英数（isalnum() が True になる）
    "µ-tube",             # latin-1 に有るが ASCII に無い
    "emoji🧫",
    "  ",
    "...",
    "",
]


@pytest.mark.parametrize("name", NAMES)
def test_safe_name_is_pure_ascii(name: str) -> None:
    out = _safe_name(name)
    assert out.isascii()
    out.encode("latin-1")            # ここで落ちなければヘッダに載る


@pytest.mark.parametrize("name", NAMES)
def test_disposition_is_latin1_encodable(name: str) -> None:
    """★これが本体の回帰テスト。ヘッダ全体が latin-1 で符号化できること。"""
    h = _disposition(f"{name}.csv")
    h.encode("latin-1")
    assert h.startswith("attachment; filename=")
    assert "filename*=UTF-8''" in h


@pytest.mark.parametrize("name", NAMES)
def test_page_disposition_is_latin1_encodable(name: str) -> None:
    h = _page_disposition(name, "png")
    h.encode("latin-1")
    assert "filename*=UTF-8''" in h


def test_ascii_names_survive_readably() -> None:
    """ASCII の名前は今までどおりそのまま出る（既存の挙動を変えない）。"""
    assert _safe_name("Tube_001_analysis.csv") == "Tube_001_analysis.csv"
    assert 'filename="Tube_001.fcs"' in _disposition("Tube_001.fcs")
    assert _page_safe_name("layout-1") == "layout-1"


def test_utf8_part_carries_the_real_name() -> None:
    """日本語は落とさず filename* 側で運ぶ（ダウンロード名が化けない）。"""
    h = _disposition("全イベント.csv")
    assert "%E5%85%A8%E3%82%A4%E3%83%99%E3%83%B3%E3%83%88" in h
    # ASCII 側は伏せ字になるが、空にはしない（ブラウザが名前無しにしない）
    assert 'filename=""' not in h


@pytest.mark.parametrize("name,want", [
    ("全イベント.csv", "export.csv"),         # 名前が全部落ちても拡張子は残す
    ("Tube_001.fcs", "Tube_001.fcs"),
    ("CD45陽性.png", "CD45.png"),          # 末尾の伏せ字は落とす
    ("陽性CD45.png", "CD45.png"),          # 先頭の伏せ字も落とす
    ("noext", "noext"),
    ("", "export"),
    ("...", "export"),
])
def test_ascii_fallback_keeps_the_extension(name: str, want: str) -> None:
    """★拡張子まで削ると拡張子無しのファイルが落ちてくる（開けない）。"""
    assert f'filename="{want}"' in _disposition(name)


def test_empty_name_falls_back() -> None:
    assert _safe_name("") == ""
    assert 'filename="export"' in _disposition("")
