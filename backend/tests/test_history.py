"""undo / redo（サーバ側のドキュメント状態）の受入テスト。

固定する要件（ユーザ要望と ★メモリ制約）:

1. 履歴の深さは 5。6回目を積むと**古い方から落ちる**（定数は
   ``core.history.MAX_HISTORY`` 1箇所）
2. undo → redo で状態が**完全一致**する（符号化したスナップショットのバイト比較）
3. 新しい操作をしたら future（redo）が消える
4. ★スナップショットに**イベント配列が1つも入らない**
   （到達可能オブジェクトを全部辿って ndarray が無いこと・``store.raw`` の
   配列が参照されていないこと・``approx_bytes`` がイベントデータの 1% 未満）
5. ゲートを復元したら**母集団の件数が再計算される**（マスクが古いまま残らない）
6. セッションを開く / リセットしたら履歴が消える

実データ（/Volumes/DATA/experiment_001）は要らない。``api.fcswrite.write_fcs`` で
合成 FCS（50000イベント × 6ch = 1.2MB）を tmp_path に書いて使う。
"""

from __future__ import annotations

import sys
from typing import Any, Iterator

import numpy as np
import pytest

from core import history as core_history

# ---------------------------------------------------------------------------
# 合成 FCS（実データ非依存）
# ---------------------------------------------------------------------------
N_SYN = 50_000
SYN_CHANNELS = ["FSC-A", "SSC-A", "APC-A", "PE-A", "BV711-A", "Time"]
#: 生データのバイト数（float32）。★履歴のサイズと比べる基準
SYN_RAW_BYTES = N_SYN * len(SYN_CHANNELS) * 4


@pytest.fixture(scope="module")
def syn_fcs(tmp_path_factory) -> str:
    """(50000, 6) の合成 FCS を1本書き出してパスを返す。"""
    from api.fcswrite import write_fcs

    rng = np.random.default_rng(20260730)
    n = N_SYN
    data = np.column_stack([
        rng.normal(60_000, 12_000, n),          # FSC-A
        rng.normal(45_000, 10_000, n),          # SSC-A
        rng.normal(1_500, 600, n),              # APC-A
        rng.normal(900, 400, n),                # PE-A
        rng.normal(700, 300, n),                # BV711-A
        np.linspace(0, 30_000, n),              # Time
    ]).astype(np.float32)
    chans = [{"name": c, "pnr": 262144} for c in SYN_CHANNELS]
    buf = write_fcs(data, chans)
    p = tmp_path_factory.mktemp("history") / "syn.fcs"
    p.write_bytes(buf)
    return str(p)


@pytest.fixture(scope="module")
def client(api_client, syn_fcs) -> Iterator[Any]:
    """合成 FCS を1本開いた TestClient。履歴は空から始める。"""
    from api import deps

    r = api_client.post("/api/session/open",
                        json={"paths": [syn_fcs], "sample_ids": {syn_fcs: "syn"}})
    assert r.status_code == 200, r.text
    deps.clear_history()
    yield api_client
    deps.clear_history()


@pytest.fixture(autouse=True)
def clean_session(client) -> Iterator[None]:
    """各テストの前に**ゲート・補正・ターゲット名・履歴だけ**初期化する。

    ``close_samples=False`` なので合成 FCS は開いたまま（=再パースしない）。
    """
    from api import deps

    client.post("/api/session/reset?close_samples=false")
    deps.clear_history()
    yield


# ---------------------------------------------------------------------------
# 小道具
# ---------------------------------------------------------------------------
def _ok(resp, where: str = ""):
    assert resp.status_code == 200, f"{where}: {resp.status_code} {resp.text[:400]}"
    return resp


def _rect(gid: str, x0: float, x1: float, y0: float, y1: float,
          name: str | None = None, parent: str | None = None) -> dict[str, Any]:
    return {"id": gid, "name": name or gid, "type": "rect",
            "channels": ["FSC-A", "SSC-A"], "parent": parent,
            "vertices": [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]}


