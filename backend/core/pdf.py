"""図を PDF にする。文字は文字のまま（使った字だけ書体を埋め込む）、線は線のまま。

画面側（frontend/src/layout/painter.ts の ScenePainter）が並べた「描くもの」を受け取り、
PDF の命令に置き換えるだけ。版面や配色はここでは決めない。

描くもの（座標は CSS px、左上が原点。1 px = 0.75 pt）::

    ["image", x, y, w, h, 画像の番号]
    ["rect",  x, y, w, h, 塗り|None, 線|None, 線の太さ, 不透明度]
    ["path",  [x0, y0, x1, y1, …], 閉じるか, 塗り|None, 線|None, 線の太さ, 不透明度]
    ["text",  x, y(文字の下端), "l"|"c"|"r", 大きさ, 色, 太字か, 向き, 文字列, 幅, 縁?]

文字の向きは、左へ 90° 回すなら true、回さないなら false、ほかは右へ回す角度（ラジアン）。
縁 [色, 太さ, 不透明度] があれば、文字を塗らずに、縁だけを引く。
"""

from __future__ import annotations

import base64
import binascii
import io
import logging
import math
import os
import re
import sys
import zlib
from dataclasses import dataclass, field
from datetime import datetime
from functools import lru_cache
from typing import Any, Iterable, Sequence

import numpy as np

logging.getLogger("fontTools").setLevel(logging.ERROR)      # 書体の細かい癖の知らせは出さない

PX = 0.75               # 1 CSS px = 1/96 inch = 0.75 pt
MAX_SIDE_PT = 14400     # PDF の1辺の上限（200 inch）


class SceneError(ValueError):
    """描くものの並びが読めない。"""


# ---------------------------------------------------------------------------
# 書体
# ---------------------------------------------------------------------------
_MAC = "/System/Library/Fonts/"
_LINUX = "/usr/share/fonts/"
_WIN = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts", "")

#: 探す順。(ファイル, 書体名)。★前のものに無い字だけ、後ろのものを使う。
#: 画面と同じ並び（英数字は Helvetica Neue、日本語はヒラギノ）。
_FACES: dict[bool, tuple[tuple[str, str | None], ...]] = {
    False: (
        (_MAC + "HelveticaNeue.ttc", "HelveticaNeue"),
        (_MAC + "Helvetica.ttc", "Helvetica"),
        (_WIN + "arial.ttf", None),
        (_LINUX + "truetype/liberation/LiberationSans-Regular.ttf", None),
        (_LINUX + "liberation-sans/LiberationSans-Regular.ttf", None),
        (_LINUX + "truetype/dejavu/DejaVuSans.ttf", None),
        (_MAC + "ヒラギノ角ゴシック W3.ttc", "HiraginoSans-W3"),
        (_WIN + "YuGothR.ttc", None),
        (_WIN + "meiryo.ttc", None),
        (_LINUX + "opentype/noto/NotoSansCJK-Regular.ttc", "NotoSansCJKjp-Regular"),
        (_LINUX + "google-noto-cjk/NotoSansCJK-Regular.ttc", "NotoSansCJKjp-Regular"),
        (_LINUX + "opentype/ipafont-gothic/ipag.ttf", None),
        (_MAC + "Supplemental/Arial Unicode.ttf", None),
    ),
    True: (
        (_MAC + "HelveticaNeue.ttc", "HelveticaNeue-Bold"),
        (_MAC + "Helvetica.ttc", "Helvetica-Bold"),
        (_WIN + "arialbd.ttf", None),
        (_LINUX + "truetype/liberation/LiberationSans-Bold.ttf", None),
        (_LINUX + "liberation-sans/LiberationSans-Bold.ttf", None),
        (_LINUX + "truetype/dejavu/DejaVuSans-Bold.ttf", None),
        (_MAC + "ヒラギノ角ゴシック W6.ttc", "HiraginoSans-W6"),
        (_WIN + "YuGothB.ttc", None),
        (_WIN + "meiryob.ttc", None),
        (_LINUX + "opentype/noto/NotoSansCJK-Bold.ttc", "NotoSansCJKjp-Bold"),
        (_LINUX + "google-noto-cjk/NotoSansCJK-Bold.ttc", "NotoSansCJKjp-Bold"),
    ),
}


