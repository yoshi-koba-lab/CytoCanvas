"""core/cellview.py と /api/images — S8 / A8 の細胞画像（人工データだけで固定する）。

固定すること:
  - 抽出 TIFF の名前の規則を**多数決**で読み、番号 → ファイルが引ける（サブフォルダ / 直置き / zip）
  - TIFF のページ = チャネル（PageName）、float32、どちらのバイト順も、圧縮は Pillow に回る
  - [時間][キャリア] を転置して横 = 時間、縦横比は解像度タグ（無ければ 1.2）
  - CVW: 容器（ヘッダ・索引・末尾 JSON）と近似の復号（キャリアの振幅が 128×A で出る）
  - 表示の既定は FCS の BD_IMAGEWALL_SETTINGS（COLORREF は 0x00BBGGRR）
  - 全幅は 99.9% 点。雑音だけのチャネルは中央値×20 を下限にして明るくしない
  - API: 母集団で絞る・並べ替え・画素の往復（16bit に詰めた誤差の範囲）・カーソル下の細胞
"""

from __future__ import annotations

import base64
import io
import json
import zlib

import numpy as np
import pytest

from core import cellview as cv, tiffpages

from _s8_fixtures import (CARRIERS, CHANNEL_NAMES, cell_planes, cvw_block, make_tiff_folder,
                          write_cvw, write_s8_fcs, zip_folder)


# ---------------------------------------------------------------------------
# 名前の規則
# ---------------------------------------------------------------------------

def test_naming_is_read_from_names_by_majority():
    names = ["Tube A_00000002.tiff", "Tube A_00000005.tiff", "sample.tiff",
             "見本_000001.tif", "Tube A_00011082.tiff", "notes.txt"]
    n = cv.infer_naming_from(names)
    assert (n.prefix, n.digits, n.suffix) == ("Tube A_", 8, ".tiff")
    assert n.number_of("Tube A_00011082.tiff") == 11082
    assert n.number_of("Tube B_00011082.tiff") is None
    assert n.number_of("Tube A_0001108x.tiff") is None
    assert n.file_name(11082) == "Tube A_00011082.tiff"
    assert cv.infer_naming("Tube_12.tiff") is None          # 6桁未満は抽出の名前ではない
    assert cv.subfolder_of(0) == "00000000"
    assert cv.subfolder_of(9999) == "00000000"
    assert cv.subfolder_of(10000) == "00010000"
    assert cv.subfolder_of(123456) == "00120000"


def test_naming_round_trips_and_rejects_bad_input():
    n = cv.Naming("X_", 8, ".tif", "flat", 1)
    assert cv.Naming.from_dict(n.to_dict()) == n
    with pytest.raises(cv.CellViewError):
        cv.Naming.from_dict({"digits": 0})
    with pytest.raises(cv.CellViewError):
        cv.Naming.from_dict({"digits": 8, "layout": "tree"})


# ---------------------------------------------------------------------------
# TIFF
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("big", [False, True])
def test_tiff_pages_round_trip(big):
    planes = cell_planes(3)
    pages = [tiffpages.TiffPage(n, p, 73.3, 88.0) for n, p in zip(CHANNEL_NAMES, planes)]
    got = tiffpages.read_tiff_pages(tiffpages.write_tiff_pages(pages, big_endian=big))
    assert [p.name for p in got] == CHANNEL_NAMES
    for a, b in zip(got, planes):
        assert a.data.dtype == np.float32
        np.testing.assert_array_equal(a.data, b)
    assert got[0].x_resolution == pytest.approx(73.3)
    assert got[0].y_resolution == pytest.approx(88.0)


def test_compressed_tiff_is_read():
    from PIL import Image
    a = np.arange(24, dtype=np.float32).reshape(4, 6)
    ims = [Image.fromarray(a * (k + 1)) for k in range(3)]
    buf = io.BytesIO()
    ims[0].save(buf, format="TIFF", compression="tiff_lzw", save_all=True, append_images=ims[1:])
    pages = tiffpages.read_tiff_pages(buf.getvalue())
    assert len(pages) == 3
    np.testing.assert_array_equal(pages[2].data, a * 3)