def _create(client, gate: dict[str, Any]) -> dict[str, Any]:
    return _ok(client.post("/api/gates", json={"gate": gate}),
               f"create {gate['id']}").json()


def _hist(client) -> dict[str, Any]:
    return _ok(client.get("/api/history"), "GET /api/history").json()


def _snapshot_text() -> str:
    """いまの状態を core.history が保持する形（JSON テキスト）で取る。"""
    from api import deps

    return core_history.encode(
        core_history.snapshot(deps.get_store(), deps.get_state()))


def _reachable(root: Any, limit: int = 200_000) -> list[Any]:
    """dict / list / tuple / set / ``__dict__`` を辿って到達できる全オブジェクト。"""
    out: list[Any] = []
    seen: set[int] = set()
    stack = [root]
    while stack and len(out) < limit:
        obj = stack.pop()
        oid = id(obj)
        if oid in seen:
            continue
        seen.add(oid)
        out.append(obj)
        if isinstance(obj, dict):
            stack.extend(obj.keys())
            stack.extend(obj.values())
        elif isinstance(obj, (list, tuple, set, frozenset)):
            stack.extend(obj)
        elif not isinstance(obj, (str, bytes, int, float, bool, type(None))):
            d = getattr(obj, "__dict__", None)
            if isinstance(d, dict):
                stack.append(d)
    return out


# ---------------------------------------------------------------------------
# core.history 単体（FCS も API も要らない）
# ---------------------------------------------------------------------------
def test_limit_constant_is_five_in_one_place():
    """★上限は定数1箇所（ユーザ要望: 5回分）。"""
    assert core_history.MAX_HISTORY == 5


def test_plain_rejects_event_sized_arrays():
    """★イベント配列を snapshot に入れようとしたら気付けること。"""
    big = np.zeros(50_000, dtype=np.float32)
    with pytest.raises(core_history.HistoryError):
        core_history.plain(big)
    # 12×12 の補正行列は通る（list に落ちる。ndarray への参照は残らない）
    S = np.eye(12)
    out = core_history.plain(S)
    assert isinstance(out, list) and isinstance(out[0], list)
    assert not any(isinstance(o, np.ndarray) for o in _reachable(out))


def test_plain_rejects_bytes():
    with pytest.raises(core_history.HistoryError):
        core_history.plain(b"\x00\x01")


def test_history_limit_drops_oldest_and_keeps_labels():
    """core.History だけで上限5の振る舞いを固定する（状態は偽物で十分）。"""
    box = {"n": 0}
    hist = core_history.History(
        capture=lambda: {"n": box["n"]},
        apply=lambda snap: box.update(n=snap["n"]) or {},
        limit=core_history.MAX_HISTORY)
    for i in range(1, 8):                      # 7回変更する
        hist.push(f"op{i}")
        box["n"] = i
    assert hist.past_labels() == ["op3", "op4", "op5", "op6", "op7"]
    assert len(hist.past_labels()) == core_history.MAX_HISTORY
    # 5回は戻れて、6回目は None
    for _ in range(5):
        assert hist.undo() is not None
    assert hist.undo() is None
    assert box["n"] == 2                       # op3 の直前の状態まで戻った
    assert hist.future_labels()[0] == "op3"    # 次に redo されるのが先頭


