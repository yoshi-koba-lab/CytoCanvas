"""/api/history/* — undo / redo（サーバ側のドキュメント状態）。

対象は**サーバが持っている状態**だけ:
ゲート / 補正行列 / チャネルのターゲット名。
タイル配置（レイアウト）はクライアント側の履歴（frontend/src/store/layout.ts）が持つ。

★メモリ: 履歴は「ドキュメント状態を JSON にしたテキスト」しか持たない。
  イベント配列（1本 760KB〜数百MB）への参照は1つも入らない。実際に抱えている
  バイト数は ``approx_bytes`` で毎回返す（画面に出せるようにという要望）。

- ``GET  /api/history``       … can_undo / can_redo / past / future / limit / approx_bytes
- ``POST /api/history/undo``  … 1つ戻す。何を戻したか（label）と適用後の状態を返す
- ``POST /api/history/redo``  … 1つやり直す
- ``POST /api/history/clear`` … 履歴を捨てる
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from core import history as core_history
from . import deps
from .models import Res
from .session import channel_labels_payload

router = APIRouter(prefix="/api/history", tags=["history"])


class HistoryResponse(Res):
    """GET /api/history。

    ``past`` は古い順（末尾が次に undo される操作）、``future`` は
    **次に redo される操作が先頭**。迷わないように ``next_undo`` /
    ``next_redo`` も返す。
    """

    can_undo: bool
    can_redo: bool
    past: list[str]
    future: list[str]
    limit: int
    approx_bytes: int


class HistoryApplyResponse(HistoryResponse):
    """POST /api/history/undo | redo。適用後の状態と、何を戻したかのラベル。"""

    ok: bool
    direction: str
    label: str


def _history_body() -> dict[str, Any]:
    """履歴そのものの状態（★approx_bytes は実測値）。"""
    info = deps.get_history().info()
    info["approx_kb"] = round(info["approx_bytes"] / 1024.0, 2)
    info["scope"] = ["gates", "compensation", "channel_targets"]
    info["holds_event_data"] = False        # ★設計上の約束（core/history.py）
    return info


def _state_body() -> dict[str, Any]:
    """適用後のドキュメント状態（フロントがこれ1本で描き直せるように）。"""
    store = deps.get_store()
    state = deps.get_state()
    return {
        "gates": state.gate_list(),
        "comp_key": store.comp_key,
        "compensation": state.comp.to_workspace(),
        "channel_labels": channel_labels_payload(store),
    }


@router.get("", response_model=HistoryResponse)
def history_state() -> Any:
    body = _history_body()
    body["memory"] = deps.get_store().memory_report()
    return deps.jsonable(body)


def _apply(direction: str) -> Any:
    hist = deps.get_history()
    try:
        res = hist.undo() if direction == "undo" else hist.redo()
    except core_history.HistoryError as exc:
        raise deps.bad_request("HISTORY_RESTORE_FAILED",
                               f"履歴を適用できない: {exc}")
    if res is None:
        info = _history_body()
        raise deps.bad_request(
            "NOTHING_TO_%s" % direction.upper(),
            "これ以上戻せない。" if direction == "undo" else "これ以上やり直せない。",
            can_undo=info["can_undo"], can_redo=info["can_redo"],
            past=info["past"], future=info["future"],
            limit=info["limit"], approx_bytes=info["approx_bytes"])

    store = deps.get_store()
    state = deps.get_state()
    body: dict[str, Any] = {"ok": True, "direction": res["direction"],
                            "label": res["label"]}
    body.update(_history_body())
    body["state"] = _state_body()
    body["counts"] = res.get("counts") or {}
    body["restored"] = res.get("summary") or {}
    # 何を作り直したか（フロントは再描画をこれに絞れる）。
    # recount="deferred" は「補正が変わったのでマスクは全部捨てた。件数は次の
    # /api/stats・/api/plot で計算される」の意味（★全サンプル分の補正済み配列を
    # 一度に抱えないため）。
    body["changed_gates"] = list(res.get("changed_gates") or [])
    body["comp_changed"] = bool(res.get("comp_changed"))
    body["recount"] = res.get("recount") or "none"
    body["warnings"] = list(res.get("warnings") or []) + \
        deps.comp_key_warnings(store, state, store.comp_key)
    body["memory"] = store.memory_report()
    return deps.jsonable(body)


@router.post("/undo", response_model=HistoryApplyResponse)
def undo() -> Any:
    """1つ戻す。戻すものが無ければ 400 ``NOTHING_TO_UNDO``。"""
    return _apply("undo")


@router.post("/redo", response_model=HistoryApplyResponse)
def redo() -> Any:
    """1つやり直す。無ければ 400 ``NOTHING_TO_REDO``。"""
    return _apply("redo")


@router.post("/clear", response_model=HistoryResponse)
def clear() -> Any:
    n = deps.clear_history()
    body = _history_body()
    body["cleared"] = int(n)
    return deps.jsonable(body)
