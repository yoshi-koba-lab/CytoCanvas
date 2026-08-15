"""/api/export/page — レイアウト1ページまるごとの書き出し（PNG / SVG / PDF）。

FlowJo の「レイアウト（ワークシート）」に相当する **gating strategy 図** を、
フロントを一切開かずにサーバ側だけで焼く。バッチ処理・自動レポート用。

設計:
- 密度は既存の :func:`api.plot.build_grid`（binning）をタイルごとに回して作る。
  ★キャッシュ（:class:`api.plot.BatchCache`）は**ページ全体で1つ**を渡す。
    24 枚が同じサンプル・同じチャネルを使うので、渡さないと display 変換（O(N)）
    とゲートのマスク（unpackbits も O(N)）をタイルの数だけやり直すことになる。
  ★matplotlib は使わない。ラスタは Pillow、ベクタは自前の SVG 文字列。
- 版面（余白・文字サイズ）と注記の文言は ``shared/page-layout.json``。
  frontend/src/layout/exportPage.ts も同じファイルを読む（数値・文言をここに
  書かない）。目盛りは ``shared/axis-ticks.json``、色は ``shared/colormaps.json``。
- タイル1枚 = 2次元プロット + 枠 + 目盛り + 軸ラベル + タイトル + 統計 + ゲート輪郭。
- 同じレイアウト計算を PNG（Pillow）と SVG（テキスト）の2つの Painter に流す。
  → 出力形式で図がずれない。PDF は PNG 画像を Pillow の PDF 保存に流すだけ。
- SVG は **ゲート輪郭・枠・目盛り・文字がベクタ**、密度だけ埋め込み PNG（論文 fig 用）。

座標の約束:
- ゲート頂点は analysis space（§3.1）。display space へは軸ごとの exact 変換で写す。
- ビン座標 → 画像: row = bins-1-iy, col = ix（§4.6 bin2d と同じ）。

★元ファイルは読むだけ。書き出しは常にレスポンスのバイト列（罠 R14）。
"""

from __future__ import annotations

import base64
import importlib.util
import io
import json
import math
import os
import re
import threading
import urllib.parse
from dataclasses import dataclass
from functools import lru_cache
from typing import Any, Literal, Sequence

import numpy as np
from fastapi import APIRouter, Response

from core import binning as core_binning
from core import gating as core_gating
from . import deps
from .models import AxisRequest, GridRequest, PlotBackground, Req
from .plot import BatchCache, build_grid

router = APIRouter(prefix="/api/export", tags=["export"])

# ---------------------------------------------------------------------------
# 版面と注記（shared/page-layout.json）
#
# ★数値と文言はここに書かない。``shared/page-layout.json`` を
#   frontend/src/layout/exportPage.ts と両方で読む（色を
#   ``shared/colormaps.json``、目盛りを ``shared/axis-ticks.json`` でやっているのと
#   同じ仕掛け）。片側だけ直して「同じ図の PNG と PDF で寸法・注記が違う」という
#   状態に戻さないため。
# ---------------------------------------------------------------------------
#: ``shared/page-layout.json`` の位置。**このファイルからの相対**で解決する。
PAGE_SPEC_PATH = os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "shared",
    "page-layout.json"))

#: shared/ が配布から抜けたときの最小構成（JSON と同じ値）。**書き出しを止めない**。
_FALLBACK_PAGE_SPEC: dict[str, Any] = {
    "pad": {"left": 54.0, "right": 12.0, "top": 22.0, "bottom": 40.0,
            "subtitle_h": 13.0},
    "tile": {"width": 320, "gap": 16, "margin": 20, "min_side": 120,
             "min_plot_side": 30, "square_plot": True},
    "font": {"title": 11.0, "subtitle": 9.0, "tick": 8.0, "axis": 9.5,
             "stats": 8.5, "gate": 8.5, "page_title": 15.0, "footer": 8.5},
    "annotation": {"pct_decimals": 1, "thousands_separator": ",",
                   "stats_n": "n = {n}",
                   "stats_pct_parent": "{pct}% of {parent}",
                   "gate_label": "{name} {pct}%",
                   "gate_label_no_pct": "{name}",
                   "root_parent_name": "all",
                   "unknown_parent_name": "parent"},
}

_PAGE_LOCK = threading.Lock()
_PAGE_CACHE: dict[str, Any] | None = None


def load_page_spec(path: str | None = None,
                   reload: bool = False) -> dict[str, Any]:
    """``shared/page-layout.json`` を読んでキャッシュする（プロセスで1回）。

    ファイルが無い / 壊れているときは :data:`_FALLBACK_PAGE_SPEC` に落ちる。
    **例外は投げない**（配布時に shared/ が欠けても書き出しが全滅しない）。
    """
    global _PAGE_CACHE
    with _PAGE_LOCK:
        if _PAGE_CACHE is not None and not reload and path is None:
            return _PAGE_CACHE
        p = path or PAGE_SPEC_PATH
        try:
            with open(p, encoding="utf-8") as f:
                out = _parse_page_spec(json.load(f))
            out.update({"source": p, "fallback": False, "error": None})
        except Exception as exc:
            out = {k: dict(v) for k, v in _FALLBACK_PAGE_SPEC.items()}
            out.update({"source": None, "fallback": True,
                        "error": f"{type(exc).__name__}: {exc}"})
        if path is None:
            _PAGE_CACHE = out
        return out


def _parse_page_spec(doc: dict[str, Any]) -> dict[str, Any]:
    """JSON を検証して使える形にする。★足りないキーを黙って既定値で埋めない。"""
    pad, tile, font = doc["pad"], doc["tile"], doc["font"]
    ann = doc["annotation"]
    if not tile["square_plot"]:
        # 正方形をやめると画面（PlotView）と /api/export/png と食い違う。
        raise ValueError("tile.square_plot=false は未対応（プロットは常に正方形）")
    for tpl, keys in (("stats_n", ("{n}",)),
                      ("stats_pct_parent", ("{pct}", "{parent}")),
                      ("gate_label", ("{name}", "{pct}")),
                      ("gate_label_no_pct", ("{name}",))):
        for k in keys:
            if k not in ann[tpl]:
                raise ValueError(f"annotation.{tpl} に {k} が無い: {ann[tpl]!r}")
    return {
        "pad": {k: float(pad[k])
                for k in ("left", "right", "top", "bottom", "subtitle_h")},
        "tile": {"width": int(tile["width"]), "gap": int(tile["gap"]),
                 "margin": int(tile["margin"]),
                 "min_side": int(tile["min_side"]),
                 "min_plot_side": int(tile["min_plot_side"]),
                 "square_plot": True},
        "font": {k: float(font[k]) for k in
                 ("title", "subtitle", "tick", "axis", "stats", "gate",
                  "page_title", "footer")},
        "annotation": {
            "pct_decimals": int(ann["pct_decimals"]),
            "thousands_separator": str(ann["thousands_separator"]),
            "stats_n": str(ann["stats_n"]),
            "stats_pct_parent": str(ann["stats_pct_parent"]),
            "gate_label": str(ann["gate_label"]),
            "gate_label_no_pct": str(ann["gate_label_no_pct"]),
            "root_parent_name": str(ann["root_parent_name"]),
            "unknown_parent_name": str(ann["unknown_parent_name"]),
        },
    }


#: import 時に1度だけ固めた仕様。以下の定数はここから引く（実行中に版面が
#: すり替わらないようにするため。差し替えを試すテストは load_page_spec を使う）。
_SPEC = load_page_spec()

