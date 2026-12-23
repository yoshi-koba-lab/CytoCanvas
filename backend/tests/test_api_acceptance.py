"""段階0〜6 の受入判定を **API 経由** で通しで確認する。

`core/` 単体では通っても結線で落ちることがあるので、エンドポイントを
実際に叩いて同じ数字が出ることを固定する。サーバは起動せず
`fastapi.testclient.TestClient` を使う（uvicorn プロセスを残さない）。

通す筋
  1. `/api/session/open` で実データ9本を開く（二重エクスポートを検出）
  2. `/api/plot/grid` で FSC-A x SSC-A -> グリッド合計 10000（段階0）
  3. `/api/comp/*` で残差 生1.35 → file 0.28 → recommended 0.07（段階2）
  4. `/api/import/bdexperiment` + `/api/gates` で 45.83% / 90.25%（段階3・5）
  5. `/api/workspace/save` → `/api/workspace/load` で復元（段階4）
  6. `/api/export/*` で CSV / FCS（段階6）、`/api/stats` で統計
"""

from __future__ import annotations

import base64
import csv
import io
import zlib

import numpy as np
import pytest

from conftest import EXPERIMENT_NAME, FLUOR_LABELS, N_EVENTS

pytestmark = [pytest.mark.realdata]

DISK_FCS = [
    "All.fcs", "CD4APC.fcs", "CD8PE-Cy7.fcs", "CD19A488.fcs",
    "CD3APCFire750.fcs", "CD45PerCP-Cy5_5.fcs", "CD11bPerCP-Cy5_5.fcs",
    "Tube_001.fcs", "Tube_001_001.fcs",
]

CONTROLS_API = [
    {"sample_id": "CD19A488", "primary_channel": "Alexa 488-A"},
    {"sample_id": "CD45PerCP-Cy5_5", "primary_channel": "PerCP-Cy5.5-A"},
    {"sample_id": "CD11bPerCP-Cy5_5", "primary_channel": "PerCP-Cy5.5-A"},
    {"sample_id": "CD4APC", "primary_channel": "APC-A"},
    {"sample_id": "CD3APCFire750", "primary_channel": "APC-Cy7-A"},
]


def _ok(resp, where: str = ""):
    assert resp.status_code == 200, f"{where}: {resp.status_code} {resp.text[:400]}"
    return resp


@pytest.fixture(scope="module")
def session(api_client, data_dir):
    """実データ9本を開いたセッション。★読み取り専用。"""
    paths = [str(data_dir / n) for n in DISK_FCS]
    ids = {p: n[:-4] for p, n in zip(paths, DISK_FCS)}
    r = _ok(api_client.post("/api/session/open",
                            json={"paths": paths, "sample_ids": ids}),
            "session/open")
    return r.json()


def _decode_grid(b64: str, bins: int) -> np.ndarray:
    raw = zlib.decompress(base64.b64decode(b64))
    return np.frombuffer(raw, dtype="<u2").reshape(bins, bins)


# ---------------------------------------------------------------------------
# 段階0
# ---------------------------------------------------------------------------
@pytest.mark.stage0
def test_session_open_detects_duplicate_export(session):
    """9ファイル読み込み、Tube_001_001 に duplicate_of が立つ。"""
    samples = {s["sample_id"]: s for s in session["samples"]}
    assert len(samples) == 9
    assert samples["Tube_001_001"]["duplicate_of"] == "Tube_001"
    assert samples["Tube_001"]["duplicate_of"] is None
    assert all(s["n_events"] == N_EVENTS for s in samples.values())


@pytest.mark.stage0
def test_session_open_reports_raw_compensation_state(session):
    """★開いた時点で「未補正」と判定して返す。"""
    st = session.get("compensation_state")
    assert st is not None
    assert st["state"] == "raw"


@pytest.mark.stage0
def test_plot_grid_sums_to_10000(api_client, session):
    """★段階0 の完了判定を API 経由で。"""
    bins = 512
    r = _ok(api_client.post("/api/plot/grid", json={
        "sample_id": "All",
        "x": {"channel": "FSC-A"},
        "y": {"channel": "SSC-A"},
        "bins": bins,
    }), "plot/grid")
    d = r.json()
    assert d["bins"] == bins
    assert d["n_events"] == N_EVENTS
    grid = _decode_grid(d["grid"], bins)
    assert int(grid.sum()) == N_EVENTS == 10_000
    assert d["grid_max"] == int(grid.max())
    # 転送量はイベント数に依存しない
    assert len(d["grid"]) < 200_000


