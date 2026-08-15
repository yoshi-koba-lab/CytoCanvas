"""§7 段階4 — `core/workspace.py`（保存形式 §6）。

★完了判定: **保存 → 再読込で完全復元**。

その他の契約
  * イベントデータは絶対に入れない（参照 + sha256 のみ）
  * ゲート頂点は analysis space、`comp_key` を記録する
  * `duplicate_of` を最初から持つ（Tube_001 問題）
  * 単染色6本に同じゲート木が乗る（`applies_to`）
"""

from __future__ import annotations

import json

import numpy as np
import pytest

from core import workspace

pytestmark = [pytest.mark.stage4]


# ---------------------------------------------------------------------------
# 文書の組み立て
# ---------------------------------------------------------------------------
@pytest.fixture
def sample_doc(S_recommended, fluor_names, p1_p2_gates) -> dict:
    """§6 の全セクションを埋めた現実的な文書。"""
    doc = workspace.new_document("sample experiment")
    doc["samples"] = [
        {"id": "s1", "path": "/Volumes/DATA/experiment_001/All.fcs",
         "sha256": "a" * 64, "data_md5": "b" * 32,
         "fcs_guid": "dd0a82f8-0000-0000-0000-000000000000",
         "tube_name": "All", "role": "sample", "primary_channel": None,
         "n_events": 10000, "duplicate_of": None, "include_in_analysis": True},
        {"id": "s3", "path": "/Volumes/DATA/experiment_001/CD19A488.fcs",
         "sha256": "e" * 64, "data_md5": "f" * 32,
         "tube_name": "CD19 A488", "role": "single_stain",
         "primary_channel": "Alexa 488-A",
         "n_events": 10000, "duplicate_of": None, "include_in_analysis": True},
        {"id": "s4", "path": "/Volumes/DATA/experiment_001/CD45PerCP-Cy5_5.fcs",
         "sha256": "0" * 64, "data_md5": "1" * 32,
         "tube_name": "CD45 PerCP-Cy5.5", "role": "single_stain",
         "primary_channel": "PerCP-Cy5.5-A",
         "n_events": 10000, "duplicate_of": None, "include_in_analysis": True},
        {"id": "s8", "path": "/Volumes/DATA/experiment_001/Tube_001.fcs",
         "sha256": "c" * 64, "data_md5": "a337edbb157401787f3a2d13fe4b840c",
         "fcs_guid": "50621879-551a-45bf-b861-c4264ce6d15f",
         "tube_name": "Tube_001", "role": "unstained", "primary_channel": None,
         "n_events": 10000, "duplicate_of": None, "include_in_analysis": True},
        {"id": "s9", "path": "/Volumes/DATA/experiment_001/Tube_001_001.fcs",
         "sha256": "d" * 64, "data_md5": "a337edbb157401787f3a2d13fe4b840c",
         "tube_name": "Tube_001_001", "role": "unstained", "primary_channel": None,
         "n_events": 10000, "duplicate_of": "s8", "include_in_analysis": False},
    ]
    doc["channels"] = [
        {"name": "FSC-A", "marker": None,
         "display": {"type": "linear", "T": 262144.0}, "range": None},
        {"name": "PE-A", "marker": "CD8",
         "display": {"type": "logicle", "T": 262144.0, "W": 0.43,
                     "M": 4.5, "A": 0.0}, "range": None},
    ]
    doc["compensation"] = {
        "source": "merged",
        "channels": list(fluor_names),
        "matrix": [[float(v) for v in row] for row in S_recommended],
        "orientation": "row=source,col=detector",
        "provenance": [["self" if i == j else "file" for j in range(12)]
                       for i in range(12)],
        "controls": {"Alexa 488-A": "s3", "PerCP-Cy5.5-A": "s4"},
        "unstained": "s8",
        "estimate_params": {"method": "af_matched", "scatter_bins": [4, 4],
                            "snr_min": 5.0},
        "qc": {"cond_2": 16.15, "det": 0.9040,
               "residual_rms": 0.0664, "residual_max": 0.2013,
               "noise_gain_per_ch": {"BV711-A": 3.10},
               "warnings": [{"code": "HIGH_NOISE_GAIN", "ch": "BV711-A"}]},
        "notes": ("同梱 $SPILLOVER は Alexa 488 行が恒等だが実測 A488→PE = 0.574 "
                  "が存在するため上書き。"),
    }
    gates = [dict(g, comp_key="c3f9abcdef01", color="#FF6347",
                  imported_from=f".Experiment:{g['id']}") for g in p1_p2_gates]
    gates.append({"id": "g3", "parent": gates[1]["id"], "name": "CD45- CD11b-",
                  "type": "boolean", "op": "and",
                  "operands": [gates[0]["id"], "!" + gates[1]["id"]],
                  "space": "analysis", "comp_key": "c3f9abcdef01",
                  "applies_to": ["s1"]})
    doc["gates"] = gates
    doc["layouts"] = [{
        "id": "L1", "name": "Worksheet 1",
        "plots": [{"id": "p1", "kind": "dot2d", "sample_id": "s1",
                   "gate_id": gates[0]["id"], "x": "FSC-A", "y": "SSC-A",
                   "bins": 512, "sigma": 1.2, "colormap": "flowjo",
                   "show_outliers": True, "rect": [0, 0, 320, 320]}],
    }]
    doc["ui"] = {"active_layout": "L1", "stats_channels": ["PE-A", "APC-A"]}
    return doc