def test_not_a_tiff_says_so():
    with pytest.raises(cv.CellViewError):
        tiffpages.read_tiff_pages(b"PK\x03\x04" + b"\x00" * 20)


def test_pages_are_transposed_and_aspect_comes_from_resolution():
    planes = cell_planes(4, time_len=30)
    pages = [tiffpages.TiffPage(n, p, 73.3, 88.0) for n, p in zip(CHANNEL_NAMES, planes)]
    img = cv.image_from_pages(4, pages)
    assert (img.rows, img.cols) == (CARRIERS, 30)          # 縦 = キャリア、横 = 時間
    assert img.slots == [2, 3, 4, 5, 6, 7]
    assert img.names == CHANNEL_NAMES
    np.testing.assert_array_equal(img.plane(3), planes[1].T)
    assert img.aspect == pytest.approx(88.0 / 73.3)
    bare = [tiffpages.TiffPage(n, p) for n, p in zip(CHANNEL_NAMES, planes)]
    assert cv.image_from_pages(4, bare).aspect == pytest.approx(cv.DEFAULT_ASPECT)
    assert cv.image_from_pages(4, bare, slots=[4, 9]).slots == [4]


# ---------------------------------------------------------------------------
# 出所（フォルダ / zip / CVW）
# ---------------------------------------------------------------------------

EVENTS = [3, 17, 9999, 10000, 10005, 23456]


def test_tiff_folder_source(tmp_path):
    folder = make_tiff_folder(tmp_path, "Tube A", EVENTS)
    (folder / "00000000" / ".DS_Store").write_bytes(b"x")
    (folder / "00000000" / "readme.txt").write_text("not an image")
    src = cv.TiffFolderSource(str(folder))
    assert src.naming.layout == "subfolders"
    assert src.events.tolist() == EVENTS
    assert src.has(10000) and not src.has(10001)
    assert src.file_path(10005).endswith("00010000/Tube A_00010005.tiff")
    img = src.read(10005)
    np.testing.assert_array_equal(img.plane(4), cell_planes(10005)[2].T)
    assert [n for _s, n in src.channels] == CHANNEL_NAMES


def test_flat_folder_and_offset(tmp_path):
    folder = make_tiff_folder(tmp_path, "T", [1, 2, 5], subfolders=False)
    src = cv.TiffFolderSource(str(folder))
    assert src.naming.layout == "flat"
    assert src.events.tolist() == [1, 2, 5]
    # ファイル名が 1 始まりだった場合: offset=1 で FCS の 0 始まりにそろえる
    shifted = cv.TiffFolderSource(str(folder), cv.Naming("T_", 8, ".tiff", "flat", offset=1))
    assert shifted.events.tolist() == [0, 1, 4]
    np.testing.assert_array_equal(shifted.read(4).plane(3), cell_planes(5)[1].T)


def test_events_beyond_the_fcs_are_dropped_with_a_note(tmp_path):
    folder = make_tiff_folder(tmp_path, "T", [1, 2, 50], subfolders=False)
    src = cv.open_source(str(folder), n_events=10)
    assert src.events.tolist() == [1, 2]
    assert any("範囲" in p for p in src.problems)


def test_zip_source_reads_members_in_place(tmp_path):
    folder = make_tiff_folder(tmp_path, "Tube A", EVENTS)
    zpath = zip_folder(folder)
    src = cv.open_source(str(zpath))
    assert src.kind == "tiff-zip"
    assert src.events.tolist() == EVENTS
    np.testing.assert_array_equal(src.read(23456).plane(7), cell_planes(23456)[5].T)
    src.close()