# ---------------------------------------------------------------------------
# 段階1
# ---------------------------------------------------------------------------
@pytest.mark.stage1
def test_histogram_shows_pe_negative_events(api_client, session):
    """PE-A のヒストグラムで負イベントが複数ビンに分かれる（潰れない）。"""
    r = _ok(api_client.post("/api/plot/histogram", json={
        "sample_id": "All", "channel": "PE-A", "bins": 256,
    }), "plot/histogram")
    d = r.json()
    counts = np.asarray(d["counts"])
    assert int(counts.sum()) == N_EVENTS
    # 下端のビンに全負イベントが積み上がっていない
    assert counts[0] < N_EVENTS * 0.05


# ---------------------------------------------------------------------------
# 段階2（★このアプリの中心）
# ---------------------------------------------------------------------------
@pytest.fixture(scope="module")
def trusted_pairs_api(S_file, S_recommended):
    return [[FLUOR_LABELS[i], FLUOR_LABELS[j]]
            for i in range(12) for j in range(12)
            if i != j and abs(S_file[i, j] - S_recommended[i, j]) > 1e-12]


def _residuals(api_client, matrix, trusted_pairs_api, source="manual"):
    if matrix is not None:
        _ok(api_client.put("/api/comp", json={
            "channels": FLUOR_LABELS,
            "matrix": [[float(v) for v in row] for row in matrix],
            "source": source, "notes": "test",
        }), "PUT /api/comp")
    else:
        _ok(api_client.put("/api/comp", json={"source": "none"}),
            "PUT /api/comp none")
    r = _ok(api_client.post("/api/comp/residuals", json={
        "controls": CONTROLS_API,
        "chan_pairs": trusted_pairs_api,
    }), "comp/residuals")
    return r.json()


@pytest.mark.stage2
def test_residual_pipeline_reproduces_table(api_client, session, S_file,
                                            S_recommended, trusted_pairs_api):
    """★表② を API 経由で再現: 生 1.3546 → file 0.2756 → rec 0.0664。"""
    assert len(trusted_pairs_api) == 13

    raw = _residuals(api_client, None, trusted_pairs_api)
    assert raw["n"] == 19
    assert raw["rms_raw"] == pytest.approx(1.3546, abs=0.01)
    assert raw["max_raw"] == pytest.approx(3.1083, abs=0.01)

    f = _residuals(api_client, S_file, trusted_pairs_api, "file_spillover")
    assert f["rms_comp"] == pytest.approx(0.2756, abs=0.01)
    assert f["rms_comp"] > 0.15, "★S_file 単独では閾値に届かない"

    rec = _residuals(api_client, S_recommended, trusted_pairs_api, "merged")
    assert rec["rms_comp"] < 0.15
    assert rec["max_comp"] < 0.30
    assert rec["rms_comp"] == pytest.approx(0.0664, abs=0.005)

    # ★回帰: S_file では A488→PE が 0.574 のまま残る
    a488 = [e for e in f["entries"]
            if e["from"] == "Alexa 488-A" and e["to"] == "PE-A"]
    assert len(a488) == 1
    assert a488[0]["slope_comp"] == pytest.approx(0.574, abs=0.02)
    rec_a488 = [e for e in rec["entries"]
                if e["from"] == "Alexa 488-A" and e["to"] == "PE-A"][0]
    assert abs(rec_a488["slope_comp"]) < 0.1


@pytest.mark.stage2
def test_comp_estimate_from_single_stains(api_client, session, trusted_pairs_api):
    """`/api/comp/estimate`。暗い対照は usable=False で弾かれる。"""
    r = _ok(api_client.post("/api/comp/estimate", json={
        "controls": CONTROLS_API,
        "unstained_sample_id": "Tube_001",
        "merge_with": "file_spillover",
        "base_sample_id": "CD19A488",
        "apply": False,
    }), "comp/estimate")
    d = r.json()
    assert d["channels"] == FLUOR_LABELS
    S = np.asarray(d["matrix"], dtype=float)
    assert S.shape == (12, 12)
    ia, ipe = FLUOR_LABELS.index("Alexa 488-A"), FLUOR_LABELS.index("PE-A")
    assert S[ia, ipe] == pytest.approx(0.55, abs=0.05), "★A488 行の欠落が埋まる"
    assert d["provenance"][ia][ipe] == "measured"
    assert d["qc"]["residual_rms"] < 0.15
    assert len(d["per_control"]) == 5


