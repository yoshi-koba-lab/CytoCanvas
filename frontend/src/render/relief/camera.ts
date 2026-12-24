/**
 * 板（図）を見る向き。板の座標は、左下が (0, 0)、右上が (1, 1)、高さ z は板の一辺を 1 とした長さ。
 *
 * 行列は WebGL と同じ、列ごとに並べた 4×4。
 */
export type Mat4 = Float32Array;

export interface View {
  m: Mat4;
  /** 描く面の大きさ（px）。 */
  w: number;
  h: number;
  /** 板の一辺の長さ（px。遠近があるときは、板の真ん中で）。 */
  unit: number;
}

/** 描く面と、真上から見たときの板の場所（px。左上が原点）。 */
export interface Stage {
  w: number;
  h: number;
  left: number;
  top: number;
  side: number;
}

/**
 * 板は真上から見たまま、高さだけを画面の上へ立てる（ワークシート）。床の上の位置は、
 * 目盛やゲートと、いつも同じところにある。`lift` は、高さ 1 が一辺の何倍上がるか。
 */
export function planView({ w, h, left, top, side }: Stage, lift: number): View {
  return {
    w, h, unit: side,
    m: Float32Array.of(
      (2 * side) / w, 0, 0, 0,
      0, (2 * side) / h, 0.4 * lift, 0,
      0, (2 * side * lift) / h, -0.4, 0,
      (2 * left) / w - 1, 1 - (2 * (top + side)) / h, 0, 1,
    ),
  };
}

export interface Pose {
  /** 回した角度と、手前に倒した角度（ラジアン）。倒していなければ真上。 */
  turn: number;
  tip: number;
}

/** いちばん手前の点までの近さ（板の一辺を 1 とした、目までの距離）。 */
const EYE = 2.9;
/** 遠近を付け終わる傾き。 */
export const FULL_TIP = 0.9;
export const MAX_TIP = 1.32;

/** 傾け具合（0 = 真上、1 = いつもの傾き）。 */
export const liftOf = (p: Pose): number => Math.min(1, p.tip / FULL_TIP);

/** 傾けて回す（単一プロット）。真上に戻すと、板はもとの正方形にちょうど重なる。 */
export function orbitView(s: Stage, pose: Pose): View {
  const { w, h } = s;
  const k = liftOf(pose);
  const near = k / EYE;
  const mix = (a: number, b: number) => a + (b - a) * k;
  const unit = mix(s.side, Math.min(h * 0.77, w * 0.64));
  const [cx, cy] = [mix(s.left + s.side / 2, w / 2), mix(s.top + s.side / 2, h * 0.5)];
  const [ct, st, cp, sp] = [Math.cos(pose.turn), Math.sin(pose.turn), Math.cos(pose.tip), Math.sin(pose.tip)];
  // 目から見た向き: X = 右、Y = 上、Z = 手前
  const X = [ct, -st, 0], Y = [st * cp, ct * cp, sp], Z = [-st * sp, -ct * sp, cp];
  const [ox, oy] = [(2 * cx) / w - 1, 1 - (2 * cy) / h];
  const m = new Float32Array(16);
  const put = (col: number, x: number, y: number, z: number, one: number) => {
    const ww = one - z * near;
    m.set([ox * ww + ((2 * unit) / w) * x, oy * ww + ((2 * unit) / h) * y, -0.5 * z, ww], col * 4);
  };
  for (let c = 0; c < 3; c += 1) put(c, X[c]!, Y[c]!, Z[c]!, 0);
  put(3, -(X[0]! + X[1]!) / 2, -(Y[0]! + Y[1]!) / 2, -(Z[0]! + Z[1]!) / 2, 1);
  return { w, h, m, unit };
}

/** 板の上の点 → 画面の px。 */
export function project({ m, w, h }: View, x: number, y: number, z = 0): [number, number] {
  const q = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
  const u = (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) / q;
  const v = (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) / q;
  return [((u + 1) * w) / 2, ((1 - v) * h) / 2];
}

