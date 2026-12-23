/** ヒートマップ：明るさの位置、名前、置き場所、指したところ、描いたもの。 */
import { describe, expect, it } from "vitest";
import type { HeatResponse } from "../api/types.ts";
import { columnName, heatAt, heatShape, paintHeat, pictureOf, shareOf } from "./heat.ts";
import type { HeatPicture } from "./heat.ts";
import { ScenePainter } from "./painter.ts";

const spec = { type: "linear", T: 1 } as const;
const asked = {
  rows: [{ id: "a", name: "T細胞", color: "#112233" }, { id: "b", name: "B細胞", color: "#445566" }],
  columns: ["CD3", "CD19"].map((channel) => ({ channel, spec, range: [0, 1] as [number, number] })),
};
const answer: HeatResponse = {
  n: 200,
  rows: [{ gate_id: "a", n: 150, values: [0.8, 0.2] }, { gate_id: "b", n: 5, values: [0.3, null] }],
  ranges: [[0, 1], [0.1, 0.5]],
};
const picture = (each = false, a = asked) => pictureOf(answer, a, each, (ch) => `${ch}名 (${ch}-A)`);

describe("描く形", () => {
  it("明るさは、軸の範囲の中での位置。細胞がいなければ空", () => {
    const d = picture();
    expect(d.columns.map((c) => c.name)).toEqual(["CD3名", "CD19名"]);
    expect(d.rows.map((r) => r.values.map((v) => v && +v.toFixed(3)))).toEqual([[0.8, 0.25], [0.3, null]]);
  });

  it("列ごとに広げると、いちばん暗い集団が 0、明るい集団が 1。1つしかなければ真ん中", () => {
    expect(picture(true).rows.map((r) => r.values)).toEqual([[1, 0.5], [0, null]]);
  });

  it("取ったあとに消えた集団は、描かない", () => {
    expect(picture(false, { ...asked, rows: asked.rows.slice(1) }).rows.map((r) => r.id)).toEqual(["b"]);
  });

  it("列の名前は、付けた名前だけ。割合は、図の集団に対して", () => {
    expect(["CD3 (BV421-A)", "FSC-A", "(A)"].map(columnName)).toEqual(["CD3", "FSC-A", "(A)"]);
    const d = picture();
    expect(d.rows.map((r) => shareOf(d, r))).toEqual(["75%", "2.5%"]);
    expect(shareOf({ ...d, n: 0 }, { ...d.rows[0]!, n: 0 })).toBe("0.0%");
  });
});

/** 行・列の多さと、名前の長さを変えた図。 */
const made = (rows: number, columns: number, name = "C"): HeatPicture => ({
  n: 100,
  rows: Array.from({ length: rows }, (_, i) =>
    ({ id: `${i}`, name: `${name}${i}`, color: "#112233", n: 1, values: Array(columns).fill(0.5) })),
  columns: Array.from({ length: columns }, (_, i) => ({ channel: `${i}`, name: `${name}${i}` })),
});

describe("置き場所", () => {
  it.each([[1, 1], [12, 12], [40, 20], [3, 45]])("%i 行 × %i 列は、名前の分を残して枠に収まる", (rows, columns) => {
    for (const side of [120, 300, 900]) {
      for (const name of ["C", "とても長い名前を付けた集団とチャネル "]) {
        const s = heatShape(made(rows, columns, name), side);
        expect(s.left).toBeGreaterThan(0);
        expect(s.left + s.w * columns).toBeLessThan(side);
        expect(s.top).toBeGreaterThan(s.strip.y + s.strip.h);
        expect(s.top + s.h * rows).toBeLessThan(side);
        expect(Math.min(s.w, s.h)).toBeGreaterThan(0);
      }
    }
  });

  it("指したところの行と列が分かる。名前や割合の上なら、行だけ", () => {
    const d = made(4, 5);
    const s = heatShape(d, 300);
    const [x, y] = [s.left + 2.5 * s.w, s.top + 3.5 * s.h];
    expect(heatAt(d, s, x, y)).toEqual({ row: 3, col: 2 });
    expect(heatAt(d, s, 2, y)).toEqual({ row: 3, col: null });
    expect(heatAt(d, s, 298, y)).toEqual({ row: 3, col: null });
    expect(heatAt(d, s, x, s.top - 3)).toBeNull();
    expect(heatAt(d, s, x, s.top + 4 * s.h + 3)).toBeNull();
  });
});

describe("描いたもの", () => {
  const draw = (d: HeatPicture) => {
    const p = new ScenePainter();
    p.page(320, 320);
    paintHeat(p, d, { colormap: "viridis", colormapReverse: false, background: "light" }, { x: 10, y: 10, w: 300, h: 300 });
    return p.done("").pages[0]!.ops;
  };
  /** 文字と、その場所。 */
  const texts = (d: HeatPicture) =>
    draw(d).flatMap((o) => (o[0] === "text" ? [{ x: Number(o[1]), y: Number(o[2]), s: String(o[8]) }] : []));
  const fillsOf = (d: HeatPicture) => draw(d).flatMap((o) => (o[0] === "rect" && o[5] ? [o[5]] : []));

  it("名前・割合・目盛が並び、明るいほど目盛の終わりの色になる", () => {
    const all = texts(picture());
    expect(all.map((t) => t.s)).toEqual(["T細胞", "75%", "B細胞", "2.5%", "CD3名", "CD19名", "低", "高"]);
    const [, low, high, over] = fillsOf({ ...made(1, 3), rows: [{ ...made(1, 3).rows[0]!, values: [0, 1, 7] }] });
    expect(low).not.toBe(high);
    expect(over).toBe(high); // 範囲の外は、端の色
  });

  it("入らない長さの名前は、枠の中で切る", () => {
    for (const t of texts(made(6, 6, "とても長い名前を付けた集団とチャネル "))) {
      expect(t.x).toBeGreaterThan(10);
      expect(t.x).toBeLessThan(310);
      expect(t.y).toBeLessThan(310);
      if (t.s.startsWith("とても")) expect(t.s.endsWith("…")).toBe(true);
    }
  });
});