# ---------------------------------------------------------------------------
# ★メモリ: イベント配列を持たない
# ---------------------------------------------------------------------------
def test_snapshot_holds_no_event_arrays(client):
    """★履歴の中に ndarray も store.raw への参照も1つも無い。"""
    from api import deps

    for i in range(1, 4):
        _create(client, _rect(f"g{i}", 0, 100_000 * i, 0, 100_000))
    _ok(client.put("/api/channels/labels",
                   json={"channel": "APC-A", "target": "CD4"}))

    hist = deps.get_history()
    objs = _reachable(hist)
    assert not any(isinstance(o, np.ndarray) for o in objs), \
        "履歴から ndarray に到達できてはいけない"

    raw = deps.get_store().raw("syn")
    raw_ids = {id(raw), id(raw.base) if raw.base is not None else 0}
    assert not (raw_ids & {id(o) for o in objs}), \
        "履歴が EventStore のイベント配列を参照している"

    # 各エントリの中身は JSON テキストだけ（=構造的に参照を持てない）
    for entry in hist._past:                                   # noqa: SLF001 - 検証
        assert isinstance(entry.text, str)
        snap = entry.snapshot()
        assert set(snap) >= {"gates", "comp", "channel_targets"}
        for o in _reachable(snap):
            assert isinstance(o, (dict, list, str, int, float, bool, type(None))), \
                f"素の型以外が snapshot に入っている: {type(o).__name__}"


def test_approx_bytes_is_kilobytes_not_megabytes(client, capsys):
    """★approx_bytes を実測して返す。イベントデータの 1% 未満であること。"""
    for i in range(1, 7):                       # 上限を超える6回
        _create(client, _rect(f"g{i}", 0, 50_000 + 1_000 * i, 0, 90_000))

    h = _hist(client)
    assert h["limit"] == core_history.MAX_HISTORY == 5
    assert len(h["past"]) == 5
    assert h["approx_bytes"] > 0
    assert h["approx_bytes"] < SYN_RAW_BYTES // 100, (
        f"履歴 {h['approx_bytes']} バイトが生データ {SYN_RAW_BYTES} の 1% を超えた")
    assert h["approx_bytes"] < 200_000          # 数十KB を大きく超えない
    assert h["holds_event_data"] is False
    print(f"\n[実測] approx_bytes={h['approx_bytes']} "
          f"({h['approx_kb']} KB) / raw={SYN_RAW_BYTES} バイト, "
          f"entries={h['n_entries']}")


def test_history_does_not_grow_event_memory(client):
    """★undo しても /api/session/memory のイベント側が増えない。"""
    before = _ok(client.get("/api/session/memory")).json()
    for i in range(1, 4):
        _create(client, _rect(f"g{i}", 0, 60_000, 0, 60_000))
    _ok(client.post("/api/history/undo"))
    after = _ok(client.get("/api/session/memory")).json()
    assert after["raw_bytes"] == before["raw_bytes"] == SYN_RAW_BYTES
    assert after["comped_bytes"] == before["comped_bytes"]
    assert after["n_samples"] == before["n_samples"]


# ---------------------------------------------------------------------------
# 上限5 / undo / redo
# ---------------------------------------------------------------------------
def test_six_gates_then_five_undos_then_cannot_undo(client):
    """★6回作って5回 undo、6回目は「これ以上戻せない」。"""
    for i in range(1, 7):
        _create(client, _rect(f"g{i}", 0, 40_000 + 1_000 * i, 0, 80_000))
    assert len(_ok(client.get("/api/gates")).json()["gates"]) == 6

    labels = []
    for k in range(5):
        d = _ok(client.post("/api/history/undo"), f"undo {k}").json()
        labels.append(d["label"])
        assert d["ok"] is True and d["direction"] == "undo"

    assert labels == ["ゲート追加: g6", "ゲート追加: g5", "ゲート追加: g4",
                      "ゲート追加: g3", "ゲート追加: g2"]
    # g1 を作った時点の履歴は上限で落ちているので g1 は残る
    assert [g["id"] for g in _ok(client.get("/api/gates")).json()["gates"]] == ["g1"]

    h = _hist(client)
    assert h["can_undo"] is False and h["can_redo"] is True
    r = client.post("/api/history/undo")
    assert r.status_code == 400
    err = r.json()["error"]
    assert err["code"] == "NOTHING_TO_UNDO"
    assert "これ以上戻せない" in err["message"]


