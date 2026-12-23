import { describe, expect, it } from "vitest";
import { histPicture, smoothHist } from "./histogram.ts";

/** 決まった乱数（同じ図になるように）。 */
function normal(seed: number) {
  let s = seed;
  const u = () => ((s = (s * 48271) % 2147483647) / 2147483647);
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}
function sample(n: number, at: number, sd: number, bins = 256, seed = 7): number[] {
  const z = normal(seed);
  const out = new Array<number>(bins).fill(0);
  for (let i = 0; i < n; i++) out[Math.max(0, Math.min(bins - 1, Math.floor(at + sd * z())))]!++;
  return out;
}
const sum = (v: ArrayLike<number>) => Array.from(v).reduce((a, b) => a + b, 0);
/** 山の幅（標準偏差、ビン）。 */
function spread(v: ArrayLike<number>) {
  const list = Array.from(v);
  const n = sum(v), m = list.reduce((a, c, i) => a + c * i, 0) / n;
  return Math.sqrt(list.reduce((a, c, i) => a + c * (i - m) ** 2, 0) / n);
}
/** もとの分布（正規分布）とのずれ。 */
const wrong = (v: ArrayLike<number>, n: number, at: number, sd: number) =>
  Array.from(v).reduce((a, c, i) => a + (c - (n / (sd * Math.sqrt(2 * Math.PI))) * Math.exp(-((i + 0.5 - at) ** 2) / (2 * sd * sd))) ** 2, 0);

describe("ならし方", () => {
  it("合計は変わらず、もとの分布に近づく", () => {
    const raw = sample(3000, 120, 25);
    const v = smoothHist(raw);
    expect(sum(v)).toBeCloseTo(3000, 6);
    expect(wrong(v, 3000, 120, 25)).toBeLessThan(0.35 * wrong(raw, 3000, 120, 25));
  });

  it("細胞が多い細い山は、太らせない", () => {
    const raw = sample(100_000, 100, 2.5);
    expect(spread(smoothHist(raw)) / spread(raw)).toBeLessThan(1.05);
  });

  it("数個しかなければ、そのまま。空でも平らでも壊れない", () => {
    expect(sum(smoothHist(new Array<number>(64).fill(0)))).toBe(0);
    expect([...smoothHist([0, 2, 0, 1])]).toEqual([0, 2, 0, 1]);
    expect([...smoothHist(new Array<number>(64).fill(5))].every((v) => Math.abs(v - 5) < 1e-9)).toBe(true);
  });
});

describe("当てはめた集団", () => {
  const n = 5000;
  const bell = (share: number, at: number) => Array.from({ length: 256 }, (_, i) =>
    ((share * n) / (10 * Math.sqrt(2 * Math.PI))) * Math.exp(-((i + 0.5 - at) ** 2) / 200));
  const base = { counts: sample(n, 100, 10), color: "#111111" };
  const parts = [bell(1, 100), bell(0, 200)];
  const high = (pts: [number, number][]) => Math.max(...pts.map((p) => p[1]));

  it("土台と同じ高さの目盛で描く。山の高さを揃えても、ずれない", () => {
    for (const scale of ["count", "max", "area"] as const) {
      const other = { counts: sample(50_000, 150, 30, 256, 11), color: "#222222" };
      const { curves, parts: got, sum: all } = histPicture([base, other], { smooth: true, scale, stack: false }, parts);
      expect(high(got[0]!.pts) / high(curves[0]!.pts)).toBeCloseTo(1, 1);
      expect(high(got[1]!.pts)).toBe(0);
      expect(all).toEqual(got[0]!.pts);
    }
  });

  it("段に分けたら、土台の段の中に収まる", () => {
    const { parts: got } = histPicture([base, base], { smooth: true, scale: "max", stack: true }, parts);
    expect(got[0]!.floor).toBe(0.5);
    expect(Math.min(...got[0]!.pts.map((p) => p[1]))).toBeGreaterThanOrEqual(0.5);
    expect(high(got[0]!.pts)).toBeLessThanOrEqual(1);
  });

  it("モデルの方が高くても、上端からはみ出さない", () => {
    const { parts: got, top } = histPicture([base], { smooth: true, scale: "count", stack: false }, [bell(2, 100)]);
    expect(high(got[0]!.pts)).toBeCloseTo(1 / 1.05);
    expect(top).toBeCloseTo(1.05 * Math.max(...bell(2, 100)));
  });
});

describe("高さと並べ方", () => {
  const small = { counts: sample(500, 80, 12), color: "#111111" };
  const large = { counts: sample(20_000, 150, 30, 256, 11), color: "#222222" };
  const high = (c: { pts: [number, number][] }) => Math.max(...c.pts.map((p) => p[1]));

  it("山の高さで揃えると、どの山も同じ高さ（最大 = 100%）", () => {
    const { curves, top } = histPicture([small, large], { smooth: true, scale: "max", stack: false });
    expect(top).toBeCloseTo(105, 6);
    expect(curves.map(high)).toEqual([expect.closeTo(100 / 105, 6), expect.closeTo(100 / 105, 6)]);
  });

  it("細胞数のままなら、数の比が高さに出る", () => {
    const { curves } = histPicture([small, large], { smooth: false, scale: "count", stack: false });
    expect(high(curves[0]!) / high(curves[1]!)).toBeCloseTo(Math.max(...small.counts) / Math.max(...large.counts), 9);
  });

  it("割合で揃えると、同じ形の山は細胞の数によらず同じ高さ", () => {
    const [few, many] = [sample(4000, 80, 12), sample(40_000, 80, 12, 256, 11)];
    const { curves } = histPicture(
      [{ counts: few, color: "#111111" }, { counts: many, color: "#222222" }], { smooth: true, scale: "area", stack: false });
    expect(high(curves[0]!) / high(curves[1]!)).toBeCloseTo(1, 1);
  });

  it("段に分けると、上から順に並び、重ならない", () => {
    const { curves } = histPicture([small, large], { smooth: true, scale: "max", stack: true });
    expect(curves.map((c) => c.floor)).toEqual([0.5, 0]);
    expect(Math.min(...curves[0]!.pts.map((p) => p[1]))).toBeGreaterThanOrEqual(0.5);
    expect(high(curves[1]!)).toBeLessThanOrEqual(0.5);
  });

  it("1マスに積み上がった分（軸の外・対数軸の下限）は、ならし方も本物の山の高さも変えない", () => {
    const plain = histPicture([small], { smooth: true, scale: "count", stack: false });
    for (const at of [255, 3]) {
      const counts = [...small.counts];
      counts[at] = 5000;
      const { curves, top } = histPicture([{ ...small, counts }], { smooth: true, scale: "count", stack: false });
      expect(top).toBeCloseTo(plain.top, 1);
      expect(curves[0]!.pts[at + 1]![1]).toBe(1); // 細い棒としては残る
      expect(curves[0]!.pts[at === 3 ? 7 : 252]![1]).toBeLessThan(0.01);
    }
  });
});
