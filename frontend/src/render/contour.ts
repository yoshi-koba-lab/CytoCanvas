/**
 * 輪郭線。線の内側に入る細胞の割合が 10% ずつ増えるように引く（FlowJo の equal probability）。
 * 密度に等間隔で引くと、最も濃い集団のまわりに線が全部集まってしまう。
 */
import { smoothGrid } from "./compPreview.ts";

export interface Contours {
  lines: ContourLine[];
  /** いちばん外の線より外にある、細胞のいるマスの番号。 */
  outside: number[];
}

/** `counts` は [ix * bins + iy]（iy は下から上）。 */
export function eventContours(counts: ArrayLike<number>, bins: number): Contours {
  let n = 0;
  for (let i = 0; i < counts.length; i++) n += counts[i]!;
  if (!n) return { lines: [], outside: [] };

  // ぼかしの幅は細胞の数で決める（Scott の規則。集団の広がりを軸の 12% と見る）
  const sigma = Math.min(bins / 16, Math.max(1, 0.12 * n ** (-1 / 6) * bins));
  const density = smoothGrid(counts, bins, sigma);

  // 薄いマスから足していき、外に残る細胞が 10%・20%…90% になるところの濃さ
  const levels: number[] = [];
  let left = 0;
  for (const v of density.slice().sort()) {
    left += v;
    while (levels.length < 9 && left >= ((levels.length + 1) / 10) * n) levels.push(v);
  }
  const outside: number[] = [];
  for (let i = 0; i < counts.length; i++) if (counts[i]! > 0 && density[i]! < levels[0]!) outside.push(i);
  return { lines: [...new Set(levels)].flatMap((v) => contourLines(density, bins, v)), outside };
}

/** 線が通る辺の対（1マスの4つの角のうち、レベル以上の角の組み合わせで決まる）。 */
const BOTTOM = 0, RIGHT = 1, TOP = 2, LEFT = 3;
const PAIRS: readonly (readonly number[])[] = [
  [], [LEFT, BOTTOM], [BOTTOM, RIGHT], [LEFT, RIGHT],
  [RIGHT, TOP], [LEFT, BOTTOM, RIGHT, TOP], [BOTTOM, TOP], [LEFT, TOP],
  [LEFT, TOP], [BOTTOM, TOP], [LEFT, TOP, BOTTOM, RIGHT], [RIGHT, TOP],
  [LEFT, RIGHT], [BOTTOM, RIGHT], [LEFT, BOTTOM], [],
];

/** 折れ線1本。座標は 0..1（x は左→右、y は**上→下**）。 */
export interface ContourLine {
  pts: [number, number][];
  closed: boolean;
}

/** 1つの高さの線（marching squares）。線分をつないで、1本ずつの折れ線にして返す。 */
export function contourLines(field: ArrayLike<number>, bins: number, level: number): ContourLine[] {
  const n = bins * bins * 2;
  // 辺の番号: 横の辺 (ix,iy)-(ix+1,iy) = 2i、縦の辺 (ix,iy)-(ix,iy+1) = 2i+1。
  // 1つの辺を通る線は高々2本（両側のマスから1本ずつ）なので、隣を2つ覚えれば足りる
  const near = new Int32Array(n * 2).fill(-1);
  const at = new Float32Array(n);
  const seen: number[] = [];
  const cross = (a: number, b: number) => (a === b ? 0.5 : (level - a) / (b - a));
  const link = (a: number, b: number) => {
    if (near[2 * a]! < 0) {
      near[2 * a] = b;
      seen.push(a);
    } else near[2 * a + 1] = b;
  };

  for (let ix = 0; ix < bins - 1; ix++) {
    for (let iy = 0; iy < bins - 1; iy++) {
      const i = ix * bins + iy;
      const v00 = field[i]!, v10 = field[i + bins]!, v11 = field[i + bins + 1]!, v01 = field[i + 1]!;
      const code =
        (v00 >= level ? 1 : 0) | (v10 >= level ? 2 : 0) |
        (v11 >= level ? 4 : 0) | (v01 >= level ? 8 : 0);
      if (code === 0 || code === 15) continue;
      const edges = [2 * i, 2 * (i + bins) + 1, 2 * (i + 1), 2 * i + 1];
      at[edges[BOTTOM]!] = cross(v00, v10);
      at[edges[RIGHT]!] = cross(v10, v11);
      at[edges[TOP]!] = cross(v01, v11);
      at[edges[LEFT]!] = cross(v00, v01);
      const p = PAIRS[code]!;
      for (let k = 0; k < p.length; k += 2) {
        const a = edges[p[k]!]!, b = edges[p[k + 1]!]!;
        link(a, b);
        link(b, a);
      }
    }
  }

  const point = (e: number): [number, number] => {
    const i = e >> 1;
    const ix = Math.floor(i / bins), iy = i % bins;
    const [x, y] = e & 1 ? [ix, iy + at[e]!] : [ix + at[e]!, iy];
    return [(x + 0.5) / bins, 1 - (y + 0.5) / bins]; // ビンの中心
  };

  const out: ContourLine[] = [];
  const done = new Uint8Array(n);
  const walk = (start: number, closed: boolean) => {
    const pts: [number, number][] = [];
    let prev = -1;
    let e = start;
    while (e >= 0 && !done[e]) {
      done[e] = 1;
      pts.push(point(e));
      const next = near[2 * e] === prev ? near[2 * e + 1]! : near[2 * e]!;
      prev = e;
      e = next;
    }
    if (pts.length > 1) out.push({ pts, closed });
  };
  for (const e of seen) if (near[2 * e + 1]! < 0) walk(e, false); // 端のある線を先に
  for (const e of seen) walk(e, true);
  return out;
}
