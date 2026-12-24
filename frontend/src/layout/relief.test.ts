/** 立体の図の組み立て（山頂・塀・壁・軸の場所）。絵そのものは GPU が描くので、ここでは確かめない。 */
import { describe, expect, it } from "vitest";
import type { DisplaySpec } from "../api/types.ts";
import type { GridData } from "../render/plotData.ts";
import { FULL_TIP, orbitView, project } from "../render/relief/camera.ts";
import type { Pose, Stage } from "../render/relief/camera.ts";
import { fieldOf } from "../render/relief/field.ts";
import type { ReliefStyle } from "../render/relief/field.ts";
import type { Geom } from "./gateShape.ts";
import type { PlotContent } from "./plotContent.ts";
import {
  dashedPath, farSides, mapOf, orbitAxis, pickAt, reliefOf, sheetScene, sheetSummit, singleScene, singleSummit, tickLines,
} from "./relief.ts";
import type { ReliefGate } from "./relief.ts";

const N = 128;
const spec: DisplaySpec = { type: "linear", T: 100 };
/** 山が2つ。高いほうは (0.3, 0.4)、低いほうは (0.75, 0.7)。 */
const density = (x: number, y: number) =>
  Math.exp(-((x - 0.3) ** 2 + (y - 0.4) ** 2) / 0.006) + 0.5 * Math.exp(-((x - 0.75) ** 2 + (y - 0.7) ** 2) / 0.006);
const each = <T extends Uint16Array | Float32Array>(out: T, f: (x: number, y: number) => number): T => {
  for (let ix = 0; ix < N; ix += 1) for (let iy = 0; iy < N; iy += 1) out[ix * N + iy] = f((ix + 0.5) / N, (iy + 0.5) / N);
  return out;
};
const counts = each(new Uint16Array(N * N), (x, y) => 60 * density(x, y));
const share = Uint16Array.from({ length: 1025 }, (_, k) => (k / 1024) ** 2 * 65535);
const grid: GridData = {
  bins: N, counts, rank: null, xRange: [0, 1], yRange: [0, 1], nEvents: 9000, nInRange: 9000,
  relief: fieldOf(each(new Uint16Array(N * N), (x, y) => Math.sqrt(density(x, y)) * 65535 * 0.999), share, N),
  cells: { at: Uint32Array.of(5, 900), kind: Uint8Array.of(0, 1), count: Uint16Array.of(3, 4) },
};
const content = (relief: ReliefStyle | null, more: Partial<PlotContent> = {}): PlotContent => ({
  mode: "density", grid, hist: null, layers: [], byValue: false, relief, beads: [{ color: "#ff6b9d", main: true }],
  look: {
    colormap: "flowjo", colormapReverse: false, background: "light", showOutliers: true, histSmooth: false,
    relief: true, terrain: "terrain", terrainReverse: false,
  },
  extras: { histScale: "max", histStack: false },
  ...more,
});
const rect = (x0: number, x1: number, y0: number, y1: number): Geom => ({ k: "rect", x0, x1, y0, y1 });
const gate = (id: string, geom: Geom, more: Partial<ReliefGate> = {}): ReliefGate => ({ id, geom, color: "#4da3ff", ...more });
const high = gate("高い", rect(15, 45, 20, 60)), low = gate("低い", rect(60, 90, 55, 85)), none = gate("空", rect(2, 12, 80, 96));
const quad = gate("四分割", { k: "quad", q: "UL", xs: 50, ys: 50 });

const make = (style: ReliefStyle, gates: ReliefGate[] = [high, low, none]) => reliefOf(content(style), gates, spec, spec, true)!;
const whole = { x: [0, 1] as [number, number], y: [0, 1] as [number, number] };
const stage: Stage = { w: 900, h: 700, left: 150, top: 50, side: 600 };
const NO_TICKS = { x: [], y: [] };
const FLAT: Pose = { turn: 0, tip: 0 };
const STYLES = ["contour", "model", "bead"] as const;

