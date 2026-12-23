/**
 * 多角形の直線化。
 *
 * 見るのは3つだけ:
 *   1. **画面で直線に見えるか** — 保存された頂点を結んだ「実際に数える境界」が
 *      引いた直線から何 px 離れるか（許容 STRAIGHT_FLAT_PX = 0.5px）。
 *   2. **頂点が無駄に増えていないか** — リニア軸では角そのまま、非線形でも上限内。
 *   3. **既存の多角形を壊していないか** — `corners` の無いゲートは
 *      頂点もハンドルも編集の効き方も今までどおり。
 */
import { describe, expect, it } from "vitest";
import type { DisplaySpec, Gate } from "../api/types.ts";
import {
  cornerIdx,
  crossRepeats,
  geomToGate,
  makeAx,
  outlinePx,
  pxv,
  rangeParts,
  sanitizeCorners,
  straightenPolyPx,
  strokesOf,
  toGeom,
  vpx,
} from "./gateShape.ts";
import {
  applyHandle,
  handlesFor,
  hitGate,
  hitHandle,
  hitInside,
  moveGeom,
  openAtBorder,
  quadrantSide,
} from "./gateDrag.ts";
import type { Ax, Drawable, Geom, Px } from "./gateShape.ts";

// ---------------------------------------------------------------------------
// 実データに合わせた軸（All.fcs / $PnR=262144）
// ---------------------------------------------------------------------------
const W = 420;
const H = 420;

const LINEAR: DisplaySpec = { type: "linear", T: 262144 };
const LOG: DisplaySpec = { type: "log", T: 262144, M: 4.5 };
const BIEXP: DisplaySpec = { type: "logicle", T: 262144, W: 1.0, M: 4.5, A: 0 };
const ASINH: DisplaySpec = { type: "asinh", T: 262144, cofactor: 500 };

const axisPair = (
  xs: DisplaySpec,
  ys: DisplaySpec,
  xr: [number, number] = [0, 1],
  yr: [number, number] = [0, 1],
): [Ax, Ax] => [makeAx(xs, xr, W, false), makeAx(ys, yr, H, true)];

/** 画面上の五角形（角）。 */
const PENTAGON: Px[] = [
  { x: 60, y: 340 },
  { x: 200, y: 60 },
  { x: 380, y: 150 },
  { x: 340, y: 380 },
  { x: 120, y: 400 },
];

/** 点と線分の距離（px）。 */
function distToSeg(p: Px, a: Px, b: Px): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * ★これが本題の測り方。
 * 「画面に実際に描かれる輪郭 = サーバが数える境界」の各点が、
 * ユーザがクリックした角どうしを結ぶ **直線** から何 px 離れているか。
 */
function maxDeviationPx(corners: Px[], ax: Ax, ay: Ax): number {
  const geom = straightenPolyPx(corners, ax, ay);
  const outline = outlinePx(geom, ax, ay);
  if (!outline) throw new Error("outline なし");
  let worst = 0;
  for (const p of outline) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    // いちばん近い辺（角 i -> 角 i+1）までの距離
    let best = Infinity;
    for (let i = 0; i < corners.length; i += 1) {
      const d = distToSeg(p, corners[i], corners[(i + 1) % corners.length]);
      if (d < best) best = d;
    }
    if (best > worst) worst = best;
  }
  return worst;
}

/** 直線化しないで角だけ保存した場合（＝これまでの挙動）の逸脱。 */
function legacyDeviationPx(corners: Px[], ax: Ax, ay: Ax): number {
  const pts = corners.map(
    (p) => [pxv(ax, p.x), pxv(ay, p.y)] as [number, number],
  );
  const outline = outlinePx({ k: "poly", pts, corners: null }, ax, ay);
  if (!outline) throw new Error("outline なし");
  let worst = 0;
  for (const p of outline) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    let best = Infinity;
    for (let i = 0; i < corners.length; i += 1) {
      const d = distToSeg(p, corners[i], corners[(i + 1) % corners.length]);
      if (d < best) best = d;
    }
    if (best > worst) worst = best;
  }
  return worst;
}

const CASES: [string, DisplaySpec, DisplaySpec][] = [
  ["linear × linear", LINEAR, LINEAR],
  ["log × log", LOG, LOG],
  ["log × linear", LOG, LINEAR],
  ["biexp × biexp", BIEXP, BIEXP],
  ["asinh × log", ASINH, LOG],
];

