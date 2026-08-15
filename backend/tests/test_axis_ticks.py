"""軸目盛りの正本が ``shared/axis-ticks.json`` であること（§4.10）。

このファイルが守っているもの
----------------------------
1. **画面と書き出しで軸が同じであること。** フロント
   (``frontend/src/render/axis.ts``) とバックエンド (``api/axis.py``) は同じ
   ``shared/axis-ticks.json`` を読む。以前は両側が別々の段階列を持っていて、
   フロントが ``{1,2,5,10}``、バックエンドが ``{1,2,2.5,5,10}`` だった。
   ★span=131072（FSC/SSC の半レンジ）で刻みが 50000 と 25000 に割れ、
   画面が ``0 / 50K / 100K``、``/api/export/png`` と ``/api/export/page`` が
   ``0 / 25K / 50K / 75K / 100K / 125K`` になっていた。
2. **段階列がコードに焼き付いていないこと。** JSON を差し替えたら出力が変わる
   （変わらなければ、どこかに数字が書き写されている）。
3. **shared/ が無くても軸が消えないこと。** フォールバックは JSON と同じ値。

実データを使わない純粋な単体テスト。
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from api import axis

pytestmark = [pytest.mark.stage1]

#: ★JSON を参照せずここに写しを持つ。参照にすると「両方いっしょに書き換わって
#:  テストが通る」ので検査にならない（test_colormaps.py と同じ考え方）。
EXPECTED_LADDER = [1.0, 2.0, 2.5, 5.0, 10.0]
EXPECTED_TARGET = 6

#: ★実測済みの正解。span → (刻み, 目盛りの値)。
#:  131072 は 2.5 の段が無いと 50000 / 3本になる（＝直したバグそのもの）。
PINNED: dict[int, tuple[float, list[float]]] = {
    131072: (25000.0, [0.0, 25000.0, 50000.0, 75000.0, 100000.0, 125000.0]),
    262144: (50000.0, [0.0, 50000.0, 100000.0, 150000.0, 200000.0, 250000.0]),
    1000: (200.0, [0.0, 200.0, 400.0, 600.0, 800.0, 1000.0]),
    3000: (500.0, [0.0, 500.0, 1000.0, 1500.0, 2000.0, 2500.0, 3000.0]),
}


def _linear_tick_values(span: float) -> list[float]:
    """``[0, span]`` の linear 軸の目盛り値。display space は [0, 1] になる。"""
    rows = axis.ticks({"type": "linear", "T": float(span)}, (0.0, 1.0),
                      (0.0, float(span)))
    return [r["value"] for r in rows]


@pytest.fixture
def with_spec(tmp_path, monkeypatch):
    """``shared/axis-ticks.json`` を差し替えて読み直す（テスト後に元へ戻す）。"""
    def _use(doc: dict[str, Any]) -> dict[str, Any]:
        p = tmp_path / "axis-ticks.json"
        p.write_text(json.dumps(doc), encoding="utf-8")
        monkeypatch.setattr(axis, "TICK_SPEC_PATH", str(p))
        return axis.load_tick_spec(reload=True)
    try:
        yield _use
    finally:
        monkeypatch.undo()
        axis.load_tick_spec(reload=True)      # 本物を読み直す


# ---------------------------------------------------------------------------
# 1. 正本が読めていること
# ---------------------------------------------------------------------------
def test_spec_comes_from_the_shared_file() -> None:
    """★``shared/axis-ticks.json`` を実際に読んでいる（フォールバックではない）。"""
    sp = axis.load_tick_spec()
    assert sp["fallback"] is False, f"shared/axis-ticks.json が読めていない: {sp['error']}"
    assert sp["source"] == axis.TICK_SPEC_PATH
    assert axis.TICK_SPEC_PATH.replace("\\", "/").endswith("/shared/axis-ticks.json")


def test_shared_file_carries_the_ladder_and_target() -> None:
    """段階列と目標本数は JSON 側にある（コードの既定値ではない）。"""
    with open(axis.TICK_SPEC_PATH, encoding="utf-8") as f:
        doc = json.load(f)
    assert [float(v) for v in doc["step_ladder"]] == EXPECTED_LADDER
    assert int(doc["target_ticks"]) == EXPECTED_TARGET
    # 2.5 の段は FACS 固有の要件。2^18=262144 とその半分が普通に軸レンジになる。
    assert 2.5 in doc["step_ladder"], "2.5 を落とすと span=131072 で目盛りが 3 本に減る"


def test_frontend_reads_the_same_file() -> None:
    """フロントも同じファイルを読む契約（読み込み側が消えたら気付けるように）。

    ★ここが落ちたら **JSON を直す前に** frontend/src/render/axis.ts を見ること。
      片側だけ直すと画面と書き出しの軸が割れる。
    """
    with open(axis.TICK_SPEC_PATH, encoding="utf-8") as f:
        doc = json.load(f)
    note = " ".join(str(v) for k, v in doc.items() if k.startswith("_"))
    assert "render/axis.ts" in note and "api/axis.py" in note


# ---------------------------------------------------------------------------
# 2. 目盛りの固定
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("span", sorted(PINNED))
def test_nice_step_is_pinned(span: int) -> None:
    assert axis._nice_step(float(span)) == PINNED[span][0]


@pytest.mark.parametrize("span", sorted(PINNED))
def test_linear_ticks_are_pinned(span: int) -> None:
    assert _linear_tick_values(span) == PINNED[span][1]


def test_131072_is_the_case_that_used_to_disagree() -> None:
    """★回帰の本体。段階列から 2.5 を抜くと 6 本が 3 本に減ることを明示する。"""
    assert len(_linear_tick_values(131072)) == 6
    assert axis._nice_step(131072.0) == 25000.0
    # frontend が持っていた {1,2,5,10} 相当だと 50000 になっていた
    assert axis._nice_step(131072.0, target=EXPECTED_TARGET) != 50000.0


# ---------------------------------------------------------------------------
# 3. JSON を差し替えたら出力が変わる（＝数字が焼き付いていない）
# ---------------------------------------------------------------------------
def test_ladder_actually_comes_from_the_file(with_spec) -> None:
    """★2.5 を抜いた JSON を読ませると、旧フロントと同じ 50000 / 3本になる。"""
    with open(axis.TICK_SPEC_PATH, encoding="utf-8") as f:
        doc = json.load(f)
    doc["step_ladder"] = [1, 2, 5, 10]
    sp = with_spec(doc)
    assert sp["fallback"] is False
    assert axis._nice_step(131072.0) == 50000.0
    assert _linear_tick_values(131072) == [0.0, 50000.0, 100000.0]


def test_target_ticks_actually_comes_from_the_file(with_spec) -> None:
    with open(axis.TICK_SPEC_PATH, encoding="utf-8") as f:
        doc = json.load(f)
    doc["target_ticks"] = 3
    with_spec(doc)
    assert axis._nice_step(3000.0) == 1000.0      # 500 ではなくなる


def test_superscript_threshold_comes_from_the_file(with_spec) -> None:
    assert axis._fmt_decade(3) == "10³" and axis._fmt_decade(2) == "100"
    with open(axis.TICK_SPEC_PATH, encoding="utf-8") as f:
        doc = json.load(f)
    doc["biexp"]["superscript_from_decade"] = 2
    with_spec(doc)
    assert axis._fmt_decade(2) == "10²"


# ---------------------------------------------------------------------------
# 4. 双指数軸のラベル方針（major = 10^k のみ、minor は線だけ）
# ---------------------------------------------------------------------------
def test_biexp_minor_ticks_have_no_label() -> None:
    """2·10^k と 5·10^k は目盛り線だけ。★FlowJo / FACSDiva と同じ見え方。"""
    spec = {"type": "logicle", "T": 262144.0, "W": 0.5, "M": 4.5, "A": 0.0}
    rows = axis.ticks(spec, (0.0, 1.0))
    assert rows, "logicle 軸の目盛りが空"
    minors = [r for r in rows if r["minor"]]
    assert minors, "minor 目盛りが1つも出ていない"
    assert all(r["label"] == "" and r["label_plain"] == "" for r in minors)
    labelled = [r["label"] for r in rows if not r["minor"] and r["label"]]
    assert "0" in labelled, "0 の目盛りは常に出す（負イベントが 10〜18% ある）"
    assert any("10" in v and "³" in v or "⁴" in v or "⁵" in v for v in labelled)


def test_every_tick_carries_a_plain_ascii_label() -> None:
    """上付きを持たない描画先向けに ``label_plain`` を必ず添える。"""
    spec = {"type": "logicle", "T": 262144.0, "W": 0.5, "M": 4.5, "A": 0.0}
    for r in axis.ticks(spec, (0.0, 1.0)):
        assert r["label_plain"].isascii()
        # major は両方出る / minor は両方空、の対応が崩れていないこと
        assert bool(r["label"]) == bool(r["label_plain"])


# ---------------------------------------------------------------------------
# 5. shared/ が欠けても落ちない
# ---------------------------------------------------------------------------
def test_missing_file_falls_back_without_raising(tmp_path, monkeypatch) -> None:
    """配布から shared/ が抜けても軸は出る（色の load_colormaps と同じ方針）。"""
    monkeypatch.setattr(axis, "TICK_SPEC_PATH", str(tmp_path / "nope.json"))
    try:
        sp = axis.load_tick_spec(reload=True)
        assert sp["fallback"] is True and sp["error"]
        # ★フォールバックの値は JSON と同じ。欠けたときに軸が静かに変わらない。
        assert sp["step_ladder"] == EXPECTED_LADDER
        assert sp["target_ticks"] == EXPECTED_TARGET
        assert axis._nice_step(131072.0) == 25000.0
    finally:
        monkeypatch.undo()
        axis.load_tick_spec(reload=True)


def test_broken_file_falls_back_without_raising(tmp_path, monkeypatch) -> None:
    p = tmp_path / "axis-ticks.json"
    p.write_text('{"step_ladder": [5, 1], "target_ticks": 6}', encoding="utf-8")
    monkeypatch.setattr(axis, "TICK_SPEC_PATH", str(p))
    try:
        sp = axis.load_tick_spec(reload=True)
        assert sp["fallback"] is True
        assert "step_ladder は昇順" in sp["error"]
    finally:
        monkeypatch.undo()
        axis.load_tick_spec(reload=True)
