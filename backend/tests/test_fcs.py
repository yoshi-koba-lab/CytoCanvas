"""§7 段階0 — `core/fcs.py` / `core/store.py`。

固定する事実（ARCHITECTURE.md §1.1 / §1.2 / §1.3 / §8.1）
  * 全17ファイルが FCS3.1 / $PAR=19 / $TOT=10000 / $DATATYPE=F
  * DATA 長 = 19x10000x4 = 760000 バイト、$PnR = 262144（262143 ではない）
  * NaN / Inf は0個
  * ★Tube_001.fcs と Tube_001_001.fcs の DATA がバイト一致（二重エクスポート）
  * ★flowio 1.4.0 との差分テスト（17ファイル全てで値がビット一致）
"""

from __future__ import annotations

import hashlib
import io

import numpy as np
import pytest

from conftest import (DATA_BYTES, FLUOR_LABELS, N_EVENTS, N_FCS_TOTAL, N_PAR,
                      PNR, REFERENCE_DIR, SATURATION, TUBE_001_DATA_MD5)
from core import fcs

pytestmark = [pytest.mark.stage0]


# ---------------------------------------------------------------------------
# §1.1 フォーマットの事実
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_all_17_files_share_one_format(all_fcs_sources):
    """全17ファイルが FCS3.1 / 19ch / 10000イベント / float32 LE（§1.1）。"""
    assert len(all_fcs_sources) == N_FCS_TOTAL, "ディスク9 + ZIP内8 = 17本のはず"
    for label, buf in all_fcs_sources:
        ds = fcs.parse_fcs(buf)
        assert ds.version.startswith("FCS3.1"), f"{label}: {ds.version}"
        assert ds.par == N_PAR, label
        assert ds.tot == N_EVENTS, label
        assert ds.datatype == "F", label
        assert ds.data.shape == (N_EVENTS, N_PAR), label
        # §8.1 P3: オフセットは終端バイトを含む。end - begin + 1 がバイト長
        assert ds.raw_data_bytes == DATA_BYTES, label
        assert ds.nextdata == 0, f"{label}: 単一データセットのはず"


@pytest.mark.realdata
def test_pnr_is_262144_and_saturation_is_262143(all_ds):
    """★§2-F の裁定。T=262143 にすると飽和イベントがちょうど 1.0 に乗る。"""
    for i in range(1, N_PAR + 1):
        assert float(fcs.keyword(all_ds.text, f"$P{i}R")) == PNR
    assert SATURATION == PNR - 1
    assert all_ds.data.max() == pytest.approx(SATURATION)


@pytest.mark.realdata
def test_pne_is_linear_on_all_channels(all_ds, data_dir):
    """§1.1: 19ch 全て $PnE=(0,0) = リニア保存。

    ★apply_log の有無で結果が完全一致することまで確認する（実測済みの事実）。
    """
    for ch in all_ds.channels:
        assert tuple(ch["E"]) == (0.0, 0.0), ch["name"]
        assert ch["R"] == PNR, ch["name"]
    no_log = fcs.parse_fcs(str(data_dir / "All.fcs"), apply_log=False)
    assert np.array_equal(all_ds.data, no_log.data)


@pytest.mark.realdata
def test_no_nan_or_inf_in_any_file(all_fcs_sources):
    """§1.1。ここが崩れるとゲートも統計も静かに壊れる。"""
    for label, buf in all_fcs_sources:
        ds = fcs.parse_fcs(buf)
        assert np.isfinite(ds.data).all(), f"{label} に非有限値がある"


@pytest.mark.realdata
def test_header_offsets_are_valid_on_real_data(all_ds):
    """§1.1: data_begin は 5948〜6060。$BEGINDATA フォールバックは発動しない。"""
    assert all_ds.offsets["data_offset_source"] == "HEADER"
    begin, end = all_ds.offsets["data"]
    assert 5000 < begin < 7000
    assert end - begin + 1 == DATA_BYTES


