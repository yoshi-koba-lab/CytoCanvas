import { expect, test } from "vitest";
import { REACH, fillRings, mapGates } from "./gateMap.ts";
import type { GateMap, Plan, Pt } from "./gateMap.ts";

const N = 64;
const box = (x0: number, y0: number, x1: number, y1: number): Pt[] => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const closed = (pts: Pt[]): Plan => ({ rings: [pts], strokes: [{ pts, closed: true }] });
const at = (x: number, y: number) => 4 * (Math.floor(y * N) * N + Math.floor(x * N));
const cells = (rings: Pt[][]) => {
  let n = 0;
  fillRings(rings, N, (_, from, to) => (n += to - from));
  return n / (N * N);
};

/** shaders.ts の lineAt と同じ読み方。 */
function lineAt({ n, data }: GateMap, x: number, y: number) {
  const [cx, cy] = [Math.floor(x * n), Math.floor(y * n)];
  const [d, turn, who] = data.slice(4 * (cy * n + cx), 4 * (cy * n + cx) + 3) as unknown as [number, number, number];
  const a = (turn / 256) * 2 * Math.PI;
  const off = (x - (cx + 0.5) / n) * Math.cos(a) + (y - (cy + 0.5) / n) * Math.sin(a);
  return { d: Math.abs((d / 255) * REACH + off), who };
}

test("形の中のマスを数えると、面積になる", () => {
  expect(cells([box(0.25, 0.25, 0.75, 0.5)])).toBeCloseTo(0.125, 6);
  expect(cells([[[0, 0], [1, 0], [0, 1]]])).toBeCloseTo(0.5, 1);
  // 枠からはみ出したところは数えない。中の穴は抜ける
  expect(cells([box(-1, 0.5, 2, 3)])).toBeCloseTo(0.5, 6);
  expect(cells([box(0, 0, 1, 1), box(0.25, 0.25, 0.75, 0.75)])).toBeCloseTo(0.75, 6);
  expect(cells([box(0.2, 0.2, 0.2, 0.8)])).toBe(0);
});

test("重なったゲートは、小さいほうが手前", () => {
  const { data } = mapGates([closed(box(0.4, 0.4, 0.6, 0.6)), closed(box(0.1, 0.1, 0.9, 0.9))], N);
  expect([data[at(0.5, 0.5) + 3], data[at(0.2, 0.2) + 3], data[at(0.05, 0.5) + 3]]).toEqual([1, 2, 0]);
});

test("線までの距離を、マスの間でも正しく読める", () => {
  const m = mapGates([closed(box(0.3, 0.3, 0.7, 0.7)), { rings: [], strokes: [{ pts: [[0, 1], [1, 0.4]], closed: false }] }], N);
  for (const dx of [-0.012, -0.004, 0, 0.003, 0.009]) {
    expect(lineAt(m, 0.3 + dx, 0.5).d).toBeCloseTo(Math.abs(dx), 3);
    expect(lineAt(m, 0.5, 0.3 + dx).d).toBeCloseTo(Math.abs(dx), 3);
    expect(lineAt(m, 0.3, 0.5).who).toBe(1);
  }
  // 斜めの線
  const slope = Math.hypot(1, 0.6);
  for (const dy of [-0.01, 0, 0.006]) {
    expect(lineAt(m, 0.15, 1 - 0.6 * 0.15 + dy).d).toBeCloseTo(Math.abs(dy) / slope, 3);
    expect(lineAt(m, 0.15, 1 - 0.6 * 0.15 + dy).who).toBe(2);
  }
  // 角の先へは伸びない
  expect(lineAt(m, 0.7 + 0.012, 0.7).d).toBeGreaterThan(0.01);
  // 遠いところには、線が無い
  expect(m.data[at(0.5, 0.45) + 2]).toBe(0);
});