# ---------------------------------------------------------------------------
# ★段階4 の完了判定
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_save_load_roundtrip_is_exact(sample_doc, tmp_path):
    """★保存 → 読込で完全復元（`==` で一致）。"""
    path = tmp_path / "ws.fcsws.json"
    workspace.save(sample_doc, str(path))
    back = workspace.load(str(path))
    assert back == sample_doc


@pytest.mark.realdata
def test_save_does_not_mutate_the_document(sample_doc, tmp_path):
    """`save()` は doc を一切書き換えない（`modified` も自動更新しない）。"""
    before = json.loads(json.dumps(sample_doc))
    workspace.save(sample_doc, str(tmp_path / "ws.json"))
    assert sample_doc == before


@pytest.mark.realdata
def test_resaving_produces_identical_bytes(sample_doc, tmp_path):
    """キー順が安定していて git 差分が読める（§6 の意図）。"""
    a, b = tmp_path / "a.json", tmp_path / "b.json"
    workspace.save(sample_doc, str(a))
    workspace.save(workspace.load(str(a)), str(b))
    assert a.read_bytes() == b.read_bytes()


@pytest.mark.realdata
def test_compensation_matrix_survives_roundtrip_bit_exact(sample_doc, tmp_path,
                                                          S_recommended):
    """補正行列が float の往復で1ビットも動かない（JSON は repr 相当で出す）。"""
    path = tmp_path / "ws.json"
    workspace.save(sample_doc, str(path))
    back = workspace.load(str(path))
    M = np.asarray(back["compensation"]["matrix"], dtype=np.float64)
    assert np.array_equal(M, S_recommended)


@pytest.mark.realdata
def test_gate_vertices_survive_roundtrip_bit_exact(sample_doc, tmp_path):
    """★頂点は analysis space の生の値。丸められると 45.83% が再現しなくなる。"""
    path = tmp_path / "ws.json"
    workspace.save(sample_doc, str(path))
    back = workspace.load(str(path))
    for a, b in zip(sample_doc["gates"], back["gates"]):
        if a.get("vertices") is None:
            continue
        assert np.array_equal(np.asarray(a["vertices"], dtype=np.float64),
                              np.asarray(b["vertices"], dtype=np.float64))


@pytest.mark.realdata
def test_gates_reapply_to_45_83_after_roundtrip(sample_doc, tmp_path, store,
                                                sample_id):
    """★保存 → 読込したゲートを実データに当てて 45.83% / 90.25% を再現する。

    「完全復元」を数字で確認する一番強い形。
    """
    from core import gating

    path = tmp_path / "ws.json"
    workspace.save(sample_doc, str(path))
    back = workspace.load(str(path))

    gates = [g for g in back["gates"] if g["type"] in ("polygon", "rect")]
    masks = gating.recompute(store, sample_id, gates, None)
    p1 = masks[gates[0]["id"]]
    p2 = masks[gates[1]["id"]]
    assert int(p1.sum()) == 4583
    assert int(p2.sum()) == 4136


# ---------------------------------------------------------------------------
# 検証
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_valid_document_passes_validation(sample_doc):
    assert workspace.validate(sample_doc) == []


def test_validation_catches_broken_references():
    doc = workspace.new_document()
    doc["gates"] = [{"id": "g1", "parent": "missing", "name": "x",
                     "type": "rect", "channels": ["FSC-A", "SSC-A"],
                     "vertices": [[0, 0], [1, 1]], "space": "analysis"}]
    errs = workspace.validate(doc)
    assert errs, "存在しない親を参照しているのに通ってしまった"
    assert any("missing" in e for e in errs)


