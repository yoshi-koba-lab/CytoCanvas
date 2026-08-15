"""§7 段階0〜6 の受入判定を **API 経由** で通しで確認する。

`core/` 単体では通っても結線で落ちることがあるので、§5 のエンドポイントを
実際に叩いて同じ数字が出ることを固定する。サーバは起動せず
`fastapi.testclient.TestClient` を使う（uvicorn プロセスを残さない）。

通す筋
  1. `/api/session/open` で実データ9本を開く（二重エクスポートを検出）
  2. `/api/plot/grid` で FSC-A x SSC-A -> グリッド合計 10000（段階0）
  3. `/api/transform/suggest` で PE-A が logicle・T=262144（段階1）
  4. `/api/comp/*` で残差 生1.35 → file 0.28 → recommended 0.07（段階2）
  5. `/api/import/bdexperiment` + `/api/gates` で 45.83% / 90.25%（段階3・5）
  6. `/api/workspace/save` → `/api/workspace/load` で復元（段階4）
  7. `/api/export/*` で CSV / 統計CSV / PNG（段階6）
  8. `/api/qc` が PERFORMANCE QC STATUS=Fail と飽和を検出する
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
    """9ファイル読み込み、Tube_001_001 に duplicate_of が立つ（§8.1 P8）。"""
    samples = {s["sample_id"]: s for s in session["samples"]}
    assert len(samples) == 9
    assert samples["Tube_001_001"]["duplicate_of"] == "Tube_001"
    assert samples["Tube_001"]["duplicate_of"] is None
    assert all(s["n_events"] == N_EVENTS for s in samples.values())


@pytest.mark.stage0
def test_session_open_reports_raw_compensation_state(session):
    """★§1.4: 開いた時点で「未補正」と判定して返す。"""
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
    assert len(d["ticks"]["x"]) > 1


# ---------------------------------------------------------------------------
# 段階1
# ---------------------------------------------------------------------------
@pytest.mark.stage1
def test_transform_suggest_matches_contract(api_client, session):
    """★T=262144、蛍光は logicle、Time は軸範囲が狭い（罠 T6 / T10）。"""
    r = _ok(api_client.post("/api/transform/suggest",
                            json={"sample_id": "All",
                                  "include_diagnostics": True}),
            "transform/suggest")
    d = r.json()
    assert "_meta" in d
    by_ch = {k: v for k, v in d.items() if not k.startswith("_")}
    assert set(by_ch) >= set(FLUOR_LABELS) | {"FSC-A", "SSC-A", "Time"}

    pe = by_ch["PE-A"]
    assert pe["type"] == "logicle"
    assert pe["T"] == 262144.0
    assert 0.1 <= pe["W"] <= 2.25
    assert pe["display_min"] < 0.0, "★負値が軸外に出ないよう下端を下げる"

    assert by_ch["FSC-A"]["type"] == "linear"
    # ★罠 T10: Time を [0,1] に固定すると画面の 0.6% に潰れる
    assert by_ch["Time"]["display_max"] < 0.01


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
    """★§1.6 表② を API 経由で再現: 生 1.3546 → file 0.2756 → rec 0.0664。"""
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
def test_comp_validate_accepts_offdiagonal_above_one(api_client, S_recommended):
    """★§2-A: 非対角 >1 を棄却しない。"""
    r = _ok(api_client.post("/api/comp/validate", json={
        "channels": FLUOR_LABELS,
        "matrix": [[float(v) for v in row] for row in S_recommended],
    }), "comp/validate")
    d = r.json()
    assert d["ok"] is True
    assert d["errors"] == []
    i = FLUOR_LABELS.index("PerCP-Cy5.5-A")
    j = FLUOR_LABELS.index("BV711-A")
    assert S_recommended[i, j] > 1.0


@pytest.mark.stage2
def test_comp_validate_flags_identity_row_of_file_matrix(api_client, S_file):
    """★§8.2 C7: 同梱行列の Alexa 488-A 恒等行を警告する。"""
    r = _ok(api_client.post("/api/comp/validate", json={
        "channels": FLUOR_LABELS,
        "matrix": [[float(v) for v in row] for row in S_file],
    }), "comp/validate")
    d = r.json()
    assert d["ok"] is True
    rows = [w["ch"] for w in d["warnings"] if w["code"] == "IDENTITY_ROW"]
    assert rows == ["Alexa 488-A"]


@pytest.mark.stage2
def test_comp_estimate_from_single_stains(api_client, session, trusted_pairs_api):
    """§5.5 `/api/comp/estimate`。暗い対照は usable=False で弾かれる。"""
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
    """§3.1: 行列を変えるとマスクが破棄され、以後 COMP_KEY_MISMATCH が出る。"""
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
    """§5.4 `/api/stats` が同じ母数を返す。"""
    r = _ok(api_client.post("/api/stats", json={
        "sample_ids": ["All"],
        "channels": ["FSC-A", "PE-A"],
        "include_root": True,
    }), "stats")
    rows = r.json()["rows"]
    by_name = {(row["sample_id"], row["name"]): row for row in rows}
    assert by_name[("All", "P1")]["n"] == 4583
    assert by_name[("All", "P2")]["n"] == 4136


@pytest.mark.stage3
def test_saturation_endpoint_matches_section_1_8(api_client, session):
    """★§1.8: FSC-A 21.19% / SSC-A 16.16%。"""
    r = _ok(api_client.get("/api/stats/saturation/All"), "saturation")
    d = r.json()
    rep = d.get("channels", d)
    assert rep["FSC-A"]["pct_at_max"] == pytest.approx(21.19, abs=0.01)
    assert rep["SSC-A"]["pct_at_max"] == pytest.approx(16.16, abs=0.01)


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

    before = _ok(api_client.get("/api/workspace/doc"), "workspace/doc").json()["doc"]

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


@pytest.mark.stage6
def test_export_stats_csv(api_client, imported_gates):
    """統計CSV。母集団ごとに n / %parent / チャネル指標が列に並ぶ。"""
    r = _ok(api_client.post("/api/export/stats", json={
        "sample_ids": ["All"], "channels": ["PE-A"], "include_root": True,
        "comp_key": "raw",      # ★どの行列で出した統計かを明示する
    }), "export/stats")
    rows = list(csv.DictReader(io.StringIO(r.text)))
    by_name = {row["name"]: row for row in rows}
    assert set(by_name) == {"All Events", "P1", "P2"}

    assert int(by_name["All Events"]["n"]) == N_EVENTS
    assert int(by_name["P1"]["n"]) == 4583
    assert float(by_name["P1"]["pct_parent"]) == pytest.approx(45.83, abs=0.005)
    assert int(by_name["P2"]["n"]) == 4136
    assert float(by_name["P2"]["pct_parent"]) == pytest.approx(90.25, abs=0.005)
    # §1.8: 生データの PE-A 負値割合 10.86%（x<0 の定義）
    assert float(by_name["All Events"]["PE-A:pct_negative"]) == \
        pytest.approx(10.86, abs=0.02)


@pytest.mark.stage6
def test_compensation_increases_negative_fraction(api_client, session,
                                                  S_recommended):
    """★§8.2 C12 の帰結: 補正するとノイズが増幅されて負値が増える。

    生 10.86% → 補正後 35% 台。BV711 では §1.5 欠陥3 のとおり 7.5→47.4 になる。
    統計を出すときはどの comp_key で出したかを必ず添えること。
    """
    _ok(api_client.put("/api/comp", json={
        "channels": FLUOR_LABELS,
        "matrix": [[float(v) for v in row] for row in S_recommended],
        "source": "merged", "notes": "test",
    }), "PUT /api/comp")
    comped_key = _ok(api_client.get("/api/comp"), "GET /api/comp").json()["comp_key"]

    def pct_negative(comp_key: str) -> float:
        r = _ok(api_client.post("/api/export/stats", json={
            "sample_ids": ["All"], "channels": ["PE-A"],
            "include_root": True, "comp_key": comp_key,
        }), "export/stats")
        row = next(x for x in csv.DictReader(io.StringIO(r.text))
                   if x["name"] == "All Events")
        return float(row["PE-A:pct_negative"])

    assert pct_negative("raw") == pytest.approx(10.86, abs=0.02)
    assert pct_negative(comped_key) > 25.0


@pytest.mark.stage6
def test_export_png_is_a_valid_image(api_client, imported_gates):
    """★段階6: 論文 fig に貼れる PNG が返る。"""
    r = _ok(api_client.post("/api/export/png", json={
        "sample_id": "All",
        "x": {"channel": "FSC-A"}, "y": {"channel": "SSC-A"},
        "gate_id": imported_gates["gates"][0]["id"],
        "width": 600, "height": 600, "bins": 256,
    }), "export/png")
    data = r.content
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "PNG シグネチャが無い"
    assert len(data) > 2000
    # IHDR から実寸を読む
    w = int.from_bytes(data[16:20], "big")
    h = int.from_bytes(data[20:24], "big")
    assert w >= 600 and h >= 600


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


# ---------------------------------------------------------------------------
# QC（§9.3: このツールの価値はここにあると結論されている）
# ---------------------------------------------------------------------------
@pytest.mark.stage6
def test_qc_reports_the_known_problems(api_client, session):
    """★§1.8 / §8.2: QC が既知の問題を全て構造化して返す。

    §9.3 は「このツールの価値はここにある」と結論している部分。
    """
    controls = CONTROLS_API + [
        {"sample_id": "CD8PE-Cy7", "primary_channel": "PE-Cy7-A"},
    ]
    r = _ok(api_client.post("/api/qc", json={
        "controls": controls,
        "unstained_sample_id": "Tube_001",
    }), "qc")
    d = r.json()
    codes = {w["code"] for w in d["warnings"]}

    assert "PERFORMANCE_QC_FAIL" in codes      # ★全ファイルで Fail（§1.8）
    assert "HIGH_SATURATION" in codes          # FSC-A 21.19% / SSC-A 16.16%
    assert "DUPLICATE_SAMPLE" in codes         # Tube_001_001（§8.1 P8）
    assert "DIM_CONTROL" in codes              # CD8 PE-Cy7（§8.2 C10）

    samples = {s["sample_id"]: s for s in d["samples"]}
    all_s = samples["All"]
    assert all_s["performance_qc_status"] == "Fail"
    assert all_s["cytometer"] == "BD FACSLyric"
    assert all_s["compensation_state"]["state"] == "raw"
    assert all_s["saturation"]["FSC-A"]["pct_at_max"] == pytest.approx(21.19, abs=0.01)
    assert all_s["saturation"]["SSC-A"]["pct_at_max"] == pytest.approx(16.16, abs=0.01)
    assert samples["Tube_001_001"]["duplicate_of"] == "Tube_001"

    by_ctrl = {c["sample_id"]: c for c in d["controls"]}
    dim = by_ctrl["CD8PE-Cy7"]
    assert dim["brightness_ratio"] == pytest.approx(4.5, abs=0.1)
    assert dim["usable"] is False
    assert by_ctrl["CD19A488"]["usable"] is True
    assert d["ok"] is False