// ---------------------------------------------------------------------------
describe("多角形は画面上の直線になる", () => {
  for (const [name, xs, ys] of CASES) {
    it(`${name}: 辺の逸脱が 0.5px 以下`, () => {
      const [ax, ay] = axisPair(xs, ys);
      expect(maxDeviationPx(PENTAGON, ax, ay)).toBeLessThanOrEqual(0.5);
    });
  }

  it("非線形軸では、直線化しないと画面上で大きく曲がる（＝直したのはこれ）", () => {
    const [ax, ay] = axisPair(LOG, LOG);
    // 直線化前は数十 px 曲がる。直線化後は 0.5px 以下。
    expect(legacyDeviationPx(PENTAGON, ax, ay)).toBeGreaterThan(5);
    expect(maxDeviationPx(PENTAGON, ax, ay)).toBeLessThanOrEqual(0.5);
  });

  it("細長い辺・軸をまたぐ辺でも直線", () => {
    const [ax, ay] = axisPair(BIEXP, BIEXP);
    const tri: Px[] = [
      { x: 2, y: 418 }, // 軸下端（負値・線形化領域）
      { x: 415, y: 5 }, // 軸上端（対数領域）
      { x: 8, y: 12 },
    ];
    expect(maxDeviationPx(tri, ax, ay)).toBeLessThanOrEqual(0.5);
  });
});

describe("頂点は無駄に増やさない", () => {
  it("リニア軸は角そのまま（補間点を1つも足さない）", () => {
    const [ax, ay] = axisPair(LINEAR, LINEAR);
    const g = straightenPolyPx(PENTAGON, ax, ay);
    if (g.k !== "poly") throw new Error("poly でない");
    expect(g.pts.length).toBe(PENTAGON.length);
    expect(g.corners).toEqual([0, 1, 2, 3, 4]);
  });

  it("非線形軸でも上限（320点）を超えない", () => {
    for (const [, xs, ys] of CASES) {
      const [ax, ay] = axisPair(xs, ys);
      const g = straightenPolyPx(PENTAGON, ax, ay);
      if (g.k !== "poly") throw new Error("poly でない");
      expect(g.pts.length).toBeLessThanOrEqual(320);
    }
  });

  it("角が多くても上限を超えない（20角形）", () => {
    const [ax, ay] = axisPair(LOG, BIEXP);
    const many: Px[] = Array.from({ length: 20 }, (_, i) => {
      const t = (2 * Math.PI * i) / 20;
      return { x: 210 + 190 * Math.cos(t), y: 210 + 190 * Math.sin(t) };
    });
    const g = straightenPolyPx(many, ax, ay);
    if (g.k !== "poly") throw new Error("poly でない");
    expect(g.pts.length).toBeLessThanOrEqual(320);
    expect(g.corners?.length).toBe(20);
  });

  it("角の位置は元のクリック位置と一致する（往復誤差 0.01px 未満）", () => {
    const [ax, ay] = axisPair(BIEXP, LOG);
    const g = straightenPolyPx(PENTAGON, ax, ay);
    if (g.k !== "poly") throw new Error("poly でない");
    const idx = cornerIdx(g);
    idx.forEach((vi, j) => {
      expect(Math.abs(vpx(ax, g.pts[vi][0]) - PENTAGON[j].x)).toBeLessThan(0.01);
      expect(Math.abs(vpx(ay, g.pts[vi][1]) - PENTAGON[j].y)).toBeLessThan(0.01);
    });
  });
});

describe("ハンドルは角にだけ出る", () => {
  it("直線化済み: ハンドル数 = 角 × 2（角 + 中点）", () => {
    const [ax, ay] = axisPair(LOG, LOG);
    const g = straightenPolyPx(PENTAGON, ax, ay);
    const hs = handlesFor(g, ax, ay);
    expect(hs.filter((h) => !h.mid).length).toBe(5);
    expect(hs.filter((h) => h.mid).length).toBe(5);
    if (g.k !== "poly") throw new Error("poly でない");
    expect(g.pts.length).toBeGreaterThan(5); // 補間点はあるがハンドルは出ない
  });

  it("中点ハンドルは画面上の中点に出る", () => {
    const [ax, ay] = axisPair(LOG, LOG);
    const g = straightenPolyPx(PENTAGON, ax, ay);
    const m0 = handlesFor(g, ax, ay).find((h) => h.id === "m0");
    expect(m0).toBeTruthy();
    expect(Math.abs(m0!.x - (PENTAGON[0].x + PENTAGON[1].x) / 2)).toBeLessThan(0.02);
    expect(Math.abs(m0!.y - (PENTAGON[0].y + PENTAGON[1].y) / 2)).toBeLessThan(0.02);
  });
});

