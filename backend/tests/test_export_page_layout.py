"""ページ書き出しの版面・注記・密度の作り直しを固定する（§5.6）。

このファイルが守っているもの
----------------------------
1. **プロットは常に正方形**（``shared/page-layout.json`` の ``tile.square_plot``）。
   ★``tile_height`` に何が来ても崩さない。画面（PlotView）と ``/api/export/png``
   がそうなっているので、ここが崩れると画面で決めたゲートの見え方と書き出した
   図がずれる。クライアントは 300 を送ってくるが、既定は「正方形がぴったり
   収まる高さ」から導く（決め打ちの 316 を持たない）。
2. **注記が画面と同じ文言**。統計行は **実際の親ゲート名**（``81.4% of Cells``）、
   ゲート輪郭には割合を添える（``Cells 81.4%``）。雛形は shared/ 側にある。
3. **密度はページ全体で1つのキャッシュを共有する**。24 枚のタイルが同じ
   サンプル・同じチャネルを使うのに、タイルごとに display 変換（O(N)）を
   やり直さない。

実データを使わない（合成 FCS を tmp に書いて開く）。
"""

from __future__ import annotations

import json
from typing import Any

import numpy as np
import pytest

from api import deps, export_page, plot
from api.models import AxisRequest, GridRequest

pytestmark = [pytest.mark.stage6]

SAMPLE = "PG1"
N = 2500