# ---------------------------------------------------------------------------
# §1.2 チャネル構成
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_channels_are_classified_by_name(all_channels):
    """scatter 6 / 蛍光12 / Time 1。蛍光は $SPILLOVER のラベル順（§1.2）。"""
    scatter = [c.name for c in all_channels if c.is_scatter]
    fluor = [c.name for c in all_channels if c.is_fluor]
    time = [c.name for c in all_channels if c.is_time]

    assert len(scatter) == 6
    assert set(scatter) == {"FSC-A", "FSC-H", "FSC-W", "SSC-A", "SSC-H", "SSC-W"}
    assert fluor == FLUOR_LABELS
    assert time == ["Time"]


@pytest.mark.realdata
def test_scatter_column_order_differs_from_doc(all_ds):
    """★§8.1 P6 の実証。

    設計書 §1.2 は FSC-A/FSC-H/FSC-W/SSC-A/SSC-H/SSC-W と書いているが、
    実データの $PnN 順は FSC-A/FSC-W/FSC-H/SSC-A/SSC-W/SSC-H で W と H が
    入れ替わっている。列インデックスをハードコードすると静かに壊れる。
    """
    order = list(all_ds.channel_names[:6])
    assert order == ["FSC-A", "FSC-W", "FSC-H", "SSC-A", "SSC-W", "SSC-H"]
    assert order != ["FSC-A", "FSC-H", "FSC-W", "SSC-A", "SSC-H", "SSC-W"]


@pytest.mark.realdata
def test_spillover_is_split_on_commas_only(all_ds):
    """§8.1 P1: ラベル `Alexa 488-A` が空白を含む。空白で割ると壊れる。"""
    labels, S = all_ds.spillover()
    assert labels == FLUOR_LABELS
    assert S.shape == (12, 12)
    assert np.allclose(np.diag(S), 1.0)
    assert "Alexa 488-A" in labels     # 空白入りラベルが1トークンで生きている


@pytest.mark.realdata
def test_time_channel_is_monotonic(all_ds, all_channels):
    """§1.2: $TIMESTEP=0.01、All.fcs は 0〜1599 が単調非減少（取得16.0秒）。"""
    t = all_ds.data[:, [c.index for c in all_channels if c.is_time][0]]
    assert np.all(np.diff(t) >= 0)
    assert t.min() == pytest.approx(0.0)
    assert t.max() == pytest.approx(1599.0)
    assert float(fcs.keyword(all_ds.text, "$TIMESTEP")) == pytest.approx(0.01)


# ---------------------------------------------------------------------------
# §8.1 P5: BD の非標準キーワード
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_keyword_resolves_with_and_without_dollar(all_ds):
    """§8.1 P5: BD の `TUBE NAME` / `GUID` は `$` が付かない。"""
    assert fcs.keyword(all_ds.text, "TUBE NAME") == "All"
    assert fcs.keyword(all_ds.text, "$TUBE NAME") == "All"
    assert fcs.keyword(all_ds.text, "$TOT") == fcs.keyword(all_ds.text, "TOT")
    assert fcs.keyword(all_ds.text, "GUID")


@pytest.mark.realdata
def test_acquisition_metadata_matches_record(all_ds):
    """§1.8 の取得条件。★PERFORMANCE QC STATUS = Fail は QC パネルの最上段。"""
    assert fcs.keyword(all_ds.text, "$CYT") == "BD FACSLyric"
    assert fcs.keyword(all_ds.text, "PERFORMANCE QC STATUS") == "Fail"


