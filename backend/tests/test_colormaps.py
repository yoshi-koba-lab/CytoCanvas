"""配色（``shared/colormaps.json``）の回帰テスト。

このファイルが守っているもの
----------------------------
1. **既存の図の色が変わらないこと。** ``flowjo`` の LUT は、配色機能を入れる前の
   実装（``FLOWJO_ANCHORS`` の線形補間）と **バイト完全一致**でなければならない。
   ここが崩れると、過去に書き出した図と今書き出す図の色が食い違う。
2. **画面と書き出しの色が一致すること。** フロント
   (``frontend/src/render/colormap.ts``) とバックエンド (``core/binning.py``) は
   同じ ``shared/colormaps.json`` の LUT を読む。両者が食い違わないための条件を
   ここで固定する（LUT の形・reverse の向き・**ランク→添字の丸め方**）。
   ★特に丸めは要注意: LUT が1バイトも違わなくても、片方が切り捨て・片方が
   四捨五入だと実測で 49.8% の画素の色がずれる（最大 8/255）。過去に実際に
   起きたので :func:`test_rank_to_index_uses_round_half_to_even` で固定してある。
3. **壊れた入力で落ちないこと。** 単調でない配色（jet/spectral/cubehelix は
   チャンネルが増減する）や、JSON が欠けている環境でも例外を投げない。

JSON は生成物であって手で編集しない。ここは「生成物が期待どおりか」の検査。
"""

from __future__ import annotations

import base64
import json

import numpy as np
import pytest

from core import binning

pytestmark = [pytest.mark.stage0]

#: 配色機能を入れる前から入っている 14 種。減っても増えても気づけるように固定する。
EXPECTED_IDS = [
    "flowjo", "grey", "turbo", "jet", "viridis", "plasma", "magma",
    "inferno", "cividis", "hot", "bone", "cool", "spectral", "cubehelix",
]

#: ★配色機能を入れる **前** の FlowJo 風アンカー（歴史的な正解）。
#:  binning.FLOWJO_ANCHORS を参照せず、ここに写しを持つ。参照にすると
#:  「両方いっしょに書き換わってテストが通る」ため検査にならない。
LEGACY_FLOWJO_ANCHORS = [
    (0.00, (0, 150, 200)),
    (0.25, (0, 180, 60)),
    (0.50, (230, 225, 0)),
    (0.75, (255, 130, 0)),
    (1.00, (215, 20, 20)),
]


def _legacy_flowjo_lut(n: int = 256) -> np.ndarray:
    """配色機能を入れる前の実装で LUT を作り直す（独立実装）。"""
    pos = np.array([p for p, _ in LEGACY_FLOWJO_ANCHORS], dtype=np.float64)
    cols = np.array([c for _, c in LEGACY_FLOWJO_ANCHORS], dtype=np.float64)
    t = np.linspace(0.0, 1.0, n)
    lut = np.empty((n, 3), dtype=np.float64)
    for ch in range(3):
        lut[:, ch] = np.interp(t, pos, cols[:, ch])
    return np.rint(lut).astype(np.uint8)


# ---------------------------------------------------------------------------
# (a) shared/colormaps.json が 14 配色を持つ
# ---------------------------------------------------------------------------
def test_shared_json_is_loaded_not_fallback():
    """★JSON が実際に読めていること（フォールバックに落ちていない）。

    ここが fallback=True だと flowjo 1色しか出ず、以降のテストが
    「読めていないのに通る」状態になるので最初に潰す。
    """
    cm = binning.load_colormaps()
    assert cm["fallback"] is False, f"JSON を読めていない: {cm.get('error')}"
    assert cm["source"] == binning.COLORMAPS_PATH


def test_json_has_the_expected_14_colormaps():
    """★14 配色ちょうど、id も順序も期待どおり。"""
    assert binning.colormap_ids() == EXPECTED_IDS


def test_json_file_itself_is_well_formed():
    """JSON の生データ側も検査する（生成スクリプトの事故を検出）。"""
    with open(binning.COLORMAPS_PATH, encoding="utf-8") as fh:
        doc = json.load(fh)
    assert doc["order"] == EXPECTED_IDS
    assert set(doc["maps"]) == set(EXPECTED_IDS)
    for cid, m in doc["maps"].items():
        assert m["label"], f"{cid}: label が空"
        assert m["bg"] in ("light", "dark"), f"{cid}: bg={m['bg']!r}"
        assert len(base64.b64decode(m["lut"])) == 768, f"{cid}: lut が 768B でない"


