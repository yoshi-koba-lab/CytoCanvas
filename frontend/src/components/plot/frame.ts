/**
 * プロットの枠。正方形の描く面と、そのまわりの、目盛・つまみ・軸の名前が載る余白の寸法。
 *
 * 画面もタイルの高さの計算もここだけを見る。余白は文字の大きさ（rem）に比例する。
 */
import type { DisplaySpec } from "../../api/types.ts";
import { textWidth } from "../../layout/painter.ts";

export interface PlotAxis {
  channel: string | null;
  spec: DisplaySpec;
  /** 見えている範囲（display space）。 */
  range: [number, number];
}

/** 標準の文字（1rem = 16px）での px。 */
const BASE = {
  left: 62, right: 8, top: 6, bottom: 46,
  /** 軸の名前と操作の行の、太さと、枠の外側の端からの距離。 */
  row: 18, rowEdge: 1,
  /** 最大値のつまみの、太さと、描く面からの距離（横軸・縦軸）。 */
  bar: 10, barX: 17, barY: 31,
};
export const HEAD_H = 26;
const BORDER = 2;

export interface Frame {
  left: number;
  right: number;
  top: number;
  bottom: number;
  row: number;
  rowEdge: number;
  bar: number;
  barX: number;
  barY: number;
}

export function frameFor(rem: number): Frame {
  const k = rem / 16;
  return Object.fromEntries(
    Object.entries(BASE).map(([key, v]) => [key, Math.round(v * k)]),
  ) as unknown as Frame;
}

/** 使える広さの中に置く、いちばん大きい正方形。 */
export function squareIn(width: number, height: number, f: Frame): { x: number; y: number; side: number } {
  const [w, h] = [width - f.left - f.right, height - f.top - f.bottom];
  const side = Math.max(30, Math.floor(Math.min(w, h)));
  return {
    x: f.left + Math.max(0, Math.floor((w - side) / 2)),
    y: f.top + Math.max(0, Math.floor((h - side) / 2)),
    side,
  };
}

/** タイルの幅に対する高さ（描く面が正方形になる）。 */
export function tileHeight(width: number, rem: number): number {
  const f = frameFor(rem);
  const side = width - BORDER - f.left - f.right;
  return Math.round(side + f.top + f.bottom + Math.round((HEAD_H * rem) / 16) + BORDER);
}

/**
 * 並べる列の数と、タイルの幅。使える幅をちょうど埋める。
 *
 * 列の数は、幅が `want` にいちばん近くなるもの。1枚が画面の高さを超えて切れるときは、
 * 入る大きさまで縮める。`n`（枚数）があれば、全部が一度に見える範囲で大きくする。
 */
export function gridFor(o: {
  width: number; height: number; gap: number; want: number; min: number; rem: number; n?: number;
}): { cols: number; width: number } {
  const widthOf = (cols: number) => Math.floor((o.width - o.gap * (cols - 1)) / cols);
  const most = Math.max(1, Math.floor((o.width + o.gap) / (o.min + o.gap)));
  let cols = 1;
  for (let c = 2; c <= most; c += 1) {
    if (Math.abs(widthOf(c) - o.want) < Math.abs(widthOf(cols) - o.want)) cols = c;
  }
  const extra = tileHeight(0, o.rem);
  const best = { cols, width: Math.max(o.min, Math.min(widthOf(cols), o.height - extra)) };
  const { n = 0 } = o;
  for (let c = 1; c <= Math.min(n, most); c += 1) {
    const rows = Math.ceil(n / c);
    const width = Math.min(widthOf(c), Math.floor((o.height - o.gap * (rows - 1)) / rows) - extra);
    if (width > best.width) Object.assign(best, { cols: c, width });
  }
  return best;
}

/** 目盛の線と、その数字。 */
export interface Mark {
  at: number;
  label: string;
}

/** 横に並べた数字が重なるところは、線だけにする（右の端から順に残す）。 */
export function withoutOverlap(marks: Mark[], size: number): Mark[] {
  let edge = Infinity;
  return [...marks].reverse().map((m) => {
    const half = textWidth(m.label, size) / 2;
    if (!m.label || m.at + half > edge) return { ...m, label: "" };
    edge = m.at - half - 5;
    return m;
  });
}

/** 狭い欄に出す数。長いものは有効数字4桁の指数にする（"4294967296" → "4.295e9"）。 */
export function shortNumber(v: number, exact: string): string {
  if (exact.length <= 7 || !Number.isFinite(v)) return exact;
  return v.toExponential(3).replace(/\.?0+e/, "e").replace("e+", "e");
}
