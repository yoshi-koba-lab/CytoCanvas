/** ワークシートのタイル → 図の1枚。 */
import { describe, expect, it } from "vitest";
import { NO_EXTRAS } from "../lib/extras.ts";
import { DEFAULT_SPEC } from "../lib/scales.ts";
import { emptyTile } from "./tiles.ts";
import type { Tile } from "./tiles.ts";
import type { Gate, GateCounts, SampleMeta } from "../api/types.ts";
import type { PlotData } from "../render/plotData.ts";
import { buildPageTiles, parentLabelOf, statsLines } from "./pageExport.ts";
import type { PageContext } from "./pageExport.ts";

const SID = "Tube_001";
const gate = (id: string, name: string, parent: string | null): Gate => ({
  id, parent, name, type: "polygon", channels: ["FSC-A", "SSC-A"], vertices: [[0, 0], [1, 0], [1, 1]],
});
const GATES = [
  gate("cells", "Cells", null), gate("live", "Live", "cells"), gate("cd4", "CD4", "live"), gate("orphan", "Orphan", "ghost"),
];
const count = (pct: number): GateCounts => ({ n: 1000, pct_parent: pct, pct_total: pct });

const gatesOf = (gates: Gate[]) => () => new Map(gates.map((g) => [g.id, g]));
const ctxOf = (patch: Partial<PageContext> = {}): PageContext => ({
  data: {},
  gatesOf: gatesOf(GATES),
  samples: [{ sample_id: SID, tube_name: "Tube_001", channels: [] } as unknown as SampleMeta],
  counts: { [SID]: { cells: count(92.3), live: count(81.4), cd4: count(55.55), orphan: count(12) } },
  activeSampleId: SID,
  env: { specOf: () => DEFAULT_SPEC, fixedRanges: {}, compKey: null, histBins: 256, style: "standard" },
  look: {
    colormap: "flowjo", colormapReverse: false, background: "light", showOutliers: true, histSmooth: true,
    relief: true, terrain: "terrain", terrainReverse: false,
  },
  ...patch,
});
const tileOf = (gateId: string | null, patch: Partial<Tile> = {}) =>
  emptyTile({ gateId, xChannel: "FSC-A", yChannel: "SSC-A", ...patch });

const grid = {
  bins: 2, xRange: [0.1, 0.9] as [number, number], yRange: [0, 1] as [number, number],
  rank: new Float32Array(4), counts: new Uint16Array(4), nEvents: 3149, nInRange: 3149,
};
const drawn: PlotData = { grid, hist: null, loading: false, err: null };

describe("重ねる文字", () => {
  it("割合には、もとの集団の名前を書く", () => {
    expect(GATES.map((g) => parentLabelOf(GATES, g.id))).toEqual(["all", "Cells", "Live", "ghost"]);
    expect(parentLabelOf(GATES, null)).toBe("all");
    expect(statsLines(ctxOf(), tileOf("live"), drawn)).toEqual(["n = 3,149", "81.4% of Cells"]);
    expect(statsLines(ctxOf(), tileOf("cells"), undefined)).toEqual(["92.3% of all"]);
  });

  it("全イベントのタイルと、件数がまだ無いときは n だけ", () => {
    expect(statsLines(ctxOf(), tileOf(null), drawn)).toEqual(["n = 3,149"]);
    expect(statsLines(ctxOf({ counts: {} }), tileOf("live"), drawn)).toEqual(["n = 3,149"]);
    const hist: PlotData = { grid: null, hist: { bins: 2, range: [0, 1], counts: [3, 4] }, loading: false, err: null };
    expect(statsLines(ctxOf(), tileOf(null), hist)).toEqual(["n = 7"]);
  });

  it("ゲートの名前に割合を添える。名前が空なら id", () => {
    const nameless = { ...gate("x", "", "cells") };
    const labels = (patch: Partial<PageContext>) =>
      buildPageTiles(ctxOf(patch), [tileOf("cells")], false)[0]!.gates!.map((g) => [g.full, g.short]);
    expect(labels({})).toEqual([["Live 81.4%", "81.4%"]]);
    expect(labels({ counts: {}, gatesOf: gatesOf([...GATES, nameless]) })).toEqual([["Live", ""], ["x", ""]]);
  });
});

describe("図の1枚", () => {
  it("取れた範囲・ゲート・題名を載せる", () => {
    const t = tileOf("cells");
    const [p] = buildPageTiles(ctxOf({ data: { [t.id]: drawn } }), [t], true);
    expect(p).toMatchObject({ title: "Cells", subtitle: "Tube_001", note: undefined, stats: ["n = 3,149", "92.3% of all"] });
    expect(p!.x.range).toEqual([0.1, 0.9]);
    expect(p!.gates!.map((g) => g.gate.id)).toEqual(["live"]);
    expect(p!.content).toMatchObject({ mode: "density", look: { colormap: "flowjo", background: "light" } });
    expect(buildPageTiles(ctxOf({ data: { [t.id]: drawn } }), [t], false)[0]!.subtitle).toBeUndefined();
  });

  it("描けなかった1枚は、理由を書いて場所を残す", () => {
    const [a, b] = [tileOf(null), tileOf(null)];
    const err: PlotData = { grid: null, hist: null, loading: false, err: "このサンプルに APC-A はありません" };
    const out = buildPageTiles(ctxOf({ data: { [a.id]: err, [b.id]: drawn } }), [a, b], false);
    expect(out.map((p) => [!!p.content, p.note])).toEqual([[false, "このサンプルに APC-A はありません"], [true, undefined]]);
    expect(out[0]!.stats).toEqual([]);
  });

  it("ほかのサンプルを重ねたら、数は凡例に出す", () => {
    const other = { sample_id: "FMO", tube_name: "FMO", channels: [{ name: "FSC-A" }, { name: "SSC-A" }] } as unknown as SampleMeta;
    const t = tileOf(null, { extras: { ...NO_EXTRAS, layers: [{ sampleId: "FMO", color: "#b3462f" }] } });
    const data = { ...drawn, layers: [{ id: "FMO|", grid: { ...grid, nEvents: 12 }, hist: null }] };
    const ctx = ctxOf({ data: { [t.id]: data } });
    const [p] = buildPageTiles({ ...ctx, samples: [...ctx.samples, other] }, [t], false);
    expect(p!.stats).toEqual([]);
    const legend = p!.legend!(254, 8.5, 0)!;
    expect(legend.rows.map((r) => [r.text, r.color])).toEqual([["Tube_001 (3,149)", "#9aa0a8"], ["FMO (12)", "#b3462f"]]);
    // 右上に揃い、ゲートの名前はそこを避ける
    expect(new Set(legend.rows.map((r) => r.x)).size).toBe(1);
    expect(legend.taken).toHaveLength(2);
  });

  it("矢印は、前のタイルに出ているゲートの中を描くときだけ", () => {
    const tiles = [tileOf(null), tileOf("cells"), tileOf("live"), tileOf("cells")];
    expect(buildPageTiles(ctxOf(), tiles, false).map((p) => !!p.arrowFromPrev)).toEqual([false, true, true, false]);
  });

  it("別のサンプル専用のゲートは重ねない", () => {
    const only = { ...gate("b", "B only", null), applies_to: ["Tube_002"] } as Gate;
    const [p] = buildPageTiles(ctxOf({ gatesOf: gatesOf([...GATES, only]) }), [tileOf(null)], false);
    expect(p!.gates!.map((g) => g.gate.id)).toEqual(["cells"]);
  });
});
