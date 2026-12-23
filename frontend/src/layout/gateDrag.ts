/**
 * ゲートを掴んで直すための幾何：つまみの位置、動かしたあとの形、押した所にあるゲート。
 * 座標の決まりは layout/gateShape.ts と同じ。状態には触らない。
 */
import type { GateSide } from "../api/types.ts";
import {
  BORDER_PX,
  type Ax,
  vpx,
  pxv,
  borderPx,
  type Sides,
  endsPx,
  rangePx,
  intoPlot,
  type Geom,
  type Drawable,
  type Px,
  cornerIdx,
  cornerPx,
  straightenPolyPx,
  outlinePx,
} from "./gateShape.ts";

/** ハンドル・線を掴める距離（px）。 */
export const HIT_PX = 7;

function distToSegment(p: Px, a: Px, b: Px): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function distToOutline(p: Px, pts: Px[]): number {
  let best = Infinity;
  for (let i = 0; i < pts.length; i += 1) {
    const d = distToSegment(p, pts[i], pts[(i + 1) % pts.length]);
    if (d < best) best = d;
  }
  return best;
}

function pointInPolyPx(p: Px, pts: Px[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const yi = pts[i].y;
    const yj = pts[j].y;
    if (yi > p.y !== yj > p.y) {
      const xc = pts[i].x + ((p.y - yi) / (yj - yi)) * (pts[j].x - pts[i].x);
      if (p.x < xc) inside = !inside;
    }
  }
  return inside;
}

// ---------------------------------------------------------------------------
// ハンドル
// ---------------------------------------------------------------------------
export interface Handle {
  id: string;
  x: number;
  y: number;
  /** 頂点の挿入用（小さい○）。 */
  mid?: boolean;
}

export function handlesFor(geom: Geom, ax: Ax, ay: Ax): Handle[] {
  switch (geom.k) {
    case "poly": {
      // ハンドルは **角にだけ** 出す（`v{j}` / `m{j}` の j は角の番号。
      //   旧形式は全頂点が角なので、番号は頂点の添字と一致する）。
      const out: Handle[] = [];
      const cp = cornerPx(geom, ax, ay);
      const idx = cornerIdx(geom);
      const n = cp.length;
      for (let j = 0; j < n; j += 1) out.push({ id: `v${j}`, x: cp[j].x, y: cp[j].y });
      for (let j = 0; j < n; j += 1) {
        const k = (j + 1) % n;
        if (geom.corners) {
          // 直線化済みの辺は画面上の直線なので、中点も画面上で取る
          out.push({
            id: `m${j}`,
            x: (cp[j].x + cp[k].x) / 2,
            y: (cp[j].y + cp[k].y) / 2,
            mid: true,
          });
        } else {
          const a = geom.pts[idx[j]];
          const b = geom.pts[idx[k]];
          out.push({
            id: `m${j}`,
            x: vpx(ax, (a[0] + b[0]) / 2),
            y: vpx(ay, (a[1] + b[1]) / 2),
            mid: true,
          });
        }
      }
      return out;
    }
    case "rect": {
      const [x0, x1] = endsPx(ax, geom.x0, geom.x1, geom.open, "x");
      const [y0, y1] = endsPx(ay, geom.y0, geom.y1, geom.open, "y");
      const mx = (x0 + x1) / 2;
      const my = (y0 + y1) / 2;
      return [
        { id: "c00", x: x0, y: y0 },
        { id: "c10", x: x1, y: y0 },
        { id: "c11", x: x1, y: y1 },
        { id: "c01", x: x0, y: y1 },
        { id: "ex0", x: x0, y: my },
        { id: "ex1", x: x1, y: my },
        { id: "ey0", x: mx, y: y0 },
        { id: "ey1", x: mx, y: y1 },
      ];
    }
    case "ellipse": {
      const ca = Math.cos(geom.a);
      const sa = Math.sin(geom.a);
      const pt = (u: number, v: number): Px => ({
        x: vpx(ax, geom.cx + u * ca - v * sa),
        y: vpx(ay, geom.cy + u * sa + v * ca),
      });
      const rxp = pt(geom.rx, 0);
      const ryp = pt(0, geom.ry);
      const rot = pt(geom.rx * 1.35, 0);
      return [
        { id: "rx", x: rxp.x, y: rxp.y },
        { id: "ry", x: ryp.x, y: ryp.y },
        { id: "rot", x: rot.x, y: rot.y, mid: true },
        { id: "ctr", x: vpx(ax, geom.cx), y: vpx(ay, geom.cy), mid: true },
      ];
    }
    case "quad": {
      const x = vpx(ax, geom.xs);
      const y = vpx(ay, geom.ys);
      return [
        { id: "ctr", x, y },
        { id: "vx", x, y: ay.len * 0.15 },
        { id: "hy", x: ax.len * 0.85, y },
      ];
    }
    case "rangeX": {
      const [lo, hi] = rangePx(geom, ax, ay);
      return [
        { id: "lo", x: lo, y: ay.len / 2 },
        { id: "hi", x: hi, y: ay.len / 2 },
      ];
    }
    case "rangeY": {
      const [lo, hi] = rangePx(geom, ax, ay);
      return [
        { id: "lo", x: ax.len / 2, y: lo },
        { id: "hi", x: ax.len / 2, y: hi },
      ];
    }
  }
}