# ---------------------------------------------------------------------------
# ★§8.1 P8/P9: 二重エクスポート（Tube_001 問題）
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_tube_001_data_segments_are_byte_identical(data_dir):
    """★§7 の完了判定。オフセットは違うが DATA セグメントは完全一致。"""
    raw = {}
    for name in ("Tube_001.fcs", "Tube_001_001.fcs"):
        with open(data_dir / name, "rb") as f:
            buf = f.read()
        ds = fcs.parse_fcs(buf)
        begin, end = ds.offsets["data"]
        seg = buf[begin:end + 1]
        assert len(seg) == DATA_BYTES
        raw[name] = (ds, seg)

    ds1, seg1 = raw["Tube_001.fcs"]
    ds2, seg2 = raw["Tube_001_001.fcs"]

    # オフセットは4バイトずれている（§8.1 P9: これはデータ差ではない）
    assert ds1.offsets["data"] != ds2.offsets["data"]

    # ★生バイトが一致
    assert seg1 == seg2
    assert hashlib.md5(seg1).hexdigest() == TUBE_001_DATA_MD5
    assert ds1.data_md5 == ds2.data_md5 == TUBE_001_DATA_MD5
    # デコード後も完全一致
    assert np.array_equal(ds1.data, ds2.data)
    # 同一 GUID / 同一 $BTIM（§1.3）
    assert fcs.keyword(ds1.text, "GUID") == fcs.keyword(ds2.text, "GUID")
    assert fcs.keyword(ds1.text, "$BTIM") == fcs.keyword(ds2.text, "$BTIM")


@pytest.mark.realdata
def test_eventstore_flags_duplicate_export(data_dir):
    """§8.1 P8: 統計の母数から外す印（duplicate_of）が立つ。"""
    from core.store import EventStore

    st = EventStore()
    try:
        a = st.open(str(data_dir / "Tube_001.fcs"))
        b = st.open(str(data_dir / "Tube_001_001.fcs"))
        assert a.duplicate_of is None
        assert b.duplicate_of == a.sample_id
        assert a.data_md5 == b.data_md5 == TUBE_001_DATA_MD5
    finally:
        st.clear()


@pytest.mark.realdata
def test_zip_fcs_match_disk_fcs_by_data_md5(all_fcs_sources):
    """§1.3 / §8.1 P7: ZIP内はファイル名が GUID なので md5 で突き合わせる。"""
    disk: dict[str, str] = {}
    zipped: dict[str, str] = {}
    for label, buf in all_fcs_sources:
        ds = fcs.parse_fcs(buf)
        (zipped if label.startswith("zip:") else disk)[label] = ds.data_md5

    # ディスク9本のうち Tube_001 系2本が同一 md5 なので実体は8
    assert len(set(disk.values())) == 8
    assert len(zipped) == 8
    assert set(zipped.values()) == set(disk.values()), \
        "ZIP内8本の DATA はディスク側と完全一致するはず（§1.3）"


# ---------------------------------------------------------------------------
# ★オラクル差分テスト: flowio 1.4.0（§2-G）
# ---------------------------------------------------------------------------
@pytest.mark.realdata
@pytest.mark.oracle
def test_flowio_bit_identical_on_all_17_files(all_fcs_sources):
    """★§2-G の裁定。`ref_fcs.py` を本体、flowio を CI のオラクルにする。

    flowio が無い環境では自動スキップ（dev 依存）。
    """
    flowio = pytest.importorskip("flowio", reason="flowio は dev 依存（オラクル用）")

    mismatched: list[str] = []
    for label, buf in all_fcs_sources:
        ds = fcs.parse_fcs(buf)
        fd = flowio.FlowData(io.BytesIO(buf))
        ev = np.reshape(np.asarray(fd.events, dtype=np.float64),
                        (-1, fd.channel_count))
        assert ev.shape == ds.data.shape, label
        if not np.array_equal(ds.data, ev):
            mismatched.append(label)
    assert not mismatched, f"flowio と値が違う: {mismatched}"
    assert len(all_fcs_sources) == N_FCS_TOTAL


@pytest.mark.realdata
@pytest.mark.oracle
def test_flowio_text_keywords_match(all_ds, data_dir):
    """§1.1: TEXT 203キー差分0。"""
    flowio = pytest.importorskip("flowio")
    fd = flowio.FlowData(str(data_dir / "All.fcs"))
    ours = {k.lstrip("$").upper(): v for k, v in all_ds.text_primary.items()}
    theirs = {k.lstrip("$").upper(): v for k, v in fd.text.items()}
    missing = set(theirs) - set(ours)
    assert not missing, f"flowio が持っていて自前パーサが落としたキー: {missing}"
    for k, v in theirs.items():
        assert ours[k] == v, f"{k}: ours={ours[k]!r} flowio={v!r}"