def _open_face(path: str, name: str | None) -> Any:
    from fontTools.ttLib import TTFont

    if not path.lower().endswith(".ttc"):
        return TTFont(path, lazy=True)
    first = TTFont(path, fontNumber=0, lazy=True)
    if name is None:
        return first
    for i in range(first.reader.numFonts):
        f = first if i == 0 else TTFont(path, fontNumber=i, lazy=True)
        if f["name"].getDebugName(6) == name:
            return f
    raise KeyError(name)


@lru_cache(maxsize=32)
def _coverage(path: str, name: str | None) -> dict[int, str] | None:
    """文字コード → 字形の名前。書体が無い・埋め込みが禁じられているなら None。"""
    if not os.path.exists(path):
        return None
    try:
        f = _open_face(path, name)
        if "OS/2" in f and f["OS/2"].fsType & 0x0002:
            return None
        return dict(f.getBestCmap() or {})
    except Exception:                       # 壊れた書体・読めない形式
        return None


@dataclass
class _Face:
    """使った字を覚えておいて、最後にその字だけの書体を作る。"""

    path: str
    name: str | None
    cmap: dict[int, str]
    used: set[int] = field(default_factory=set)
    #: 作ったあとに入る。文字コード → PDF の中の番号、番号 → 幅（1/1000 em）
    code: dict[int, int] = field(default_factory=dict)
    width: dict[int, float] = field(default_factory=dict)


class _Fonts:
    def __init__(self) -> None:
        self._chain: dict[bool, list[_Face]] = {}
        self.used: list[_Face] = []

    def _faces(self, bold: bool) -> list[_Face]:
        if bold not in self._chain:
            out = []
            for path, name in _FACES[bold]:
                cmap = _coverage(path, name)
                if cmap:
                    out.append(_Face(path, name, cmap))
            if bold:                        # 太字に無い字は、普通の太さで出す
                out += self._faces(False)
            self._chain[bold] = out
        return self._chain[bold]

    def runs(self, text: str, bold: bool) -> list[tuple[_Face | None, str]]:
        """同じ書体で続けて書けるところで区切る。無い字は None（"?" で書く）。"""
        faces = self._faces(bold)
        out: list[tuple[_Face | None, str]] = []
        for c in text:
            face = next((f for f in faces if ord(c) in f.cmap), None)
            if face is not None:
                face.used.add(ord(c))
                if face not in self.used:
                    self.used.append(face)
            if out and out[-1][0] is face:
                out[-1] = (face, out[-1][1] + c)
            else:
                out.append((face, c))
        return out


# ---------------------------------------------------------------------------
# PDF の部品
# ---------------------------------------------------------------------------
class _Writer:
    def __init__(self) -> None:
        self.objs: list[bytes | None] = []

    def reserve(self) -> int:
        self.objs.append(None)
        return len(self.objs)

    def put(self, body: str | bytes, at: int | None = None) -> int:
        raw = body.encode("latin-1") if isinstance(body, str) else body
        if at is None:
            self.objs.append(raw)
            return len(self.objs)
        self.objs[at - 1] = raw
        return at

    def stream(self, data: bytes, extra: str = "", at: int | None = None) -> int:
        z = zlib.compress(data, 6)
        head = f"<< {extra} /Filter /FlateDecode /Length {len(z)} >>\nstream\n".encode("latin-1")
        return self.put(head + z + b"\nendstream", at)

    def done(self, root: int, info: int) -> bytes:
        out = io.BytesIO()
        out.write(b"%PDF-1.6\n%\xe2\xe3\xcf\xd3\n")
        at = []
        for i, body in enumerate(self.objs, 1):
            at.append(out.tell())
            out.write(b"%d 0 obj\n" % i + (body or b"null") + b"\nendobj\n")
        start = out.tell()
        out.write(b"xref\n0 %d\n0000000000 65535 f \n" % (len(at) + 1))
        for p in at:
            out.write(b"%010d 00000 n \n" % p)
        out.write(b"trailer\n<< /Size %d /Root %d 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n"
                  % (len(at) + 1, root, info, start))
        return out.getvalue()