# 版面（未スケールの pt。実画素は dpi_scale 倍）。★出所は shared/page-layout.json
PAD_LEFT = _SPEC["pad"]["left"]        # y 軸ラベル + 目盛りラベル
PAD_RIGHT = _SPEC["pad"]["right"]
PAD_TOP = _SPEC["pad"]["top"]          # タイトル1行
PAD_BOTTOM = _SPEC["pad"]["bottom"]
SUBTITLE_H = _SPEC["pad"]["subtitle_h"]

TILE_WIDTH_DEFAULT = _SPEC["tile"]["width"]
#: ★プロットが正方形で、かつ余白が無駄にならない高さ（副題なしのとき）。
#:  = (tile_width - PAD_LEFT - PAD_RIGHT) + PAD_TOP + PAD_BOTTOM = 316
#:  **決め打ちの 316 を書かない**。pad を変えたらここも自動で追随する。
#:  副題を出すページは PAD_TOP に SUBTITLE_H が乗るので、その分プロットが縮む
#:  （正方形は保たれる。:func:`_draw_tile` の min() 参照）。
TILE_HEIGHT_DEFAULT = int(round(
    TILE_WIDTH_DEFAULT - PAD_LEFT - PAD_RIGHT + PAD_TOP + PAD_BOTTOM))
GAP_DEFAULT = _SPEC["tile"]["gap"]
MARGIN_DEFAULT = _SPEC["tile"]["margin"]
MIN_TILE_SIDE = _SPEC["tile"]["min_side"]
MIN_PLOT_SIDE = _SPEC["tile"]["min_plot_side"]

FS_TITLE = _SPEC["font"]["title"]
FS_SUBTITLE = _SPEC["font"]["subtitle"]
FS_TICK = _SPEC["font"]["tick"]
FS_AXIS = _SPEC["font"]["axis"]
FS_STATS = _SPEC["font"]["stats"]
FS_GATE = _SPEC["font"]["gate"]
FS_PAGE_TITLE = _SPEC["font"]["page_title"]
FS_FOOTER = _SPEC["font"]["footer"]

INK = (20, 20, 20)
MUTED = (95, 95, 95)
GATE_DEFAULT = "#d81b60"
EDGE_STEPS = 24          # 多角形の1辺を折る数（非線形軸で辺が曲がる）
ELLIPSE_STEPS = 96

_GEOM_TYPES = {"rect", "polygon", "ellipse", "range", "quadrant"}


# ---------------------------------------------------------------------------
# リクエスト
# ---------------------------------------------------------------------------
class PageTileRequest(Req):
    """タイル1枚 = GridRequest + 見出し。"""

    sample_id: str
    x: AxisRequest
    y: AxisRequest
    gate_id: str | None = None
    bins: int | Literal["auto"] = 512
    sigma: float = 1.2
    comp_key: str | None = None
    show_outliers: bool = True
    max_outlier_points: int | None = 20000

    # ---- 配色（None = ページ既定を継承。1枚だけ色を変えたいときに使う）--------
    cmap: str | None = None                    # shared/colormaps.json の id
    reverse: bool | None = None                # LUT を逆順に
    background: PlotBackground | None = None   # "auto" は配色ごとの推奨背景

    title: str | None = None          # 既定: tube 名（root）/ ゲート名
    subtitle: str | None = None
    x_label: str | None = None        # 既定: チャネル名
    y_label: str | None = None
    gate_ids: list[str] | None = None  # 輪郭を描くゲート。None なら子ゲートを自動
    show_gates: bool = True
    show_stats: bool = True
    stats_lines: list[str] | None = None   # 明示指定（None なら n と % を自動）


class ExportPageRequest(Req):
    """ページ1枚の指定。

    ★**プロット（軸の内側）は tile_width / tile_height に関わらず常に正方形**。
      :func:`_draw_tile` が ``side = min(avail_w, avail_h)`` で辺を決め、余った側は
      中央に寄せる（画面の PlotView・/api/export/png と同じ規則）。
      ``tile_height`` の既定 :data:`TILE_HEIGHT_DEFAULT` は「その正方形がタイルに
      ぴったり収まる」高さ。それ以外の値を送っても図は崩れず、余りが中央寄せの
      余白になるだけ（実際に焼いた寸法は ``X-Plot-Size`` ヘッダで返す）。
    """

    tiles: list[PageTileRequest]
    cols: int = 2
    tile_width: int = TILE_WIDTH_DEFAULT    # タイル1枚の幅（余白込み・未スケール）
    tile_height: int = TILE_HEIGHT_DEFAULT  # = 幅からプロットを正方形にした高さ
    dpi_scale: float = 2.0            # 1x / 2x / 4x
    format: Literal["png", "svg", "pdf"] = "png"
    title: str | None = None
    footer: str | None = None
    gap: int = GAP_DEFAULT
    margin: int = MARGIN_DEFAULT
    dpi: int = 300                    # PNG / PDF のメタ情報
    show_arrows: bool = True          # 親 → 子 の矢印（同じ行のとき）
    background: str = "#ffffff"       # ★用紙の色（プロット領域ではない）
    filename: str | None = None

    # ---- 配色（ページ全体の既定。タイル側で個別に上書きできる）--------------
    #   ★``background`` は**用紙**の色として先に使われている名前なので、
    #     プロット領域の明暗は ``cmap_background`` という別名にする。
    #     （タイル側は用紙を持たないので素直に ``background`` でよい。）
    cmap: str = "flowjo"
    reverse: bool = False
    cmap_background: PlotBackground = "auto"


# ---------------------------------------------------------------------------
# 小道具
# ---------------------------------------------------------------------------
def _safe_name(s: str) -> str:
    """Content-Disposition に載せられる ASCII 名。

    ★`str.isalnum()` は日本語も True になる。HTTP ヘッダは latin-1 しか通らないので
      （日本語タイトル → UnicodeEncodeError で 500）、ASCII に落とす。
      本来の名前は filename*（RFC 5987）で別に送る。
    """
    out = "".join(
        c if (c.isascii() and (c.isalnum() or c in "-_.")) else "_" for c in s)
    return (out.strip("_.") or "layout")[:80]


def _disposition(base: str, ext: str) -> str:
    """ASCII の filename と UTF-8 の filename* を両方付ける。"""
    ascii_name = f"{_safe_name(base)}.{ext}"
    utf8 = urllib.parse.quote(f"{base}.{ext}", safe="")
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{utf8}"


def _hex_to_rgb(c: str | None, fallback: tuple[int, int, int] = INK
                ) -> tuple[int, int, int]:
    if not c:
        return fallback
    s = str(c).strip()
    if s.startswith("#"):
        s = s[1:]
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) != 6:
        return fallback
    try:
        return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
    except ValueError:
        return fallback


def _rgb_to_hex(c: tuple[int, int, int]) -> str:
    return "#%02x%02x%02x" % c


def _fmt_int(n: int) -> str:
    sep = _SPEC["annotation"]["thousands_separator"]
    return f"{int(n):,}".replace(",", sep) if sep != "," else f"{int(n):,}"


def _fmt_pct(v: float) -> str:
    return f"{float(v):.{_SPEC['annotation']['pct_decimals']}f}"


_PLACEHOLDER = re.compile(r"\{(\w+)\}")


