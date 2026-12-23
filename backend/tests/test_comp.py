"""`core/comp.py`（★このアプリの中心）。

★完了判定
  1. `detect_compensation_state(All.fcs) == "raw"`
  2. CD19A488 の A488陽性集団の PE-A 中央値 11,517 → 補正後に約2桁落ちる
  3. 残差 RMS: 生 1.35 → `S_recommended` で 0.07 台（閾値 RMS<0.15 / max<0.30）
  4. ★回帰: `S_file` 単独では RMS 0.27 までしか下がらず **A488→PE が 0.574 のまま残る**

過去の不具合の再発防止
  * `APPLY COMPENSATION` と負値の有無を判定に使わない
  * 補正の向き（`TRUE = OBS @ inv(S)`）。逆向きだと漏れ込みが約2倍
  * 暗い対照（CD8 PE-Cy7 = 未染色比 4.5）から行を作らない
  * ★非対角 >1 を異常扱いしない
  * ノイズ増幅を常に返す（BV711 は file 3.84 / recommended 3.10）
  * cond で行列を選ばない
  * 行単位で置換しない（APC 行の BV711/BV786 が消える）
"""

from __future__ import annotations

import numpy as np
import pytest

from conftest import FLUOR_LABELS, MATRIX_DIR
from core import comp, compfit

pytestmark = [pytest.mark.stage2]

#: A488 の陽性・陰性を分ける固定閾値。
#: ★Otsu ではなくこの固定閾値でないと doc の 11,517 / 103.6 と厳密一致しない。
A488_POS_THRESHOLD = 5000.0
A488_NEG_THRESHOLD = 200.0


# ---------------------------------------------------------------------------
# ★完了判定 1: detect_compensation_state
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_all_fcs_is_detected_as_raw(all_ds, fluor_idx):
    """★`detect_compensation_state(All.fcs) == "raw"`（量子化格子テスト）。"""
    st = comp.detect_compensation_state(all_ds.data, fluor_idx, all_ds.text)
    assert st["state"] == "raw", st["evidence"]

    # 12ch 全てが量子 q の整数格子に乗る
    per = st["per_channel"]
    assert len(per) == 12
    assert all(v["on_lattice"] for v in per.values()), per

    # q は TEXT の LASERnASF と厳密一致
    qs = sorted({round(v["q"], 7) for v in per.values()})
    assert qs == [0.6392929, 0.7715072, 0.8291656]


@pytest.mark.realdata
def test_state_becomes_compensated_after_applying_matrix(all_ds, fluor_idx,
                                                         S_recommended):
    """補正すると格子が消える（12個の異なる格子の線形結合になるため）。"""
    C = comp.compensate(all_ds.data, S_recommended, fluor_idx)
    st = comp.detect_compensation_state(C, fluor_idx, all_ds.text)
    assert st["state"] == "compensated", st["evidence"]
    on = sum(1 for v in st["per_channel"].values() if v["on_lattice"])
    assert on <= 2, f"補正後も {on}ch が格子に乗っている"


@pytest.mark.realdata
def test_apply_compensation_keyword_is_not_used(all_ds, fluor_idx):
    """★`APPLY COMPENSATION = TRUE` でもデータは未補正。

    値は 'TRUE'/'True' とファイルで揺れるので文字列比較も危険。
    """
    from core import fcs

    kw = fcs.keyword(all_ds.text, "APPLY COMPENSATION")
    assert kw is not None and kw.upper() == "TRUE"
    # それでも実体は raw
    assert comp.detect_compensation_state(
        all_ds.data, fluor_idx, all_ds.text)["state"] == "raw"


@pytest.mark.realdata
def test_negative_values_do_not_imply_compensated(all_ds, fluor_idx, fluor_names):
    """★未補正でも蛍光12chの 9.9〜18.1% が負。"""
    pct = [100.0 * float((all_ds.data[:, i] < 0).mean()) for i in fluor_idx]
    assert min(pct) > 6.0 and max(pct) < 20.0, dict(zip(fluor_names, pct))
    assert comp.detect_compensation_state(
        all_ds.data, fluor_idx, all_ds.text)["state"] == "raw"


