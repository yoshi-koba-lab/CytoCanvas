"""POST /api/comp/drag-source — ★ドラッグ補正のプレビュー元データ。

ドラッグ中はサーバに行かないので、返した値だけでブラウザが
「行列を書き換えて `TRUE = OBS @ inv(S)` を計算し直した結果」を
再現できなければならない。ここで固定するのはその**厳密さ**:

  k          = δ / (1 + δ · inv(S)[b,a])
  TRUE'[:,b] = TRUE[:,b] - k · inv(S)[b,b] · TRUE[:,a]
  TRUE'[:,a] = TRUE[:,a] · (1 - k · inv(S)[b,a])

このテストは実際に PUT /api/comp で行列を差し替え、サーバが返す
新しい値と上の式を突き合わせる（フロントの render/compPreview.ts が
同じ式を使っている）。

過去の不具合の再発防止
  * 蛍光×蛍光でない組み合わせ（散乱）を黙って受けない
  * comp_key='raw' でも「これから作る単位行列」の順を返す（詰まらせない）
  * プレビューの間引きは**プレビューだけ**。n_total は必ず本当の件数を返す
"""

from __future__ import annotations

import base64
import zlib

import numpy as np
import pytest

pytestmark = [pytest.mark.realdata]

DISK_FCS = ["All.fcs", "CD45PerCP-Cy5_5.fcs", "CD19A488.fcs"]

#: 実測値が入るペア（PerCP-Cy5.5 → BV711 = 2.86）。
X_CH = "PerCP-Cy5.5-A"
Y_CH = "BV711-A"


def _ok(resp, where: str = ""):
    assert resp.status_code == 200, f"{where}: {resp.status_code} {resp.text[:400]}"
    return resp


def _err(resp) -> dict:
    """API のエラー本体（api/main.py は {"error": {...}} で返す）。"""
    body = resp.json()
    return body.get("error") or body.get("detail")


def _f32(b64: str) -> np.ndarray:
    return np.frombuffer(zlib.decompress(base64.b64decode(b64)), dtype="<f4")


@pytest.fixture(scope="module")
def drag_session(api_client, data_dir):
    """実データ3本だけ開いたセッション（★読み取り専用）。"""
    paths = [str(data_dir / n) for n in DISK_FCS]
    ids = {p: n[:-4] for p, n in zip(paths, DISK_FCS)}
    _ok(api_client.post("/api/session/open",
                        json={"paths": paths, "sample_ids": ids}), "session/open")
    # 無補正から始める
    _ok(api_client.put("/api/comp", json={"source": "none"}), "comp reset")
    yield
    _ok(api_client.put("/api/comp", json={"source": "none"}), "comp reset")


def _drag(api_client, **kw):
    body = {"sample_id": "CD45PerCP-Cy5_5", "x_channel": X_CH, "y_channel": Y_CH}
    body.update(kw)
    return api_client.post("/api/comp/drag-source", json=body)


# ---------------------------------------------------------------------------
# 形と中身
# ---------------------------------------------------------------------------
def test_drag_source_returns_two_columns(api_client, drag_session):
    d = _ok(_drag(api_client), "drag-source").json()
    assert d["comp_key"] == "raw"
    assert d["x_channel"] == X_CH and d["y_channel"] == Y_CH
    assert d["n_total"] == 10_000
    assert d["n"] == 10_000
    assert d["subsampled"] is False

    x = _f32(d["x"])
    y = _f32(d["y"])
    assert x.shape == (10_000,) and y.shape == (10_000,)

    # comp_key='raw' なら analysis space = 生データ
    raw = _ok(api_client.get("/api/session/samples/CD45PerCP-Cy5_5")).json()
    assert raw["n_events"] == 10_000


