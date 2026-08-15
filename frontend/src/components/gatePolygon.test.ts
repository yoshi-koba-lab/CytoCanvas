/**
 * 多角形の直線化（§4.5）。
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
  applyHandle,
  cornerIdx,
  geomToGate,
  handlesFor,
  makeAx,
  moveGeom,
  outlinePx,
  pxv,
  sanitizeCorners,
  straightenPolyPx,
  toGeom,
  vpx,
} from "./GateLayer.tsx";
import type { Ax, Geom, Px } from "./GateLayer.tsx";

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
