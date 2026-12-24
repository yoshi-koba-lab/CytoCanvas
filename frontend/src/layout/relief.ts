/**
 * 立体の図（等高線・模型・粒）の組み立て。画面のワークシート・単一プロットと、書き出しで共通。
 *
 * 向きによらないもの（高さ・色・ゲートの地図）を {@link Relief} にまとめておき、
 * 見る向きを決めて {@link Scene} にする。
 */
import type { DisplaySpec } from "../api/types.ts";
import { ticksForDisplayRange } from "../render/axis.ts";
import type { AxisSpec } from "../render/axis.ts";
import type { GridData } from "../render/plotData.ts";
import type { Rgb, Tone } from "../render/oklch.ts";
import { toRgb } from "../render/oklch.ts";
import { liftOf, onFloor, orbitView, planView, project, sunFrom } from "../render/relief/camera.ts";
import type { Pose, Stage, View } from "../render/relief/camera.ts";
import { beadScale, beads, fitHeight, heightAt, strays } from "../render/relief/field.ts";
import type { Field, Points, ReliefStyle } from "../render/relief/field.ts";
import { fillRings, mapGates } from "../render/relief/gateMap.ts";
import type { GateMap, Plan, Pt } from "../render/relief/gateMap.ts";
import type { Scene } from "../render/relief/gl.ts";
import { PAPER, beadColors, gateTone, terrainRamp } from "../render/relief/look.ts";
import type { Paper } from "../render/relief/look.ts";
import { MOST_TICKS } from "../render/relief/shaders.ts";
import { quadrantSide } from "./gateDrag.ts";
import { makeAx, outlinePx, rangeParts, strokesOf, vpx } from "./gateShape.ts";
import type { Ax, Geom, Px } from "./gateShape.ts";
import { textWidth } from "./painter.ts";
import type { PlotContent } from "./plotContent.ts";

/** 図に載せるゲート。 */
export interface ReliefGate {
  id: string;
  geom: Geom;
  /** 白い背景での色。 */
  color: string;
  /** 線を引かない（四分割の十字は、組の1つだけが引く）。 */
  repeat?: boolean;
  /** 線を絵に入れない（点線は、上に重ねて描く）。 */
  dashed?: boolean;
}

export interface ReliefAxis {
  spec: DisplaySpec;
  /** 見えている範囲（display space）。 */
  range: [number, number];
}

/** 図1枚の、見る向きによらない部分。 */
export interface Relief {
  style: ReliefStyle;
  field: Field;
  dots: Points | null;
  /** 粒の大きさの倍率。 */
  grain: number;
  dotColors: readonly Rgb[];
  ramp: readonly Rgb[];
  paper: Paper;
  gates: GateMap | null;
  tones: readonly Tone[];
  /** ゲートごとの、中を塗る形と線（板の座標）。 */
  plans: ReadonlyMap<string, Plan>;
  /** 点線で描くゲートの線。 */
  dashed: ReadonlyMap<string, Plan["strokes"]>;
  /** データの範囲（display space）。軸を動かしている間は、見えている範囲と違う。 */
  own: { x: [number, number]; y: [number, number] };
}

// ---------------------------------------------------------------------------
// ゲート
// ---------------------------------------------------------------------------
/** ゲートの地図の、1辺のマスの数。 */
const MAP = 512;

