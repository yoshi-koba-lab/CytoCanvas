"""チャネルのターゲット名（マーカー名）。

★このパネルの FCS は ``$PnS`` が ``$PnN`` と同じ文字列（"APC-A"）で、抗体の
  ターゲット名が入っていない。軸が "APC-A" のままでは読めないので、ユーザが
  "CD4" と付けられるようにした。**色素名（$PnN = 検出器名）は変更不可。**

固定する契約
------------
1. スコープは2段。セッション全体の既定 + サンプルごとの上書き。
   ★PerCP-Cy5.5 が CD45 のチューブと CD11b のチューブで違うので上書きは必須。
2. 空文字を渡すとターゲット名が消える（$PnN だけに戻る）。
3. ワークスペースに保存され、読み込みで復元する。**古い JSON も読める**。
4. 統計と書き出しは表示名 ``"CD4 (APC-A)"`` を持つ。生の $PnN は消さない。
"""

from __future__ import annotations

import csv
import io
import json

import pytest

from conftest import DISK_FCS_NAMES
from core import workspace as core_ws
from core.store import EventStore, format_channel_display, normalize_target

CD45_ID = "CD45PerCP-Cy5_5"
CD11B_ID = "CD11bPerCP-Cy5_5"
PERCP = "PerCP-Cy5.5-A"


def _ok(resp, where: str = ""):
    assert resp.status_code == 200, f"{where}: {resp.status_code} {resp.text[:400]}"
    return resp


# ---------------------------------------------------------------------------
# 正規化と表示名（実データ不要）
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("raw,want", [
    (None, ""),
    ("", ""),
    ("   ", ""),
    ("CD4", "CD4"),
    ("  CD4 \n", "CD4"),          # 改行は落とす（軸ラベルと CSV に出る）
    ("CD4\t5", "CD4 5"),
    ("CD45\x07", "CD45"),            # 制御文字は落とす
    ("x" * 200, "x" * 64),              # 長すぎるターゲット名は切る
])
def test_normalize_target(raw, want):
    assert normalize_target(raw) == want


@pytest.mark.parametrize("name,target,want", [
    ("APC-A", "CD4", "CD4 (APC-A)"),
    ("APC-A", "", "APC-A"),
    ("APC-A", None, "APC-A"),
    ("APC-A", "  ", "APC-A"),
    ("APC-A", "APC-A", "APC-A"),        # $PnS==$PnN のときに "APC-A (APC-A)" にしない
])
def test_format_channel_display(name, target, want):
    """★色素名は消さない。どの検出器で測ったかが CSV から消えると後から追えない。"""
    assert format_channel_display(name, target) == want


# ---------------------------------------------------------------------------
# EventStore（2段スコープの解決）
# ---------------------------------------------------------------------------
@pytest.fixture()
def labeled_store(data_dir):
    """CD45 / CD11b の2本だけ載せた使い捨て EventStore。"""
    st = EventStore()
    st.open(str(data_dir / "CD45PerCP-Cy5_5.fcs"), sample_id=CD45_ID)
    st.open(str(data_dir / "CD11bPerCP-Cy5_5.fcs"), sample_id=CD11B_ID)
    yield st
    st.clear()


@pytest.mark.realdata
def test_store_default_target_is_empty(labeled_store):
    """★この FCS は $PnS == $PnN なので既定のターゲット名は空。"""
    meta = labeled_store.meta(CD45_ID)
    ch = next(c for c in meta.channels if c.name == PERCP)
    assert ch.stain == PERCP                      # $PnS に抗体名が入っていない
    lab = labeled_store.channel_label(CD45_ID, PERCP)
    assert lab == {"name": PERCP, "target": "", "display": PERCP, "source": "none"}


@pytest.mark.realdata
def test_store_per_sample_override_beats_global(labeled_store):
    """★同じ検出器がチューブごとに違う抗体（CD45 / CD11b）を見ている。"""
    labeled_store.set_channel_targets({PERCP: "汎用", "APC-A": "CD4"})
    labeled_store.set_channel_targets({PERCP: "CD45"}, CD45_ID)
    labeled_store.set_channel_targets({PERCP: "CD11b"}, CD11B_ID)

    assert labeled_store.channel_display(CD45_ID, PERCP) == f"CD45 ({PERCP})"
    assert labeled_store.channel_display(CD11B_ID, PERCP) == f"CD11b ({PERCP})"
    # 上書きの無いチャネルはセッション既定に落ちる
    assert labeled_store.channel_label(CD45_ID, "APC-A")["source"] == "global"
    assert labeled_store.channel_display(CD45_ID, "APC-A") == "CD4 (APC-A)"
    # $PnN は不変
    assert labeled_store.channel_names(CD45_ID) == labeled_store.channel_names(CD11B_ID)
    assert PERCP in labeled_store.channel_names(CD45_ID)


