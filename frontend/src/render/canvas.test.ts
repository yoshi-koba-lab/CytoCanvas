import { describe, expect, it } from "vitest";
import { densityDots, filledCells, paintDots, valueDots } from "./canvas.ts";

/** 描いた画素を覚えておく canvas。`px(x, y)` は "#rrggbb"（何も無ければ null）。 */
function fake(w: number, h: number) {
  let data = new Uint8ClampedArray(w * h * 4);
  const ctx = {
    canvas: { width: w, height: h, style: { width: `${w}px` } },
    createImageData: () => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (img: { data: Uint8ClampedArray<ArrayBuffer> }) => { data = img.data; },
  } as unknown as CanvasRenderingContext2D;
  const px = (x: number, y: number) => {
    const [r, g, b, a] = data.slice((y * w + x) * 4, (y * w + x) * 4 + 4);
    return a ? "#" + [r, g, b].map((v) => v!.toString(16).padStart(2, "0")).join("") : null;
  };
  return { ctx, px, drawn: () => { let n = 0; for (let i = 3; i < data.length; i += 4) if (data[i]) n++; return n; } };
}
/** 赤 = 段の番号 */
const lut = Uint8Array.from({ length: 768 }, (_, i) => (i % 3 === 0 ? i / 3 : 0));

/** 件数の格子を1色で描く。 */
const dot = (ctx: CanvasRenderingContext2D, counts: ArrayLike<number>, bins: number, color: string, n: number) =>
  paintDots(ctx, bins, [{ cells: filledCells(counts), color, n }]);

describe("マスの点", () => {
  it("横は左から、縦は下から数える", () => {
    const { ctx, px } = fake(40, 40);
    const counts = new Uint16Array(100);
    counts[2 * 10 + 1] = 1; // x が3番目、y が下から2番目
    dot(ctx, counts, 10, "#123456", 1);
    expect(px(2 * 4 + 1, 40 - 2 * 4 + 1)).toBe("#123456");
    expect(px(1 * 4 + 1, 40 - 3 * 4 + 1)).toBeNull();
  });

  it("隣り合うマスの間に隙間ができない（マスのほうが大きくても、半端でも）", () => {
    for (const side of [40, 37, 25]) {
      const { ctx, drawn } = fake(side, side);
      dot(ctx, new Uint16Array(100).fill(1000), 10, "#000000", 100_000);
      expect(drawn()).toBe(side * side);
    }
  });

  it("細胞が多いほど点は小さい", () => {
    const area = (n: number) => {
      const { ctx, drawn } = fake(400, 400);
      ctx.canvas.style.width = "200px"; // 画素の細かい画面
      const counts = new Float64Array(400 * 400);
      counts[200 * 400 + 200] = n;
      dot(ctx, counts, 400, "#000000", n);
      return drawn();
    };
    expect([area(100), area(4_000), area(1_000_000)]).toEqual([25, 9, 4]); // 2.4・1.4・1 画素（×2）
  });
});

describe("密度図", () => {
  it("薄い順に並べ、細胞のいないマス（0）は描かない", () => {
    const d = densityDots(Float32Array.from([0, 0.5, 1, 0.5, 2, 0.1]), lut, 10);
    expect([...d.cells as Uint32Array]).toEqual([5, 1, 3, 2, 4]);
    expect(typeof d.color !== "string" && [...d.color.step as Uint8Array]).toEqual([26, 128, 128, 255, 255]);
  });

  it("値で色を付けるときは、値の高い細胞を上に集めない", () => {
    const d = valueDots(Float32Array.from([1, 0, 0.2, 1, 0.4]), lut, 10);
    expect(d.cells).toEqual([0, 2, 3, 4]);
    expect(typeof d.color !== "string" && [...d.color.step as Uint8Array]).toEqual([255, 51, 255, 102]);
  });

  it("重なったら、濃いほうが上に見える", () => {
    // 1マス = 1 画素、点は 2 画素なので、隣どうしが重なる
    const rank = new Float32Array(400);
    rank[10 * 20 + 10] = 1;
    rank[11 * 20 + 10] = 0.2;
    const { ctx, px } = fake(20, 20);
    paintDots(ctx, 20, [densityDots(rank, lut, 4)]);
    const reds = [9, 10, 11, 12].map((x) => px(x, 9));
    expect(reds.filter((c) => c === "#ff0000")).toHaveLength(2);
    expect(reds.filter((c) => c === "#330000")).toHaveLength(1);
  });
});

it("重ねたものは、あとの組が上", () => {
  const { ctx, px } = fake(4, 4);
  paintDots(ctx, 2, [{ cells: [0, 1], color: "#111111", n: 2 }, { cells: [1], color: "#ff0000", n: 1 }]);
  expect([px(0, 3), px(0, 0), px(3, 3)]).toEqual(["#111111", "#ff0000", null]);
});