describe("角を動かすと辺が引き直される", () => {
  it("v ハンドルのドラッグ後も直線（逸脱 0.5px 以下）", () => {
    const [ax, ay] = axisPair(LOG, BIEXP);
    const g = straightenPolyPx(PENTAGON, ax, ay);
    const moved = applyHandle(g, "v1", { x: 260, y: 30 }, ax, ay);
    if (moved.k !== "poly") throw new Error("poly でない");
    const next = PENTAGON.map((p, i) => (i === 1 ? { x: 260, y: 30 } : p));
    const outline = outlinePx(moved, ax, ay)!;
    let worst = 0;
    for (const p of outline) {
      let best = Infinity;
      for (let i = 0; i < next.length; i += 1) {
        const d = distToSeg(p, next[i], next[(i + 1) % next.length]);
        if (d < best) best = d;
      }
      if (best > worst) worst = best;
    }
    expect(worst).toBeLessThanOrEqual(0.5);
    expect(moved.corners?.length).toBe(5);
  });

  it("m ハンドルで角が1つ増える", () => {
    const [ax, ay] = axisPair(LOG, LOG);
    const g = straightenPolyPx(PENTAGON, ax, ay);
    const added = applyHandle(g, "m0", { x: 130, y: 200 }, ax, ay);
    if (added.k !== "poly") throw new Error("poly でない");
    expect(added.corners?.length).toBe(6);
    // 挿入した角は掴んだ画素にいる（＝掴んだ瞬間に飛ばない）
    const vi = added.corners![1];
    expect(Math.abs(vpx(ax, added.pts[vi][0]) - 130)).toBeLessThan(0.01);
    expect(Math.abs(vpx(ay, added.pts[vi][1]) - 200)).toBeLessThan(0.01);
  });

  it("平行移動しても直線のまま", () => {
    const [ax, ay] = axisPair(LOG, LOG);
    const g = straightenPolyPx(PENTAGON, ax, ay);
    const moved = moveGeom(g, 25, -40, ax, ay);
    if (moved.k !== "poly") throw new Error("poly でない");
    const next = PENTAGON.map((p) => ({ x: p.x + 25, y: p.y - 40 }));
    const outline = outlinePx(moved, ax, ay)!;
    let worst = 0;
    for (const p of outline) {
      let best = Infinity;
      for (let i = 0; i < next.length; i += 1) {
        const d = distToSeg(p, next[i], next[(i + 1) % next.length]);
        if (d < best) best = d;
      }
      if (best > worst) worst = best;
    }
    expect(worst).toBeLessThanOrEqual(0.5);
  });
});

// ---------------------------------------------------------------------------
describe("既存の多角形（corners なし）は壊さない", () => {
  const legacy: Gate = {
    id: "g1",
    parent: null,
    name: "P1",
    type: "polygon",
    channels: ["FSC-A", "SSC-A"],
    vertices: [
      [30000, 20000],
      [180000, 40000],
      [160000, 190000],
      [50000, 150000],
    ],
    space: "analysis",
  };

  it("読み込むと corners = null（＝旧形式のまま）", () => {
    const d = toGeom(legacy, "FSC-A", "SSC-A", false);
    expect(d).toBeTruthy();
    if (d!.geom.k !== "poly") throw new Error("poly でない");
    expect(d!.geom.corners).toBeNull();
    expect(d!.geom.pts.length).toBe(4);
  });

  it("全頂点にハンドルが出る（今までどおり）", () => {
    const [ax, ay] = axisPair(LINEAR, LINEAR);
    const d = toGeom(legacy, "FSC-A", "SSC-A", false)!;
    const hs = handlesFor(d.geom, ax, ay);
    expect(hs.filter((h) => !h.mid).length).toBe(4);
    expect(hs.filter((h) => h.mid).length).toBe(4);
  });

  it("頂点を動かしても頂点数は増えない・corners は生えない", () => {
    const [ax, ay] = axisPair(LOG, LOG);
    const d = toGeom(legacy, "FSC-A", "SSC-A", false)!;
    const moved = applyHandle(d.geom, "v2", { x: 300, y: 120 }, ax, ay);
    if (moved.k !== "poly") throw new Error("poly でない");
    expect(moved.pts.length).toBe(4);
    expect(moved.corners).toBeNull();
    expect(geomToGate(legacy, moved)).not.toHaveProperty("corners");
  });

  it("旧形式の中点ハンドルは analysis space の中点のまま", () => {
    const [ax, ay] = axisPair(LOG, LOG);
    const d = toGeom(legacy, "FSC-A", "SSC-A", false)!;
    const m0 = handlesFor(d.geom, ax, ay).find((h) => h.id === "m0")!;
    expect(m0.x).toBeCloseTo(vpx(ax, (30000 + 180000) / 2), 6);
    expect(m0.y).toBeCloseTo(vpx(ay, (20000 + 40000) / 2), 6);
  });

  it("辺は曲がったまま描く（＝数える領域を勝手に変えない）", () => {
    const [ax, ay] = axisPair(LOG, LOG);
    const d = toGeom(legacy, "FSC-A", "SSC-A", false)!;
    const outline = outlinePx(d.geom, ax, ay)!;
    // 頂点だけを結んだ直線から離れている点がある = 曲がっている
    const cpx = d.geom.k === "poly"
      ? d.geom.pts.map((p) => ({ x: vpx(ax, p[0]), y: vpx(ay, p[1]) }))
      : [];
    let worst = 0;
    for (const p of outline) {
      let best = Infinity;
      for (let i = 0; i < cpx.length; i += 1) {
        const dd = distToSeg(p, cpx[i], cpx[(i + 1) % cpx.length]);
        if (dd < best) best = dd;
      }
      if (best > worst) worst = best;
    }
    expect(worst).toBeGreaterThan(1);
  });

  it("旧形式の輪郭は頂点を1つも動かさない（analysis space の値が保たれる）", () => {
    const d = toGeom(legacy, "FSC-A", "SSC-A", false)!;
    if (d.geom.k !== "poly") throw new Error("poly でない");
    expect(d.geom.pts).toEqual(legacy.vertices);
  });
});

