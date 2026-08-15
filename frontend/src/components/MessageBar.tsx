/**
 * 画面下の通知バー。API エラーはここに出る（白画面にしない）。
 */
import { useUIStore } from "../store/ui.ts";

export default function MessageBar() {
  const messages = useUIStore((s) => s.messages);
  const dismiss = useUIStore((s) => s.dismiss);
  const clear = useUIStore((s) => s.clearMessages);
  if (!messages.length) return null;
  const shown = messages.slice(0, 4);
  return (
    <div className="msgbar">
      {shown.map((m) => (
        <div key={m.id} className={`msg ${m.kind}`}>
          <span className="msg-text" title={m.detail ?? undefined}>
            {m.text}
          </span>
          <button className="x" onClick={() => dismiss(m.id)}>
            ×
          </button>
        </div>
      ))}
      {messages.length > shown.length && (
        <div className="msg info">
          <span className="msg-text">他 {messages.length - shown.length} 件</span>
          <button className="x" onClick={clear}>
            全消去
          </button>
        </div>
      )}
    </div>
  );
}