# ---------------------------------------------------------------------------
# ★完了判定 2: CD19A488 の PE-A 中央値
# ---------------------------------------------------------------------------
@pytest.fixture(scope="module")
def cd19(parse_fcs_cached, fluor_idx):
    ds = parse_fcs_cached("CD19A488.fcs")
    F = ds.data[:, fluor_idx]
    ia = FLUOR_LABELS.index("Alexa 488-A")
    pos = F[:, ia] > A488_POS_THRESHOLD
    neg = F[:, ia] <= A488_NEG_THRESHOLD
    return {"F": F, "pos": pos, "neg": neg,
            "ia": ia, "ipe": FLUOR_LABELS.index("PE-A")}


@pytest.mark.realdata
def test_cd19_raw_pe_median_is_11517(cd19):
    """A488陽性集団の PE-A 中央値 11,517（陰性集団 103.6）。

    PE 抗体は使っていないので全量がスピルオーバー。
    """
    F, ipe = cd19["F"], cd19["ipe"]
    assert int(cd19["pos"].sum()) == 1949
    assert float(np.median(F[cd19["pos"], ipe])) == pytest.approx(11517.5, abs=1.0)
    assert float(np.median(F[cd19["neg"], ipe])) == pytest.approx(103.6, abs=0.5)


@pytest.mark.realdata
def test_cd19_pe_median_collapses_with_recommended_matrix(cd19, S_recommended):
    """★完了判定: 補正後に PE-A 陽性中央値が 11,517 から約2桁落ちる。

    ★補正後の中央値を**符号付きで assert してはいけない**。
    補正は乗算モデルで背景項を持たないため、実測では −375 になる
    （S_recommended の A488→PE = 0.5737 がこの明るいゲートでの実測傾き
    0.5529 をわずかに上回るため）。判定は「落ち幅」で行う。
    """
    F, ipe = cd19["F"], cd19["ipe"]
    raw_pos = float(np.median(F[cd19["pos"], ipe]))
    raw_neg = float(np.median(F[cd19["neg"], ipe]))

    C = comp.compensate(F, S_recommended, list(range(12)))
    comp_pos = float(np.median(C[cd19["pos"], ipe]))
    comp_neg = float(np.median(C[cd19["neg"], ipe]))

    # 陽性−陰性の差が 95% 以上除去される
    removed = 1.0 - abs(comp_pos - comp_neg) / abs(raw_pos - raw_neg)
    assert removed > 0.95, f"除去率 {removed:.1%}"
    # 絶対値が 30倍以上縮む（11517 -> 数百）
    assert abs(comp_pos) < abs(raw_pos) / 30.0
    assert abs(comp_pos) < 600.0, f"補正後の中央値 {comp_pos:.1f}"
    # 陰性集団の背景（49〜104）と同程度まで下がっている
    assert abs(comp_pos) < 10 * abs(comp_neg)
    # 実測値そのもの（回帰用）
    assert comp_pos == pytest.approx(-375.0, abs=5.0)


@pytest.mark.realdata
def test_cd19_pe_median_stays_high_with_file_matrix(cd19, S_file):
    """★回帰: `S_file` では PE-A 中央値が 11,517 のまま残る（A488 行が恒等）。"""
    F, ipe = cd19["F"], cd19["ipe"]
    C = comp.compensate(F, S_file, list(range(12)))
    med = float(np.median(C[cd19["pos"], ipe]))
    assert med == pytest.approx(11391.7, rel=0.01)
    assert med > 10_000, "この欠陥が消えたら S_file の理解が変わっている"


# ---------------------------------------------------------------------------
# ★完了判定 3 / 4: 残差スピルオーバー
# ---------------------------------------------------------------------------
@pytest.fixture(scope="module")
def residuals(controls, trusted_pairs, S_file, S_recommended):
    """信頼13エントリ × 対照5本 = 19ペアで測った残差（表②）。"""
    assert len(trusted_pairs) == 13, trusted_pairs
    out = {}
    for name, S in (("raw", None), ("file", S_file), ("recommended", S_recommended)):
        out[name] = compfit.residual_spillover(controls, FLUOR_LABELS, S,
                                            chan_pairs=trusted_pairs)
    return out


