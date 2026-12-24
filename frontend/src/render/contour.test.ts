import { describe, expect, it } from "vitest";
import { contourLines, eventContours } from "./contour.ts";

/** 丸い山（中心 (cx, cy)、半径 r のところで 0.5）。 */
function hill(bins: number, peaks: [number, number, number][]): Float32Array {
  const out = new Float32Array(bins * bins);
  for (let ix = 0; ix < bins; ix++)
    for (let iy = 0; iy < bins; iy++) {
      const v = Math.max(...peaks.map(([cx, cy, r]) => 1 - Math.hypot(ix - cx, iy - cy) / (2 * r)));
      out[ix * bins + iy] = Math.max(0, v);
    }
  return out;
}

describe("輪郭線", () => {
  it("1つの山は、閉じた1本の線になり、半径も位置も合う", () => {
    const [line, ...rest] = contourLines(hill(64, [[20, 40, 10]]), 64, 0.5);
    expect(rest).toEqual([]);
    expect(line!.closed).toBe(true);
    for (const [x, y] of line!.pts) {
      // y は上から下（iy=40 は、上から 64-40.5 番目のビンの中心）
      expect(Math.hypot(x * 64 - 20.5, y * 64 - 23.5)).toBeCloseTo(10, 0);
    }
  });

  it("離れた2つの山は2本。端で切れる山は、開いた線になる", () => {
    expect(contourLines(hill(64, [[15, 15, 6], [45, 45, 6]]), 64, 0.5)).toHaveLength(2);
    const cut = contourLines(hill(64, [[0, 32, 10]]), 64, 0.5);
    expect(cut).toHaveLength(1);
    expect(cut[0]!.closed).toBe(false);
  });

  it("でこぼこでも、線分を取りこぼさない（つないだ長さ = マスごとに数えた長さ）", () => {
    const bins = 40;
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const rank = Float32Array.from({ length: bins * bins }, rnd);
    const lines = contourLines(rank, bins, 0.5);
    let segs = 0;
    for (const l of lines) segs += l.pts.length - (l.closed ? 0 : 1);
    let want = 0;
    for (let ix = 0; ix < bins - 1; ix++)
      for (let iy = 0; iy < bins - 1; iy++) {
        const i = ix * bins + iy;
        const code = [i, i + bins, i + bins + 1, i + 1]
          .reduce((m, k, b) => m | (rank[k]! >= 0.5 ? 1 << b : 0), 0);
        want += code === 5 || code === 10 ? 2 : code === 0 || code === 15 ? 0 : 1;
      }
    expect(segs).toBe(want);
    // 1歩はマス1つの中に収まる（遠くの線とつながっていない）
    for (const l of lines)
      for (let i = 1; i < l.pts.length; i++)
        expect(Math.hypot(l.pts[i]![0] - l.pts[i - 1]![0], l.pts[i]![1] - l.pts[i - 1]![1]) * bins)
          .toBeLessThanOrEqual(Math.SQRT2 + 1e-6);
  });

  it("平らなら線は無い", () => {
    expect(contourLines(new Float32Array(100), 10, 0.5)).toEqual([]);
  });
});

describe("細胞の割合で引く線", () => {
  /** 正規分布の集団（中心と広がりは軸の割合）。 */
  function cloud(bins: number, groups: { n: number; at: [number, number]; sd: number }[]): Uint16Array {
    let seed = 11;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const out = new Uint16Array(bins * bins);
    for (const { n, at, sd } of groups)
      for (let i = 0; i < n; i++) {
        const r = sd * Math.sqrt(-2 * Math.log(rnd())), a = 2 * Math.PI * rnd();
        const [x, y] = [at[0] + r * Math.cos(a), at[1] + r * Math.sin(a)]
          .map((v) => Math.min(bins - 1, Math.max(0, Math.floor(v * bins)))) as [number, number];
        out[x * bins + y]!++;
      }
    return out;
  }
  const sum = (a: ArrayLike<number>) => Array.from(a).reduce((x, y) => x + y, 0);

  it("1つの集団なら同心の9本。外に残る細胞は 10%", () => {
    const counts = cloud(256, [{ n: 20_000, at: [0.4, 0.6], sd: 0.08 }]);
    const { lines, outside } = eventContours(counts, 256);
    const big = lines.filter((l) => l.pts.length > 60);
    expect(big).toHaveLength(9);
    expect(big.every((l) => l.closed)).toBe(true);
    expect(sum(outside.map((i) => counts[i]!)) / 20_000).toBeCloseTo(0.1, 1);
    // 細胞の半分を囲む線の半径は、正規分布なら sd × 1.177（ぼかしのぶん、わずかに広い）
    const radii = big.map((l) => l.pts.reduce((s, [x, y]) => s + Math.hypot(x - 0.4, y - 0.4), 0) / l.pts.length).sort();
    expect(radii[4]! / 0.08).toBeGreaterThan(1.1);
    expect(radii[4]! / 0.08).toBeLessThan(1.35);
  });

  it("少ない集団も、離れていれば別の線になる", () => {
    const counts = cloud(256, [{ n: 9_000, at: [0.3, 0.3], sd: 0.05 }, { n: 3_000, at: [0.8, 0.8], sd: 0.05 }]);
    const near = (x: number, y: number) => (l: { pts: [number, number][] }) =>
      l.pts.length > 30 && l.pts.every((p) => Math.hypot(p[0] - x, p[1] - y) < 0.25);
    const { lines } = eventContours(counts, 256);
    expect(lines.filter(near(0.3, 0.7)).length).toBeGreaterThanOrEqual(6);
    expect(lines.filter(near(0.8, 0.2)).length).toBeGreaterThanOrEqual(2);
  });

  it("細胞がいない・1つだけでも落ちない", () => {
    expect(eventContours(new Uint16Array(64 * 64), 64)).toEqual({ lines: [], outside: [] });
    const one = new Uint16Array(64 * 64);
    one[64 * 32 + 32] = 1;
    expect(eventContours(one, 64).lines.length).toBeGreaterThan(0);
  });
});