describe("立体の図のもと", () => {
  it("描き方がスタンダードか、高さが届いていなければ、作らない", () => {
    expect(reliefOf(content(null), [], spec, spec)).toBeNull();
    expect(reliefOf(content("contour", { grid: { ...grid, relief: undefined } }), [], spec, spec)).toBeNull();
    expect(reliefOf(content("bead"), [], spec, spec)!.dots!.n).toBe(7); // 1細胞に1粒
    const { look } = content("contour");
    expect(reliefOf(content("contour", { look: { ...look, showOutliers: false } }), [], spec, spec)!.dots).toBeNull();
  });

  it("目盛の線は、見えている範囲の中だけ", () => {
    const all = tickLines({ spec, range: [0, 1] }, 300), half = tickLines({ spec, range: [0, 0.5] }, 300);
    expect(all.length).toBeGreaterThan(2);
    for (const u of [...all, ...half]) expect(u > 0 && u < 1).toBe(true);
    expect(half).toContainEqual(expect.closeTo(0.4, 6)); // 20 は、半分の範囲では 0.4 のところ
  });

  it("軸を動かしている間は、見えている範囲に合わせて、データの板をずらす", () => {
    expect(mapOf(whole, whole)).toEqual([1, 1, 0, 0]);
    expect(mapOf(whole, { x: [0.25, 0.75], y: [0, 2] })).toEqual([0.5, 2, 0.25, 0]);
  });
});

describe("山頂", () => {
  it("並べた図では、ゲートの中のいちばん高いところの真上。高い山ほど、高く立つ", () => {
    for (const style of STYLES) {
      const r = make(style);
      const [a, b] = [sheetSummit(r, high, 300, whole)!, sheetSummit(r, low, 300, whole)!];
      expect(Math.abs(a[0] - 90)).toBeLessThan(6);
      expect(Math.abs(b[0] - 225)).toBeLessThan(6);
      const [up, down] = [180 - a[1], 90 - b[1]]; // 床からの高さ
      expect(up).toBeGreaterThan(50);
      expect(up).toBeGreaterThan(down * 1.2);
      expect(down).toBeGreaterThan(5);
    }
  });

  it("山の無いゲートは、真ん中の床。四分割は、隅に名前を置くので無い。図の外も無い", () => {
    const r = make("contour", [none, quad, high]);
    expect(sheetSummit(r, none, 300, whole)).toEqual([expect.closeTo(21, 3), expect.closeTo(36, 3)]);
    expect(sheetSummit(r, quad, 300, whole)).toBeNull();
    expect(sheetSummit(r, high, 300, { x: [0.5, 1], y: [0, 1] })).toBeNull();
  });

  it("回せる図を寝かせると、山頂は床の上の位置に重なる。立てると、床より上に見える", () => {
    for (const style of STYLES) {
      const r = make(style);
      const flat = singleSummit(r, high.id, orbitView(stage, FLAT), whole)!;
      expect(Math.hypot(flat[0] - (150 + 0.3 * 600), flat[1] - (50 + 0.6 * 600))).toBeLessThan(8);
      const view = orbitView(stage, { turn: 0.6, tip: FULL_TIP });
      expect(singleSummit(r, high.id, view, whole)![1]).toBeLessThan(project(view, 0.3, 0.4)[1] - 60);
    }
  });

  it("画面で山頂を指すと、その山の場所が返る。板の外なら無い", () => {
    for (const style of STYLES) {
      const r = make(style);
      for (const turn of [0, 0.7, 2.2, -1.4]) {
        const view = orbitView(stage, { turn, tip: 0.95 });
        const [u, v] = singleSummit(r, high.id, view, whole)!;
        const [x, y] = pickAt(r, view, u, v + 2, whole)!;
        expect(Math.hypot(x - 0.3, y - 0.4)).toBeLessThan(0.07);
      }
      expect(pickAt(r, orbitView(stage, { turn: 0.7, tip: 0.95 }), 3, 3, whole)).toBeNull();
    }
  });
});