def _legacy_plots_doc() -> dict:
    """旧形式 ``layouts[].plots`` を持つ最小の文書（実データ不要）。"""
    doc = workspace.new_document("legacy")
    doc["samples"] = [{"id": "s1", "path": "/nonexistent/a.fcs", "role": "sample"}]
    doc["gates"] = [{"id": "g1", "name": "P1", "type": "rect",
                     "channels": ["FSC-A", "SSC-A"], "space": "analysis",
                     "xmin": 0.0, "xmax": 1.0, "ymin": 0.0, "ymax": 1.0}]
    doc["layouts"] = [{"id": "L1", "name": "old worksheet",
                       "plots": [{"id": "p1", "kind": "dot2d",
                                  "sample_id": "s1", "gate_id": "g1",
                                  "x": "FSC-A", "y": "SSC-A"}]}]
    doc["ui"] = {"active_layout": "L1"}
    return doc


def test_legacy_plot_dangling_refs_are_lint_not_errors():
    """★旧 plots[] の参照切れでワークスペースを保存不能にしない（tiles と同じ扱い）。

    ゲートを1本消しただけで保存も読込もできなくなるのが元の挙動だった。
    """
    doc = _legacy_plots_doc()
    doc["gates"] = []                       # 参照先のゲートを消した状態
    assert workspace.validate(doc) == [], workspace.validate(doc)
    assert any("g1" in n for n in workspace.lint(doc)), workspace.lint(doc)

    # サンプル参照の切れも同じ扱い。★1本も開いていないときは既存 tiles と同じく
    #   注意も出さない（全部が参照切れになって意味を成さないため）ので、
    #   別のサンプルが開いている状態で見る。
    doc2 = _legacy_plots_doc()
    doc2["samples"] = [{"id": "s2", "path": "/nonexistent/b.fcs", "role": "sample"}]
    assert workspace.validate(doc2) == [], workspace.validate(doc2)
    assert any("s1" in n for n in workspace.lint(doc2)), workspace.lint(doc2)

    doc3 = _legacy_plots_doc()
    doc3["samples"] = []                    # 1本も開いていなくても保存はできる
    assert workspace.validate(doc3) == [], workspace.validate(doc3)


def test_legacy_plot_structural_errors_are_still_errors():
    """参照切れは見逃すが、型・必須キーの誤りはエラーのまま。"""
    for broken, needle in (({"id": ""}, "id"),
                           ({"bins": 0}, "bins"),
                           ({"sigma": -1.0}, "sigma"),
                           ({"x": 3}, "x"),
                           ({"rect": [0, 0, 1]}, "rect")):
        doc = _legacy_plots_doc()
        doc["layouts"][0]["plots"][0].update(broken)
        errs = workspace.validate(doc)
        assert any(needle in e for e in errs), (broken, errs)


def test_dangling_legacy_plot_ref_survives_save_and_load(api_client, tmp_path):
    """★save と load の両方が 400 にならず、警告は lint に出ること。"""
    doc = _legacy_plots_doc()
    doc["gates"] = []
    p = tmp_path / "legacy.fcsws.json"

    r = api_client.post("/api/workspace/save", json={"path": str(p), "doc": doc})
    assert r.status_code == 200, r.text
    assert any("g1" in n for n in r.json()["lint"]), r.json()["lint"]
    assert p.is_file()

    r2 = api_client.post("/api/workspace/load",
                         json={"path": str(p), "apply": False})
    assert r2.status_code == 200, r2.text
    assert any("g1" in n for n in r2.json()["lint"]), r2.json()["lint"]
    # 旧形式の plots はそのまま往復する（勝手に tiles へ書き換えない）
    assert r2.json()["doc"]["layouts"][0]["plots"][0]["gate_id"] == "g1"


def test_validation_catches_gate_cycles():
    doc = workspace.new_document()
    doc["gates"] = [
        {"id": "a", "parent": "b", "name": "a", "type": "rect",
         "channels": ["x", "y"], "vertices": [[0, 0], [1, 1]],
         "space": "analysis"},
        {"id": "b", "parent": "a", "name": "b", "type": "rect",
         "channels": ["x", "y"], "vertices": [[0, 0], [1, 1]],
         "space": "analysis"},
    ]
    assert workspace.validate(doc), "循環参照を検出できていない"