def _n(v: float) -> str:
    """数を短く書く（小数3桁まで）。"""
    s = f"{float(v):.3f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def _hexstr(s: str) -> str:
    return "<" + ("\ufeff" + s).encode("utf-16-be").hex() + ">"


_HEX = re.compile(r"#([0-9a-fA-F]{6})\Z")


def _rgb(color: Any) -> str:
    m = _HEX.match(str(color))
    if not m:
        raise SceneError(f"色が読めません: {color!r}")
    v = int(m.group(1), 16)
    return " ".join(_n(((v >> s) & 255) / 255) for s in (16, 8, 0))


# ---------------------------------------------------------------------------
# 画像
# ---------------------------------------------------------------------------
def _up(rows: np.ndarray) -> bytes:
    """1行前との差にする（PNG の "Up"）。同じ行が続く密度の絵は、これでほぼ 0 になる。"""
    d = rows.copy()
    d[1:] -= rows[:-1]
    return np.hstack([np.full((len(rows), 1), 2, np.uint8), d]).tobytes()


def _image(w: _Writer, url: Any, paper: tuple[int, int, int]) -> int:
    from PIL import Image

    head, _, data = str(url).partition(",")
    if head != "data:image/png;base64":
        raise SceneError("画像は PNG で渡してください。")
    try:
        im = Image.open(io.BytesIO(base64.b64decode(data, validate=True)))
        im.load()
    except (binascii.Error, OSError, ValueError) as exc:
        raise SceneError(f"画像を読めません: {exc}") from exc
    if im.mode != "RGB":                    # 透けているところは、用紙の色にしておく
        im = im.convert("RGBA")
        base = Image.new("RGBA", im.size, (*paper, 255))
        im = Image.alpha_composite(base, im).convert("RGB")
    W, H = im.size
    px = np.asarray(im)

    space, comps, body = "/DeviceRGB", 3, px.reshape(H, W * 3)
    colors = im.getcolors(256)              # 密度の配色は 256 色に収まることが多い
    if colors:
        pal = np.array(sorted(c for _, c in colors), dtype=np.int64)
        keys = pal[:, 0] << 16 | pal[:, 1] << 8 | pal[:, 2]
        flat = px.astype(np.int64)
        at = np.searchsorted(keys, flat[..., 0] << 16 | flat[..., 1] << 8 | flat[..., 2])
        space = (f"[/Indexed /DeviceRGB {len(pal) - 1} "
                 f"<{pal.astype(np.uint8).tobytes().hex()}>]")
        comps, body = 1, at.astype(np.uint8)
    return w.stream(
        _up(body),
        f"/Type /XObject /Subtype /Image /Width {W} /Height {H} /ColorSpace {space} "
        f"/BitsPerComponent 8 /Interpolate false "
        f"/DecodeParms << /Predictor 15 /Colors {comps} /BitsPerComponent 8 /Columns {W} >>")


# ---------------------------------------------------------------------------
# 書体の埋め込み
# ---------------------------------------------------------------------------
_KEEP = {"glyf", "loca", "head", "hhea", "hmtx", "maxp", "cvt ", "fpgm", "prep"}