def _annotate(key: str, **kw: str) -> str:
    """``shared/page-layout.json`` の雛形に値を差し込む。

    ★``str.format`` は使わない（ゲート名に ``{}`` が入っていると落ちるか、
      書式指定子として解釈される）。★**1回走査で置換する**。順に replace すると
      先に入れた値の中の ``{pct}`` を次の replace が拾ってしまう
      （ゲート名 ``"{pct}"`` が割合に化ける）。フロント側も同じ規則にすること。
    """
    tpl = _SPEC["annotation"][key]
    return _PLACEHOLDER.sub(lambda m: kw.get(m.group(1), m.group(0)), tpl)


def _parent_display_name(state: deps.SessionState,
                         gate: dict[str, Any] | None) -> str:
    """統計行に出す「親母集団の名前」。

    ★'parent' という語をそのまま焼かない。どの母集団に対する % なのかが
      図から読めなくなる（ブラウザ側の書き出しがこれをやっていた）。
    """
    ann = _SPEC["annotation"]
    parent = gate.get("parent") if gate else None
    if not parent:
        return ann["root_parent_name"]
    g = state.gates.get(parent)
    if g is None:
        return ann["unknown_parent_name"]
    return str(g.get("name") or parent)


def _gate_label_text(name: str, counts: dict[str, float] | None) -> str:
    """ゲート輪郭に添える文字（``"Cells 81.4%"`` / 件数が無ければ ``"Cells"``）。"""
    if not counts:
        return _annotate("gate_label_no_pct", name=name)
    return _annotate("gate_label", name=name,
                     pct=_fmt_pct(counts["pct_parent"]))


def _text_w(s: str, size: float) -> float:
    """文字幅のざっくり見積り（px）。

    ★PNG と SVG で **同じ値**を使う。実測に頼ると2つの出力でラベル位置がずれる。
    """
    w = 0.0
    for c in s:
        w += 1.0 if ord(c) > 0x2E80 else 0.56      # CJK は全角
    return w * size


def _overlaps(a: tuple[float, float, float, float],
              b: tuple[float, float, float, float]) -> bool:
    return not (a[2] <= b[0] or b[2] <= a[0] or a[3] <= b[1] or b[3] <= a[1])


_FONT_REGULAR = (
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc",
    "/System/Library/Fonts/Helvetica.ttc",
    "/Library/Fonts/Arial Unicode.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
)
_FONT_BOLD = (
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
)
# ★Arial Bold には日本語グリフが無い（□□□ になる）。CJK を含む文字列は
#   必ず CJK 用の一覧から選ぶ。SVG 側はブラウザのフォント選択に任せるので不要。
_FONT_CJK = (
    "/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
)
_FONT_CJK_BOLD = (
    "/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
)


def _has_cjk(s: str) -> bool:
    return any(ord(c) > 0x2E80 for c in s)      # _text_w の全角判定と同じ閾値


@lru_cache(maxsize=1)
def _font_has_superscript() -> bool:
    """上付き（10³ の '³'）を出せる TrueType が使えるか。

    ★``ImageFont.load_default`` は上付きグリフを持たない。実測で '³' も '漢' も
      同じ 6x9 の .notdef（□）になる。だから軸ラベルは、実フォントが見つかった
      ときだけ ``label``（10³）、無ければ ``label_plain``（'10K'）を焼く。
      SVG はブラウザのフォント選択に任せるので常に ``label``。
    """
    return any(os.path.exists(p) for p in _FONT_REGULAR)


@lru_cache(maxsize=64)
def _font(size: int, bold: bool = False, cjk: bool = False) -> Any:
    from PIL import ImageFont

    if cjk:
        paths = _FONT_CJK_BOLD if bold else _FONT_CJK
    else:
        paths = _FONT_BOLD if bold else _FONT_REGULAR
    for path in paths:
        if not os.path.exists(path):
            continue
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    try:
        return ImageFont.load_default(size)      # pillow 10.1+ はスケーラブル
    except TypeError:                            # pragma: no cover - 旧 pillow
        return ImageFont.load_default()


# ---------------------------------------------------------------------------
# Painter（PNG と SVG で同じレイアウト計算を共有する）
# ---------------------------------------------------------------------------
class _Painter:
    """描画バックエンドの共通インタフェース。座標は実画素（左上原点）。"""

    def raster(self, arr: np.ndarray, x: float, y: float,
               w: float, h: float) -> None:
        raise NotImplementedError

    def rect(self, x: float, y: float, w: float, h: float,
             stroke: tuple[int, int, int] | None = None,
             fill: tuple[int, int, int] | None = None, width: float = 1.0) -> None:
        raise NotImplementedError

    def line(self, x0: float, y0: float, x1: float, y1: float,
             stroke: tuple[int, int, int] = INK, width: float = 1.0) -> None:
        raise NotImplementedError

    def polyline(self, pts: Sequence[tuple[float, float]],
                 stroke: tuple[int, int, int] = INK, width: float = 1.0,
                 close: bool = False) -> None:
        raise NotImplementedError

    def polygon_fill(self, pts: Sequence[tuple[float, float]],
                     fill: tuple[int, int, int], alpha: float = 1.0) -> None:
        raise NotImplementedError

    def halo(self, x0: float, y0: float, x1: float, y1: float,
             alpha: float = 0.72, color: tuple[int, int, int] = (255, 255, 255)
             ) -> None:
        """文字の下敷き（点の上に載るラベルを読めるようにする）。"""
        raise NotImplementedError

    def text(self, x: float, y: float, s: str, size: float,
             fill: tuple[int, int, int] = INK, ha: str = "l", va: str = "t",
             bold: bool = False) -> None:
        raise NotImplementedError

    def vtext(self, x: float, y: float, s: str, size: float,
              fill: tuple[int, int, int] = INK, bold: bool = False) -> None:
        """90° 回転した文字（y 軸ラベル）。(x, y) は文字の中心。"""
        raise NotImplementedError


