"""細胞周期と、分裂した回数の当てはめ（core/fits.py）。答えの分かっている合成データで確かめる。"""

from __future__ import annotations

import numpy as np
import pytest

from core import fits


def dna(seed: int, n: int, g1: float, s: float, g2m: float, cv: float = 0.04) -> np.ndarray:
    """G1 が 50,000、G2/M がその 1.95 倍。S は、その間に一様。"""
    rng = np.random.default_rng(seed)
    phase = rng.choice(3, n, p=[g1, s, g2m])
    amount = np.where(phase == 0, 1.0, np.where(phase == 2, 1.95, 1 + 0.95 * rng.random(n)))
    return 50_000 * amount * (1 + cv * rng.standard_normal(n))


def dye(seed: int, n: int, shares: list[float], top: float = 50_000, own: float = 100) -> np.ndarray:
    """i 回分裂した細胞の明るさは top / 2^i + own。"""
    rng = np.random.default_rng(seed)
    times = rng.choice(len(shares), n, p=shares)
    return (top / 2.0**times + own) * 2 ** (0.2 * rng.standard_normal(n))


def share(fit: fits.Fit, name: str) -> float:
    return 100 * fit.parts[name] / fit.n


def test_indices_match_the_worked_example_of_flowjo():
    got = fits.indices(np.array([15888, 32922, 13647, 897]))
    assert got["divided"] == pytest.approx(55.7, abs=0.05)
    assert got["division_index"] == pytest.approx(0.66, abs=0.005)
    assert got["proliferation_index"] == pytest.approx(1.18, abs=0.005)
    assert got["expansion_index"] == pytest.approx(1.77, abs=0.005)
    assert got["replication_index"] == pytest.approx(2.375, abs=0.001)


def test_indices_without_any_divided_cell():
    got = fits.indices(np.array([500, 0, 0]))
    assert (got["divided"], got["division_index"], got["expansion_index"]) == (0, 0, 1)
    assert got["proliferation_index"] is None and got["replication_index"] is None
    # ほとんど分裂していなければ、分裂した細胞だけの指標は出さない
    for cells, ok in (([12_000, 3, 0, 2], False), ([12_000, 70], True), ([100, 19], False), ([100, 20], True)):
        got = fits.indices(np.array(cells))
        assert (got["proliferation_index"] is not None) == ok == (got["replication_index"] is not None)
        assert got["division_index"] > 0


@pytest.mark.parametrize("truth", [(0.60, 0.25, 0.15), (0.85, 0.10, 0.05), (0.35, 0.45, 0.20)])
def test_cell_cycle(truth):
    """S の両端は G1・G2/M と見分けが付かないので、1回ごとの S % は SD 1 ほどばらつく。平均は偏らない。"""
    got = [fits.cell_cycle(dna(seed, 20_000, *truth)) for seed in range(8)]
    for fit in got:
        assert fit.at == pytest.approx(50_000, rel=0.01)
        assert fit.values["cv"] == pytest.approx(4, abs=0.4)
        assert fit.values["ratio"] == pytest.approx(1.95, abs=0.03)
    for name, p in zip(("g1", "s", "g2m"), truth):
        off = np.array([share(fit, name) for fit in got]) - 100 * p
        assert abs(off.mean()) < 1 and abs(off).max() < 4


def test_cell_cycle_counts_every_cell_of_the_population():
    x = np.concatenate([dna(2, 5_000, 0.6, 0.25, 0.15), np.full(300, 15_000.0), np.full(200, 200_000.0)])
    fit = fits.cell_cycle(x)
    assert fit.n == x.size == pytest.approx(sum(fit.parts.values()))
    assert fit.parts["under"] == pytest.approx(300, abs=20)   # sub-G1
    assert fit.parts["over"] == pytest.approx(200, abs=20)
    assert sum(fit.values[k] for k in fit.parts) == pytest.approx(100)


def test_g1_can_be_told_when_almost_all_cells_are_in_g2():
    fit = fits.cell_cycle(dna(3, 2_000, 0.05, 0.05, 0.90), at=50_000)
    assert fit.at == pytest.approx(50_000, rel=0.03)
    assert share(fit, "g2m") == pytest.approx(90, abs=4)


