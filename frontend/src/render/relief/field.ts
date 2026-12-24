/**
 * 立体に描くもと: 場所ごとの高さと、細胞の粒の並び。サーバ（backend/core/relief.py）の応答から作る。
 *
 * 高さは2通りに読む。`outside` は、そこより密度の低いところにいる細胞の割合（10% の線はここが 0.1）。
 * `density` は、いちばん高いところを 1 とした密度。
 */
import { bytesToU16, bytesToU32, inflateBase64 } from "../decode.ts";

/** 描き方。 */
export type ReliefStyle = "contour" | "model" | "bead";

/** 線と層の境目（外側にいる細胞の割合）。 */
export const LEVELS = [0.02, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9] as const;

export interface Field {
  /** 1辺のマスの数。 */
  n: number;
  /** マスごとの [outside, density]。並びは絵と同じ（iy * n + ix）。 */
  data: Float32Array<ArrayBuffer>;
}

/** 同じマスにいる、同じ種類の細胞のまとまり。 */
export interface Clusters {
  /** マスの番号（ix * n + iy）。 */
  at: Uint32Array;
  kind: Uint8Array;
  count: Uint16Array;
}

/** 隣との差で送られてきた、密度の平方根（ix * n + iy）を戻す。 */
export function undelta(d: Uint16Array, n: number): Uint16Array {
  const out = Uint16Array.from(d);
  for (let i = 0; i < n; i += 1) {
    for (let k = i * n + 1, end = (i + 1) * n; k < end; k += 1) out[k] = out[k]! + out[k - 1]!;
  }
  for (let k = n; k < out.length; k += 1) out[k] = out[k]! + out[k - n]!;
  return out;
}

/** `share` は、密度の平方根を等分した段ごとの、それより低いところにいる細胞の割合。 */
export function fieldOf(root: Uint16Array, share: Uint16Array, n: number): Field {
  const data = new Float32Array(n * n * 2);
  const steps = share.length - 1;
  for (let ix = 0; ix < n; ix += 1) {
    for (let iy = 0; iy < n; iy += 1) {
      const r = root[ix * n + iy]! / 65535;
      const x = r * steps;
      const k = Math.min(steps - 1, Math.floor(x));
      const to = 2 * (iy * n + ix);
      data[to] = (share[k]! + (share[k + 1]! - share[k]!) * (x - k)) / 65535;
      data[to + 1] = r * r;
    }
  }
  return { n, data };
}

export async function decodeRelief(r: { density: string; share: string }, n: number): Promise<Field> {
  const [d, s] = await Promise.all([inflateBase64(r.density), inflateBase64(r.share)]);
  return fieldOf(undelta(bytesToU16(d), n), bytesToU16(s), n);
}

export async function decodeClusters(c: { at: string; kind: string; n: string }): Promise<Clusters> {
  const [a, kind, n] = await Promise.all([inflateBase64(c.at), inflateBase64(c.kind), inflateBase64(c.n)]);
  const at = bytesToU32(a);
  for (let i = 1; i < at.length; i += 1) at[i] = at[i]! + at[i - 1]!;
  return { at, kind, count: bytesToU16(n) };
}

// ---------------------------------------------------------------------------
// 高さ
// ---------------------------------------------------------------------------
/** 山の高さ（0〜1）。いちばん外の線から立ち上がり、密なところほど高い。 */
export function rise(outside: number): number {
  const x = Math.max((Math.sqrt(Math.max(outside, 0)) - 0.115) / 0.885, 0);
  return ((x * x) / (x + 0.035)) * 1.035;
}

/** 層の番号（0 = 板の上、11 = いちばん上）。 */
export function layerOf(outside: number): number {
  let k = 0;
  while (k < LEVELS.length && outside > LEVELS[k]!) k += 1;
  return k;
}

/** そのマスの高さ（0〜1）。shaders.ts の Z と同じ。 */
export function heightAt({ data }: Field, i: number, style: ReliefStyle): number {
  if (style === "bead") return data[2 * i + 1]! ** 0.82;
  const p = data[2 * i]!;
  return style === "model" ? layerOf(p) / LEVELS.length : rise(p);
}

/**
 * 板の上の辺を越えて見えない高さに縮める割合。`up` は、高さ 1 が一辺の何倍ぶん上に見えるか、
 * `room` は、板の上の辺の外に描ける幅（一辺を 1 とする）。
 */
export function fitHeight(f: Field, style: ReliefStyle, up: number, room = 0): number {
  const { n } = f;
  let k = 1;
  for (let iy = Math.floor(n * (1 - up)); iy < n; iy += 1) {
    let top = 0;
    for (let ix = 0; ix < n; ix += 1) top = Math.max(top, heightAt(f, iy * n + ix, style));
    if (top > 0.02) k = Math.min(k, (1 + room - (iy + 0.5) / n) / (top * up));
  }
  return Math.max(0.2, k);
}

// ---------------------------------------------------------------------------
// 点と粒
// ---------------------------------------------------------------------------
/** GPU に渡す点の並び。位置は 0〜65535 で板の一辺。 */
export interface Points {
  at: Uint16Array<ArrayBuffer>;
  /** 点ごとの種類（色）。1色なら無い。 */
  kind: Uint8Array<ArrayBuffer> | null;
  n: number;
}

/** 0〜1 の、並びから決まる散らし。いつ描いても同じところに来る。 */
function scatter(i: number): number {
  let h = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32;
}

/** いちばん外の線の外にいる細胞（1マス1点）。 */
export function strays(counts: ArrayLike<number>, { n, data }: Field): Points {
  const at: number[] = [];
  for (let i = 0; i < counts.length; i += 1) {
    if (!counts[i]) continue;
    const iy = i % n, ix = (i - iy) / n;
    if (data[2 * (iy * n + ix)]! >= LEVELS[0]) continue;
    at.push(((ix + scatter(2 * i)) / n) * 65535, ((iy + scatter(2 * i + 1)) / n) * 65535);
  }
  return { at: Uint16Array.from(at), kind: null, n: at.length / 2 };
}

/**
 * 1細胞に1粒。マスの中で散らす。`most` を超えるときは、描く粒だけを均等に間引く
 * （割合や高さは、もとの全部の細胞で決まっている）。
 */
export function beads({ at, kind, count }: Clusters, n: number, most: number): Points {
  let all = 0;
  for (let i = 0; i < count.length; i += 1) all += count[i]!;
  const size = Math.min(all, most);
  const out = { at: new Uint16Array(2 * size), kind: new Uint8Array(size), n: size };
  let k = 0;
  for (let i = 0, seen = 0; i < at.length; i += 1) {
    const iy = at[i]! % n, ix = (at[i]! - iy) / n;
    for (let j = 0; j < count[i]!; j += 1, seen += 1) {
      if (Math.floor((seen * size) / all) < k) continue;
      out.at[2 * k] = ((ix + scatter(2 * seen)) / n) * 65535;
      out.at[2 * k + 1] = ((iy + scatter(2 * seen + 1)) / n) * 65535;
      out.kind[k] = kind[i]!;
      k += 1;
    }
  }
  return out;
}

/** 粒の大きさの倍率。細胞が少ないほど大きくして、まばらな図でも山に見えるようにする。 */
export const beadScale = (n: number): number => Math.min(2, Math.max(1, (12_000 / Math.max(n, 1)) ** 0.2));
