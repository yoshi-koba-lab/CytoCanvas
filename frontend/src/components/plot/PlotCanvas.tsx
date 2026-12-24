/** プロットの絵（密度・散布・輪郭線・ヒストグラムと、重ねたもの）。軸の範囲が動いている間は、描き直さずに絵を伸び縮みさせる。 */
import { useEffect, useRef } from "react";
import { CanvasPainter } from "../../layout/painter.ts";
import { paintContent } from "../../layout/plotContent.ts";
import type { PlotContent } from "../../layout/plotContent.ts";
import { fitCanvas } from "../../render/canvas.ts";
import { backgroundCss } from "../../render/colormap.ts";

export interface PlotCanvasProps {
  content: PlotContent;
  side: number;
  /** いま軸に出している範囲（display 空間）。絵の範囲と違えば伸び縮みさせる。 */
  x: [number, number];
  y: [number, number];
}

/** 絵の範囲 own を、いまの範囲 shown の中のどこに・どの大きさで置くか。 */
function place(own: [number, number], shown: [number, number]) {
  const [from, to] = [own[1] - own[0], shown[1] - shown[0]];
  const ok = from > 0 && to > 0;
  return { scale: ok ? from / to : 1, low: ok ? (own[0] - shown[0]) / to : 0 };
}

export default function PlotCanvas({ content, side, x, y }: PlotCanvasProps) {
  const { grid, hist, look } = content;
  const canvas = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const dpr = window.devicePixelRatio || 1;
    const ctx = canvas.current && fitCanvas(canvas.current, side, side, dpr);
    if (ctx) paintContent(new CanvasPainter(side, side, dpr, ctx), content, { x: 0, y: 0, w: side, h: side }, false);
  }, [content, side]);

  const h = place(grid?.xRange ?? hist?.range ?? x, x);
  const v = grid ? place(grid.yRange, y) : { scale: 1, low: 0 };
  const still = h.scale === 1 && v.scale === 1 && h.low === 0 && v.low === 0;
  return (
    <div className="plot-picture" style={{ background: backgroundCss(look.background) }}>
      <canvas
        ref={canvas}
        style={still ? undefined : {
          transform: `translate(${h.low * side}px, ${(1 - v.scale - v.low) * side}px) scale(${h.scale}, ${v.scale})`,
        }}
      />
    </div>
  );
}
