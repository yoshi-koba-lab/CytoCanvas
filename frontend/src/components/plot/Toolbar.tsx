/** プロットの上の道具の列。狭いときは、ボタンの文字（`.tb-label`）を省いて1段に収める。 */
import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

/** 文字まで載る幅（rem）。 */
const ROOMY = 46;

export default function Toolbar({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current!;
    const measure = () =>
      setNarrow(el.clientWidth < ROOMY * parseFloat(getComputedStyle(document.documentElement).fontSize));
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  return <div ref={ref} className={narrow ? "toolbar narrow" : "toolbar"}>{children}</div>;
}