/**
 * ポインタの形。CSS のカーソルは gates.css の `.plot-area[data-gate-cursor=...]` が持つ。
 */
export type GateCursor =
  | "move"
  | "grab"
  | "grabbing"
  | "copy"
  | "ew"
  | "ns"
  | "nwse"
  | "nesw"
  | "crosshair";

/**
 * ハンドルの上のカーソル。
 *
 * id だけでは決まらない（区間ゲートの `lo`/`hi` は横にも縦にもある、
 *   四分割の `vx` は「v」で始まるが頂点ではない）ので、必ず geom の種類と
 *   組で見る。判定の順序を変えるときはそこに注意。
 */
export function cursorForHandle(kind: Geom["k"], id: string): GateCursor {
  if (id === "ctr") return "move";
  if (id === "rot") return "grab"; // 回転専用のカーソルは CSS に無い
  switch (kind) {
    case "quad":
      return id === "vx" ? "ew" : "ns";
    case "rangeX":
      return "ew";
    case "rangeY":
      return "ns";
    case "ellipse":
      return id === "ry" ? "ns" : "ew";
    case "rect":
      if (id === "c00" || id === "c11") return "nwse";
      if (id === "c10" || id === "c01") return "nesw";
      return id.startsWith("ex") ? "ew" : "ns";
    case "poly":
      // 中点は「クリックすると頂点が増える」。+ の付くカーソルでそれを示す。
      return id.startsWith("m") ? "copy" : "move";
  }
}