def test_undo_then_redo_is_exact_roundtrip(client):
    """★undo → redo で完全一致（符号化したスナップショットのバイト比較）。"""
    _create(client, _rect("g1", 0, 60_000, 0, 60_000, name="P1"))
    before = _snapshot_text()

    _create(client, _rect("g2", 10_000, 50_000, 10_000, 50_000,
                          name="P2", parent="g1"))
    _ok(client.put("/api/channels/labels",
                   json={"channel": "APC-A", "target": "CD4"}))
    after = _snapshot_text()
    assert after != before

    d = _ok(client.post("/api/history/undo")).json()
    assert d["label"] == "ターゲット名変更: APC-A"
    _ok(client.post("/api/history/undo"))
    assert _snapshot_text() == before          # ★完全一致

    _ok(client.post("/api/history/redo"))
    _ok(client.post("/api/history/redo"))
    assert _snapshot_text() == after           # ★完全一致
    labels = _hist(client)["past"]
    assert labels[-2:] == ["ゲート追加: P2", "ターゲット名変更: APC-A"]


def test_new_change_clears_future(client):
    """★undo 後に新しい操作をしたら redo は消える。"""
    _create(client, _rect("g1", 0, 60_000, 0, 60_000))
    _create(client, _rect("g2", 0, 30_000, 0, 30_000))
    _ok(client.post("/api/history/undo"))
    assert _hist(client)["can_redo"] is True

    _create(client, _rect("g9", 0, 20_000, 0, 20_000))
    h = _hist(client)
    assert h["can_redo"] is False and h["future"] == []
    r = client.post("/api/history/redo")
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "NOTHING_TO_REDO"


def test_clear_endpoint_empties_history(client):
    _create(client, _rect("g1", 0, 60_000, 0, 60_000))
    d = _ok(client.post("/api/history/clear")).json()
    assert d["cleared"] >= 1
    h = _hist(client)
    assert h["can_undo"] is False and h["can_redo"] is False
    assert h["approx_bytes"] < 1_000


# ---------------------------------------------------------------------------
# ★件数の再計算
# ---------------------------------------------------------------------------
def test_counts_recomputed_after_gate_restore(client):
    """★ゲートを復元したら母集団の件数が再計算される（マスクが古いまま残らない）。"""
    from api import deps

    wide = _create(client, _rect("g1", 0, 200_000, 0, 200_000, name="P1"))
    n_wide = wide["counts"]["syn"]["n"]
    assert n_wide > 40_000                      # ほぼ全イベント

    narrow = _ok(client.put("/api/gates/g1", json={
        "gate": _rect("g1", 55_000, 65_000, 40_000, 50_000, name="P1")})).json()
    n_narrow = narrow["counts"]["syn"]["n"]
    assert 0 < n_narrow < n_wide // 2

    d = _ok(client.post("/api/history/undo")).json()
    assert d["label"] == "ゲート変更: P1"
    # 1. undo のレスポンスが再計算済みの件数を返す
    assert d["counts"]["syn"]["g1"]["n"] == n_wide
    # 2. store のマスク自体も作り直されている（古い narrow のままではない）
    mask = deps.get_store().get_mask("syn", "g1")
    assert mask is not None and int(mask.sum()) == n_wide
    # 3. 別経路（統計）でも同じ数字
    st = _ok(client.post("/api/stats", json={"sample_ids": ["syn"],
                                             "channels": ["APC-A"]})).json()
    row = next(r for r in st["rows"] if r.get("gate_id") == "g1")
    assert row["n"] == n_wide

    d2 = _ok(client.post("/api/history/redo")).json()
    assert d2["counts"]["syn"]["g1"]["n"] == n_narrow