# ---------------------------------------------------------------------------
# 罠の回帰（合成データ。実データ不要）
# ---------------------------------------------------------------------------
def test_double_delimiter_is_a_literal_character():
    """§8.1 P2: 区切り文字の2連続はリテラル1文字。素朴な split で値が壊れる。"""
    seg = b"/$P1N/FSC//A/$TOT/10/"       # `FSC/A` の `/` はリテラル
    text = fcs._split_text(seg)
    assert text["$P1N"] == "FSC/A"
    assert text["$TOT"] == "10"


def test_zero_padded_numeric_keywords_need_int():
    """§8.1 P4: `$TOT` は '000000010000' の形で来る。文字列比較すると壊れる。"""
    text = fcs._split_text(b"/$TOT/000000010000/$PAR/00019/")
    assert text["$TOT"] != "10000"          # 文字列としては一致しない
    assert int(text["$TOT"]) == 10000       # int() を通せば一致する
    assert fcs._num(text["$PAR"]) == 19


def test_spillover_labels_may_contain_spaces():
    """§8.1 P1 の回帰（合成データ版）。"""
    raw = "3,Alexa 488-A,PE-A,V500-C-A,1,0.5,0,0,1,0,0,0,1"
    labels, S = fcs._parse_spillover(raw)
    assert labels == ["Alexa 488-A", "PE-A", "V500-C-A"]
    assert S.shape == (3, 3)
    assert S[0, 1] == pytest.approx(0.5)


def test_synthetic_fcs_roundtrip():
    """パーサ本体の自己健全性（実データ非依存）。"""
    rng = np.random.default_rng(0)
    arr = rng.uniform(-100, 262143, size=(500, 4)).astype(np.float32)
    buf = fcs._build_fcs("FCS3.1", "F", "1,2,3,4", arr)
    ds = fcs.parse_fcs(buf)
    assert ds.data.shape == (500, 4)
    assert np.array_equal(ds.data.astype(np.float32), arr)


def _chain(*arrays: np.ndarray) -> bytes:
    """``$NEXTDATA`` で数珠つなぎにした合成 FCS を作る。

    ``_build_fcs`` は ``$NEXTDATA`` を「そのデータセット自身の長さ」= 標準どおりの
    **相対**オフセットで書く。後ろから包んでいくのはそのため。
    """
    buf = b""
    for arr in reversed(arrays):
        buf = fcs._build_fcs("FCS3.1", "F", "1,2,3,4", arr,
                             nextdata_payload=buf or None)
    return buf


def test_nextdata_chain_of_three_datasets():
    """★$NEXTDATA は「今のデータセット先頭からの相対」。2本では検出できない。

    1本目は base=0 なので相対と絶対が一致してしまい、絶対と誤読しても2本目までは
    読めてしまう。3本目で初めて「HEADER でない場所」を読んで壊れる。
    """
    rng = np.random.default_rng(3)
    arrays = [(rng.random((n, 6)) * 1000).astype(np.float32).astype(np.float64)
              for n in (50, 30, 17)]
    dss = fcs.parse_all_datasets(_chain(*arrays))

    assert len(dss) == 3, f"3データセットのはず: {len(dss)}"
    for i, (want, ds) in enumerate(zip(arrays, dss)):
        assert ds.data.shape == want.shape, i
        assert np.allclose(ds.data, want, atol=1e-3), i
        assert ds.warnings == [], (i, ds.warnings)
    assert dss[-1].nextdata == 0, "最後のデータセットは $NEXTDATA=0"