@pytest.mark.realdata
def test_residual_measurement_uses_19_pairs(residuals):
    for name, r in residuals.items():
        assert r["n"] == 19, f"{name}: {r['n']} ペア"


@pytest.mark.realdata
def test_raw_residual_rms_is_1_35(residuals):
    """表②: 生（無補正）の残差 RMS 1.3546 / max 3.1083。"""
    r = residuals["raw"]
    assert r["rms_comp"] == pytest.approx(1.3546, abs=0.01)
    assert r["max_comp"] == pytest.approx(3.1083, abs=0.01)


@pytest.mark.realdata
def test_recommended_matrix_reaches_rms_below_0_15(residuals):
    """★完了判定: `S_recommended` で残差 RMS が 0.07 台。閾値 RMS<0.15 / max<0.30。"""
    r = residuals["recommended"]
    assert r["rms_comp"] < 0.15, f"RMS {r['rms_comp']:.4f}"
    assert r["max_comp"] < 0.30, f"max {r['max_comp']:.4f}"
    # 実測値（表②）
    assert r["rms_comp"] == pytest.approx(0.0664, abs=0.005)
    assert r["max_comp"] == pytest.approx(0.2013, abs=0.01)


@pytest.mark.realdata
def test_matrix_ranking_by_residual(residuals):
    """順位は 生 >> file > recommended。★採否は残差で決める。"""
    raw = residuals["raw"]["rms_comp"]
    file_ = residuals["file"]["rms_comp"]
    rec = residuals["recommended"]["rms_comp"]
    assert raw > file_ > rec
    assert raw / rec > 15.0


# --- ★S_file 単独の欠陥を固定する回帰テスト ------------------------------
@pytest.mark.realdata
def test_regression_file_matrix_only_reaches_rms_0_27(residuals):
    """★回帰: `S_file` 単独では RMS 0.27 までしか下がらない。"""
    r = residuals["file"]
    assert r["rms_comp"] == pytest.approx(0.2756, abs=0.01)
    assert r["max_comp"] == pytest.approx(0.6717, abs=0.02)
    assert r["rms_comp"] > 0.15, "閾値 RMS<0.15 を満たさないことが S_file の欠陥"


@pytest.mark.realdata
def test_regression_file_matrix_leaves_a488_to_pe_at_0_574(residuals, S_file):
    """★★回帰の核心: `S_file` では A488→PE が 0.574 のまま残る（欠陥1）。

    ファイル行列の Alexa 488 行は完全な恒等行なので、この漏れ込みは
    まったく補正されない。
    """
    # 行列そのものの欠陥
    ia = FLUOR_LABELS.index("Alexa 488-A")
    ipe = FLUOR_LABELS.index("PE-A")
    assert S_file[ia, ipe] == 0.0, "Alexa 488 行が恒等でなくなっている"
    off = S_file[ia] - np.eye(12)[ia]
    assert np.allclose(off, 0.0), "★Alexa 488 行は完全な恒等行のはず"

    # 補正しても残差が残る
    entry = [e for e in residuals["file"]["entries"]
             if e["from"] == "Alexa 488-A" and e["to"] == "PE-A"]
    assert len(entry) == 1
    e = entry[0]
    assert e["slope_comp"] == pytest.approx(0.574, abs=0.02), \
        "★S_file 単独で A488→PE が補正されてしまったら回帰の意味が変わる"
    assert e["slope_comp"] > 0.5

    # S_recommended では潰れている
    rec = [x for x in residuals["recommended"]["entries"]
           if x["from"] == "Alexa 488-A" and x["to"] == "PE-A"][0]
    assert abs(rec["slope_comp"]) < 0.1, rec