def test_restore_recomputes_only_changed_gates(client):
    """★変わったゲートだけ作り直す（イベント数が多い FCS でここが効く）。"""
    _create(client, _rect("g1", 0, 200_000, 0, 200_000, name="P1"))
    _create(client, _rect("g2", 40_000, 80_000, 30_000, 60_000, name="P2",
                          parent="g1"))
    _ok(client.put("/api/gates/g2", json={
        "gate": _rect("g2", 50_000, 70_000, 40_000, 55_000, name="P2",
                      parent="g1")}))

    d = _ok(client.post("/api/history/undo")).json()
    assert d["changed_gates"] == ["g2"]        # g1 は触らない
    assert d["comp_changed"] is False
    assert d["recount"] == "changed"
    # 件数は両方返る（g1 はキャッシュから、g2 は作り直し）
    assert set(d["counts"]["syn"]) == {"g1", "g2"}

    # ★補正を戻すときはマスクが全部捨てられる（古い統計は残らない）。
    #   全サンプル分の補正済み配列を一度に作らないよう、件数は遅延させる。
    S = np.eye(3)
    S[0, 1] = 0.1
    _ok(client.put("/api/comp", json={"channels": ["APC-A", "PE-A", "BV711-A"],
                                      "matrix": S.tolist(), "source": "manual"}))
    d2 = _ok(client.post("/api/history/undo")).json()
    assert d2["comp_changed"] is True
    assert d2["changed_gates"] == []
    assert d2["recount"] == "deferred"
    assert d2["counts"] == {}
    from api import deps
    assert deps.get_store().memory_report()["n_masks"] == 0   # 古いマスクは無い
    # 次の統計要求で計算し直される（古い値が出ない）
    st = _ok(client.post("/api/stats", json={"sample_ids": ["syn"],
                                             "channels": ["APC-A"]})).json()
    assert any(r.get("gate_id") == "g2" for r in st["rows"])


def test_undo_delete_restores_children_and_counts(client):
    """親を消して undo すると子孫も件数付きで戻る。"""
    _create(client, _rect("g1", 0, 200_000, 0, 200_000, name="P1"))
    child = _create(client, _rect("g2", 50_000, 70_000, 35_000, 55_000,
                                  name="P2", parent="g1"))
    n_child = child["counts"]["syn"]["n"]
    assert n_child > 0

    d = _ok(client.delete("/api/gates/g1")).json()
    assert sorted(d["deleted"]) == ["g1", "g2"]
    assert _ok(client.get("/api/gates")).json()["gates"] == []

    u = _ok(client.post("/api/history/undo")).json()
    assert u["label"] == "ゲート削除: P1 (+子孫1件)"
    ids = [g["id"] for g in _ok(client.get("/api/gates")).json()["gates"]]
    assert ids == ["g1", "g2"]                  # 挿入順も戻る
    assert u["counts"]["syn"]["g2"]["n"] == n_child


# ---------------------------------------------------------------------------
# 補正行列 / ターゲット名
# ---------------------------------------------------------------------------
def test_undo_restores_compensation_matrix(client):
    """★補正の PUT を undo すると comp_key と行列が元に戻る。"""
    names = ["APC-A", "PE-A", "BV711-A"]
    S = np.eye(3)
    S[0, 1] = 0.12
    S[1, 2] = 0.05
    r = _ok(client.put("/api/comp", json={"channels": names,
                                          "matrix": S.tolist(),
                                          "source": "manual",
                                          "notes": "test"}), "PUT /api/comp").json()
    key = r["comp_key"]
    assert key != "raw"
    assert _hist(client)["past"][-1] == "補正を適用: 手入力 (3ch)"

    d = _ok(client.post("/api/history/undo")).json()
    assert d["label"] == "補正を適用: 手入力 (3ch)"
    assert d["state"]["comp_key"] == "raw"
    got = _ok(client.get("/api/comp")).json()
    assert got["comp_key"] == "raw" and got["matrix"] is None
    assert got["source"] == "none"

    d2 = _ok(client.post("/api/history/redo")).json()
    assert d2["state"]["comp_key"] == key
    got2 = _ok(client.get("/api/comp")).json()
    assert got2["comp_key"] == key
    assert np.allclose(np.asarray(got2["matrix"], dtype=float), S)
    assert got2["source"] == "manual"


