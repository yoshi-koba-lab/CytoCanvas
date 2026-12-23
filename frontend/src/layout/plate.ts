/** プレートの図：ウェルの置き場所と、描き方（画面と書き出しで共通）。 */
import { backgroundInk, neutralInk } from "../render/colormap.ts";
import type { Background } from "../render/colormap.ts";
import type { PlateData } from "../render/plotData.ts";
import { circle } from "./painter.ts";
import type { Box, Painter, Point } from "./painter.ts";
import { paintRamp, rampColor } from "./ramp.ts";
import type { RampLook } from "./ramp.ts";

export interface PlateShape {
  rows: number;
  cols: number;
  /** ウェルの間隔。 */
  pitch: number;
  /** ウェルの半径。 */
  r: number;
  /** 左上のウェルの角。 */
  left: number;
  top: number;
  /** 行と列の名前の文字。 */
  size: number;
  /** 色の目盛の帯。 */
  strip: Box;
}

export function plateShape(rows: number, cols: number, side: number): PlateShape {
  const size = Math.max(7, Math.min(13, side * 0.03));
  const h = Math.max(5, side * 0.022);
  const [x0, y0] = [size * 1.9, size * 1.6];
  const [w, tall] = [side - x0 - size * 0.8, side - y0 - h - size * 0.8];
  const pitch = Math.min(w / cols, tall / rows);
  return {
    rows, cols, pitch, size,
    r: pitch * 0.42,
    left: x0 + (w - pitch * cols) / 2,
    top: y0 + (tall - pitch * rows) / 2,
    strip: { x: 0, y: side - h, w: side, h },
  };
}

export const wellCenter = (s: PlateShape, well: number): Point => [
  s.left + ((well % s.cols) + 0.5) * s.pitch,
  s.top + (Math.floor(well / s.cols) + 0.5) * s.pitch,
];

// ---------------------------------------------------------------------------
// ウェルの名前と、選ぶ範囲
// ---------------------------------------------------------------------------
/** A, B, …, Z, AA, AB, … */
export const rowName = (row: number): string =>
  (row < 26 ? "" : String.fromCharCode(64 + Math.floor(row / 26))) + String.fromCharCode(65 + (row % 26));

export const wellName = (well: number, cols: number): string =>
  `${rowName(Math.floor(well / cols))}${(well % cols) + 1}`;

/** 長方形に並んだウェル（両端を含む）。 */
export interface Span {
  r0: number;
  r1: number;
  c0: number;
  c1: number;
}

/** 指したところ。行・列の名前なら、その行・列の全部。左上の角なら、プレートの全部。 */
export function spanAt(s: PlateShape, x: number, y: number): Span | null {
  const [c, r] = [Math.floor((x - s.left) / s.pitch), Math.floor((y - s.top) / s.pitch)];
  const [inCols, inRows] = [c >= 0 && c < s.cols, r >= 0 && r < s.rows];
  const [onRow, onCol] = [x < s.left && x > s.left - s.size * 2, y < s.top && y > s.top - s.size * 1.6];
  if ((!inCols && !onRow) || (!inRows && !onCol)) return null;
  return {
    r0: inRows ? r : 0, r1: inRows ? r : s.rows - 1,
    c0: inCols ? c : 0, c1: inCols ? c : s.cols - 1,
  };
}

/** 両方を含む長方形。 */
export const spanOf = (a: Span, b: Span): Span => ({
  r0: Math.min(a.r0, b.r0), r1: Math.max(a.r1, b.r1),
  c0: Math.min(a.c0, b.c0), c1: Math.max(a.c1, b.c1),
});

export function wellsIn({ r0, r1, c0, c1 }: Span, cols: number): number[] {
  const out: number[] = [];
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) out.push(r * cols + c);
  return out;
}

/** 選んだウェルの名前（"A1"、"A1–B6"）。長方形に並んでいなければ null。 */
export function wellsName(wells: readonly number[], cols: number): string | null {
  if (!wells.length) return null;
  const at = wells.map((w): Span => {
    const [r, c] = [Math.floor(w / cols), w % cols];
    return { r0: r, r1: r, c0: c, c1: c };
  });
  const s = at.reduce(spanOf);
  if (wellsIn(s, cols).length !== new Set(wells).size) return null;
  const [a, b] = [wellName(s.r0 * cols + s.c0, cols), wellName(s.r1 * cols + s.c1, cols)];
  return a === b ? a : `${a}–${b}`;
}

// ---------------------------------------------------------------------------
// 描画
// ---------------------------------------------------------------------------
/** 名前どうしが重ならない間隔。 */
const every = (room: number, pitch: number) => Math.max(1, Math.ceil(room / pitch));

/** 塗った色の上で読める文字の色。 */
function inkOn(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.299 * r! + 0.587 * g! + 0.114 * b! > 140 ? "#000000" : "#ffffff";
}

export function paintPlate(p: Painter, d: PlateData, look: RampLook & { background: Background }, box: Box): void {
  const s = plateShape(d.rows, d.cols, box.w);
  const { size, pitch, r } = s;
  const [ink, faint] = [backgroundInk(look.background), neutralInk(look.background)];
  const [x, y] = [box.x + s.left, box.y + s.top];
  const rowStep = every(size * 1.1, pitch);
  const colStep = every(size * 1.5, pitch);
  for (let i = 0; i < d.rows; i += rowStep) {
    p.text(x - size * 0.45, y + (i + 0.5) * pitch, rowName(i), { size, color: ink, ha: "r", va: "m" });
  }
  for (let i = 0; i < d.cols; i += colStep) {
    p.text(x + (i + 0.5) * pitch, y - size * 0.35, String(i + 1), { size, color: ink, ha: "c", va: "b" });
  }

  const several = d.events.some((e) => e.length > 1);
  const [lo, hi] = d.range;
  d.events.forEach((events, well) => {
    const [cx, cy] = wellCenter(s, well);
    const ring = circle(box.x + cx, box.y + cy, r);
    const v = d.values[well];
    if (v == null) {
      // 分けたのにこの集団に入らないウェルは、使っていないウェルより濃い縁にする
      p.path(ring, { stroke: d.sorted[well] ? ink : faint, width: d.sorted[well] ? 0.8 : 0.5 }, true);
      return;
    }
    const fill = rampColor(look, Math.max(0, Math.min(1, (v - lo) / (hi - lo || 1))));
    p.path(ring, { fill, stroke: ink, width: 0.5 }, true);
    if (several && pitch > size * 1.8) {
      p.text(box.x + cx, box.y + cy, String(events.length), { size: size * 0.9, color: inkOn(fill), ha: "c", va: "m" });
    }
  });
  paintRamp(p, look, { ...s.strip, x: box.x + s.strip.x, y: box.y + s.strip.y });
}