def _embed(w: _Writer, face: _Face, tag: str) -> int:
    from fontTools import subset
    from fontTools.ttLib import TTFont

    font = _open_face(face.path, face.name)
    ps = re.sub(r"[^A-Za-z0-9.-]", "", font["name"].getDebugName(6) or "Font") or "Font"
    opt = subset.Options()
    opt.layout_features = []
    opt.hinting = False
    opt.notdef_outline = True
    for t in font.keys():                   # 使わない表は、読ませもしない（合字の表などは大きい）
        if t not in _KEEP | {"GlyphOrder", "CFF ", "cmap", "name", "OS/2", "post"}:
            del font[t]
    sub = subset.Subsetter(opt)
    sub.populate(unicodes=sorted(face.used))
    sub.subset(font)

    k = 1000 / font["head"].unitsPerEm
    order = {g: i for i, g in enumerate(font.getGlyphOrder())}
    cff = "CFF " in font
    system = "/Registry (Adobe) /Ordering (Identity) /Supplement 0"
    number = order
    if cff:
        top = font["CFF "].cff.topDictIndex[0]
        ros = getattr(top, "ROS", None)
        if ros:                             # 日本語の書体は、字形の番号ではなく CID で指す
            system = f"/Registry ({ros[0]}) /Ordering ({ros[1]}) /Supplement {ros[2]}"
            number = {g: int(g[3:]) if g.startswith("cid") else 0 for g in order}
    hmtx = font["hmtx"]
    for u in sorted(face.used):
        g = face.cmap[u]
        face.code[u] = number[g]
        face.width[number[g]] = hmtx[g][0] * k
    head, hhea = font["head"], font["hhea"]
    box = " ".join(_n(v * k) for v in (head.xMin, head.yMin, head.xMax, head.yMax))
    asc, desc = _n(hhea.ascent * k), _n(hhea.descent * k)

    if cff:
        buf = io.BytesIO()
        font.save(buf)
        buf.seek(0)
        data = TTFont(buf, lazy=True).reader["CFF "]
        file = f"/FontFile3 {w.stream(data, '/Subtype /CIDFontType0C')} 0 R"
        kind = "/CIDFontType0"
    else:
        for t in [t for t in font.keys() if t not in _KEEP and t != "GlyphOrder"]:
            del font[t]
        buf = io.BytesIO()
        font.save(buf)
        data = buf.getvalue()
        file = f"/FontFile2 {w.stream(data, f'/Length1 {len(data)}')} 0 R"
        kind = "/CIDFontType2 /CIDToGIDMap /Identity"

    name = f"/{tag}+{ps}"
    desc_id = w.put(
        f"<< /Type /FontDescriptor /FontName {name} /Flags 32 /FontBBox [{box}] /ItalicAngle 0 "
        f"/Ascent {asc} /Descent {desc} /CapHeight {asc} /StemV 80 {file} >>")
    widths = " ".join(f"{c} [{_n(v)}]" for c, v in sorted(face.width.items()))
    child = w.put(
        f"<< /Type /Font /Subtype {kind} /BaseFont {name} /CIDSystemInfo << {system} >> "
        f"/FontDescriptor {desc_id} 0 R /DW 1000 /W [{widths}] >>")
    pairs = sorted({c: u for u, c in face.code.items()}.items())
    rows = [f"<{c:04x}> <{chr(u).encode('utf-16-be').hex()}>" for c, u in pairs]
    blocks = "".join(f"{len(rows[i:i + 100])} beginbfchar\n" + "\n".join(rows[i:i + 100])
                     + "\nendbfchar\n" for i in range(0, len(rows), 100))
    to_unicode = w.stream((
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n"
        "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"
        "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n"
        "1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n"
        f"{blocks}endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n"
    ).encode("ascii"))
    return w.put(f"<< /Type /Font /Subtype /Type0 /BaseFont {name} /Encoding /Identity-H "
                 f"/DescendantFonts [{child} 0 R] /ToUnicode {to_unicode} 0 R >>")


