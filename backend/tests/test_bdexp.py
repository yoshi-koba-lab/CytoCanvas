"""§7 段階5 — `core/bdexp.py`（`.Experiment` 取込）。

★完了判定: **取り込んだ P1/P2 が段階3の手引きゲートと一致する**
（= All.fcs に当てて 45.83% / 90.25% of P1）。

固定する事実（§1.9 / §8.4）
  * OPC(ZIP)。`ExperimentMethodDocument` は XML ではなく独自バイナリ
  * ファイルの後半は Undo/Redo 履歴。生きているモデルは前半のみ
    （終端 0x24897 はヘッダ 0x0B の uint32 から算出する。ハードコードしない）
  * ★`.Experiment` の行列は `$SPILLOVER` の**転置**（罠 C5）
  * 頂点はリニアチャネル値。表示変換は不要（罠 E7）
"""

from __future__ import annotations

import zipfile

import numpy as np
import pytest

from conftest import FLUOR_LABELS, MODEL_REGION_END
from core import bdexp, fcs, gating

pytestmark = [pytest.mark.stage5, pytest.mark.realdata]


# ---------------------------------------------------------------------------
# ★段階5 の完了判定
# ---------------------------------------------------------------------------
def test_imported_gates_reproduce_45_83_and_90_25(bd_experiment, store, sample_id):
    """★取り込んだ P1/P2 が段階3の結果と一致する。"""
    gates = bdexp.to_workspace_gates(bd_experiment, {})
    assert [g["name"] for g in gates] == ["P1", "P2"]

    masks = gating.recompute(store, sample_id, gates, None)
    p1 = masks[gates[0]["id"]]
    p2 = masks[gates[1]["id"]]

    assert int(p1.sum()) == 4583
    assert 100.0 * p1.sum() / p1.size == pytest.approx(45.83, abs=0.005)
    assert int(p2.sum()) == 4136
    assert 100.0 * p2.sum() / p1.sum() == pytest.approx(90.25, abs=0.005)


def test_imported_gates_match_reference_extraction(bd_experiment,
                                                   reference_gates_json,
                                                   store, sample_id,
                                                   p1_p2_gates):
    """`reference/experiment_gates.json` とマスクがビット一致する。"""
    imported = bdexp.to_workspace_gates(bd_experiment, {})
    a = gating.recompute(store, sample_id, imported, None)
    b = gating.recompute(store, sample_id, p1_p2_gates, None)
    for gi, gr in zip(imported, p1_p2_gates):
        assert gi["id"] == gr["id"]
        assert np.array_equal(a[gi["id"]], b[gr["id"]])


def test_gate_metadata_matches_reference(bd_experiment, reference_gates_json):
    """名前・型・軸・親・頂点が参照JSONと一致（丸め桁内）。"""
    ref = {g["name"]: g for g in reference_gates_json["gates"]}
    got = {g["name"]: g for g in bd_experiment["gates"]}
    assert set(got) == set(ref) == {"P1", "P2"}

    assert got["P1"]["type"].lower() == "polygon"
    assert got["P2"]["type"].lower() == "rectangle"
    assert got["P1"]["parent_population"] == "All Events"
    assert got["P2"]["parent_population"] == "P1"
    assert (got["P1"]["x_param"], got["P1"]["y_param"]) == ("FSC-A", "SSC-A")
    assert (got["P2"]["x_param"], got["P2"]["y_param"]) == ("SSC-W", "SSC-H")
    assert len(got["P1"]["vertices"]) == 6
    assert len(got["P2"]["vertices"]) == 4

    for name in ("P1", "P2"):
        a = np.asarray(got[name]["vertices"], dtype=float)
        b = np.asarray(ref[name]["vertices"], dtype=float)
        assert np.allclose(a, b, atol=1e-3), name
        assert got[name]["id"] == ref[name]["id"]


