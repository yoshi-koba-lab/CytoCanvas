"""ゲートの形を、細胞の集まり方から決める（core/autogate.py と /api/auto/*）。

正解の分かっている模擬データで、囲んだ細胞が合っているかを見る。
"""

from __future__ import annotations

import numpy as np
import pytest

from core import autogate as ag
from core import gatemask, transforms
from _synth import fcs_bytes

LOG = {"type": "log", "T": 262144, "M": 4.5}
LINEAR = {"type": "linear", "T": 262144}


def _raw(spec, shown):
    return np.asarray(transforms.build_transform(spec).inverse(np.asarray(shown, dtype=float)))


def _inside(x, y, spec, ring):
    """画面の軸の上で、``ring`` の中にある細胞（枠の外の細胞は、枠に並べて描かれている）。"""
    d = transforms.build_transform(spec)
    u, v = (np.clip(d.transform(a), 1e-9, 1 - 1e-9) for a in (x, y))
    return gatemask.polygon_mask(u, v, ring)


def _overlap(got, true):
    return 2 * np.count_nonzero(got & true) / (np.count_nonzero(got) + np.count_nonzero(true))


@pytest.mark.parametrize("n", [3_000, 30_000, 300_000])
def test_cluster_takes_the_population_that_was_pointed_at(n):
    rng = np.random.default_rng(n)
    which = rng.choice(3, n, p=[0.5, 0.3, 0.2])
    x, y = np.empty(n), np.empty(n)
    for k, (cx, cy, r) in enumerate(((0, 0, 0.0), (0.72, 0.45, 0.5), (0.5, 0.78, -0.4))):
        on = which == k
        if k == 0:                                         # 陰性: 0 のまわり（半分は軸の外）
            x[on], y[on] = rng.normal(20, 120, (2, on.sum()))
        else:
            u = rng.multivariate_normal([cx, cy], np.array([[1, r], [r, 1]]) * 0.05 ** 2, on.sum())
            x[on], y[on] = _raw(LOG, u).T
    sx, sy = (ag.Space.of(LOG, v, (0.0, 1.0)) for v in (x, y))
    for k, at in enumerate(((0.1, 0.1), (0.72, 0.45), (0.5, 0.78))):
        ring = ag.cluster(x, y, sx, sy, at)
        assert 3 <= len(ring) <= 24
        assert _overlap(_inside(x, y, LOG, ring), which == k) > 0.93


def test_islands_of_a_map_are_taken_whole():
    """UMAP の図: 濃いところと薄いところがある細長い島と、画面の 1% ほどしかない小さな島。"""
    rng = np.random.default_rng(3)
    along = np.concatenate([rng.normal(-6, 1.5, 1200), rng.uniform(-9, 9, 1500), rng.normal(6, 1, 700)])
    long = np.column_stack([30 + along, 60 + 0.8 * along + rng.normal(0, 0.8, along.size)])
    tiny = rng.normal([70, 30], 0.25, (130, 2))
    turn = rng.uniform(0, 2 * np.pi, 6000)
    round_ = [75, 80] + 9 * np.sqrt(rng.random(6000))[:, None] * np.column_stack([np.cos(turn), np.sin(turn)])
    pts = np.vstack([long, tiny, round_])
    spec, which = {"type": "linear", "T": 100.0}, np.repeat([0, 1, 2], [len(long), len(tiny), len(round_)])
    x, y = pts.T
    sx, sy = (ag.Space.of(spec, v, (-0.02, 1.02)) for v in (x, y))
    for k, at in enumerate(((0.24, 0.55), (0.7, 0.3), (0.75, 0.8))):
        ring = ag.cluster(x, y, sx, sy, at, island=True)
        assert _overlap(gatemask.polygon_mask(x / 100, y / 100, ring), which == k) > 0.98
    # ふつうの図の決まりでは、濃い山どうしを分ける
    part = ag.cluster(x, y, sx, sy, (0.24, 0.55))
    assert np.count_nonzero(gatemask.polygon_mask(x / 100, y / 100, part)) < 0.8 * len(long)