# ---------------------------------------------------------------------------
# 1ページ
# ---------------------------------------------------------------------------
@dataclass
class _Page:
    width: float
    height: float
    ops: Sequence[Any]
    images: list[int] = field(default_factory=list)


def _numbers(v: Iterable[Any]) -> list[float]:
    out = [float(x) for x in v]
    if not np.isfinite(out).all():
        raise SceneError("座標が数ではありません。")
    return out


def _content(page: _Page, texts: dict[int, list[tuple[_Face | None, str]]],
             fonts: list[_Face], alphas: dict[float, str]) -> str:
    H = page.height
    out = [f"{PX} 0 0 {PX} 0 0 cm", "1 j"]

    def alpha(a: float) -> str:
        return alphas.setdefault(round(min(1.0, max(0.0, a)), 3), f"/A{len(alphas)}")

    def paint(shape: str, fill: Any, stroke: Any, width: float, a: float, close: bool) -> None:
        if not fill and not stroke:
            return
        g = ["q", f"{alpha(a)} gs"] if a < 1 else ["q"]
        if fill:
            g.append(f"{_rgb(fill)} rg")
        if stroke:
            g.append(f"{_rgb(stroke)} RG {_n(width)} w")
        verb = {(True, True): "b" if close else "B", (True, False): "f",
                (False, True): "s" if close else "S"}[(bool(fill), bool(stroke))]
        out.append(" ".join([*g, shape, verb, "Q"]))

    for i, op in enumerate(page.ops):
        kind = op[0]
        if kind == "image":
            x, y, w, h = _numbers(op[1:5])
            k = int(op[5])
            if k not in page.images:
                page.images.append(k)
            out.append(f"q {_n(w)} 0 0 {_n(h)} {_n(x)} {_n(H - y - h)} cm /I{k} Do Q")
        elif kind == "rect":
            x, y, w, h = _numbers(op[1:5])
            fill, stroke, lw, a = op[5], op[6], *_numbers(op[7:9])
            paint(f"{_n(x)} {_n(H - y - h)} {_n(w)} {_n(h)} re", fill, stroke, lw, a, True)
        elif kind == "path":
            p = _numbers(op[1])
            if len(p) < 4 or len(p) % 2:
                raise SceneError("線の点が足りません。")
            pts = [f"{_n(p[j])} {_n(H - p[j + 1])}" for j in range(0, len(p), 2)]
            lw, a = _numbers(op[5:7])
            paint(f"{pts[0]} m " + " ".join(f"{q} l" for q in pts[1:]),
                  op[3], op[4], lw, a, bool(op[2]))
        elif kind == "text":
            x, y, size = _numbers((op[1], op[2], op[4]))
            runs = texts[i]
            wide = sum(face.width[face.code[ord(c)]] for face, s in runs if face for c in s)
            wide = wide * size / 1000 or float(op[9])
            back = {"l": 0.0, "c": 0.5, "r": 1.0}[op[3]] * wide
            angle, = _numbers([-math.pi / 2 if op[7] is True else op[7]])
            cos, sin = math.cos(angle), math.sin(angle)
            place = f"{_n(cos)} {_n(-sin)} {_n(sin)} {_n(cos)} {_n(x - back * cos)} {_n(H - y + back * sin)} Tm"
            show = []
            for face, s in runs:
                if face is None:            # どの書体にも無い字
                    show.append(f"/F0 {_n(size)} Tf ({'?' * len(s)}) Tj")
                else:
                    hexes = "".join(f"{face.code[ord(c)]:04x}" for c in s)
                    show.append(f"/F{fonts.index(face) + 1} {_n(size)} Tf <{hexes}> Tj")
            if len(op) > 10:                # 縁だけ
                color, (lw, a) = op[10][0], _numbers(op[10][1:3])
                out += [f"q {alpha(a)} gs {_rgb(color)} RG {_n(lw)} w", f"BT 1 Tr {place}", *show, "ET", "Q"]
            else:
                out += [f"BT {_rgb(op[5])} rg {place}", *show, "ET"]
        else:
            raise SceneError(f"知らない種類です: {kind!r}")
    return "\n".join(out)