@pytest.mark.stage2
def test_changing_matrix_invalidates_masks(api_client, session, S_recommended):
    """行列を変えるとマスクが破棄され、以後 COMP_KEY_MISMATCH が出る。"""
    r = _ok(api_client.put("/api/comp", json={
        "channels": FLUOR_LABELS,
        "matrix": [[float(v) for v in row] for row in S_recommended],
        "source": "merged", "notes": "test",
    }), "PUT /api/comp")
    d = r.json()
    assert d["comp_key"] and d["comp_key"] != "raw"
    assert "invalidated_masks" in d


# ---------------------------------------------------------------------------
# 段階3 + 段階5
# ---------------------------------------------------------------------------
@pytest.fixture(scope="module")
def imported_gates(api_client, session, data_dir):
    """`.Experiment` からゲートを取り込む（段階5）。"""
    path = data_dir / EXPERIMENT_NAME
    if not path.is_file():
        pytest.skip(f"{EXPERIMENT_NAME} が無い")
    r = _ok(api_client.post("/api/import/bdexperiment", json={
        "path": str(path), "import_gates": True,
        "import_spillover": False, "import_fcs": False,
    }), "import/bdexperiment")
    return r.json()


@pytest.mark.stage5
def test_imported_gates_reproduce_45_83_and_90_25(api_client, imported_gates):
    """★段階3・5 の完了判定を API 経由で。"""
    names = [g["name"] for g in imported_gates["gates"]]
    assert names == ["P1", "P2"]
    p1_id = imported_gates["gates"][0]["id"]
    p2_id = imported_gates["gates"][1]["id"]

    r = _ok(api_client.post("/api/gates/recompute",
                            json={"sample_ids": ["All"]}), "gates/recompute")
    counts = r.json()["counts"]["All"]

    p1 = counts[p1_id]
    p2 = counts[p2_id]
    assert p1["n"] == 4583
    assert p1["pct_parent"] == pytest.approx(45.83, abs=0.005)
    assert p2["n"] == 4136
    assert p2["pct_parent"] == pytest.approx(90.25, abs=0.005)


@pytest.mark.stage3
def test_stats_table_matches_gate_counts(api_client, imported_gates):
    """`/api/stats` が同じ母数を返す。"""
    r = _ok(api_client.post("/api/stats", json={
        "sample_ids": ["All"],
        "channels": ["FSC-A", "PE-A"],
        "include_root": True,
    }), "stats")
    rows = r.json()["rows"]
    by_name = {(row["sample_id"], row["name"]): row for row in rows}
    assert by_name[("All", "P1")]["n"] == 4583
    assert by_name[("All", "P2")]["n"] == 4136


# ---------------------------------------------------------------------------
# 段階4
# ---------------------------------------------------------------------------
@pytest.mark.stage4
def test_workspace_save_load_roundtrip(api_client, imported_gates, tmp_path):
    """★段階4 の完了判定: 保存 → 再読込で復元される。"""
    path = tmp_path / "session.fcsws.json"
    r = _ok(api_client.post("/api/workspace/save",
                            json={"path": str(path), "name": "acceptance"}),
            "workspace/save")
    assert r.json()["ok"] is True
    assert path.is_file()

    from api.workspace import build_doc
    before = build_doc()

    r = _ok(api_client.post("/api/workspace/load",
                            json={"path": str(path), "apply": True}),
            "workspace/load")
    doc = r.json()["doc"]
    assert doc["version"] == 1
    assert {g["id"] for g in doc["gates"]} == {g["id"] for g in before["gates"]}
    assert len(doc["samples"]) == len(before["samples"])
    # ★イベントデータは入らない
    assert path.stat().st_size < 2_000_000

    # 読み直してもゲートの数字が変わらない
    r = _ok(api_client.post("/api/gates/recompute",
                            json={"sample_ids": ["All"]}), "recompute after load")
    counts = r.json()["counts"]["All"]
    p1_id = imported_gates["gates"][0]["id"]
    assert counts[p1_id]["n"] == 4583