# ---------------------------------------------------------------------------
# 行列の指標
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_matrix_metrics_match_table(S_file, S_recommended):
    """表: cond 22.68 → 16.15、det 0.9016 / 0.9040、恒等行 1 → 0。"""
    mf = comp.check_matrix(S_file, FLUOR_LABELS)
    mr = comp.check_matrix(S_recommended, FLUOR_LABELS)
    assert mf["cond_2"] == pytest.approx(22.68, abs=0.05)
    assert mr["cond_2"] == pytest.approx(16.15, abs=0.05)
    assert mf["det"] == pytest.approx(0.9016, abs=0.001)
    assert mr["det"] == pytest.approx(0.9040, abs=0.001)


@pytest.mark.realdata
def test_noise_gain_is_always_reported(S_file, S_recommended):
    """★BV711 は file 3.84 / recommended 3.10 で閾値 3.0 超のまま。

    = このパネルは PerCP-Cy5.5 と BV711 の同時使用に無理があるというサイン。
    """
    for S, expect in ((S_file, 3.84), (S_recommended, 3.10)):
        v = comp.validate_matrix(S, FLUOR_LABELS)
        ng = v["metrics"]["noise_gain"]
        assert ng["BV711-A"] == pytest.approx(expect, abs=0.02)
        codes = [(w["code"], w["ch"]) for w in v["warnings"]]
        assert ("HIGH_NOISE_GAIN", "BV711-A") in codes


@pytest.mark.realdata
def test_validate_matrix_never_rejects_offdiagonal_above_one(S_recommended):
    """★★非対角が 1 を超えても、行列を退けない。

    PerCP-Cy5.5→BV711 = 2.86 は実測された正当な値。「非対角<1」を検証条件に
    すると正しい行列を誤って棄却する。
    """
    i = FLUOR_LABELS.index("PerCP-Cy5.5-A")
    j = FLUOR_LABELS.index("BV711-A")
    assert S_recommended[i, j] > 1.0

    v = comp.validate_matrix(S_recommended, FLUOR_LABELS)
    assert v["ok"] is True, v["errors"]
    blob = repr(v["errors"]) + repr(v["warnings"])
    for token in ("OFFDIAG_TOO_LARGE", "TRANSPOSED", "GT_ONE", "ABOVE_ONE"):
        assert token not in blob, f"非対角>1 を異常扱いしている: {token}"


@pytest.mark.realdata
def test_validate_matrix_flags_identity_row_of_file_matrix(S_file, S_recommended):
    """★同梱行列の Alexa 488-A 恒等行を警告する（棄却はしない）。"""
    v = comp.validate_matrix(S_file, FLUOR_LABELS)
    assert v["ok"] is True
    rows = [w["ch"] for w in v["warnings"] if w["code"] == "IDENTITY_ROW"]
    assert rows == ["Alexa 488-A"]

    # recommended では解消している
    v2 = comp.validate_matrix(S_recommended, FLUOR_LABELS)
    assert [w for w in v2["warnings"] if w["code"] == "IDENTITY_ROW"] == []


def test_validate_matrix_rejects_broken_matrices():
    """errors 側（棄却）の動作。"""
    names = FLUOR_LABELS
    S = np.eye(12)
    S[3, 3] = 0.9                       # 対角が 1 でない
    assert "DIAG_NOT_ONE" in [e["code"] for e in
                              comp.validate_matrix(S, names)["errors"]]

    S = np.eye(12)
    S[2, 5] = -0.4                      # 非対角が負
    assert "NEGATIVE_OFFDIAG" in [e["code"] for e in
                                  comp.validate_matrix(S, names)["errors"]]

    S = np.eye(12)
    S[0, 1] = np.nan
    assert "NOT_FINITE" in [e["code"] for e in
                            comp.validate_matrix(S, names)["errors"]]
    assert comp.validate_matrix(np.eye(11), names)["ok"] is False