def test_cvw_container_and_approximate_decode(tmp_path):
    rows, cols = CARRIERS, 12
    # ★振幅は大きめにする。波形は 16bit の整数に丸めて書くので、小さい振幅だと
    #   丸めの雑音（ビンあたり ±5 程度）が 1% を超える（復号の誤差ではない）。
    a = np.linspace(40, 200, rows, dtype=np.float64)[:, None] * np.ones((1, cols))
    ll = np.full((rows, cols), 160.0)
    ll[:, 5:8] = 80.0                                      # 細胞が光を遮る
    blocks = {1: cvw_block(101, a, hop=256, slot=3, light_loss=ll),
              4: cvw_block(104, a * 0.5, hop=256, slot=3, light_loss=ll)}
    path = tmp_path / "Tube A.cvw"
    write_cvw(path, blocks, n_events=6)
    src = cv.CvwSource(str(path), hop=256)
    assert src.approximate
    assert src.n_entries == 6
    assert src.events.tolist() == [1, 4]
    assert [n for _s, n in src.channels] == CHANNEL_NAMES
    assert src.light_loss_slot == 2
    assert src.aspect == pytest.approx(0.3 * 256 / 16)
    img = src.read(1)
    assert (img.rows, img.cols) == (rows, cols)
    # ★矩形フレームで整数ビンのキャリア → |X_k| = A × 256 / 2
    np.testing.assert_allclose(img.plane(3), 128 * a, rtol=0.01)
    np.testing.assert_allclose(src.read(4).plane(3), 64 * a, rtol=0.01)
    lightloss = img.plane(2)
    np.testing.assert_allclose(lightloss[:, 0], 1.0, rtol=0.01)       # 背景 = 1
    np.testing.assert_allclose(lightloss[:, 6], 0.5, rtol=0.02)       # 半分遮られた
    with pytest.raises(cv.CellViewError):
        src.read(2)


def test_cvw_rejects_other_files(tmp_path):
    p = tmp_path / "x.cvw"
    p.write_bytes(b"NOTCHORW" + b"\x00" * 200)
    with pytest.raises(cv.CellViewError):
        cv.CvwSource(str(p))


def test_discover_prefers_extracted_tiffs(tmp_path):
    fcs = tmp_path / "Tube A.fcs"
    fcs.write_bytes(b"")
    make_tiff_folder(tmp_path, "Tube A", [1], stamp="20260101_0000_00")
    make_tiff_folder(tmp_path, "Tube A", [1], stamp="20260102_0000_00")
    zip_folder(tmp_path / "Tube A_images_20260101_0000_00")
    write_cvw(tmp_path / "Tube A.cvw", {}, n_events=1)
    make_tiff_folder(tmp_path, "Tube AB", [1])              # 名前が前方一致するだけの別チューブ
    got = cv.discover(str(fcs))
    assert [(c["kind"], c["path"].rsplit("/", 1)[1]) for c in got] == [
        ("tiff-folder", "Tube A_images_20260102_0000_00"),
        ("tiff-folder", "Tube A_images_20260101_0000_00"),
        ("tiff-zip", "Tube A_images_20260101_0000_00.zip"),
        ("cvw", "Tube A.cvw"),
    ]
    assert cv.is_image_folder_name("Tube A_images_20260102_0000_00")
    assert not cv.is_image_folder_name("20250411")          # 日付のフォルダは潜る


# ---------------------------------------------------------------------------
# 表示の既定・全幅
# ---------------------------------------------------------------------------

def test_display_defaults_from_fcs_keyword():
    from _s8_fixtures import IMAGEWALL_SETTINGS
    channels = list(zip(range(2, 8), CHANNEL_NAMES))
    disp, origin = cv.display_defaults(channels, {cv.IMAGEWALL_KEYWORD: IMAGEWALL_SETTINGS})
    assert origin == "fcs"
    by = {d["slot"]: d for d in disp}
    assert by[6]["color"] == "#ffbe32"          # 3325695 = 0x32BEFF を BGR として読むと橙
    assert by[6]["enabled"] is False
    assert (by[6]["black"], by[6]["white"], by[6]["gamma"], by[6]["smoothing"]) == (0.1, 0.6, 1.5, 2)
    assert by[2]["color"] == "#bdbdbd"
    assert by[3]["color"] == cv.DEFAULT_COLORS[3]           # 設定に無いチャネルは既定
    disp2, origin2 = cv.display_defaults(channels, {cv.IMAGEWALL_KEYWORD: "{broken"})
    assert origin2 == "default" and all(d["enabled"] for d in disp2)


