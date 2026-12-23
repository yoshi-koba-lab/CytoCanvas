/** ヒストグラムの山の形。ならし方・高さの揃え方・段の並べ方を、画面と書き出しで共有する。 */
import type { HistScale } from "../lib/extras.ts";

interface Shape {
  /** 1つのマスに積み上がった分を除いた件数と、それをならしたもの。 */
  body: Float64Array;
  smooth: Float64Array;
  /** 積み上がった分。 */
  piled: Float64Array;
  n: number;
}

const peakOf = (v: ArrayLike<number>) => {
  let top = 0;
  for (let i = 0; i < v.length; i++) top = Math.max(top, v[i]!);
  return top;
};

/** 幅 h（ビン）のガウスでならす。両端は折り返すので、合計は変わらない。 */
function blur(c: ArrayLike<number>, h: number): Float64Array {
  const n = c.length;
  const kernel = [1];
  for (let j = 1; j <= Math.min(n, Math.ceil(4 * h)); j++) kernel.push(Math.exp((-j * j) / (2 * h * h)));
  const total = 2 * kernel.reduce((a, b) => a + b) - 1;
  const at = (i: number) => c[i < 0 ? -i - 1 : i >= n ? 2 * n - 1 - i : i]!;
  return Float64Array.from({ length: n }, (_, i) => {
    let v = c[i]!;
    for (let j = 1; j < kernel.length; j++) v += kernel[j]! * (at(i - j) + at(i + j));
    return v / total;
  });
}

/** これより少なければ、ならさない（数個の細胞が、ありもしない山に見える）。 */
const FEW = 20;

/** ならす幅の候補（256 ビンのとき）: 0.5 から 16 まで。 */
const WIDTHS = Array.from({ length: 16 }, (_, k) => 0.5 * 2 ** (k / 3));

/**
 * ならす。幅はデータから決める（最小二乗の交差確認）。細胞が多く山が鋭いほど狭くなるので、
 * DNA 量のような細い山を太らせない。
 */
export function smoothHist(counts: ArrayLike<number>): Float64Array {
  let n = 0;
  for (let i = 0; i < counts.length; i++) n += counts[i]!;
  if (n < FEW) return Float64Array.from(counts);
  let best: { score: number; v: Float64Array } | null = null;
  for (const w of WIDTHS) {
    const h = (w * counts.length) / 256;
    const v = blur(counts, h);
    // 自分自身の分（核の中央の高さ）を除いて、隣から言い当てられるか
    const own = 1 / Array.from({ length: 2 * Math.ceil(4 * h) + 1 }, (_, j) =>
      Math.exp(-((j - Math.ceil(4 * h)) ** 2) / (2 * h * h))).reduce((a, b) => a + b);
    let fit = 0, hit = 0;
    for (let i = 0; i < v.length; i++) {
      fit += v[i]! * v[i]!;
      hit += counts[i]! * (v[i]! - own);
    }
    const score = fit / (n * n) - (2 * hit) / (n * (n - 1));
    if (!best || score < best.score) best = { score, v };
  }
  return best!.v;
}

const shapes = new WeakMap<object, Shape>();

/**
 * 軸の外の細胞は端のマスに、0 以下の値は対数軸の下限に、1マスに積み上がる。
 * まわりよりずっと高いマスは、山とは分けておく。混ぜてならすと山に見え、高さの基準にすると本物の山がつぶれる。
 */
function shapeOf(counts: readonly number[]): Shape {
  const hit = shapes.get(counts);
  if (hit) return hit;
  const body = Float64Array.from(counts);
  const piled = new Float64Array(counts.length);
  if (counts.length >= 16) {
    counts.forEach((c, i) => {
      const around = [-3, -2, -1, 1, 2, 3].map((d) => counts[i + d]).filter((v) => v !== undefined);
      const near = around.reduce((a, b) => a + b, 0) / around.length;
      if (c <= 4 * near + 8) return;
      body[i] = near;
      piled[i] = c - near;
    });
  }
  const made = { body, smooth: smoothHist(body), piled, n: counts.reduce((a, b) => a + b, 0) };
  shapes.set(counts, made);
  return made;
}

export interface HistCurve {
  color: string;
  /** 0..1 の位置（y は下から）。 */
  pts: [number, number][];
  /** 塗りの下端。段に分けたときだけ 0 より上。 */
  floor: number;
}

export interface HistPicture {
  curves: HistCurve[];
  /** 縦軸の上端の値。 */
  top: number;
  /** 土台に当てはめた集団（ならさない）と、その合計。 */
  parts: Pick<HistCurve, "pts" | "floor">[];
  sum: HistCurve["pts"];
}

export interface HistLook {
  smooth: boolean;
  scale: HistScale;
  /** 上から順に、1つずつの段に分ける。 */
  stack: boolean;
}

/** `parts` は、はじめのもの（土台）に当てはめた集団ごとの、マスの件数。 */
export function histPicture(
  series: readonly { counts: readonly number[]; color: string }[], look: HistLook,
  parts: readonly (readonly number[])[] = [],
): HistPicture {
  const made = series.map((s) => {
    const { body, smooth, piled, n } = shapeOf(s.counts);
    const v = look.smooth ? smooth : body;
    const peak = peakOf(v) || peakOf(piled);
    const unit = !peak ? 1 : look.scale === "max" ? 100 / peak : look.scale === "area" ? 100 / n : 1;
    return { color: s.color, v, piled, unit, peak: peak * unit };
  });
  const sum = parts.length ? parts[0]!.map((_, i) => parts.reduce((a, p) => a + p[i]!, 0)) : [];
  const own = made[0]?.unit ?? 1;
  const top = 1.05 * Math.max(0, peakOf(sum) * own, ...made.map((m) => m.peak)) || 1;
  const lane = look.stack ? 1 / Math.max(1, made.length) : 1;
  const tall = look.stack ? 0.84 * lane : lane; // 段の上には、名前の場所を空ける
  const floorOf = (k: number) => (look.stack ? 1 - (k + 1) * lane : 0);
  const line = (v: readonly number[]) =>
    v.map((n, i): [number, number] => [(i + 0.5) / v.length, floorOf(0) + (tall * n * own) / top]);
  return {
    top,
    parts: parts.map((p) => ({ pts: line(p), floor: floorOf(0) })),
    sum: line(sum),
    curves: made.map(({ color, v, piled, unit }, k) => {
      const floor = floorOf(k);
      const last = v.length - 1;
      const y = (i: number) => floor + tall * Math.min(1, ((v[i]! + piled[i]!) * unit) / top);
      const pts: [number, number][] = [];
      for (let i = 0; i <= last; i++) {
        if (!look.smooth) pts.push([i / v.length, y(i)], [(i + 1) / v.length, y(i)]);
        else {
          if (i === 0) pts.push([0, y(0)]);
          pts.push([(i + 0.5) / v.length, y(i)]);
          if (i === last) pts.push([1, y(last)]);
        }
      }
      return { color, floor, pts };
    }),
  };
}