def test_undo_gate_does_not_touch_compensation_cache(client):
    """ゲートの undo で補正キャッシュ（イベントデータ）を捨てさせない。"""
    names = ["APC-A", "PE-A", "BV711-A"]
    S = np.eye(3)
    S[0, 1] = 0.1
    _ok(client.put("/api/comp", json={"channels": names, "matrix": S.tolist(),
                                      "source": "manual"}))
    _create(client, _rect("g1", 0, 200_000, 0, 200_000))
    _create(client, _rect("g2", 0, 100_000, 0, 100_000))
    before = _ok(client.get("/api/session/memory")).json()
    assert before["comped_bytes"] > 0           # 補正済み配列が乗っている

    _ok(client.post("/api/history/undo"))       # g2 の追加を戻す
    after = _ok(client.get("/api/session/memory")).json()
    assert after["comp_key"] == before["comp_key"]
    assert after["comped_bytes"] == before["comped_bytes"], \
        "ゲートの undo で補正済み配列を捨ててはいけない（再計算が無駄）"


def test_undo_restores_channel_targets(client):
    """★ターゲット名（global / per_sample）が戻る。"""
    _ok(client.put("/api/channels/labels", json={"channel": "APC-A",
                                                 "target": "CD4"}))
    _ok(client.put("/api/channels/labels", json={"channel": "PE-A",
                                                 "target": "CD8",
                                                 "sample_id": "syn"}))
    h = _hist(client)
    assert h["past"] == ["ターゲット名変更: APC-A",
                         "ターゲット名変更: PE-A [syn]"]

    _ok(client.post("/api/history/undo"))
    labels = _ok(client.get("/api/channels/labels")).json()
    assert labels["global"] == {"APC-A": "CD4"}
    assert labels["per_sample"] == {}

    _ok(client.post("/api/history/undo"))
    labels = _ok(client.get("/api/channels/labels")).json()
    assert labels["global"] == {} and labels["per_sample"] == {}

    _ok(client.post("/api/history/redo"))
    labels = _ok(client.get("/api/channels/labels")).json()
    assert labels["global"] == {"APC-A": "CD4"}


# ---------------------------------------------------------------------------
# セッション操作で履歴を捨てる
# ---------------------------------------------------------------------------
def test_session_reset_clears_history(client):
    _create(client, _rect("g1", 0, 60_000, 0, 60_000))
    assert _hist(client)["can_undo"] is True
    _ok(client.post("/api/session/reset?close_samples=false"))
    h = _hist(client)
    assert h["can_undo"] is False and h["can_redo"] is False


def test_opening_new_sample_clears_history(client, syn_fcs, tmp_path):
    """新しいサンプルを開いたら履歴を捨てる（開き直しだけなら残す）。"""
    _create(client, _rect("g1", 0, 60_000, 0, 60_000))
    assert _hist(client)["can_undo"] is True

    # 同じファイルを開き直す（already_open）→ 履歴は残る
    _ok(client.post("/api/session/open", json={"paths": [syn_fcs]}))
    assert _hist(client)["can_undo"] is True

    # 別ファイルとして開く → 履歴は消える
    import shutil
    other = tmp_path / "syn2.fcs"
    shutil.copyfile(syn_fcs, other)
    _ok(client.post("/api/session/open",
                    json={"paths": [str(other)],
                          "sample_ids": {str(other): "syn2"},
                          "skip_duplicates": False}))
    assert _hist(client)["can_undo"] is False
    client.delete("/api/session/samples/syn2")


# ---------------------------------------------------------------------------
# 記録フックの副作用
# ---------------------------------------------------------------------------
def test_failed_operation_leaves_no_history_entry(client):
    """壊れたゲート（未知の親）で 400 → 履歴は積まれない。"""
    _create(client, _rect("g1", 0, 60_000, 0, 60_000))
    n_before = len(_hist(client)["past"])
    bad = _rect("gx", 0, 1, 0, 1, parent="nope")
    r = client.post("/api/gates", json={"gate": bad})
    assert r.status_code == 400
    assert len(_hist(client)["past"]) == n_before

    r = client.put("/api/comp", json={"channels": ["APC-A"],
                                      "matrix": [[0.0]], "source": "manual"})
    assert r.status_code == 400                 # 対角 0 は受入不可
    assert len(_hist(client)["past"]) == n_before