def test_future_version_is_rejected_on_load(tmp_path):
    """未来バージョンを黙って読むと情報が落ちる。"""
    p = tmp_path / "future.json"
    p.write_text(json.dumps({"version": 999, "samples": []}), encoding="utf-8")
    with pytest.raises(ValueError):
        workspace.load(str(p))


def test_missing_version_is_migrated_to_1(tmp_path):
    p = tmp_path / "old.json"
    p.write_text(json.dumps({"samples": [], "gates": []}), encoding="utf-8")
    doc = workspace.load(str(p))
    assert doc["version"] == 1


def test_unknown_keys_are_preserved(tmp_path):
    """古い実装が新しい文書を読んで保存し直しても情報が消えない。"""
    doc = workspace.new_document()
    doc["future_section"] = {"anything": [1, 2, 3]}
    doc["gates"] = [{"id": "g1", "parent": None, "name": "x", "type": "rect",
                     "channels": ["FSC-A", "SSC-A"],
                     "vertices": [[0, 0], [1, 1]], "space": "analysis",
                     "brand_new_key": 42}]
    p = tmp_path / "ws.json"
    workspace.save(doc, str(p))
    back = workspace.load(str(p))
    assert back["future_section"] == {"anything": [1, 2, 3]}
    assert back["gates"][0]["brand_new_key"] == 42


def test_nan_and_inf_are_rejected(tmp_path):
    """NaN/Inf は JSON として不正。保存時に落とす。"""
    doc = workspace.new_document()
    doc["compensation"] = {"source": "manual", "channels": ["a"],
                           "matrix": [[float("nan")]],
                           "orientation": "row=source,col=detector"}
    with pytest.raises(ValueError):
        workspace.save(doc, str(tmp_path / "bad.json"))


def test_event_data_is_never_stored(tmp_path):
    """§6: イベントデータは絶対に入れない（参照 + sha256 のみ）。"""
    doc = workspace.new_document()
    doc["samples"] = [{"id": "s1", "path": "/x/All.fcs", "sha256": "e" * 64,
                       "n_events": 10000}]
    p = tmp_path / "ws.json"
    workspace.save(doc, str(p))
    # 10000 イベント x 19ch を JSON に入れたら数MBになる
    assert p.stat().st_size < 4096
    text = p.read_text(encoding="utf-8")
    assert '"events"' not in text and '"data"' not in text


# ---------------------------------------------------------------------------
# §7 段階4: 単染色6本に同じゲート木が乗る
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_same_gate_tree_applies_to_all_single_stains(data_dir, p1_p2_gates):
    """★段階4: 単染色6本に同じゲート木を乗せる（`applies_to: "all"`）。"""
    from core import gating
    from core.store import EventStore

    names = ["CD19A488", "CD45PerCP-Cy5_5", "CD11bPerCP-Cy5_5",
             "CD4APC", "CD3APCFire750", "CD8PE-Cy7"]
    st = EventStore()
    try:
        ids = [st.open(str(data_dir / f"{n}.fcs"), sample_id=n).sample_id
               for n in names]
        assert len(ids) == 6
        for sid in ids:
            masks = gating.recompute(st, sid, p1_p2_gates, None)
            assert set(masks) == {g["id"] for g in p1_p2_gates}
            p1 = masks[p1_p2_gates[0]["id"]]
            p2 = masks[p1_p2_gates[1]["id"]]
            assert 0 < int(p1.sum()) <= 10_000
            assert np.all(p2 <= p1)
    finally:
        st.clear()


@pytest.mark.realdata
def test_applies_to_restricts_gate_to_named_samples(store, sample_id,
                                                    p1_p2_gates):
    """`applies_to` にそのサンプルが無いゲートは結果に含まれない（子孫も同様）。"""
    from core import gating

    gates = [dict(g) for g in p1_p2_gates]
    gates[0]["applies_to"] = ["other-sample"]
    masks = gating.recompute(store, sample_id, gates, None)
    assert gates[0]["id"] not in masks
    assert gates[1]["id"] not in masks, "子孫もスキップされるはず"


@pytest.mark.realdata
def test_lint_flags_missing_notes_and_comp_key(sample_doc):
    """`lint` はエラーではない指摘（notes 空 / comp_key 未設定）を返す。"""
    doc = json.loads(json.dumps(sample_doc))
    doc["compensation"]["notes"] = ""
    for g in doc["gates"]:
        g["comp_key"] = None
    msgs = workspace.lint(doc)
    assert msgs
    assert workspace.validate(doc) == [], "lint の指摘は validate のエラーではない"