def test_vertices_are_linear_channel_values(bd_experiment):
    """罠 E7: 頂点は 0〜262143 のリニアチャネル値。表示変換は不要。"""
    for g in bd_experiment["gates"]:
        v = np.asarray(g["vertices"], dtype=float)
        assert v.min() >= 0.0
        assert v.max() <= 262_143.0 + 1e-6
        assert v.max() > 1000.0, "0〜1 に正規化されていない"


# ---------------------------------------------------------------------------
# ★罠 C5: 行列の向き
# ---------------------------------------------------------------------------
def test_experiment_matrix_is_transpose_of_spillover(bd_experiment):
    """★罠 C5: 格納されているのは `$SPILLOVER` の転置（`EMD[i][j] == FCS[j][i]`）。

    `read_experiment` は返す前に `.T` を掛けて FCS 向き
    （行=送り出す色素 / 列=受ける検出器）に正規化する。
    """
    # ラベルは色素名（'Alexa 488'）、チャネル名は $PnN（'Alexa 488-A'）
    assert bd_experiment["spillover_channels"] == FLUOR_LABELS
    assert bd_experiment["spillover_labels"] == [
        n.rsplit("-", 1)[0] for n in FLUOR_LABELS]
    assert bd_experiment["spillover_orientation"] == "row=source,col=detector"

    n_checked = 0
    for tube in bd_experiment["spillover_per_tube"]:
        fcs_view = np.asarray(tube["matrix"], dtype=np.float64)
        stored = np.asarray(tube["matrix_stored"], dtype=np.float64)
        assert np.array_equal(fcs_view, stored.T)
        # FCS 向きなら PerCP-Cy5.5 -> BV711 が 3.64（転置だと 0.0046）
        i = FLUOR_LABELS.index("PerCP-Cy5.5-A")
        j = FLUOR_LABELS.index("BV711-A")
        assert fcs_view[i, j] == pytest.approx(3.636, abs=0.01)
        assert stored[i, j] == pytest.approx(0.00456, abs=1e-4)
        n_checked += 1
    assert n_checked == 8


def test_normalized_matrix_matches_embedded_fcs_spillover(bd_experiment,
                                                          experiment_path):
    """★同梱 FCS 8本の `$SPILLOVER` と atol=1e-9 で一致する。"""
    with zipfile.ZipFile(experiment_path) as z:
        by_part: dict[str, np.ndarray] = {}
        for n in z.namelist():
            if not n.lower().endswith(".fcs"):
                continue
            ds = fcs.parse_fcs(z.read(n))
            labels, S = ds.spillover()
            assert labels == FLUOR_LABELS
            by_part[n.rsplit("/", 1)[-1].lower()] = S
    assert len(by_part) == 8

    worst = 0.0
    matched = 0
    for tube in bd_experiment["tubes"]:
        part = str(tube.get("fcs_part") or "").rsplit("/", 1)[-1].lower()
        assert part in by_part, tube.get("name")
        got = np.asarray(tube["spillover"], dtype=np.float64)      # FCS 向き
        stored = np.asarray(tube["spillover_stored"], dtype=np.float64)
        assert np.array_equal(got, stored.T)
        worst = max(worst, float(np.abs(got - by_part[part]).max()))
        matched += 1
    assert matched == 8, f"fcs_part で対応が取れたのは {matched} 本"
    assert worst < 1e-9, f"最大差 {worst:.3e}"


def test_all_fcs_uses_a_different_matrix(bd_experiment):
    """★罠 C6 / §1.5: All.fcs だけ PE-Cy7 のゲインが 1% 違う。

    → API 側でどちらを採るかユーザに選ばせる設計の根拠。
    """
    shared = bd_experiment["spillover"]["shared_by"]
    assert "All" not in shared
    assert len(shared) == 7
    assert any("チューブごとに補正行列が異なる" in w
               for w in bd_experiment["warnings"])


