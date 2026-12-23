"""core/fcsfile.py・core/columns.py — 必要な列だけを読む経路。

値は「全部読む」`core.fcs.parse_fcs` を float32 にしたものと、1ビットも違わないこと。
"""

from __future__ import annotations

import os
import zipfile

import numpy as np
import pytest

import _instruments as inst
from _fcsbuild import build_fcs
from core import fcs
from core.columns import ColumnTable, OverlayTable
from core.fcsfile import ByteSource, FCSFile, SourceChanged, datasets


def _same(buf: bytes) -> FCSFile:
    """全部読む経路と、列ごとの経路が同じ値を返す。"""
    want = fcs.parse_fcs(buf)
    got = FCSFile(buf)
    assert (got.n, got.par) == want.data.shape
    full = got.read(range(got.par))
    assert full.dtype == np.float32 and full.flags.f_contiguous
    np.testing.assert_array_equal(full, want.data.astype(np.float32))
    if got.par > 1:
        js = [got.par - 1, 0]
        np.testing.assert_array_equal(got.read(js), full[:, js])
    assert got.data_md5() == fcs.data_segment_md5(want)
    assert got.ds.warnings == want.warnings
    return got


@pytest.mark.parametrize("order", ["1,2,3,4", "4,3,2,1"])
@pytest.mark.parametrize("kind", ["F", "D"])
def test_float_files(kind, order):
    rng = np.random.default_rng(1)
    _same(build_fcs("FCS3.1", kind, order, rng.normal(0, 1e5, (3000, 7))))


@pytest.mark.parametrize("order", ["1,2,3,4", "4,3,2,1"])
@pytest.mark.parametrize("bits,top", [(8, 256), (16, 1024), (16, 65536), (32, 262144), (32, 2 ** 32)])
def test_integer_files(bits, top, order):
    rng = np.random.default_rng(2)
    arr = rng.integers(0, min(top, 2 ** bits), (2000, 5))
    _same(build_fcs("FCS3.0", "I", order, arr, pnb=[bits] * 5, pnr=[top] * 5))


def test_log_stored_columns_and_mixed_widths():
    rng = np.random.default_rng(3)
    arr = rng.integers(0, 1024, (1500, 4))
    f = _same(build_fcs("FCS2.0", "I", "1,2,3,4", arr, pnb=[16] * 4, pnr=[1024] * 4,
                        pne=[(0, 0), (4, 1), (5, 0), (4, 0.1)]))
    assert f.read([1]).max() <= 1e4 and f.read([2]).max() > 1e4
    arr = np.column_stack([rng.integers(0, 256, 800), rng.integers(0, 65536, 800),
                           rng.integers(0, 2 ** 31, 800)])
    _same(build_fcs("FCS3.0", "I", "4,3,2,1", arr, pnb=[8, 16, 32],
                    pnr=[256, 65536, 2 ** 32]))


def test_large_file_is_split_without_changing_values(monkeypatch):
    """小さい単位に分けて並行に読んでも同じ値。"""
    from core import fcsfile

    monkeypatch.setattr(fcsfile, "_CHUNK_BYTES", 4096)
    rng = np.random.default_rng(4)
    _same(build_fcs("FCS3.1", "F", "1,2,3,4", rng.normal(0, 1e4, (9_001, 13))))


def test_sample_covers_the_whole_run():
    n = 60_000
    arr = np.column_stack([np.arange(n), np.arange(n)[::-1]]).astype(np.float64)
    f = FCSFile(build_fcs("FCS3.1", "F", "1,2,3,4", arr))
    s = f.sample(1600, pieces=16)
    assert s.shape == (1600, 2)
    assert s[:, 0].min() == 0 and s[:, 0].max() == n - 1
    np.testing.assert_array_equal(s[:, 0] + s[:, 1], np.full(1600, n - 1))


# ---- 1つのファイルに複数のデータセット -----------------------------------
def _chain(*bufs) -> bytes:
    out = b""
    for version, arr in reversed(bufs):
        out = build_fcs(version, "F", "1,2,3,4", arr, nextdata_payload=out or None)
    return out


def test_every_dataset_is_found():
    """Guava は1ファイルに1プレート分を入れる。最初の1本だけで終わらせない。"""
    rng = np.random.default_rng(5)
    arrays = [rng.normal(0, 1e4, (n, 3)).astype(np.float32) for n in (40, 25, 60)]
    files = datasets(_chain(*[("FCS3.0", a) for a in arrays]))
    assert [(f.index, f.count, f.n) for f in files] == [(0, 3, 40), (1, 3, 25), (2, 3, 60)]
    for f, a in zip(files, arrays):
        np.testing.assert_array_equal(f.read(range(3)), a)