/** ハンドルのドラッグを反映する（px は画素、返り値は analysis space）。 */
export function applyHandle(geom: Geom, id: string, at: Px, ax: Ax, ay: Ax): Geom {
  const p = geom.k === "ellipse" || geom.k === "quad" ? at : intoPlot(at, ax, ay);
  const vx = pxv(ax, p.x);
  const vy = pxv(ay, p.y);
  switch (geom.k) {
    case "poly": {
      const j = Number(id.slice(1));
      if (!Number.isInteger(j)) return geom;
      // 直線化済み: 角を動かしたら、その場の変換で **辺を引き直す**。
      if (geom.corners) {
        const cp = cornerPx(geom, ax, ay);
        if (id.startsWith("v")) {
          if (j < 0 || j >= cp.length) return geom;
          cp[j] = p;
        } else if (id.startsWith("m")) {
          if (j < 0 || j >= cp.length) return geom;
          cp.splice(j + 1, 0, p); // 中点ハンドルは「角を挿入して掴む」
        } else {
          return geom;
        }
        return keepOpen(straightenPolyPx(cp, ax, ay), geom, ax, ay);
      }
      // 旧形式: 頂点をそのまま動かす（辺は曲がったまま。今までどおり）
      if (id.startsWith("v")) {
        const pts = geom.pts.map((q, k) => (k === j ? ([vx, vy] as [number, number]) : q));
        return keepOpen({ k: "poly", pts, corners: null }, geom, ax, ay);
      }
      if (id.startsWith("m")) {
        const pts = geom.pts.slice();
        pts.splice(j + 1, 0, [vx, vy]);
        return keepOpen({ k: "poly", pts, corners: null }, geom, ax, ay);
      }
      return geom;
    }
    case "rect": {
      const g = { ...geom };
      const moved: GateSide[] = [];
      if (id === "c00" || id === "c01" || id === "ex0") { g.x0 = vx; moved.push("x-"); }
      if (id === "c10" || id === "c11" || id === "ex1") { g.x1 = vx; moved.push("x+"); }
      if (id === "c00" || id === "c10" || id === "ey0") { g.y0 = vy; moved.push("y-"); }
      if (id === "c01" || id === "c11" || id === "ey1") { g.y1 = vy; moved.push("y+"); }
      g.open = geom.open?.filter((s) => !moved.includes(s));
      return g;
    }
    case "ellipse": {
      const dx = vx - geom.cx;
      const dy = vy - geom.cy;
      const ca = Math.cos(geom.a);
      const sa = Math.sin(geom.a);
      if (id === "ctr") return { ...geom, cx: vx, cy: vy };
      if (id === "rx") {
        const u = Math.abs(dx * ca + dy * sa);
        return { ...geom, rx: Math.max(u, 1e-9) };
      }
      if (id === "ry") {
        const v = Math.abs(-dx * sa + dy * ca);
        return { ...geom, ry: Math.max(v, 1e-9) };
      }
      if (id === "rot") {
        return { ...geom, a: Math.atan2(dy, dx) };
      }
      return geom;
    }
    case "quad": {
      if (id === "vx") return { ...geom, xs: vx };
      if (id === "hy") return { ...geom, ys: vy };
      return { ...geom, xs: vx, ys: vy };
    }
    case "rangeX":
    case "rangeY": {
      const v = geom.k === "rangeX" ? vx : vy;
      const open = geom.open?.filter((s) => s[1] !== (id === "lo" ? "-" : "+"));
      return id === "lo" ? { ...geom, lo: v, open } : { ...geom, hi: v, open };
    }
  }
}

/** 図形の4つの端（px）。 */
function sidesPx(geom: Geom, ax: Ax, ay: Ax): Partial<Record<GateSide, number>> {
  const both = (axis: "x" | "y", [lo, hi]: [number, number]) => ({ [`${axis}-`]: lo, [`${axis}+`]: hi });
  switch (geom.k) {
    case "poly": {
      const cp = cornerPx(geom, ax, ay);
      const ends = (a: Ax, v: number[]): [number, number] =>
        a.flip ? [Math.max(...v), Math.min(...v)] : [Math.min(...v), Math.max(...v)];
      return { ...both("x", ends(ax, cp.map((q) => q.x))), ...both("y", ends(ay, cp.map((q) => q.y))) };
    }
    case "rect":
      return {
        ...both("x", endsPx(ax, geom.x0, geom.x1, geom.open, "x")),
        ...both("y", endsPx(ay, geom.y0, geom.y1, geom.open, "y")),
      };
    case "rangeX":
      return both("x", rangePx(geom, ax, ay));
    case "rangeY":
      return both("y", rangePx(geom, ax, ay));
    default:
      return {};
  }
}