describe("corners の検算", () => {
  it("壊れていたら旧形式として扱う", () => {
    expect(sanitizeCorners(undefined, 10)).toBeNull();
    expect(sanitizeCorners([0, 1], 10)).toBeNull(); // 3点未満
    expect(sanitizeCorners([0, 5, 3], 10)).toBeNull(); // 昇順でない
    expect(sanitizeCorners([0, 3, 3, 7], 10)).toBeNull(); // 重複
    expect(sanitizeCorners([0, 3, 10], 10)).toBeNull(); // 範囲外
    expect(sanitizeCorners([0, 1.5, 7], 10)).toBeNull(); // 整数でない
    expect(sanitizeCorners([0, 3, 7], 10)).toEqual([0, 3, 7]);
  });

  it("保存 -> 読み直しで角が保たれる", () => {
    const [ax, ay] = axisPair(LOG, LOG);
    const g = straightenPolyPx(PENTAGON, ax, ay);
    const base: Gate = {
      id: "g9",
      parent: null,
      name: "P9",
      type: "polygon",
      channels: ["FSC-A", "SSC-A"],
      space: "analysis",
    };
    const saved = geomToGate(base, g);
    const back = toGeom(saved, "FSC-A", "SSC-A", false)!;
    expect(back.geom).toEqual(g);
  });

  it("軸を入れ替えて描いても角の対応は崩れない", () => {
    const [ax, ay] = axisPair(LOG, LOG);
    const g = straightenPolyPx(PENTAGON, ax, ay);
    const base: Gate = {
      id: "g9",
      parent: null,
      name: "P9",
      type: "polygon",
      channels: ["FSC-A", "SSC-A"],
      space: "analysis",
    };
    const saved = geomToGate(base, g);
    // X/Y を逆に並べたプロットで開く（描画のみ・編集不可）
    const back = toGeom(saved, "SSC-A", "FSC-A", false)!;
    expect(back.swapped).toBe(true);
    expect(back.editable).toBe(false);
    if (back.geom.k !== "poly" || g.k !== "poly") throw new Error("poly でない");
    expect(back.geom.corners).toEqual(g.corners);
    expect(back.geom.pts[0]).toEqual([g.pts[0][1], g.pts[0][0]]);
  });
});