def test_nextdata_written_as_absolute_is_tolerated():
    """絶対オフセットで書く実装への保険（相対で外したときだけ絶対を試す）。

    実データ17本は全て $NEXTDATA=0 でどちらの流儀か判定できないので、
    黙って落とさず**警告を残して**読めるようにしてある。
    """
    rng = np.random.default_rng(5)
    arrays = [(rng.random((n, 6)) * 1000).astype(np.float32).astype(np.float64)
              for n in (50, 30, 17)]
    buf = _chain(*arrays)
    len3 = len(fcs._build_fcs("FCS3.1", "F", "1,2,3,4", arrays[2]))
    len2 = len(fcs._build_fcs("FCS3.1", "F", "1,2,3,4", arrays[1],
                              nextdata_payload=b"x" * len3)) - len3
    len1 = len(buf) - len2 - len3

    # 2本目の $NEXTDATA を同じ幅のゼロ詰めで絶対オフセットに書き換える
    # （TEXT の長さを変えると HEADER のオフセットが全部ずれるので幅は保つ）
    i = buf.index(b"/$NEXTDATA/", len1) + len(b"/$NEXTDATA/")
    j = buf.index(b"/", i)
    assert int(buf[i:j]) == len2, "書き換え位置を間違えている"
    absolute = str(len1 + len2).encode()
    assert len(absolute) <= j - i, "ゼロ詰めで幅を合わせられない"
    patched = buf[:i] + absolute.rjust(j - i, b"0") + buf[j:]
    assert len(patched) == len(buf)

    dss = fcs.parse_all_datasets(patched)
    assert len(dss) == 3, f"絶対オフセットでも読めること: {len(dss)}"
    for want, ds in zip(arrays, dss):
        assert np.allclose(ds.data, want, atol=1e-3)
    assert any("絶対オフセット" in w for w in dss[1].warnings), dss[1].warnings


def test_broken_nextdata_ends_the_chain_without_raising():
    """壊れた $NEXTDATA は例外にせず、そこで連鎖を打ち切って警告に残す。"""
    rng = np.random.default_rng(7)
    a = (rng.random((20, 4)) * 1000).astype(np.float32).astype(np.float64)
    buf = _chain(a, a)
    i = buf.index(b"/$NEXTDATA/") + len(b"/$NEXTDATA/")
    j = buf.index(b"/", i)
    broken = buf[:i] + b"9".rjust(j - i, b"9") + buf[j:]      # EOF の遥か先

    dss = fcs.parse_all_datasets(broken)
    assert len(dss) == 1
    assert any("$NEXTDATA" in w for w in dss[0].warnings), dss[0].warnings
    assert np.allclose(dss[0].data, a, atol=1e-3)


def test_ported_parser_selftest_passes(capsys):
    """移植先 `core/fcs.py` の自己テスト19項目（§4.1「パース本体は無変更」）。

    ★例外は `$NEXTDATA` の解釈だけ（移植元は絶対オフセットとして読んでいた）。
      項目10 がその回帰。

    `_selftest()` は失敗時に AssertionError を投げるだけで戻り値を持たないので、
    「19項目通過」の出力まで確認する。
    """
    fcs._selftest()
    out = capsys.readouterr().out
    assert "19 checks passed" in out, out


@pytest.mark.realdata
@pytest.mark.oracle
def test_port_matches_reference_implementation(all_fcs_sources):
    """★移植の同一性: `core/fcs.py` と `reference/ref_fcs.py` が17ファイルで一致。

    パース本体を無変更で移植したという §4.1 の契約を機械的に固定する。
    ★`$NEXTDATA` の連鎖だけは意図的に移植元と違う（あちらは絶対オフセットとして
      読むので3本目から壊れる）。17ファイルは全て `$NEXTDATA=0` なのでここでは
      差が出ない。ref_fcs.py に合わせて戻さないこと。
    """
    import importlib.util
    import sys

    path = REFERENCE_DIR / "ref_fcs.py"
    if not path.is_file():
        pytest.skip(f"{path} が無い")
    name = "_ref_fcs_oracle"
    spec = importlib.util.spec_from_file_location(name, path)
    ref = importlib.util.module_from_spec(spec)
    # @dataclass は cls.__module__ を sys.modules から引くので先に登録する
    sys.modules[name] = ref
    try:
        spec.loader.exec_module(ref)
        for label, buf in all_fcs_sources:
            ours = fcs.parse_fcs(buf)
            theirs = ref.parse_fcs(buf)
            assert np.array_equal(ours.data, theirs.data), label
            assert ours.text == theirs.text, label
            assert ours.channels == theirs.channels, label
            assert ours.offsets == theirs.offsets, label
            assert ours.warnings == theirs.warnings, label
    finally:
        sys.modules.pop(name, None)