def test_every_colormap_has_metadata_for_the_ui():
    """UI（ドロップダウン）が出す label / desc / bg が全配色にある。"""
    for cid in EXPECTED_IDS:
        info = binning.colormap_info(cid)
        assert info.label.strip(), f"{cid}: label が空"
        assert info.desc.strip(), f"{cid}: desc が空"
        assert info.bg in ("light", "dark")


# ---------------------------------------------------------------------------
# (b) ★既存の図の色が変わっていないことの保証
# ---------------------------------------------------------------------------
def test_flowjo_lut_is_byte_identical_to_the_legacy_implementation():
    """★★配色機能を入れる前の flowjo と **バイト完全一致**。

    これが落ちたら「過去に書き出した図と色が違う」ということ。
    shared/colormaps.json の flowjo を作り直したなら、それは仕様変更なので
    このテストではなく生成スクリプト側を疑うこと。
    """
    got = binning.colormap_lut("flowjo")
    want = _legacy_flowjo_lut(256)
    assert got.shape == want.shape
    assert np.array_equal(got, want), (
        f"flowjo が旧実装とずれた（最大差 {int(np.abs(got.astype(int) - want.astype(int)).max())}）"
    )
    assert got.tobytes() == want.tobytes()


def test_flowjo_colormap_helper_matches_legacy():
    """後方互換に残した :func:`flowjo_colormap` も旧実装と一致。"""
    assert np.array_equal(binning.flowjo_colormap(256), _legacy_flowjo_lut(256))


def test_apply_colormap_defaults_reproduce_the_old_picture():
    """★引数を省略した apply_colormap は「旧 flowjo + 白背景」と同じ絵。

    旧クライアント（cmap を送ってこない）が今のサーバに当たっても
    色が変わらないことの保証。
    """
    rank = np.linspace(0.0, 1.0, 257).reshape(1, 257)
    rank[0, 0] = 0.0                                   # データ無し = 背景
    got = binning.apply_colormap(rank)

    lut = _legacy_flowjo_lut(256)
    idx = np.rint(rank[0] * 255).astype(int)
    want = lut[idx]
    want[rank[0] <= 0.0] = (255, 255, 255)             # 旧既定は白背景
    assert np.array_equal(got[0], want)


# ---------------------------------------------------------------------------
# (c) 全 LUT が 256x3 uint8
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("cid", EXPECTED_IDS)
def test_lut_is_256x3_uint8(cid):
    lut = binning.colormap_lut(cid)
    assert lut.shape == (256, 3), f"{cid}: shape={lut.shape}"
    assert lut.dtype == np.uint8, f"{cid}: dtype={lut.dtype}"
    assert lut.tobytes().__len__() == 768
    assert lut.min() >= 0 and lut.max() <= 255


@pytest.mark.parametrize("cid", EXPECTED_IDS)
def test_lut_is_read_only(cid):
    """★キャッシュの実体を返すので書き換え不可。

    呼び手が誤って書き換えると、以降そのプロセスの **全リクエスト**の色が
    壊れる（キャッシュは1個しかない）。writeable=False で事故を止める。
    """
    lut = binning.colormap_lut(cid)
    with pytest.raises(ValueError):
        lut[0, 0] = 1


# ---------------------------------------------------------------------------
# (d) reverse が正しく逆順
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("cid", EXPECTED_IDS)
def test_reverse_is_exactly_the_reversed_lut(cid):
    fwd = binning.colormap_lut(cid, reverse=False)
    rev = binning.colormap_lut(cid, reverse=True)
    assert np.array_equal(rev, fwd[::-1])
    assert np.array_equal(rev[0], fwd[255])
    assert np.array_equal(rev[255], fwd[0])


@pytest.mark.parametrize("cid", EXPECTED_IDS)
def test_reverse_twice_is_identity(cid):
    rev = binning.colormap_lut(cid, reverse=True)
    assert np.array_equal(rev[::-1], binning.colormap_lut(cid, reverse=False))


def test_reverse_changes_the_picture():
    """反転が実際に絵を変える（引数が握り潰されていないこと）。

    ★添字 i の画素は、正順なら lut[i]・逆順なら lut[255-i] になる。
      「出力配列を左右反転したもの」ではない（ランクの並びは変わらない）ので、
      LUT を引き直して照合する。
    """
    idx = np.arange(1, 256)                       # 0 は背景なので外す
    rank = (idx / 255.0).reshape(1, -1)
    fwd = binning.colormap_lut("viridis")

    a = binning.apply_colormap(rank, cmap="viridis", reverse=False)
    b = binning.apply_colormap(rank, cmap="viridis", reverse=True)

    assert not np.array_equal(a, b), "reverse が効いていない"
    assert np.array_equal(a[0], fwd[idx])
    assert np.array_equal(b[0], fwd[255 - idx])
    # 最高密度側の色が入れ替わる（viridis: 黄 <-> 紫）
    assert tuple(a[0, -1]) == tuple(fwd[255])
    assert tuple(b[0, -1]) == tuple(fwd[0])


