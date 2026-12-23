"""ほかの人から受け取ったファイルで、困ったことが起きない（core/hostile.py と、画面の配り方）。

固定すること:
  - ゲートの色は、どこから入っても ``#rrggbb`` か None になる。ワークシートは開ける
  - 小さいのに広げると巨大になる中身（ワークシート・列・細胞画像）は、広げきる前に断る
  - 画面は、このサーバが配ったスクリプトしか動かさない。index.html の中には書かない
"""

from __future__ import annotations

import base64
import json
import re
import tracemalloc
import zipfile
import zlib
from pathlib import Path

import numpy as np
import pytest

from core import bundle, derived, hostile, tiffpages, workspace
from core.fcsfile import ByteSource

#: 色のふりをして、図の中に別のものを差し込む文字列（害の無い目印だけ）
SMUGGLED = '#1f4e79"/><image href="x" onerror="window.ran=1"/><rect fill="none'
FRONTEND = Path(__file__).resolve().parents[2] / "frontend"
GATE = {"id": "g1", "name": "P1", "type": "rect", "parent": None, "space": "analysis",
        "channels": ["FSC-A", "SSC-A"], "vertices": [[0, 0], [1, 0], [1, 1], [0, 1]]}


# ---------------------------------------------------------------------------
# 色
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("given,want", [
    ("#1f4e79", "#1f4e79"),
    ("#1F4E79", "#1f4e79"),
    ("#FF1F4E79", "#1f4e79"),              # BD FACSuite の #AARRGGBB
    ("Tomato", "#ff6347"),                 # 同じく、CSS の名前
    ("Indigo", "#4b0082"),
    (None, None),
    (0x1F4E79, None),
    ("", None),
    ("#123", None),
    ("#1f4e79\n", None),
    ("Mauvelous", None),
    ("url(https://example.org/x.png)", None),
    (SMUGGLED, None),
])
def test_gate_color(given, want):
    assert hostile.gate_color(given) == want


def _doc() -> dict:
    return {"version": 1, "samples": [], "gates": [{**GATE, "color": SMUGGLED},
                                                   {**GATE, "id": "g2", "color": "Tomato"}]}


def _colors(client) -> list:
    return [g["color"] for g in client.get("/api/gates").json()["gates"]]


@pytest.mark.parametrize("zipped", [False, True])
def test_worksheet_opens_without_the_smuggled_color(api_client, tmp_path, zipped):
    path = str(tmp_path / "a.facsws")
    if zipped:
        with zipfile.ZipFile(path, "w") as z:
            z.writestr(bundle.BUNDLE_DOC, json.dumps(_doc()))
    else:
        Path(path).write_text(json.dumps(_doc()), encoding="utf-8")
    res = api_client.post("/api/workspace/load", json={"path": path, "apply": True})
    assert res.status_code == 200, res.text
    assert _colors(api_client) == [None, "#ff6347"]


def test_gate_api_drops_the_smuggled_color(api_client):
    api_client.post("/api/session/reset?close_samples=true")
    res = api_client.post("/api/gates", json={"gate": {**GATE, "color": SMUGGLED}})
    assert res.status_code == 200, res.text
    assert _colors(api_client) == [None]


# ---------------------------------------------------------------------------
# 広げると巨大になるもの
# ---------------------------------------------------------------------------
def _peak(f) -> int:
    """``f`` の間に使ったメモリの山（バイト）。"""
    tracemalloc.start()
    try:
        f()
        return tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


@pytest.fixture(scope="module")
def bomb(tmp_path_factory) -> str:
    """数百 KB の ZIP。中身はどれも、広げると 100 MB の空白。"""
    path = str(tmp_path_factory.mktemp("bomb") / "a.facsws")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name in (bundle.BUNDLE_DOC, "fcs/a.fcs"):
            with z.open(name, "w") as fh:
                for _ in range(100):
                    fh.write(b" " * (1 << 20))
    return path


