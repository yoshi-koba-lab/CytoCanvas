import { expect, test } from "vitest";
import {
  LEVELS, beadScale, beads, decodeClusters, decodeRelief, fieldOf, fitHeight, heightAt, layerOf, rise, strays, undelta,
} from "./field.ts";

/** サーバと同じ base64(zlib)。 */
async function pack(a: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer> | Uint8Array<ArrayBuffer>): Promise<string> {
  const z = new Blob([a]).stream().pipeThrough(new CompressionStream("deflate"));
  return btoa(String.fromCharCode(...new Uint8Array(await new Response(z).arrayBuffer())));
}

/** サーバと同じ、隣との差。 */
function delta(root: Uint16Array, n: number): Uint16Array<ArrayBuffer> {
  const out = Uint16Array.from(root);
  for (let ix = n - 1; ix > 0; ix -= 1) for (let iy = 0; iy < n; iy += 1) out[ix * n + iy]! -= root[(ix - 1) * n + iy]!;
  const half = Uint16Array.from(out);
  for (let ix = 0; ix < n; ix += 1) for (let iy = n - 1; iy > 0; iy -= 1) out[ix * n + iy] = half[ix * n + iy]! - half[ix * n + iy - 1]!;
  return out;
}

const N = 4;
/** 密度の平方根。いちばん高いのは (ix 2, iy 1)。 */
const ROOT = Uint16Array.of(0, 0, 0, 0, 0, 9000, 0, 0, 20000, 65535, 30000, 0, 0, 40000, 0, 0);
const SHARE = Uint16Array.from({ length: 1025 }, (_, k) => Math.round((k / 1024) * 65535));

test("差で送られてきた高さが、元に戻る", async () => {
  expect(undelta(delta(ROOT, N), N)).toEqual(ROOT);
  const f = await decodeRelief({ density: await pack(delta(ROOT, N)), share: await pack(SHARE) }, N);
  expect(f).toEqual(fieldOf(ROOT, SHARE, N));
  // 絵の並び（iy * n + ix）で、[外側の割合, 密度]
  expect([...f.data.slice(2 * (1 * N + 2), 2 * (1 * N + 2) + 2)]).toEqual([1, 1]);
  expect(f.data[2 * (2 * N + 2)]).toBeCloseTo(30000 / 65535, 4);
  expect(f.data[2 * (2 * N + 2) + 1]).toBeCloseTo((30000 / 65535) ** 2, 5);
});

test("高さは、いちばん外の線から立ち上がる", () => {
  expect(rise(0)).toBe(0);
  expect(rise(LEVELS[0])).toBeLessThan(0.02);
  expect(rise(1)).toBeCloseTo(1, 6);
  for (let i = 1; i <= 100; i += 1) expect(rise(i / 100)).toBeGreaterThanOrEqual(rise((i - 1) / 100));
  expect([0, 0.02, 0.021, 0.5, 0.95].map(layerOf)).toEqual([0, 0, 1, 6, 11]);
  const f = fieldOf(ROOT, SHARE, N);
  for (const style of ["contour", "model", "bead"] as const) expect(heightAt(f, 1 * N + 2, style)).toBeCloseTo(1, 6);
});

test("板の上の辺の近くに高い山があれば、はみ出さない高さに縮める", () => {
  const flat = new Uint16Array(64 * 64), high = new Uint16Array(64 * 64);
  flat[32 * 64 + 20] = high[32 * 64 + 57] = 65535;
  const share = Uint16Array.from(SHARE);
  expect(fitHeight(fieldOf(flat, share, 64), "bead", 0.23)).toBe(1);
  const k = fitHeight(fieldOf(high, share, 64), "bead", 0.23);
  expect(57.5 / 64 + k * 0.23).toBeCloseTo(1, 6);
  expect(fitHeight(fieldOf(high, share, 64), "bead", 0.23, 0.05)).toBeGreaterThan(k);
});

test("1細胞に1粒。多すぎるときは、描く数だけを均等に減らす", async () => {
  const at = Uint32Array.of(5, 5, 9, 14), step = Uint32Array.of(5, 0, 4, 5);
  const c = await decodeClusters({
    at: await pack(step), kind: await pack(Uint8Array.of(0, 2, 1, 1)), n: await pack(Uint16Array.of(3, 1, 200, 96)),
  });
  expect(c.at).toEqual(at);
  const all = beads(c, N, 1000);
  expect(all.n).toBe(300);
  expect([0, 1, 2].map((k) => all.kind!.filter((v) => v === k).length)).toEqual([3, 296, 1]);
  // 粒は、自分のマスの中にいる
  const cell = (i: number) => Math.floor((all.at[2 * i]! / 65536) * N) * N + Math.floor((all.at[2 * i + 1]! / 65536) * N);
  expect([0, 3, 10, 299].map(cell)).toEqual([5, 5, 9, 14]);
  const some = beads(c, N, 30);
  expect(some.n).toBe(30);
  expect(some.kind!.filter((v) => v === 1).length).toBeGreaterThanOrEqual(29);
  expect(beads(c, N, 1000)).toEqual(all);
  expect(beads({ at: new Uint32Array(0), kind: new Uint8Array(0), count: new Uint16Array(0) }, N, 10).n).toBe(0);
});

test("外れた細胞だけを点にする", () => {
  const f = fieldOf(ROOT, SHARE, N);
  const counts = new Uint16Array(16);
  counts[0] = 2; // だれもいないはずの隅
  counts[2 * N + 1] = 9; // 頂上
  const p = strays(counts, f);
  expect(p.n).toBe(1);
  expect(p.at[0]! / 65535).toBeLessThan(1 / N);
});

test("粒は、細胞が少ないほど大きい", () => {
  expect(beadScale(1_000_000)).toBe(1);
  expect(beadScale(12_000)).toBe(1);
  expect(beadScale(1200)).toBeGreaterThan(1.5);
  expect(beadScale(0)).toBe(2);
});