def test_imaging_mask_keyword():
    kw = {cv.FIRE_KEYWORD: json.dumps({"ImagingMaskSettings": {"MaskConfiguration": [
        {"InputChannelId": 4, "Threshold": 8192}]}})}
    assert cv.imaging_mask(kw) == {"slot": 4, "fraction": pytest.approx(8192 / 65535)}
    assert cv.imaging_mask({}) is None
    assert cv.imaging_mask({cv.FIRE_KEYWORD: "[]"}) is None


def test_scale_keeps_empty_channels_dark():
    rng = np.random.default_rng(1)
    imgs = []
    for ev in range(10):
        noise = np.abs(rng.normal(0, 1, (CARRIERS, 20))).astype(np.float32)
        cell = noise.copy()
        cell[40:60, 5:15] += 500
        ll = (1000 - 400 * (cell > 100)).astype(np.float32)
        imgs.append(cv.CellImage(ev, CARRIERS, 20, 1.2, [2, 3, 5], ["LightLoss", "FSC", "BP"],
                                 [ll, cell, noise]))
    s = cv.measure_scale(imgs, light_loss=[2])
    assert s[3] > 400                         # 細胞のあるチャネル: 細胞の明るさ
    med = float(np.median(np.concatenate([i.planes[2].ravel() for i in imgs])))
    assert s[5] == pytest.approx(20 * med, rel=0.01)   # 雑音だけ: 下限（中央値×20）
    assert s[2] == pytest.approx(1000, rel=0.01)       # LightLoss は 99.9% 点そのもの


def test_cache_respects_its_budget():
    c = cv.ImageCache(budget_bytes=3 * 104 * 10 * 4)
    mk = lambda e: cv.CellImage(e, 104, 10, 1.2, [2], ["x"], [np.zeros((104, 10), np.float32)])
    for e in range(5):
        c.put(("s", "p", e), mk(e))
    assert c.get(("s", "p", 0)) is None and c.get(("s", "p", 4)) is not None
    c.drop(("s",))
    assert c.get(("s", "p", 4)) is None


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------

N = 30000
IMAGED = [0, 3, 17, 9999, 10000, 10005, 23456, 29999]


@pytest.fixture()
def s8_sample(api_client, tmp_path):
    fcs = tmp_path / "Tube A.fcs"
    data = write_s8_fcs(fcs, N, IMAGED)
    make_tiff_folder(tmp_path, "Tube A", IMAGED)
    r = api_client.post("/api/session/open", json={"paths": [str(fcs)]})
    assert r.status_code == 200, r.text
    sid = r.json()["samples"][0]["sample_id"]
    yield {"sid": sid, "data": data, "dir": tmp_path, "fcs": fcs}
    api_client.delete(f"/api/session/samples/{sid}")


def _decode(img: dict) -> dict[int, np.ndarray]:
    raw = zlib.decompress(base64.b64decode(img["data"]))
    q = np.frombuffer(raw, dtype="<u2").reshape(len(img["slots"]), img["rows"], img["cols"])
    return {s: img["lo"][k] + q[k].astype(np.float64) / 65535 * (img["hi"][k] - img["lo"][k])
            for k, s in enumerate(img["slots"])}


