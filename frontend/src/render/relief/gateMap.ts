/**
 * ゲートを板に写した地図。立体の面に沿って、ゲートの線と色を描くのに使う。
 *
 * 位置はどれも板の座標（左下が (0, 0)、右上が (1, 1)）。
 */
export type Pt = readonly [x: number, y: number];

/** 地図に載せるゲート1つ。 */
export interface Plan {
  /** 中を塗る形（重なったところは抜ける）。 */
  rings: readonly (readonly Pt[])[];
  /** 線。四分割の十字のように、組で1本なら、組の先頭だけが持つ。 */
  strokes: readonly { pts: readonly Pt[]; closed: boolean }[];
}

/**
 * 1マス4バイト（iy * n + ix の並び）:
 * [いちばん近い線までの距離, その点からの向き, 線のゲート, 面のゲート]。
 *
 * ゲートは 1 から。0 は、線が遠い・どのゲートの外。線は、マスの間でもまっすぐに描けるように、
 * 距離と向きで持つ（shaders.ts の lineAt）。
 */
export interface GateMap {
  n: number;
  data: Uint8Array<ArrayBuffer>;
}

/** 線から、この距離まで測る（板の一辺を 1 とする）。 */
export const REACH = 0.02;
/** 色を分けられるゲートの数（shaders.ts の tone と合わせる）。 */
export const MOST_GATES = 63;

/** 形の中のマスを、横に続いた並びごとに渡す。`to` は含まない。 */
export function fillRings(
  rings: readonly (readonly Pt[])[], n: number, row: (iy: number, from: number, to: number) => void,
): void {
  let [lo, hi] = [Infinity, -Infinity];
  for (const ring of rings) for (const [, y] of ring) [lo, hi] = [Math.min(lo, y), Math.max(hi, y)];
  for (let iy = Math.max(0, Math.ceil(lo * n - 0.5)); iy < n && iy + 0.5 <= hi * n; iy += 1) {
    const y = (iy + 0.5) / n;
    const cuts: number[] = [];
    for (const ring of rings) {
      ring.forEach(([ax, ay], i) => {
        const [bx, by] = ring[(i + 1) % ring.length]!;
        if (ay > y !== by > y) cuts.push(ax + ((bx - ax) * (y - ay)) / (by - ay));
      });
    }
    cuts.sort((a, b) => a - b);
    for (let i = 0; i + 1 < cuts.length; i += 2) {
      const from = Math.max(0, Math.ceil(cuts[i]! * n - 0.5));
      const to = Math.min(n, Math.ceil(cuts[i + 1]! * n - 0.5));
      if (from < to) row(iy, from, to);
    }
  }
}

export function sizeOf(rings: Plan["rings"]): number {
  let sum = 0;
  for (const ring of rings) {
    ring.forEach(([ax, ay], i) => {
      const [bx, by] = ring[(i + 1) % ring.length]!;
      sum += ax * by - bx * ay;
    });
  }
  return Math.abs(sum) / 2;
}

/** 小さいゲートほど手前に置く（大きいゲートの中のゲートが、隠れない）。 */
export function mapGates(plans: readonly Plan[], n: number): GateMap {
  const data = new Uint8Array(4 * n * n);
  for (let i = 0; i < data.length; i += 4) data[i] = 255;
  const order = plans.slice(0, MOST_GATES).map((p, i) => ({ p, id: i + 1, size: sizeOf(p.rings) }));
  for (const { p, id } of [...order].sort((a, b) => b.size - a.size)) {
    fillRings(p.rings, n, (iy, from, to) => {
      for (let k = iy * n + from; k < iy * n + to; k += 1) data[4 * k + 3] = id;
    });
  }
  const near = new Float32Array(n * n).fill(REACH);
  for (const { p, id } of order) {
    for (const { pts, closed } of p.strokes) {
      for (let i = closed ? 0 : 1; i < pts.length; i += 1) draw({ n, data }, near, pts.at(i - 1)!, pts[i]!, id);
    }
  }
  return { n, data };
}

function draw({ n, data }: GateMap, near: Float32Array, [ax, ay]: Pt, [bx, by]: Pt, id: number): void {
  const [dx, dy] = [bx - ax, by - ay];
  const long = dx * dx + dy * dy;
  const at = (v: number) => Math.min(n, Math.max(0, Math.ceil(v * n - 0.5)));
  const [x0, x1] = [at(Math.min(ax, bx) - REACH), at(Math.max(ax, bx) + REACH)];
  const [y0, y1] = [at(Math.min(ay, by) - REACH), at(Math.max(ay, by) + REACH)];
  // 線の真上のマスでは、線に直角な向き
  const flat = Math.atan2(dx, -dy);
  for (let iy = y0; iy < y1; iy += 1) {
    const v = (iy + 0.5) / n - ay;
    for (let ix = x0; ix < x1; ix += 1) {
      const u = (ix + 0.5) / n - ax;
      const t = long > 0 ? Math.min(1, Math.max(0, (u * dx + v * dy) / long)) : 0;
      const [ex, ey] = [u - t * dx, v - t * dy];
      const d = Math.hypot(ex, ey);
      const k = iy * n + ix;
      if (d >= near[k]!) continue;
      near[k] = d;
      const turn = d > 1e-9 ? Math.atan2(ey, ex) : flat;
      data[4 * k] = Math.min(254, Math.round((d / REACH) * 255));
      data[4 * k + 1] = Math.round((turn / (2 * Math.PI)) * 256) & 255;
      data[4 * k + 2] = id;
    }
  }
}