// ---------------------------------------------------------------------------
describe("表示変換を切り替えると曲がる（領域はデータ空間に固定されている）", () => {
  it("log で直線に引いた多角形は、linear に切り替えると曲がって見える", () => {
    const [axLog, ayLog] = axisPair(LOG, LOG);
    const g = straightenPolyPx(PENTAGON, axLog, ayLog);
    // log では直線
    expect(maxDeviationPx(PENTAGON, axLog, ayLog)).toBeLessThanOrEqual(0.5);
    // 同じ頂点を linear で描くと、角の位置も辺の形も変わる
    const [axLin, ayLin] = axisPair(LINEAR, LINEAR);
    const outline = outlinePx(g, axLin, ayLin)!;
    if (g.k !== "poly") throw new Error("poly でない");
    const cpx = cornerIdx(g).map((i) => ({
      x: vpx(axLin, g.pts[i][0]),
      y: vpx(ayLin, g.pts[i][1]),
    }));
    let worst = 0;
    for (const p of outline) {
      let best = Infinity;
      for (let i = 0; i < cpx.length; i += 1) {
        const d = distToSeg(p, cpx[i], cpx[(i + 1) % cpx.length]);
        if (d < best) best = d;
      }
      if (best > worst) worst = best;
    }
    // ★仕様。README「表示変換を切り替えると曲がって見える」に対応する回帰テスト。
    expect(worst).toBeGreaterThan(1);
  });

  it("同じ変換のままの拡大・縮小（レンジ変更）では直線のまま", () => {
    const [ax, ay] = axisPair(LOG, LOG);
    const g = straightenPolyPx(PENTAGON, ax, ay);
    // display space のレンジだけ変える（＝アフィン）ので画面直線は保たれる
    const ax2 = makeAx(LOG, [0.15, 0.9], W, false);
    const ay2 = makeAx(LOG, [0.15, 0.9], H, true);
    if (g.k !== "poly") throw new Error("poly でない");
    const cpx = cornerIdx(g).map((i) => ({
      x: vpx(ax2, g.pts[i][0]),
      y: vpx(ay2, g.pts[i][1]),
    }));
    const outline = outlinePx(g, ax2, ay2)!;
    let worst = 0;
    for (const p of outline) {
      let best = Infinity;
      for (let i = 0; i < cpx.length; i += 1) {
        const d = distToSeg(p, cpx[i], cpx[(i + 1) % cpx.length]);
        if (d < best) best = d;
      }
      if (best > worst) worst = best;
    }
    expect(worst).toBeLessThanOrEqual(1.0);
  });
});

// ---------------------------------------------------------------------------
describe("実測（README 用の数値）", () => {
  it("軸の組み合わせごとの 逸脱px / 頂点数 を出す", () => {
    const rows: string[] = [];
    for (const [name, xs, ys] of CASES) {
      const [ax, ay] = axisPair(xs, ys);
      const g = straightenPolyPx(PENTAGON, ax, ay) as Extract<Geom, { k: "poly" }>;
      const dev = maxDeviationPx(PENTAGON, ax, ay);
      const legacy = legacyDeviationPx(PENTAGON, ax, ay);
      const drawn = outlinePx(g, ax, ay)!.length;
      rows.push(
        `${name.padEnd(16)} 逸脱=${dev.toFixed(3)}px (直線化前 ${legacy.toFixed(1)}px)` +
          ` 頂点=${g.pts.length} 描画点=${drawn}`,
      );
      expect(dev).toBeLessThanOrEqual(0.5);
    }
    // eslint-disable-next-line no-console
    console.log("\n" + rows.join("\n") + "\n");
  });
});

