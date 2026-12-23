"""インデックスソートの記録と、1個ずつ選んだ細胞の集団。"""

from __future__ import annotations

import numpy as np
import pytest

from _synth import fcs_bytes
from core import plate


def read(keywords=None, n=0, **columns):
    cols = {k.replace("_", " "): np.asarray(v, dtype=np.float32) for k, v in columns.items()}
    return plate.read(keywords or {}, cols, n or len(next(iter(cols.values()), ())), cols.__getitem__)


# ---------------------------------------------------------------------------
# 装置ごとの書き方
# ---------------------------------------------------------------------------
def test_facsdiva_keywords_are_in_the_order_of_the_events():
    kw = {"INDEX SORTING LOCATIONS_10": "7,11;", "INDEX SORTING LOCATIONS_2": "1,11;1,10;",
          "INDEX SORTING LOCATIONS_1": "0,0;0,1;", "INDEX SORTING DEVICE_DIMENSION": "8:12"}
    got = read(kw, n=5)
    assert (got.rows, got.cols) == (8, 12)
    assert got.well.tolist() == [0, 1, 23, 22, 95]


def test_facsdiva_keywords_that_do_not_match_the_events_are_not_used():
    kw = {"INDEX SORTING LOCATIONS_1": "0,0;0,1;", "INDEX SORTING DEVICE_DIMENSION": "8,12"}
    assert read(kw, n=3) is None
    assert read({"INDEX SORTING LOCATIONS_1": "A1;A2"}, n=2) is None


def test_row_and_column_count_from_one():
    # S8: 分けていない細胞は 0、Symphony: -1
    s8 = read(Sorted=[0, 1, 1, 0], Row=[0, 1, 8, 0], Column=[0, 1, 12, 0])
    assert (s8.rows, s8.cols, s8.well.tolist()) == (8, 12, [-1, 0, 95, -1])
    symphony = read(Row=[-1, 1, 9], Column=[-1, 2, 24])
    assert (symphony.rows, symphony.cols, symphony.well.tolist()) == (16, 24, [-1, 1, 8 * 24 + 23])


def test_events_that_were_not_sorted_have_no_well_even_with_a_position():
    got = read(Sorted=[1, 0, 1], Row=[1, 1, 2], Column=[1, 2, 3])
    assert got.well.tolist() == [0, -1, 1 * got.cols + 2]


def test_astrios_packs_the_well_into_bits():
    code = lambda row, col: (row << 26) | (col << 20) | 3  # noqa: E731
    got = read(Sort_Classifier=[5, code(1, 1), code(2, 12)])
    assert (got.rows, got.cols) == (4, 6) or (got.rows, got.cols) == (8, 12)
    assert got.well.tolist() == [-1, 0, got.cols + 11]


def test_names_go_past_z():
    big = plate.Plate(32, 48, np.array([0, 25 * 48 + 11, 26 * 48, 32 * 48 - 1, -1]))
    assert big.names() == ["A1", "Z12", "AA1", "AF48", ""]
    assert big.names(np.array([4, 1])) == ["", "Z12"]


def test_tubes_are_not_a_plate():
    assert read(Sorted=[0, 1, 1], Row=[0, 1, 1], Column=[0, 1, 1]) is None
    assert read(FSC_A=[1, 2, 3]) is None


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------
@pytest.fixture
def sample(api_client, tmp_path):
    api_client.post("/api/session/reset?close_samples=true")
    n = 400
    rng = np.random.default_rng(3)
    row, col = np.zeros(n), np.zeros(n)
    row[100:196], col[100:196] = np.divmod(np.arange(96), 12)
    row[100:196] += 1
    col[100:196] += 1
    pe = rng.normal(1000, 50, n)
    pe[100:112] = 50_000                                   # A 行だけ明るい
    (tmp_path / "i.fcs").write_bytes(fcs_bytes({
        "FSC-A": rng.normal(80_000, 9_000, n), "SSC-A": rng.normal(50_000, 9_000, n), "PE-A": pe,
        "Sorted": (row > 0).astype(float), "Row": row, "Column": col}))
    [s] = api_client.post("/api/session/open", json={"paths": [str(tmp_path / "i.fcs")]}).json()["samples"]
    assert s["plate"] == [8, 12]
    return s["sample_id"]


def test_plate_values_and_the_cells_of_a_well(api_client, sample):
    lin = {"type": "linear", "T": 262144}
    got = api_client.post("/api/plot/plate", json={
        "sample_id": sample, "channel": "PE-A", "display": lin, "range": [0, 1], "range_space": "display"}).json()
    assert (got["rows"], got["cols"], got["counts"]) == (8, 12, [1] * 96)
    assert got["values"][0] == pytest.approx(50_000 / 262144, rel=1e-3)
    assert got["values"][12] == pytest.approx(1000 / 262144, abs=0.002)
    assert got["events"] == list(range(100, 196))

    # 集団を絞ると、外れた細胞のウェルは空になる（分けた数は残る）
    gid = api_client.post("/api/gates", json={"gate": {
        "name": "明るい", "type": "range", "channels": ["PE-A"], "lo": 20_000, "hi": 262144}}).json()["gate_id"]
    got = api_client.post("/api/plot/plate", json={
        "sample_id": sample, "channel": "PE-A", "gate_id": gid}).json()
    assert got["counts"] == [1] * 12 + [0] * 84 and got["sorted"] == [1] * 96
    assert got["values"][12] is None
    assert got["events"] == list(range(100, 112))