def test_raw_gives_identity_and_neutral_coefficients(api_client, drag_session):
    """無補正のときは S=I。k=δ で素の `y - δ·x` になる。"""
    d = _ok(_drag(api_client)).json()
    S = np.asarray(d["matrix"], dtype=float)
    assert S.shape[0] == S.shape[1] == len(d["channels"])
    assert np.allclose(S, np.eye(S.shape[0]))
    assert d["s_xy"] == 0.0
    assert d["sinv_yy"] == pytest.approx(1.0)
    assert d["sinv_yx"] == pytest.approx(0.0)
    # ★逆方向（左上でドラッグ＝横方向）も同じく中立
    assert d["s_yx"] == 0.0
    assert d["sinv_xx"] == pytest.approx(1.0)
    assert d["sinv_xy"] == pytest.approx(0.0)
    # 単位行列のチャネル順は「全サンプル共通の蛍光ch」
    assert X_CH in d["channels"] and Y_CH in d["channels"]
    assert d["channels"][d["x_index"]] == X_CH
    assert d["channels"][d["y_index"]] == Y_CH
    assert "FSC-A" not in d["channels"]


def test_values_match_plot_axis_columns(api_client, drag_session):
    """返す値は analysis space（プロットが描いているのと同じ列）。"""
    d = _ok(_drag(api_client)).json()
    x = _f32(d["x"])
    # /api/export/csv で同じ列を出して突き合わせる（space="analysis" が既定）
    # ★max_events は付けない（付けると store.subsample が走って取得順が崩れる）。
    r = _ok(api_client.post("/api/export/csv", json={
        "sample_id": "CD45PerCP-Cy5_5",
        "channels": [X_CH],
        "space": "analysis",
    }), "export/csv")
    rows = [ln for ln in r.text.splitlines() if ln.strip()]
    vals = np.asarray([float(ln.split(",")[0]) for ln in rows[1:]])
    assert vals.shape == (10_000,)
    assert np.allclose(x, vals, rtol=1e-5, atol=1e-3)


# ---------------------------------------------------------------------------
# ★シアーの厳密さ（フロントの式がここと一致する）
# ---------------------------------------------------------------------------
def test_shear_reproduces_recomputed_compensation(api_client, drag_session, S_file):
    """S[a,b] を動かした結果が、返した2値 + 2係数だけで厳密に再現できる。"""
    from conftest import FLUOR_LABELS

    # 土台にファイル行列を適用しておく（S != I の状態で確かめる）
    _ok(api_client.put("/api/comp", json={
        "channels": list(FLUOR_LABELS),
        "matrix": np.asarray(S_file, dtype=float).tolist(),
        "source": "file_spillover",
        "notes": "drag test base",
    }), "put file matrix")

    d = _ok(_drag(api_client)).json()
    names = d["channels"]
    a, b = d["x_index"], d["y_index"]
    x0 = _f32(d["x"]).astype(np.float64)
    y0 = _f32(d["y"]).astype(np.float64)
    S = np.asarray(d["matrix"], dtype=float)

    for delta in (-0.2, 0.35, 1.4):
        k = delta / (1.0 + delta * d["sinv_yx"])
        pred_x = x0 * (1.0 - k * d["sinv_yx"])
        pred_y = y0 - k * d["sinv_yy"] * x0

        S2 = S.copy()
        S2[a, b] += delta
        _ok(api_client.put("/api/comp", json={
            "channels": names,
            "matrix": S2.tolist(),
            "source": "manual",
            "notes": f"drag test delta={delta}",
        }), f"put delta={delta}")

        d2 = _ok(_drag(api_client)).json()
        got_x = _f32(d2["x"]).astype(np.float64)
        got_y = _f32(d2["y"]).astype(np.float64)
        assert d2["s_xy"] == pytest.approx(S[a, b] + delta, rel=1e-9)

        # float32 で運んでいるので相対 1e-4 で比べる
        scale_y = np.maximum(np.abs(got_y), 1.0)
        assert np.max(np.abs(pred_y - got_y) / scale_y) < 1e-4
        scale_x = np.maximum(np.abs(got_x), 1.0)
        assert np.max(np.abs(pred_x - got_x) / scale_x) < 1e-4

        # 元の行列に戻す（次の δ も同じ土台から測る）
        _ok(api_client.put("/api/comp", json={
            "channels": names, "matrix": S.tolist(),
            "source": "file_spillover", "notes": "drag test base"}))

    _ok(api_client.put("/api/comp", json={"source": "none"}))