def test_status_finds_images_beside_the_fcs(api_client, s8_sample):
    r = api_client.get(f"/api/images/{s8_sample['sid']}")
    assert r.status_code == 200, r.text
    st = r.json()
    assert st["available"] and st["kind"] == "tiff-folder"
    assert st["n_images"] == len(IMAGED)
    assert [c["name"] for c in st["channels"]] == CHANNEL_NAMES
    assert st["display_source"] == "fcs"
    assert st["waveform_present"] == {"column": "WaveformPresent", "n_flagged": len(IMAGED),
                                      "n_images": len(IMAGED), "n_both": len(IMAGED),
                                      "only_flag": 0, "only_image": 0}
    assert st["rows"] == CARRIERS and st["cols"] == 24
    assert st["aspect"] == pytest.approx(88.0 / 73.3)
    assert set(st["scale"]) == {"2", "3", "4", "5", "6", "7"}
    assert st["light_loss_slots"] == [2]


def test_events_sorted_and_paged(api_client, s8_sample):
    sid = s8_sample["sid"]
    r = api_client.post("/api/images/events", json={
        "sample_id": sid, "sort_by": "Eccentricity", "descending": True, "limit": 3,
        "value_channels": ["Eccentricity"]})
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["total"] == len(IMAGED)
    assert d["events"] == [29999, 23456, 10005]           # Eccentricity は番号に比例
    assert d["values"]["Eccentricity"][0] == pytest.approx(29999 / N, rel=1e-6)
    r2 = api_client.post("/api/images/events", json={"sample_id": sid, "offset": 6, "limit": 5})
    assert r2.json()["events"] == IMAGED[6:]
    r3 = api_client.post("/api/images/events", json={"sample_id": sid, "sort_by": "random", "seed": 3,
                                                      "limit": 100})
    assert sorted(r3.json()["events"]) == IMAGED


def test_events_follow_the_gate(api_client, s8_sample):
    sid, data = s8_sample["sid"], s8_sample["data"]
    lo, hi = 1e4, 1.05e5
    gate = {"id": "g_img", "name": "half", "parent": None, "type": "rect",
            "channels": ["FSC-A", "SSC-A"],
            "vertices": [[lo, 0], [hi, 0], [hi, 3e5], [lo, 3e5]]}
    assert api_client.post("/api/gates", json={"gate": gate}).status_code == 200
    try:
        r = api_client.post("/api/images/events", json={"sample_id": sid, "gate_id": "g_img",
                                                         "limit": 100})
        want = [e for e in IMAGED if lo <= data[e, 0] <= hi]
        assert r.json()["events"] == want
    finally:
        api_client.delete("/api/gates/g_img")


def test_pixels_round_trip_within_16bit(api_client, s8_sample):
    sid = s8_sample["sid"]
    r = api_client.post("/api/images/pixels", json={"sample_id": sid, "events": [10005, 4],
                                                     "value_channels": ["FITC-A"]})
    assert r.status_code == 200, r.text
    d = r.json()
    assert [m["event"] for m in d["missing"]] == [4]
    assert d["approximate"] is False
    img = d["images"][0]
    assert img["event"] == 10005 and img["slots"] == [2, 3, 4, 5, 6, 7]
    planes = _decode(img)
    for k, s in enumerate(img["slots"]):
        want = cell_planes(10005)[k].T
        span = float(want.max() - want.min()) or 1.0
        assert np.max(np.abs(planes[s] - want)) <= span / 65535 + 1e-3
    assert d["values_events"] == [10005, 4]
    assert d["values"]["FITC-A"][0] == pytest.approx(float(s8_sample["data"][10005, 2]), rel=1e-6)
    one = api_client.post("/api/images/pixels", json={"sample_id": sid, "events": [3], "slots": [5]})
    assert one.json()["images"][0]["slots"] == [5]


