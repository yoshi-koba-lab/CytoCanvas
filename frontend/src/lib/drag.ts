/**
 * マウスドラッグの共通土台。
 *
 * ★これを作った理由（実際に踏んだ不具合）
 *   ブラウザの**窓の外でボタンを離す**と mouseup が window に届かない。
 *   「離したら1回だけ確定する」書き方を各所で手書きしていたため、
 *   離したあとも指に付いて動き続け、**次の無関係なクリックで**軸範囲・
 *   タイル位置・共有サイズ・ゲートが勝手に確定していた（レビューで
 *   AxisControl / LayoutView×2 / GateLayer の4系統に同型の穴を確認）。
 *
 * ★対策は2本立て
 *   1. move のたびに `ev.buttons` を見る。0 なら「もう離している」ので
 *      その場で終了扱いにする（窓外リリースはこれで必ず拾える）。
 *   2. 返り値の `stop()` でいつでも降りられる。**アンマウント時に必ず呼ぶ**。
 *      呼ばないと死んだ画面のハンドラが後から発火する。
 *
 * ★`onEnd` は **必ず1回だけ** 呼ばれる（正常離し / 窓外離し / stop() /
 *   Escape のどれでも）。二重確定は履歴を2段消費するので許さない。
 */

export interface DragHandlers {
  /** 動いている間。`ev` は mousemove、`canceled` は無い（終了は onEnd で来る）。 */
  onMove?: (ev: MouseEvent) => void;
  /**
   * 終了。`ev` は最後に受け取ったイベント（stop() 由来なら null）。
   * `canceled` が true なら **確定してはいけない**（Escape / stop() / 窓外離し）。
   */
  onEnd: (ev: MouseEvent | null, canceled: boolean) => void;
  /** Escape で取り消せるようにする（既定 true）。 */
  escapeCancels?: boolean;
  /**
   * 窓の外で離したことを検知したときに **確定するか**。
   * 既定 false = 取り消す。ボタンを離した位置が分からない以上、
   * 「最後に見えていた位置」で確定するのは誤確定になり得るため。
   */
  commitOnLostButton?: boolean;
}

export interface DragSession {
  /** いつでも降りる（canceled=true で onEnd が1回だけ走る）。 */
  stop: () => void;
  /** まだ掴んでいるか。 */
  readonly active: boolean;
}

/**
 * mousedown のハンドラから呼ぶ。window に move/up を貼り、
 * 上記のルールで必ず1回だけ終了させる。
 */
export function beginDrag(h: DragHandlers): DragSession {
  let done = false;
  let last: MouseEvent | null = null;

  const finish = (ev: MouseEvent | null, canceled: boolean) => {
    if (done) return;
    done = true;
    window.removeEventListener("mousemove", move, true);
    window.removeEventListener("mouseup", up, true);
    window.removeEventListener("keydown", key, true);
    h.onEnd(ev, canceled);
  };

  const move = (ev: MouseEvent) => {
    // ★窓の外で離された場合、mouseup は来ないが次の mousemove の
    //   buttons は 0 になる。ここで必ず降りる。
    if (ev.buttons === 0) {
      finish(h.commitOnLostButton ? (last ?? ev) : null, !h.commitOnLostButton);
      return;
    }
    last = ev;
    h.onMove?.(ev);
  };

  const up = (ev: MouseEvent) => {
    last = ev;
    finish(ev, false);
  };

  const key = (ev: KeyboardEvent) => {
    if (h.escapeCancels === false) return;
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopPropagation();
    finish(null, true);
  };

  // capture で拾う（途中の要素が stopPropagation してもドラッグは切れない）
  window.addEventListener("mousemove", move, true);
  window.addEventListener("mouseup", up, true);
  window.addEventListener("keydown", key, true);

  return {
    stop: () => finish(null, true),
    get active() {
      return !done;
    },
  };
}
