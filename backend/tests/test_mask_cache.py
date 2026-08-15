"""マスクキャッシュの世代管理・部分再計算・シングルトン生成の受入テスト。

ここで固定する要件:

1. ★補正を変えた瞬間に走っていた再計算が、**古い analysis space のマスク**を
   キャッシュに残さない（新しい comp_key の読み手が拾わない）。§3.1 の
   「マスクは analysis space の上の値」を、キャッシュの鍵の側で担保する
2. ★別の comp_key を明示指定した計算が、現在の comp_key のキャッシュを汚さない
3. 数えている最中にゲートが消えても 500 にしない（消えたゲートは載せない）
4. ゲートを1つ編集したとき、無関係な兄弟ゲートまで計算し直さない。
   プロット1枚のために全ゲートのマスクを展開しない
5. ``store.get_mask`` はイベント数ぶんの配列を2本作らない（bool ビューを返す）
6. シングルトン（store / state / history）は同時に初めて呼ばれても1個しかできない

実データ（/Volumes/DATA/experiment_001）は要らない。``api.fcswrite.write_fcs`` で
合成 FCS（20000イベント × 4ch）を書いて使う。
"""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Iterator

import numpy as np
import pytest

from api import deps
from core import gating
from core.store import EventStore

# ---------------------------------------------------------------------------
# 合成データ
# ---------------------------------------------------------------------------
SID = "mc"
N_SYN = 20_000
SYN_CHANNELS = ["FSC-A", "SSC-A", "APC-A", "PE-A"]

#: 補正行列（行=漏れ元, 列=検出器）。APC が PE 検出器に 0.35 漏れる。
#: 補正後の PE-A は PE - 0.35*APC になるので、PE 側のゲートの件数は必ず動く。
COMP_CHANNELS = ["APC-A", "PE-A"]
COMP_MATRIX = np.array([[1.0, 0.35], [0.0, 1.0]], dtype=np.float64)


@pytest.fixture(scope="module")
def syn_bytes() -> bytes:
    from api.fcswrite import write_fcs

    rng = np.random.default_rng(20260814)
    data = np.column_stack([
        rng.normal(60_000, 12_000, N_SYN),      # FSC-A
        rng.normal(45_000, 10_000, N_SYN),      # SSC-A
        rng.normal(1_500, 600, N_SYN),          # APC-A
        rng.normal(900, 400, N_SYN),            # PE-A
    ]).astype(np.float32)
    return write_fcs(data, [{"name": c, "pnr": 262144} for c in SYN_CHANNELS])


@pytest.fixture()
def store(syn_bytes: bytes) -> Iterator[EventStore]:
    """このテスト専用の EventStore。

    ★conftest の実データ store（session スコープ）をこのモジュール内では隠す。
      ここで見たいのはキャッシュの鍵の付き方だけなので合成データで足りるし、
      補正を差し替えるテストで共有 store を汚さない。api/deps の
      シングルトンにも触らない。
    """
    st = EventStore()
    st.open_bytes(syn_bytes, "syn.fcs", sample_id=SID)
    yield st
    st.clear()


def _rect(gid: str, ch: list[str], x0: float, x1: float, y0: float, y1: float,
          parent: str | None = None) -> dict[str, Any]:
    return {"id": gid, "name": gid, "type": "rect", "channels": ch,
            "parent": parent, "space": "analysis",
            "vertices": [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]}


def _tree() -> list[dict[str, Any]]:
    """親1（scatter）+ 子3（うち g2 だけが蛍光 = 補正の影響を受ける）。"""
    return [
        _rect("g1", ["FSC-A", "SSC-A"], 0, 200_000, 0, 200_000),
        _rect("g2", ["APC-A", "PE-A"], -1e6, 1e6, 700, 1e6, parent="g1"),
        _rect("g3", ["FSC-A", "SSC-A"], 50_000, 200_000, 0, 200_000, parent="g1"),
        _rect("g4", ["FSC-A", "SSC-A"], 0, 200_000, 40_000, 200_000, parent="g1"),
    ]


@pytest.fixture()
def state() -> deps.SessionState:
    """ゲートだけ入れたセッション状態（★シングルトンとは別物）。"""
    st = deps.SessionState()
    for g in _tree():
        st.gates[g["id"]] = g
    return st