def render(scene: dict[str, Any], creator: str = "CytoCanvas",
           now: datetime | None = None) -> bytes:
    """描くものの並びを PDF にする。読めないところがあれば :class:`SceneError`。"""
    try:
        return _render(scene, creator, now or datetime.now().astimezone())
    except (IndexError, KeyError, TypeError, ValueError) as exc:
        if isinstance(exc, SceneError):
            raise
        raise SceneError(f"描くものの並びが読めません: {exc}") from exc


def _render(scene: dict[str, Any], creator: str, now: datetime) -> bytes:
    pages = [_Page(*_numbers((p["width"], p["height"])), p["ops"]) for p in scene["pages"]]
    if not pages:
        raise SceneError("ページがありません。")
    for p in pages:
        if not (0 < p.width * PX <= MAX_SIDE_PT and 0 < p.height * PX <= MAX_SIDE_PT):
            raise SceneError("ページの大きさが、PDF に入る範囲を超えています。")

    # ---- 1周目: どの字を使うかを数えて、書体を作る ----
    fonts = _Fonts()
    texts = [{i: fonts.runs(str(op[8]), bool(op[6])) for i, op in enumerate(p.ops)
              if op[0] == "text"} for p in pages]
    w = _Writer()
    root, tree, info = w.reserve(), w.reserve(), w.reserve()
    names = [f"/F{i} {_embed(w, face, _tag(i))} 0 R" for i, face in enumerate(fonts.used, 1)]
    if any(face is None for page in texts for runs in page.values() for face, _ in runs):
        names.append("/F0 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica "
                     "/Encoding /WinAnsiEncoding >>")

    # ---- 2周目: 描く ----
    alphas: dict[float, str] = {}
    bodies = [_content(p, texts[i], fonts.used, alphas) for i, p in enumerate(pages)]
    images = {k: _image(w, scene["images"][k], (255, 255, 255))
              for k in sorted({k for p in pages for k in p.images})}
    states = " ".join(f"{name} << /ca {_n(a)} /CA {_n(a)} >>" for a, name in alphas.items())
    kids = []
    for p, body in zip(pages, bodies):
        xs = " ".join(f"/I{k} {images[k]} 0 R" for k in p.images)
        kids.append(w.put(
            f"<< /Type /Page /Parent {tree} 0 R "
            f"/MediaBox [0 0 {_n(p.width * PX)} {_n(p.height * PX)}] "
            f"/Resources << /Font << {' '.join(names)} >> /XObject << {xs} >> "
            f"/ExtGState << {states} >> >> /Contents {w.stream(body.encode('latin-1'))} 0 R >>"))
    w.put(f"<< /Type /Pages /Count {len(kids)} /Kids [{' '.join(f'{k} 0 R' for k in kids)}] >>",
          tree)
    w.put(f"<< /Type /Catalog /Pages {tree} 0 R >>", root)
    zone = now.strftime("%z") or "+0000"
    w.put(f"<< /Title {_hexstr(str(scene.get('title') or ''))} /Creator {_hexstr(creator)} "
          f"/CreationDate (D:{now:%Y%m%d%H%M%S}{zone[:3]}'{zone[3:]}') >>", info)
    return w.done(root, info)


def _tag(i: int) -> str:
    """書体を一部だけ埋めた印（大文字6つ）。"""
    return "CYTO" + chr(65 + i // 26 % 26) + chr(65 + i % 26)


def platform_has_fonts() -> bool:
    """文字を埋め込める書体が1つでもあるか（配布先の点検用）。"""
    return any(_coverage(p, n) for p, n in _FACES[False])


if __name__ == "__main__":                  # pragma: no cover
    print(sys.platform, platform_has_fonts())