def test_cells_of_the_same_well_are_listed_together(api_client, tmp_path):
    api_client.post("/api/session/reset?close_samples=true")
    (tmp_path / "w.fcs").write_bytes(fcs_bytes({
        "PE-A": np.array([1.0, 2, 3, 4, 5, 6]), "Row": np.array([1.0, 2, 1, 0, 2, 2]),
        "Column": np.array([2.0, 1, 2, 0, 1, 3])}))
    [s] = api_client.post("/api/session/open", json={"paths": [str(tmp_path / "w.fcs")]}).json()["samples"]
    got = api_client.post("/api/plot/plate", json={
        "sample_id": s["sample_id"], "channel": "PE-A", "display": {"type": "linear", "T": 10}}).json()
    assert (got["rows"], got["cols"]) == (2, 3)
    assert got["counts"] == [0, 2, 0, 2, 0, 1] and got["events"] == [0, 2, 1, 4, 5]
    assert got["values"] == [None, pytest.approx(0.2), None, pytest.approx(0.35), None, pytest.approx(0.6)]


def test_csv_names_the_well_of_each_cell(api_client, sample):
    def rows(sid, **kw):
        res = api_client.post("/api/export/csv", json={"sample_id": sid, "channels": ["PE-A"], **kw})
        return res.text.splitlines()

    got = rows(sample)
    assert got[0] == "Well,PE-A" and len(got) == 401
    assert got[1].startswith(",") and got[101].startswith("A1,") and got[196].startswith("H12,")
    assert [r.split(",")[0] for r in rows(sample, max_events=5)][0] == "Well"


def test_closing_a_sample_drops_its_chosen_cells(api_client, sample, tmp_path):
    (tmp_path / "o.fcs").write_bytes(fcs_bytes({c: np.arange(50.0) for c in ("FSC-A", "SSC-A", "PE-A")}))
    api_client.post("/api/session/open", json={"paths": [str(tmp_path / "o.fcs")]})

    def make(**gate):
        return api_client.post("/api/gates", json={"gate": gate}).json()["gate_id"]

    chosen = make(name="選んだ細胞", type="events", applies_to=[sample], events=[3])
    make(name="その下", type="range", channels=["PE-A"], lo=0, hi=9, parent=chosen)
    kept = make(name="ほか", type="range", channels=["PE-A"], lo=0, hi=9, applies_to=[sample])
    assert api_client.delete(f"/api/session/samples/{sample}").status_code == 200
    assert [g["id"] for g in api_client.get("/api/gates").json()["gates"]] == [kept]
    # 戻しても、閉じたサンプルの番号を指す集団は残らず、保存もできる
    api_client.post("/api/history/undo")
    res = api_client.post("/api/workspace/save", json={"path": str(tmp_path / "w.facsws"), "embed_fcs": False})
    assert res.status_code == 200, res.text


def test_a_sample_without_wells_says_so(api_client, tmp_path):
    api_client.post("/api/session/reset?close_samples=true")
    (tmp_path / "p.fcs").write_bytes(fcs_bytes({c: np.arange(100.0) for c in ("FSC-A", "SSC-A")}))
    [s] = api_client.post("/api/session/open", json={"paths": [str(tmp_path / "p.fcs")]}).json()["samples"]
    assert s["plate"] is None
    res = api_client.post("/api/plot/plate", json={"sample_id": s["sample_id"], "channel": "FSC-A"})
    assert res.status_code == 400 and res.json()["error"]["code"] == "NO_PLATE"


def test_chosen_cells_become_a_population(api_client, sample):
    def make(**kw):
        return api_client.post("/api/gates", json={"gate": {
            "name": "選んだ細胞", "type": "events", "applies_to": [sample], "events": [7, 3, 7, 150], **kw}})

    made = make().json()
    gid = made["gate_id"]
    assert made["gate"]["events"] == [3, 7, 150] and made["gate"]["channels"] == []
    assert made["counts"][sample]["n"] == 3

    # 子のゲートも、親を付けることもできる
    child = api_client.post("/api/gates", json={"gate": {
        "name": "分けた", "type": "range", "channels": ["Sorted"], "lo": 0.5, "hi": 1.5, "parent": gid}}).json()
    assert child["counts"][sample]["n"] == 1
    inside = make(parent=child["gate_id"], events=[3, 150]).json()
    assert inside["counts"][sample]["n"] == 1

    # 補正が変わっても、選んだ細胞は変わらないので、知らせは出さない
    comp = api_client.put("/api/comp", json={"channels": ["PE-A"], "matrix": [[1.0]], "source": "manual"})
    assert comp.status_code == 200
    got = api_client.get("/api/session/state").json()
    assert not [w for w in got.get("warnings", []) if w.get("gate_id") == gid]

    for bad in ({"events": []}, {"events": [400]}, {"events": [-1]}, {"applies_to": "all"}):
        assert make(**bad).status_code == 400


def test_chosen_cells_survive_saving(api_client, sample, tmp_path):
    api_client.post("/api/gates", json={"gate": {
        "name": "選んだ細胞", "type": "events", "applies_to": [sample], "events": [3, 7, 150]}})
    path = str(tmp_path / "w.facsws")
    assert api_client.post("/api/workspace/save", json={"path": path, "embed_fcs": True}).status_code == 200
    api_client.post("/api/session/reset?close_samples=true")
    res = api_client.post("/api/workspace/load", json={"path": path, "apply": True, "open_missing": True})
    assert res.status_code == 200
    [gate] = api_client.get("/api/gates").json()["gates"]
    [s] = api_client.get("/api/session/samples").json()["samples"]
    assert gate["events"] == [3, 7, 150] and gate["applies_to"] == [s["sample_id"]]
    counts = api_client.post("/api/gates/recompute", json={}).json()["counts"]
    assert counts[s["sample_id"]][gate["id"]]["n"] == 3