/** 角を動かした多角形。端の位置が変わらなかった側は、開いたままにする。 */
function keepOpen(next: Geom, was: Geom, ax: Ax, ay: Ax): Geom {
  if (next.k !== "poly" || was.k !== "poly" || !was.open) return next;
  const [a, b] = [sidesPx(next, ax, ay), sidesPx(was, ax, ay)];
  return { ...next, open: was.open.filter((s) => Math.abs(a[s]! - b[s]!) < 0.05) };
}

/**
 * 枠に届いている側を開く。描いた・動かした後に、いつも通す。
 * 小さい値が枠に並ぶ軸（対数）では、枠の外に出たときも開く。
 */
export function openAtBorder(geom: Geom, ax: Ax, ay: Ax): Geom {
  if (geom.k === "ellipse" || geom.k === "quad") return geom;
  const g = { ...geom };
  if (g.k === "rect") {
    if (g.x0 > g.x1) [g.x0, g.x1] = [g.x1, g.x0];
    if (g.y0 > g.y1) [g.y0, g.y1] = [g.y1, g.y0];
  } else if (g.k !== "poly" && g.lo > g.hi) {
    [g.lo, g.hi] = [g.hi, g.lo];
  }
  const at = sidesPx(g, ax, ay);
  const open = (Object.keys(at) as GateSide[]).filter((s) => {
    if (g.open?.includes(s)) return true;
    const a = s[0] === "x" ? ax : ay;
    const high = s[1] === "+";
    const out = (at[s]! - borderPx(a, high)) * (borderPx(a, high) === 0 ? -1 : 1);
    return Math.abs(out) <= BORDER_PX || (a.floor && !high && out > 0);
  });
  return { ...g, open: open.length ? open : undefined };
}

/** 画素で dx/dy だけ平行移動する（画面上の移動量が一定になるよう毎点で往復する）。 */
export function moveGeom(geom: Geom, dx: number, dy: number, ax: Ax, ay: Ax): Geom {
  const mx = (v: number) => pxv(ax, vpx(ax, v) + dx);
  const my = (v: number) => pxv(ay, vpx(ay, v) + dy);
  // 動いた向きの側は、いったん閉じる（枠に届いていれば、openAtBorder がまた開く）
  const still = (open: Sides) => open?.filter((s) => (s[0] === "x" ? dx : dy) === 0);
  switch (geom.k) {
    case "poly":
      // 直線化済みは角を画素で平行移動してから引き直す（移動先でも画面直線）。
      if (geom.corners) {
        const cp = cornerPx(geom, ax, ay).map((q) => ({ x: q.x + dx, y: q.y + dy }));
        return { ...straightenPolyPx(cp, ax, ay), open: still(geom.open) } as Geom;
      }
      return {
        k: "poly", pts: geom.pts.map((p) => [mx(p[0]), my(p[1])]), corners: null, open: still(geom.open),
      };
    case "rect": {
      const [x0, x1] = endsPx(ax, geom.x0, geom.x1, geom.open, "x").map((v) => pxv(ax, v + dx));
      const [y0, y1] = endsPx(ay, geom.y0, geom.y1, geom.open, "y").map((v) => pxv(ay, v + dy));
      return { k: "rect", x0: x0!, x1: x1!, y0: y0!, y1: y1!, open: still(geom.open) };
    }
    case "ellipse":
      // rx / ry は analysis space の量なので保つ（中心だけ動かす）
      return { ...geom, cx: mx(geom.cx), cy: my(geom.cy) };
    case "quad":
      return { ...geom, xs: mx(geom.xs), ys: my(geom.ys) };
    case "rangeX":
    case "rangeY": {
      const [a, d] = geom.k === "rangeX" ? [ax, dx] : [ay, dy];
      const [lo, hi] = rangePx(geom, ax, ay).map((v) => pxv(a, v + d));
      return { ...geom, lo: lo!, hi: hi!, open: still(geom.open) };
    }
  }
}