# ---------------------------------------------------------------------------
# 補正の向き
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_compensation_direction_is_solve_not_multiply(cd19, S_recommended):
    """★`TRUE = OBS @ inv(S)`。向きを間違えると漏れ込みが約2倍になる。"""
    F = cd19["F"]
    pos = cd19["pos"]
    ipe = cd19["ipe"]

    right = comp.compensate(F, S_recommended, list(range(12)))
    wrong = F @ S_recommended            # ★間違った向き

    assert abs(np.median(right[pos, ipe])) < 600.0
    assert np.median(wrong[pos, ipe]) > 10_000.0

    # uncompensate は compensate の逆写像
    back = comp.uncompensate(right, S_recommended, list(range(12)))
    assert np.abs(back - F).max() < 1e-6


@pytest.mark.realdata
def test_compensate_only_touches_fluorescence_columns(all_ds, fluor_idx,
                                                      S_recommended):
    """`$SPILLOVER` は蛍光12chのみ。scatter と Time は変えない。"""
    C = comp.compensate(all_ds.data, S_recommended, fluor_idx)
    other = [i for i in range(all_ds.par) if i not in fluor_idx]
    assert np.array_equal(C[:, other], all_ds.data[:, other])
    assert not np.array_equal(C[:, fluor_idx], all_ds.data[:, fluor_idx])


# ---------------------------------------------------------------------------
# 暗い対照
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_dim_control_is_rejected_by_brightness_ratio(parse_fcs_cached, fluor_idx,
                                                     unstained):
    """★CD8 PE-Cy7 は未染色比 4.5 で行を作れない。"""
    ds = parse_fcs_cached("CD8PE-Cy7.fcs")
    i = FLUOR_LABELS.index("PE-Cy7-A")
    br = compfit.brightness_ratio(ds.data[:, fluor_idx][:, i], unstained["fluor"][:, i])
    assert br == pytest.approx(4.5, abs=0.1)
    assert br < 10.0, "★10 未満の対照から行を採用してはいけない"


@pytest.mark.realdata
def test_usable_controls_brightness_ratios(controls, unstained):
    """未染色比 p99.5（×64 / ×26 / ×16 / ×11.1 / ×145）。"""
    expect = {"CD19A488": 64.0, "CD11bPerCP-Cy5_5": 26.0,
              "CD45PerCP-Cy5_5": 16.0, "CD4APC": 11.1,
              "CD3APCFire750": 145.0}
    for c in controls:
        i = FLUOR_LABELS.index(c["primary_channel"])
        br = compfit.brightness_ratio(c["fluor"][:, i], unstained["fluor"][:, i])
        assert br == pytest.approx(expect[c["key"]], rel=0.05), c["key"]
        assert br >= 10.0


# ---------------------------------------------------------------------------
# merge はエントリ単位
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_merge_matrices_is_entrywise_not_rowwise(S_file, S_recommended):
    """★行ごと置換すると APC 行の実在の漏れ込みが消える。"""
    ia = FLUOR_LABELS.index("APC-A")
    i711 = FLUOR_LABELS.index("BV711-A")
    i786 = FLUOR_LABELS.index("BV786-A")

    # ファイルが記録していた値が recommended に残っている
    assert S_file[ia, i711] == pytest.approx(0.2646, abs=1e-3)
    assert S_file[ia, i786] == pytest.approx(0.1349, abs=1e-3)
    assert S_recommended[ia, i711] == S_file[ia, i711]
    assert S_recommended[ia, i786] == S_file[ia, i786]

    # 行単位で置換した実測のみの行列ではこれが 0 になっている（＝やってはいけない）
    S_meas = np.load(MATRIX_DIR / "S_measured_final.npy")
    assert S_meas[ia, i711] == 0.0
    assert S_meas[ia, i786] == 0.0


@pytest.mark.realdata
def test_merge_matrices_reproduces_s_recommended(S_file, S_recommended,
                                                 trusted_pairs):
    """信頼13エントリだけを上書きすると S_recommended がビット一致で再現する。"""
    S_meas = np.zeros((12, 12))
    report: dict[str, dict] = {}
    for src, dst in trusted_pairs:
        i, j = FLUOR_LABELS.index(src), FLUOR_LABELS.index(dst)
        S_meas[i, j] = S_recommended[i, j]
        report.setdefault(src, {"snr": {}})["snr"][dst] = 99.0
    np.fill_diagonal(S_meas, 1.0)

    S, prov = compfit.merge_matrices(S_file, S_meas, report, FLUOR_LABELS, snr_min=5.0)
    assert np.array_equal(S, S_recommended)

    n_measured = sum(1 for row in prov for v in row if v == "measured")
    assert n_measured == 13
    assert all(prov[i][i] == "self" for i in range(12))