def test_the_curves_add_up_to_the_cells():
    x = dna(4, 10_000, 0.6, 0.25, 0.15)
    edges = np.linspace(30_000, 130_000, 201)
    curves = {k: np.diff(v) for k, v in fits.cell_cycle(x).below(edges).items()}
    assert set(curves) == {"g1", "s", "g2m"} and all((v >= -1e-9).all() for v in curves.values())
    model, counts = sum(curves.values()), np.histogram(x, edges)[0]
    assert model.sum() == pytest.approx(counts.sum(), rel=0.02)
    off = (model - counts) / np.sqrt(np.maximum(model, 1))
    assert np.sqrt(np.mean(off[model > 5] ** 2)) < 1.3        # 数のばらつきと同じ程度のずれ


def test_divisions():
    truth = [0.2, 0.3, 0.3, 0.2]
    fit = fits.divisions(dye(5, 20_000, truth))
    assert fit.at == pytest.approx(50_100, rel=0.03)
    for i, p in enumerate(truth):
        assert share(fit, str(i)) == pytest.approx(100 * p, abs=2)
    want = fits.indices(20_000 * np.array(truth))
    for name in ("division_index", "proliferation_index", "expansion_index", "replication_index"):
        assert fit.values[name] == pytest.approx(want[name], abs=0.07)
    assert sum(fit.parts.values()) == pytest.approx(fit.n)


def test_undivided_cells_can_be_told_when_none_are_left():
    x = dye(6, 20_000, [0, 0.3, 0.4, 0.3])
    told = fits.divisions(x, at=50_100)
    assert share(told, "0") < 1.5
    assert share(told, "1") == pytest.approx(30, abs=2)
    # 残っていないことは、データだけからは分からない（いちばん明るい山を 0 回と数える）
    assert share(fits.divisions(x), "0") == pytest.approx(30, abs=2)


@pytest.mark.parametrize("fit", [fits.cell_cycle, fits.divisions])
def test_too_few_cells(fit):
    with pytest.raises(fits.FitError, match="細胞が少なすぎます"):
        fit(np.full(99, 50_000.0))
    with pytest.raises(fits.FitError, match="細胞が少なすぎます"):
        fit(np.concatenate([np.full(50, 50_000.0), np.full(500, -10.0), np.full(500, np.nan)]))


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------
@pytest.fixture
def opened(api_client, tmp_path):
    """チューブ名 → サンプル ID。Mix と G2（ほとんどが G2/M）は DNA を、Other は別のチャネルを持つ。"""
    from _synth import fcs_bytes

    api_client.post("/api/session/reset?close_samples=true")
    tubes = {"Mix": dna(7, 8_000, 0.6, 0.25, 0.15), "G2": dna(8, 400, 0.05, 0.05, 0.90)}
    dyes = {"Mix": dye(9, 8_000, [0.2, 0.3, 0.3, 0.2]), "G2": dye(10, 400, [0, 0.5, 0.5])}
    for name, x in tubes.items():
        size = np.linspace(0, 1, x.size)
        (tmp_path / f"{name}.fcs").write_bytes(fcs_bytes({"FSC-A": size * 1e5, "PI-A": x, "CFSE-A": dyes[name]}))
    (tmp_path / "Other.fcs").write_bytes(fcs_bytes({"FSC-A": size * 1e5, "PE-A": dyes["G2"]}))
    ids = {}
    for name in ("Mix", "G2", "Other"):
        r = api_client.post("/api/session/open", json={"paths": [str(tmp_path / f"{name}.fcs")], "remember": False})
        ids[name] = r.json()["opened"][0]
    return ids


def hist(client, sid: str, channel: str, model: dict | None, **more) -> dict:
    r = client.post("/api/plot/histogram", json={"sample_id": sid, "channel": channel, "model": model, **more})
    assert r.status_code == 200, r.text
    return r.json()


def test_the_histogram_brings_the_model_in_its_own_bins(api_client, opened):
    linear = {"display": {"type": "linear", "T": 262144}, "range": [0, 0.6], "range_space": "display"}
    got = hist(api_client, opened["Mix"], "PI-A", {"kind": "cycle"}, **linear)
    fit = got["fit"]
    assert [p["id"] for p in fit["parts"]] == ["g1", "s", "g2m"] and fit["n"] == 8_000
    assert {len(p["counts"]) for p in fit["parts"]} == {got["bins"]}
    model = np.sum([p["counts"] for p in fit["parts"]], axis=0)
    assert np.abs(model - got["counts"]).sum() < 0.15 * 8_000
    assert np.argmax(fit["parts"][0]["counts"]) == pytest.approx(fit["at"] / 262144 / 0.6 * 256, abs=2)
    # 軸の目盛や範囲を変えても、答えは変わらない
    other = hist(api_client, opened["Mix"], "PI-A", {"kind": "cycle"}, bins=64)["fit"]
    assert other["values"] == fit["values"] and other["at"] == fit["at"]
    assert "fit" not in hist(api_client, opened["Mix"], "PI-A", None)


