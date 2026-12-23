/**
 * プロット上のゲートの幾何：形の読み書きと、画素への写し。掴んで直すのは layout/gateDrag.ts。
 *
 * ゲートの座標は analysis space（補正後・変換前の値）。画面の位置は、いまの軸を通して
 * そのつど求める。DOM にも状態にも触らない純粋な関数だけを置く。
 */
import type { DisplaySpec, Gate, GateSide } from "../api/types.ts";
import { buildAxisTransform } from "../render/axis.ts";
import type { AxisSpec, AxisTransform } from "../render/axis.ts";
import { quadrantGroupOf } from "../lib/gates.ts";


/** 輪郭を描くときに許す、弦からの膨らみ（px）と、分割の深さの上限。 */
const RENDER_FLAT_PX = 0.3;
const RENDER_MAX_DEPTH = 6;
/**
 * 画面で直線に見える多角形を作るときに許す膨らみ（px）。保存した頂点を結んだ線が
 * 数える境界なので、ここが「見えている線」と「数える線」のずれの上限になる。
 */
const STRAIGHT_FLAT_PX = 0.5;
const STRAIGHT_MAX_DEPTH = 6;
const STRAIGHT_MAX_PTS = 320;
const PROBE_T = [0.25, 0.5, 0.75] as const;
const MERGE_PROBE_T = [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875] as const;
const ELLIPSE_STEPS = 96;
/** 枠からこの距離までは、枠まで引いたとみなす（px）。 */
export const BORDER_PX = 3;

// ---------------------------------------------------------------------------
// 軸
// ---------------------------------------------------------------------------
export interface Ax {
  tr: AxisTransform;
  lo: number;
  hi: number;
  len: number;
  /** 画素の向きが display と逆（= Y 軸）。 */
  flip: boolean;
  /** 小さい側の枠に、それより小さい値がぜんぶ並ぶ軸（下の端まで見せている対数の軸）。 */
  floor: boolean;
}

export function makeAx(
  spec: DisplaySpec,
  range: [number, number],
  len: number,
  flip: boolean,
): Ax {
  const [lo, hi] = range;
  const span = hi - lo;
  return {
    tr: buildAxisTransform(spec as AxisSpec),
    lo,
    hi: Math.abs(span) < 1e-12 ? lo + 1 : hi,
    len: Math.max(1, len),
    flip,
    floor: spec.type === "log" && lo <= 0,
  };
}

/** display space の値 -> 画素。 */
export function shownPx(a: Ax, d: number): number {
  const t = (d - a.lo) / (a.hi - a.lo);
  return a.flip ? a.len - t * a.len : t * a.len;
}

/** 画素 -> display space の値。 */
export function pxShown(a: Ax, p: number): number {
  const t = a.flip ? (a.len - p) / a.len : p / a.len;
  return a.lo + t * (a.hi - a.lo);
}

/** analysis space の値 -> 画素。 */
export const vpx = (a: Ax, v: number): number => shownPx(a, a.tr.transform(v));

/** 画素 -> analysis space の値。 */
export const pxv = (a: Ax, p: number): number => a.tr.inverse(pxShown(a, p));