@pytest.fixture(scope="module")
def client(api_client, syn_bytes: bytes, tmp_path_factory) -> Iterator[Any]:
    """合成 FCS を1本開いた TestClient（API 経由の経路を見るテスト用）。"""
    p = tmp_path_factory.mktemp("mask-cache") / "syn.fcs"
    p.write_bytes(syn_bytes)
    r = api_client.post("/api/session/open",
                        json={"paths": [str(p)], "sample_ids": {str(p): SID}})
    assert r.status_code == 200, r.text
    yield api_client


def _spy_apply_gate(monkeypatch, calls: list[str]) -> None:
    """``gating.apply_gate`` を呼ばれた gate_id を記録するだけの版に差し替える。"""
    real = gating.apply_gate

    def spy(store, sample_id, gate, parent_mask, comp_key, *, masks=None):
        calls.append(str(gate["id"]))
        return real(store, sample_id, gate, parent_mask, comp_key, masks=masks)

    monkeypatch.setattr(gating, "apply_gate", spy)


# ---------------------------------------------------------------------------
# 1. ★comp_key の世代（古い analysis space のマスクを見せない）
# ---------------------------------------------------------------------------
def test_stale_write_after_compensation_change_is_dropped(store):
    """set_compensation の**後**に着地した古いキーの書き込みは捨てる。"""
    mask = np.zeros(N_SYN, dtype=bool)
    mask[::2] = True
    old_key = store.comp_key

    store.set_compensation(COMP_MATRIX, COMP_CHANNELS)     # PUT /api/comp
    new_key = store.comp_key
    assert new_key != old_key

    store.put_mask(SID, "g2", mask, comp_key=old_key)      # 世代遅れの書き戻し
    assert store.get_mask(SID, "g2") is None, "古い空間のマスクが現在のキーで見えた"
    assert store.get_mask(SID, "g2", old_key) is None, "古いキーにも残さない"
    assert store.has_mask(SID, "g2") is False
    assert store.memory_report()["n_masks"] == 0          # メモリも増やさない

    store.put_mask(SID, "g2", mask, comp_key=new_key)      # 現在のキーなら載る
    got = store.get_mask(SID, "g2")
    assert got is not None and np.array_equal(got, mask)


def test_recompute_running_across_a_comp_change_does_not_poison_cache(
        monkeypatch, store, state):
    """★再計算の途中で補正が切り替わる、という並びを決定的に再現する。

    recompute は1ゲートずつ進む（ロックは持たない）。その途中で
    ``set_compensation`` が入ると、以後の put_mask は**古い comp_key で計算した
    マスク**をキャッシュ破棄の後に書き戻すことになる。ここでそれが新しい
    comp_key の読み手に見えないことを固定する。
    """
    old_key = store.comp_key
    gates = state.gate_list()
    real = gating.apply_gate
    swapped: list[str] = []

    def apply_then_swap(st, sample_id, gate, parent_mask, comp_key, *, masks=None):
        m = real(st, sample_id, gate, parent_mask, comp_key, masks=masks)
        if not swapped:                  # 最初の1ゲートを計算し終えた時点で
            swapped.append(st.set_compensation(COMP_MATRIX, COMP_CHANNELS))
        return m

    monkeypatch.setattr(gating, "apply_gate", apply_then_swap)
    stale = gating.recompute(store, SID, gates, old_key)   # 古いキーのまま走り切る
    monkeypatch.undo()

    new_key = store.comp_key
    assert new_key == swapped[0] != old_key
    assert set(stale) == {"g1", "g2", "g3", "g4"}          # 全ゲート分 put_mask 済み
    for gid in stale:
        assert store.get_mask(SID, gid) is None, f"{gid}: 古いマスクが残った"

    # 新しい comp_key で数え直すと、古い空間の数字とは違う（蛍光ゲート）
    fresh = deps.compute_masks(store, state, SID, new_key)
    assert int(fresh["g2"].sum()) != int(stale["g2"].sum())


def test_explicit_comp_key_does_not_poison_current_cache(store, state):
    """別の comp_key を指定した計算が、現在のキーのキャッシュを書き換えない。"""
    raw_key = store.comp_key
    store.set_compensation(COMP_MATRIX, COMP_CHANNELS)
    key = store.comp_key

    counts = deps.gate_counts(store, state, SID, key)
    raw_masks = deps.compute_masks(store, state, SID, raw_key)   # 明示指定
    assert int(raw_masks["g2"].sum()) != counts["g2"]["n"], "補正が効いていない"

    again = deps.gate_counts(store, state, SID, key)
    assert again == counts, "現在のキーの統計が別のキーの計算で書き換わった"


