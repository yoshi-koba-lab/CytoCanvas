/** ヒートマップ：集団（行）ごとの、チャネル（列）の明るさ。画面と書き出しで共通。 */
import type { HeatResponse } from "../api/types.ts";
import { backgroundInk, gateInk, neutralInk } from "../render/colormap.ts";
import type { Background } from "../render/colormap.ts";
import type { Overlay } from "../store/plotRequest.ts";
import { textWidth } from "./painter.ts";
import type { Box, Painter } from "./painter.ts";
import { paintRamp, rampColor } from "./ramp.ts";
import type { RampLook } from "./ramp.ts";

export interface HeatRow {
  id: string;
  name: string;
  /** ゲートの色（白い背景での色）。 */
  color: string;
  n: number;
  /** 0〜1（軸の範囲の中での位置）。細胞がいなければ null。 */
  values: (number | null)[];
}

export interface HeatPicture {
  rows: HeatRow[];
  columns: { channel: string; name: string }[];
  /** 図の集団の、細胞の数。 */
  n: number;
}

export interface HeatShape {
  /** 1つ目のマスの角と、マスの大きさ。 */
  left: number;
  top: number;
  w: number;
  h: number;
  /** 行の名前・列の名前・目盛の文字。 */
  row: number;
  col: number;
  size: number;
  strip: Box;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** 列の名前は、付けた名前だけにする（「CD3 (BV421-A)」→「CD3」）。 */
export const columnName = (label: string): string => label.replace(/(\S) \([^()]*\)$/, "$1");

export function heatShape(d: HeatPicture, side: number): HeatShape {
  const size = clamp(side * 0.036, 7, 13);
  const pad = side * 0.02;
  const longest = (names: string[], s: number) => Math.max(0, ...names.map((t) => textWidth(t, s)));
  // 名前の長さは、マスの大きさより先に決める（文字が小さくなる分は、余白になる）
  const left = pad + Math.min(longest(d.rows.map((r) => r.name), size) + size * 1.5, side * 0.36);
  const foot = pad + Math.min(longest(d.columns.map((c) => c.name), size) + size * 0.5, side * 0.34);
  const right = pad + textWidth("100%", size * 0.9) + size * 0.4;
  const top = pad + size * 1.7;
  const w = (side - left - right) / Math.max(1, d.columns.length);
  const h = Math.min((side - top - foot) / Math.max(1, d.rows.length), side * 0.14);
  return {
    left, top, w, h, size,
    row: clamp(h * 0.86, 4, size),
    col: clamp(w * 0.86, 4, size),
    strip: { x: side - right - side * 0.24, y: pad + size * 0.25, w: side * 0.24, h: size * 0.65 },
  };
}

/**
 * 描く形にする。値は、列の軸の範囲の中での位置（`each` なら、列の中の最小〜最大の間での位置）。
 * データを取ったあとに消えた集団や、外した列は、描かない。
 */
export function pictureOf(
  { n, rows, ranges }: HeatResponse, { rows: gates, columns }: NonNullable<Overlay["heat"]>, each: boolean,
  labelOf: (channel: string) => string,
): HeatPicture {
  const known = columns.slice(0, ranges.length);
  const spans = known.map((_, k): [number, number] => {
    if (!each) return ranges[k]!;
    const seen = rows.flatMap((r) => r.values[k] ?? []);
    return [Math.min(...seen), Math.max(...seen)];
  });
  return {
    n,
    columns: known.map(({ channel }) => ({ channel, name: columnName(labelOf(channel)) })),
    rows: rows.flatMap((r) => {
      const gate = gates.find((g) => g.id === r.gate_id);
      return gate ? [{
        ...gate, n: r.n,
        values: spans.map(([lo, hi], k) => {
          const v = r.values[k];
          return v == null ? null : hi > lo ? (v - lo) / (hi - lo) : 0.5;
        }),
      }] : [];
    }),
  };
}

/** 指したところの行と列。行の名前や割合の上なら、列は null。 */
export function heatAt(d: HeatPicture, s: HeatShape, x: number, y: number): { row: number; col: number | null } | null {
  const [row, col] = [Math.floor((y - s.top) / s.h), Math.floor((x - s.left) / s.w)];
  if (row < 0 || row >= d.rows.length) return null;
  return { row, col: col >= 0 && col < d.columns.length ? col : null };
}

/** `room` に入らなければ、終わりを「…」にする。 */
function fitted(text: string, size: number, room: number): string {
  if (textWidth(text, size) <= room) return text;
  let end = text.length;
  while (end > 1 && textWidth(`${text.slice(0, end)}…`, size) > room) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** 集団の中の割合。 */
export const shareOf = (d: HeatPicture, r: HeatRow): string => {
  const v = d.n ? (100 * r.n) / d.n : 0;
  return `${v < 9.95 ? v.toFixed(1) : Math.round(v)}%`;
};

export function paintHeat(p: Painter, d: HeatPicture, look: RampLook & { background: Background }, box: Box): void {
  const s = heatShape(d, box.w);
  const [ink, faint] = [backgroundInk(look.background), neutralInk(look.background)];
  const [x0, y0] = [box.x + s.left, box.y + s.top];
  const wide = s.w * d.columns.length;
  const gap = Math.min(1, s.w * 0.08, s.h * 0.08);

  d.rows.forEach((r, i) => {
    const y = y0 + i * s.h;
    const mid = y + s.h / 2;
    const dot = s.row * 0.55;
    const name = fitted(r.name, s.row, s.left - box.w * 0.02 - s.row * 1.2);
    const start = x0 - s.row * 0.5 - textWidth(name, s.row);
    p.rect({ x: start - dot - s.row * 0.35, y: mid - dot / 2, w: dot, h: dot }, { fill: gateInk(r.color, look.background) });
    p.text(x0 - s.row * 0.5, mid, name, { size: s.row, color: ink, ha: "r", va: "m" });
    r.values.forEach((v, k) => {
      const cell = { x: x0 + k * s.w + gap / 2, y: y + gap / 2, w: s.w - gap, h: s.h - gap };
      p.rect(cell, v == null ? { stroke: faint, width: 0.4 } : { fill: rampColor(look, clamp(v, 0, 1)) });
    });
    p.text(x0 + wide + s.row * 0.4, mid, shareOf(d, r), { size: s.row * 0.9, color: ink, ha: "l", va: "m" });
  });

  const bottom = y0 + s.h * d.rows.length + s.size * 0.4;
  d.columns.forEach((c, k) => {
    const name = fitted(c.name, s.col, box.y + box.h - bottom);
    p.text(x0 + (k + 0.5) * s.w, bottom, name, { size: s.col, color: ink, ha: "r", va: "m", turn: true });
  });

  const { strip } = s;
  const label = { size: s.size * 0.9, color: ink, va: "m" as const };
  paintRamp(p, look, { ...strip, x: box.x + strip.x, y: box.y + strip.y });
  p.text(box.x + strip.x - s.size * 0.4, box.y + strip.y + strip.h / 2, "低", { ...label, ha: "r" });
  p.text(box.x + strip.x + strip.w + s.size * 0.4, box.y + strip.y + strip.h / 2, "高", { ...label, ha: "l" });
}
