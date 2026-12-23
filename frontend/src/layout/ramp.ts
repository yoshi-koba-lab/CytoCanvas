/** 配色の帯。凡例と、プレートの色の目盛で使う。 */
import { colormapCss } from "../render/colormap.ts";
import type { Colormap } from "../render/colormap.ts";
import type { Box, Painter } from "./painter.ts";

const STEPS = 64;

export interface RampLook {
  colormap: Colormap;
  colormapReverse: boolean;
}

/** 0..1 の値の色（"#rrggbb"）。 */
export const rampColor = ({ colormap, colormapReverse }: RampLook, t: number): string =>
  "#" + (colormapCss(colormap, t, colormapReverse).match(/\d+/g) ?? [])
    .map((v) => Number(v).toString(16).padStart(2, "0")).join("");

export function paintRamp(p: Painter, look: RampLook, box: Box): void {
  for (let i = 0; i < STEPS; i++) {
    // 隣と半目重ねる（PDF を拡大したとき、つなぎ目が白く見えないように）
    const w = (box.w / STEPS) * (i < STEPS - 1 ? 1.5 : 1);
    p.rect({ x: box.x + (i * box.w) / STEPS, y: box.y, w, h: box.h }, { fill: rampColor(look, (i + 0.5) / STEPS) });
  }
}