def test_nothing_is_drawn_where_there_are_no_cells():
    rng = np.random.default_rng(1)
    x, y = _raw(LOG, rng.normal([0.7, 0.7], 0.03, (5_000, 2))).T
    sx, sy = (ag.Space.of(LOG, v, (0.0, 1.0)) for v in (x, y))
    assert ag.cluster(x, y, sx, sy, (0.2, 0.2)) is None
    assert ag.interval(x, sx, 0.2) is None
    assert ag.cluster(x[:30], y[:30], sx, sy, (0.7, 0.7)) is None      # 少なすぎる


def test_piled_up_events_do_not_split_a_population():
    """上限に張り付いた細胞や、同じ値の細胞の列があっても、その隣の山の形は変わらない。"""
    rng = np.random.default_rng(2)
    n = 20_000
    x, y = rng.normal(120_000, 18_000, n), rng.normal(60_000, 9_000, n)
    x[:3_000] = 262_143.0                                  # 右の枠に並ぶ
    y[3_000:5_000] = 0.0                                   # 下の枠に並ぶ
    sx, sy = (ag.Space.of(LINEAR, v, (0.0, 1.02)) for v in (x, y))
    ring = ag.cluster(x, y, sx, sy, (120_000 / 262_144, 60_000 / 262_144))
    got = _inside(x, y, LINEAR, ring)
    assert _overlap(got, np.arange(n) >= 5_000) > 0.95


def test_interval_runs_from_valley_to_valley():
    rng = np.random.default_rng(3)
    n, positive = 40_000, 14_000
    u = np.r_[rng.normal(0.35, 0.05, n - positive), rng.normal(0.7, 0.05, positive)]
    x = _raw(LOG, u)
    s = ag.Space.of(LOG, x, (0.0, 1.0))
    low, high = ag.interval(x, s, 0.33), ag.interval(x, s, 0.75)
    assert 0.45 < low[1] < 0.6 and high[0] == pytest.approx(low[1], abs=0.01)      # 境目は同じ谷
    assert _overlap((u >= high[0]) & (u <= high[1]), u > 0.52) > 0.995             # 裾の先まで入る
    # いちばん明るい山は上の端まで開く。山が1つだけなら、開かない（陰性のコントロールで決めるとき）
    assert high[1] >= 1.0
    alone = _raw(LOG, rng.normal(0.4, 0.05, n))
    low, high = ag.interval(alone, ag.Space.of(LOG, alone, (0.0, 1.0)), 0.4)
    assert 0.1 < low < 0.25 and 0.55 < high < 0.7


def test_interval_takes_in_the_cells_lined_up_at_the_low_end():
    """対数の軸で、0 の近くの細胞だけが別の山に見えても、陰性の一部として端まで入れる。"""
    rng = np.random.default_rng(6)
    x = np.r_[rng.normal(0, 0.8, 5_000), _raw(LOG, rng.normal(0.25, 0.06, 12_000)), _raw(LOG, rng.normal(0.7, 0.05, 5_000))]
    a, b = ag.interval(x, ag.Space.of(LOG, x, (0.0, 1.0)), 0.25)
    assert a <= 0 and 0.4 < b < 0.6
    linear = np.abs(rng.normal([20_000, 90_000], [3_000, 9_000], (8_000, 2))).ravel()
    a, _ = ag.interval(linear, ag.Space.of(LINEAR, linear, (0.0, 1.0)), 90_000 / 262_144)
    assert a > 0.1


def test_interval_keeps_a_small_peak_whole_and_leaves_a_long_smear():
    rng = np.random.default_rng(4)
    n, positive = 20_000, 400
    u = np.r_[rng.normal(0.35, 0.05, n - positive), rng.normal(0.7, 0.05, positive)]
    a, b = ag.interval(_raw(LOG, u), ag.Space.of(LOG, _raw(LOG, u), (0.0, 1.0)), 0.7)
    assert _overlap((u >= a) & (u <= b), np.arange(n) >= n - positive) > 0.98
    # 谷の無いまま長く尾を引くところは、山に入れない
    u = np.r_[rng.normal(0.3, 0.04, 17_000), rng.uniform(0.35, 0.9, 3_000)]
    a, b = ag.interval(_raw(LOG, u), ag.Space.of(LOG, _raw(LOG, u), (0.0, 1.0)), 0.3)
    assert a < 0.2 and 0.38 < b < 0.55