@pytest.mark.realdata
def test_store_empty_target_clears(labeled_store):
    labeled_store.set_channel_targets({"APC-A": "CD4"})
    labeled_store.set_channel_targets({PERCP: "CD45"}, CD45_ID)
    labeled_store.set_channel_targets({"APC-A": "  "})            # 空白のみ = 削除
    labeled_store.set_channel_targets({PERCP: ""}, CD45_ID)
    assert labeled_store.channel_targets() == {}
    assert labeled_store.per_sample_channel_targets() == {}
    assert labeled_store.channel_display(CD45_ID, "APC-A") == "APC-A"


@pytest.mark.realdata
def test_store_replace_and_clear(labeled_store):
    labeled_store.set_channel_targets({"APC-A": "CD4", "PE-A": "CD8"})
    labeled_store.set_channel_targets({"APC-A": "X"}, replace=True)
    assert labeled_store.channel_targets() == {"APC-A": "X"}
    labeled_store.clear_channel_labels()
    assert labeled_store.channel_targets() == {}


@pytest.mark.realdata
def test_store_labels_survive_close_and_reopen(labeled_store, data_dir):
    """開き直しのたびに付け直させない（ワークスペース読込・reload 用）。"""
    labeled_store.set_channel_targets({PERCP: "CD45"}, CD45_ID)
    labeled_store.close(CD45_ID)
    labeled_store.open(str(data_dir / "CD45PerCP-Cy5_5.fcs"), sample_id=CD45_ID)
    assert labeled_store.channel_display(CD45_ID, PERCP) == f"CD45 ({PERCP})"


# ---------------------------------------------------------------------------
# ワークスペース（後方互換）
# ---------------------------------------------------------------------------
def _doc_with_markers() -> dict:
    doc = core_ws.new_document("labels")
    doc["samples"] = [
        {"id": "s6", "path": "/x/CD45.fcs", "channel_markers": {PERCP: "CD45"}},
        {"id": "s7", "path": "/x/CD11b.fcs", "channel_markers": {PERCP: "CD11b"}},
    ]
    doc["channels"] = [{"name": "APC-A", "marker": "CD4", "display": None,
                        "range": None}]
    return doc


def test_workspace_accepts_channel_markers():
    assert core_ws.validate(_doc_with_markers()) == []


def test_workspace_channel_markers_extracts_both_scopes():
    g, per = core_ws.channel_markers(_doc_with_markers())
    assert g == {"APC-A": "CD4"}
    assert per == {"s6": {PERCP: "CD45"}, "s7": {PERCP: "CD11b"}}


def test_workspace_old_document_has_no_markers():
    """★古い JSON（channel_markers も marker も無い）が読めること。"""
    doc = core_ws.new_document("old")
    doc["samples"] = [{"id": "s1", "path": "/x/a.fcs"}]
    doc["channels"] = [{"name": "APC-A", "marker": None, "display": None,
                        "range": None}]
    assert core_ws.validate(doc) == []
    assert core_ws.channel_markers(doc) == ({}, {})


@pytest.mark.parametrize("bad", [
    ["APC-A"],                       # 配列
    {"APC-A": 3},                    # 値が文字列でない
    {"": "CD4"},                  # キーが空
])
def test_workspace_rejects_broken_channel_markers(bad):
    doc = core_ws.new_document("bad")
    doc["samples"] = [{"id": "s1", "path": "/x/a.fcs", "channel_markers": bad}]
    errors = core_ws.validate(doc)
    assert any("channel_markers" in e for e in errors), errors


