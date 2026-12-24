/** 図1ページ（版面・重ねる文字・PDF と SVG で同じものが描かれること）。 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Gate } from "../api/types.ts";
import type { PlotMode } from "../store/display.ts";
import { computePageLayout, drawPage } from "./exportPage.ts";
import type { PageOptions, PageTile } from "./exportPage.ts";
import { ScenePainter, SvgPainter } from "./painter.ts";
import type { PlotContent, PlotLook } from "./plotContent.ts";

const plotOf = (tiles: { subtitle?: string }[], o: PageOptions = {}) =>
  computePageLayout(tiles, o).tiles[0]!.plot;

describe("版面", () => {
  it("プロットは正方形。2列で 696px = 18.4 cm", () => {
    const lay = computePageLayout([{}, {}], { cols: 2 });
    expect([lay.width, lay.height]).toEqual([696, 356]);
    expect(lay.tiles[0]!.plot).toEqual({ x: 74, y: 42, w: 254, h: 254 });
    expect((lay.width * 0.75 * 2.54) / 72).toBeCloseTo(18.4, 1);
  });

  it("副題が1枚にでもあれば、全部のタイルが同じだけ高くなる（プロットの大きさは変わらない）", () => {
    const [a, b] = computePageLayout([{}, { subtitle: "Tube_002" }], { cols: 2 }).tiles;
    expect(a!.plot).toMatchObject({ y: 55, w: 254, h: 254 });
    expect(b!.plot.y).toBe(55);
    expect(a!.box.h).toBe(329);
    expect(plotOf([{}]).w).toBe(254);
  });

  it("列数はタイルの数まで。題名と日時の行は、あるときだけ場所を取る", () => {
    expect(computePageLayout([{}], { cols: 4 }).cols).toBe(1);
    const h = (o: PageOptions) => computePageLayout([{}], o).height;
    expect(h({ title: "Tube_001" }) - h({})).toBe(27);
    expect(h({ footer: "2026/12/22" }) - h({})).toBe(18.5);
  });
});

// ---------------------------------------------------------------------------
const spec = { type: "linear", T: 262144 } as const;
const rect: Gate = {
  id: "g1", parent: null, name: "Cells", type: "rect", channels: ["FSC-A", "SSC-A"],
  xmin: 50_000, xmax: 150_000, ymin: 50_000, ymax: 150_000,
};
/** 山が1つの分布。 */
const bins = 32;
const counts = new Uint16Array(bins * bins);
for (let ix = 0; ix < bins; ix++)
  for (let iy = 0; iy < bins; iy++) counts[ix * bins + iy] = 90 * Math.exp(-((ix - 16) ** 2 + (iy - 10) ** 2) / 40);

const over = (gate: Gate, full: string) => ({ gate, full, short: "81.4%", color: "#0072b2", own: "#0072b2" });

const LOOK: PlotLook = {
  colormap: "flowjo", colormapReverse: false, background: "light", showOutliers: true, histSmooth: false,
  relief: true, terrain: "terrain", terrainReverse: false,
};
const gridOf = (n: number) => ({
  bins, counts, rank: Float32Array.from(counts, (v) => v / 90), xRange: [0, 1] as [number, number],
  yRange: [0, 1] as [number, number], nEvents: n, nInRange: n,
});

function tileOf(mode: PlotMode, look: Partial<PlotLook> = {}, layers: PlotContent["layers"] = []): PageTile {
  return {
    content: {
      mode,
      grid: mode === "hist" ? null : gridOf(1000),
      hist: mode === "hist" ? { bins: 4, range: [0, 1], counts: [1, 4, 2, 0] } : null,
      layers,
      byValue: false,
      relief: null,
      beads: [],
      look: { ...LOOK, ...look },
      extras: { histScale: "max", histStack: false },
    },
    x: { channel: "FSC-A", label: "前方散乱 (FSC-A)", display: spec, range: [0, 1] },
    y: { channel: "SSC-A", label: "SSC-A", display: spec, range: [0, 1] },
    title: "全イベント & <P1>",
    stats: ["n = 1,000", "81.4% of Cells"],
    gates: [over(rect, "Cells 81.4%")],
  };
}

function draw(tiles: PageTile[], options: PageOptions = {}) {
  const lay = computePageLayout(tiles, options);
  const pdf = new ScenePainter();
  pdf.page(lay.width, lay.height);
  drawPage(pdf, tiles, lay, options);
  const svg = new SvgPainter(lay.width, lay.height);
  drawPage(svg, tiles, lay, options);
  const scene = pdf.done("t");
  return { scene, ops: scene.pages[0]!.ops, svg: svg.done() };
}
const kinds = (ops: unknown[][], k: string) => ops.filter((o) => o[0] === k);