describe("塀と壁", () => {
  const corners = (walls: Float32Array) => walls.length / 7;

  it("寝かせると消え、立てるとゲートの線の上に立つ。引かない線の上には立てない", () => {
    const r = make("contour", [high, { ...low, repeat: true }]);
    expect(sheetScene(r, stage, 0, whole, NO_TICKS).walls).toHaveLength(0);
    expect(corners(sheetScene(r, stage, 1, whole, NO_TICKS).walls)).toBe(4 * 6); // 四角の4辺
    expect(corners(sheetScene(make("contour", [high, low]), stage, 1, whole, NO_TICKS).walls)).toBe(8 * 6);
    expect(corners(sheetScene(make("contour", [{ ...high, dashed: true }]), stage, 1, whole, NO_TICKS).walls)).toBe(0);
  });

  it("回せる図では、奥の壁に分布が映る。同じ辺が奥にある間は、作り直さない", () => {
    const r = make("contour", [high]);
    const at = (pose: Pose) => singleScene(r, stage, pose, whole, NO_TICKS, counts).walls;
    expect(at(FLAT)).toHaveLength(0);
    const a = at({ turn: 0.3, tip: FULL_TIP });
    expect(corners(a)).toBeGreaterThan(4 * 6 + 2 * 6);
    expect(at({ turn: 0.5, tip: FULL_TIP })).toBe(a);
    const b = at({ turn: 0.5 + Math.PI, tip: FULL_TIP });
    expect(b).not.toBe(a);
    expect([farSides({ turn: 0.5, tip: 1 }), farSides({ turn: 0.5 + Math.PI, tip: 1 })]).toEqual([{ x: 1, y: 1 }, { x: 0, y: 0 }]);
  });

  it("真上に寝かせた単一プロットと並べた図は、床の同じところに、同じ短い影で描く", () => {
    const r = make("model");
    const [flat, one] = [sheetScene(r, stage, 0, whole, NO_TICKS), singleScene(r, stage, FLAT, whole, NO_TICKS)];
    expect(one.sun).toEqual(flat.sun);
    expect(one.sun[2]).toBeGreaterThan(singleScene(r, stage, { turn: 0, tip: FULL_TIP }, whole, NO_TICKS).sun[2]);
    const [a, b] = [flat.view, one.view];
    for (const [x, y] of [[0, 0], [1, 0], [0.3, 0.8]] as const) {
      const [p, q] = [project(a, x, y), project(b, x, y)];
      expect(q[0]).toBeCloseTo(p[0], 2);
      expect(q[1]).toBeCloseTo(p[1], 2);
    }
  });
});

describe("回した図に書くもの", () => {
  it("点線のゲートは、床の上の閉じた線", () => {
    const r = make("contour", [{ ...high, dashed: true }, low]);
    const view = orbitView(stage, { turn: 0.4, tip: 0.9 });
    const d = dashedPath(r, high.id, view, whole);
    expect(d.match(/M|Z/g)).toEqual(["M", "Z"]);
    const [x, y] = project(view, 0.15, 0.2);
    expect(d).toContain(`${x.toFixed(1)} ${y.toFixed(1)}`);
    expect(dashedPath(r, low.id, view, whole)).toBe("");
  });

  it("どの向きでも、軸の数字は板の外で、互いに重ならない", () => {
    const axis = { spec, range: [0, 1] as [number, number] };
    for (let turn = -3; turn <= 3; turn += 0.37) {
      const pose = { turn, tip: 0.95 };
      const view = orbitView(stage, pose);
      const edge = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => project(view, x!, y!));
      const inside = ([px, py]: [number, number]) => {
        const side = edge.map(([x, y], i) => {
          const [u, v] = edge[(i + 1) % 4]!;
          return Math.sign((u - x) * (py - y) - (v - y) * (px - x));
        });
        return side.every((s) => s === side[0]);
      };
      for (const key of ["x", "y"] as const) {
        const { ticks, name } = orbitAxis(view, pose, key, axis, 600, 12);
        expect(ticks.length).toBeGreaterThan(1);
        for (const t of ticks) expect(inside([t.x, t.y])).toBe(false);
        expect(inside([name.x, name.y])).toBe(false);
        expect(Math.abs(name.angle)).toBeLessThanOrEqual(Math.PI / 2 + 1e-9); // 逆さにならない
        ticks.forEach((t, i) => ticks.slice(i + 1).forEach((o) =>
          expect(Math.abs(t.x - o.x) > 6 || Math.abs(t.y - o.y) > 12).toBe(true)));
      }
    }
  });
});
