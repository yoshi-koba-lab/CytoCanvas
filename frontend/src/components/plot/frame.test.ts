import { describe, expect, it } from "vitest";
import { textWidth } from "../../layout/painter.ts";
import { HEAD_H, frameFor, gridFor, squareIn, tileHeight, withoutOverlap } from "./frame.ts";

describe("プロットの枠", () => {
  it("タイルの高さの中に、幅いっぱいの正方形がちょうど入る", () => {
    for (const rem of [14.6, 16, 18]) {
      const f = frameFor(rem);
      for (const w of [240, 300, 361, 380, 545, 900]) {
        const inner = { w: w - 2, h: tileHeight(w, rem) - 2 - Math.round((HEAD_H * rem) / 16) };
        const at = squareIn(inner.w, inner.h, f);
        expect(at.side).toBe(inner.w - f.left - f.right);
        expect([at.x, at.y]).toEqual([f.left, f.top]);
        expect(at.y + at.side + f.bottom).toBe(inner.h);
      }
    }
  });

  it("目盛・つまみ・名前の行は、余白の中で重ならない", () => {
    for (const rem of [14.6, 16, 18]) {
      const f = frameFor(rem);
      expect(f.barX + f.bar + f.row + f.rowEdge).toBeLessThanOrEqual(f.bottom);
      expect(f.barY + f.bar).toBeLessThanOrEqual(f.left);
      expect(f.rowEdge + f.row).toBeLessThanOrEqual(f.left - f.barY - f.bar);
    }
  });

  it("余った向きには中央に置く", () => {
    const f = frameFor(16);
    const at = squareIn(1000, 500, f);
    expect(at.side).toBe(500 - f.top - f.bottom);
    expect(at.x).toBeGreaterThan(f.left);
    expect(at.x + at.side + f.right).toBeLessThanOrEqual(1000);
  });
});

describe("タイルの並び", () => {
  const base = { height: 2000, gap: 10, min: 220, rem: 16 };

  it("使える幅を埋める", () => {
    for (let width = 500; width < 1800; width += 37) {
      const g = gridFor({ ...base, width, want: 380 });
      const used = g.cols * g.width + (g.cols - 1) * 10;
      expect(used).toBeLessThanOrEqual(width);
      expect(width - used).toBeLessThan(g.cols);
    }
  });

  it("列の数は、望みの幅にいちばん近いもの", () => {
    expect(gridFor({ ...base, width: 1180, want: 380 })).toEqual({ cols: 3, width: 386 });
    expect(gridFor({ ...base, width: 1180, want: 600 }).cols).toBe(2);
    expect(gridFor({ ...base, width: 1180, want: 220 }).cols).toBe(5);
  });

  it("1枚が画面の高さを超えない", () => {
    const g = gridFor({ ...base, width: 1180, height: 640, want: 900 });
    expect(g.cols).toBe(1);
    expect(tileHeight(g.width, 16)).toBeLessThanOrEqual(640);
    expect(tileHeight(g.width + 1, 16)).toBeGreaterThan(640);
  });

  it("狭くても、読める幅は保つ", () => {
    expect(gridFor({ ...base, width: 150, height: 100, want: 380 })).toEqual({ cols: 1, width: 220 });
  });

  it("枚数が少なければ、全部が見える範囲で大きくする", () => {
    const at = (n: number) => gridFor({ ...base, width: 940, height: 820, want: 340, n });
    const bottom = (g: { cols: number; width: number }, n: number) => {
      const rows = Math.ceil(n / g.cols);
      return rows * tileHeight(g.width, base.rem) + (rows - 1) * base.gap;
    };
    expect(at(0)).toEqual({ cols: 3, width: 306 });
    expect(at(1).cols).toBe(1);
    expect(at(1).width).toBeGreaterThan(700);
    expect(at(2)).toEqual({ cols: 2, width: 465 });
    expect(at(3).cols).toBe(2);
    for (const n of [1, 2, 3, 4]) expect(bottom(at(n), n)).toBeLessThanOrEqual(820);
    expect(at(5)).toEqual(at(0));
  });
});

describe("目盛の数字", () => {
  const marks = (step: number) => Array.from({ length: 6 }, (_, i) => ({ at: i * step, label: `${i * 50}K` }));

  it("重ならなければ、全部出す", () => {
    expect(withoutOverlap(marks(60), 11).map((m) => m.label).filter(Boolean)).toHaveLength(6);
  });

  it("重なるところは数字だけを消し、線は残す。最大値の側を優先する", () => {
    const out = withoutOverlap(marks(20), 11).reverse(); // 左から右
    expect(out).toHaveLength(6);
    expect(out.at(-1)!.label).toBe("250K");
    const shown = out.filter((m) => m.label);
    expect(shown.length).toBeLessThan(6);
    for (const [i, m] of shown.slice(1).entries()) {
      const before = shown[i]!;
      expect(m.at - textWidth(m.label, 11) / 2).toBeGreaterThan(before.at + textWidth(before.label, 11) / 2);
    }
  });
});