# ---------------------------------------------------------------------------
# (e) 単調でない配色でも破綻しない / 配色どうしが実際に違う
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("cid", EXPECTED_IDS)
def test_non_monotonic_colormaps_still_render(cid):
    """★jet / spectral / cubehelix はチャンネルが増減する（単調でない）。

    LUT 参照は単調性を仮定していないので、どの配色でも同じように動くこと。
    端（0 と 1）と中間、範囲外（負・1超）を入れても例外を出さない。
    """
    rank = np.array([[-1.0, 0.0, 1e-9, 0.25, 0.5, 0.75, 1.0, 2.0]])
    img = binning.apply_colormap(rank, cmap=cid)
    assert img.shape == (1, 8, 3)
    assert img.dtype == np.uint8
    # 範囲外は端にクリップされる（落ちない・変な色にならない）
    lut = binning.colormap_lut(cid)
    assert np.array_equal(img[0, 7], lut[255]), f"{cid}: 1.0 超が端にクリップされない"
    assert np.array_equal(img[0, 6], lut[255]), f"{cid}: rank=1.0 が最終色でない"


def test_some_colormaps_are_non_monotonic():
    """★(e) の前提そのものの確認: 実際に単調でない配色が入っている。

    ここが全部単調だと test_non_monotonic_colormaps_still_render が
    何も検査していないことになる。
    """
    non_mono = []
    for cid in EXPECTED_IDS:
        lut = binning.colormap_lut(cid).astype(np.int16)
        d = np.diff(lut, axis=0)
        if ((d > 0).any(axis=0) & (d < 0).any(axis=0)).any():
            non_mono.append(cid)
    assert "jet" in non_mono and "spectral" in non_mono, non_mono


@pytest.mark.parametrize("cid", EXPECTED_IDS)
def test_colormap_is_not_a_flat_color(cid):
    """どの配色も 32 色以上使う（生成ミスで真っ黒/単色になっていない）。"""
    lut = binning.colormap_lut(cid)
    uniq = len(set(map(tuple, lut.tolist())))
    assert uniq >= 32, f"{cid}: 一意な色が {uniq} 色しかない"


def test_all_14_colormaps_differ_from_each_other():
    """★14 配色が互いに別物（同じ LUT が2つ入っていない）。"""
    seen: dict[bytes, str] = {}
    for cid in EXPECTED_IDS:
        buf = binning.colormap_lut(cid).tobytes()
        assert buf not in seen, f"{cid} と {seen[buf]} の LUT が同一"
        seen[buf] = cid


# ---------------------------------------------------------------------------
# ★画面（TS）と書き出し（Python）の色が一致するための契約
# ---------------------------------------------------------------------------
def test_rank_to_index_uses_round_half_to_even():
    """★★ランク→LUT 添字の丸めは **四捨五入 (np.rint = half-to-even)**。

    frontend/src/render/colormap.ts の applyColormapToBuffer が
    ``Math.round`` + half-to-even 補正で **この式を鏡写しにしている**。
    ここを切り捨てなどに変えたら向こうも直すこと。直さないと LUT が
    完全一致していても画面と書き出しの色がずれる
    （実測: 量子化ランク 65536 点中 32,640 点 = 49.8% が不一致、最大 8/255）。
    """
    lut = binning.colormap_lut("grey")
    # 添字 i の色が出るのは rank が [(i-0.5)/255, (i+0.5)/255] のとき
    for i in (1, 7, 128, 200, 254):
        for eps in (-0.4, 0.0, 0.4):
            r = (i + eps) / 255.0
            got = binning.apply_colormap(np.array([[r]]), cmap="grey")[0, 0]
            assert np.array_equal(got, lut[i]), (
                f"rank={r:.6f} で添字 {i} が出るはずが {got.tolist()}"
            )


def test_quantized_ranks_land_on_the_expected_index():
    """サーバが返す量子化ランク (q/65535) 全点で添字が rint と一致。

    ★フロントはこの 65536 点の入力しか受け取らない（/api/plot/grid が
      uint16 で返すため）。ここが合っていれば画面と書き出しは一致する。
    """
    q = np.arange(65536, dtype=np.float64) / 65535.0
    # フロントは Float32Array なので f32 に落ちた値を見る
    q32 = q.astype(np.float32).astype(np.float64)
    want = np.rint(q32 * 255.0).astype(np.int32)
    lut = binning.colormap_lut("viridis")
    got = binning.apply_colormap(q32.reshape(1, -1), cmap="viridis",
                                 background="dark")[0]
    expect = lut[want]
    expect[q32 <= 0.0] = (0, 0, 0)
    assert np.array_equal(got, expect)