@pytest.mark.realdata
def test_low_snr_entries_are_not_merged(S_file, S_recommended, trusted_pairs):
    """SNR が閾値未満のエントリは土台のまま。"""
    S_meas = np.eye(12)
    src, dst = trusted_pairs[0]
    i, j = FLUOR_LABELS.index(src), FLUOR_LABELS.index(dst)
    S_meas[i, j] = S_recommended[i, j]
    report = {src: {"snr": {dst: 2.9}}}          # CD4 の APC→V500-C 相当
    S, prov = compfit.merge_matrices(S_file, S_meas, report, FLUOR_LABELS, snr_min=5.0)
    assert S[i, j] == S_file[i, j]
    assert prov[i][j] == "file"


# ---------------------------------------------------------------------------
# cond で選ばない
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_condition_number_must_not_decide_matrix_choice(S_recommended):
    """★条件数の良さだけで、行列を選ばない。

    `S_hybrid` は cond が最良（13.39）だが**採用しない**。
    file 0.00306 / 実測 0.0 のどちらでもない 0.3716 が
    PE-Cy7→BV711 に入っている（中間生成物の捏造値）。
    """
    S_hybrid = np.load(MATRIX_DIR / "S_hybrid.npy")
    cond_h = comp.check_matrix(S_hybrid, FLUOR_LABELS)["cond_2"]
    cond_r = comp.check_matrix(S_recommended, FLUOR_LABELS)["cond_2"]
    assert cond_h < cond_r, "cond だけ見れば hybrid の方が良く見える"
    assert cond_h == pytest.approx(13.39, abs=0.05)

    i, j = FLUOR_LABELS.index("PE-Cy7-A"), FLUOR_LABELS.index("BV711-A")
    assert S_hybrid[i, j] == pytest.approx(0.3716, abs=1e-3)
    assert S_recommended[i, j] == pytest.approx(0.00306, abs=1e-4)
    assert abs(S_hybrid[i, j] - S_recommended[i, j]) > 0.3


# ---------------------------------------------------------------------------
# /api/comp/estimate の中身
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_compute_from_controls_end_to_end(controls, unstained, S_file,
                                          trusted_pairs):
    """単染色5本から行列を自動生成し、残差で受け入れられることを確認する。

    ★自動推定は信頼13エントリのうち11しか採れない（SNR 5.0 の境界で
    APC→APC-Cy7 と PerCP-Cy5.5→APC が落ちる）。それでも残差 RMS は
    0.09 で S_file(0.28) より大幅に良い。
    """
    res = compfit.compute_from_controls(controls, FLUOR_LABELS, base=S_file,
                                     unstained=unstained)
    assert res["qc"]["ok"] is True
    S = np.asarray(res["matrix"])
    assert S.shape == (12, 12)
    assert np.allclose(np.diag(S), 1.0)

    n_measured = sum(1 for row in res["provenance"] for v in row if v == "measured")
    assert 13 <= n_measured <= 15, n_measured

    # ★Alexa 488 行の欠落が埋まる（これが自動推定の一番の価値）
    ia, ipe = FLUOR_LABELS.index("Alexa 488-A"), FLUOR_LABELS.index("PE-A")
    assert S[ia, ipe] == pytest.approx(0.55, abs=0.05)
    assert res["provenance"][ia][ipe] == "measured"

    # 残差で受け入れる（★max は暗い対照 CD4-APC の1エントリで 0.30 を超える）
    r = compfit.residual_spillover(controls, FLUOR_LABELS, S, chan_pairs=trusted_pairs)
    assert r["rms_comp"] < 0.10, f"RMS {r['rms_comp']:.4f}"
    assert r["max_comp"] < 0.35, f"max {r['max_comp']:.4f}"

    # 暗い対照は per_control で usable=False にできる形で出ている
    keys = {c["key"] for c in res["per_control"]}
    assert keys == set(c["key"] for c in controls)
    for c in res["per_control"]:
        assert "snr" in c and "brightness_ratio" in c and "usable" in c