def test_beckman_lmd_uses_only_the_finer_copy():
    """.LMD は同じイベントを FCS2.0 と FCS3.0 で2回書く。二重に開かない。"""
    rng = np.random.default_rng(6)
    fine = rng.normal(5e5, 1e5, (70, 3)).astype(np.float32)
    files = datasets(_chain(("FCS2.0", np.round(fine / 1024)), ("FCS3.0", fine)))
    assert len(files) == 1
    np.testing.assert_array_equal(files[0].read(range(3)), fine)
    assert any("細かい方" in w for w in files[0].ds.warnings)


# ---- 在り処 ----------------------------------------------------------------
@pytest.mark.parametrize("method", [zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED])
def test_member_of_a_zip(tmp_path, method):
    rng = np.random.default_rng(7)
    buf = build_fcs("FCS3.1", "F", "1,2,3,4", rng.normal(0, 1e4, (500, 4)))
    path = tmp_path / "bundle.zip"
    with zipfile.ZipFile(path, "w", method) as z:
        z.writestr("a.txt", "x" * 1000)
        z.writestr("fcs/資料 1.fcs", buf)
    src = ByteSource.in_zip(str(path), "fcs/資料 1.fcs")
    assert (src.path is not None) == (method == zipfile.ZIP_STORED)     # 無圧縮なら取り出さない
    assert src.read(0, src.size) == buf
    f = FCSFile(src)
    np.testing.assert_array_equal(f.read(range(4)), fcs.parse_fcs(buf).data.astype(np.float32))
    assert f.file_sha256() == fcs.hashlib.sha256(buf).hexdigest()


def test_vanished_or_changed_file_is_reported(tmp_path):
    path = tmp_path / "x.fcs"
    path.write_bytes(build_fcs("FCS3.1", "F", "1,2,3,4", np.ones((50, 3))))
    f = FCSFile(str(path))
    f.read([0])
    path.write_bytes(build_fcs("FCS3.1", "F", "1,2,3,4", np.zeros((51, 3))))
    with pytest.raises(SourceChanged, match="書き換わって"):
        f.read([1])
    os.unlink(path)
    with pytest.raises(SourceChanged, match="見つからない"):
        f.read([1])


# ---- 列ごとの表 ------------------------------------------------------------
def _table(n=100, par=6, keep=None, **kw):
    data = np.arange(n * par, dtype=np.float32).reshape(n, par)
    calls: list[list[int]] = []

    def load(js):
        calls.append(list(js))
        return np.asfortranarray(data[:, list(js)])

    return ColumnTable(n, par, load, keep, **kw), data, calls


def test_column_table_reads_like_an_array():
    t, data, calls = _table()
    assert calls == [[0, 1, 2, 3, 4, 5]] and t.nbytes == data.nbytes
    np.testing.assert_array_equal(t[:, 2], data[:, 2])
    np.testing.assert_array_equal(t[:, -1], data[:, -1])
    np.testing.assert_array_equal(t[10:20], data[10:20])
    np.testing.assert_array_equal(t[10:20, [4, 1]], data[10:20, [4, 1]])
    np.testing.assert_array_equal(t[:, 1:4], data[:, 1:4])
    np.testing.assert_array_equal(np.asarray(t), data)
    idx = np.array([3, 1, 7])
    np.testing.assert_array_equal(t[idx, [0, 5]], data[np.ix_(idx, [0, 5])])
    with pytest.raises(ValueError):
        t[:, 2][0] = 1                                  # 読み取り専用


def test_columns_are_read_on_demand_and_dropped_oldest_first():
    t, data, calls = _table(keep=[0], extra_bytes=100 * 4 * 2)      # 追加で2列まで
    assert calls == [[0]] and t.loaded == [0]
    t.ensure([1, 2])
    assert calls[-1] == [1, 2] and t.loaded == [0, 1, 2]
    t.col(1)                                            # 使ったので 2 の方が古い
    np.testing.assert_array_equal(t.col(3), data[:, 3])
    assert t.loaded == [0, 1, 3]                        # 最初から持つ列は捨てない
    np.testing.assert_array_equal(t.block([1, 2, 3, 4]), data[:, [1, 2, 3, 4]])
    n = len(calls)
    t.col(0)
    assert len(calls) == n


def test_overlay_replaces_only_its_columns():
    t, data, _ = _table()
    comp = np.asfortranarray(np.full((100, 2), -1, dtype=np.float32))
    o = OverlayTable(t, [1, 3], comp)
    assert o.nbytes == comp.nbytes                      # 残りの列は写しを持たない
    want = data.copy()
    want[:, [1, 3]] = -1
    np.testing.assert_array_equal(np.asarray(o), want)
    assert o.col(0) is t.col(0) or np.shares_memory(o.col(0), t.col(0))
    np.testing.assert_array_equal(np.asarray(t), data)