class _PilPainter(_Painter):
    def __init__(self, w: int, h: int, bg: tuple[int, int, int]) -> None:
        from PIL import Image, ImageDraw

        self.img = Image.new("RGB", (max(1, w), max(1, h)), bg)
        self.d = ImageDraw.Draw(self.img)
        self._Image = Image

    # ---- 図形 -------------------------------------------------------
    def raster(self, arr: np.ndarray, x: float, y: float,
               w: float, h: float) -> None:
        im = self._Image.fromarray(arr, mode="RGB")
        im = im.resize((max(1, int(round(w))), max(1, int(round(h)))),
                       self._Image.NEAREST)
        self.img.paste(im, (int(round(x)), int(round(y))))

    def rect(self, x, y, w, h, stroke=None, fill=None, width=1.0) -> None:
        box = [x, y, x + w, y + h]
        self.d.rectangle(box, outline=stroke, fill=fill,
                         width=max(1, int(round(width))))

    def line(self, x0, y0, x1, y1, stroke=INK, width=1.0) -> None:
        self.d.line([(x0, y0), (x1, y1)], fill=stroke,
                    width=max(1, int(round(width))))

    def polyline(self, pts, stroke=INK, width=1.0, close=False) -> None:
        p = [(float(a), float(b)) for a, b in pts]
        if len(p) < 2:
            return
        if close:
            p = p + [p[0]]
        self.d.line(p, fill=stroke, width=max(1, int(round(width))), joint="curve")

    def polygon_fill(self, pts, fill, alpha=1.0) -> None:
        p = [(float(a), float(b)) for a, b in pts]
        if len(p) < 3:
            return
        if alpha >= 0.999:
            self.d.polygon(p, fill=fill)
            return
        from PIL import Image, ImageDraw

        layer = Image.new("RGBA", self.img.size, (0, 0, 0, 0))
        ImageDraw.Draw(layer).polygon(p, fill=(*fill, int(round(alpha * 255))))
        self.img.paste(Image.alpha_composite(self.img.convert("RGBA"), layer)
                       .convert("RGB"), (0, 0))
        self.d = ImageDraw.Draw(self.img)

    def halo(self, x0, y0, x1, y1, alpha=0.72, color=(255, 255, 255)) -> None:
        from PIL import Image

        bx0 = max(0, int(math.floor(x0)))
        by0 = max(0, int(math.floor(y0)))
        bx1 = min(self.img.width, int(math.ceil(x1)))
        by1 = min(self.img.height, int(math.ceil(y1)))
        if bx1 <= bx0 or by1 <= by0:
            return
        region = self.img.crop((bx0, by0, bx1, by1))
        over = Image.new("RGB", region.size, color)
        self.img.paste(Image.blend(region, over, min(1.0, max(0.0, alpha))),
                       (bx0, by0))

    # ---- 文字 -------------------------------------------------------
    def _origin(self, x: float, y: float, s: str, font: Any,
                ha: str, va: str) -> tuple[float, float]:
        """anchor に頼らず bbox から左上原点を出す（既定ビットマップフォント対策）。"""
        try:
            bx0, by0, bx1, by1 = self.d.textbbox((0, 0), s, font=font)
        except Exception:                        # pragma: no cover
            bx0 = by0 = 0
            bx1, by1 = len(s) * font.size * 0.6, font.size
        w = bx1 - bx0
        h = by1 - by0
        ox = x - (w / 2 if ha == "c" else w if ha == "r" else 0.0) - bx0
        oy = y - (h / 2 if va == "m" else h if va == "b" else 0.0) - by0
        return ox, oy

    def text(self, x, y, s, size, fill=INK, ha="l", va="t", bold=False) -> None:
        if not s:
            return
        font = _font(max(6, int(round(size))), bold, _has_cjk(s))
        ox, oy = self._origin(x, y, s, font, ha, va)
        self.d.text((ox, oy), s, font=font, fill=fill)

    def vtext(self, x, y, s, size, fill=INK, bold=False) -> None:
        if not s:
            return
        from PIL import Image, ImageDraw

        font = _font(max(6, int(round(size))), bold, _has_cjk(s))
        bx0, by0, bx1, by1 = self.d.textbbox((0, 0), s, font=font)
        w = max(1, int(math.ceil(bx1 - bx0)) + 2)
        h = max(1, int(math.ceil(by1 - by0)) + 2)
        lab = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        ImageDraw.Draw(lab).text((-bx0 + 1, -by0 + 1), s, font=font, fill=(*fill, 255))
        rot = lab.rotate(90, expand=True)
        self.img.paste(rot, (int(round(x - rot.width / 2)),
                             int(round(y - rot.height / 2))), rot)

    def result(self) -> Any:
        return self.img


class _SvgPainter(_Painter):
    """ゲート輪郭・軸・文字はベクタ、密度だけ埋め込み PNG。"""

    FAMILY = "Helvetica, Arial, 'Hiragino Sans', sans-serif"

    def __init__(self, w: int, h: int, bg: tuple[int, int, int]) -> None:
        self.w = max(1, int(w))
        self.h = max(1, int(h))
        self.parts: list[str] = [
            f'<rect x="0" y="0" width="{self.w}" height="{self.h}" '
            f'fill="{_rgb_to_hex(bg)}"/>'
        ]

    @staticmethod
    def _esc(s: str) -> str:
        return (s.replace("&", "&amp;").replace("<", "&lt;")
                .replace(">", "&gt;").replace('"', "&quot;"))

    @staticmethod
    def _n(v: float) -> str:
        return f"{float(v):.2f}".rstrip("0").rstrip(".")

    def raster(self, arr, x, y, w, h) -> None:
        from PIL import Image

        im = Image.fromarray(arr, mode="RGB")
        im = im.resize((max(1, int(round(w))), max(1, int(round(h)))), Image.NEAREST)
        buf = io.BytesIO()
        im.save(buf, format="PNG", optimize=True)
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        self.parts.append(
            f'<image x="{self._n(x)}" y="{self._n(y)}" width="{self._n(w)}" '
            f'height="{self._n(h)}" preserveAspectRatio="none" '
            f'image-rendering="pixelated" '
            f'xlink:href="data:image/png;base64,{b64}"/>'
        )

    def rect(self, x, y, w, h, stroke=None, fill=None, width=1.0) -> None:
        f = _rgb_to_hex(fill) if fill else "none"
        s = _rgb_to_hex(stroke) if stroke else "none"
        self.parts.append(
            f'<rect x="{self._n(x)}" y="{self._n(y)}" width="{self._n(w)}" '
            f'height="{self._n(h)}" fill="{f}" stroke="{s}" '
            f'stroke-width="{self._n(width)}"/>')

    def line(self, x0, y0, x1, y1, stroke=INK, width=1.0) -> None:
        self.parts.append(
            f'<line x1="{self._n(x0)}" y1="{self._n(y0)}" x2="{self._n(x1)}" '
            f'y2="{self._n(y1)}" stroke="{_rgb_to_hex(stroke)}" '
            f'stroke-width="{self._n(width)}" stroke-linecap="butt"/>')

    def polyline(self, pts, stroke=INK, width=1.0, close=False) -> None:
        p = list(pts)
        if len(p) < 2:
            return
        d = " ".join(f"{self._n(a)},{self._n(b)}" for a, b in p)
        tag = "polygon" if close else "polyline"
        self.parts.append(
            f'<{tag} points="{d}" fill="none" stroke="{_rgb_to_hex(stroke)}" '
            f'stroke-width="{self._n(width)}" stroke-linejoin="round"/>')

    def polygon_fill(self, pts, fill, alpha=1.0) -> None:
        p = list(pts)
        if len(p) < 3:
            return
        d = " ".join(f"{self._n(a)},{self._n(b)}" for a, b in p)
        self.parts.append(
            f'<polygon points="{d}" fill="{_rgb_to_hex(fill)}" '
            f'fill-opacity="{self._n(alpha)}" stroke="none"/>')

    def halo(self, x0, y0, x1, y1, alpha=0.72, color=(255, 255, 255)) -> None:
        self.parts.append(
            f'<rect x="{self._n(x0)}" y="{self._n(y0)}" '
            f'width="{self._n(max(0.0, x1 - x0))}" '
            f'height="{self._n(max(0.0, y1 - y0))}" fill="{_rgb_to_hex(color)}" '
            f'fill-opacity="{self._n(alpha)}" stroke="none"/>')

    def text(self, x, y, s, size, fill=INK, ha="l", va="t", bold=False) -> None:
        if not s:
            return
        anchor = {"l": "start", "c": "middle", "r": "end"}.get(ha, "start")
        # dominant-baseline は実装差があるので、上端/中央は dy で補正する
        dy = {"t": 0.80, "m": 0.34, "b": -0.16}.get(va, 0.0) * float(size)
        weight = ' font-weight="600"' if bold else ""
        self.parts.append(
            f'<text x="{self._n(x)}" y="{self._n(y + dy)}" '
            f'font-family="{self.FAMILY}" font-size="{self._n(size)}"{weight} '
            f'fill="{_rgb_to_hex(fill)}" text-anchor="{anchor}" '
            f'xml:space="preserve">{self._esc(s)}</text>')

    def vtext(self, x, y, s, size, fill=INK, bold=False) -> None:
        if not s:
            return
        weight = ' font-weight="600"' if bold else ""
        self.parts.append(
            f'<text x="0" y="0" transform="translate({self._n(x)},{self._n(y)}) '
            f'rotate(-90)" font-family="{self.FAMILY}" font-size="{self._n(size)}"'
            f'{weight} fill="{_rgb_to_hex(fill)}" text-anchor="middle" '
            f'dy="{self._n(0.34 * size)}" xml:space="preserve">'
            f'{self._esc(s)}</text>')

    def result(self) -> str:
        body = "\n".join(self.parts)
        return (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<svg xmlns="http://www.w3.org/2000/svg" '
            f'xmlns:xlink="http://www.w3.org/1999/xlink" '
            f'width="{self.w}" height="{self.h}" '
            f'viewBox="0 0 {self.w} {self.h}" '
            f'shape-rendering="geometricPrecision">\n'
            f'<desc>cytocanvas gating strategy layout</desc>\n'
            f'{body}\n</svg>\n'
        )