def test_invalidate_masks_drops_the_gate_and_its_descendants(store, state):
    """ゲートの形が変われば、どの補正の下のマスクも無効（子孫も含む）。"""
    deps.gate_counts(store, state, SID, store.comp_key)
    assert store.has_mask(SID, "g1") and store.has_mask(SID, "g3")

    n = store.invalidate_masks(SID, "g1")
    assert n == 4                                   # g1 と子孫3つ
    assert store.memory_report()["n_masks"] == 0


# ---------------------------------------------------------------------------
# 2. ★数えている最中にゲートが消えても落ちない
# ---------------------------------------------------------------------------
def test_gate_counts_skips_a_gate_deleted_during_computation(monkeypatch,
                                                             store, state):
    """マスクを作っている間に消えたゲートは、数えずに飛ばす（KeyError にしない）。"""
    real = deps.compute_masks

    def racy(*args, **kwargs):
        masks = real(*args, **kwargs)
        state.gates.pop("g3", None)      # 再計算の裏で DELETE /api/gates/g3 が通った
        return masks

    monkeypatch.setattr(deps, "compute_masks", racy)
    counts = deps.gate_counts(store, state, SID, store.comp_key)

    assert "g3" not in counts, "消えたゲートを数えてはいけない"
    assert {"g1", "g2", "g4"} <= set(counts)
    assert counts["g2"]["n"] > 0


def test_recompute_endpoint_survives_a_gate_deleted_midway(client, monkeypatch):
    """★POST /api/gates/recompute が KeyError → 500 にならない（唯一の露出経路）。"""
    for g in (_rect("g1", ["FSC-A", "SSC-A"], 0, 200_000, 0, 200_000),
              _rect("g2", ["FSC-A", "SSC-A"], 50_000, 200_000, 0, 200_000,
                    parent="g1")):
        r = client.post("/api/gates", json={"gate": g})
        assert r.status_code == 200, r.text

    real = deps.compute_masks

    def racy(*args, **kwargs):
        masks = real(*args, **kwargs)
        deps.get_state().gates.pop("g2", None)   # 再計算の裏で DELETE が通った
        return masks

    monkeypatch.setattr(deps, "compute_masks", racy)
    r = client.post("/api/gates/recompute", json={"sample_ids": [SID]})
    assert r.status_code == 200, r.text
    counts = r.json()["counts"][SID]
    assert "g1" in counts and "g2" not in counts


# ---------------------------------------------------------------------------
# 3. ★部分再計算（1ゲートの編集で全ゲートを計算し直さない）
# ---------------------------------------------------------------------------
def test_editing_one_gate_does_not_recompute_siblings(monkeypatch, store, state):
    key = store.comp_key
    before = deps.gate_counts(store, state, SID, key)     # 全ゲートをキャッシュに載せる

    # g3 を編集した（= api/gates.py の PUT が invalidate_masks を呼んだ）状態にする
    state.gates["g3"] = _rect("g3", ["FSC-A", "SSC-A"], 60_000, 200_000,
                              0, 200_000, parent="g1")
    deps.sync_gate_parents(store, state)
    store.invalidate_masks(SID, "g3")

    calls: list[str] = []
    _spy_apply_gate(monkeypatch, calls)
    after = deps.gate_counts(store, state, SID, key)

    assert calls == ["g3"], f"無関係なゲートまで計算し直した: {calls}"
    assert after["g3"]["n"] < before["g3"]["n"]           # 狭めたぶん減る
    for gid in ("g1", "g2", "g4"):
        assert after[gid] == before[gid]                 # 兄弟はキャッシュのまま


def test_mask_for_computes_only_the_requested_branch(monkeypatch, store, state):
    """1枚のプロットのために木全体を回さない（祖先だけは要る）。"""
    for gid in list(state.gates):
        store.invalidate_masks(SID, gid)                 # キャッシュを空にする

    calls: list[str] = []
    _spy_apply_gate(monkeypatch, calls)
    m = deps.mask_for(store, state, SID, "g3", store.comp_key)

    assert calls == ["g1", "g3"], f"要らないゲートまで計算した: {calls}"
    assert int(m.sum()) > 0