/** 画面の px → その下の、高さ z の面（0 なら床）の点。面を真横から見ていれば null。 */
export function onFloor({ m, w, h }: View, px: number, py: number, z = 0): [number, number] | null {
  const [u, v] = [(2 * px) / w - 1, 1 - (2 * py) / h];
  const row = (k: number, t: number) => [
    m[k]! - t * m[3]!, m[4 + k]! - t * m[7]!, t * (m[15]! + z * m[11]!) - m[12 + k]! - z * m[8 + k]!,
  ] as const;
  const [a, b, c] = row(0, u);
  const [d, e, f] = row(1, v);
  const det = a * e - b * d;
  return Math.abs(det) < 1e-9 ? null : [(c * e - b * f) / det, (a * f - c * d) / det];
}

export function invert(a: Mat4): Mat4 {
  const s = [
    a[0]! * a[5]! - a[4]! * a[1]!, a[0]! * a[9]! - a[8]! * a[1]!, a[0]! * a[13]! - a[12]! * a[1]!,
    a[4]! * a[9]! - a[8]! * a[5]!, a[4]! * a[13]! - a[12]! * a[5]!, a[8]! * a[13]! - a[12]! * a[9]!,
  ] as const;
  const c = [
    a[2]! * a[7]! - a[6]! * a[3]!, a[2]! * a[11]! - a[10]! * a[3]!, a[2]! * a[15]! - a[14]! * a[3]!,
    a[6]! * a[11]! - a[10]! * a[7]!, a[6]! * a[15]! - a[14]! * a[7]!, a[10]! * a[15]! - a[14]! * a[11]!,
  ] as const;
  const d = 1 / (s[0] * c[5] - s[1] * c[4] + s[2] * c[3] + s[3] * c[2] - s[4] * c[1] + s[5] * c[0]);
  const b = new Float32Array(16);
  b[0] = (a[5]! * c[5] - a[9]! * c[4] + a[13]! * c[3]) * d;
  b[4] = (-a[4]! * c[5] + a[8]! * c[4] - a[12]! * c[3]) * d;
  b[8] = (a[7]! * s[5] - a[11]! * s[4] + a[15]! * s[3]) * d;
  b[12] = (-a[6]! * s[5] + a[10]! * s[4] - a[14]! * s[3]) * d;
  b[1] = (-a[1]! * c[5] + a[9]! * c[2] - a[13]! * c[1]) * d;
  b[5] = (a[0]! * c[5] - a[8]! * c[2] + a[12]! * c[1]) * d;
  b[9] = (-a[3]! * s[5] + a[11]! * s[2] - a[15]! * s[1]) * d;
  b[13] = (a[2]! * s[5] - a[10]! * s[2] + a[14]! * s[1]) * d;
  b[2] = (a[1]! * c[4] - a[5]! * c[2] + a[13]! * c[0]) * d;
  b[6] = (-a[0]! * c[4] + a[4]! * c[2] - a[12]! * c[0]) * d;
  b[10] = (a[3]! * s[4] - a[7]! * s[2] + a[15]! * s[0]) * d;
  b[14] = (-a[2]! * s[4] + a[6]! * s[2] - a[14]! * s[0]) * d;
  b[3] = (-a[1]! * c[3] + a[5]! * c[1] - a[9]! * c[0]) * d;
  b[7] = (a[0]! * c[3] - a[4]! * c[1] + a[8]! * c[0]) * d;
  b[11] = (-a[3]! * s[3] + a[7]! * s[1] - a[11]! * s[0]) * d;
  b[15] = (a[2]! * s[3] - a[6]! * s[1] + a[10]! * s[0]) * d;
  return b;
}

/** 光の来る向き（板の座標。長さ 1）。いつも、見る人の左の奥から差す。 */
export function sunFrom(x: number, y: number, z: number, turn = 0): [number, number, number] {
  const [c, s, r] = [Math.cos(turn), Math.sin(turn), Math.hypot(x, y, z)];
  return [(x * c + y * s) / r, (y * c - x * s) / r, z / r];
}