// ---------------------------------------------------------------------------
// どのゲートを掴んだか
// ---------------------------------------------------------------------------
describe("押したところのゲート", () => {
  const one: DisplaySpec = { type: "linear", T: 1 };
  const [ax, ay] = axisPair(one, one);
  const shape = (id: string, geom: Geom): Drawable =>
    ({ gate: { id, name: id } as Gate, geom, swapped: false, editable: true });
  const rect = (x0: number, x1: number, y0: number, y1: number): Geom => ({ k: "rect", x0, x1, y0, y1 });
  /** 値（0–1）で決めた点。 */
  const p = (x: number, y: number): Px => ({ x: x * W, y: (1 - y) * H });
  const big = shape("big", rect(0.1, 0.9, 0.1, 0.9));
  const small = shape("small", rect(0.4, 0.6, 0.4, 0.6));
  const shapes = [big, small];
  const hit = (q: Px, sel: string | null = null) => hitGate(shapes, q, ax, ay, sel)?.gate.id ?? null;

  it("線の近くだけを掴む。中は、選んであるときだけ", () => {
    expect(hit(p(0.1, 0.5))).toBe("big");
    expect(hit(p(0.25, 0.25))).toBeNull();
    expect(hit(p(0.25, 0.25), "big")).toBe("big");
    expect(hit(p(0.05, 0.05), "big")).toBeNull();
  });

  it("選んだゲートの中でも、別のゲートの線は掴める", () => {
    expect(hit(p(0.4, 0.5), "big")).toBe("small");
  });

  it("ダブルクリックは、いちばん内側のゲート", () => {
    const inside = (q: Px) => hitInside(shapes, q, ax, ay)?.gate.id ?? null;
    expect(inside(p(0.5, 0.5))).toBe("small");
    expect(inside(p(0.2, 0.5))).toBe("big");
    expect(inside(p(0.02, 0.5))).toBeNull();
  });

  it("四分割は、中心と線を掴む。中はどの組か", () => {
    const quads = ["Q1", "Q2", "Q3", "Q4"].map((q) => shape(q, { k: "quad", xs: 0.3, ys: 0.6, q }));
    expect(hitGate(quads, p(0.3, 0.1), ax, ay, null)).not.toBeNull();
    expect(hitGate(quads, p(0.8, 0.1), ax, ay, "Q4")).toBeNull();
    const inside = (q: Px) => hitInside(quads, q, ax, ay)?.gate.id;
    expect([p(0.1, 0.9), p(0.9, 0.9), p(0.1, 0.1), p(0.9, 0.1)].map(inside)).toEqual(["Q1", "Q2", "Q3", "Q4"]);
    expect(quadrantSide("q1")).toEqual({ left: true, up: true });
  });

  it("つまみは、近いほうの頂点。離れていれば無し", () => {
    const g = rect(0.4, 0.6, 0.4, 0.6);
    const handles = handlesFor(g, ax, ay);
    for (const h of handles) expect(hitHandle(g, { x: h.x + 2, y: h.y - 2 }, ax, ay)).toBe(h.id);
    expect(hitHandle(g, p(0.5, 0.5), ax, ay)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 枠まで引いたゲート
// ---------------------------------------------------------------------------
describe("枠まで引いた側は、その外の細胞も含む", () => {
  const [ax, ay] = axisPair(LOG, LINEAR);
  const at = (x: number, y: number): Px => ({ x: x * W, y: (1 - y) * H });
  const box = (a: Px, b: Px): Geom =>
    openAtBorder({ k: "rect", x0: pxv(ax, a.x), x1: pxv(ax, b.x), y0: pxv(ay, a.y), y1: pxv(ay, b.y) }, ax, ay);
  const openOf = (g: Geom) => ("open" in g ? (g.open ?? []) : []);
  const asGate = (g: Geom, type: string) =>
    geomToGate({ id: "g", type, channels: ["X", "Y"] } as unknown as Gate, g);

  it("届いた側だけが開く。引く向きは関係ない", () => {
    expect(openOf(box(at(0.2, 0.2), at(0.8, 0.8)))).toEqual([]);
    expect(openOf(box(at(0, 0.2), at(0.8, 0.8)))).toEqual(["x-"]);
    expect(openOf(box(at(0.8, 1), at(0.004, 0.2)))).toEqual(["x-", "y+"]);
    expect(openOf(openAtBorder({ k: "rangeX", lo: pxv(ax, W), hi: 100 }, ax, ay))).toEqual(["x+"]);
  });

  it("保存して読み直しても同じ。縦横を入れ替えて見ても、同じ側", () => {
    const saved = asGate(box(at(0, 0.2), at(0.8, 1)), "rect");
    expect(saved.open).toEqual(["x-", "y+"]);
    expect(openOf(toGeom(saved, "X", "Y", false)!.geom)).toEqual(["x-", "y+"]);
    expect(openOf(toGeom(saved, "Y", "X", false)!.geom)).toEqual(["y-", "x+"]);
    expect(asGate(box(at(0.2, 0.2), at(0.8, 0.8)), "rect").open).toBeUndefined();
  });

  it("つまみで中へ動かすと閉じる。ほかの側は、触っていなければ開いたまま", () => {
    const g = box(at(0, 0), at(0.8, 0.8));
    const pulled = openAtBorder(applyHandle(g, "ex0", at(0.3, 0.4), ax, ay), ax, ay);
    expect(openOf(pulled)).toEqual(["y-"]);
    const taller = openAtBorder(applyHandle(g, "ey1", at(0.3, 0.9), ax, ay), ax, ay);
    expect(openOf(taller)).toEqual(["x-", "y-"]);
    // 枠の外まで引っ張ったら、枠まで
    const out = openAtBorder(applyHandle(g, "ex1", at(1.4, 0.4), ax, ay), ax, ay);
    expect([...openOf(out)].sort()).toEqual(["x+", "x-", "y-"]);
  });

  it("対数の軸では、下の枠から出ても開いている（0 以下は枠に並ぶので）", () => {
    const g = box(at(0.1, 0.2), at(0.5, 0.8));
    expect(openOf(openAtBorder(moveGeom(g, -0.2 * W, 0, ax, ay), ax, ay))).toEqual(["x-"]);
    expect(openOf(openAtBorder(moveGeom(g, 0, 0.4 * H, ax, ay), ax, ay))).toEqual([]); // リニアの軸
  });

  it("多角形: 枠の上の辺が、外へ開く。その辺を動かせば閉じる", () => {
    const ring = [at(0, 0.2), at(0.6, 0.2), at(0.6, 0.7), at(0, 0.7)];
    const g = openAtBorder(straightenPolyPx(ring, ax, ay), ax, ay);
    expect(openOf(g)).toEqual(["x-"]);
    const saved = asGate(g, "polygon");
    const again = toGeom(saved, "X", "Y", false)!.geom;
    expect(openOf(applyHandle(again, "v1", at(0.7, 0.2), ax, ay))).toEqual(["x-"]);
    const both = applyHandle(applyHandle(again, "v0", at(0.2, 0.2), ax, ay), "v3", at(0.2, 0.7), ax, ay);
    expect(openOf(openAtBorder(both, ax, ay))).toEqual([]);
  });

  it("引いたときより広い範囲を見ているときは、枠まで延ばして描く", () => {
    const [wide] = axisPair(LINEAR, LINEAR, [-0.5, 1.5]);
    const [, tall] = axisPair(LINEAR, LINEAR);
    const T = LINEAR.T!;
    const pts: [number, number][] = [[0, 0.2 * T], [0.6 * T, 0.2 * T], [0.6 * T, 0.7 * T], [0, 0.7 * T]];
    const left = (g: Geom) => Math.min(...outlinePx(g, wide!, tall!)!.map((q) => q.x));
    for (const turn of [0, 1, 2, 3]) {
      const ring = [...pts.slice(turn), ...pts.slice(0, turn)];
      const poly: Geom = { k: "poly", pts: ring, corners: [0, 1, 2, 3] };
      expect(left(poly)).toBeCloseTo(W / 4);
      const line = outlinePx({ ...poly, open: ["x-"] }, wide!, tall!)!;
      expect(Math.min(...line.map((q) => q.x))).toBe(0);
      // 上下の辺は動かない
      expect(new Set(line.map((q) => Math.round(q.y)))).toEqual(new Set([Math.round(0.8 * H), Math.round(0.3 * H)]));
    }
    const rect: Geom = { k: "rect", x0: 0, x1: 0.6 * T, y0: 0.2 * T, y1: 0.7 * T };
    expect(left({ ...rect, open: ["x-"] })).toBe(0);
    // 角が1つ届いているだけなら、延ばす辺は無い
    const tip: Geom = { k: "poly", pts: [[0, 0.5 * T], [0.6 * T, 0.2 * T], [0.6 * T, 0.7 * T]], corners: null };
    expect(left({ ...tip, open: ["x-"] })).toBeCloseTo(W / 4);
  });
});

// ---------------------------------------------------------------------------
// 途中を除いた区間
// ---------------------------------------------------------------------------
describe("rangeParts", () => {
  const one: DisplaySpec = { type: "linear", T: 1 };
  const [ax, ay] = axisPair(one, one);
  const near = (parts: [number, number][], len: number, want: [number, number][]) =>
    expect(parts.map(([u, v]) => [u / len, v / len])).toEqual(want.map((p) => p.map((v) => expect.closeTo(v))));

  it("残りを、左から順に", () => {
    near(rangeParts({ k: "rangeX", lo: 0.1, hi: 0.9 }, ax, ay), W, [[0.1, 0.9]]);
    near(rangeParts({ k: "rangeX", lo: 0.1, hi: 0.9, holes: [[0.6, 0.7], [0.2, 0.3]] }, ax, ay), W,
      [[0.1, 0.2], [0.3, 0.6], [0.7, 0.9]]);
    near(rangeParts({ k: "rangeX", lo: 0.1, hi: 0.9, open: ["x-", "x+"], holes: [[0.2, 0.3]] }, ax, ay), W,
      [[0, 0.2], [0.3, 1]]);
  });

  it("重なる穴、端にかかる穴、外の穴、全部を除く穴", () => {
    const at = (...holes: [number, number][]) => rangeParts({ k: "rangeX", lo: 0.1, hi: 0.9, holes }, ax, ay);
    near(at([0.2, 0.5], [0.4, 0.6]), W, [[0.1, 0.2], [0.6, 0.9]]);
    near(at([0.0, 0.2], [0.8, 1.0]), W, [[0.2, 0.8]]);
    near(at([0.0, 0.05], [0.95, 1.0]), W, [[0.1, 0.9]]);
    expect(at([0, 1])).toEqual([]);
  });

  it("縦の軸では、上から", () => {
    near(rangeParts({ k: "rangeY", lo: 0.1, hi: 0.9, holes: [[0.2, 0.3]] }, ax, ay), H, [[0.1, 0.7], [0.8, 0.9]]);
  });

  it("端を動かしても、除くところは動かない", () => {
    const g: Geom = { k: "rangeX", lo: 0.1, hi: 0.9, holes: [[0.4, 0.5]] };
    const moved = moveGeom(g, 0.05 * W, 0, ax, ay) as Extract<Geom, { lo: number }>;
    near(rangeParts(moved, ax, ay), W, [[0.15, 0.4], [0.5, 0.95]]);
    const saved = geomToGate({ id: "g", type: "range", channels: ["X"], holes: [[0.4, 0.5]] } as unknown as Gate, moved);
    expect(saved.holes).toEqual([[0.4, 0.5]]);
  });
});

// ---------------------------------------------------------------------------
// 図に引く線
// ---------------------------------------------------------------------------
describe("strokesOf", () => {
  const one: DisplaySpec = { type: "linear", T: 1 };
  const [ax, ay] = axisPair(one, one);
  const inBox = (q: Px) => q.x >= -1e-9 && q.x <= W + 1e-9 && q.y >= -1e-9 && q.y <= H + 1e-9;
  const poly = (...pts: [number, number][]): Geom => ({ k: "poly", pts, corners: null });

  it("収まっていれば、閉じた線が1本", () => {
    const out = strokesOf(poly([0.2, 0.2], [0.8, 0.2], [0.5, 0.8]), ax, ay);
    expect(out).toHaveLength(1);
    expect(out[0]!.closed).toBe(true);
  });

  it("★はみ出したところは切る。見えている辺の向きは変わらない", () => {
    // 右の頂点は、軸のずっと外
    const out = strokesOf(poly([0.5, 0.2], [2.5, 0.4], [0.5, 0.8]), ax, ay);
    expect(out).toHaveLength(1);
    expect(out[0]!.closed).toBe(false);
    expect(out[0]!.pts.every(inBox)).toBe(true);
    const ends = [out[0]!.pts[0]!, out[0]!.pts.at(-1)!].sort((a, b) => a.y - b.y);
    expect(ends.map((q) => q.x)).toEqual([W, W]);
    // x = 1 のとき y は 0.7（上の辺）と 0.25（下の辺）
    expect(ends[0]!.y).toBeCloseTo((1 - 0.7) * H);
    expect(ends[1]!.y).toBeCloseTo((1 - 0.25) * H);
  });

  it("プロットを囲んでいるゲートと、まったく外のゲートは、線が無い", () => {
    expect(strokesOf(poly([-1, -1], [3, -1], [3, 3], [-1, 3]), ax, ay)).toEqual([]);
    expect(strokesOf(poly([2, 2], [3, 2], [3, 3]), ax, ay)).toEqual([]);
  });

  it("区間と四分割は、端から端まで。軸の外の線は出さない", () => {
    const xs = (g: Geom) => strokesOf(g, ax, ay).map((s) => s.pts.map((q) => [Math.round(q.x), Math.round(q.y)]));
    expect(xs({ k: "rangeX", lo: 0.25, hi: Infinity })).toEqual([[[W / 4, 0], [W / 4, H]]]);
    expect(xs({ k: "rangeX", lo: -3, hi: 0.5 })).toEqual([[[W / 2, 0], [W / 2, H]]]);
    expect(xs({ k: "rangeX", lo: 0.25, hi: 0.5, open: ["x+"] })).toEqual([[[W / 4, 0], [W / 4, H]]]);
    expect(xs({ k: "quad", xs: 0.5, ys: 0.25, q: "Q1" })).toEqual([[[W / 2, 0], [W / 2, H]], [[0, H * 0.75], [W, H * 0.75]]]);
  });

  it("途中を除いた区間は、除いたところの両端にも線がある", () => {
    const xs = (g: Geom) => strokesOf(g, ax, ay).map((s) => s.pts[0]!.x / W);
    const cut = { k: "rangeX", lo: 0.1, hi: 0.9, holes: [[0.4, 0.5]] } as Geom;
    expect(xs(cut)).toEqual([0.1, 0.4, 0.5, 0.9].map((v) => expect.closeTo(v)));
    expect(xs({ ...cut, open: ["x-", "x+"] } as Geom)).toEqual([0.4, 0.5].map((v) => expect.closeTo(v)));
    // 端をまたぐ穴は、その端を内側へ寄せる。まったく外の穴は、関係ない
    expect(xs({ k: "rangeX", lo: 0.2, hi: 0.9, holes: [[0.1, 0.3], [0.95, 0.97]] }))
      .toEqual([0.3, 0.9].map((v) => expect.closeTo(v)));
  });

  it("四分割の十字は、組で1回だけ。組の印が無ければ、それぞれが引く", () => {
    const quad = (id: string, group?: string): Drawable => ({
      gate: { id, name: id, type: "quadrant", quadrant_group: group } as unknown as Gate,
      geom: { k: "quad", xs: 0, ys: 0, q: "Q1" }, swapped: false, editable: true,
    });
    const repeats = (...d: Drawable[]) => [...crossRepeats(d)];
    expect(repeats(quad("q1", "g"), quad("q2", "g"), quad("r1", "h"), quad("q3", "g"))).toEqual(["q2", "q3"]);
    expect(repeats(quad("a"), quad("b"))).toEqual([]);
  });
});