# ---------------------------------------------------------------------------
# ゲート → 画素
# ---------------------------------------------------------------------------
@dataclass
class _Axis2D:
    """タイル1枚の座標変換（analysis space → 画素）。"""

    px: Any            # PreparedAxis (x)
    py: Any            # PreparedAxis (y)
    x0: float
    y0: float
    w: float
    h: float

    def to_px(self, xs: np.ndarray, ys: np.ndarray) -> np.ndarray:
        dx = np.asarray(self.px.exact.transform(np.asarray(xs, dtype=np.float64)),
                        dtype=np.float64)
        dy = np.asarray(self.py.exact.transform(np.asarray(ys, dtype=np.float64)),
                        dtype=np.float64)
        xlo, xhi = self.px.display_range
        ylo, yhi = self.py.display_range
        u = self.x0 + (dx - xlo) / (xhi - xlo) * self.w
        v = self.y0 + self.h - (dy - ylo) / (yhi - ylo) * self.h
        return np.column_stack([u, v])

    def clip(self, pts: np.ndarray) -> list[tuple[float, float]]:
        u = np.clip(pts[:, 0], self.x0, self.x0 + self.w)
        v = np.clip(pts[:, 1], self.y0, self.y0 + self.h)
        return [(float(a), float(b)) for a, b in zip(u, v)
                if math.isfinite(a) and math.isfinite(b)]


def _rect_bounds(g: dict[str, Any]) -> tuple[float, float, float, float] | None:
    if all(k in g and g[k] is not None for k in ("xmin", "xmax", "ymin", "ymax")):
        return (float(g["xmin"]), float(g["xmax"]),
                float(g["ymin"]), float(g["ymax"]))
    v = g.get("vertices")
    if v:
        V = np.asarray(v, dtype=np.float64)
        if V.ndim == 2 and V.shape[1] == 2 and V.shape[0] >= 2:
            return (float(V[:, 0].min()), float(V[:, 0].max()),
                    float(V[:, 1].min()), float(V[:, 1].max()))
    b = g.get("bounds")
    if isinstance(b, dict):
        return (float(b["x"]), float(b["x"]) + float(b["w"]),
                float(b["y"]), float(b["y"]) + float(b["h"]))
    return None


def _sample_edge(p: tuple[float, float], q: tuple[float, float],
                 steps: int) -> list[tuple[float, float]]:
    return [(p[0] + (q[0] - p[0]) * i / steps, p[1] + (q[1] - p[1]) * i / steps)
            for i in range(steps)]


def _gate_paths(gate: dict[str, Any], xch: str, ych: str
                ) -> list[tuple[str, list[tuple[float, float]]]]:
    """ゲートを analysis space の折れ線群に落とす。

    Returns
    -------
    [(kind, points)]  kind は "closed"（閉じた輪郭）か "open"（十字・区間線）。
    描けない（この軸に載らない・boolean）なら空リスト。
    """
    try:
        gtype = core_gating.normalize_gate_type(gate)
    except ValueError:
        return []
    if gtype not in _GEOM_TYPES:
        return []
    ch = [str(c) for c in (gate.get("channels") or [])]

    if gtype == "range":
        if not ch:
            return []
        lo = gate.get("lo", gate.get("min"))
        hi = gate.get("hi", gate.get("max"))
        rng = gate.get("range")
        if rng and len(rng) == 2:
            lo, hi = rng[0], rng[1]
        out: list[tuple[str, list[tuple[float, float]]]] = []
        big = 1e300
        for v in (lo, hi):
            if v is None:
                continue
            f = float(v)
            if ch[0] == xch:
                out.append(("open", [(f, -big), (f, big)]))
            elif ch[0] == ych:
                out.append(("open", [(-big, f), (big, f)]))
        return out

    # 2軸ゲート: チャネルの並びがプロットと逆なら入れ替える
    if len(ch) < 2:
        return []
    if ch[0] == xch and ch[1] == ych:
        swap = False
    elif ch[0] == ych and ch[1] == xch:
        swap = True
    else:
        return []

    def _xy(a: float, b: float) -> tuple[float, float]:
        return (b, a) if swap else (a, b)

    if gtype == "quadrant":
        xs = gate.get("xsplit", gate.get("x"))
        ys = gate.get("ysplit", gate.get("y"))
        if xs is None or ys is None:
            return []
        cx, cy = _xy(float(xs), float(ys))
        big = 1e300
        return [("open", [(cx, -big), (cx, big)]),
                ("open", [(-big, cy), (big, cy)])]

    if gtype == "rect":
        b = _rect_bounds(gate)
        if b is None:
            return []
        x0, x1, y0, y1 = b
        corners = [_xy(x0, y0), _xy(x1, y0), _xy(x1, y1), _xy(x0, y1)]
        pts: list[tuple[float, float]] = []
        for i in range(4):
            pts += _sample_edge(corners[i], corners[(i + 1) % 4], EDGE_STEPS)
        return [("closed", pts)]

    if gtype == "polygon":
        v = gate.get("vertices")
        if not v:
            return []
        V = np.asarray(v, dtype=np.float64)
        if V.ndim != 2 or V.shape[1] != 2 or V.shape[0] < 3:
            return []
        raw = [_xy(float(a), float(b)) for a, b in V]
        # ★"corners" を持つ多角形は「画面上の直線」として引かれていて、頂点が
        #   すでに十分細かい（frontend GateLayer の直線化）。ここで更に分割しても
        #   形は変わらず点数が EDGE_STEPS 倍になるだけなので、そのまま繋ぐ。
        steps = 1 if isinstance(gate.get("corners"), list) else EDGE_STEPS
        pts = []
        for i in range(len(raw)):
            pts += _sample_edge(raw[i], raw[(i + 1) % len(raw)], steps)
        return [("closed", pts)]

    if gtype == "ellipse":
        try:
            if "center" in gate:
                cx, cy = (float(t) for t in gate["center"])
            else:
                cx, cy = float(gate["cx"]), float(gate["cy"])
            if "radii" in gate:
                rx, ry = (float(t) for t in gate["radii"])
            else:
                rx, ry = float(gate["rx"]), float(gate["ry"])
        except (KeyError, TypeError, ValueError):
            return []
        ang = gate.get("angle_rad")
        ang = float(gate.get("angle", 0.0) if ang is None else ang)
        ca, sa = math.cos(ang), math.sin(ang)
        pts = []
        for i in range(ELLIPSE_STEPS):
            t = 2.0 * math.pi * i / ELLIPSE_STEPS
            u = rx * math.cos(t)
            w = ry * math.sin(t)
            pts.append(_xy(cx + u * ca - w * sa, cy + u * sa + w * ca))
        return [("closed", pts)]

    return []