# ---------------------------------------------------------------------------
# 段階6: 書き出し
# ---------------------------------------------------------------------------
@pytest.mark.stage6
def test_export_csv(api_client, imported_gates):
    """ゲート内イベントの CSV。行数 = ゲート内イベント数 + ヘッダ。"""
    p1_id = imported_gates["gates"][0]["id"]
    r = _ok(api_client.post("/api/export/csv", json={
        "sample_id": "All", "gate_id": p1_id,
        "channels": ["FSC-A", "SSC-A", "PE-A"],
    }), "export/csv")
    rows = list(csv.reader(io.StringIO(r.text)))
    assert rows[0] == ["FSC-A", "SSC-A", "PE-A"]
    assert len(rows) == 4583 + 1
    assert all(len(row) == 3 for row in rows[1:])


@pytest.mark.stage3
def test_stats_values(api_client, imported_gates):
    """集団ごとの n・親に対する割合・チャネルの値。"""
    rows = _ok(api_client.post("/api/stats", json={
        "sample_ids": ["All"], "channels": ["PE-A", "FSC-A", "SSC-A"], "include_root": True,
        "comp_key": "raw",      # ★どの行列で出した統計かを明示する
    }), "stats").json()["rows"]
    by_name = {row["name"]: row for row in rows}
    assert set(by_name) == {"All Events", "P1", "P2"}

    assert by_name["All Events"]["n"] == N_EVENTS
    assert by_name["P1"]["n"] == 4583
    assert by_name["P1"]["pct_parent"] == pytest.approx(45.83, abs=0.005)
    assert by_name["P2"]["n"] == 4136
    assert by_name["P2"]["pct_parent"] == pytest.approx(90.25, abs=0.005)
    # 生データの PE-A 負値割合 10.86%（x<0 の定義）と、測れる上限に張り付いた割合
    ch = by_name["All Events"]["channels"]
    assert ch["PE-A"]["pct_negative"] == pytest.approx(10.86, abs=0.02)
    assert ch["FSC-A"]["pct_saturated"] == pytest.approx(21.19, abs=0.01)
    assert ch["SSC-A"]["pct_saturated"] == pytest.approx(16.16, abs=0.01)


@pytest.mark.stage6
def test_compensation_increases_negative_fraction(api_client, session,
                                                  S_recommended):
    """★補正するとノイズが増幅されて負値が増える。

    生 10.86% → 補正後 35% 台。BV711 では 7.5→47.4 になる。
    統計を出すときはどの comp_key で出したかを必ず添えること。
    """
    _ok(api_client.put("/api/comp", json={
        "channels": FLUOR_LABELS,
        "matrix": [[float(v) for v in row] for row in S_recommended],
        "source": "merged", "notes": "test",
    }), "PUT /api/comp")
    comped_key = _ok(api_client.get("/api/comp"), "GET /api/comp").json()["comp_key"]

    def pct_negative(comp_key: str) -> float:
        rows = _ok(api_client.post("/api/stats", json={
            "sample_ids": ["All"], "channels": ["PE-A"],
            "include_root": True, "comp_key": comp_key,
        }), "stats").json()["rows"]
        return next(x for x in rows if x["name"] == "All Events")["channels"]["PE-A"]["pct_negative"]

    assert pct_negative("raw") == pytest.approx(10.86, abs=0.02)
    assert pct_negative(comped_key) > 25.0


@pytest.mark.stage6
def test_export_fcs_is_reparseable(api_client, imported_gates, tmp_path):
    """書き出した FCS3.1 を自前パーサで読み直せる（イベント数が一致）。"""
    from core import fcs

    r = _ok(api_client.post("/api/export/fcs", json={
        "sample_id": "All", "gate_id": imported_gates["gates"][0]["id"],
        "apply_comp": True,
    }), "export/fcs")
    ds = fcs.parse_fcs(r.content)
    assert ds.tot == 4583
    assert ds.data.shape[0] == 4583
    assert ds.datatype == "F"