function finite(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 枠の位置（px）。 */
export const borderPx = (a: Ax, high: boolean): number => (high !== a.flip ? a.len : 0);

export type Sides = readonly GateSide[] | undefined;

/** 端から端まで（px）。開いている側と、限りの無い側は、枠のところ。 */
export function endsPx(a: Ax, lo: number, hi: number, open: Sides, axis: "x" | "y"): [number, number] {
  return [
    open?.includes(`${axis}-`) || !Number.isFinite(lo) ? borderPx(a, false) : vpx(a, lo),
    open?.includes(`${axis}+`) || !Number.isFinite(hi) ? borderPx(a, true) : vpx(a, hi),
  ];
}

/** 区間の端（px）。 */
export const rangePx = (g: Extract<Geom, { lo: number }>, ax: Ax, ay: Ax): [number, number] =>
  g.k === "rangeX" ? endsPx(ax, g.lo, g.hi, g.open, "x") : endsPx(ay, g.lo, g.hi, g.open, "y");

/** 区間のうち、除くところを抜いた残り（px。左・上から順）。 */
export function rangeParts(g: Extract<Geom, { lo: number }>, ax: Ax, ay: Ax): [number, number][] {
  const a = g.k === "rangeX" ? ax : ay;
  const order = (u: number, v: number): [number, number] => (u < v ? [u, v] : [v, u]);
  const [from, to] = order(...rangePx(g, ax, ay));
  const out: [number, number][] = [];
  let at = from;
  for (const [u, v] of (g.holes ?? []).map(([p, q]) => order(vpx(a, p), vpx(a, q))).sort((p, q) => p[0] - q[0])) {
    if (v <= at || u >= to) continue;
    if (u > at) out.push([at, u]);
    at = v;
  }
  if (at < to) out.push([at, to]);
  return out;
}

/** 区間の境目（px）。開いている側と、限りの無い側には無い。 */
function rangeEdges(g: Extract<Geom, { lo: number }>, ax: Ax, ay: Ax): number[] {
  const a = g.k === "rangeX" ? ax : ay;
  const endless = [g.lo, g.hi].flatMap((v, i) =>
    !Number.isFinite(v) || g.open?.some((s) => s[1] === "-+"[i]) ? [borderPx(a, i === 1)] : []);
  return rangeParts(g, ax, ay).flat().filter((p) => !endless.includes(p));
}

/** 枠の近くと外の点を、枠の上に置く。 */
const ontoBorder = (a: Ax, p: number): number =>
  p <= BORDER_PX ? 0 : p >= a.len - BORDER_PX ? a.len : p;
export const intoPlot = (q: Px, ax: Ax, ay: Ax): Px => ({ x: ontoBorder(ax, q.x), y: ontoBorder(ay, q.y) });

export type Geom =
  /**
   * `pts` は保存される全頂点（＝サーバが内外判定に使う折れ線）。
   * `corners` はそのうち **ユーザがクリックした角** の添字（昇順・重複なし）。
   * `corners = null` は「角と補間点の区別が無い」旧形式で、辺は曲がったまま描く。
   */
  | { k: "poly"; pts: [number, number][]; corners: number[] | null; open?: Sides }
  | { k: "rect"; x0: number; x1: number; y0: number; y1: number; open?: Sides }
  | { k: "ellipse"; cx: number; cy: number; rx: number; ry: number; a: number }
  | { k: "quad"; xs: number; ys: number; q: string }
  | { k: "rangeX" | "rangeY"; lo: number; hi: number; open?: Sides; holes?: Gate["holes"] };

export interface Drawable {
  gate: Gate;
  geom: Geom;
  /** チャネルの並びがプロットと逆（描画のみ、編集不可）。 */
  swapped: boolean;
  editable: boolean;
}

/**
 * 保存された `corners` を検算する。壊れていたら null（＝旧形式として扱う）。
 * 昇順・重複なし・範囲内・3点以上を要求する。
 */
export function sanitizeCorners(raw: unknown, n: number): number[] | null {
  if (!Array.isArray(raw) || raw.length < 3 || raw.length > n) return null;
  const out: number[] = [];
  let prev = -1;
  for (const v of raw) {
    const i = Number(v);
    if (!Number.isInteger(i) || i <= prev || i < 0 || i >= n) return null;
    out.push(i);
    prev = i;
  }
  return out;
}

/** x と y を入れ替えたときの側。 */
const turned = (open: Sides): Sides =>
  open?.map((s) => (s[0] === "x" ? `y${s[1]}` : `x${s[1]}`) as GateSide);

/** ゲートを現在の軸の並びに正規化する。描けないなら null。 */
export function toGeom(
  gate: Gate,
  xChannel: string | null,
  yChannel: string | null,
  histMode: boolean,
): Drawable | null {
  const ch = gate.channels ?? [];
  const type = gate.type;
  const sides = gate.open?.length ? gate.open : undefined;

  if (type === "boolean" || type === "events") return null; // 形を持たない

  if (type === "range") {
    const c = ch[0];
    const ends = { lo: finite(gate.lo, -Infinity), hi: finite(gate.hi, Infinity), holes: gate.holes };
    if (c && c === xChannel) {
      return {
        gate,
        geom: { k: "rangeX", ...ends, open: sides },
        swapped: false,
        editable: true,
      };
    }
    if (!histMode && c && c === yChannel) {
      return {
        gate,
        geom: { k: "rangeY", ...ends, open: turned(sides) },
        swapped: true,
        editable: false,
      };
    }
    return null;
  }

  if (histMode) return null; // 2次元ゲートは 1D プロットには載らない
  if (!xChannel || !yChannel || ch.length < 2) return null;

  let swapped: boolean;
  if (ch[0] === xChannel && ch[1] === yChannel) swapped = false;
  else if (ch[0] === yChannel && ch[1] === xChannel) swapped = true;
  else return null;

  const editable = !swapped;
  const open = swapped ? turned(sides) : sides;

  if (type === "polygon") {
    const raw = gate.vertices ?? [];
    if (raw.length < 3) return null;
    const pts: [number, number][] = raw.map((p) =>
      swapped ? [finite(p[1]), finite(p[0])] : [finite(p[0]), finite(p[1])],
    );
    // 軸を入れ替えても点の順序は変わらないので、角の添字はそのまま使える。
    const corners = sanitizeCorners(gate.corners, pts.length);
    return { gate, geom: { k: "poly", pts, corners, open }, swapped, editable };
  }

  if (type === "rect") {
    let x0: number, x1: number, y0: number, y1: number;
    if (
      gate.xmin !== undefined &&
      gate.xmax !== undefined &&
      gate.ymin !== undefined &&
      gate.ymax !== undefined
    ) {
      x0 = finite(gate.xmin);
      x1 = finite(gate.xmax);
      y0 = finite(gate.ymin);
      y1 = finite(gate.ymax);
    } else if (gate.vertices && gate.vertices.length >= 2) {
      const xs = gate.vertices.map((p) => finite(p[0]));
      const ys = gate.vertices.map((p) => finite(p[1]));
      x0 = Math.min(...xs);
      x1 = Math.max(...xs);
      y0 = Math.min(...ys);
      y1 = Math.max(...ys);
    } else {
      return null;
    }
    const g: Geom = swapped
      ? { k: "rect", x0: y0, x1: y1, y0: x0, y1: x1, open }
      : { k: "rect", x0, x1, y0, y1, open };
    return { gate, geom: g, swapped, editable };
  }

  if (type === "ellipse") {
    if (gate.cx === undefined || gate.cy === undefined) return null;
    const cx = finite(gate.cx);
    const cy = finite(gate.cy);
    const rx = Math.abs(finite(gate.rx));
    const ry = Math.abs(finite(gate.ry));
    const a = finite(gate.angle_rad);
    // 軸を入れ替える = y=x に関する鏡映。方向角は θ -> π/2-θ（mod π）。
    const g: Geom = swapped
      ? { k: "ellipse", cx: cy, cy: cx, rx, ry, a: Math.PI / 2 - a }
      : { k: "ellipse", cx, cy, rx, ry, a };
    return { gate, geom: g, swapped, editable };
  }

  if (type === "quadrant") {
    if (gate.xsplit === undefined || gate.ysplit === undefined) return null;
    const xs = finite(gate.xsplit);
    const ys = finite(gate.ysplit);
    const q = gate.quadrant ?? "Q1";
    const g: Geom = swapped
      ? { k: "quad", xs: ys, ys: xs, q }
      : { k: "quad", xs, ys, q };
    return { gate, geom: g, swapped, editable };
  }

  return null;
}

/** 編集後のジオメトリをゲート dict に戻す（swapped は編集不可なので常に正順）。 */
export function geomToGate<G extends Partial<Gate>>(base: G, geom: Geom): G {
  const g = { ...base } as G & { range?: unknown; split?: unknown };
  delete g.range; // core/gating の _range_bounds は "range" を優先するので消す
  delete g.split; // 同様に quadrant の "split" も消す
  g.open = "open" in geom && geom.open?.length ? [...geom.open] : undefined;
  switch (geom.k) {
    case "poly": {
      const out = { ...g, vertices: geom.pts.map((p) => [p[0], p[1]]) };
      // 旧形式（角の区別が無い）に corners を生やさない。生やすと
      //   「曲がったまま保存された辺」の中間点まで角として扱ってしまう。
      if (geom.corners) out.corners = geom.corners.slice();
      else delete out.corners;
      return out;
    }
    case "rect": {
      const xmin = Math.min(geom.x0, geom.x1);
      const xmax = Math.max(geom.x0, geom.x1);
      const ymin = Math.min(geom.y0, geom.y1);
      const ymax = Math.max(geom.y0, geom.y1);
      return {
        ...g,
        xmin,
        xmax,
        ymin,
        ymax,
        // vertices も同じ矩形に揃えておく（書き出し・他実装との整合）
        vertices: [
          [xmin, ymin],
          [xmax, ymin],
          [xmax, ymax],
          [xmin, ymax],
        ],
      };
    }
    case "ellipse":
      return {
        ...g,
        cx: geom.cx,
        cy: geom.cy,
        rx: Math.abs(geom.rx),
        ry: Math.abs(geom.ry),
        angle_rad: geom.a,
        vertices: undefined,
      };
    case "quad":
      return { ...g, xsplit: geom.xs, ysplit: geom.ys };
    case "rangeX":
    case "rangeY":
      return { ...g, lo: geom.lo, hi: geom.hi };
  }
}

export interface Px {
  x: number;
  y: number;
}

/**
 * analysis space の線分 p–q を画面に写したときの、弦からの最大逸脱（px）。
 * 非有限（log 軸の負値など）は測れないので無視する。
 */
function analysisEdgeDeviation(
  p: [number, number],
  q: [number, number],
  a: Px,
  b: Px,
  ax: Ax,
  ay: Ax,
  probes: readonly number[] = PROBE_T,
): number {
  let worst = 0;
  for (const t of probes) {
    const px = vpx(ax, p[0] + (q[0] - p[0]) * t);
    const py = vpx(ay, p[1] + (q[1] - p[1]) * t);
    const d = Math.hypot(px - (a.x + (b.x - a.x) * t), py - (a.y + (b.y - a.y) * t));
    if (Number.isFinite(d) && d > worst) worst = d;
  }
  return worst;
}

/**
 * analysis space の線分を、画面で曲がって見える分だけ折って写す（**始点だけ**積む。
 * 終点は次の辺の始点として積まれる）。
 * リニア軸では 1 点 = 元の頂点そのままになり、旧 EDGE_STEPS の 14 倍の点を作らない。
 */
function edgePx(
  p: [number, number],
  q: [number, number],
  ax: Ax,
  ay: Ax,
  out: Px[],
  depth = 0,
): void {
  const a = { x: vpx(ax, p[0]), y: vpx(ay, p[1]) };
  if (depth >= RENDER_MAX_DEPTH) {
    out.push(a);
    return;
  }
  const b = { x: vpx(ax, q[0]), y: vpx(ay, q[1]) };
  // 画面で 1px も無い辺、または非有限（NaN 比較は false）はこれ以上折らない
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (!(len > 1) || analysisEdgeDeviation(p, q, a, b, ax, ay) <= RENDER_FLAT_PX) {
    out.push(a);
    return;
  }
  const m: [number, number] = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  edgePx(p, m, ax, ay, out, depth + 1);
  edgePx(m, q, ax, ay, out, depth + 1);
}

// ---------------------------------------------------------------------------
// 多角形の直線化（画面上の直線 -> analysis space の頂点列）
// ---------------------------------------------------------------------------
/** 多角形の「角」の添字。corners が無い旧形式は全頂点が角。 */
export function cornerIdx(geom: { pts: [number, number][]; corners: number[] | null }): number[] {
  return geom.corners ?? geom.pts.map((_, i) => i);
}

/** 角を画素で返す（ハンドルの位置・角のドラッグはここを起点にする）。 */
export function cornerPx(
  geom: { pts: [number, number][]; corners: number[] | null },
  ax: Ax,
  ay: Ax,
): Px[] {
  return cornerIdx(geom).map((i) => ({
    x: vpx(ax, geom.pts[i][0]),
    y: vpx(ay, geom.pts[i][1]),
  }));
}

/**
 * **画面上の**線分 a–b の上に点を取り、analysis space に写して積む（始点だけ）。
 * 積んだ点はすべて画面の直線上に乗る。残る誤差は「積んだ点どうしを
 * analysis space の直線で結んだときの膨らみ」だけなので、それを直接測って
 * 許容以下になるまで割る（＝サーバが数える境界の逸脱そのものを抑える）。
 */
function sampleStraightSeg(
  a: Px,
  b: Px,
  ax: Ax,
  ay: Ax,
  tol: number,
  depth: number,
  out: [number, number][],
): void {
  const va: [number, number] = [pxv(ax, a.x), pxv(ay, a.y)];
  if (depth >= STRAIGHT_MAX_DEPTH || !(Math.hypot(b.x - a.x, b.y - a.y) > 1.5)) {
    out.push(va);
    return;
  }
  const vb: [number, number] = [pxv(ax, b.x), pxv(ay, b.y)];
  if (analysisEdgeDeviation(va, vb, a, b, ax, ay) <= tol) {
    out.push(va);
    return;
  }
  const m: Px = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  sampleStraightSeg(a, m, ax, ay, tol, depth + 1, out);
  sampleStraightSeg(m, b, ax, ay, tol, depth + 1, out);
}

/**
 * 1辺ぶんの頂点（始点＝角を含み、終点は含まない）。
 *
 * 二分割は「両半分が独立に許容を満たす」まで割るので必ず取りすぎる。
 * 取ったあとに **落としても許容内なら落とす** 貪欲パスを1回かけて、
 * 同じ精度で頂点数を減らす（保存も内外判定も軽くする）。
 */
function straightEdgePts(a: Px, b: Px, ax: Ax, ay: Ax, tol: number): [number, number][] {
  const raw: [number, number][] = [];
  sampleStraightSeg(a, b, ax, ay, tol, 0, raw);
  if (raw.length <= 2) return raw;
  // 終点を一時的に足して「間引いた結果」を測れるようにする（返す前に外す）
  raw.push([pxv(ax, b.x), pxv(ay, b.y)]);
  const px = raw.map((v) => ({ x: vpx(ax, v[0]), y: vpx(ay, v[1]) }));
  const out: [number, number][] = [raw[0]];
  let anchor = 0;
  for (let i = 1; i < raw.length - 1; i += 1) {
    const dev = analysisEdgeDeviation(
      raw[anchor],
      raw[i + 1],
      px[anchor],
      px[i + 1],
      ax,
      ay,
      MERGE_PROBE_T,
    );
    if (dev > tol) {
      out.push(raw[i]);
      anchor = i;
    }
  }
  return out;
}

/**
 * 画面上の角の列 -> 「画面で直線に見える」多角形（頂点は analysis space）。
 * 頂点が増えすぎたら許容を緩めて取り直す（保存も内外判定も重くしない）。
 */
export function straightenPolyPx(cpx: Px[], ax: Ax, ay: Ax): Geom {
  const n = cpx.length;
  let pts: [number, number][] = [];
  let corners: number[] = [];
  for (let tol = STRAIGHT_FLAT_PX, round = 0; ; tol *= 2.5, round += 1) {
    pts = [];
    corners = [];
    for (let i = 0; i < n; i += 1) {
      corners.push(pts.length);
      for (const v of straightEdgePts(cpx[i], cpx[(i + 1) % n], ax, ay, tol)) pts.push(v);
    }
    if (pts.length <= STRAIGHT_MAX_PTS || round >= 3) break;
  }
  return { k: "poly", pts, corners };
}

/** 開いている側の辺を、枠まで延ばす（引いたときより広い範囲を見ているとき）。 */
function extended(ring: Px[], side: GateSide, a: Ax): Px[] {
  const axis = side[0] as "x" | "y";
  const border = borderPx(a, side[1] === "+");
  const inward = border === 0 ? 1 : -1;
  const depth = (q: Px) => (q[axis] - border) * inward;
  const edge = Math.min(...ring.map(depth));
  if (!(edge > 0.05)) return ring;
  const on = (q: Px) => depth(q) < edge + 0.05;
  const start = ring.findIndex((q) => !on(q));
  if (start < 0) return ring;
  const loop = [...ring.slice(start), ...ring.slice(0, start)];
  return loop.flatMap((q, i) => {
    if (!on(q)) return [q];
    const first = !on(loop[i - 1]!);
    const last = !loop[i + 1] || !on(loop[i + 1]!);
    if (first && last) return [q]; // 角が1つ届いているだけで、辺は無い
    const out = { ...q, [axis]: border };
    return first ? [q, out] : last ? [out, q] : [];
  });
}

/** 閉じた輪郭（poly / rect / ellipse）を画素で返す。他は null。 */
export function outlinePx(geom: Geom, ax: Ax, ay: Ax): Px[] | null {
  if (geom.k === "poly") {
    const n = geom.pts.length;
    const out: Px[] = [];
    for (let i = 0; i < n; i += 1) {
      edgePx(geom.pts[i], geom.pts[(i + 1) % n], ax, ay, out);
    }
    return (geom.open ?? []).reduce((ring, side) => extended(ring, side, side[0] === "x" ? ax : ay), out);
  }
  if (geom.k === "rect") {
    // 矩形は各軸単調写像なので画面上でも矩形（辺を分割する必要は無い）
    const [x0, x1] = endsPx(ax, geom.x0, geom.x1, geom.open, "x");
    const [y0, y1] = endsPx(ay, geom.y0, geom.y1, geom.open, "y");
    return [
      { x: x0, y: y0 },
      { x: x1, y: y0 },
      { x: x1, y: y1 },
      { x: x0, y: y1 },
    ];
  }
  if (geom.k === "ellipse") {
    const out: Px[] = [];
    const ca = Math.cos(geom.a);
    const sa = Math.sin(geom.a);
    for (let i = 0; i < ELLIPSE_STEPS; i += 1) {
      const t = (2 * Math.PI * i) / ELLIPSE_STEPS;
      const u = geom.rx * Math.cos(t);
      const v = geom.ry * Math.sin(t);
      const x = geom.cx + u * ca - v * sa;
      const y = geom.cy + u * sa + v * ca;
      out.push({ x: vpx(ax, x), y: vpx(ay, y) });
    }
    return out;
  }
  return null;
}

/** 図に引く線。 */
export interface Stroke {
  pts: Px[];
  closed: boolean;
}

/** 線分のうち、プロットの中にあるところ。無ければ null。 */
function cut(a: Px, b: Px, w: number, h: number): [Px, Px] | null {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  let [from, to] = [0, 1];
  for (const [p, q] of [[-dx, a.x], [dx, w - a.x], [-dy, a.y], [dy, h - a.y]] as const) {
    if (p === 0) {
      if (q < 0) return null;
    } else if (p < 0) from = Math.max(from, q / p);
    else to = Math.min(to, q / p);
  }
  if (from > to) return null;
  const at = (t: number) => ({ x: a.x + t * dx, y: a.y + t * dy });
  return [from > 0 ? at(from) : a, to < 1 ? at(to) : b];
}

/** ゲートの線（プロットの外にはみ出したところは除く）。 */
export function strokesOf(geom: Geom, ax: Ax, ay: Ax): Stroke[] {
  const [w, h] = [ax.len, ay.len];
  const upright = (x: number): Px[] => [{ x, y: 0 }, { x, y: h }];
  const level = (y: number): Px[] => [{ x: 0, y }, { x: w, y }];
  const open = geom.k === "quad" ? [upright(vpx(ax, geom.xs)), level(vpx(ay, geom.ys))]
    : geom.k === "rangeX" ? rangeEdges(geom, ax, ay).map(upright)
    : geom.k === "rangeY" ? rangeEdges(geom, ax, ay).map(level)
    : null;
  if (open) {
    return open.flatMap(([a, b]) => {
      const pts = Number.isFinite(a!.x + a!.y) ? cut(a!, b!, w, h) : null;
      return pts ? [{ pts, closed: false }] : [];
    });
  }
  const ring = (outlinePx(geom, ax, ay) ?? []).filter((q) => Number.isFinite(q.x + q.y));
  if (ring.every((q) => q.x >= 0 && q.x <= w && q.y >= 0 && q.y <= h)) return [{ pts: ring, closed: true }];
  const out: Px[][] = [];
  ring.forEach((a, i) => {
    const seen = cut(a, ring[(i + 1) % ring.length]!, w, h);
    if (!seen) return;
    const last = out.at(-1);
    if (last?.at(-1) === seen[0]) last.push(seen[1]);
    else out.push(seen);
  });
  // 一周して戻ってきたところは、つなぐ
  if (out.length > 1 && out.at(-1)!.at(-1) === out[0]![0]) out[0] = [...out.pop()!, ...out[0]!.slice(1)];
  return out.map((pts) => ({ pts, closed: false }));
}

/** 四分割の十字は4枚で1つなので、組の先頭だけが線を引く。引かないゲートの id。 */
export function crossRepeats(shapes: readonly Drawable[]): Set<string> {
  const drawn = new Set<string>();
  const out = new Set<string>();
  for (const { gate, geom } of shapes) {
    if (geom.k !== "quad") continue;
    const key = quadrantGroupOf(gate) ?? gate.id;
    if (drawn.has(key)) out.add(gate.id);
    drawn.add(key);
  }
  return out;
}

export function pathD(pts: Px[]): string {
  if (!pts.length) return "";
  const good = pts.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (!good.length) return "";
  return (
    `M ${good[0].x.toFixed(2)} ${good[0].y.toFixed(2)} ` +
    good
      .slice(1)
      .map((p) => `L ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
      .join(" ") +
    " Z"
  );
}