def _auto_gates(state: deps.SessionState, tile: PageTileRequest,
                xch: str, ych: str) -> list[dict[str, Any]]:
    """このタイルに描くゲート = 親がタイルの母集団で、この2軸に載るもの。"""
    out = []
    for g in state.gate_list():
        if g.get("parent") != tile.gate_id:
            continue
        if not core_gating.gate_applies_to(g, tile.sample_id):
            continue
        ch = [str(c) for c in (g.get("channels") or [])]
        if not ch or not set(ch) <= {xch, ych}:
            continue
        out.append(g)
    return out


# ---------------------------------------------------------------------------
# タイル1枚の描画
# ---------------------------------------------------------------------------
@dataclass
class _TileBox:
    x: float
    y: float
    w: float
    h: float


def _tile_cmap(tile: PageTileRequest,
               page: "ExportPageRequest") -> tuple[str, bool, str]:
    """タイル1枚の配色を解決する（タイル指定 → ページ既定）。

    ここで名前も検証する。未知の配色は **400 で弾く**（黙って flowjo に落とすと
    画面と書き出しの色が食い違っていることに気付けない）。
    """
    cmap = tile.cmap if tile.cmap is not None else page.cmap
    reverse = tile.reverse if tile.reverse is not None else page.reverse
    background = (tile.background if tile.background is not None
                  else page.cmap_background)
    try:
        core_binning.colormap_lut(cmap, reverse=reverse)
        core_binning.resolve_background(cmap, background)
    except ValueError as exc:
        raise deps.bad_request("BAD_COLORMAP", str(exc),
                               known=core_binning.colormap_ids())
    return str(cmap), bool(reverse), str(background)


def _prepare_tile(tile: PageTileRequest, cache: BatchCache) -> dict[str, Any]:
    """タイル1枚ぶんの密度を作る。

    ★``cache`` はページ全体で1つ。24 枚のタイルが同じサンプルの同じチャネルを
      使い回すので、これを渡さないと display 変換（O(N)）とゲートのマスク
      （unpackbits も O(N)）をタイルの数だけやり直すことになる。
    """
    greq = GridRequest(
        sample_id=tile.sample_id, x=tile.x, y=tile.y, gate_id=tile.gate_id,
        bins=tile.bins, sigma=tile.sigma, comp_key=tile.comp_key,
        show_outliers=tile.show_outliers,
        max_outlier_points=tile.max_outlier_points,
    )
    return build_grid(greq, cache)


def _tile_headings(tile: PageTileRequest, payload: dict[str, Any],
                   state: deps.SessionState, store: Any,
                   multi_sample: bool = False) -> dict[str, Any]:
    meta = store.meta(tile.sample_id)
    tube = meta.tube_name or tile.sample_id
    gate = state.gates.get(tile.gate_id) if tile.gate_id else None
    gate_name = (gate.get("name") or tile.gate_id) if gate else None

    title = tile.title
    if title is None:
        title = gate_name if gate_name else tube
    # ★サンプルが1つだけのページで tube 名を全タイルに繰り返すと五月蝿い。
    #   複数サンプルが混ざるときだけ副題に出す。
    subtitle = tile.subtitle
    if subtitle is None and multi_sample and gate_name:
        subtitle = tube

    lines = tile.stats_lines
    if lines is None and tile.show_stats:
        lines = [_annotate("stats_n", n=_fmt_int(payload["n_events"]))]
        if tile.gate_id:
            try:
                counts = deps.gate_counts(store, state, tile.sample_id,
                                          payload["comp_key"])
                c = counts.get(tile.gate_id)
            except Exception:                     # 統計が出せなくても図は出す
                c = None
            if c:
                lines.append(_annotate(
                    "stats_pct_parent", pct=_fmt_pct(c["pct_parent"]),
                    parent=_parent_display_name(state, gate)))
    return {"title": title, "subtitle": subtitle, "stats": lines or []}


