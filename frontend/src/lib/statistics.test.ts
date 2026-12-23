import { describe, expect, it } from "vitest";
import { formatStat, isStatKind, niceTicks, summarize } from "./statistics.ts";

describe("summarize", () => {
  it("平均・標本標準偏差・標準誤差", () => {
    const s = summarize([2, 4, 4, 4, 5, 5, 7, 9])!;
    expect(s.n).toBe(8);
    expect(s.mean).toBe(5);
    expect(s.sd).toBeCloseTo(Math.sqrt(32 / 7), 12);
    expect(s.sem).toBeCloseTo(Math.sqrt(32 / 7 / 8), 12);
  });
  it("1つだけなら、ばらつきは出せない。無ければ null", () => {
    expect(summarize([3])).toEqual({ n: 1, mean: 3, sd: null, sem: null });
    expect(summarize([])).toBeNull();
  });
});

describe("niceTicks", () => {
  it("きりのよい間隔で、両端を含む", () => {
    for (const [lo, hi] of [[0, 52], [0, 0.031], [0, 1_234_567], [-3, 8]] as const) {
      const t = niceTicks(lo, hi);
      expect(t[0]!).toBeLessThanOrEqual(lo);
      expect(t[t.length - 1]!).toBeGreaterThanOrEqual(hi);
      expect(t.length).toBeGreaterThanOrEqual(3);
      expect(t.length).toBeLessThanOrEqual(8);
      const step = t[1]! - t[0]!;
      const m = step / 10 ** Math.floor(Math.log10(step) + 1e-9);
      expect([1, 2, 2.5, 5].some((x) => Math.abs(m - x) < 1e-6)).toBe(true);
    }
  });
  it("全部 0 でも止まらない", () => {
    expect(niceTicks(0, 0).length).toBeGreaterThan(1);
  });
});

describe("formatStat", () => {
  it("無い値は –", () => {
    for (const v of [null, undefined, NaN, Infinity]) expect(formatStat(v as number | null, "median")).toBe("–");
  });
  it("件数は整数、割合と蛍光は3桁ほど", () => {
    expect(formatStat(12345, "n")).toBe("12,345");
    expect(formatStat(46.234, "pct_parent")).toBe("46.2");
    expect(formatStat(1285.4, "median")).toBe("1,285");
  });
});

it("isStatKind は、知っている統計だけ", () => {
  expect(["pct_parent", "rcv", "toString", "", 3].map(isStatKind)).toEqual([true, true, false, false, false]);
});