def test_reverse_shear_reproduces_recomputed_compensation(
    api_client, drag_session, S_file
):
    """★逆方向（左上を横ドラッグ）。S[b,a] を動かした結果も、返した2値 +
    2係数（sinv_xx / sinv_xy）だけで厳密に再現できる ― X と Y を入れ替えた
    だけの同じ Sherman–Morrison。"""
    from conftest import FLUOR_LABELS

    _ok(api_client.put("/api/comp", json={
        "channels": list(FLUOR_LABELS),
        "matrix": np.asarray(S_file, dtype=float).tolist(),
        "source": "file_spillover",
        "notes": "drag test base (reverse)",
    }), "put file matrix")

    d = _ok(_drag(api_client)).json()
    names = d["channels"]
    a, b = d["x_index"], d["y_index"]
    x0 = _f32(d["x"]).astype(np.float64)
    y0 = _f32(d["y"]).astype(np.float64)
    S = np.asarray(d["matrix"], dtype=float)
    assert d["s_yx"] == pytest.approx(S[b, a], rel=1e-9)

    # ★減らす側は「いまの係数の9割を引く」。決め打ちの -0.2 だと、係数がそれより
    #   小さいファイルで負になり、アプリが（正しく）断る。
    assert S[b, a] > 0
    try:
        for delta in (-0.9 * float(S[b, a]), 0.35, 1.4):
            k = delta / (1.0 + delta * d["sinv_xy"])
            pred_y = y0 * (1.0 - k * d["sinv_xy"])
            pred_x = x0 - k * d["sinv_xx"] * y0

            S2 = S.copy()
            S2[b, a] += delta
            _ok(api_client.put("/api/comp", json={
                "channels": names,
                "matrix": S2.tolist(),
                "source": "manual",
                "notes": f"drag test reverse delta={delta}",
            }), f"put reverse delta={delta}")

            d2 = _ok(_drag(api_client)).json()
            got_x = _f32(d2["x"]).astype(np.float64)
            got_y = _f32(d2["y"]).astype(np.float64)
            assert d2["s_yx"] == pytest.approx(S[b, a] + delta, rel=1e-9)

            # ★誤差は「引き算に入る値の大きさ」で割る。x0, y0 は float32 で届くので、
            #   大きい値どうしの差がたまたま 0 付近になる点では、結果の大きさで
            #   割った誤差がいくらでも大きく見える。
            one = np.ones_like(x0)
            scale_y = np.maximum.reduce([np.abs(got_y), np.abs(y0), one])
            assert np.max(np.abs(pred_y - got_y) / scale_y) < 1e-6
            scale_x = np.maximum.reduce([np.abs(got_x), np.abs(x0),
                                         np.abs(k * d["sinv_xx"] * y0), one])
            assert np.max(np.abs(pred_x - got_x) / scale_x) < 1e-6

            _ok(api_client.put("/api/comp", json={
                "channels": names, "matrix": S.tolist(),
                "source": "file_spillover", "notes": "drag test base (reverse)"}))
    finally:
        # ★途中で落ちても補正を残さない（後ろのテストが巻き添えで落ちる）
        _ok(api_client.put("/api/comp", json={"source": "none"}))


def test_positive_population_lies_down_when_coefficient_grows(api_client, drag_session):
    """★体感の確認: 係数を増やすと陽性集団（X 上位25%）の Y 中央値が下がり、
    陰性集団（X 下位25%）はほとんど動かない = 「集団が寝る」。"""
    d = _ok(_drag(api_client)).json()
    x0 = _f32(d["x"]).astype(np.float64)
    y0 = _f32(d["y"]).astype(np.float64)
    order = np.argsort(x0)
    k_tail = len(x0) // 4
    neg = order[:k_tail]
    pos = order[-k_tail:]

    neg0 = float(np.median(y0[neg]))
    pos0 = float(np.median(y0[pos]))

    # δ = 実測の 2.86。raw なので k = δ
    k = 2.8612
    y1 = y0 - k * d["sinv_yy"] * x0
    neg1 = float(np.median(y1[neg]))
    pos1 = float(np.median(y1[pos]))

    assert pos1 < pos0                      # 陽性が下がる
    assert abs(pos1 - pos0) > abs(neg1 - neg0) * 10   # 陰性はほとんど動かない
    # 補正前は陽性が陰性よりずっと高い（漏れ込みが乗っている）
    assert pos0 - neg0 > 1000