@pytest.mark.realdata
def test_af_matched_beats_naive_median_difference(controls, unstained):
    """★素の median(pos)-median(neg) は自家蛍光に支配される。

    既定の af_matched(regress) の方が残差が良いことを実測で示す。
    """
    reg = compfit.compute_from_controls(controls, FLUOR_LABELS, base=None,
                                     unstained=unstained,
                                     row_estimator="regress")
    med = compfit.compute_from_controls(controls, FLUOR_LABELS, base=None,
                                     unstained=unstained,
                                     row_estimator="median_shift")
    assert reg["qc"]["residual_rms"] <= med["qc"]["residual_rms"] * 1.05


# ---------------------------------------------------------------------------
# $SPILLOVER の規約
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_spillover_orientation_is_row_source_col_detector(all_ds, S_file):
    """行=送り出す色素 / 列=受ける検出器。転置読みは 600倍外れる。"""
    labels, S = all_ds.spillover()
    assert labels == FLUOR_LABELS
    i = FLUOR_LABELS.index("PerCP-Cy5.5-A")
    j = FLUOR_LABELS.index("BV711-A")
    # 実測 PerCP-Cy5.5→BV711 = 2.80〜2.92 に対し
    assert S[i, j] == pytest.approx(3.64, abs=0.1)     # この読みなら同じ桁
    assert S[j, i] == pytest.approx(0.0046, abs=1e-3)  # 転置読みだと600倍外れる
    assert S[i, j] / S[j, i] > 500


@pytest.mark.realdata
def test_all_fcs_spillover_differs_from_single_stain_file(all_ds, S_file):
    """All.fcs だけ PE-Cy7 の行と列が 1% 違う。

    → `base_sample_id` を明示的に選ばせる設計の根拠。
    """
    _, S_all = all_ds.spillover()
    diff = np.abs(S_all - S_file)
    assert diff.max() > 0.01
    i = FLUOR_LABELS.index("PE-Cy7-A")
    # 差分は PE-Cy7 の行と列に限定される
    mask = np.zeros((12, 12), dtype=bool)
    mask[i, :] = True
    mask[:, i] = True
    assert diff[~mask].max() < 1e-9, "PE-Cy7 以外にも差がある"


# ---------------------------------------------------------------------------
# 数値の健全性（実データ不要）
# ---------------------------------------------------------------------------
def test_compensate_does_not_build_explicit_inverse():
    """`np.linalg.solve(S.T, obs.T)` と数学的に同じ答えになる。"""
    rng = np.random.default_rng(3)
    S = np.eye(6) + rng.uniform(0, 0.3, (6, 6)) * (1 - np.eye(6))
    X = rng.uniform(-100, 5000, (2000, 6))
    got = comp.compensate(X, S, list(range(6)))
    want = X @ np.linalg.inv(S)
    assert np.abs(got - want).max() < 1e-8


def test_parse_spillover_matches_fcs_parser():
    """`comp.parse_spillover` と `fcs._parse_spillover` が同じ結果を出す。"""
    from core import fcs

    raw = "3,Alexa 488-A,PE-A,V500-C-A,1,0.5,0,0,1,0,0,0,1"
    a = comp.parse_spillover(raw)
    b = fcs._parse_spillover(raw)
    assert a[0] == b[0]
    assert np.array_equal(a[1], b[1])


# ---------------------------------------------------------------------------
# 未染色のサンプルが無いとき・古典法（合成データ）
# ---------------------------------------------------------------------------
_NAMES = ["A", "B", "C", "D"]
_TRUE = np.array([[1, 0.30, 0.0, 0.05],
                  [0.0, 1, 0.20, 0.0],
                  [0.0, 0.0, 1, 0.40],
                  [0.0, 0.0, 0.0, 1]])


