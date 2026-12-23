/**
 * 軸のチャネルを選ぶ一覧（軸の名前を押すと開く）。
 *
 * ★body へ portal する。タイルは overflow:hidden なので、中に置くと切れる。
 * ★S8 / A8 は 400 列以上ある。ふだん使わない列は畳み、絞り込んだときは全部から探す。
 */
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { ChannelMeta } from "../api/types.ts";
import { channelSections } from "../lib/channels.ts";
import Icon from "./Icon.tsx";
import { usePopover } from "./usePopover.ts";

export interface ChannelPickerProps {
  /** 何のチャネルか（読み上げ用）。 */
  title: string;
  /** 開く場所（画面座標）。 */
  at: { x: number; y: number };
  channels: readonly ChannelMeta[];
  current: string | null;
  labelOf: (name: string | null) => string;
  onPick: (name: string) => void;
  onClose: () => void;
}

export default function ChannelPicker(p: ChannelPickerProps) {
  const sections = useMemo(() => channelSections(p.channels), [p.channels]);
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        sections
          .filter((s) => !s.folded || s.channels.some((c) => c.name === p.current))
          .map((s) => s.key),
      ),
  );
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = sections
    .map((s) => ({
      ...s,
      rows: words.length
        ? s.channels.filter((c) => {
            const text = `${c.name} ${p.labelOf(c.name)}`.toLowerCase();
            return words.every((w) => text.includes(w));
          })
        : open.has(s.key)
          ? s.channels
          : [],
    }))
    .filter((s) => !words.length || s.rows.length > 0);
  const rows = shown.flatMap((s) => s.rows.map((c) => c.name));

  // 矢印キーで動かす位置。絞り込んでいる間は先頭の候補
  const [at, setAt] = useState<string | null>(p.current);
  const cursor = at && rows.includes(at) ? at : words.length ? (rows[0] ?? null) : null;

  // 軸の名前そのものは除く（もう一度押すと閉じる、は Axis の側でやる）
  const { ref: box, pos } = usePopover(p.at, p.onClose, "[data-chan-pick]");
  useEffect(() => {
    box.current?.querySelector(".at")?.scrollIntoView({ block: "nearest" });
  }, [box, cursor]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && cursor) {
      e.preventDefault();
      p.onPick(cursor);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!rows.length) return;
      const i = cursor ? rows.indexOf(cursor) : -1;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setAt(rows[i < 0 ? (step > 0 ? 0 : rows.length - 1) : (i + step + rows.length) % rows.length]!);
    }
  };
  const fold = (key: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  return createPortal(
    <div
      className="menu chan-menu"
      ref={box}
      role="listbox"
      aria-label={p.title}
      style={pos}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={onKey}
    >
      <div className="chan-menu-search">
        <Icon name="search" size={12} />
        <input
          type="text"
          className="chan-menu-q"
          autoFocus
          value={q}
          placeholder="絞り込み"
          aria-label="チャネルの絞り込み"
          onChange={(e) => {
            setQ(e.target.value);
            setAt(null);
          }}
        />
      </div>
      <div className="chan-menu-list">
        {shown.map((s) => (
          <div key={s.key} role="group" aria-label={s.title}>
            {s.folded && !words.length ? (
              <button
                type="button"
                className="chan-menu-sec"
                aria-expanded={open.has(s.key)}
                onClick={() => fold(s.key)}
              >
                <Icon name={open.has(s.key) ? "chevron-down" : "chevron-right"} size={11} />
                {s.title}
                <span className="n">{s.channels.length}</span>
              </button>
            ) : (
              <div className="chan-menu-sec">{s.title}</div>
            )}
            {s.rows.map((c) => {
              const label = p.labelOf(c.name);
              // 表示名に列の名前が入っていなければ、右に添える
              const det = label === c.name || label.includes(`(${c.name})`) ? null : c.name;
              const on = c.name === p.current;
              return (
                <button
                  key={c.name}
                  type="button"
                  role="option"
                  aria-selected={on}
                  title={det ? `${label} — ${det}` : label}
                  className={`menu-item chan-menu-item${on ? " on" : ""}${c.name === cursor ? " at" : ""}`}
                  onClick={() => p.onPick(c.name)}
                >
                  <span className="chan-menu-name">{label}</span>
                  {det && <span className="chan-menu-det">{det}</span>}
                </button>
              );
            })}
          </div>
        ))}
        {words.length > 0 && !rows.length && <div className="chan-menu-empty">該当なし</div>}
      </div>
    </div>,
    document.body,
  );
}
