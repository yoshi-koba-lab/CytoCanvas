/** プロットの上の道具の列。いちばん少ない段で済むところまで、ボタンの文字（`.tb-label`）を省く。 */
import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";

/**
 * 上から順に試す。`narrow` は描き方の名前だけを残し、`tight` は文字を全部、`bare` は細胞の数も省く。
 * 省いても段が減らないなら、省かない。
 */
const FITS = ["toolbar", "toolbar narrow", "toolbar narrow tight", "toolbar narrow tight bare"] as const;

function rowsOf(el: HTMLElement): number {
  let [rows, bottom] = [0, -Infinity];
  for (const c of el.children) {
    if (!(c instanceof HTMLElement) || !c.offsetParent) continue;
    if (c.offsetTop >= bottom) [rows, bottom] = [rows + 1, 0];
    bottom = Math.max(bottom, c.offsetTop + c.offsetHeight);
  }
  return rows;
}

export default function Toolbar({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    // クラスは React に渡さず、ここだけで付け替える（幅を測るたびに描き直さない）
    const fit = () => {
      let [best, fewest]: [string, number] = [FITS[0], Infinity];
      for (const name of FITS) {
        el.className = name;
        const rows = rowsOf(el);
        if (rows < fewest) [best, fewest] = [name, rows];
        if (rows <= 1) break;
      }
      el.className = best;
    };
    fit();
    const sized = new ResizeObserver(fit);
    sized.observe(el);
    // 描き方・集団・サンプルの名前が変わると、要る幅が変わる
    const edited = new MutationObserver(fit);
    edited.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      sized.disconnect();
      edited.disconnect();
    };
  }, []);
  return <div ref={ref} className={FITS[0]}>{children}</div>;
}