def test_mask_for_unpacks_only_the_requested_gate(monkeypatch, store, state):
    """キャッシュに全部載っていても、展開するのは要求されたゲートだけ。"""
    key = store.comp_key
    deps.gate_counts(store, state, SID, key)             # 全ゲートを載せる

    calls: list[str] = []
    real_get = store.get_mask

    def spy(sample_id: str, gate_id: str, comp_key: str | None = None):
        calls.append(str(gate_id))
        return real_get(sample_id, gate_id, comp_key)

    monkeypatch.setattr(store, "get_mask", spy)
    deps.mask_for(store, state, SID, "g2", key)
    assert calls == ["g2"], f"他のゲートのマスクまで展開した: {calls}"


def test_mask_for_still_rejects_a_gate_that_does_not_apply(store, state):
    """want で絞っても applies_to の判定は変わらない。"""
    state.gates["g2"] = dict(state.gates["g2"], applies_to=["other"])
    with pytest.raises(deps.ApiError) as e:
        deps.mask_for(store, state, SID, "g2", store.comp_key)
    assert e.value.detail["code"] == "GATE_NOT_APPLICABLE"


def test_partial_recompute_matches_a_full_recompute(store, state, syn_bytes):
    """一部だけ作り直した件数が、キャッシュ無しの全計算と一致する。"""
    key = store.comp_key
    deps.gate_counts(store, state, SID, key)
    store.invalidate_masks(SID, "g2")           # g2 だけ作り直し、他はキャッシュ
    cached = deps.gate_counts(store, state, SID, key)

    clean = EventStore()                        # キャッシュを1つも持たない別の store
    clean.open_bytes(syn_bytes, "syn.fcs", sample_id=SID)
    try:
        full = gating.recompute(clean, SID, state.gate_list(), key)
    finally:
        clean.clear()
    assert set(cached) == set(full)
    for gid, c in cached.items():
        assert c["n"] == int(full[gid].sum()), gid


# ---------------------------------------------------------------------------
# 4. ★get_mask はコピーを2本作らない
# ---------------------------------------------------------------------------
def test_get_mask_returns_a_bool_view(store):
    mask = np.zeros(N_SYN, dtype=bool)
    mask[::3] = True
    store.put_mask(SID, "g1", mask)

    got = store.get_mask(SID, "g1")
    assert got is not None
    assert got.dtype == np.bool_
    assert np.array_equal(got, mask)
    # unpackbits の結果を bool として見ているだけ（astype でもう1本作らない）
    assert got.base is not None

    got[:] = False                       # 呼び出し側が書き換えてもキャッシュは無傷
    again = store.get_mask(SID, "g1")
    assert np.array_equal(again, mask)


# ---------------------------------------------------------------------------
# 5. ★シングルトンの二重生成
# ---------------------------------------------------------------------------
def _assert_built_once(monkeypatch, holder: Any, attr: str, cls: type,
                       factory: Any) -> None:
    """__init__ を遅くして、同時に初めて呼ばれても1個しかできないことを見る。

    ロックが無ければ、生成中に入った別スレッドがもう1個作って、
    負けた方に読み込んだデータが黙って消える。
    """
    original = getattr(holder, attr)
    real_init = cls.__init__

    def slow_init(self, *a, **kw):
        real_init(self, *a, **kw)
        time.sleep(0.02)                 # 生成中の窓を広げる

    try:
        monkeypatch.setattr(cls, "__init__", slow_init)
        setattr(holder, attr, None)
        with ThreadPoolExecutor(max_workers=8) as ex:
            got = [f.result() for f in [ex.submit(factory) for _ in range(8)]]
        assert len({id(x) for x in got}) == 1, f"{cls.__name__} が複数できた"
        assert getattr(holder, attr) is got[0]
    finally:
        monkeypatch.undo()
        setattr(holder, attr, original)  # ★他のテストが使っている実体に戻す


def test_get_store_builds_one_instance(monkeypatch):
    from core import store as core_store

    _assert_built_once(monkeypatch, core_store, "_STORE", EventStore,
                       core_store.get_store)


def test_get_state_builds_one_instance(monkeypatch):
    _assert_built_once(monkeypatch, deps, "_STATE", deps.SessionState,
                       deps.get_state)


def test_get_history_builds_one_instance(monkeypatch):
    from core import history as core_history

    _assert_built_once(monkeypatch, deps, "_HISTORY", core_history.History,
                       deps.get_history)