def test_history_get_reports_size_and_scope(client):
    _create(client, _rect("g1", 0, 60_000, 0, 60_000))
    h = _hist(client)
    assert h["scope"] == ["gates", "compensation", "channel_targets"]
    assert h["next_undo"] == "ゲート追加: g1"
    assert h["next_redo"] is None
    assert h["last_error"] is None
    entry = h["entries"]["past"][0]
    assert entry["json_bytes"] > 0 and entry["bytes"] >= entry["json_bytes"]
    assert entry["n_gates"] == 0                # 追加**前**の状態が入っている
    assert h["memory"]["raw_bytes"] == SYN_RAW_BYTES


def test_snapshot_size_is_small_per_entry(client):
    """1エントリのサイズを実測して記録する（ゲート10個でも数KB）。"""
    from api import deps

    for i in range(10):
        _create(client, _rect(f"g{i}", 0, 60_000 + i, 0, 60_000))
    hist = deps.get_history()
    sizes = [len(e.text.encode("utf-8")) for e in hist._past]   # noqa: SLF001
    assert max(sizes) < 20_000, sizes
    assert hist.approx_bytes() == _hist(client)["approx_bytes"]
    print(f"\n[実測] JSON バイト/エントリ={sizes}, "
          f"approx_bytes={hist.approx_bytes()}")


def test_deep_bytes_counts_text(client):
    """approx_bytes が JSON テキストまで数えていること（getsizeof の再帰和）。"""
    from api import deps

    _create(client, _rect("g1", 0, 60_000, 0, 60_000))
    hist = deps.get_history()
    entry = hist._past[0]                                       # noqa: SLF001
    assert entry.nbytes > sys.getsizeof(entry.text) - 1
    assert hist.approx_bytes() >= entry.nbytes


# ---------------------------------------------------------------------------
# 状態を丸ごと差し替える経路（ワークスペース読込 / .Experiment 取込）
#
# ★ここが抜けていると、⌘Z 一回で「読み込む前 / 取り込む前」に戻ってしまい、
#   読み込んだゲートと補正行列が黙って消える（undo が破壊的になる）。
# ---------------------------------------------------------------------------
def test_workspace_load_clears_history(client, tmp_path):
    """apply=true の読込のあとは履歴が空（読込内容が undo で消えない）。"""
    _create(client, _rect("keep", 0, 60_000, 0, 60_000, name="KEEP"))
    ws = str(tmp_path / "ws_hist.json")
    _ok(client.post("/api/workspace/save", json={"path": ws}), "save")

    # 保存後に別のゲートを足す（＝履歴に1段積まれた状態で読み込む）
    _create(client, _rect("extra", 0, 70_000, 0, 70_000, name="EXTRA"))
    assert len(_hist(client)["past"]) >= 1

    r = _ok(client.post("/api/workspace/load", json={"path": ws}), "load").json()
    assert r["apply_report"]["history_cleared"] >= 1
    h = _hist(client)
    assert h["past"] == [] and h["can_undo"] is False, h

    # undo は 400 で、読み込んだ内容はそのまま残る
    assert client.post("/api/history/undo").status_code == 400
    ids = [g["id"] for g in _ok(client.get("/api/gates")).json()["gates"]]
    assert ids == ["keep"], ids


def test_workspace_load_then_new_gate_is_undoable(client, tmp_path):
    """読込のあとに引いたゲートは普通に1段だけ戻せる。"""
    ws = str(tmp_path / "ws_hist2.json")
    _create(client, _rect("base", 0, 60_000, 0, 60_000))
    _ok(client.post("/api/workspace/save", json={"path": ws}))
    _ok(client.post("/api/workspace/load", json={"path": ws}))

    _create(client, _rect("after", 0, 80_000, 0, 80_000))
    assert len(_hist(client)["past"]) == 1
    _ok(client.post("/api/history/undo"), "undo")
    ids = [g["id"] for g in _ok(client.get("/api/gates")).json()["gates"]]
    assert ids == ["base"], ids