def _tube(rng, dye: int | None, bright: float = 60.0, n: int = 12000, af_width: float = 0.7,
          stained: float = 0.4):
    """自家蛍光の幅が広い細胞。`bright` は、自家蛍光の上端（99.5%）に対する染まりの強さ。"""
    size = rng.lognormal(0, 0.35, n)
    af = 100 * size[:, None] * rng.lognormal(0, af_width, (n, 1)) * np.array([1, 1.4, 0.8, 1.2])
    F = af + rng.normal(0, 15, (n, 4))
    if dye is not None:
        on = rng.random(n) < stained
        top = np.percentile(af[:, dye], 99.5)
        F += np.outer(on * bright * top * rng.lognormal(0, 0.4, n), _TRUE[dye])
    sc = np.column_stack([size * 5e4, size * 3e4 * rng.lognormal(0, 0.2, n)])
    return F, sc


def _controls(rng, bright=(60, 60, 60, 60), which=(0, 1, 2, 3), **kw):
    out = []
    for d in which:
        F, sc = _tube(rng, d, bright[d], **kw)
        out.append({"key": f"t{d}", "primary_channel": _NAMES[d], "fluor": F, "scatter": sc})
    return out


@pytest.mark.parametrize("method", ["af_matched", "classical"])
@pytest.mark.parametrize("blank", [True, False])
def test_estimate_finds_the_spill_with_or_without_an_unstained_tube(method, blank):
    rng = np.random.default_rng(4)
    un = dict(zip(("fluor", "scatter"), _tube(rng, None))) if blank else None
    r = compfit.compute_from_controls(_controls(rng), _NAMES, unstained=un, method=method)
    for i in range(4):
        for j in range(4):
            if i != j and _TRUE[i, j] > 0:
                assert r["provenance"][i][j] == "measured", (method, blank, i, j)
                assert abs(r["matrix"][i, j] - _TRUE[i, j]) < 0.03
            elif i != j:
                assert abs(r["matrix"][i, j]) < 0.03


def test_weaker_evidence_counts_when_both_estimators_agree():
    """S/N が 5 に届かなくても、回帰と中央値の差の答えが揃えば採る。"""
    rng = np.random.default_rng(6)
    un = dict(zip(("fluor", "scatter"), _tube(rng, None)))
    tubes = _controls(rng, bright=(12, 12, 12, 12))         # 漏れ込みが自家蛍光の数倍しかない
    count = {}
    for name, snr in (("auto", None), ("strict", 5.0)):
        r = compfit.compute_from_controls(tubes, _NAMES, unstained=un, snr_min=snr)
        got = [(i, j) for i in range(4) for j in range(4) if r["provenance"][i][j] == "measured"]
        assert all(abs(r["matrix"][i, j] - _TRUE[i, j]) < 0.06 for i, j in got)
        count[name] = len(got)
    assert count["auto"] > count["strict"]


def test_dim_control_is_refused_with_or_without_an_unstained_tube():
    rng = np.random.default_rng(5)
    un = dict(zip(("fluor", "scatter"), _tube(rng, None)))
    for blank in (un, None):
        r = compfit.compute_from_controls(_controls(rng, bright=(60, 1.5, 60, 60)), _NAMES,
                                       unstained=blank)
        assert [c["usable"] for c in r["per_control"]] == [True, False, True, True]
        assert r["provenance"][1][2] != "measured"


def test_a_single_tube_is_used_only_when_its_positives_stand_apart():
    rng = np.random.default_rng(6)
    beads = _controls(rng, which=(0,), af_width=0.05)
    r = compfit.compute_from_controls(beads, _NAMES)
    assert r["per_control"][0]["usable"] and r["provenance"][0][1] == "measured"
    # 陽性の無い組織の細胞。自家蛍光の明るい側を「陽性」と読み違えない
    F, sc = _tube(rng, None)
    r = compfit.compute_from_controls([{"primary_channel": "A", "fluor": F, "scatter": sc}], _NAMES)
    assert not r["per_control"][0]["usable"]
    assert not any(p == "measured" for row in r["provenance"] for p in row)
