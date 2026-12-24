import { expect, test } from "vitest";
import { invert, liftOf, onFloor, orbitView, planView, project, sunFrom } from "./camera.ts";
import type { Stage } from "./camera.ts";

const S: Stage = { w: 700, h: 560, left: 62, top: 6, side: 500 };
const near = (a: readonly number[], b: readonly number[], digits = 2) =>
  a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, digits));

test("ワークシートでは、床の上の位置は動かず、高さの分だけ上に出る", () => {
  for (const lift of [0, 0.5, 0.76]) {
    const v = planView(S, lift);
    near(project(v, 0, 0), [62, 506]);
    near(project(v, 1, 1), [562, 6]);
    near(project(v, 0.25, 0.5), [187, 256]);
    near(project(v, 0.25, 0.5, 0.2), [187, 256 - 0.2 * lift * 500]);
  }
});

test("単一プロットは、真上に戻すと、もとの正方形に重なる", () => {
  const v = orbitView(S, { turn: 0, tip: 0 });
  near(project(v, 0, 0), [62, 506]);
  near(project(v, 1, 1), [562, 6]);
  near(project(v, 0.3, 0.7, 0.3), [212, 156]);
  expect(liftOf({ turn: 0, tip: 0 })).toBe(0);
});

test("傾けると、奥の辺は小さく、高いところは上に見える", () => {
  const v = orbitView(S, { turn: 0, tip: 0.9 });
  const [fl, fr, bl, br] = [project(v, 0, 0), project(v, 1, 0), project(v, 0, 1), project(v, 1, 1)];
  expect(fr[0] - fl[0]).toBeGreaterThan(br[0] - bl[0]);
  expect(fl[1]).toBeGreaterThan(bl[1]);
  expect(project(v, 0.5, 0.5, 0.3)[1]).toBeLessThan(project(v, 0.5, 0.5)[1]);
  // 右へ引くと、手前の辺が右へ回る
  expect(project(orbitView(S, { turn: 0.4, tip: 0.9 }), 0.5, 0)[0]).toBeGreaterThan(350);
});

test("奥行きは、手前と高いところほど近い", () => {
  const depth = (m: Float32Array, x: number, y: number, z: number) =>
    (m[2]! * x + m[6]! * y + m[10]! * z + m[14]!) / (m[3]! * x + m[7]! * y + m[11]! * z + m[15]!);
  for (const { m } of [planView(S, 0.7), orbitView(S, { turn: -0.5, tip: 0.9 }), orbitView(S, { turn: 2, tip: 1.32 })]) {
    expect(depth(m, 0.5, 0.5, 0.3)).toBeLessThan(depth(m, 0.5, 0.5, 0));
    for (const x of [0, 1]) for (const y of [0, 1]) for (const z of [-0.02, 0.33])
      expect(Math.abs(depth(m, x, y, z))).toBeLessThan(1);
  }
  const { m } = orbitView(S, { turn: 0, tip: 0.9 });
  expect(depth(m, 0.5, 0, 0)).toBeLessThan(depth(m, 0.5, 1, 0));
});

test("画面の点から、床の点に戻れる", () => {
  for (const v of [planView(S, 0.7), orbitView(S, { turn: -0.52, tip: 0.9 }), orbitView(S, { turn: 2.4, tip: 1.2 })]) {
    const [px, py] = project(v, 0.31, 0.82);
    near(onFloor(v, px, py)!, [0.31, 0.82], 4);
  }
});

test("逆行列と、光の向き", () => {
  const { m } = orbitView(S, { turn: -0.52, tip: 0.9 });
  const i = invert(m);
  for (let r = 0; r < 4; r += 1) for (let c = 0; c < 4; c += 1) {
    let v = 0;
    for (let k = 0; k < 4; k += 1) v += m[k * 4 + r]! * i[c * 4 + k]!;
    expect(v).toBeCloseTo(r === c ? 1 : 0, 4);
  }
  // 板を回しても、光は見る人の左の奥から
  const v = orbitView(S, { turn: 1.1, tip: 0.9 });
  const [x, y] = sunFrom(-0.7, 0.2, 0.76, 1.1);
  const [from, to] = [project(v, 0.5, 0.5), project(v, 0.5 + x * 0.2, 0.5 + y * 0.2)];
  expect(to[0]).toBeLessThan(from[0]);
  expect(Math.hypot(...sunFrom(-0.7, 0.2, 0.76, 1.1))).toBeCloseTo(1, 6);
});
