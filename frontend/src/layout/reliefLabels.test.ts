import { describe, expect, it } from "vitest";
import type { TextStyle } from "./painter.ts";
import { PAPER } from "../render/relief/look.ts";
import { hitRelief, paintReliefLabels, placeRelief, reliefSize, wishOf } from "./reliefLabels.ts";
import type { ReliefLabel, ReliefWish } from "./reliefLabels.ts";
import { makeAx } from "./gateShape.ts";
import type { Geom } from "./gateShape.ts";
import type { Painter } from "./painter.ts";

const wish = (id: string, x: number, y: number, more: Partial<ReliefWish> = {}): ReliefWish => ({
  id, name: `Region ${id}`, percent: "12.3", count: "", summit: [x, y], spot: { x, y, side: "left", room: 300 }, ...more,
});
const boxOf = (l: ReliefLabel) => ({ x0: l.x, x1: l.x + l.w, y0: l.y - 0.76 * l.size, y1: l.y + 0.2 * l.size });
const cross = (a: ReliefLabel, b: ReliefLabel) => {
  const [p, q] = [boxOf(a), boxOf(b)];
  return Math.min(p.x1, q.x1) - Math.max(p.x0, q.x0) > 1 && Math.min(p.y1, q.y1) - Math.max(p.y0, q.y0) > 1;
};
const sizeOf = (l: ReliefLabel, what: string) => l.parts.find((p) => p.what === what)!.size;

describe("立体の図の、割合と名前", () => {
  it("割合は、名前より小さくならない。小さい図にゲートが多くても", () => {
    for (const side of [150, 165, 250, 356, 700]) {
      for (const gates of [1, 4, 5, 8, 9, 30]) {
        for (const single of [false, true]) {
          const size = reliefSize(side, gates, single);
          const [l] = placeRelief([wish("1", side / 2, side / 2)], side, side, size);
          expect(size).toBeGreaterThanOrEqual(12);
          expect(sizeOf(l!, "percent")).toBeGreaterThan(sizeOf(l!, "name"));
          expect(sizeOf(l!, "sign")).toBeLessThan(sizeOf(l!, "percent"));
        }
      }
    }
  });

  it("混んだ小さい図でも、文字どうしは重ならず、図の中に収まる", () => {
    const wishes = Array.from({ length: 9 }, (_, i) => wish(String(i), 25 + (i % 3) * 45, 50 + Math.floor(i / 3) * 40));
    const labels = placeRelief(wishes, 170, 170, reliefSize(170, 9, false));
    expect(labels).toHaveLength(9);
    labels.forEach((l, i) => {
      expect(l.x).toBeGreaterThanOrEqual(0);
      expect(l.x + l.w).toBeLessThanOrEqual(170);
      expect(boxOf(l).y0).toBeGreaterThanOrEqual(0);
      expect(l.y).toBeLessThanOrEqual(170);
      for (const o of labels.slice(i + 1)) expect([l.id, o.id, cross(l, o)]).toEqual([l.id, o.id, false]);
    });
  });

  it("先に書いた文字（図の n など）を避ける", () => {
    const size = 20, free = placeRelief([wish("1", 60, 60)], 300, 300, size)[0]!;
    const { x0, y0 } = boxOf(free);
    const moved = placeRelief([wish("1", 60, 60)], 300, 300, size, { taken: [{ x: x0, y: y0, w: 120, h: 20 }] })[0]!;
    expect(Math.abs(moved.x - free.x) + Math.abs(moved.y - free.y)).toBeGreaterThan(10);
  });

  it("少し回しただけでは、置き方を替えない", () => {
    const two = (x: number) => [wish("1", 100, 100), wish("2", x, 104)];
    const jump = (before: readonly ReliefLabel[]) => placeRelief(two(190), 400, 300, 20, { before }).map((l) => l.pick);
    const near = placeRelief(two(188), 400, 300, 20);
    expect(jump(near)).toEqual(near.map((l) => l.pick));
  });

  it("使える幅が狭ければ、名前を省いて割合だけにする", () => {
    const [l] = placeRelief([wish("1", 0, 0, { summit: null, spot: { x: 3, y: 20, side: "left", room: 60 } })], 300, 300, 16);
    expect(l!.parts.map((p) => p.what)).toEqual(["percent", "sign"]);
    expect(l!.pole).toBeNull();
    expect(l!.text).toBe("12.3% Region 1");
  });

  it("名前のところを押すと、そのゲートになる", () => {
    const labels = placeRelief([wish("a", 60, 100), wish("b", 200, 220)], 400, 400, 20);
    for (const l of labels) expect(hitRelief(labels, l.x + l.w / 2, l.y - 5)).toBe(l.id);
    expect(hitRelief(labels, 390, 10)).toBeNull();
  });

  it("細胞の数は、大きく映すときだけ書く。まだ数えていなければ、名前だけ", () => {
    const [ax, ay] = [makeAx({ type: "linear", T: 100 }, [0, 1], 300, false), makeAx({ type: "linear", T: 100 }, [0, 1], 300, true)];
    const geom: Geom = { k: "rect", x0: 10, x1: 40, y0: 10, y1: 40 };
    const c = { n: 12345, pct_parent: 43.876, pct_total: 20 };
    const of = (detailed: boolean, counts?: typeof c) =>
      wishOf({ id: "g", name: "T", geom }, counts, { ax, ay, size: 20, detailed }, null)!;
    expect(of(false, c)).toMatchObject({ percent: "43.9", count: "" });
    expect(of(true, c)).toMatchObject({ percent: "43.88", count: "12,345" });
    expect(of(true)).toMatchObject({ percent: "", count: "" });
  });

  it("書き出しでは、縁を全部敷いてから文字を書く（隣の文字に、縁がかからない）", () => {
    const wrote: [string, TextStyle][] = [];
    const p = { path: () => undefined, text: (_x: number, _y: number, s: string, t: TextStyle) => wrote.push([s, t]) } as unknown as Painter;
    paintReliefLabels(p, placeRelief([wish("a", 60, 100), wish("b", 200, 220)], 400, 400, 20), { x: 0, y: 0 }, PAPER.light, () => "#112233");
    const outlined = wrote.map(([, t]) => !!t.outline);
    expect(outlined).toEqual([...Array(6).fill(true), ...Array(6).fill(false)]);
    expect(wrote.slice(6).map(([s]) => s)).toEqual(["12.3", "%", "Region a", "12.3", "%", "Region b"]);
    expect(wrote.filter(([s, t]) => s.startsWith("Region") && !t.outline).every(([, t]) => t.color === "#112233" && t.bold)).toBe(true);
  });
});