def _draw_tile(p: _Painter, box: _TileBox, tile: PageTileRequest,
               payload: dict[str, Any], head: dict[str, Any],
               state: deps.SessionState, S: float, plain_labels: bool,
               pad_top: float = PAD_TOP,
               cmap: str = "flowjo", reverse: bool = False,
               background: str = "auto") -> _Axis2D:
    """``cmap`` / ``reverse`` / ``background`` は :func:`render_page` で
    タイル指定 → ページ既定の順に解決済みの値を受け取る。"""
    res = payload["_result"]
    px, py = payload["_px"], payload["_py"]

    avail_w = box.w - (PAD_LEFT + PAD_RIGHT) * S
    avail_h = box.h - (pad_top + PAD_BOTTOM) * S
    # ★**プロット（軸の内側）は常に正方形**（shared/page-layout.json の
    #   tile.square_plot）。画面の PlotView・/api/export/png と同じ規則で、
    #   ここが崩れると画面で決めたゲートの見え方と書き出した図がずれる。
    #   tile_height に何が来ても先にこの規則を通す。余った側は中央に寄せる
    #   （ぴったり埋まるのは tile_height == TILE_HEIGHT_DEFAULT のときだけ）。
    side = min(avail_w, avail_h)
    pw = ph = side
    x0 = box.x + PAD_LEFT * S + (avail_w - side) / 2
    y0 = box.y + pad_top * S + (avail_h - side) / 2
    if side < MIN_PLOT_SIDE:
        raise deps.bad_request(
            "BAD_TILE_SIZE",
            f"タイルが小さすぎる（プロット領域 {pw:.0f}x{ph:.0f}px）。"
            "tile_width / tile_height を大きくすること。")

    # ---- 密度ラスタ -------------------------------------------------
    rgb = core_binning.apply_colormap(res.rank, cmap=cmap, reverse=reverse,
                                      background=background)  # (xbins, ybins, 3)
    bg_rgb = core_binning.resolve_background(cmap, background)
    arr = np.transpose(rgb, (1, 0, 2))[::-1]                 # 行=y上向き, 列=x
    suppressed = bool(tile.show_outliers and res.outlier_frac > 0.6)
    if tile.show_outliers and not suppressed and len(res.outliers):
        ob = np.asarray(res.outliers, dtype=int)
        # ★黒背景に黒点を打つと消える。背景の明度で点の色を反転させる。
        arr[res.bins - 1 - ob[:, 1], ob[:, 0]] = core_binning.outlier_color(bg_rgb)
    p.raster(np.ascontiguousarray(arr), x0, y0, pw, ph)
    p.rect(x0, y0, pw, ph, stroke=INK, width=max(1.0, 1.0 * S))

    ax = _Axis2D(px=px, py=py, x0=x0, y0=y0, w=pw, h=ph)

    # ---- 目盛り -----------------------------------------------------
    key = "label_plain" if plain_labels else "label"
    xlo, xhi = px.display_range
    ylo, yhi = py.display_range
    for t in px.ticks():
        u = x0 + (t["pos"] - xlo) / (xhi - xlo) * pw
        ln = (3.0 if t["minor"] else 5.5) * S
        p.line(u, y0 + ph, u, y0 + ph + ln, INK, max(1.0, 0.8 * S))
        lab = t.get(key) or ""
        if lab:
            p.text(u, y0 + ph + ln + 2 * S, lab, FS_TICK * S, INK, ha="c", va="t")
    for t in py.ticks():
        v = y0 + ph - (t["pos"] - ylo) / (yhi - ylo) * ph
        ln = (3.0 if t["minor"] else 5.5) * S
        p.line(x0 - ln, v, x0, v, INK, max(1.0, 0.8 * S))
        lab = t.get(key) or ""
        if lab:
            p.text(x0 - ln - 2 * S, v, lab, FS_TICK * S, INK, ha="r", va="m")

    # ---- 軸ラベル ---------------------------------------------------
    p.text(x0 + pw / 2, box.y + box.h - 4 * S,
           tile.x_label or px.channel, FS_AXIS * S, INK, ha="c", va="b")
    p.vtext(box.x + 11 * S, y0 + ph / 2,
            tile.y_label or py.channel, FS_AXIS * S, INK)

    # ---- 見出し -----------------------------------------------------
    ty = box.y + 2 * S
    p.text(box.x + PAD_LEFT * S * 0.35, ty, head["title"] or "",
           FS_TITLE * S, INK, ha="l", va="t", bold=True)
    if head["subtitle"]:
        p.text(box.x + PAD_LEFT * S * 0.35, ty + (FS_TITLE + 2) * S,
               head["subtitle"], FS_SUBTITLE * S, MUTED, ha="l", va="t")

    # ---- 統計（プロット右上）の場所を先に押さえる ---------------------
    #   ★文字はゲート輪郭より後に描く（線が文字を横切らないように）。
    #     矩形を貯めておき、ゲート名がこの上に重ならないようにもする。
    taken: list[tuple[float, float, float, float]] = []
    for i, line in enumerate(head["stats"]):
        ly = y0 + (3 + i * (FS_STATS + 2)) * S
        lw = _text_w(line, FS_STATS * S)
        taken.append((x0 + pw - 4 * S - lw, ly, x0 + pw - 4 * S,
                      ly + (FS_STATS + 2) * S))

    def _place(cx: float, cy: float, s: str, size: float) -> tuple[float, float]:
        """(cx, cy) を左上の希望位置として、空いている場所まで下にずらす。"""
        w = _text_w(s, size)
        h = size + 2 * S
        x = min(max(cx - w / 2, x0 + 2 * S), x0 + pw - w - 2 * S)
        y = min(max(cy, y0 + 1 * S), y0 + ph - h - 1 * S)
        for _ in range(10):
            box_ = (x, y, x + w, y + h)
            if not any(_overlaps(box_, t) for t in taken):
                break
            y += h
        taken.append((x, y, x + w, y + h))
        return x + w / 2, y

    # ---- ゲート輪郭 -------------------------------------------------
    pending: list[tuple[tuple[float, float], str, tuple[int, int, int]]] = []
    if tile.show_gates:
        if tile.gate_ids is None:
            gates = _auto_gates(state, tile, px.channel, py.channel)
        else:
            gates = [state.gates[g] for g in tile.gate_ids if g in state.gates]
        counts: dict[str, dict[str, float]] | None = None
        for g in gates:
            paths = _gate_paths(g, px.channel, py.channel)
            if not paths:
                continue
            color = _hex_to_rgb(g.get("color"), _hex_to_rgb(GATE_DEFAULT))
            anchor: tuple[float, float] | None = None      # ラベルの希望位置
            for kind, pts in paths:
                arr_pts = np.asarray(pts, dtype=np.float64)
                pxy = ax.to_px(arr_pts[:, 0], arr_pts[:, 1])
                clipped = ax.clip(pxy)
                if len(clipped) < 2:
                    continue
                p.polyline(clipped, stroke=color, width=max(1.0, 1.3 * S),
                           close=(kind == "closed"))
                if kind == "closed":
                    cand = min(clipped, key=lambda q: q[1])
                    if anchor is None or cand[1] < anchor[1]:
                        anchor = (cand[0], cand[1] - (FS_GATE + 3) * S)
            if anchor is None:
                anchor = _open_gate_anchor(g, ax, S)
            if anchor is None:
                continue
            if counts is None:
                try:
                    counts = deps.gate_counts(deps.get_store(), state,
                                              tile.sample_id, payload["comp_key"])
                except Exception:
                    counts = {}
            c = counts.get(str(g.get("id")))
            label = _gate_label_text(str(g.get("name") or g.get("id") or ""), c)
            pending.append((_place(anchor[0], anchor[1], label, FS_GATE * S),
                            label, color))

    # ---- 文字（統計 → ゲート名）を最後に載せる ------------------------
    for line, rect in zip(head["stats"], taken):
        p.halo(rect[0] - 2 * S, rect[1] - 1 * S, rect[2] + 2 * S, rect[3])
        p.text(x0 + pw - 4 * S, rect[1], line, FS_STATS * S, INK, ha="r", va="t")
    for (lx, ly), label, color in pending:
        lw = _text_w(label, FS_GATE * S)
        p.halo(lx - lw / 2 - 2 * S, ly - 1 * S,
               lx + lw / 2 + 2 * S, ly + (FS_GATE + 2) * S)
        p.text(lx, ly, label, FS_GATE * S, color, ha="c", va="t", bold=True)
    return ax


def _open_gate_anchor(gate: dict[str, Any], ax: _Axis2D,
                      S: float) -> tuple[float, float] | None:
    """四分割 / 区間ゲートのラベル位置（閉じた輪郭が無いゲート）。"""
    try:
        gtype = core_gating.normalize_gate_type(gate)
    except ValueError:
        return None
    if gtype == "quadrant":
        xs = gate.get("xsplit", gate.get("x"))
        ys = gate.get("ysplit", gate.get("y"))
        if xs is None or ys is None:
            return None
        pt = ax.to_px(np.asarray([float(xs)]), np.asarray([float(ys)]))[0]
        q = str(gate.get("quadrant") or "Q2").upper()
        dx = -6 * S if q in ("Q1", "Q3") else 6 * S
        # Q1/Q2 は上側 → 分割線の上、Q3/Q4 は下側
        dy = -(FS_GATE + 4) * S if q in ("Q1", "Q2") else (FS_GATE + 4) * S
        x = float(np.clip(pt[0] + dx, ax.x0, ax.x0 + ax.w))
        y = float(np.clip(pt[1] + dy, ax.y0, ax.y0 + ax.h))
        return (x, y)
    if gtype == "range":
        return (ax.x0 + ax.w * 0.5, ax.y0 + 2 * S)
    return None


def _arrow(p: _Painter, x0: float, y0: float, x1: float, y1: float,
           S: float, color: tuple[int, int, int] = (130, 130, 130)) -> None:
    p.line(x0, y0, x1, y1, color, max(1.0, 1.2 * S))
    ang = math.atan2(y1 - y0, x1 - x0)
    hl = 5.0 * S
    a = (x1 - hl * math.cos(ang - 0.45), y1 - hl * math.sin(ang - 0.45))
    b = (x1 - hl * math.cos(ang + 0.45), y1 - hl * math.sin(ang + 0.45))
    p.polygon_fill([(x1, y1), a, b], color)