@pytest.mark.parametrize("curve", [1.0, 0.65])
@pytest.mark.parametrize("feature", ["height", "width"])
def test_singlets_follow_the_pulse_shape(curve, feature):
    rng = np.random.default_rng(4)
    n, double = 30_000, 4_500
    single = np.exp(rng.normal(np.log(60_000), 0.35, n))
    height = 3.0 * single ** curve * (60_000 ** (1 - curve)) * 0.3
    area, height = single.copy(), height * np.exp(rng.normal(0, 0.04, n))
    area[:double] *= 2                                     # 2個ぶんの面積、1個ぶんの高さ
    y = height if feature == "height" else area / height * 20_000
    ok = area < 262_144
    area, y, one = area[ok], y[ok], (np.arange(n) >= double)[ok]
    sx, sy = (ag.Space.of(LINEAR, v, (0.0, 1.0)) for v in (area, y))
    got = _inside(area, y, LINEAR, ag.singlets(area, y, sx, sy, feature == "height"))
    assert got[one].mean() > 0.97
    assert got[~one].mean() < 0.05


def test_unsteady_time_is_found_and_steady_time_is_left_alone():
    rng = np.random.default_rng(5)
    n = 40_000
    t = np.sort(rng.uniform(0, 900, n))
    steady = [rng.normal(0.5, 0.1, n) for _ in range(8)]
    assert ag.unsteady(t, steady) == []

    moved = (t > 300) & (t < 380)
    signal = [v.copy() for v in steady]
    signal[3][moved] += 0.1
    [(a, b)] = ag.unsteady(t, signal)
    assert a == pytest.approx(300, abs=25) and b == pytest.approx(380, abs=25)

    # 詰まって止まり、また流れた
    stop = np.where(t > 500, t + 60, t)
    [(a, b)] = ag.unsteady(stop, steady)
    assert a < 510 and b > 555 and b - a < 100


def test_the_steady_part_may_be_the_shorter_one():
    rng = np.random.default_rng(6)
    n = 20_000
    t = np.sort(rng.uniform(0, 100, n))
    v = rng.normal(0.5, 0.1, (6, n)) + np.where(t < 60, 0.2 * np.sin(t / 5) - 0.35, 0.0)
    [(a, b)] = ag.unsteady(t, list(v))
    assert a < 5 and b == pytest.approx(60, abs=4)
    # ずっと動いているときは、決めない
    assert ag.unsteady(t, list(rng.normal(0.5, 0.1, (6, n)) + 0.03 * t)) is None


@pytest.mark.parametrize("by", [0.0, 0.05, -0.07])
def test_drift_is_measured_even_when_the_frequencies_differ(by):
    rng = np.random.default_rng(7)

    def sample(n, positive, shift):
        on = rng.random(n) < positive
        return _raw(LOG, np.where(on, rng.normal(0.72, 0.05, n), rng.normal(0.42, 0.05, n)) + shift)

    here, there = sample(20_000, 0.4, 0.0), sample(8_000, 0.15, by)
    s = ag.Space.of(LOG, here, (0.0, 1.0))
    got = ag.drift([s.place(here)], [s.place(there)], [s], [(s.spot(0.25), s.spot(0.9))])
    if by == 0:
        assert got is None
    else:
        assert float(s.screen(np.array([s.spot(0.57) + got[0]]))[0]) - 0.57 == pytest.approx(by, abs=0.015)