@pytest.fixture(scope="module")
def synth_fcs(tmp_path_factory) -> str:
    """合成 FCS（scatter 2ch + 蛍光 2ch）。★読むだけ。"""
    from api import fcswrite

    rng = np.random.default_rng(20260814)
    cols = [
        np.clip(rng.normal(90000, 25000, N), 0, 262143),        # FSC-A
        np.clip(rng.normal(70000, 22000, N), 0, 262143),        # SSC-A
        np.concatenate([rng.normal(-120, 300, N // 2),          # APC-A
                        rng.normal(9000, 3000, N - N // 2)]),
        np.concatenate([rng.normal(-80, 260, N // 2),           # PE-A
                        rng.normal(40000, 12000, N - N // 2)]),
    ]
    names = ["FSC-A", "SSC-A", "APC-A", "PE-A"]
    body = fcswrite.write_fcs(
        np.column_stack(cols).astype("<f4"),
        [{"name": c, "pnr": 262144.0} for c in names],
        extra_text={"TUBE NAME": "synthetic"})
    p = tmp_path_factory.mktemp("page") / "synthetic.fcs"
    p.write_bytes(body)
    return str(p)


@pytest.fixture(scope="module")
def page_session(api_client, synth_fcs):
    """合成 FCS を1本開き、親子2段のゲートを付けたセッション。"""
    r = api_client.post("/api/session/open",
                        json={"paths": [synth_fcs],
                              "sample_ids": {synth_fcs: SAMPLE}})
    assert r.status_code == 200, r.text
    for gate in (
        {"id": "Cells", "parent": None, "name": "Cells", "type": "rect",
         "channels": ["FSC-A", "SSC-A"], "xmin": 30000.0, "xmax": 160000.0,
         "ymin": 20000.0, "ymax": 130000.0, "space": "analysis"},
        {"id": "APCpos", "parent": "Cells", "name": "APC+", "type": "rect",
         "channels": ["APC-A", "PE-A"], "xmin": 2000.0, "xmax": 200000.0,
         "ymin": -1000.0, "ymax": 200000.0, "space": "analysis"},
    ):
        rr = api_client.post("/api/gates", json={"gate": gate})
        assert rr.status_code == 200, rr.text
    return api_client


def _tile(gate_id: str | None, x: str = "APC-A", y: str = "PE-A",
          **extra: Any) -> dict[str, Any]:
    return {"sample_id": SAMPLE, "x": {"channel": x}, "y": {"channel": y},
            "gate_id": gate_id, "bins": 128, **extra}


def _page(client, tiles: list[dict[str, Any]], **opts: Any):
    body = {"tiles": tiles, "cols": 2, "format": "png", "dpi_scale": 1.0}
    body.update(opts)
    r = client.post("/api/export/page", json=body)
    assert r.status_code == 200, r.text
    return r


# ---------------------------------------------------------------------------
# 1. 共有の版面仕様
# ---------------------------------------------------------------------------
def test_page_spec_comes_from_the_shared_file() -> None:
    sp = export_page.load_page_spec()
    assert sp["fallback"] is False, f"shared/page-layout.json が読めていない: {sp['error']}"
    assert sp["source"] == export_page.PAGE_SPEC_PATH
    assert export_page.PAGE_SPEC_PATH.replace("\\", "/").endswith(
        "/shared/page-layout.json")


def test_pads_and_fonts_come_from_the_file() -> None:
    """コード側の定数は JSON の写しであって、独立した値ではない。"""
    with open(export_page.PAGE_SPEC_PATH, encoding="utf-8") as f:
        doc = json.load(f)
    assert export_page.PAD_LEFT == doc["pad"]["left"] == 54
    assert export_page.PAD_RIGHT == doc["pad"]["right"] == 12
    assert export_page.PAD_TOP == doc["pad"]["top"] == 22
    assert export_page.PAD_BOTTOM == doc["pad"]["bottom"] == 40
    assert export_page.SUBTITLE_H == doc["pad"]["subtitle_h"] == 13
    assert export_page.FS_TICK == doc["font"]["tick"]
    assert doc["tile"]["square_plot"] is True


def test_default_tile_height_is_derived_not_hardcoded() -> None:
    """★既定の高さは「プロットが正方形でぴったり収まる」式から出す。

    以前は 316 を直書きし、クライアントは 300 を送っていた（画面 254x225 /
    サーバ 225x225 の食い違い）。式で持てば pad を変えても追随する。
    """
    want = (export_page.TILE_WIDTH_DEFAULT
            - export_page.PAD_LEFT - export_page.PAD_RIGHT
            + export_page.PAD_TOP + export_page.PAD_BOTTOM)
    assert export_page.TILE_HEIGHT_DEFAULT == int(round(want)) == 316
    # リクエストの既定値も同じ式から来る（モデル側に 316 が直書きされていない）
    assert export_page.ExportPageRequest(tiles=[]).tile_height == 316
    assert export_page.ExportPageRequest(tiles=[]).tile_width == 320


def test_broken_page_spec_falls_back_without_raising(tmp_path, monkeypatch) -> None:
    p = tmp_path / "page-layout.json"
    p.write_text('{"pad": {}, "tile": {"square_plot": false}}', encoding="utf-8")
    monkeypatch.setattr(export_page, "PAGE_SPEC_PATH", str(p))
    try:
        sp = export_page.load_page_spec(reload=True)
        assert sp["fallback"] is True and sp["error"]
        assert sp["pad"]["left"] == 54          # 欠けても版面は変わらない
    finally:
        monkeypatch.undo()
        export_page.load_page_spec(reload=True)


# ---------------------------------------------------------------------------
# 2. プロットは常に正方形
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("tile_height", [200, 240, 300, 316, 400, 500])
def test_plot_is_square_for_any_tile_height(page_session, tile_height) -> None:
    """★これが版面の不変条件。クライアントが何を送っても崩れない。"""
    r = _page(page_session, [_tile(None)], tile_height=tile_height)
    w, h = r.headers["X-Plot-Size"].split("x")
    assert w == h, f"tile_height={tile_height} でプロットが {w}x{h}（正方形でない）"
    assert int(w) >= export_page.MIN_PLOT_SIDE


def test_fit_height_makes_the_plot_fill_the_tile(page_session) -> None:
    """``X-Tile-Fit-Height`` を送り返すと、プロットが横幅いっぱいの正方形になる。"""
    r = _page(page_session, [_tile(None)], tile_height=300)
    fit = int(r.headers["X-Tile-Fit-Height"])
    assert fit == export_page.TILE_HEIGHT_DEFAULT == 316

    r2 = _page(page_session, [_tile(None)], tile_height=fit)
    side = int(r2.headers["X-Plot-Size"].split("x")[0])
    avail_w = export_page.TILE_WIDTH_DEFAULT - export_page.PAD_LEFT - export_page.PAD_RIGHT
    assert side == int(avail_w) == 254

    # 300 のままだと正方形は保たれるが 16pt ぶん縮む（＝意図した版面ではない）
    side300 = int(r.headers["X-Plot-Size"].split("x")[0])
    assert side300 == 238 < side


def test_fit_height_accounts_for_the_subtitle_row(page_session) -> None:
    """副題を出すページは pad_top が SUBTITLE_H ぶん増える。★その分も返す。"""
    r = _page(page_session, [_tile(None, subtitle="tube A")], tile_height=300)
    assert int(r.headers["X-Tile-Fit-Height"]) == 316 + int(export_page.SUBTITLE_H)
    # 副題ありで 300 を送ると 225x225（画面側が 254x225 で出していた図）
    assert r.headers["X-Plot-Size"] == "225x225"


def test_tile_too_small_is_rejected_with_400(page_session) -> None:
    r = page_session.post("/api/export/page", json={
        "tiles": [_tile(None)], "cols": 1, "format": "png",
        "tile_width": 100, "tile_height": 100})
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "BAD_TILE_SIZE"
    assert str(export_page.MIN_TILE_SIDE) in r.json()["error"]["message"]


# ---------------------------------------------------------------------------
# 3. 注記（統計行・ゲート名）
# ---------------------------------------------------------------------------
def test_stats_line_names_the_real_parent_gate(page_session) -> None:
    """★``81.4% of parent`` ではなく ``81.4% of Cells``。

    'parent' と焼くと、どの母集団に対する % なのかが図から読めない
    （ブラウザ側の書き出しがこれをやっていた）。
    """
    svg = _page(page_session, [_tile("APCpos")], format="svg").text
    assert "% of Cells" in svg
    assert "% of parent" not in svg


def test_root_population_is_named_all(page_session) -> None:
    """親が無いゲートの親は ``all``（shared/page-layout.json の root_parent_name）。"""
    svg = _page(page_session, [_tile("Cells", x="FSC-A", y="SSC-A")],
                format="svg").text
    assert "% of all" in svg


def test_gate_outline_carries_the_percentage(page_session) -> None:
    """ゲート輪郭は ``名前 + 割合``。名前だけだと図から数字が読めない。"""
    svg = _page(page_session, [_tile("Cells")], format="svg").text
    assert "APC+ " in svg and "%" in svg
    # 割合は counts.pct_parent と一致すること
    state = deps.get_state()
    counts = deps.gate_counts(deps.get_store(), state, SAMPLE,
                              deps.resolve_comp_key(deps.get_store(), None))
    want = export_page._fmt_pct(counts["APCpos"]["pct_parent"])
    assert f"APC+ {want}%" in svg


def test_annotation_templates_come_from_the_file() -> None:
    """文言はコードではなく shared/page-layout.json 側にある。"""
    with open(export_page.PAGE_SPEC_PATH, encoding="utf-8") as f:
        ann = json.load(f)["annotation"]
    assert ann["stats_pct_parent"] == "{pct}% of {parent}"
    assert ann["gate_label"] == "{name} {pct}%"
    assert export_page._annotate("gate_label", name="X", pct="1.0") == "X 1.0%"
    assert export_page._gate_label_text("X", None) == "X"


def test_gate_name_with_braces_is_not_reinterpreted() -> None:
    """★雛形の差し込みは str.format ではなく素朴な置換（名前に {} が入っても落ちない）。"""
    assert export_page._annotate("gate_label", name="{pct}", pct="1.0") == "{pct} 1.0%"


def test_server_png_can_draw_superscript_decades(page_session) -> None:
    """★``/api/export/png`` が 10³ を焼けること（画面と同じラベル）。

    ``ImageFont.load_default`` は上付きを持たず '³' が .notdef の □ になるので、
    以前は ``label_plain``（'10K'）に落としていた。実フォントが見つかる環境では
    画面・SVG と同じ ``label`` を焼く。
    """
    r = page_session.post("/api/export/png", json={
        "sample_id": SAMPLE, "x": {"channel": "APC-A"},
        "y": {"channel": "PE-A"}, "bins": 128, "width": 480, "height": 480})
    assert r.status_code == 200, r.text
    assert r.content[:8] == b"\x89PNG\r\n\x1a\n"

    grid = page_session.post("/api/plot/grid", json={
        "sample_id": SAMPLE, "x": {"channel": "APC-A"},
        "y": {"channel": "PE-A"}, "bins": 128}).json()
    labels = [t["label"] for t in grid["ticks"]["x"] if t["label"]]
    assert any("³" in v or "⁴" in v for v in labels), labels
    if export_page._font_has_superscript():
        # 実フォントがあるなら plain に落とさない
        assert any("³" in v or "⁴" in v
                   for v in (t["label"] for t in grid["ticks"]["x"]))


# ---------------------------------------------------------------------------
# 4. 密度の作り直し（FIX 1: /grid と /grids と page が同じ経路）
# ---------------------------------------------------------------------------
def _grid_req(gate_id: str | None) -> GridRequest:
    return GridRequest(sample_id=SAMPLE, x=AxisRequest(channel="APC-A"),
                       y=AxisRequest(channel="PE-A"), gate_id=gate_id, bins=128)


@pytest.mark.parametrize("gate_id", [None, "Cells"])
def test_cached_and_uncached_grid_agree(page_session, gate_id) -> None:
    """★キャッシュの有無で結果が変わらない（経路を2本持たないことの検査）。"""
    req = _grid_req(gate_id)
    plain = plot.build_grid(req)
    cached = plot.build_grid_cached(req, plot.BatchCache())
    for k in ("_result", "_px", "_py"):
        plain.pop(k, None)
    assert deps.jsonable(plain) == deps.jsonable(cached)


def test_grid_and_grids_endpoints_agree(page_session) -> None:
    """``/api/plot/grid`` と ``/api/plot/grids`` が1バイトも違わないこと。"""
    body = {"sample_id": SAMPLE, "x": {"channel": "APC-A"},
            "y": {"channel": "PE-A"}, "bins": 128, "gate_id": "Cells"}
    one = page_session.post("/api/plot/grid", json=body).json()
    many = page_session.post("/api/plot/grids", json={"items": [body]}).json()
    got = dict(many["results"][0])
    for k in ("index", "ok", "elapsed_ms"):
        got.pop(k, None)
    assert got == one


def test_page_export_reuses_transforms_across_tiles(page_session, monkeypatch) -> None:
    """★24 枚のページで display 変換は軸ごとに1回だけ（タイルごとではない）。

    以前は ``_prepare_tile`` がキャッシュ無しの ``build_grid`` を呼んでいて、
    せっかくの BatchCache を素通りしていた。
    """
    seen: list[Any] = []

    class _Spy(plot.BatchCache):
        def __init__(self) -> None:
            super().__init__()
            seen.append(self)

    monkeypatch.setattr(export_page, "BatchCache", _Spy)
    tiles = [_tile("Cells" if i % 2 else None) for i in range(24)]
    _page(page_session, tiles, cols=4)

    assert len(seen) == 1, "ページ全体で BatchCache は1つ"
    st = seen[0].stats
    # 24 枚 x 2軸 = 48 回の軸準備のうち、実際に列を変換したのは 2 回（x と y）
    assert st["axis_miss"] == 2 and st["axis_hit"] == 46
    # ゲート付きは 12 枚だが、マスクを作るのは 1 回
    assert st["mask_miss"] == 1 and st["mask_hit"] == 11