# ---- store / API を通して --------------------------------------------------
def test_big_files_keep_only_the_columns_in_use(tmp_path, monkeypatch):
    """S8 / A8 の検出器の列は、使うまで読まない。使えば読める。"""
    from api.fcswrite import write_fcs
    from core import store as core_store

    names = ["FSC-A", "FSC-H", "SSC-A", "BV421-A", "BV421-H", "UV1 (375)-A", "UV1 (375)-H",
             "Time", "EventNumber0"]
    rng = np.random.default_rng(8)
    data = rng.normal(1e4, 1e3, (400, len(names))).astype(np.float32)
    path = tmp_path / "wide.fcs"
    path.write_bytes(write_fcs(data, [{"name": n} for n in names]))
    monkeypatch.setattr(core_store, "WHOLE_TABLE_BYTES", 1000)
    st = core_store.EventStore()
    meta = st.open(str(path))
    raw = st.raw(meta.sample_id)
    assert [names[j] for j in raw.loaded] == ["FSC-A", "FSC-H", "SSC-A", "BV421-A", "BV421-H", "Time"]
    np.testing.assert_array_equal(st.column(meta.sample_id, "UV1 (375)-H"), data[:, 6])
    st.set_compensation(np.array([[1, 0.2], [0.1, 1]]), ["BV421-A", "UV1 (375)-A"])
    got = np.column_stack(st.columns(meta.sample_id, ["BV421-A", "UV1 (375)-A"]))
    want = data[:, [3, 5]].astype(np.float64) @ np.linalg.inv([[1, 0.2], [0.1, 1]])
    np.testing.assert_allclose(got, want, rtol=1e-5)
    np.testing.assert_array_equal(st.column(meta.sample_id, "FSC-A"), data[:, 0])


def test_multi_dataset_file_opens_every_measurement(api_client, tmp_path):
    rng = np.random.default_rng(9)
    path = tmp_path / "plate.fcs"
    path.write_bytes(_chain(*[("FCS3.0", rng.normal(1e3, 1e2, (n, 3)).astype(np.float32))
                              for n in (30, 20)]))
    r = api_client.post("/api/session/open", json={"paths": [str(path)]}).json()
    ids = [s["sample_id"] for s in r["samples"]]
    try:
        assert [(s["dataset"], s["n_datasets"], s["n_events"]) for s in r["samples"]] == \
            [(0, 2, 30), (1, 2, 20)]
        assert any("2 回分" in w for w in r["warnings"])
        again = api_client.post("/api/session/open", json={"paths": [str(path)]}).json()
        assert [s["sample_id"] for s in again["samples"]] == ids        # 二重に開かない

        # 保存して開き直しても、どの測定かが分かる
        ws = tmp_path / "w.facsws"
        api_client.post("/api/workspace/save",
                        json={"path": str(ws), "name": "w", "embed_fcs": True}).raise_for_status()
        api_client.delete(f"/api/session/samples/{ids[0]}")
        api_client.delete(f"/api/session/samples/{ids[1]}")
        api_client.post("/api/workspace/load",
                        json={"path": str(ws), "apply": True, "open_missing": True}).raise_for_status()
        back = api_client.get("/api/session/samples").json()["samples"]
        got = {s["sample_id"]: (s["dataset"], s["n_events"]) for s in back}
        assert got == {ids[0]: (0, 30), ids[1]: (1, 20)}
    finally:
        for s in api_client.get("/api/session/samples").json()["samples"]:
            api_client.delete(f"/api/session/samples/{s['sample_id']}")


def test_ranges_survive_writing(tmp_path):
    """★2^31・2^32 の $PnR が 4.29497e+09 と丸められると、読み直したときに目盛りの上限がずれる。"""
    from api.fcswrite import write_fcs
    p = tmp_path / "w.fcs"
    tops = [2.0 ** 32, 2.0 ** 31, 262144.0, 1.1]
    p.write_bytes(write_fcs(np.ones((3, 4), np.float32), [{"name": f"c{i}", "pnr": t} for i, t in enumerate(tops)]))
    ds = FCSFile(str(p)).ds
    assert [float(ds.text[f"$P{i}R"]) for i in range(1, 5)] == tops
    assert ds.text["$P1R"] == "4294967296"


def test_lmd_files_are_collected_from_a_folder(api_client, tmp_path):
    import shutil
    shutil.copy(inst.lyric(tmp_path / "a.fcs"), tmp_path / "b.LMD")
    (tmp_path / "memo.txt").write_text("x")
    r = api_client.post("/api/session/scan", json={"paths": [str(tmp_path)]}).json()
    assert [f["name"] for f in r["files"]] == ["a.fcs", "b.LMD"]
