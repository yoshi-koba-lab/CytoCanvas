import { describe, expect, it } from "vitest";
import type { ClusterSpot, FitResult } from "../api/types.ts";
import type { GridData, PlotData } from "../render/plotData.ts";
import type { Overlay } from "../store/plotRequest.ts";
import { legendOf } from "./legend.ts";
import type { PlotContent } from "./plotContent.ts";

const SIDE = 200;
const over = { name: "", layers: [], z: { channel: "FlowSOM", clusters: new Map() } } as unknown as Overlay;

function names(spots: ClusterSpot[], of: [number, { name: string; color: string }][] = []) {
  const grid = { xRange: [0, 1], yRange: [0, 1], clusters: spots } as unknown as GridData;
  const c = { grid, layers: [], byValue: true, clusters: { of: new Map(of), top: 9 } } as unknown as PlotContent;
  return legendOf(c, over, grid as unknown as PlotData, SIDE, 10, (n) => n)!;
}

describe("クラスタの名前", () => {
  it("細胞の真ん中に書く。色の棒は出さない", () => {
    const l = names([{ cluster: 3, n: 100, at: [0.5, 0.5], reach: [0.2, 0.2] }], [[3, { name: "C3", color: "#112233" }]]);
    expect(l.bar).toBeNull();
    expect(l.names).toMatchObject([{ text: "3" }]);
    expect(l.names[0]!.x + l.names[0]!.w / 2).toBeCloseTo(100);
    expect(l.names[0]!.y).toBeCloseTo(103.5);
  });

  it("付けた名前はそのまま。名前より小さい集まりは、隠さないように上へ置く", () => {
    const l = names([{ cluster: 1, n: 9, at: [0.5, 0.5], reach: [0.01, 0.02] }], [[1, { name: "T細胞", color: "#112233" }]]);
    expect(l.names[0]!.text).toBe("T細胞");
    expect(l.names[0]!.y).toBeLessThan(100 - 0.02 * SIDE);
  });

  it("見えている範囲の外は書かない", () => {
    expect(names([{ cluster: 1, n: 9, at: [1.2, 0.5], reach: [0.1, 0.1] }]).names).toEqual([]);
  });
});

describe("当てはめた結果", () => {
  const curve = (at: number, high: number) => Array.from({ length: 100 }, (_, i) => high * Math.exp(-((i - at) ** 2) / 20));
  const plain = { name: "", layers: [], z: null } as unknown as Overlay;
  function legend(fit: FitResult, side = SIDE, extras = {}) {
    const hist = { bins: 100, range: [0, 1], counts: curve(50, 100), fit };
    const c = {
      mode: "hist", hist, grid: null, layers: [], fit,
      look: { background: "light", histSmooth: false }, extras: { histScale: "count", histStack: false, ...extras },
    } as unknown as PlotContent;
    return legendOf(c, plain, { hist } as unknown as PlotData, side, 10, (n) => n);
  }
  const cycle: FitResult = {
    kind: "cycle", at: 1, n: 1000, values: { under: 0, g1: 60, s: 25, g2m: 15, over: 0, cv: 4, ratio: 1.95 },
    parts: [{ id: "g1", n: 600, counts: curve(30, 80) }, { id: "s", n: 250, counts: curve(45, 20) }, { id: "g2m", n: 150, counts: curve(60, 30) }],
  };

  it("細胞周期は右上に、集団の色の印を付けて書く。大きい図では、比も", () => {
    const rows = legend(cycle)!.rows;
    expect(rows.map((r) => [r.text, r.color])).toEqual([
      ["G1 60.0%", "#257de0"], ["S 25.0%", "#f47230"], ["G2/M 15.0%", "#00b894"], ["CV 4.00%", null],
    ]);
    expect(Math.max(...rows.map((r) => r.x + r.w))).toBeCloseTo(SIDE - 4);
    expect(legend(cycle, 500)!.rows.at(-1)!.text).toBe("G2/G1 1.95");
  });

  it("分裂回数は左上に書き、世代の番号を山の上に置く。ほとんどいない世代には書かない", () => {
    const fit: FitResult = {
      kind: "cfse", at: 1, n: 1000, values: { divided: 40, division_index: 0.6, proliferation_index: 1.5 },
      parts: [{ id: "0", n: 500, counts: curve(80, 90) }, { id: "1", n: 497, counts: curve(60, 60) }, { id: "2", n: 3, counts: curve(40, 1) }],
    };
    const l = legend(fit)!;
    expect(l.rows.map((r) => [r.text, r.x, r.color, r.indent])).toEqual([
      ["Divided 40.0%", 4, null, 0], ["Division Index 0.60", 4, null, 0], ["Proliferation Index 1.50", 4, null, 0],
    ]);
    expect(l.names.map((n) => n.text)).toEqual(["0", "1"]);
    expect(l.names[1]!.x + l.names[1]!.w / 2).toBeCloseTo(0.605 * SIDE);
  });

  it("そこに山があって、反対側が空いていれば、反対側に書く", () => {
    const at = (kind: "cycle" | "cfse", ...peaks: number[]) => {
      const fit = { ...cycle, kind, parts: [] } as FitResult;
      const counts = Array.from({ length: 100 }, (_, i) => peaks.reduce((a, p) => a + curve(p, 100)[i]!, 0));
      const hist = { bins: 100, range: [0, 1], counts, fit };
      const c = {
        mode: "hist", hist, grid: null, layers: [], fit, look: { background: "light", histSmooth: false },
        extras: { histScale: "count", histStack: false },
      } as unknown as PlotContent;
      return legendOf(c, plain, { hist } as unknown as PlotData, SIDE, 10, (n) => n)!.rows[0]!.x > 4;
    };
    expect([at("cycle", 40), at("cycle", 85), at("cycle", 10, 85)]).toEqual([true, false, true]);
    expect([at("cfse", 60), at("cfse", 15), at("cfse", 15, 85)]).toEqual([false, true, false]);
  });

  it("できなかった理由は、幅に収めて折り返す", () => {
    const l = legend({ kind: "cycle", problem: "位置を決めるサンプルが開かれていません" })!;
    expect(l.rows.length).toBeGreaterThan(1);
    expect(l.rows.map((r) => r.text).join("")).toBe("位置を決めるサンプルが開かれていません");
    expect(Math.max(...l.rows.map((r) => r.w))).toBeLessThanOrEqual(0.62 * SIDE);
  });
});
