/**
 * 通知。API のエラーもここに出る（白画面にしない）。
 *
 * ★右下に浮かせる。版面の中に積むと、通知のたびにプロットの大きさが変わって
 *   描き直しになる。
 * ★消える時刻は store/ui.ts が持つ。詳しい中身を開いた通知は、読み終わる前に
 *   消えないよう期限を外す。
 */
import { useState } from "react";
import { useUIStore } from "../store/ui.ts";
import type { AppMessage } from "../store/ui.ts";
import Icon from "./Icon.tsx";

function Message({ m }: { m: AppMessage }) {
  const dismiss = useUIStore((s) => s.dismiss);
  const hold = useUIStore((s) => s.hold);
  const [open, setOpen] = useState(false);
  return (
    <div className={`msg ${m.kind}`}>
      <span className="msg-icon">
        <Icon name={m.kind === "info" ? "info" : "warning"} size={14} />
      </span>
      <div className="msg-main">
        <span className="msg-text">{m.text}</span>
        {(m.detail || m.action) && (
          <span className="msg-acts">
            {m.action && (
              <button
                type="button"
                className="sm"
                onClick={() => {
                  m.action?.run();
                  dismiss(m.id);
                }}
              >
                {m.action.label}
              </button>
            )}
            {m.detail && (
              <button
                type="button"
                className="linklike"
                aria-expanded={open}
                onClick={() => {
                  hold(m.id);
                  setOpen((v) => !v);
                }}
              >
                {open ? "閉じる" : "詳細"}
              </button>
            )}
          </span>
        )}
        {open && m.detail && <pre className="msg-detail">{m.detail}</pre>}
      </div>
      <button
        type="button"
        className="x"
        title="この通知を閉じる"
        aria-label="通知を閉じる"
        onClick={() => dismiss(m.id)}
      >
        <Icon name="close" size={11} />
      </button>
    </div>
  );
}

export default function MessageBar() {
  const messages = useUIStore((s) => s.messages);
  if (!messages.length) return null;
  return (
    /* ★aria-live は polite。assertive にすると、操作の読み上げに毎回割り込む */
    <div className="msgbar" role="log" aria-live="polite">
      {messages.map((m) => (
        <Message key={m.id} m={m} />
      ))}
    </div>
  );
}