def test_a_sample_without_the_population_is_not_moved():
    """陽性の集団が無いサンプルを、似ている方へ無理に引っぱらない。"""
    rng = np.random.default_rng(8)
    n = 12_000
    here = _raw(LOG, np.r_[rng.normal(0.35, 0.09, n // 2), rng.normal(0.6, 0.09, n // 2)])
    there = rng.normal(0, 150, n)                          # 陰性だけ
    s = ag.Space.of(LOG, here, (0.0, 1.0))
    box = [(s.spot(0.25), s.spot(0.9))]
    assert ag.drift([s.place(here)], [s.place(there)], [s], box) is None


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------
def _tube(seed, shift=0.0, clog=False, n=12_000):
    rng = np.random.default_rng(seed)
    single = np.exp(rng.normal(np.log(60_000), 0.25, n))
    double = rng.random(n) < 0.1
    fsc = np.where(double, 2 * single, single)
    height = 0.7 * single * np.exp(rng.normal(0, 0.03, n))
    on = rng.random(n) < 0.35
    pe = _raw(LOG, np.where(on, rng.normal(0.72, 0.04, n), rng.normal(0.4, 0.05, n)) + shift)
    apc = _raw(LOG, np.where(on, rng.normal(0.65, 0.04, n), rng.normal(0.4, 0.05, n)))
    time = np.sort(rng.uniform(0, 600, n))
    if clog:
        apc = np.where((time > 200) & (time < 260), apc * 4, apc)
    return {"FSC-A": fsc, "FSC-H": height, "SSC-A": rng.normal(50_000, 9_000, n),
            "PE-A": pe, "APC-A": apc, "Time": time}


@pytest.fixture
def tubes(api_client, tmp_path):
    api_client.post("/api/session/reset?close_samples=true")
    paths = []
    for name, made in (("a", _tube(1)), ("b", _tube(2, shift=0.06)), ("c", _tube(3, clog=True))):
        p = tmp_path / f"{name}.fcs"
        p.write_bytes(fcs_bytes(made))
        paths.append(str(p))
    got = api_client.post("/api/session/open", json={"paths": paths}).json()
    api_client.put("/api/session/client", json={
        "displays": {"PE-A": LOG, "APC-A": LOG, "FSC-A": LINEAR, "FSC-H": LINEAR}})
    return [s["sample_id"] for s in got["samples"]]


def test_the_kind_follows_the_axes(api_client, tubes):
    a, *_ = tubes

    def at(x, y, point):
        return api_client.post("/api/auto/gate", json={
            "sample_id": a, "x": {"channel": x, "range": [0, 1], "range_space": "display"},
            "y": y and {"channel": y, "range": [0, 1], "range_space": "display"}, "at": point}).json()

    assert at("PE-A", "APC-A", [0.72, 0.65])["kind"] == "polygon"
    assert at("PE-A", "APC-A", [0.95, 0.05])["kind"] == "none"
    assert at("PE-A", None, [0.72])["kind"] == "range"
    band, turned = at("FSC-A", "FSC-H", [0.3, 0.2]), at("FSC-H", "FSC-A", [0.2, 0.3])
    assert band["kind"] == turned["kind"] == "singlets"
    assert np.allclose(np.asarray(band["points"]), np.asarray(turned["points"])[:, ::-1])


def test_a_plot_of_several_samples_counts_all_their_cells(api_client, tubes):
    a, b, _ = tubes

    def ring(**more):
        return np.asarray(api_client.post("/api/auto/gate", json={
            "sample_id": a, "x": {"channel": "PE-A", "range": [0, 1], "range_space": "display"},
            "y": {"channel": "APC-A", "range": [0, 1], "range_space": "display"},
            "at": [0.72, 0.65], **more}).json()["points"])

    alone, both = ring(), ring(pool=[a, b])
    assert np.array_equal(alone, ring(pool=[a]))
    assert np.ptp(both, axis=0).max() > np.ptp(alone, axis=0).max() + 0.02   # b の集団はずれている


def test_steady_time_differs_per_sample(api_client, tubes):
    a, b, c = tubes
    got = api_client.post("/api/auto/gate", json={
        "sample_id": a, "x": {"channel": "Time"}, "y": {"channel": "PE-A"}, "at": [0.5, 0.5]}).json()
    assert got["kind"] == "steady" and got["unsure"] == []
    assert list(got["shapes"]) == [c]                      # 乱れの無いサンプルは、共通の形のまま
    assert got["shapes"][c]["open"] == ["x-", "x+"]
    [(lo, hi)] = got["shapes"][c]["holes"]
    assert lo == pytest.approx(200, abs=20) and hi == pytest.approx(260, abs=20)

    # そのままゲートにすると、乱れた時間の細胞だけが除かれる
    made = api_client.post("/api/gates", json={"gate": {
        "name": "安定", "type": "range", "channels": ["Time"], "open": ["x-", "x+"],
        "lo": got["range"][0], "hi": got["range"][1], "variants": got["shapes"]}}).json()
    gid = made["gate"]["id"]
    n = {s: api_client.post("/api/gates/recompute", json={"sample_ids": [s]}).json()["counts"][s][gid]["pct_total"]
         for s in (a, b, c)}
    assert n[a] == n[b] == 100
    assert 85 < n[c] < 92


def test_a_disturbed_start_shortens_the_range(api_client, tmp_path):
    api_client.post("/api/session/reset?close_samples=true")
    made = _tube(4)
    made["APC-A"] = np.where(made["Time"] < 90, made["APC-A"] * 4, made["APC-A"])
    (tmp_path / "d.fcs").write_bytes(fcs_bytes(made))
    [s] = api_client.post("/api/session/open", json={"paths": [str(tmp_path / "d.fcs")]}).json()["samples"]
    got = api_client.post("/api/auto/gate", json={
        "sample_id": s["sample_id"], "x": {"channel": "Time"}, "at": [0.5]}).json()
    shape = got["shapes"][s["sample_id"]]
    assert shape["lo"] == pytest.approx(90, abs=20)
    assert shape["open"] == ["x+"] and shape["holes"] == []


def test_threshold_from_a_control(api_client, tubes):
    a, *_ = tubes
    got = api_client.post("/api/auto/threshold", json={
        "sample_id": a, "channels": ["PE-A", "APC-A"], "percent": 2}).json()
    made = api_client.post("/api/gates", json={"gate": {
        "name": "g", "type": "range", "channels": ["PE-A"], "lo": got["values"]["PE-A"], "hi": 262144}}).json()
    counts = api_client.post("/api/gates/recompute", json={"sample_ids": [a]}).json()["counts"][a]
    assert counts[made["gate"]["id"]]["pct_total"] == pytest.approx(2, abs=0.1)


def test_align_moves_only_what_has_moved(api_client, tubes):
    a, b, c = tubes
    lo, hi = (float(v) for v in _raw(LOG, [0.57, 0.9]))
    gid = api_client.post("/api/gates", json={"gate": {
        "name": "g", "type": "range", "channels": ["PE-A"], "lo": lo, "hi": hi, "open": ["x+"]}}
    ).json()["gate"]["id"]
    got = api_client.post("/api/auto/align", json={"gate_id": gid, "sample_id": a}).json()
    assert got["looked"] == [b, c] and list(got["shapes"]) == [b]
    shape = got["shapes"][b]
    d = transforms.build_transform(LOG)
    assert float(d.transform(np.array([shape["lo"]]))[0]) == pytest.approx(0.63, abs=0.015)
    assert shape["hi"] == hi and shape["open"] == ["x+"]   # 枠まで引いた側は動かさない
    # まとめて描いた図の上の形なら、まとめた全体が見本。どのサンプルも合わせる
    got = api_client.post("/api/auto/align", json={"gate_id": gid, "sample_id": a, "pool": [a, b, c]}).json()
    assert got["looked"] == [a, b, c] and b in got["shapes"]
    moved = {s: float(d.transform(np.array([v["lo"]]))[0]) for s, v in got["shapes"].items()}
    assert moved[b] - moved.get(a, 0.57) == pytest.approx(0.06, abs=0.02)


@pytest.mark.parametrize("shape", [
    {"type": "rect", "xmin": 6_000, "xmax": 90_000, "ymin": 3_000, "ymax": 60_000},
    {"type": "rect", "vertices": [[6_000, 3_000], [90_000, 3_000], [90_000, 60_000], [6_000, 60_000]]},
    {"type": "polygon", "vertices": [[6_000, 3_000], [90_000, 3_000], [90_000, 60_000], [6_000, 60_000]]},
    {"type": "ellipse", "cx": 24_000, "cy": 13_000, "rx": 15_000, "ry": 9_000, "angle": 0.0},
    {"type": "quadrant", "xsplit": 5_000, "ysplit": 4_000, "quadrant": "Q2"},
])
def test_align_keeps_the_kind_of_shape(api_client, tubes, shape):
    a, b, _ = tubes
    gid = api_client.post("/api/gates", json={"gate": {
        "name": "g", "channels": ["PE-A", "APC-A"], **shape}}).json()["gate"]["id"]
    got = api_client.post("/api/auto/align", json={"gate_id": gid, "sample_id": a}).json()["shapes"]
    assert list(got) == [b]
    res = api_client.put(f"/api/gates/{gid}", json={"gate": {
        "id": gid, "name": "g", "channels": ["PE-A", "APC-A"], **shape, "variants": got}})
    assert res.status_code == 200
    pct = {s: api_client.post("/api/gates/recompute", json={"sample_ids": [s]}).json()["counts"][s][gid]["pct_total"]
           for s in (a, b)}
    assert pct[b] == pytest.approx(pct[a], abs=2.5)