describe("描かれるもの", () => {
  // canvas の無いところで走らせるので、絵を作る相手だけ差し替える
  const sizes: number[] = [];
  beforeAll(() => {
    const ctx = (canvas: object) =>
      new Proxy({ canvas, createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }) } as Record<string, unknown>, {
        get: (t, k: string) => (k in t ? t[k] : k === "measureText" ? (s: string) => ({ width: s.length * 5 }) : () => undefined),
        set: (t, k: string, v) => ((t[k] = v), true),
      });
    vi.stubGlobal("ImageData", class { data: Uint8ClampedArray; constructor(d: Uint8ClampedArray) { this.data = d; } });
    vi.stubGlobal("document", {
      createElement: () => {
        const c = { width: 0, height: 0, style: {}, toDataURL: () => (sizes.push(c.width), "data:image/png;base64,AA"), getContext: () => ctx(c) };
        return c;
      },
    });
  });
  afterAll(() => vi.unstubAllGlobals());

  it("除いたところのある区間は、残した側を薄く塗る。ふつうの区間は線だけ", () => {
    const faint = (holes?: [number, number][]) => {
      const cut = { id: "g", parent: null, name: "", type: "range", channels: ["FSC-A"], lo: 50_000, hi: 200_000, holes } as unknown as Gate;
      return kinds(draw([{ ...tileOf("contour"), gates: [over(cut, "安定した時間 88%")] }]).ops, "rect")
        .filter((o) => o[8] === 0.1).map((o) => Math.round(o[3] as number));
    };
    expect(faint()).toEqual([]);
    const px = (v: number) => Math.round((v / 262144) * 254);
    expect(faint([[100_000, 120_000]])).toEqual([px(50_000), px(80_000)]);
  });

  it("密度と散布だけが絵。輪郭線とヒストグラムは線のまま（画像にしない）", () => {
    for (const [mode, images] of [["density", 1], ["dot", 1], ["contour", 0], ["hist", 0]] as const) {
      const { ops, scene } = draw([tileOf(mode, { showOutliers: false })]);
      expect([mode, kinds(ops, "image").length, scene.images.length]).toEqual([mode, images, images]);
    }
    const colors = (mode: PlotMode) => kinds(draw([tileOf(mode)]).ops, "path").map((o) => o[4] ?? o[3]);
    expect(colors("contour").filter((c) => c === "#1f4e79").length).toBe(9); // 細胞の 10% ごと
    // 外側の細胞の点だけは絵。線の下に敷く
    expect(kinds(draw([tileOf("contour")]).ops, "image").length).toBe(1);
    expect(colors("hist").filter((c) => c === "#1f4e79").length).toBe(2); // 塗りと外形
  });

  it("重ねたものは、散布では同じ1枚の絵、輪郭線とヒストグラムでは色の違う線になる", () => {
    const layer = { grid: gridOf(900), hist: { bins: 4, range: [0, 1] as [number, number], counts: [0, 3, 9, 1] }, color: "#b3462f" };
    const lines = (t: PageTile) => kinds(draw([t]).ops, "path").map((o) => o[4]);
    expect(kinds(draw([tileOf("dot", {}, [layer])]).ops, "image").length).toBe(1);
    const c = lines(tileOf("contour", { showOutliers: false }, [layer]));
    expect([c.filter((v) => v === "#1f4e79").length, c.filter((v) => v === "#b3462f").length]).toEqual([9, 9]);
    const h = lines(tileOf("hist", {}, [layer]));
    expect([h.filter((v) => v === "#1f4e79").length, h.filter((v) => v === "#b3462f").length]).toEqual([1, 1]);
  });

  it("重ねた細胞が少なければ、1個ずつ丸で描く（輪郭線にはしない）", () => {
    const layer = { grid: gridOf(40), hist: null, color: "#b3462f" };
    const cells = counts.filter((v) => v > 0).length;
    for (const mode of ["density", "dot", "contour"] as const) {
      const { ops } = draw([tileOf(mode, { showOutliers: false }, [layer])]);
      expect([mode, kinds(ops, "path").filter((o) => o[3] === "#b3462f").length]).toEqual([mode, cells]);
      expect(kinds(ops, "path").filter((o) => o[4] === "#b3462f")).toHaveLength(0);
    }
  });

  it("絵は 600 dpi 以上で、1ビンが整数の画素", () => {
    sizes.length = 0;
    draw([tileOf("density")]);
    for (const side of sizes) {
      expect(side % bins).toBe(0);
      expect(side / (254 / 96)).toBeGreaterThanOrEqual(600);
    }
  });

  it("PDF と SVG に同じ文字が、同じ順で入る", () => {
    const { ops, svg } = draw([tileOf("contour"), tileOf("contour")], { title: "Tube_001", footer: "2026/12/22 15:00" });
    const inPdf = kinds(ops, "text").map((o) => o[8]);
    const inSvg = [...svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g)].map((m) =>
      m[1]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
    expect(inPdf).toEqual(inSvg);
    for (const s of ["Tube_001", "全イベント & <P1>", "n = 1,000", "81.4% of Cells", "Cells 81.4%",
                     "前方散乱 (FSC-A)", "2026/12/22 15:00", "50K"]) expect(inPdf).toContain(s);
  });

  it("SVG の大きさは PDF と同じ（pt）", () => {
    expect(draw([tileOf("hist"), tileOf("hist")], { cols: 2 }).svg)
      .toContain('width="522pt" height="267pt" viewBox="0 0 696 356"');
  });

  it("ゲートは、画面と同じ位置と色の閉じた線。ヒストグラムには2軸のゲートを重ねない", () => {
    expect(kinds(draw([tileOf("hist")]).ops, "path").filter((o) => o[4] === "#0072b2")).toEqual([]);
    const { ops } = draw([tileOf("contour")]);
    const [gate] = kinds(ops, "path").filter((o) => o[4] === "#0072b2");
    expect(gate![2]).toBe(true);
    const xs = (gate![1] as number[]).filter((_, i) => i % 2 === 0);
    expect(Math.min(...xs)).toBeCloseTo(74 + (254 * 50_000) / 262_144, 2);
    expect(Math.max(...xs)).toBeCloseTo(74 + (254 * 150_000) / 262_144, 2);
  });

  it("範囲ゲートの線は、軸の種類によらず端から端まで", () => {
    const t = tileOf("contour");
    t.y.display = { type: "log", T: 262144, M: 4.5 };
    t.y.range = [-0.05, 1.05];
    t.gates = [over({ ...rect, type: "range", channels: ["FSC-A"], lo: 50_000, hi: 150_000 } as Gate, "R")];
    const lines = kinds(draw([t]).ops, "path").filter((o) => o[4] === "#0072b2").map((o) => o[1] as number[]);
    expect(lines.map((p) => [p[1], p[3]])).toEqual([[42, 296], [42, 296]]);
  });

  it("黒い背景は、どの種別でもプロットだけを黒く塗り、重ねる文字は明るくなる", () => {
    for (const mode of ["density", "dot", "contour", "hist"] as const) {
      const { ops } = draw([tileOf(mode, { background: "dark" })]);
      expect(kinds(ops, "rect")[0]).toEqual(["rect", 74, 42, 254, 254, "#000000", null, 1, 1]);
      const color = (s: string) => kinds(ops, "text").find((o) => o[8] === s)![5];
      expect(color("n = 1,000")).toBe("#f2f2f2");
      expect(color("全イベント & <P1>")).toBe("#141414"); // 用紙は白のまま
    }
  });

  it("重ねる文字どうしは重ならない", () => {
    const t = tileOf("contour");
    t.gates = ["a", "b", "c"].map((id, i) => over({ ...rect, id }, `Lymphocytes ${40 + i}.0%`));
    const ys = kinds(draw([t]).ops, "text").filter((o) => String(o[8]).startsWith("Lymph")).map((o) => o[2] as number);
    expect(new Set(ys).size).toBe(3);
    for (let i = 1; i < 3; i++) expect(ys[i]! - ys[i - 1]!).toBeGreaterThanOrEqual(10);
  });

  it("描けないタイルは、枠と軸の名前と理由だけを残す（並びが詰まらない）", () => {
    const { ops } = draw([{ ...tileOf("hist"), content: null, note: "このサンプルは閉じています", stats: [] }]);
    const texts = kinds(ops, "text").map((o) => o[8]);
    expect(texts).toContain("このサンプルは閉じています");
    expect(texts).toContain("SSC-A");
    expect(texts).not.toContain("50K");
    expect(texts).not.toContain("Cells 81.4%");
  });

  it("矢印は、同じ行で隣り合うときだけ", () => {
    const arrows = (cols: number) => {
      const tiles = [tileOf("hist"), { ...tileOf("hist"), arrowFromPrev: true }];
      return kinds(draw(tiles, { cols }).ops, "path").filter((o) => o[3] === "#828282").length;
    };
    expect([arrows(2), arrows(1)]).toEqual([1, 0]);
  });
});