def test_the_position_can_come_from_another_sample(api_client, opened):
    at = hist(api_client, opened["Mix"], "PI-A", {"kind": "cycle"})["fit"]["at"]
    fit = hist(api_client, opened["G2"], "PI-A", {"kind": "cycle", "like": opened["Mix"]})["fit"]
    assert fit["at"] == pytest.approx(at, rel=0.05) and fit["values"]["g2m"] == pytest.approx(90, abs=6)
    fit = hist(api_client, opened["G2"], "CFSE-A", {"kind": "cfse", "like": opened["Mix"]})["fit"]
    assert fit["values"]["0"] < 3 and fit["values"]["1"] == pytest.approx(50, abs=8)
    assert fit["values"]["8"] == 0                             # モデルに無い世代も、0 と分かる
    # 手で決めた位置があれば、そちら
    fit = hist(api_client, opened["G2"], "CFSE-A", {"kind": "cfse", "like": opened["Mix"], "at": 25_100})["fit"]
    assert fit["values"]["0"] == pytest.approx(50, abs=8)


def test_the_population_and_the_pool_are_followed(api_client, opened):
    gate = {"id": "Half", "parent": None, "name": "Half", "type": "range", "space": "analysis",
            "channels": ["FSC-A"], "lo": -1, "hi": 5e4}
    assert api_client.post("/api/gates", json={"gate": gate}).status_code == 200
    half = hist(api_client, opened["Mix"], "PI-A", {"kind": "cycle"}, gate_id="Half")["fit"]
    assert half["n"] == 4_000
    both = hist(api_client, opened["Mix"], "PI-A", {"kind": "cycle"}, pool=[opened["Mix"], opened["G2"]])["fit"]
    assert both["n"] == 8_400


def test_the_reason_is_told_when_it_cannot_be_fitted(api_client, opened):
    mix, other = opened["Mix"], opened["Other"]
    narrow = {"id": "Few", "parent": None, "name": "Few", "type": "range", "space": "analysis",
              "channels": ["FSC-A"], "lo": -1, "hi": 500}
    assert api_client.post("/api/gates", json={"gate": narrow}).status_code == 200
    got = hist(api_client, mix, "PI-A", {"kind": "cycle"}, gate_id="Few")
    assert got["fit"] == {"kind": "cycle", "problem": "細胞が少なすぎます（100 個から）"}
    assert sum(got["counts"]) == got["n_events"] > 0           # ヒストグラムは、そのまま描ける
    for like, why in ((other, "PI-A"), ("closed", "開かれていません")):
        assert why in hist(api_client, mix, "PI-A", {"kind": "cycle", "like": like})["fit"]["problem"]
    for bad in ({"kind": "other"}, {"kind": "cycle", "at": 0}, {"kind": "cycle", "at": -5}):
        r = api_client.post("/api/plot/histogram", json={"sample_id": mix, "channel": "PI-A", "model": bad})
        assert r.status_code == 422


def test_the_table_gets_the_same_values_as_the_plot(api_client, opened):
    from api.guard import READ_ONLY

    ask = {"sample_ids": list(opened.values()), "channel": "PI-A", "model": {"kind": "cycle", "like": opened["Mix"]}}
    r = api_client.post("/api/stats/fits", json=ask)
    assert r.status_code == 200, r.text
    rows = {row["sample_id"]: row for row in r.json()["rows"]}
    for name in ("Mix", "G2"):
        assert rows[opened[name]]["values"] == hist(api_client, opened[name], "PI-A", ask["model"])["fit"]["values"]
    assert rows[opened["Other"]]["values"] is None and "PI-A" in rows[opened["Other"]]["problem"]
    assert api_client.post("/api/stats/fits", json={**ask, "sample_ids": ["nobody"]}).status_code == 404
    assert api_client.post("/api/stats/fits", json={**ask, "gate_id": "nothing"}).status_code == 404
    assert READ_ONLY.match("/api/stats/fits")
