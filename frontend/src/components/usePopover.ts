/** 押した場所に浮かせる小窓の、置き場所と閉じ方（外側を押す・Esc）。body へ portal して使う。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";

const EDGE = 6;

/**
 * @param keep 押しても閉じない要素（小窓を開いたボタンなど。もう一度押すと閉じる、を
 *             呼び出し側でやるときに渡す）
 */
export function usePopover(at: { x: number; y: number }, onClose: () => void, keep?: string) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: at.x, top: at.y });

  // 画面からはみ出さない位置へ寄せる（中身の高さが変わったときも）
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const { offsetWidth: w, offsetHeight: h } = el;
      setPos({
        left: Math.max(EDGE, Math.min(at.x, window.innerWidth - w - EDGE)),
        top: Math.max(EDGE, Math.min(at.y, window.innerHeight - h - EDGE)),
      });
    };
    place();
    const seen = new ResizeObserver(place);
    seen.observe(el);
    return () => seen.disconnect();
  }, [at.x, at.y]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (ref.current?.contains(t) || (keep && t?.closest?.(keep))) return;
      onClose();
    };
    const onEscape = (inside: boolean) => (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || inside !== !!ref.current?.contains(e.target as Node | null)) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    // 外にいるときは、後ろの画面より先に受け取る。中では、入力欄（打ちかけを戻す）に譲る
    const outside = onEscape(false);
    const inside = onEscape(true);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", outside, true);
    window.addEventListener("keydown", inside);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", outside, true);
      window.removeEventListener("keydown", inside);
    };
  }, [onClose, keep]);

  return { ref, pos };
}