def test_nearest_and_locate(api_client, s8_sample):
    sid, data = s8_sample["sid"], s8_sample["data"]
    lin = {"type": "linear", "T": 262144}
    x = {"channel": "FSC-A", "display": lin}
    y = {"channel": "SSC-A", "display": lin}
    loc = api_client.post("/api/images/locate", json={"sample_id": sid, "x": x, "y": y,
                                                       "events": [23456]}).json()
    px, py = loc["points"][0]["x"], loc["points"][0]["y"]
    assert px == pytest.approx(data[23456, 0] / 262144, rel=1e-4)
    r = api_client.post("/api/images/nearest", json={
        "sample_id": sid, "x": x, "y": y, "point": [px + 0.001, py], "px_per_unit": [500, 500],
        "radius_px": 10})
    assert r.json()["event"] == 23456
    far = api_client.post("/api/images/nearest", json={
        "sample_id": sid, "x": x, "y": y, "point": [5.0, 5.0], "px_per_unit": [500, 500],
        "radius_px": 10})
    assert far.json()["event"] is None


def test_manual_attach_zip_and_detach(api_client, s8_sample):
    sid, d = s8_sample["sid"], s8_sample["dir"]
    zpath = zip_folder(d / "Tube A_images_20260101_0000_00")
    r = api_client.post(f"/api/images/{sid}/attach", json={"path": str(zpath)})
    assert r.status_code == 200, r.text
    assert r.json()["kind"] == "tiff-zip" and r.json()["manual"] is True
    bad = api_client.post(f"/api/images/{sid}/attach", json={"path": str(d / "nothing")})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "IMAGES_OPEN_FAILED"
    assert api_client.delete(f"/api/images/{sid}/attach").status_code == 200
    assert api_client.get(f"/api/images/{sid}").json()["kind"] == "tiff-folder"


def test_sample_without_images_says_where_to_put_them(api_client, tmp_path):
    fcs = tmp_path / "Plain.fcs"
    write_s8_fcs(fcs, 100, [])
    sid = api_client.post("/api/session/open", json={"paths": [str(fcs)]}).json()["samples"][0]["sample_id"]
    try:
        st = api_client.get(f"/api/images/{sid}").json()
        assert st["available"] is False and st["candidates"] == []
        r = api_client.post("/api/images/events", json={"sample_id": sid})
        assert r.status_code == 404 and r.json()["error"]["code"] == "IMAGES_NOT_FOUND"
    finally:
        api_client.delete(f"/api/session/samples/{sid}")


def test_recursive_open_skips_image_folders(api_client, tmp_path):
    sub = tmp_path / "20250411"
    sub.mkdir()
    write_s8_fcs(sub / "Tube A.fcs", 50, [1])
    folder = make_tiff_folder(sub, "Tube A", [1])
    # ★抽出フォルダの中に .fcs があっても拾わない（潜らない）
    write_s8_fcs(folder / "stray.fcs", 10, [])
    r = api_client.post("/api/session/open", json={"paths": [str(tmp_path)], "recursive": True})
    assert r.status_code == 200, r.text
    names = [s["path"].rsplit("/", 1)[1] for s in r.json()["samples"]]
    assert names == ["Tube A.fcs"]
    for s in r.json()["samples"]:
        api_client.delete(f"/api/session/samples/{s['sample_id']}")


# ---------------------------------------------------------------------------
# S8 / A8 の列の種別（画像の特徴量は蛍光ではない）
# ---------------------------------------------------------------------------

