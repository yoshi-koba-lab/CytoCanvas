/** 立体の図の書き出し。絵を描く GPU だけを差し替えて、版面と文字が画面と同じかを見る。 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Gate, GateCounts } from "../api/types.ts";
import type { GridData } from "../render/plotData.ts";
import { fieldOf } from "../render/relief/field.ts";
import type { ReliefStyle } from "../render/relief/field.ts";
import type { Scene } from "../render/relief/gl.ts";
import { computePageLayout, drawPage } from "./exportPage.ts";
import type { PageTile } from "./exportPage.ts";
import { ScenePainter, SvgPainter } from "./painter.ts";

const drawn = vi.hoisted(() => ({ scenes: [] as unknown[], can: true }));
vi.mock("../render/relief/gl.ts", async (real) => ({
  ...(await real<object>()),
  drawScene: (_to: unknown, scene: unknown) => (drawn.scenes.push(scene), drawn.can),
}));

const N = 64;
const density = (ix: number, iy: number) => Math.exp(-((ix - 20) ** 2 + (iy - 26) ** 2) / 40);
const cells = (f: (ix: number, iy: number) => number) => Uint16Array.from({ length: N * N }, (_, i) => f(Math.floor(i / N), i % N));
const grid: GridData = {
  bins: N, counts: cells((x, y) => 80 * density(x, y)), rank: new Float32Array(N * N), xRange: [0, 1], yRange: [0, 1],
  nEvents: 9000, nInRange: 9000,
  relief: fieldOf(cells((x, y) => 65535 * Math.sqrt(density(x, y))), Uint16Array.from({ length: 1025 }, (_, k) => k * 63.9), N),
  cells: { at: Uint32Array.of(20 * N + 26), kind: Uint8Array.of(1), count: Uint16Array.of(500) },
};
const spec = { type: "linear", T: 100 } as const;
const gate = (id: string, name: string, x0: number, x1: number): Gate =>
  ({ id, parent: null, name, type: "rect", channels: ["FSC-A", "SSC-A"], xmin: x0, xmax: x1, ymin: 20, ymax: 60 });
const counts = (pct_parent: number): GateCounts => ({ n: 1234, pct_parent, pct_total: 1 });

function tileOf(relief: ReliefStyle | null, more: Partial<PageTile> = {}, up = true): PageTile {
  const over = (g: Gate, c: GateCounts) =>
    ({ gate: g, full: `${g.name} ${c.pct_parent.toFixed(1)}%`, short: `${c.pct_parent.toFixed(1)}%`, color: "#0072b2", own: "#0072b2", counts: c });
  return {
    content: {
      mode: "density", grid, hist: null, layers: [], byValue: false, relief, beads: [{ color: "#0072b2", main: true }],
      look: {
        colormap: "flowjo", colormapReverse: false, background: "light", showOutliers: true, histSmooth: false,
        relief: up, terrain: "terrain", terrainReverse: false,
      },
      extras: { histScale: "max", histStack: false },
    },
    x: { channel: "FSC-A", label: "前方散乱 (FSC-A)", display: spec, range: [0, 1] },
    y: { channel: "SSC-A", label: "SSC-A", display: spec, range: [0, 1] },
    title: "全イベント",
    stats: ["n = 9,000"],
    gates: [over(gate("g1", "T cells", 20, 45), counts(43.876)), over(gate("g2", "B cells", 60, 80), counts(5.12))],
    ...more,
  };
}

function draw(tile: PageTile) {
  const lay = computePageLayout([tile], {});
  const pdf = new ScenePainter();
  pdf.page(lay.width, lay.height);
  drawPage(pdf, [tile], lay, {});
  const svg = new SvgPainter(lay.width, lay.height);
  drawPage(svg, [tile], lay, {});
  const ops = pdf.done("t").pages[0]!.ops as unknown[][];
  return { ops, svg: svg.done(), plot: lay.tiles[0]!.plot, box: lay.tiles[0]!.box };
}
const texts = (ops: unknown[][]) => ops.filter((o) => o[0] === "text");
const written = (ops: unknown[][]) => texts(ops).filter((o) => !o[10]).map((o) => String(o[8]));
const last = () => drawn.scenes.at(-1) as Scene;

describe("立体の図を書き出す", () => {
  beforeAll(() => {
    const ctx = (canvas: object) => new Proxy({ canvas } as Record<string, unknown>, {
      get: (t, k: string) => (k in t ? t[k]
        : k === "measureText" ? (s: string) => ({ width: s.length * 5 })
        : k === "createImageData" ? (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }) : () => undefined),
      set: (t, k: string, v) => ((t[k] = v), true),
    });
    vi.stubGlobal("ImageData", class { data: Uint8ClampedArray; constructor(d: Uint8ClampedArray) { this.data = d; } });
    vi.stubGlobal("document", {
      createElement: () => {
        const c = { width: 0, height: 0, toDataURL: () => "data:image/png;base64,AA", getContext: () => ctx(c) };
        return c;
      },
    });
  });
  afterAll(() => vi.unstubAllGlobals());
  beforeEach(() => Object.assign(drawn, { scenes: [], can: true }));

  it("どの描き方でも、同じゲートに同じ割合が出る", () => {
    const standard = written(draw(tileOf(null)).ops).join(" ");
    expect(standard).toContain("T cells 43.9%");
    expect(standard).toContain("B cells 5.1%");
    for (const style of ["contour", "model", "bead"] as const) {
      const { ops, svg } = draw(tileOf(style));
      expect(written(ops).join(" ")).toContain("43.9 % T cells 5.1 % B cells");
      for (const s of ["43.9", "T cells", "5.1", "n = 9,000", "前方散乱 (FSC-A)", "全イベント"]) expect(svg).toContain(`>${s}</text>`);
      expect(last().style).toBe(style);
      expect(last().dots!.kind === null).toBe(style !== "bead");
    }
  });

  it("絵は、図の枠と軸の範囲に合う。山を立てるかは「立体」のとおり", () => {
    const { ops, plot, box } = draw(tileOf("contour"));
    const [img] = ops.filter((o) => o[0] === "image");
    expect(img!.slice(1, 5)).toEqual([box.x, plot.y - 8, box.w, plot.h + 24]);
    expect(last()).toMatchObject({ calm: 0, edge: 1, map: [1, 1, 0, 0], view: { unit: plot.w } });
    draw(tileOf("contour", {}, false));
    expect(last()).toMatchObject({ calm: 1, edge: 0 });
    const zoomed = tileOf("contour");
    zoomed.x.range = [0.25, 0.75];
    draw(zoomed);
    expect(last().map).toEqual([0.5, 1, 0.25, 0]);
  });

  it("単一プロットは、画面と同じ細かさの割合と、細胞の数。真上なら、版面は並べた図と同じ", () => {
    const { ops } = draw(tileOf("model", { pose: null }, false));
    expect(written(ops).join(" ")).toContain("43.88 % T cells 1,234");
    expect(last().calm).toBe(1);
    expect(written(ops)).toContain("40"); // 目盛
  });

  it("傾けた単一プロットは、画面の向きのまま。軸の名前は、板の辺に沿う", () => {
    const pose = { turn: 0.6, tip: 0.9 };
    const { ops, svg } = draw(tileOf("bead", { pose }));
    expect(last().walls.length).toBeGreaterThan(0);
    const names = texts(ops).filter((o) => ["前方散乱 (FSC-A)", "SSC-A"].includes(String(o[8])));
    expect(names).toHaveLength(2);
    for (const o of names) expect(Math.abs(Number(o[7]))).toBeGreaterThan(0.1);
    expect(svg).toMatch(/rotate\(-?[\d.]+\)[^>]*>前方散乱/);
    expect(written(ops).join(" ")).toContain("43.88 % T cells 1,234");
    draw(tileOf("bead", { pose: { ...pose, turn: 2 } }));
    const [a, b] = (drawn.scenes as Scene[]).filter((_, i) => i % 2 === 0);
    expect([...a!.view.m]).not.toEqual([...b!.view.m]);
  });

  it("絵を描けなければ、欠けた図を書き出さずに知らせる", () => {
    drawn.can = false;
    expect(() => draw(tileOf("contour"))).toThrow("立体の図を描けませんでした");
    expect(() => draw(tileOf(null))).not.toThrow();
  });
});