/** ゲートの中の形（図の外は、図のすぐ外までで切る）。 */
function ringsOf(geom: Geom, ax: Ax, ay: Ax): Px[][] {
  const [w, h] = [ax.len, ay.len];
  const box = (x0: number, x1: number, y0: number, y1: number): Px[] =>
    [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
  switch (geom.k) {
    case "quad": {
      const [u, v] = [vpx(ax, geom.xs), vpx(ay, geom.ys)];
      if (!Number.isFinite(u + v)) return [];
      const { left, up } = quadrantSide(geom.q);
      return [box(left ? 0 : u, left ? u : w, up ? 0 : v, up ? v : h)];
    }
    case "rangeX": return rangeParts(geom, ax, ay).map(([a, b]) => box(a, b, 0, h));
    case "rangeY": return rangeParts(geom, ax, ay).map(([a, b]) => box(0, w, a, b));
    default: return [outlinePx(geom, ax, ay) ?? []];
  }
}

/** 板の座標（左下が 0）にする。 */
function planOf({ geom, repeat }: ReliefGate, ax: Ax, ay: Ax): Plan {
  const near = (v: number) => Math.min(2, Math.max(-1, v));
  const at = (q: Px): Pt => [near(q.x / ax.len), near(1 - q.y / ay.len)];
  const good = (pts: readonly Px[]) => pts.filter((q) => Number.isFinite(q.x + q.y)).map(at);
  return {
    rings: ringsOf(geom, ax, ay).map(good),
    strokes: repeat ? [] : strokesOf(geom, ax, ay).map(({ pts, closed }) => ({ pts: good(pts), closed })),
  };
}

// ---------------------------------------------------------------------------
// 組み立て
// ---------------------------------------------------------------------------
/** 描く粒の数の上限（1枚を大きく見るときと、並べるとき）。割合と高さは、いつも全部の細胞で決まる。 */
export const MOST_BEADS = { single: 300_000, tile: 120_000 } as const;

const dotsCache = new WeakMap<GridData, Map<string, Points>>();
function dotsOf(grid: GridData, style: ReliefStyle, most: number): Points | null {
  if (!grid.relief) return null;
  const known = dotsCache.get(grid) ?? new Map<string, Points>();
  dotsCache.set(grid, known);
  const key = style === "bead" ? `bead${most}` : "stray";
  let dots = known.get(key);
  if (!dots) {
    if (style === "bead" && !grid.cells) return null;
    dots = style === "bead" ? beads(grid.cells!, grid.bins, most) : strays(grid.counts, grid.relief);
    known.set(key, dots);
  }
  return dots;
}

/** 立体に描けるデータでなければ null。 */
export function reliefOf(
  c: PlotContent, gates: readonly ReliefGate[], x: DisplaySpec, y: DisplaySpec, single = false,
): Relief | null {
  const { relief: style, grid, look } = c;
  if (!style || !grid?.relief) return null;
  const { background } = look;
  const [ax, ay] = [makeAx(x, grid.xRange, MAP, false), makeAx(y, grid.yRange, MAP, true)];
  const all = new Map(gates.map((g) => [g.id, planOf(g, ax, ay)]));
  const dashed = new Map(gates.flatMap((g) => (g.dashed ? [[g.id, all.get(g.id)!.strokes] as const] : [])));
  const plans = new Map([...all].map(([id, plan]) => [id, dashed.has(id) ? { ...plan, strokes: [] } : plan]));
  const paper = PAPER[background];
  return {
    style, paper, plans, dashed,
    field: grid.relief,
    dots: style !== "bead" && !look.showOutliers ? null : dotsOf(grid, style, single ? MOST_BEADS.single : MOST_BEADS.tile),
    grain: beadScale(grid.nInRange),
    dotColors: style === "bead" ? beadColors(c.beads, background) : [paper.dot],
    ramp: terrainRamp(look.terrain, look.terrainReverse, background),
    gates: gates.length ? mapGates([...plans.values()], MAP) : null,
    tones: gates.map((g) => gateTone(g.color)),
    own: { x: grid.xRange, y: grid.yRange },
  };
}

/** 板に引く目盛の線（0〜1）。 */
export function tickLines({ spec, range: [lo, hi] }: ReliefAxis, side: number): number[] {
  return ticksForDisplayRange(spec as AxisSpec, lo, hi, side)
    .filter((t) => t.label)
    .map((t) => (t.pos - lo) / (hi - lo || 1))
    .filter((v) => v > 0.004 && v < 0.996)
    .slice(0, MOST_TICKS);
}

// ---------------------------------------------------------------------------
// 見る向き
// ---------------------------------------------------------------------------
/**
 * 長さは、板の一辺を 1 とする。`lift` は、ワークシートで高さを上に見せる割合、`over` は、板の上の
 * 辺を越えてよい幅（端に張り付いた少しの細胞のために、図の全部を低くしない）。
 */
const SHEET = { tall: 0.3, lift: 0.76, over: 0.05, fence: 0.07, thick: 0.018, fall: 0.052, dot: 0.0033, bead: 0.0064 };
const SINGLE = { tall: 0.33, fence: 0.075, thick: 0.018, fall: 0.13, dot: 0.0026, bead: 0.0062 };

type Seen = Relief["own"];
type Ticks = Scene["ticks"];

/** いま見えている範囲の板の上の点を、データの板の上の点に直す（倍率とずらし）。 */
export function mapOf(own: Seen, seen: Seen): Scene["map"] {
  const one = (o: [number, number], s: [number, number]) => {
    const span = o[1] - o[0] || 1;
    return [(s[1] - s[0]) / span || 1, (s[0] - o[0]) / span] as const;
  };
  const [x, y] = [one(own.x, seen.x), one(own.y, seen.y)];
  return [x[0], y[0], x[1], y[1]];
}

const fits = new WeakMap<Field, Map<string, number>>();
/** ワークシートでの高さ。板の上の辺を越えて見えないところまでに抑える。 */
function sheetTall({ field, style }: Relief): number {
  const known = fits.get(field) ?? new Map<string, number>();
  fits.set(field, known);
  let k = known.get(style);
  if (k === undefined) {
    k = fitHeight(field, style, SHEET.tall * SHEET.lift, SHEET.over);
    known.set(style, k);
  }
  return SHEET.tall * k;
}

const mixed = (a: number, b: number, t: number) => a + (b - a) * t;

function sceneOf(r: Relief, view: View, seen: Seen, ticks: Ticks) {
  return {
    view, ticks, style: r.style, field: r.field, paper: r.paper, ramp: r.ramp, gates: r.gates, tones: r.tones,
    dots: r.dots, dotColors: r.dotColors, map: mapOf(r.own, seen),
  };
}

/** 真上から見るときの光。高いところから差すので、影が伸びない（伸びた影は、薄い集団に見える）。 */
const NOON = [-0.34, 0.34, 0.95] as const;
const mix3 = (a: readonly [number, number, number], b: readonly [number, number, number], t: number) =>
  [mixed(a[0], b[0], t), mixed(a[1], b[1], t), mixed(a[2], b[2], t)] as const;

/** 並べた図。床は真上から見たまま、高さだけが上に立つ。`up` は 0（真上）〜1（立体）。 */
export function sheetScene(r: Relief, stage: Stage, up: number, seen: Seen, ticks: Ticks): Scene {
  const map = mapOf(r.own, seen);
  return {
    ...sceneOf(r, planView(stage, SHEET.lift * up), seen, ticks),
    tall: sheetTall(r), calm: 1 - up, edge: up,
    sun: sunFrom(...mix3(NOON, [-0.66, -0.04, 0.75], up)),
    walls: up > 0 ? wallsOf(r, [map, up], () => fences(r, map, SHEET.fence * up)) : NONE,
    dotSize: r.style === "bead" ? SHEET.bead * r.grain : SHEET.dot,
    thick: SHEET.thick, fall: SHEET.fall,
  };
}

/** 傾けて回せる図。`pose` が 0 なら、並べた図の真上と同じ。 */
export function singleScene(r: Relief, stage: Stage, pose: Pose, seen: Seen, ticks: Ticks, counts?: ArrayLike<number>): Scene {
  const k = liftOf(pose);
  const map = mapOf(r.own, seen);
  return {
    ...sceneOf(r, orbitView(stage, pose), seen, ticks),
    tall: SINGLE.tall, calm: 1 - k, edge: Math.min(1, 3 * k),
    sun: sunFrom(...mix3(NOON, [-0.7, 0.18, 0.76], k), pose.turn),
    walls: k > 0
      ? wallsOf(r, [map, k, wallInk(pose), farSides(pose)], () => [
        ...(counts ? backWalls(r, pose, counts, map, ticks) : []), ...fences(r, map, SINGLE.fence * k),
      ])
      : NONE,
    dotSize: r.style === "bead" ? SINGLE.bead * r.grain : SINGLE.dot,
    thick: SINGLE.thick, fall: mixed(SHEET.fall, SINGLE.fall, k),
  };
}

const NONE = new Float32Array(0);
const lastWalls = new WeakMap<Relief, { key: string; data: Float32Array }>();
/** 回している間は、ほとんど同じ形のまま。`from`（形を決めるもの）が前と同じなら、作り直さない。 */
function wallsOf(r: Relief, from: unknown, make: () => number[]): Float32Array {
  const key = JSON.stringify(from);
  const last = lastWalls.get(r);
  if (last?.key === key) return last.data;
  const data = Float32Array.from(make());
  lastWalls.set(r, { key, data });
  return data;
}

type Vec3 = [number, number, number];
type Color = readonly [number, number, number, number];

/** 四角1枚（三角形2枚）。a・b が下の辺、c・d が上の辺。 */
function quad(out: number[], a: Vec3, b: Vec3, c: Vec3, d: Vec3, low: Color, high: Color = low): void {
  out.push(...a, ...low, ...b, ...low, ...c, ...high, ...b, ...low, ...d, ...high, ...c, ...high);
}

/** データの板の上の点 → 見えている板の上の点。 */
const shownAt = ([sx, sy, ox, oy]: Scene["map"], [x, y]: Pt): Pt => [(x - ox) / sx, (y - oy) / sy];
const onBoard = ([x, y]: Pt) => x >= -1e-6 && x <= 1 + 1e-6 && y >= -1e-6 && y <= 1 + 1e-6;

/** ゲートの線の上に立てる、透ける塀。 */
function fences(r: Relief, map: Scene["map"], height: number): number[] {
  const out: number[] = [];
  [...r.plans.values()].forEach(({ strokes }, i) => {
    const [l, c, h] = r.tones[i]!;
    const color = toRgb([r.paper.dark ? 0.72 : l, c * 1.05, h]);
    const [low, high]: [Color, Color] = [[...color, r.paper.dark ? 0.34 : 0.3], [...color, 0.03]];
    for (const { pts, closed } of strokes) {
      for (let k = closed ? 0 : 1; k < pts.length; k += 1) {
        const [a, b] = [shownAt(map, pts.at(k - 1)!), shownAt(map, pts[k]!)];
        if (!onBoard(a) || !onBoard(b)) continue;
        quad(out, [...a, 0.001], [...b, 0.001], [...a, height], [...b, height], low, high);
      }
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// 奥の壁に映す、軸ごとの分布
// ---------------------------------------------------------------------------
const BARS = 220;

/** ゲートごと（無ければ全体）の、軸ごとの分布。高さは、軸ごとにいちばん高い山を 1 とする。 */
function shadesOf(r: Relief, counts: ArrayLike<number>): { x: Float32Array[]; y: Float32Array[]; colors: Tone[] } {
  const { n } = r.field;
  const plans = [...r.plans.values()];
  const make = () => new Float32Array(BARS);
  const rows = plans.length ? plans.map((p) => p.rings) : [[[[0, 0], [1, 0], [1, 1], [0, 1]] as Pt[]]];
  const got = rows.map((rings) => {
    const [x, y] = [make(), make()];
    fillRings(rings, n, (iy, from, to) => {
      for (let ix = from; ix < to; ix += 1) {
        const c = counts[ix * n + iy]!;
        if (!c) continue;
        x[Math.min(BARS - 1, Math.floor(((ix + 0.5) / n) * BARS))]! += c;
        y[Math.min(BARS - 1, Math.floor(((iy + 0.5) / n) * BARS))]! += c;
      }
    });
    return { x: smoothed(x, 3), y: smoothed(y, 3) };
  });
  const level = (axis: "x" | "y") => {
    const top = Math.max(1e-9, ...got.map((g) => g[axis].reduce((a, b) => Math.max(a, b), 0)));
    return got.map((g) => g[axis].map((v) => v / top));
  };
  return { x: level("x"), y: level("y"), colors: plans.length ? [...r.tones] : [r.paper.rest] };
}

function smoothed(v: Float32Array, sigma: number): Float32Array {
  const reach = Math.ceil(sigma * 3);
  const g = Array.from({ length: 2 * reach + 1 }, (_, i) => Math.exp(-((i - reach) ** 2) / (2 * sigma ** 2)));
  const sum = g.reduce((a, b) => a + b, 0);
  return v.map((_, i) => g.reduce((a, w, k) => a + (w / sum) * (v[Math.min(v.length - 1, Math.max(0, i + k - reach))] ?? 0), 0));
}

const shades = new WeakMap<Relief, ReturnType<typeof shadesOf>>();

/** どちらの辺が奥か（x = 0/1 と y = 0/1）。 */
export const farSides = ({ turn }: Pose): { x: 0 | 1; y: 0 | 1 } => ({
  x: Math.sin(turn) < 0 ? 0 : 1,
  y: Math.cos(turn) > 0 ? 1 : 0,
});

/** 壁の濃さ。真上に近いと、出さない。 */
const wallInk = ({ tip }: Pose) => Math.min(1, Math.max(0, (tip - 0.25) / 0.35));

function backWalls(r: Relief, pose: Pose, counts: ArrayLike<number>, map: Scene["map"], ticks: Ticks): number[] {
  const a = wallInk(pose);
  if (!(a > 0)) return [];
  let s = shades.get(r);
  if (!s) shades.set(r, (s = shadesOf(r, counts)));
  const { dark, wall, wallLine } = r.paper;
  const far = farSides(pose);
  const tall = SINGLE.tall;
  const faded = ([red, green, blue, w]: Color): Color => [red, green, blue, w * a];
  const out: number[] = [];
  for (const axis of ["x", "y"] as const) {
    const at = (u: number, z: number): Vec3 => (axis === "x" ? [u, far.y, z] : [far.x, u, z]);
    const strip = (u0: number, u1: number, z0: number, z1: number, c: Color) => quad(out, at(u0, 0), at(u1, 0), at(u0, z0), at(u1, z1), c);
    strip(0, 1, tall, tall, faded(wall));
    for (const u of ticks[axis]) strip(u - 0.0008, u + 0.0008, tall, tall, faded(wallLine));
    const [scale, shift] = axis === "x" ? [map[0], map[2]] : [map[1], map[3]];
    s[axis].forEach((h, i) => {
      const [l, c, hue] = s.colors[i]!;
      const color: Color = [...toRgb([dark ? 0.74 : l, c, hue]), 0.46 * a];
      for (let j = 0; j < BARS - 1; j += 1) {
        const [u0, u1] = [((j + 0.5) / BARS - shift) / scale, ((j + 1.5) / BARS - shift) / scale];
        if (h[j]! + h[j + 1]! > 1e-4 && u0 >= 0 && u1 <= 1) strip(u0, u1, h[j]! * tall * 0.92, h[j + 1]! * tall * 0.92, color);
      }
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 山頂
// ---------------------------------------------------------------------------
/** ゲートの中の山頂。x・y はデータの板の座標、h は高さ（0〜1）。 */
export interface Summit { x: number; y: number; h: number }

const heights = new WeakMap<Field, Partial<Record<ReliefStyle, Float32Array>>>();
function heightsOf(f: Field, style: ReliefStyle): Float32Array {
  const known = heights.get(f) ?? {};
  heights.set(f, known);
  return (known[style] ??= Float32Array.from({ length: f.n * f.n }, (_, i) => heightAt(f, i, style)));
}

/**
 * 竿を立てるところ。`up` は、高さ 1 が一辺の何倍ぶん画面の上に見えるか（ワークシート）。
 * 山は、てっぺんより少し手前がいちばん上に見えることがあるので、見えているところで決める。
 * 回せる図（`up` = 0）では、いちばん高いところ。
 */
export function summitOf({ field, style }: Pick<Relief, "field" | "style">, { rings }: Plan, up: number): Summit | null {
  const { n } = field;
  const H = heightsOf(field, style);
  let top = 0;
  fillRings(rings, n, (iy, from, to) => {
    for (let k = iy * n + from; k < iy * n + to; k += 1) if (H[k]! > top) top = H[k]!;
  });
  if (!(top > 0)) return null;
  const spot = (k: number): Summit => ({ x: ((k % n) + 0.5) / n, y: (Math.floor(k / n) + 0.5) / n, h: H[k]! });
  const pick = (score: (k: number) => number | null): number => {
    let [best, at] = [-Infinity, -1];
    fillRings(rings, n, (iy, from, to) => {
      for (let k = iy * n + from; k < iy * n + to; k += 1) {
        const s = score(k);
        if (s !== null && s > best) [best, at] = [s, k];
      }
    });
    return at;
  };
  if (style !== "model") {
    return spot(pick((k) => (H[k]! < top * 0.72 ? null : up ? (Math.floor(k / n) + 0.5) / n + H[k]! * up : H[k]!)));
  }
  // いちばん上の層の、真ん中
  let [sx, sy, m] = [0, 0, 0];
  fillRings(rings, n, (iy, from, to) => {
    for (let ix = from; ix < to; ix += 1) if (H[iy * n + ix]! > top - 1e-6) [sx, sy, m] = [sx + ix, sy + iy, m + 1];
  });
  return spot(pick((k) => (H[k]! > top - 1e-6 ? -Math.hypot((k % n) - sx / m, Math.floor(k / n) - sy / m) : null)));
}

const summits = new WeakMap<Relief, Map<string, Summit | null>>();
function summitsOf(r: Relief, up: number): Map<string, Summit | null> {
  let got = summits.get(r);
  if (!got) summits.set(r, (got = new Map([...r.plans].map(([id, plan]) => [id, summitOf(r, plan, up)]))));
  return got;
}

/**
 * ワークシートでの山頂の場所（図の左上からの px）。山が無ければ、ゲートの真ん中の床。図の外なら null。
 * 四分割も null（名前は、それぞれの隅に置く）。
 */
export function sheetSummit(r: Relief, { id, geom }: Pick<ReliefGate, "id" | "geom">, side: number, seen: Seen): [number, number] | null {
  if (geom.k === "quad") return null;
  const tall = sheetTall(r);
  const s = summitsOf(r, tall * SHEET.lift).get(id) ?? middleOf(r.plans.get(id));
  if (!s) return null;
  const [x, y] = shownAt(mapOf(r.own, seen), [s.x, s.y]);
  return onBoard([x, y]) ? [x * side, (1 - y - s.h * tall * SHEET.lift) * side] : null;
}

/** 回した図での山頂の場所（描く面の左上からの px）。山が無ければ、ゲートの真ん中の床。 */
export function singleSummit(r: Relief, id: string, view: View, seen: Seen): [number, number] | null {
  const s = summitsOf(r, 0).get(id) ?? middleOf(r.plans.get(id));
  if (!s) return null;
  const [x, y] = shownAt(mapOf(r.own, seen), [s.x, s.y]);
  return onBoard([x, y]) ? project(view, x, y, s.h * SINGLE.tall) : null;
}

function middleOf(plan: Plan | undefined): Summit | null {
  const pts = plan?.rings.flat() ?? [];
  const mid = (k: 0 | 1) => pts.reduce((a, p) => a + Math.min(1, Math.max(0, p[k])), 0) / pts.length;
  return pts.length ? { x: mid(0), y: mid(1), h: 0 } : null;
}

/** 回した図の、点線のゲートの線（床の上。SVG の path）。 */
export function dashedPath(r: Relief, id: string, view: View, seen: Seen): string {
  const map = mapOf(r.own, seen);
  return (r.dashed.get(id) ?? []).map(({ pts, closed }) => {
    const on = pts.map((q) => shownAt(map, q)).map(([x, y]) => project(view, Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))));
    return `M ${on.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join(" L ")}${closed ? " Z" : ""}`;
  }).join(" ");
}

/** 回した図の、その px に見えている山肌か床の点（見えている板の座標）。板の外なら null。 */
export function pickAt(r: Relief, view: View, px: number, py: number, seen: Seen): Pt | null {
  const { n } = r.field;
  const H = heightsOf(r.field, r.style);
  const [sx, sy, ox, oy] = mapOf(r.own, seen);
  const steps = 64;
  for (let i = steps; i >= 0; i -= 1) {
    const z = i / steps;
    const q = onFloor(view, px, py, z * SINGLE.tall);
    if (!q || !onBoard(q)) continue;
    const [ix, iy] = [Math.floor((q[0] * sx + ox) * n), Math.floor((q[1] * sy + oy) * n)];
    if (i === 0 || (ix >= 0 && iy >= 0 && ix < n && iy < n && H[iy * n + ix]! >= z)) return q;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 回した図の軸
// ---------------------------------------------------------------------------
/** 回した図の、軸の数字と名前の場所（px）。 */
export interface OrbitAxis {
  ticks: { x: number; y: number; label: string }[];
  name: { x: number; y: number; angle: number };
}

/** 数字と名前は、手前に見えている辺の外に、辺に沿って置く。`size` は数字の大きさ。 */
export function orbitAxis(view: View, pose: Pose, axis: "x" | "y", { spec, range }: ReliefAxis, side: number, size: number): OrbitAxis {
  const far = farSides(pose);
  const at = (u: number): [number, number] =>
    (axis === "x" ? project(view, u, 1 - far.y, -SINGLE.thick) : project(view, 1 - far.x, u, -SINGLE.thick));
  const [a, b, mid, center] = [at(0), at(1), at(0.5), project(view, 0.5, 0.5)];
  const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  // 辺に垂直で、板の真ん中から離れる向き
  let [nx, ny] = [(b[1] - a[1]) / long, (a[0] - b[0]) / long];
  if (nx * (mid[0] - center[0]) + ny * (mid[1] - center[1]) < 0) [nx, ny] = [-nx, -ny];
  const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
  const upright = Math.abs(angle) > Math.PI / 2 ? angle - Math.sign(angle) * Math.PI : angle;
  const [lo, hi] = range;
  const ticks: OrbitAxis["ticks"] = [];
  const room = (s: string) => ({ w: textWidth(s, size), h: size });
  for (const t of ticksForDisplayRange(spec as AxisSpec, lo, hi, side).reverse()) {
    const u = (t.pos - lo) / (hi - lo || 1);
    if (!t.label || u < 0 || u > 1) continue;
    const [x, y] = at(u);
    const { w } = room(t.label);
    // 辺から、文字の箱がちょうど離れるところまで
    const away = 7 + (Math.abs(nx) * w + Math.abs(ny) * size) / 2;
    const spot = { x: x + nx * away, y: y + ny * away, label: t.label };
    const clash = ticks.some((o) => Math.abs(o.x - spot.x) < (room(o.label).w + w) / 2 + 4 && Math.abs(o.y - spot.y) < size * 1.1);
    if (!clash) ticks.push(spot);
  }
  const widest = Math.max(0, ...ticks.map((t) => room(t.label).w));
  const out = 7 + Math.abs(nx) * widest + Math.abs(ny) * size + size * 1.3;
  return { ticks, name: { x: mid[0] + nx * out, y: mid[1] + ny * out, angle: upright } };
}
