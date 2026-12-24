"""図の PDF（core/pdf.py と POST /api/export/pdf）。

ほかの道具に頼らず、できた PDF をここで読み直して、文字・線・画像が入っていることを見る。
"""

from __future__ import annotations

import base64
import io
import math
import re
import zlib

import numpy as np
import pytest
from PIL import Image

from core import pdf


def png(a: np.ndarray) -> str:
    buf = io.BytesIO()
    Image.fromarray(a).save(buf, "PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def text(s: str, x=50, y=50, ha="l", bold=False, turn=False) -> list:
    return ["text", x, y, ha, 10, "#141414", bold, turn, s, 60]


def scene(*ops, images=(), pages=1, title="図") -> dict:
    return {"title": title, "images": list(images),
            "pages": [{"width": 400, "height": 300, "ops": list(ops)}] * pages}


class Read:
    """xref をたどって中身を取り出す（このアプリが書く形だけを読む）。"""

    def __init__(self, raw: bytes) -> None:
        assert raw.startswith(b"%PDF-1.") and raw.endswith(b"%%EOF\n")
        at = int(re.search(rb"startxref\n(\d+)\n", raw)[1])
        n = int(re.match(rb"xref\n0 (\d+)\n", raw[at:])[1])
        rows = re.findall(rb"(\d{10}) \d{5} n \n", raw[at:])
        assert len(rows) == n - 1
        self.obj: dict[int, bytes] = {}
        for i, p in enumerate(rows, 1):
            body = raw[int(p):]
            assert body.startswith(b"%d 0 obj\n" % i), "xref の位置がずれている"
            self.obj[i] = body[body.index(b"\n") + 1:body.index(b"\nendobj")]
        self.pages = [b for b in self.obj.values() if b"/Type /Page " in b]

    def stream(self, i: int) -> bytes:
        head, _, rest = self.obj[i].partition(b"\nstream\n")
        size = int(re.search(rb"/Length (\d+)", head)[1])
        assert rest[size:] == b"\nendstream", "長さが合わない"
        return zlib.decompress(rest[:size])

    def content(self, page: int = 0) -> str:
        return self.stream(int(re.search(rb"/Contents (\d+) 0 R", self.pages[page])[1])).decode()

    def fonts(self, page: int = 0) -> dict[str, dict[int, str]]:
        """書体の札（/F1 など）→ 文字の番号 → 文字。"""
        out = {}
        for tag, i in re.findall(rb"/(F\d+) (\d+) 0 R", self.pages[page]):
            m = re.search(rb"/ToUnicode (\d+)", self.obj[int(i)])
            if m:
                pairs = re.findall(r"<(\w{4})> <(\w+)>", self.stream(int(m[1])).decode())
                out[tag.decode()] = {int(c, 16): bytes.fromhex(u).decode("utf-16-be") for c, u in pairs
                                     if c != "0000" or u != "ffff"}
        return out

    def texts(self, page: int = 0) -> list[str]:
        fonts, out = self.fonts(page), []
        for block in re.findall(r"BT (.*?)\nET", self.content(page), re.S):
            s = ""
            for tag, hexes, plain in re.findall(r"/(F\d+) \S+ Tf (?:<(\w*)>|\((.*?)\)) Tj", block):
                s += plain or "".join(fonts[tag][int(hexes[i:i + 4], 16)]
                                      for i in range(0, len(hexes), 4))
            out.append(s)
        return out


# ---------------------------------------------------------------------------
LINES = ["n = 3,149", "10³", "CD3⁺ 81.4%", "親ゲート", "細胞（PE-Cy7-A）±0.5 µm", "αβ × 2"]


def test_text_stays_text() -> None:
    """文字は文字のまま入る（検索も、Illustrator での直しもできる）。日本語・上付きも。"""
    got = Read(pdf.render(scene(*[text(s, y=20 * i) for i, s in enumerate(LINES)]))).texts()
    if not any("HiraginoSans" in p or "Noto" in p or "Yu" in p or "ipag" in p
               for p, _ in pdf._FACES[False] if pdf._coverage(p, _)):
        got, want = got[:1], LINES[:1]      # 日本語の書体が無い機械
    else:
        want = LINES
    assert got == want


def test_a_character_no_font_has_becomes_a_question_mark() -> None:
    assert Read(pdf.render(scene(text("a\ue123b")))).texts() == ["a?b"]


def test_only_the_used_glyphs_are_embedded() -> None:
    r = Read(pdf.render(scene(text("abc"), text("cab"))))
    assert [sorted(m.values()) for m in r.fonts().values()] == [["a", "b", "c"]]
    assert sum(len(b) for b in r.obj.values()) < 20_000


def test_alignment_uses_the_real_width() -> None:
    """右揃えの文字は、書体の幅ぶんだけ左から始まる（画面で測った幅ではなく）。"""
    def left(ha: str) -> float:
        c = Read(pdf.render(scene(text("AAAA", x=200, ha=ha)))).content()
        return float(re.search(r"1 0 0 1 (\S+) \S+ Tm", c)[1])
    assert left("l") == 200
    assert 200 - left("r") == pytest.approx(2 * (200 - left("c")), abs=0.01)
    assert 20 < 200 - left("r") < 35        # A は 0.6〜0.75 em


def test_text_can_lean() -> None:
    """右へ回す角度（画面の向き）。真左へは true でも書ける。"""
    def matrix(turn: object) -> list[float]:
        c = Read(pdf.render(scene(text("A", x=40, y=100, turn=turn)))).content()
        return [float(v) for v in re.search(r"rg (.*) Tm", c)[1].split()]
    assert matrix(False) == [1, 0, 0, 1, 40, 200]
    assert matrix(True) == [0, 1, -1, 0, 40, 200] == matrix(-math.pi / 2)
    assert matrix(math.pi / 6) == pytest.approx([0.866, -0.5, 0.5, 0.866, 40, 200])


def test_an_outline_is_drawn_without_filling() -> None:
    r = Read(pdf.render(scene([*text("43.9"), ["#ffffff", 4, 0.88]], text("43.9"))))
    assert r.texts() == ["43.9", "43.9"]
    assert re.search(r"q /A0 gs 1 1 1 RG 4 w\nBT 1 Tr 1 0 0 1 50 250 Tm\n[^\n]*\nET\nQ\nBT 0\.\d+ [^\n]* rg 1 0",
                     r.content())


def test_lines_and_fills_are_vectors() -> None:
    c = Read(pdf.render(scene(
        ["path", [10, 20, 110, 20, 60, 90], True, "#ff0000", "#0000ff", 1.5, 1],
        ["path", [10, 20, 110, 20], False, None, "#00ff00", 1, 1],
        ["rect", 5, 6, 7, 8, "#ffffff", None, 1, 0.5]))).content()
    assert "10 280 m 110 280 l 60 210 l b" in c         # y は下から上
    assert "0 1 0 RG 1 w 10 280 m 110 280 l S" in c
    assert re.search(r"/A\d gs 1 1 1 rg 5 286 7 8 re f", c)


def test_page_size_is_physical() -> None:
    """1 CSS px = 0.75 pt（画面・PNG・SVG・PDF で同じ大きさになる）。"""
    r = Read(pdf.render(scene(text("a"), pages=3)))
    assert len(r.pages) == 3
    assert b"/MediaBox [0 0 300 225]" in r.pages[0]


def test_image_keeps_its_pixels_and_sits_on_white() -> None:
    a = np.zeros((4, 6, 4), np.uint8)
    a[..., 0], a[..., 3] = 200, 255
    a[0, 0] = (0, 0, 0, 0)                              # 透けている → 白
    a[3, 5] = (10, 20, 30, 255)
    r = Read(pdf.render(scene(["image", 1, 2, 30, 20, 0], images=[png(a)])))
    i = next(k for k, b in r.obj.items() if b"/Subtype /Image" in b)
    head = r.obj[i]
    assert b"/Width 6 /Height 4" in head and b"/Interpolate false" in head
    pal = bytes.fromhex(re.search(rb"/Indexed /DeviceRGB \d+ <(\w+)>", head)[1].decode())
    rows = np.frombuffer(r.stream(i), np.uint8).reshape(4, 7)
    assert (rows[:, 0] == 2).all()                      # 1行前との差で入っている
    at = np.cumsum(rows[:, 1:], axis=0, dtype=np.uint8)
    rgb = np.frombuffer(pal, np.uint8).reshape(-1, 3)[at]
    assert rgb[0, 0].tolist() == [255, 255, 255]
    assert rgb[3, 5].tolist() == [10, 20, 30]
    assert rgb[1, 1].tolist() == [200, 0, 0]
    assert "30 0 0 20 1 278 cm /I0 Do" in r.content()


@pytest.mark.parametrize("bad", [
    {"title": "", "pages": [], "images": []},
    scene(["circle", 1, 2]),
    scene(["path", [1, 2], False, None, "#000000", 1, 1]),
    scene(["path", [1, 2, float("nan"), 4], False, None, "#000000", 1, 1]),
    scene(["rect", 0, 0, 1, 1, "red", None, 1, 1]),
    scene(["rect", 0, 0, 1]),
    scene(["image", 0, 0, 1, 1, 0]),
    scene(["image", 0, 0, 1, 1, 0], images=["data:image/png;base64,AAAA"]),
    scene(["image", 0, 0, 1, 1, 0], images=["https://example.com/a.png"]),
    {"title": "", "pages": [{"width": 1e9, "height": 10, "ops": []}], "images": []},
])
def test_a_broken_scene_is_refused(bad: dict) -> None:
    with pytest.raises(pdf.SceneError):
        pdf.render(bad)


# ---------------------------------------------------------------------------
def test_endpoint(api_client) -> None:
    r = api_client.post("/api/export/pdf", json=scene(text("CD4"), title="図_gating"))
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "application/pdf"
    assert "filename*=UTF-8''%E5%9B%B3_gating.pdf" in r.headers["content-disposition"]
    assert Read(r.content).texts() == ["CD4"]

    r = api_client.post("/api/export/pdf", json=scene(["circle"]))
    assert r.status_code == 400 and r.json()["error"]["code"] == "BAD_SCENE"