def test_image_feature_channels_are_not_fluorescence(tmp_path):
    from api.fcswrite import write_fcs
    from core.channels import classify_channels
    from core.fcs import parse_fcs

    names = ["FSC-A", "SSC-A", "LightLoss (Imaging)-A", "BB515-A", "Size (FSC)",
             "Eccentricity (SSC (Imaging))", "Max Intensity (Imaging BP 600/60)",
             "WaveformPresent", "Thing", "Delta CoM (FSC/eGFP)"]
    data = np.zeros((4, len(names)), dtype=np.float32)
    extra = {"$P9FEATURE": "Eccentricity",          # 名前が違っても $PnFEATURE が正
             "$P10FEATURE": "Height"}               # 名前は特徴量でもパルスの測定なら違う
    path = tmp_path / "s8.fcs"
    path.write_bytes(write_fcs(data, [{"name": n} for n in names], extra_text=extra))
    ch = {c.name: c for c in classify_channels(parse_fcs(str(path)))}
    image = {n for n, c in ch.items() if c.is_image}
    assert image == {"Size (FSC)", "Eccentricity (SSC (Imaging))",
                     "Max Intensity (Imaging BP 600/60)", "WaveformPresent", "Thing"}
    assert not any(ch[n].is_fluor for n in image)
    assert ch["LightLoss (Imaging)-A"].is_scatter and not ch["LightLoss (Imaging)-A"].is_fluor
    assert ch["BB515-A"].is_fluor and not ch["BB515-A"].is_image
    assert ch["Delta CoM (FSC/eGFP)"].is_fluor        # $PnFEATURE=Height なので画像の列ではない


def test_waveform_present_stored_as_integer_bits_is_fixed(api_client, tmp_path):
    """★実ファイルの癖: $DATATYPE=F なのに WaveformPresent が整数 1 のビット（= 1.4e-45）。"""
    from api.fcswrite import write_fcs
    from core.fcsfile import fix_integer_bits

    n = 50
    data = np.zeros((n, 3), dtype=np.float32)
    data[:, 0] = np.linspace(1, 2, n)
    data[:, 1] = np.where(np.arange(n) % 3 == 0, np.uint32(1).view(np.float32), 0)
    data[:, 2] = np.where(np.arange(n) % 2 == 0, 1e-41, 5.0)          # 非正規化数でも混ざれば直さない
    assert [fix_integer_bits(data[:, j].copy()) for j in range(3)] == [False, True, False]
    path = tmp_path / "bits.fcs"
    path.write_bytes(write_fcs(data, [{"name": "FSC-A"}, {"name": "WaveformPresent"}, {"name": "X"}]))
    r = api_client.post("/api/session/open", json={"paths": [str(path)]}).json()
    sid = r["samples"][0]["sample_id"]
    try:
        from api import deps
        col = np.asarray(deps.get_store().column(sid, "WaveformPresent"))
        assert sorted(set(col.tolist())) == [0.0, 1.0]
        assert int(col.sum()) == len(range(0, n, 3))
        assert any("整数のビット" in w for w in r["warnings"])
        np.testing.assert_array_equal(np.asarray(deps.get_store().column(sid, "X")), data[:, 2])
    finally:
        api_client.delete(f"/api/session/samples/{sid}")


def test_fcs32_integer_parameters_are_read_as_integers(tmp_path):
    """FCS 3.2 の $PnDATATYPE=I（S8 / A8 の WaveformPresent・EventNumber0 など）。"""
    from api.fcswrite import write_fcs
    from core.fcs import parse_fcs

    n = 6
    data = np.zeros((n, 3), dtype=np.float32)
    data[:, 0] = np.arange(n, dtype=np.float32) * 1.5
    data[:, 1] = np.array([0, 1, 0, 1, 1, 0], dtype=np.uint32).view(np.float32)
    data[:, 2] = np.array([16162518, 16162519, 2 ** 30, 7, 0, 3], dtype=np.uint32).view(np.float32)
    path = tmp_path / "fcs32.fcs"
    path.write_bytes(write_fcs(data, [{"name": "FSC-A"}, {"name": "WaveformPresent"},
                                      {"name": "EventNumber0"}],
                               extra_text={"$P1DATATYPE": "F", "$P2DATATYPE": "I", "$P3DATATYPE": "I"}))
    ds = parse_fcs(str(path))
    np.testing.assert_array_equal(ds.data[:, 0], data[:, 0])
    assert ds.data[:, 1].tolist() == [0, 1, 0, 1, 1, 0]
    # ★2^24 を超える番号も float64 で正しく持つ（float32 の非正規化数の判定では拾えない範囲）
    assert ds.data[:, 2].tolist() == [16162518, 16162519, 2 ** 30, 7, 0, 3]
