/** ゲートの名前の置き場所。 */
import { describe, expect, it } from "vitest";
import type { DisplaySpec } from "../api/types.ts";
import { makeAx } from "./gateShape.ts";
import type { Geom } from "./gateShape.ts";
import { hitLabel, labelSpot, placeLabels } from "./gateLabels.ts";
import type { LabelWish } from "./gateLabels.ts";

const SIDE = 300;
const LINE = 11 * 1.25;
const wish = (id: string, o: Partial<LabelWish> = {}): LabelWish =>
  ({ id, full: `${id} 12.3%`, short: "12.3%", x: 40, y: 80, side: "left", room: SIDE, ...o });
const place = (...w: LabelWish[]) => placeLabels(w, SIDE, SIDE, 11);

describe("placeLabels", () => {
  it("先のものは置きたいところに、重なるものはその下へ", () => {
    const [a, b, c] = place(wish("P1"), wish("P2"), wish("P3", { x: 200 }));
    expect(a).toMatchObject({ x: 40, y: 80 });
    expect(b).toMatchObject({ x: 40, y: 80 + LINE });
    expect(c).toMatchObject({ x: 200, y: 80 });
  });

  it("いちばん下では、上へずらす", () => {
    const [a, b] = place(wish("P1", { y: 999 }), wish("P2", { y: 999 }));
    expect(a!.y).toBeLessThanOrEqual(SIDE);
    expect(b!.y).toBeCloseTo(a!.y - LINE);
  });

  it("プロットからはみ出さない", () => {
    for (const l of place(wish("P1", { x: -50, y: -50 }), wish("P2", { x: 999, side: "right" }))) {
      expect(l.x).toBeGreaterThanOrEqual(0);
      expect(l.x + l.w).toBeLessThanOrEqual(SIDE);
      expect(l.y).toBeGreaterThanOrEqual(11);
    }
  });

  it("名前が収まらなければ割合だけ。割合がまだ無ければ出さない", () => {
    const long = { full: "とても長い名前のゲート 12.3%", room: 60 };
    expect(place(wish("P1", long))[0]!.text).toBe("12.3%");
    expect(place(wish("P1", { ...long, short: "" }))).toEqual([]);
  });

  it("もう書いてある文字も避ける", () => {
    const stats = { id: "", text: "n = 1,000", x: 200, y: 14, w: 96 };
    const [l, ...rest] = placeLabels([wish("P1", { x: 210, y: 12 })], SIDE, SIDE, 11, [stats]);
    expect(rest).toEqual([]);
    expect(l!.y).toBeGreaterThanOrEqual(12 + LINE);
  });

  it("押したところの名前を見つける", () => {
    const labels = place(wish("P1"), wish("P2"));
    const [, b] = labels;
    expect(hitLabel(labels, { x: b!.x + b!.w / 2, y: b!.y - 4 }, 11)).toBe("P2");
    expect(hitLabel(labels, { x: 45, y: 76 }, 11)).toBe("P1");
    expect(hitLabel(labels, { x: 45, y: 200 }, 11)).toBeNull();
  });
});

describe("labelSpot", () => {
  const spec: DisplaySpec = { type: "linear", T: 1 };
  const ax = makeAx(spec, [0, 1], SIDE, false);
  const ay = makeAx(spec, [0, 1], SIDE, true);
  const at = (g: Geom) => labelSpot(g, ax, ay, 11)!;

  it("四分割は、それぞれの隅", () => {
    const [q1, q2, q3, q4] = ["Q1", "Q2", "Q3", "Q4"].map((q) => at({ k: "quad", xs: 0.5, ys: 0.5, q }));
    expect([q1!.side, q2!.side, q3!.side, q4!.side]).toEqual(["left", "right", "left", "right"]);
    expect(q1!.y).toBe(q2!.y);
    expect(q3!.y).toBe(q4!.y);
    expect(q1!.y).toBeLessThan(q3!.y);
  });

  it("区間は、見えている部分の真ん中", () => {
    expect(at({ k: "rangeX", lo: 0.2, hi: 0.4 }).x).toBeCloseTo(0.3 * SIDE);
    expect(at({ k: "rangeX", lo: 0.8, hi: 5 }).x).toBeCloseTo(0.9 * SIDE);
    // 軸のまったく外にあるものは、その側の端
    expect(at({ k: "rangeX", lo: 3, hi: 5 }).x).toBeCloseTo(SIDE);
  });

  it("途中を除いた区間は、広く残ったほうの真ん中", () => {
    const g: Geom = { k: "rangeX", lo: 0, hi: 1, open: ["x-", "x+"], holes: [[0.3, 0.4]] };
    expect(at(g).x).toBeCloseTo(0.7 * SIDE);
  });

  it("囲んだゲートは、左上の外側", () => {
    const s = at({ k: "rect", x0: 0.2, x1: 0.6, y0: 0.1, y1: 0.7 });
    expect(s.x).toBeCloseTo(0.2 * SIDE);
    expect(s.y).toBeLessThan(0.3 * SIDE);
  });
});
