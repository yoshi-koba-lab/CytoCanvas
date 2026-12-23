"""自動保存の係（1プロセスに1つ）。

- 変更のたびに :meth:`Autosaver.touch` を呼ぶ（api/guard.py が、内容を変える
  リクエストの成功後に呼ぶ）。
- 静かになって ``QUIET`` 秒たったら書く。操作が続いていても ``MAX_WAIT`` 秒に
  1回は書く。中身が変わっていなければ書かない。
- 終了時（lifespan の後始末）に、書いていない分を書き切る。

★書く先は自動保存用のフォルダだけ。ユーザのワークシートは書き換えない。
★サンプルが1つも無い状態では書かない。全部閉じただけで「前回の続き」を
  空にしないため。次に何か開いたら新しいファイルにする。
"""

from __future__ import annotations

import os
import secrets
import threading
import time
from typing import Any

from core import autosave as core_autosave
from core import bundle

from . import deps

QUIET = 1.5
MAX_WAIT = 10.0


class Autosaver:
    def __init__(self) -> None:
        #: サーバが起動し直したことを画面が知るための印。
        self.boot_id = secrets.token_hex(8)
        self.session_id: str | None = None
        self.saved_at: float | None = None
        self.error: str | None = None
        self.unsaved = False
        self._baseline: str | None = None        # ユーザが保存した時点の中身
        self._written: str | None = None         # 最後に自動保存した中身
        self._first_touch: float | None = None
        self._last_touch: float | None = None
        self._cond = threading.Condition(threading.RLock())
        self._write_lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._stop = False
        self._rev = 0
        #: 画面の印 → その画面が最後に変えた番号。
        self._edits: dict[str, int] = {}

    # ---- 起動と終了 ----------------------------------------------------
    def start(self) -> None:
        with self._cond:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop = False
            self._thread = threading.Thread(target=self._loop, daemon=True,
                                            name="autosave")
            self._thread.start()

    def stop(self) -> None:
        with self._cond:
            self._stop = True
            self._cond.notify_all()
            th = self._thread
            self._thread = None
        if th is not None:
            th.join(timeout=10)
        self.flush()

    def _loop(self) -> None:
        while True:
            with self._cond:
                while not self._stop:
                    if self._last_touch is None:
                        self._cond.wait()
                        continue
                    now = time.monotonic()
                    # まだ1度も書いていなければ、操作の合間を待たずに書く
                    longest = MAX_WAIT if self.session_id else QUIET
                    due = min(self._last_touch + QUIET,
                              (self._first_touch or now) + longest)
                    if now >= due:
                        break
                    self._cond.wait(timeout=due - now)
                if self._stop:
                    return
            self.flush()

    def touch(self, page: str | None = None) -> None:
        """何か変わった（かもしれない）。書くかどうかは中身を見て決める。

        ``page`` = 変えた画面の印。同じ書類を映しているほかの画面が、読み直す合図になる。
        """
        with self._cond:
            if page:
                self._rev += 1
                self._edits[page] = self._rev
            now = time.monotonic()
            self._last_touch = now
            if self._first_touch is None:
                self._first_touch = now
            self._cond.notify_all()

    # ---- 書く ----------------------------------------------------------
    def _snapshot(self) -> dict[str, Any]:
        from .workspace import build_doc

        with deps.get_state().lock:
            return build_doc()

    @staticmethod
    def _sources(doc: dict[str, Any]) -> dict[str, dict[str, Any]]:
        """元ファイルが無くなっても読めるように、開いた ``.facsws`` の中の場所を残す。"""
        out: dict[str, dict[str, Any]] = {}
        for s in doc.get("samples") or []:
            sid, sha = s.get("id"), s.get("sha256")
            ref = bundle.source_entry(str(sid), sha if isinstance(sha, str) else None) \
                or bundle.archive_ref(s.get("path"), sha)
            if isinstance(ref, bundle.BundleMemberRef):
                out[str(sid)] = {"path": ref.path, "member": ref.member,
                                 "sha256": ref.sha256, "bytes": ref.nbytes}
        return out

    def flush(self) -> bool:
        """いまの状態を書く。書いたら True（変わっていない・空なら False）。"""
        with self._write_lock:
            with self._cond:
                self._first_touch = self._last_touch = None
            try:
                doc = self._snapshot()
                if not doc.get("samples"):
                    # ★全部閉じた。前の内容は消さず、次に開いた分から別のファイルにする
                    self.session_id = None
                    self._written = None
                    self.unsaved = False
                    return False
                content = core_autosave.content_digest(doc)
                self.unsaved = content != self._baseline
                full = core_autosave.full_digest(doc)
                if self.session_id is not None and full == self._written:
                    return False
                if self.session_id is None:
                    self.session_id = core_autosave.new_id()
                state = deps.get_state()
                core_autosave.write(self.session_id, doc,
                                    workspace_path=state.workspace_path,
                                    workspace_embed=state.workspace_embed,
                                    unsaved=self.unsaved, sources=self._sources(doc))
                self._written = full
                self.saved_at = time.time()
                self.error = None
                return True
            except Exception as exc:             # 自動保存の失敗で操作を止めない
                self.error = f"{type(exc).__name__}: {exc}"
                return False

    # ---- 区切り --------------------------------------------------------
    def mark_saved(self) -> None:
        """いまの中身を「保存済み」とする（ユーザの保存・ワークシートを開いた直後）。"""
        with deps.get_state().lock:
            self._baseline = core_autosave.content_digest(self._snapshot())
        self.unsaved = False
        self._written = None                     # 保存先が変わったので見出しも書き直す
        self.touch()

    def begin(self, session_id: str | None = None) -> None:
        """別の内容に入れ替える前に呼ぶ。いまの分を書き切ってから、次のファイルに移る。"""
        self.flush()
        with self._write_lock:
            self.session_id = session_id
            self._written = None
            self._baseline = None
            self.unsaved = False

    def _refresh_unsaved(self) -> None:
        """書くのを待っている変更があれば、「未保存か」だけ先に出す。"""
        if self._last_touch is None:
            return
        try:
            doc = self._snapshot()
        except Exception:                        # 書くときに error として出る
            return
        self.unsaved = bool(doc.get("samples")) \
            and core_autosave.content_digest(doc) != self._baseline

    def status(self, page: str | None = None) -> dict[str, Any]:
        self._refresh_unsaved()
        state = deps.get_state()
        path = state.workspace_path
        return {
            "boot_id": self.boot_id,
            "session_id": self.session_id,
            "n_samples": len(deps.get_store().list()),
            "unsaved": self.unsaved,
            "autosaved_at": self.saved_at,
            "autosave_error": self.error,
            "pending": self._last_touch is not None,
            "name": state.name,
            "workspace_path": path,
            "workspace_exists": bool(path and os.path.isfile(path)),
            "workspace_embed": state.workspace_embed,
            "foreign_rev": max((n for p, n in self._edits.items() if p != page), default=0),
        }


_SAVER = Autosaver()


def get_autosaver() -> Autosaver:
    return _SAVER