def test_workspace_roundtrip_keeps_channel_markers(tmp_path):
    doc = _doc_with_markers()
    p = tmp_path / "ws.fcsws.json"
    core_ws.save(doc, str(p))
    assert core_ws.load(str(p)) == doc
    assert "channel_markers" in json.loads(p.read_text(encoding="utf-8")
                                           )["samples"][0]


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------
#: 各テストの開始時に必ずこの状態にする（テストの実行順に依存させない）
BASE_GLOBAL = {"APC-A": "CD4"}
BASE_PER_SAMPLE = {CD45_ID: {PERCP: "CD45"}, CD11B_ID: {PERCP: "CD11b"}}


@pytest.fixture(scope="module")
def opened_session(api_client, data_dir):
    """実データ9本を開いたセッション（sample_id = ファイル名）。★読み取り専用。"""
    paths = [str(data_dir / n) for n in DISK_FCS_NAMES]
    ids = {p: n[:-4] for p, n in zip(paths, DISK_FCS_NAMES)}
    _ok(api_client.post("/api/session/open",
                        json={"paths": paths, "sample_ids": ids}), "session/open")
    return api_client


@pytest.fixture()
def labeled_session(opened_session):
    """ラベルを既知の状態に戻してから各テストに渡す（全置換）。"""
    _ok(opened_session.put("/api/channels/labels",
                           json={"replace": True, "global": dict(BASE_GLOBAL),
                                 "per_sample": {k: dict(v) for k, v
                                                in BASE_PER_SAMPLE.items()}}),
        "labels reset")
    return opened_session


@pytest.mark.realdata
def test_replace_can_clear_everything(labeled_session):
    """全置換で空にできる。$PnN だけの表示に戻る。"""
    d = _ok(labeled_session.put("/api/channels/labels",
                                json={"replace": True, "global": {},
                                      "per_sample": {}})).json()
    assert d["global"] == {}
    assert d["per_sample"] == {}
    assert PERCP in d["channels"] and "APC-A" in d["channels"]
    assert d["resolved"]["All"]["APC-A"]["display"] == "APC-A"
    assert d["resolved"][CD45_ID][PERCP]["display"] == PERCP


@pytest.mark.realdata
def test_put_single_channel_then_get(labeled_session):
    """1チャネルだけ変える（主な用途）。GET で返ること。"""
    _ok(labeled_session.put("/api/channels/labels",
                            json={"channel": "APC-R700-A", "target": "CD90"}))
    d = _ok(labeled_session.get("/api/channels/labels")).json()
    assert d["global"] == {"APC-A": "CD4", "APC-R700-A": "CD90"}
    assert d["resolved"]["All"]["APC-R700-A"] == {
        "name": "APC-R700-A", "target": "CD90",
        "display": "CD90 (APC-R700-A)", "source": "global"}
    # ★色素名は変わらない
    assert "APC-R700-A" in d["channels"]


@pytest.mark.realdata
def test_per_sample_override(labeled_session):
    """★CD45 のチューブと CD11b のチューブで同じ検出器の意味が違う。"""
    d = _ok(labeled_session.get("/api/channels/labels")).json()
    assert d["per_sample"] == BASE_PER_SAMPLE
    assert d["resolved"][CD45_ID][PERCP]["display"] == f"CD45 ({PERCP})"
    assert d["resolved"][CD45_ID][PERCP]["source"] == "sample"
    assert d["resolved"][CD11B_ID][PERCP]["display"] == f"CD11b ({PERCP})"
    # 上書きしていないサンプルは $PnN のまま。既定は生きている
    assert d["resolved"]["All"][PERCP]["display"] == PERCP
    assert d["resolved"][CD45_ID]["APC-A"]["display"] == "CD4 (APC-A)"


@pytest.mark.realdata
def test_empty_target_clears(labeled_session):
    """★空文字でターゲット名を消す（$PnN だけに戻る）。両スコープとも。"""
    d = _ok(labeled_session.put("/api/channels/labels",
                                json={"channel": "APC-A", "target": ""})).json()
    assert "APC-A" not in d["global"]
    assert d["resolved"]["All"]["APC-A"]["display"] == "APC-A"
    d = _ok(labeled_session.put("/api/channels/labels",
                                json={"sample_id": CD45_ID, "channel": PERCP,
                                      "target": ""})).json()
    assert CD45_ID not in d["per_sample"]
    assert d["resolved"][CD45_ID][PERCP]["display"] == PERCP
    assert d["per_sample"][CD11B_ID] == {PERCP: "CD11b"}     # 他は消えない