// ---------------------------------------------------------------------------
// 当たり判定
// ---------------------------------------------------------------------------
/** その点で掴めるハンドル。 */
export function hitHandle(geom: Geom, p: Px, ax: Ax, ay: Ax): string | null {
  let best: { id: string; d: number } | null = null;
  for (const h of handlesFor(geom, ax, ay)) {
    const d = Math.hypot(p.x - h.x, p.y - h.y);
    // NaN（log 軸の負の値など）との比較は偽になり、掴めないものとして飛ぶ
    if (d <= (h.mid ? HIT_PX - 1 : HIT_PX) && (!best || d < best.d)) best = { id: h.id, d };
  }
  return best?.id ?? null;
}

/** 線までの距離（px）。 */
function distToGate(geom: Geom, p: Px, ax: Ax, ay: Ax): number {
  switch (geom.k) {
    case "quad":
      return Math.min(Math.abs(p.x - vpx(ax, geom.xs)), Math.abs(p.y - vpx(ay, geom.ys)));
    case "rangeX":
      return Math.min(...rangePx(geom, ax, ay).map((v) => Math.abs(p.x - v)));
    case "rangeY":
      return Math.min(...rangePx(geom, ax, ay).map((v) => Math.abs(p.y - v)));
    default:
      return distToOutline(p, outlinePx(geom, ax, ay) ?? []);
  }
}

/** 中にいれば、その広さ（px²。区間は幅で比べられるように、もう一方の軸の長さを掛ける）。 */
function areaAround(geom: Geom, p: Px, ax: Ax, ay: Ax): number | null {
  const band = (a: number, b: number, v: number, other: number) =>
    v >= Math.min(a, b) && v <= Math.max(a, b) ? Math.abs(b - a) * other : null;
  switch (geom.k) {
    case "rangeX":
      return band(...rangePx(geom, ax, ay), p.x, ay.len);
    case "rangeY":
      return band(...rangePx(geom, ax, ay), p.y, ax.len);
    case "quad": {
      const x = vpx(ax, geom.xs);
      const y = vpx(ay, geom.ys);
      const { left, up } = quadrantSide(geom.q);
      if (p.x < x !== left || p.y < y !== up) return null;
      return (left ? x : ax.len - x) * (up ? y : ay.len - y);
    }
    default: {
      const line = outlinePx(geom, ax, ay);
      if (!line || !pointInPolyPx(p, line)) return null;
      let s = 0;
      line.forEach((q, i) => {
        const r = line[(i + 1) % line.length]!;
        s += q.x * r.y - r.x * q.y;
      });
      return Math.abs(s) / 2;
    }
  }
}

/** Q1 = 左上、Q2 = 右上、Q3 = 左下、Q4 = 右下。 */
export function quadrantSide(q: string): { left: boolean; up: boolean } {
  const k = q.toUpperCase();
  return { left: k === "Q1" || k === "Q3", up: k === "Q1" || k === "Q2" };
}

/** 線を掴んだゲート。選択中のゲートは、内側のどこでも掴める（動かせる）。 */
export function hitGate(
  shapes: readonly Drawable[], p: Px, ax: Ax, ay: Ax, selectedId: string | null,
): Drawable | null {
  let best: { d: Drawable; dist: number } | null = null;
  for (const d of shapes) {
    let dist = distToGate(d.geom, p, ax, ay);
    if (dist > HIT_PX && d.gate.id === selectedId && d.geom.k !== "quad" &&
        areaAround(d.geom, p, ax, ay) !== null) dist = HIT_PX;
    if (dist <= HIT_PX && (!best || dist < best.dist)) best = { d, dist };
  }
  return best?.d ?? null;
}

/** その点を囲んでいるゲート。重なっていれば、いちばん狭いもの。 */
export function hitInside(shapes: readonly Drawable[], p: Px, ax: Ax, ay: Ax): Drawable | null {
  let best: { d: Drawable; area: number } | null = null;
  for (const d of shapes) {
    const area = areaAround(d.geom, p, ax, ay);
    if (area !== null && (!best || area < best.area)) best = { d, area };
  }
  return best?.d ?? null;
}