def test_zip_bomb_is_refused_before_it_is_expanded(api_client, bomb):
    def tries() -> None:
        res = api_client.post("/api/workspace/load", json={"path": bomb, "apply": True})
        assert res.status_code == 400
        assert "0.1 GB" in res.json()["error"]["message"]
        with pytest.raises(zipfile.BadZipFile):
            ByteSource.in_zip(bomb, "fcs/a.fcs")
        with pytest.raises(zipfile.BadZipFile):
            bundle.BundleMemberRef(bomb, "fcs/a.fcs").open()

    assert _peak(tries) < 20 << 20


def test_worksheet_of_identical_gates_is_not_mistaken_for_a_bomb():
    """まったく同じゲートが2万個並ぶ書類（本物には無いほど縮む）でも、上限には届かない。"""
    text = workspace.dumps({"version": 1, "samples": [],
                            "gates": [{**GATE, "id": f"g{i}"} for i in range(20_000)]}).encode()
    assert len(text) / len(zlib.compress(text)) < hostile._MAX_RATIO


def test_derived_column_is_not_expanded_past_the_cells():
    text = base64.b64encode(zlib.compress(bytes(200 << 20), 9)).decode()

    def read() -> None:
        with pytest.raises(ValueError, match="細胞の数が合わない"):
            derived.unpack(text, 1000, "umap")

    assert _peak(read) < 5 << 20


def _tiff(width: int, height: int, packed: bytes) -> bytes:
    """圧縮したストリップ1本の TIFF。"""
    tags = [(256, 4, width), (257, 4, height), (258, 3, 32), (259, 3, 8), (273, 4, 0),
            (277, 3, 1), (278, 4, height), (279, 4, len(packed)), (339, 3, 3)]
    at = 8 + 2 + 12 * len(tags) + 4
    head = b"II" + (42).to_bytes(2, "little") + (8).to_bytes(4, "little")
    body = len(tags).to_bytes(2, "little")
    for tag, kind, value in tags:
        body += (tag.to_bytes(2, "little") + kind.to_bytes(2, "little") + (1).to_bytes(4, "little")
                 + (at if tag == 273 else value).to_bytes(4, "little"))
    return head + body + bytes(4) + packed


def test_cell_image_is_not_expanded_past_its_size():
    want = np.arange(12, dtype="<f4").reshape(3, 4)
    honest = zlib.compress(want.tobytes())
    assert np.array_equal(tiffpages.read_tiff_pages(_tiff(4, 3, honest))[0].data, want)

    longer = zlib.compress(want.tobytes() + bytes(200 << 20), 9)
    assert _peak(lambda: tiffpages.read_tiff_pages(_tiff(4, 3, longer))) < 5 << 20
    with pytest.raises(tiffpages.CellViewError, match="大きすぎる"):
        tiffpages.read_tiff_pages(_tiff(100_000, 100_000, longer))


# ---------------------------------------------------------------------------
# 画面の配り方
# ---------------------------------------------------------------------------
def test_page_runs_only_the_scripts_we_serve(tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.main import Web

    (tmp_path / "index.html").write_text("<!doctype html>", encoding="utf-8")
    app = FastAPI()
    app.mount("/", Web(directory=str(tmp_path), html=True))
    rules = dict(r.split(" ", 1) for r in
                 TestClient(app).get("/").headers["content-security-policy"].split("; "))
    assert rules["default-src"] == "'self'"
    assert "script-src" not in rules and "connect-src" not in rules      # default-src のまま
    assert rules["frame-ancestors"] == "'none'"


def test_index_html_has_no_script_inside():
    """中に書いたスクリプトは CSP が動かさない。書いても、黙って効かない。"""
    html = (FRONTEND / "index.html").read_text(encoding="utf-8")
    scripts = re.findall(r"<script\b([^>]*)>(.*?)</script>", html, re.S)
    assert scripts and all("src=" in attrs and not body.strip() for attrs, body in scripts)
    assert not re.search(r"\son\w+\s*=", html)