# ---------------------------------------------------------------------------
# 間引き / ゲート / 400
# ---------------------------------------------------------------------------
def test_subsampling_reports_the_true_total(api_client, drag_session):
    d = _ok(_drag(api_client, max_events=2000)).json()
    assert d["subsampled"] is True
    assert d["n"] == 2000
    assert d["n_total"] == 10_000          # ★本当の件数は隠さない
    assert _f32(d["x"]).shape == (2000,)
    assert any(w["code"] == "PREVIEW_SUBSAMPLED" for w in d["warnings"])


def test_subsampling_is_deterministic(api_client, drag_session):
    a = _ok(_drag(api_client, max_events=1500)).json()
    b = _ok(_drag(api_client, max_events=1500)).json()
    assert np.array_equal(_f32(a["x"]), _f32(b["x"]))


def test_max_events_is_clamped(api_client, drag_session):
    """極端な値を投げても下限 1000 / 上限 200000 に収める。"""
    d = _ok(_drag(api_client, max_events=10)).json()
    assert d["n"] == 1000                 # 下限にクランプ
    assert d["n_total"] == 10_000
    d = _ok(_drag(api_client, max_events=10_000_000)).json()
    assert d["n"] == 10_000               # 上限にクランプ → 全件（10000 < 200000）
    assert d["subsampled"] is False


def test_gate_id_restricts_the_preview(api_client, drag_session):
    _ok(api_client.post("/api/gates", json={"gate": {
        "id": "dragP1", "name": "dragP1", "parent": None, "type": "rect",
        "channels": ["FSC-A", "SSC-A"],
        "vertices": [[50000, 20000], [200000, 20000],
                     [200000, 200000], [50000, 200000]],
    }}), "gates POST")
    try:
        d = _ok(_drag(api_client, gate_id="dragP1")).json()
        assert 0 < d["n_total"] < 10_000
        assert _f32(d["x"]).shape == (d["n"],)
    finally:
        api_client.delete("/api/gates/dragP1")


def test_scatter_channel_is_rejected_with_a_reason(api_client, drag_session):
    r = _drag(api_client, x_channel="FSC-A")
    assert r.status_code == 400
    d = _err(r)
    assert d["code"] == "NOT_FLUOR_PAIR"
    assert "蛍光" in d["message"]
    assert isinstance(d["channels"], list) and X_CH in d["channels"]


def test_same_channel_is_rejected(api_client, drag_session):
    r = _drag(api_client, y_channel=X_CH)
    assert r.status_code == 400
    assert _err(r)["code"] == "SAME_CHANNEL"


def test_unknown_sample_is_404(api_client, drag_session):
    r = _drag(api_client, sample_id="nope")
    assert r.status_code == 404
    assert _err(r)["code"] == "SAMPLE_NOT_FOUND"


def test_unknown_comp_key_is_400(api_client, drag_session):
    r = _drag(api_client, comp_key="does-not-exist")
    assert r.status_code == 400
    assert _err(r)["code"] == "UNKNOWN_COMP_KEY"


def test_payload_is_small_enough_to_fetch_once(api_client, drag_session):
    """★10^7 イベントでも運べるように、上限 5万で頭打ちにしてある。"""
    d = _ok(_drag(api_client, max_events=50_000)).json()
    # 10000 イベント（実データ）なら 1ch あたり 40KB 未満に収まる
    assert len(d["x"]) < 100_000
    assert len(d["y"]) < 100_000
