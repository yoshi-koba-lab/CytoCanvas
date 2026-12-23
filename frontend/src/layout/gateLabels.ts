/** ゲートの名前と割合を、プロットの中に重ならないように置く。 */
import type { Ax, Geom, Px } from "./gateShape.ts";
import { outlinePx, rangeParts } from "./gateShape.ts";
import { quadrantSide } from "./gateDrag.ts";
import { textWidth } from "./painter.ts";

export interface LabelWish {
  id: string;
  /** 名前と割合。収まらなければ `short`（割合だけ）にする。 */
  full: string;
  short: string;
  /** 置きたいところ。x は `side` の側の端、y は文字の下端。 */
  x: number;
  y: number;
  side: "left" | "center" | "right";
  /** 使ってよい幅。 */
  room: number;
}

export interface Label {
  id: string;
  text: string;
  /** 文字の左端と下端と幅。 */
  x: number;
  y: number;
  w: number;
}

/** その点にある名前のゲート。 */
export const hitLabel = (labels: readonly Label[], q: Px, size: number): string | null =>
  labels.find((l) => q.x >= l.x - 2 && q.x <= l.x + l.w + 2 && q.y >= l.y - size && q.y <= l.y + 3)?.id ?? null;

const EDGE = 3;

/**
 * 前にあるものほど、置きたいところに置く。後のものは、重ならないところまで下げる。
 * `taken` は、もう書いてある文字（図の n と %）。
 */
export function placeLabels(
  wishes: readonly LabelWish[], width: number, height: number, size: number, taken: readonly Label[] = [],
): Label[] {
  const placed = [...taken];
  const line = size * 1.25;
  for (const o of wishes) {
    let text = o.full;
    let w = textWidth(text, size);
    if (w > Math.min(o.room, width - 2 * EDGE)) {
      text = o.short;
      w = textWidth(text, size);
    }
    if (!text) continue;
    const left = o.side === "left" ? o.x : o.side === "right" ? o.x - w : o.x - w / 2;
    const x = Math.max(EDGE, Math.min(left, width - w - EDGE));
    const top = size;
    const bottom = height - EDGE;
    let y = Math.max(top, Math.min(o.y, bottom));
    const hits = () => placed.some(
      (p) => x < p.x + p.w && p.x < x + w && Math.abs(p.y - y) < line);
    const down = y + line <= bottom;
    for (let i = 0; i < 12 && hits(); i += 1) y += down ? line : -line;
    placed.push({ id: o.id, text, x, y: Math.max(top, Math.min(y, bottom)), w });
  }
  return placed.slice(taken.length);
}

/** そのゲートの名前を置きたいところ。 */
export function labelSpot(
  geom: Geom, ax: Ax, ay: Ax, size: number,
): Pick<LabelWish, "x" | "y" | "side" | "room"> | null {
  const [w, h] = [ax.len, ay.len];
  switch (geom.k) {
    case "quad": {
      // 十字は、それぞれの隅へ
      const { left, up } = quadrantSide(geom.q);
      return {
        x: left ? EDGE : w - EDGE, y: up ? size + 1 : h - EDGE - 1,
        side: left ? "left" : "right", room: w / 2 - 2 * EDGE,
      };
    }
    case "rangeX":
      return { x: middle(rangeParts(geom, ax, ay), w), y: size + 1, side: "center", room: w };
    case "rangeY":
      return { x: w / 2, y: middle(rangeParts(geom, ax, ay), h) - 4, side: "center", room: w };
    default: {
      const pts = (outlinePx(geom, ax, ay) ?? []).filter((p) => Number.isFinite(p.x + p.y));
      if (!pts.length) return null;
      return {
        x: Math.min(...pts.map((p) => p.x)), y: Math.min(...pts.map((p) => p.y)) - 4,
        side: "left", room: w,
      };
    }
  }
}

/** 見えている中で、いちばん広い区間の真ん中。 */
function middle(parts: readonly [number, number][], length: number): number {
  const clamp = (v: number) => Math.max(0, Math.min(length, v));
  let best: [number, number] = [0, 0];
  for (const [lo, hi] of parts) {
    const [u, v] = [clamp(lo), clamp(hi)];
    if (!(v - u < best[1] - best[0])) best = [u, v];
  }
  return (best[0] + best[1]) / 2;
}
