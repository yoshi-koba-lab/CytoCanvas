/**
 * メニュー。ボタンの下に出るもの（Menu）と、押した場所に出るもの（PopMenu）。
 * Esc・外側のクリック・項目の選択で閉じる。↑↓ で項目を移れる。
 */
import { useEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import Icon from "./Icon.tsx";
import type { IconName } from "./Icon.tsx";
import { usePopover } from "./usePopover.ts";

export type MenuEntry =
  | {
      label: string;
      icon?: IconName;
      /** 右端に薄く出す（ショートカット・場所など）。 */
      note?: string;
      title?: string;
      disabled?: boolean;
      run: () => void;
    }
  | { heading: string }
  | "sep";

/** 開いている間のキー。`box` の中の項目を移る。 */
export function useMenuKeys(box: RefObject<HTMLElement | null>, open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      e.stopPropagation();
      const list = [...(box.current?.querySelectorAll<HTMLButtonElement>(".menu-item:not(:disabled)") ?? [])];
      if (!list.length) return;
      const i = list.indexOf(document.activeElement as HTMLButtonElement);
      const step = e.key === "ArrowDown" ? 1 : -1;
      list[i < 0 ? (step > 0 ? 0 : list.length - 1) : (i + step + list.length) % list.length]!.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [box, open, onClose]);
}

function Entries({ items, onClose }: { items: MenuEntry[]; onClose: () => void }) {
  return items.map((it, i) =>
    it === "sep" ? (
      <div key={i} className="menu-sep" />
    ) : "heading" in it ? (
      <div key={i} className="menu-head">{it.heading}</div>
    ) : (
      <button
        key={i}
        type="button"
        role="menuitem"
        className="menu-item"
        disabled={it.disabled}
        title={it.title}
        onClick={() => {
          onClose();
          it.run();
        }}
      >
        {it.icon ? <Icon name={it.icon} size={14} /> : <span className="menu-gap" />}
        <span className="menu-label truncate">{it.label}</span>
        {it.note && <span className="menu-note">{it.note}</span>}
      </button>
    ),
  );
}

export interface MenuProps {
  /** ボタンの中身。 */
  children: ReactNode;
  /** 開いた時点の項目。★開くたびに作る（古い状態の項目を出さない）。 */
  items: () => MenuEntry[];
  className?: string;
  title?: string;
  ariaLabel?: string;
  /** 一覧をボタンのどちらの端に揃えるか。 */
  align?: "left" | "right";
  onOpen?: () => void;
}

export default function Menu(props: MenuProps) {
  const { children, items, className, title, ariaLabel, align, onOpen } = props;
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  const close = useRef(() => {
    setOpen(false);
    if (box.current?.contains(document.activeElement)) box.current.querySelector("button")?.focus();
  }).current;
  useMenuKeys(box, open, close);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (e.target instanceof Node && !box.current?.contains(e.target)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown, true);
    return () => window.removeEventListener("mousedown", onDown, true);
  }, [open]);

  return (
    <div className="menu-box" ref={box}>
      <button
        type="button"
        className={className}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={title}
        onClick={() => {
          if (!open) onOpen?.();
          setOpen((v) => !v);
        }}
      >
        {children}
      </button>
      {open && (
        <div className={align === "right" ? "menu right" : "menu"} role="menu">
          <Entries items={items()} onClose={close} />
        </div>
      )}
    </div>
  );
}

export interface PopMenuProps {
  /** 出す場所（画面座標）。 */
  at: { x: number; y: number };
  items: MenuEntry[];
  ariaLabel?: string;
  onClose: () => void;
  /** 押しても閉じない要素（開いたボタン）。 */
  keep?: string;
}

export function PopMenu({ at, items, ariaLabel, onClose, keep }: PopMenuProps) {
  const { ref, pos } = usePopover(at, onClose, keep);
  useMenuKeys(ref, true, onClose);
  return createPortal(
    <div
      ref={ref}
      className="menu pop"
      role="menu"
      aria-label={ariaLabel}
      style={pos}
      onContextMenu={(e) => e.preventDefault()}
    >
      <Entries items={items} onClose={onClose} />
    </div>,
    document.body,
  );
}
