/**
 * 通知（トースト）。API エラーはここに出る（白画面にしない）。
 *
 * ★右下に浮かせる。以前は本体の下に**行として積んでいた**ので、通知が1件
 *   出るたびに版面の高さが変わり、プロットの ResizeObserver が鳴って
 *   描き直していた（通知のたびに絵がちらつく）。浮かせれば版面は動かない。
 * ★消える時刻は store/ui.ts が持つ（期限を1本のタイマーで掃除する）。
 *   ここでタイマーを張らない。
 * ★`.msgbar .msg button.x` は採寸スクリプトが「通知を片付ける」ために
 *   掴む選択子（.run/axis_bar_check/lib.mjs）。クラス名と入れ子を動かさない。
 */
import { useUIStore } from "../store/ui.ts";
import Icon from "./Icon.tsx";

export default function MessageBar() {
  const messages = useUIStore((s) => s.messages);
  const dismiss = useUIStore((s) => s.dismiss);
  const clear = useUIStore((s) => s.clearMessages);
  if (!messages.length) return null;
  const shown = messages.slice(0, 4);
  return (
    /* ★aria-live は polite。assertive にすると、読み上げ中の操作説明を
       通知が毎回割り込んで潰す。 */
    <div className="msgbar" role="log" aria-live="polite">
      {shown.map((m) => (
        <div key={m.id} className={`msg ${m.kind}`}>
          <span className="msg-icon">
            <Icon name={m.kind === "info" ? "info" : "warning"} size={14} />
          </span>
          <span className="msg-text" title={m.detail ?? undefined}>
            {m.text}
          </span>
          <button
            className="x"
            title="この通知を閉じる"
            aria-label="通知を閉じる"
            onClick={() => dismiss(m.id)}
          >
            <Icon name="close" size={11} />
          </button>
        </div>
      ))}
      {messages.length > shown.length && (
        <div className="msg info">
          <span className="msg-text">他 {messages.length - shown.length} 件</span>
          {/* ★「全消去」は文字のまま残す（× と並べると、1件だけ消すのか
              全部消えるのか区別が付かない）。クラス x は採寸スクリプトの
              片付け処理が掴むので落とさない。 */}
          <button className="x all" title="通知をすべて消す" onClick={clear}>
            全消去
          </button>
        </div>
      )}
    </div>
  );
}