@pytest.mark.realdata
def test_unknown_channel_and_sample_are_rejected(labeled_session):
    r = labeled_session.put("/api/channels/labels",
                            json={"channel": "NOPE-A", "target": "X"})
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "UNKNOWN_CHANNEL"
    r = labeled_session.put("/api/channels/labels",
                            json={"sample_id": "zzz", "channel": "APC-A",
                                  "target": "X"})
    assert r.status_code == 404
    r = labeled_session.put("/api/channels/labels",
                            json={"sample_id": CD45_ID, "channel": "NOPE-A",
                                  "target": "X"})
    assert r.status_code == 400
    r = labeled_session.put("/api/channels/labels", json={})
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "NOTHING_TO_UPDATE"


@pytest.mark.realdata
def test_bulk_sync_keeps_labels_of_unopened_samples(labeled_session):
    """★クライアント全量を replace で同期する用途。

    今開いていないサンプルの上書きも 404 にせず預かる（開き直したときに効く）。
    気付けるように ``unknown_samples`` で報告する。
    """
    d = _ok(labeled_session.put("/api/channels/labels", json={
        "replace": True,
        "global": dict(BASE_GLOBAL),
        "per_sample": dict(BASE_PER_SAMPLE, closed_tube={"APC-A": "CD4"}),
    })).json()
    assert d["unknown_samples"] == ["closed_tube"]
    assert d["per_sample"]["closed_tube"] == {"APC-A": "CD4"}
    assert "closed_tube" not in d["resolved"]        # 載っていないので解決結果は無い


@pytest.mark.realdata
def test_session_samples_carry_targets(labeled_session):
    """/api/session/samples の channels[] に target/display が**足されている**。"""
    d = _ok(labeled_session.get("/api/session/samples")).json()
    s = next(x for x in d["samples"] if x["sample_id"] == CD45_ID)
    ch = {c["name"]: c for c in s["channels"]}
    assert ch[PERCP]["name"] == PERCP           # 既存キーはそのまま
    assert ch[PERCP]["display"] == f"CD45 ({PERCP})"
    assert ch["APC-A"]["target_source"] == "global"


@pytest.mark.realdata
def test_stats_carries_display_names(labeled_session):
    r = _ok(labeled_session.post("/api/stats", json={
        "sample_ids": [CD45_ID, CD11B_ID], "channels": [PERCP, "APC-A"],
        "include_root": True, "comp_key": "raw"}))
    d = r.json()
    assert d["channel_labels"][CD45_ID][PERCP]["display"] == f"CD45 ({PERCP})"
    assert d["channel_labels"][CD11B_ID][PERCP]["display"] == f"CD11b ({PERCP})"
    row = next(x for x in d["rows"] if x["sample_id"] == CD45_ID)
    # ★キーは生の $PnN のまま（下流を壊さない）。表示名は中に足す。
    assert set(row["channels"]) == {PERCP, "APC-A"}
    st = row["channels"][PERCP]
    assert st["channel"] == PERCP and st["target"] == "CD45"
    assert st["display"] == f"CD45 ({PERCP})"
    assert st["median"] is not None


@pytest.mark.realdata
def test_stats_csv_header_uses_display_name(labeled_session):
    """1サンプルなら曖昧さが無いので見出しがそのまま表示名になる。"""
    r = _ok(labeled_session.post("/api/export/stats", json={
        "sample_ids": [CD45_ID], "channels": [PERCP, "APC-A", "PE-A"],
        "include_root": True, "comp_key": "raw"}))
    head = next(csv.reader(io.StringIO(r.text)))
    assert f"CD45 ({PERCP}):median" in head
    assert "CD4 (APC-A):median" in head
    assert "PE-A:median" in head        # ターゲット名なし = 今までどおり


@pytest.mark.realdata
def test_stats_csv_marks_ambiguous_channel(labeled_session):
    """★サンプルで意味が違う検出器は見出しを $PnN のままにし target 列を足す。

    1つの見出しに CD45 と CD11b の2つの意味を持たせない。
    """
    r = _ok(labeled_session.post("/api/export/stats", json={
        "sample_ids": [CD45_ID, CD11B_ID], "channels": [PERCP, "APC-A"],
        "include_root": True, "comp_key": "raw"}))
    rows = list(csv.DictReader(io.StringIO(r.text)))
    assert f"{PERCP}:median" in rows[0]
    assert f"CD45 ({PERCP}):median" not in rows[0]
    by_sample = {x["sample_id"]: x for x in rows}
    assert by_sample[CD45_ID][f"{PERCP}:target"] == "CD45"
    assert by_sample[CD11B_ID][f"{PERCP}:target"] == "CD11b"
    assert "CD4 (APC-A):median" in rows[0]     # 一致している方は表示名になる