def _is_descendant(state: deps.SessionState, child: str | None,
                   ancestor: str | None) -> bool:
    """child の祖先に ancestor があるか（ancestor=None はルート = 常に真）。"""
    if child is None:
        return False
    if ancestor is None:
        return True
    cur: str | None = child
    seen: set[str] = set()
    while cur and cur not in seen:
        seen.add(cur)
        g = state.gates.get(cur)
        if g is None:
            return False
        parent = g.get("parent")
        if parent == ancestor:
            return True
        cur = parent
    return False


# ---------------------------------------------------------------------------
# エンドポイント
# ---------------------------------------------------------------------------
def render_page(req: ExportPageRequest) -> tuple[bytes, str, dict[str, str]]:
    """ページを焼いて (bytes, media_type, 追加ヘッダ) を返す。"""
    if importlib.util.find_spec("PIL") is None:   # pragma: no cover
        raise deps.bad_request("PILLOW_MISSING",
                               "ページ書き出しには pillow が要る（pip install pillow）")

    if not req.tiles:
        raise deps.bad_request("NO_TILES", "tiles が空。1枚以上必要。")
    if len(req.tiles) > 64:
        raise deps.bad_request("TOO_MANY_TILES",
                               f"タイルが多すぎる（{len(req.tiles)} 枚 > 64）。")
    S = float(req.dpi_scale)
    if not (0.5 <= S <= 8.0):
        raise deps.bad_request("BAD_DPI_SCALE", f"dpi_scale は 0.5〜8（受信: {S}）")
    if req.tile_width < MIN_TILE_SIDE or req.tile_height < MIN_TILE_SIDE:
        raise deps.bad_request(
            "BAD_TILE_SIZE",
            f"tile_width / tile_height は {MIN_TILE_SIDE} 以上。")

    # ★配色はタイルを1枚も焼く前にまとめて検証する（12枚描いてから
    #   最後のタイルの cmap 名で落ちる、という無駄をしない）。
    cmaps = [_tile_cmap(t, req) for t in req.tiles]

    store = deps.get_store()
    state = deps.get_state()
    for t in req.tiles:
        deps.require_sample(store, t.sample_id)

    n = len(req.tiles)
    cols = max(1, min(int(req.cols), n))
    rows = int(math.ceil(n / cols))

    tw = req.tile_width * S
    th = req.tile_height * S
    gap = req.gap * S
    margin = req.margin * S
    title_h = (FS_PAGE_TITLE + 12) * S if req.title else 0.0
    footer_h = (FS_FOOTER + 10) * S if req.footer else 0.0

    W = int(round(margin * 2 + cols * tw + (cols - 1) * gap))
    H = int(round(margin * 2 + title_h + rows * th + (rows - 1) * gap + footer_h))
    if W > 20000 or H > 20000:
        raise deps.bad_request(
            "PAGE_TOO_LARGE",
            f"ページが大きすぎる（{W}x{H}px）。dpi_scale か tile 数を減らすこと。")

    cache = BatchCache()          # ★ページ全体で1つ（タイル間で変換を使い回す）
    payloads = [_prepare_tile(t, cache) for t in req.tiles]
    multi_sample = len({t.sample_id for t in req.tiles}) > 1
    heads = [_tile_headings(t, pl, state, store, multi_sample)
             for t, pl in zip(req.tiles, payloads)]
    # ★副題の有無でプロット高さが変わるとタイルが揃わない。ページ全体で揃える。
    pad_top = PAD_TOP + (SUBTITLE_H if any(h["subtitle"] for h in heads) else 0.0)
    # 実際に焼くプロットの辺（正方形。_draw_tile と同じ式）。ヘッダで返して、
    # 画面側の書き出しと寸法が合っているか外から確かめられるようにする。
    plot_side = min(tw - (PAD_LEFT + PAD_RIGHT) * S,
                    th - (pad_top + PAD_BOTTOM) * S)
    #: この pad_top なら余白がぴったり埋まる tile_height（未スケール pt）
    fit_height = int(round(req.tile_width - PAD_LEFT - PAD_RIGHT
                           + pad_top + PAD_BOTTOM))

    bg = _hex_to_rgb(req.background, (255, 255, 255))
    boxes: list[_TileBox] = []
    for i in range(n):
        r, c = divmod(i, cols)
        boxes.append(_TileBox(x=margin + c * (tw + gap),
                              y=margin + title_h + r * (th + gap), w=tw, h=th))

    def _paint(p: _Painter, plain: bool) -> None:
        if req.title:
            p.text(margin, margin * 0.6, req.title, FS_PAGE_TITLE * S, INK,
                   ha="l", va="t", bold=True)
        for i, (t, pl, hd, bx) in enumerate(zip(req.tiles, payloads, heads, boxes)):
            cm, rev, bgm = cmaps[i]
            _draw_tile(p, bx, t, pl, hd, state, S, plain, pad_top,
                       cmap=cm, reverse=rev, background=bgm)
            if req.show_arrows and i + 1 < n and (i % cols) != cols - 1:
                nxt = req.tiles[i + 1]
                if (nxt.sample_id == t.sample_id
                        and _is_descendant(state, nxt.gate_id, t.gate_id)):
                    y = bx.y + bx.h * 0.5
                    _arrow(p, bx.x + bx.w + gap * 0.15, y,
                           bx.x + bx.w + gap * 0.85, y, S)
        if req.footer:
            p.text(margin, H - margin * 0.6, req.footer, FS_FOOTER * S, MUTED,
                   ha="l", va="b")

    base = req.filename or req.title or "layout"
    used = sorted({f"{c}{'!' if r else ''}" for c, r, _ in cmaps})
    headers = {"X-Tiles": str(n), "X-Page-Size": f"{W}x{H}",
               "X-Dpi-Scale": f"{S:g}",
               # 焼いたプロットの寸法（実画素。**常に正方形**）と、その pad_top で
               # 余白がぴったり埋まる tile_height。画面側の書き出しと寸法が
               # 合っているか外から確かめられるようにする。
               "X-Plot-Size": f"{plot_side:.0f}x{plot_side:.0f}",
               "X-Tile-Fit-Height": str(fit_height),
               # 焼いた色を明示する（"!" は reverse）。画面と食い違ったときに追える
               "X-Colormap": ",".join(used),
               "X-Plot-Background": "#%02x%02x%02x" % core_binning.resolve_background(
                   cmaps[0][0], cmaps[0][2])}

    if req.format == "svg":
        sp = _SvgPainter(W, H, bg)
        _paint(sp, plain=False)
        body = sp.result().encode("utf-8")
        headers["Content-Disposition"] = _disposition(base, "svg")
        return body, "image/svg+xml; charset=utf-8", headers

    # ★ラスタも上付き（10³）で焼く。SVG・画面と目盛りラベルを揃えるため。
    #   使えるフォントが無い環境だけ ASCII（'10K'）に落とす。
    pp = _PilPainter(W, H, bg)
    _paint(pp, plain=not _font_has_superscript())
    img = pp.result()
    out = io.BytesIO()
    if req.format == "pdf":
        img.save(out, format="PDF", resolution=float(req.dpi))
        headers["Content-Disposition"] = _disposition(base, "pdf")
        return out.getvalue(), "application/pdf", headers

    img.save(out, format="PNG", dpi=(req.dpi, req.dpi))
    headers["Content-Disposition"] = _disposition(base, "png")
    return out.getvalue(), "image/png", headers


@router.post("/page")
def export_page(req: ExportPageRequest) -> Response:
    body, media, headers = render_page(req)
    return Response(content=body, media_type=media, headers=headers)


__all__ = ["router", "render_page", "ExportPageRequest", "PageTileRequest"]