# ---------------------------------------------------------------------------
# 背景
# ---------------------------------------------------------------------------
def test_recommended_background_is_applied_automatically():
    """配色を変えたら推奨背景が自動で当たる（background 省略時）。"""
    assert binning.resolve_background("viridis") == (0, 0, 0)      # bg=dark
    assert binning.resolve_background("flowjo") == (255, 255, 255)  # bg=light
    assert binning.resolve_background("magma") == (0, 0, 0)


def test_explicit_background_wins_over_the_recommendation():
    """★ユーザが明示した背景は推奨より優先する。"""
    assert binning.resolve_background("viridis", "light") == (255, 255, 255)
    assert binning.resolve_background("flowjo", "dark") == (0, 0, 0)
    assert binning.resolve_background("viridis", "auto") == (0, 0, 0)
    assert binning.resolve_background("flowjo", (1, 2, 3)) == (1, 2, 3)


def test_background_fills_the_empty_bins():
    rank = np.array([[0.0, 0.5]])
    light = binning.apply_colormap(rank, cmap="flowjo", background="light")
    dark = binning.apply_colormap(rank, cmap="flowjo", background="dark")
    assert tuple(light[0, 0]) == (255, 255, 255)
    assert tuple(dark[0, 0]) == (0, 0, 0)
    assert np.array_equal(light[0, 1], dark[0, 1])   # データのある画素は同じ色


def test_outlier_color_flips_with_background():
    """★黒背景で黒い外れ値点を打つと見えない。明度で反転すること。"""
    assert binning.outlier_color((255, 255, 255)) == (25, 25, 25)
    assert binning.outlier_color((0, 0, 0)) == (235, 235, 235)


# ---------------------------------------------------------------------------
# 壊れた入力・欠けたファイル
# ---------------------------------------------------------------------------
def test_unknown_colormap_raises_instead_of_silently_using_flowjo():
    """★未知の配色は黙って flowjo にしない（色が違う図が黙って出るのが最悪）。"""
    with pytest.raises(ValueError) as exc:
        binning.colormap_lut("nope")
    assert "nope" in str(exc.value)
    with pytest.raises(ValueError):
        binning.apply_colormap(np.zeros((1, 1)), cmap="nope")


def test_bad_background_raises():
    with pytest.raises(ValueError):
        binning.resolve_background("flowjo", "chartreuse")
    with pytest.raises(ValueError):
        binning.resolve_background("flowjo", (1, 2))


def test_missing_json_falls_back_without_raising(tmp_path):
    """★shared/ が配布物から抜けても書き出しは動く（flowjo の内蔵で）。"""
    cm = binning.load_colormaps(path=str(tmp_path / "nope.json"))
    assert cm["fallback"] is True
    assert cm["error"]
    assert list(cm["maps"]) == ["flowjo"]
    # フォールバックの flowjo も旧実装とバイト一致（色が変わらない）
    assert np.array_equal(cm["maps"]["flowjo"].lut, _legacy_flowjo_lut(256))


def test_corrupt_json_falls_back_without_raising(tmp_path):
    p = tmp_path / "broken.json"
    p.write_text("{ this is not json", encoding="utf-8")
    cm = binning.load_colormaps(path=str(p))
    assert cm["fallback"] is True and cm["error"]


def test_wrong_lut_length_is_rejected(tmp_path):
    """768 バイトでない LUT は受け付けない（黙って変な色にしない）。"""
    p = tmp_path / "short.json"
    p.write_text(json.dumps({
        "order": ["x"],
        "maps": {"x": {"label": "x", "desc": "", "bg": "light",
                       "lut": base64.b64encode(b"\x00" * 12).decode()}},
    }), encoding="utf-8")
    cm = binning.load_colormaps(path=str(p))
    assert cm["fallback"] is True
    assert "768" in (cm["error"] or "")


def test_loading_a_custom_path_does_not_poison_the_cache():
    """★path 指定の読み込みがプロセス全体のキャッシュを壊さないこと。"""
    before = binning.colormap_ids()
    binning.load_colormaps(path="/nonexistent/colormaps.json")
    assert binning.colormap_ids() == before
    assert binning.load_colormaps()["fallback"] is False