@pytest.mark.realdata
def test_event_csv_header_is_opt_in(labeled_session):
    """イベント CSV の見出しは既定で生の $PnN（下流のスクリプトを壊さない）。"""
    body = {"sample_id": CD45_ID, "channels": ["FSC-A", PERCP], "max_events": 3}
    r = _ok(labeled_session.post("/api/export/csv", json=body))
    assert next(csv.reader(io.StringIO(r.text))) == ["FSC-A", PERCP]
    r = _ok(labeled_session.post("/api/export/csv", json=dict(body, header="display")))
    assert next(csv.reader(io.StringIO(r.text))) == ["FSC-A", f"CD45 ({PERCP})"]


@pytest.mark.realdata
def test_export_png_bakes_display_names_into_axes(labeled_session):
    """★書き出した PNG の軸ラベルは画面と同じ表示名（ターゲット名を焼く）。

    PNG はピクセルなので文字列を直接読めない。同じプロットを
    「ターゲット名あり」「ターゲット名なし」で焼き、**バイト列が変わること**で
    軸ラベルが差し替わったことを見る（ターゲット名が無ければ $PnN のままなので、
    以前の出力と一致する = 後方互換であることも同時に確認できる）。
    """
    body = {"sample_id": CD45_ID,
            "x": {"channel": "APC-A"}, "y": {"channel": PERCP},
            "width": 400, "height": 400, "bins": 128}

    with_target = _ok(labeled_session.post("/api/export/png", json=body)).content
    assert with_target[:8] == b"\x89PNG\r\n\x1a\n"

    _ok(labeled_session.put("/api/channels/labels",
                            json={"replace": True, "global": {}, "per_sample": {}}))
    without = _ok(labeled_session.post("/api/export/png", json=body)).content
    assert without[:8] == b"\x89PNG\r\n\x1a\n"
    # 密度も配色も同じで軸ラベルだけが違うので、必ず別バイト列になる
    assert with_target != without, "軸ラベルに表示名が焼かれていない"


@pytest.mark.realdata
def test_workspace_roundtrip_restores_labels(labeled_session, tmp_path):
    """★保存 → リセット → 読込 で2段スコープとも戻ること。"""
    p = tmp_path / "labels.fcsws.json"
    _ok(labeled_session.post("/api/workspace/save", json={"path": str(p)}))
    doc = json.loads(p.read_text(encoding="utf-8"))
    assert {c["name"]: c["marker"] for c in doc["channels"]}["APC-A"] == "CD4"
    per = {s["id"]: s.get("channel_markers") for s in doc["samples"]}
    assert per[CD45_ID] == {PERCP: "CD45"} and per[CD11B_ID] == {PERCP: "CD11b"}

    _ok(labeled_session.post("/api/session/reset"))
    assert _ok(labeled_session.get("/api/channels/labels")).json()["global"] == {}

    _ok(labeled_session.post("/api/workspace/load",
                             json={"path": str(p), "apply": True}))
    d = _ok(labeled_session.get("/api/channels/labels")).json()
    assert d["global"]["APC-A"] == "CD4"
    assert d["per_sample"][CD45_ID] == {PERCP: "CD45"}
    assert d["resolved"][CD11B_ID][PERCP]["display"] == f"CD11b ({PERCP})"


@pytest.mark.realdata
def test_workspace_load_of_old_document_clears_labels(labeled_session, tmp_path):
    """★マーカーを持たない古い文書を読んでも落ちない（キーが無いだけ）。"""
    doc = core_ws.new_document("old")
    doc["samples"] = [{"id": "All", "path": "/x/All.fcs"}]
    doc["channels"] = [{"name": "APC-A", "marker": None, "display": None,
                        "range": None}]
    p = tmp_path / "old.fcsws.json"
    core_ws.save(doc, str(p))
    _ok(labeled_session.post("/api/workspace/load",
                             json={"path": str(p), "apply": True}))
    d = _ok(labeled_session.get("/api/channels/labels")).json()
    assert d["global"] == {} and d["per_sample"] == {}