def test_bdimport_clears_history_only_when_it_changes_state(client, monkeypatch):
    """取込がゲート／行列を差し替えたときだけ履歴を捨てる。

    ``.Experiment`` の実ファイルに依存しないよう、取込の読み取り部分だけ差し替える
    （履歴フックの有無を見るテストなので、中身は最小限の1ゲートでよい）。
    """
    from api import bdimport

    gate = {"id": "imported", "name": "P1", "type": "rect",
            "channels": ["FSC-A", "SSC-A"], "parent": None,
            "vertices": [[0, 0], [50_000, 0], [50_000, 50_000], [0, 50_000]],
            "space": "analysis", "applies_to": "all"}

    monkeypatch.setattr(bdimport.core_bdexp, "read_experiment",
                        lambda path: {"tubes": [], "warnings": [], "worksheet": "W",
                                      "plots": [], "gate_hierarchy": [],
                                      "spillover_per_tube": {}})
    monkeypatch.setattr(bdimport.core_bdexp, "to_workspace_gates",
                        lambda exp, m: [dict(gate)])
    monkeypatch.setattr(bdimport.os.path, "isfile", lambda p: True)

    _create(client, _rect("before", 0, 60_000, 0, 60_000, name="BEFORE"))
    assert len(_hist(client)["past"]) == 1

    r = _ok(client.post("/api/import/bdexperiment",
                        json={"path": "/dev/null/fake.Experiment",
                              "import_gates": True, "import_spillover": False,
                              "import_fcs": False}), "import").json()
    assert r["gate_ids"] == ["imported"], r
    assert r["history_cleared"] == 1, r
    assert _hist(client)["past"] == []
    assert client.post("/api/history/undo").status_code == 400
    ids = sorted(g["id"] for g in _ok(client.get("/api/gates")).json()["gates"])
    assert ids == ["before", "imported"], ids

    # 何も差し替えない取込（読むだけ）では履歴を消さない
    _create(client, _rect("after", 0, 70_000, 0, 70_000))
    r2 = _ok(client.post("/api/import/bdexperiment",
                         json={"path": "/dev/null/fake.Experiment",
                               "import_gates": False, "import_spillover": False,
                               "import_fcs": False})).json()
    assert r2["history_cleared"] == 0, r2
    assert len(_hist(client)["past"]) == 1
    _ok(client.post("/api/history/undo"), "undo after read-only import")
    ids = sorted(g["id"] for g in _ok(client.get("/api/gates")).json()["gates"])
    assert ids == ["before", "imported"], ids


def test_label_sync_does_not_create_a_history_step(client):
    """``sync:true`` の PUT は履歴に積まない（起動時の押し上げ用）。

    ★これが無いと、ブラウザを開くたびに「押しても意味の無い段」が1つ増え、
      深さ5のうち1段が毎回潰れる。
    """
    r = _ok(client.put("/api/channels/labels",
                       json={"global": {"APC-A": "CD4"}, "replace": True,
                             "sync": True}), "sync put").json()
    assert r["global"]["APC-A"] == "CD4"
    assert _hist(client)["past"] == [], _hist(client)

    # ユーザの編集（sync 無し）は今までどおり1段積んで戻せる
    _ok(client.put("/api/channels/labels",
                   json={"channel": "PE-A", "target": "CD8"}), "user put")
    assert len(_hist(client)["past"]) == 1
    _ok(client.post("/api/history/undo"), "undo")
    g = _ok(client.get("/api/channels/labels")).json()["global"]
    assert g.get("PE-A") in (None, ""), g
    assert g.get("APC-A") == "CD4", g          # 同期した分は残る
