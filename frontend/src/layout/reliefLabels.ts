/** 立体の図の、ゲートの割合と名前。山頂から竿を立てて、重ならないところに置く。 */
import type { GateCounts } from "../api/types.ts";
import { percentText } from "../lib/gates.ts";
import { rgbHex } from "../render/oklch.ts";
import type { Paper } from "../render/relief/look.ts";
import type { Label, LabelWish } from "./gateLabels.ts";
import { labelSpot } from "./gateLabels.ts";
import type { Ax, Geom } from "./gateShape.ts";
import { circle, textWidth } from "./painter.ts";
import type { Painter } from "./painter.ts";

export interface ReliefWish {
  id: string;
  name: string;
  /** 割合（"43.9"）。まだ数えていなければ空。 */
  percent: string;
  /** 細胞の数（大きく映すときだけ）。 */
  count: string;
  /** 山頂。無ければ、真上から見たときのところに置く。 */
  summit: readonly [number, number] | null;
  /** 真上から見たときに置きたいところ。 */
  spot: Pick<LabelWish, "x" | "y" | "side" | "room">;
}

/** そのゲートの名前の置き方。見えていないゲートなら null。`detailed` なら、細胞の数も書く。 */
export function wishOf(
  { id, name, geom }: { id: string; name: string; geom: Geom }, c: GateCounts | undefined,
  { ax, ay, size, detailed }: { ax: Ax; ay: Ax; size: number; detailed: boolean },
  summit: ReliefWish["summit"],
): ReliefWish | null {
  const spot = labelSpot(geom, ax, ay, size);
  return spot && {
    id, name, summit, spot,
    percent: c ? percentText(c, detailed) : "",
    count: c && detailed ? c.n.toLocaleString("en-US") : "",
  };
}

/** 文字のひと続き。`at` は名前全体の左端から、`gap` は前の文字からの距離。 */
export interface Part {
  what: "percent" | "sign" | "name" | "count";
  text: string;
  size: number;
  at: number;
  gap: number;
}

export interface ReliefLabel extends Label {
  /** 割合の文字の大きさ。 */
  size: number;
  parts: Part[];
  /** 山頂から立てる竿。 */
  pole: { x: number; from: number; to: number } | null;
  /** 置き方の候補の、何番目か。 */
  pick: number;
}

/** 割合の文字の大きさ。ゲートが多い図では小さくする。 */
export function reliefSize(side: number, gates: number, single: boolean): number {
  const full = single ? Math.min(40, Math.max(22, side * 0.062)) : Math.min(24, Math.max(13, side * (24 / 356)));
  return Math.max(12, full * (gates <= 4 ? 1 : gates <= 8 ? 0.8 : 0.66));
}
/** 名前の文字の大きさ。割合より大きくはしない。 */
const nameSize = (size: number) => Math.max(Math.min(11, size * 0.84), size * 0.42);

const DIGIT = 0.76; // 数字の高さ（文字の大きさに対して）

function partsOf(w: ReliefWish, size: number, room: number): { parts: Part[]; w: number } {
  const name = nameSize(size);
  const parts: Part[] = [];
  let at = 0;
  const add = (what: Part["what"], text: string, s: number, gap: number, bold = false) => {
    if (!text) return;
    const skip = at ? gap : 0;
    parts.push({ what, text, size: s, at: at + skip, gap: skip });
    at += skip + textWidth(text, s, bold);
  };
  add("percent", w.percent, size, 0);
  add("sign", w.percent && "%", Math.max(7.5, size * 0.54), 1.5);
  const short = { parts: [...parts], w: at };
  add("name", w.name, name, size * 0.26, true);
  add("count", w.count, name * 0.82, name * 0.5);
  return at > room && short.parts.length ? short : { parts, w: at };
}

interface Rect { x: number; y: number; w: number; h: number }
const rectOf = (l: Pick<Label, "x" | "y" | "w">, size: number): Rect =>
  ({ x: l.x - 2, y: l.y - DIGIT * size - 1, w: l.w + 4, h: (DIGIT + 0.2) * size + 2 });
const shared = (a: Rect, b: Rect) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** その点にある名前のゲート。 */
export const hitRelief = (labels: readonly ReliefLabel[], x: number, y: number): string | null =>
  labels.find((l) => {
    const r = rectOf(l, l.size);
    return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  })?.id ?? null;