def test_warns_that_facsuite_gates_are_uncompensated(bd_experiment):
    """★§3.1: FACSuite のゲートは未補正データに対して引かれている。"""
    assert any("未補正" in w for w in bd_experiment["warnings"])


# ---------------------------------------------------------------------------
# §1.9 / §8.4 形式の事実
# ---------------------------------------------------------------------------
def test_model_region_end_is_derived_not_hardcoded(bd_experiment, experiment_path):
    """★ヘッダ 0x0B の uint32（ルートオブジェクトの payload サイズ）から算出する。

    0x243DD（後半40%が履歴）を決め打ちしていないことを、ヘッダから独立に
    計算し直して確認する。
    """
    assert bd_experiment["model_region_end"] == MODEL_REGION_END

    buf = bdexp.read_method_document(str(experiment_path))
    payload_size = int.from_bytes(buf[0x0B:0x0F], "little")
    assert 0x0F + payload_size == MODEL_REGION_END
    assert bd_experiment["method_document_bytes"] == len(buf)
    assert buf[:11].startswith(b"BDISMETHDOC")
    # 生きているモデルはファイルの前半のみ
    assert MODEL_REGION_END < len(buf) * 0.75


def test_experiment_is_an_opc_zip(experiment_path):
    """§1.9: `zipfile` でそのまま開ける。役割は `_rels/.rels` が明示する。"""
    parts = bdexp.list_parts(str(experiment_path))
    assert parts
    with zipfile.ZipFile(experiment_path) as z:
        names = z.namelist()
        assert "_rels/.rels" in names
        assert sum(1 for n in names if n.lower().endswith(".fcs")) == 8


def test_tubes_and_plots(bd_experiment):
    """§1.9: チューブ8本、プロット10枚は全て DotPlot2D、ワークシート1枚。"""
    assert len(bd_experiment["tubes"]) == 8
    assert len(bd_experiment["plots"]) == 10
    assert all("DotPlot2D" in str(p.get("kind") or p.get("type") or "")
               for p in bd_experiment["plots"]), bd_experiment["plots"][0]
    assert bd_experiment["worksheet"] == "Worksheet_001"


def test_tube_entries_expose_both_key_spellings(bd_experiment):
    """`tube_name`/`guid`（docstring）と `name`/`tube_id`（参照JSON）の両方。"""
    for t in bd_experiment["tubes"]:
        assert t.get("name") == t.get("tube_name")
        assert t.get("tube_id") == t.get("guid")
        assert t["name"]


def test_gate_axes_are_resolved_by_name_not_parameter_number(bd_experiment):
    """§9.1: `ParamInfo_v4` のパラメータ番号は SSC-A で食い違う既知の未解決点。

    軸は必ず名前文字列（$PnN）で解決する。
    """
    for g in bd_experiment["gates"]:
        assert isinstance(g["x_param"], str) and g["x_param"]
        assert isinstance(g["y_param"], str) and g["y_param"]
        assert not g["x_param"].isdigit()


def test_to_workspace_gates_shape(bd_experiment):
    """§6 の gates[] 形式になっている（space=analysis / comp_key=None）。"""
    gates = bdexp.to_workspace_gates(bd_experiment, {})
    assert gates[0]["parent"] is None
    assert gates[1]["parent"] == gates[0]["id"]
    for g in gates:
        assert g["space"] == "analysis"
        assert g["comp_key"] is None
        assert g["imported_from"].startswith(".Experiment:")
        assert g["type"] in ("polygon", "rect")
    # rect は xmin/xmax/ymin/ymax も持つ（§4.5 rect_mask の引数と噛み合う）
    r = gates[1]
    xs = [v[0] for v in r["vertices"]]
    ys = [v[1] for v in r["vertices"]]
    assert r["xmin"] == min(xs) and r["xmax"] == max(xs)
    assert r["ymin"] == min(ys) and r["ymax"] == max(ys)
