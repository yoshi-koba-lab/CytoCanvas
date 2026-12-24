/** 立体の図の色。色は白い背景と黒い背景で別に決めてある。 */
import { colormapLUT } from "../colormap.ts";
import type { Background, Colormap } from "../colormap.ts";
import { rampOf, toRgb, toTone, tone } from "../oklch.ts";
import type { Rgb, Tone } from "../oklch.ts";

/** 等高線の色。地形図の色か、密度プロットと同じ配色のどれか。 */
export type Terrain = "terrain" | Colormap;

/** 色の帯の段の数（shaders.ts の ramp と合わせる）。 */
export const RAMP = 32;

export interface Paper {
  dark: boolean;
  /** 傾けて見るときの、板のまわり。 */
  around: string;
  /** 板の面と、板の横。 */
  board: Rgb;
  side: Rgb;
  /** ゲートの外の層。 */
  rest: Tone;
  /** 外れた細胞の点。 */
  dot: Rgb;
  /** 透ける壁と、その線（赤・緑・青・濃さ）。 */
  wall: readonly [number, number, number, number];
  wallLine: readonly [number, number, number, number];
  /** 文字と、文字の縁。 */
  ink: string;
  soft: string;
  halo: { color: string; alpha: number };
}

export const PAPER: Readonly<Record<Background, Paper>> = {
  light: {
    dark: false, around: "#ffffff", board: [1, 1, 1], side: [0.875, 0.895, 0.915], rest: tone(0.7, 0.012, 245), dot: [0.36, 0.46, 0.56],
    wall: [1, 1, 1, 0.66], wallLine: [0.2, 0.29, 0.4, 0.15],
    ink: "#17212b", soft: "#66727d", halo: { color: "#ffffff", alpha: 0.88 },
  },
  dark: {
    dark: true, around: "#0c1014", board: [0.074, 0.09, 0.108], side: [0.15, 0.176, 0.205], rest: tone(0.62, 0.012, 245), dot: [0.6, 0.68, 0.76],
    wall: [0.15, 0.18, 0.22, 0.55], wallLine: [0.8, 0.88, 0.97, 0.13],
    ink: "#eef3f7", soft: "#8f9eac", halo: { color: "#0a0d11", alpha: 0.8 },
  },
};

const TERRAIN: Readonly<Record<Background, readonly Tone[]>> = {
  light: [
    tone(0.955, 0.022, 200), tone(0.905, 0.058, 188), tone(0.872, 0.088, 168), tone(0.85, 0.112, 138),
    tone(0.828, 0.13, 102), tone(0.765, 0.15, 72), tone(0.655, 0.172, 44), tone(0.52, 0.16, 29),
  ],
  dark: [
    tone(0.245, 0.018, 235), tone(0.325, 0.048, 215), tone(0.42, 0.07, 190), tone(0.54, 0.09, 160),
    tone(0.665, 0.11, 118), tone(0.775, 0.125, 88), tone(0.85, 0.125, 68), tone(0.93, 0.07, 72),
  ],
};

/** 低いところから高いところへの色。 */
export function terrainRamp(map: Terrain, reverse: boolean, background: Background): Rgb[] {
  if (map === "terrain") {
    const r = rampOf(TERRAIN[background], RAMP);
    return reverse ? r.reverse() : r;
  }
  const lut = colormapLUT(map, reverse);
  return Array.from({ length: RAMP }, (_, i) => {
    const k = 3 * Math.round((i / (RAMP - 1)) * (lut.length / 3 - 1));
    return [lut[k]! / 255, lut[k + 1]! / 255, lut[k + 2]! / 255];
  });
}

const within = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** 鮮やかさをそろえる。灰色は、灰色のまま（青と見分けがつかなくなる）。 */
const vivid = (c: number, lo: number, hi: number) => (c < 0.05 ? c : within(c, lo, hi));

/** ゲートの色 → 面と線に使う色（明るさと鮮やかさをそろえる）。 */
export function gateTone(hex: string): Tone {
  const [l, c, h] = toTone(hex);
  return [within(l, 0.56, 0.7), vivid(c, 0.11, 0.18), h];
}

/** 名前の色。 */
export function nameInk(t: Tone, background: Background): Tone {
  return [background === "dark" ? 0.8 : t[0] * 0.86, t[1], t[2]];
}

/** 粒の色。`main` でないのは、1つだけを選んだ途中の集団（色を抑える）。 */
export interface Bead {
  color: string;
  main: boolean;
}

/** 粒の色の並び。0番は、どのゲートにも入らない細胞。 */
export function beadColors(kinds: readonly Bead[], background: Background): Rgb[] {
  const dark = background === "dark";
  return [
    toRgb(dark ? tone(0.52, 0.015, 240) : tone(0.7, 0.012, 240)),
    ...kinds.map(({ color, main }) => {
      const [l, c, h] = toTone(color);
      if (!main) return toRgb([dark ? 0.66 : 0.68, Math.min(c * 0.35, 0.05), h]);
      const up = dark ? 0.06 : 0;
      return toRgb([within(l + 0.04, 0.6, 0.72) + up, vivid(c, 0.13, 0.175), h]);
    }),
  ];
}