/**
 * 先のものほど、置きたいところに置く。`taken` は、もう書いてある文字。`before` は、すぐ前の置き方
 * （回している間に、あちこちへ跳ばない）。
 */
export function placeRelief(
  wishes: readonly ReliefWish[], width: number, height: number, size: number,
  { taken = [], before = [] }: { taken?: readonly Rect[]; before?: readonly ReliefLabel[] } = {},
): ReliefLabel[] {
  const out: ReliefLabel[] = [];
  const used = [...taken];
  for (const o of wishes) {
    const { parts, w } = partsOf(o, size, Math.min(o.summit ? width : o.spot.room, width) - 4);
    if (!parts.length) continue;
    const spots = [...(o.summit ? aboveSummit(o.summit, w, size) : []), ...beside(o.spot, w, size, height)];
    const last = before.find((l) => l.id === o.id)?.pick;
    let best: { score: number; x: number; y: number; pole: ReliefLabel["pole"]; pick: number } | null = null;
    spots.forEach((s, i) => {
      const x = Math.min(Math.max(s.x, 2), Math.max(2, width - w - 2));
      const y = Math.min(Math.max(s.y, DIGIT * size + 2), height - 3);
      const r = rectOf({ x, y, w }, size);
      const over = used.reduce((a, b) => a + shared(r, b), 0) / (r.w * r.h);
      const moved = (Math.abs(x - s.x) + Math.abs(y - s.y)) / size;
      const score = over * 20 + moved * 0.9 + i * 0.12 - (i === last ? 0.7 : 0);
      if (!best || score < best.score - 1e-9) best = { score, x, y, pole: s.pole, pick: i };
    });
    const { x, y, pole, pick } = best!;
    used.push(rectOf({ x, y, w }, size));
    if (pole) used.push({ x: pole.x - 2, y: pole.to, w: 4, h: pole.from - pole.to + 4 });
    out.push({ id: o.id, text: [o.percent && `${o.percent}%`, o.name].filter(Boolean).join(" "), x, y, w, size, parts, pole, pick });
  }
  return out;
}

type Spot = { x: number; y: number; pole: ReliefLabel["pole"] };

/** 山頂の右か左。竿の長さを変えて、すき間を探す。 */
function aboveSummit([sx, sy]: readonly [number, number], w: number, size: number): Spot[] {
  return [1.12, 0.62, 1.75, 2.4, 3.1, 0, 4, 5, 6].flatMap((k) => {
    // 図の上の端に近ければ、入る長さまで
    const long = Math.max(0, Math.min(k * size, sy - 3));
    const pole = long > 4 ? { x: sx, from: sy, to: sy - long } : null;
    const gap = long < size * 0.6 ? size * 0.62 : size * 0.38;
    const y = sy - long + size * 0.54;
    return [{ x: sx + gap, y, pole }, { x: sx - gap - w, y, pole }];
  });
}

function beside({ x, y, side }: ReliefWish["spot"], w: number, size: number, height: number): Spot[] {
  const left = side === "left" ? x : side === "right" ? x - w : x - w / 2;
  const line = size * 1.05;
  const down = y + line < height;
  return Array.from({ length: 12 }, (_, i) => ({ x: left, y: y + (down ? i : -i) * line, pole: null }));
}

/** 書き出しで描く。画面では、同じ場所に components/gates/ReliefLabels.tsx が描く。 */
export function paintReliefLabels(
  p: Painter, labels: readonly ReliefLabel[], at: { x: number; y: number }, paper: Paper, colorOf: (id: string) => string,
): void {
  for (const { pole } of labels) {
    if (!pole) continue;
    p.path([[at.x + pole.x, at.y + pole.from], [at.x + pole.x, at.y + pole.to]], { stroke: paper.ink, width: 0.9 });
    p.path(circle(at.x + pole.x, at.y + pole.from, 2.4), { fill: rgbHex(paper.board), stroke: paper.ink, width: 1 }, true);
  }
  // 縁を全部敷いてから、文字を書く（隣の文字の縁が、上にかからない）
  for (const outlined of [true, false]) {
    for (const l of labels) {
      for (const part of l.parts) {
        p.text(at.x + l.x + part.at, at.y + l.y, part.text, {
          size: part.size, bold: part.what === "name",
          color: part.what === "name" ? colorOf(l.id) : part.what === "count" ? paper.soft : paper.ink,
          ...(outlined ? { outline: { ...paper.halo, width: l.size / 5.6 } } : {}),
        });
      }
    }
  }
}
