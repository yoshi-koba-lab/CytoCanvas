/** プレートの図：ウェルの置き場所と名前、選ぶ範囲、描いたもの。 */
import { describe, expect, it } from "vitest";
import type { PlateData } from "../render/plotData.ts";
import { ScenePainter } from "./painter.ts";
import { paintPlate, plateShape, rowName, spanAt, spanOf, wellCenter, wellName, wellsIn, wellsName } from "./plate.ts";

const FORMATS: [number, number][] = [[2, 3], [4, 6], [8, 12], [16, 24], [32, 48]];

describe("ウェルの置き場所", () => {
  it.each(FORMATS)("%i × %i は、名前と目盛の帯を残して枠に収まる", (rows, cols) => {
    for (const side of [120, 254, 900]) {
      const s = plateShape(rows, cols, side);
      const [x, y] = wellCenter(s, rows * cols - 1);
      expect(s.left).toBeGreaterThan(s.size);
      expect(s.top).toBeGreaterThan(s.size);
      expect(x + s.r).toBeLessThan(side);
      expect(y + s.r).toBeLessThan(s.strip.y);
      expect(s.r * 2).toBeLessThan(s.pitch);
    }
  });

  it("指したところのウェルが分かる。行や列の名前は、その全部", () => {
    const s = plateShape(8, 12, 254);
    for (const well of [0, 11, 40, 95]) {
      const [x, y] = wellCenter(s, well);
      expect(wellsIn(spanAt(s, x, y)!, 12)).toEqual([well]);
    }
    const [x, y] = wellCenter(s, 14); // B3
    expect(spanAt(s, s.left - 4, y)).toEqual({ r0: 1, r1: 1, c0: 0, c1: 11 });
    expect(spanAt(s, x, s.top - 4)).toEqual({ r0: 0, r1: 7, c0: 2, c1: 2 });
    expect(wellsIn(spanAt(s, s.left - 4, s.top - 4)!, 12)).toHaveLength(96);
    expect(spanAt(s, x, 250)).toBeNull();
    expect(spanAt(s, 253, y)).toBeNull();
  });
});

describe("ウェルの名前", () => {
  it("Z の次は AA", () => {
    expect([0, 25, 26, 31].map(rowName)).toEqual(["A", "Z", "AA", "AF"]);
    expect([wellName(0, 12), wellName(95, 12), wellName(26 * 48 + 47, 48)]).toEqual(["A1", "H12", "AA48"]);
  });

  it("長方形に並んでいれば、両端で呼ぶ", () => {
    const at = (r: number, c: number) => ({ r0: r, r1: r, c0: c, c1: c });
    const block = wellsIn(spanOf(at(1, 5), at(0, 0)), 12);
    expect(wellsName(block, 12)).toBe("A1–B6");
    expect(wellsName([7], 12)).toBe("A8");
    expect(wellsName(block.slice(1), 12)).toBeNull();
    expect(wellsName([], 12)).toBeNull();
  });
});

describe("描いたもの", () => {
  const plate = (events: number[][], values: (number | null)[]): PlateData =>
    ({ rows: 2, cols: 3, events, sorted: [1, 1, 1, 1, 0, 0], values, range: [0, 1] });
  const draw = (d: PlateData) => {
    const p = new ScenePainter();
    p.page(260, 280);
    paintPlate(p, d, { colormap: "viridis", colormapReverse: false, background: "light" }, { x: 10, y: 20, w: 240, h: 240 });
    const { ops } = p.done("").pages[0]!;
    return { texts: ops.filter((o) => o[0] === "text").map((o) => o[8]), rings: ops.filter((o) => o[0] === "path") };
  };

  it("細胞の入ったウェルだけを塗り、数は2個以上のウェルがあるときだけ書く", () => {
    const one = draw(plate([[4], [9], [], [], [], []], [0, 1, null, null, null, null]));
    expect(one.rings).toHaveLength(6);
    expect(one.rings.filter((r) => r[3])).toHaveLength(2);
    expect(one.texts).toEqual(["A", "B", "1", "2", "3"]);
    const many = draw(plate([[4, 5, 6], [9], [], [], [], []], [0.2, 0.9, null, null, null, null]));
    expect(many.texts).toEqual(["A", "B", "1", "2", "3", "3", "1"]);
  });
});
