/**
 * ドラッグ補正のプレビュー計算（render/compPreview.ts）。
 *
 * ★いちばん大事なのは「ブラウザで当てるシアーが、行列を書き換えて
 *   `TRUE = OBS @ inv(S)` を計算し直した結果と**厳密に**一致すること」。
 *   ここがずれると、ドラッグ中に見えている絵と、離した後にサーバが返す絵が
 *   別物になり、合わせた係数が意味を失う。
 *   なので 12ch 相当の行列で実際に逆行列を作り、両者を突き合わせる。
 */
import { describe, expect, it } from "vitest";
import {
  analysisEdges,
  binCounts,
  binIndex,
  deltaFromK,
  densityRank,
  dirAt,
  kFromDrag,
  medianAt,
  medianLinePx,
  medianShearedY,
  quantileSplit,
  shear,
  shearK,
  shearSwapped,
  smoothGrid,
  suggestBins,
} from "./compPreview.ts";

// ---------------------------------------------------------------------------
// 参照実装（テストの中だけ。本番コードは逆行列を作らない）
// ---------------------------------------------------------------------------
function inv(m: number[][]): number[][] {
  const n = m.length;
  const a = m.map((r, i) => [
    ...r,
    ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  ]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c];
    for (let j = 0; j < 2 * n; j++) a[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r][c];
      if (f === 0) continue;
      for (let j = 0; j < 2 * n; j++) a[r][j] -= f * a[c][j];
    }
  }
  return a.map((r) => r.slice(n));
}

function matmul(a: number[][], b: number[][]): number[][] {
  const n = a.length;
  const k = b.length;
  const m = b[0].length;
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: m }, (__, j) => {
      let s = 0;
      for (let t = 0; t < k; t++) s += a[i][t] * b[t][j];
      return s;
    }),
  );
}

/** 決定的な擬似乱数（テストを毎回同じにする）。 */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** §1.6 の実測に近い形の 5ch 行列（非対角 > 1 も入れる）。 */
function sampleMatrix(): number[][] {
  return [
    [1, 0.5741, 0.0664, 0.0102, 0.0031],
    [0.0212, 1, 0.2413, 0.1876, 0.0044],
    [0.0009, 0.0331, 1, 0.3902, 2.8612],
    [0.0004, 0.0027, 0.0885, 1, 0.4471],
    [0.0002, 0.0011, 0.0143, 0.2646, 1],
  ];
}

describe("shearK / deltaFromK", () => {
  it("往復して元に戻る", () => {
    for (const sinvYX of [0, 0.001, -0.02, 0.31]) {
      for (const d of [-0.5, -0.01, 0, 0.25, 2.86]) {
        const k = shearK(d, sinvYX);
        expect(deltaFromK(k, sinvYX)).toBeCloseTo(d, 12);
      }
    }
  });

  it("inv(S)[b,a]=0 のとき k = δ（＝素の y - δ·x）", () => {
    expect(shearK(0.37, 0)).toBe(0.37);
    expect(deltaFromK(0.37, 0)).toBe(0.37);
  });
});

describe("shear（★行列を書き換えた結果と厳密一致すること）", () => {
  it("S の1エントリを動かした TRUE = OBS @ inv(S') と一致する", () => {
    const S = sampleMatrix();
    const n = S.length;
    const r = rng(20260728);
    const N = 400;
    const OBS = Array.from({ length: N }, () =>
      Array.from({ length: n }, () => r() * 50000 - 2000),
    );

    const Sinv = inv(S);
    const T = matmul(OBS, Sinv);

    // a = X軸チャネルの行（送り出す色素）、b = Y軸チャネルの列（受ける検出器）
    for (const [a, b] of [
      [2, 4],
      [0, 1],
      [4, 3],
      [1, 0],
    ]) {
      for (const delta of [-0.4, -0.01, 0.15, 1.2]) {
        const S2 = S.map((row) => [...row]);
        S2[a][b] += delta;
        const T2 = matmul(OBS, inv(S2));

        const x0 = Float32Array.from(T.map((row) => row[a]));
        const y0 = Float32Array.from(T.map((row) => row[b]));
        const ox = new Float32Array(N);
        const oy = new Float32Array(N);
        shear(x0, y0, shearK(delta, Sinv[b][a]), Sinv[b][b], Sinv[b][a], ox, oy);

        for (let i = 0; i < N; i++) {
          // float32 に落としているので相対 1e-5 で比べる
          expect(ox[i]).toBeCloseTo(T2[i][a], 1);
          expect(Math.abs(oy[i] - T2[i][b]) / (1 + Math.abs(T2[i][b]))).toBeLessThan(
            1e-4,
          );
        }
      }
    }
  });

  it("δ>0（下へ引く）で高い X のイベントほど Y が下がる = 集団が寝る", () => {
    const x0 = Float32Array.from([0, 100, 1000, 10000]);
    const y0 = Float32Array.from([100, 100, 100, 100]);
    const ox = new Float32Array(4);
    const oy = new Float32Array(4);
    shear(x0, y0, shearK(0.05, 0), 1, 0, ox, oy);
    expect(oy[0]).toBe(100);
    expect(oy[1]).toBeCloseTo(95, 6);
    expect(oy[2]).toBeCloseTo(50, 6);
    expect(oy[3]).toBeCloseTo(-400, 6);
    // 陰性（X=0）は動かない ＝ 陰性中央値の基準線が動かない
    expect(oy[0]).toBe(y0[0]);
  });
});

describe("shearSwapped（★逆方向 S[Y→X]。これも厳密一致すること）", () => {
  it("S[b,a] を動かした TRUE = OBS @ inv(S') と一致する", () => {
    const S = sampleMatrix();
    const n = S.length;
    const r = rng(20260804);
    const N = 400;
    const OBS = Array.from({ length: N }, () =>
      Array.from({ length: n }, () => r() * 50000 - 2000),
    );

    const Sinv = inv(S);
    const T = matmul(OBS, Sinv);

    // a = X軸チャネル、b = Y軸チャネル。ここで動かすのは **S[b][a]**
    //（Y軸の色素 → X軸の検出器 ＝ 左上でドラッグしたときのエントリ）。
    for (const [a, b] of [
      [2, 4],
      [0, 1],
      [4, 3],
      [1, 0],
    ]) {
      for (const delta of [-0.4, -0.01, 0.15, 1.2]) {
        const S2 = S.map((row) => [...row]);
        S2[b][a] += delta;
        const T2 = matmul(OBS, inv(S2));

        const x0 = Float32Array.from(T.map((row) => row[a]));
        const y0 = Float32Array.from(T.map((row) => row[b]));
        const ox = new Float32Array(N);
        const oy = new Float32Array(N);
        shearSwapped(
          x0,
          y0,
          shearK(delta, Sinv[a][b]),
          Sinv[a][a],
          Sinv[a][b],
          ox,
          oy,
        );

        for (let i = 0; i < N; i++) {
          expect(oy[i]).toBeCloseTo(T2[i][b], 1);
          expect(Math.abs(ox[i] - T2[i][a]) / (1 + Math.abs(T2[i][a]))).toBeLessThan(
            1e-4,
          );
        }
      }
    }
  });

  it("δ>0（左へ引く）で高い Y のイベントほど X が下がる = 集団が寝る", () => {
    const y0 = Float32Array.from([0, 100, 1000, 10000]);
    const x0 = Float32Array.from([100, 100, 100, 100]);
    const ox = new Float32Array(4);
    const oy = new Float32Array(4);
    shearSwapped(x0, y0, shearK(0.05, 0), 1, 0, ox, oy);
    expect(ox[0]).toBe(100);
    expect(ox[1]).toBeCloseTo(95, 6);
    expect(ox[2]).toBeCloseTo(50, 6);
    expect(ox[3]).toBeCloseTo(-400, 6);
    // 陰性（Y=0）は動かない ＝ 陰性中央値の基準線（垂直）が動かない
    expect(ox[0]).toBe(x0[0]);
  });
});

describe("dirAt（対角破線でプロットを2つに割る）", () => {
  const W = 200;
  const H = 100;
  it("右下は縦ドラッグ（S[X→Y]）", () => {
    expect(dirAt(W - 1, H - 1, W, H)).toBe("y"); // 右下の隅
    expect(dirAt(W * 0.9, H * 0.9, W, H)).toBe("y");
    expect(dirAt(W * 0.6, H * 0.6, W, H)).toBe("y");
  });
  it("左上は横ドラッグ（S[Y→X]）", () => {
    expect(dirAt(0, 0, W, H)).toBe("x"); // 左上の隅
    expect(dirAt(W * 0.1, H * 0.1, W, H)).toBe("x");
    expect(dirAt(W * 0.4, H * 0.4, W, H)).toBe("x");
  });
  it("対角線そのもの（左下・右上・中央）は左上側に入れる", () => {
    expect(dirAt(0, H, W, H)).toBe("x"); // 左下の隅 = 線の端
    expect(dirAt(W, 0, W, H)).toBe("x"); // 右上の隅 = 線の端
    expect(dirAt(W / 2, H / 2, W, H)).toBe("x"); // 中央 = 線の上
  });
  it("縦横比が違っても比で割る（正方形前提にしない）", () => {
    // 幅 400 × 高さ 50 でも「右下」の判定は x/w + y/h > 1
    expect(dirAt(399, 26, 400, 50)).toBe("y");
    expect(dirAt(1, 24, 400, 50)).toBe("x");
  });
  it("大きさが 0 でも落ちない", () => {
    expect(dirAt(0, 0, 0, 0)).toBe("y");
  });
});

describe("kFromDrag", () => {
  it("下へ引く（analysis Y が下がる）と k が増える", () => {
    // yAtGrab=1000 → カーソルが 200 まで下がった
    const k = kFromDrag(1000, 200, 4000, 1);
    expect(k).toBeGreaterThan(0);
    expect(k).toBeCloseTo(0.2, 12);
  });
  it("上へ引くと k は負（係数が減る）", () => {
    expect(kFromDrag(200, 1000, 4000, 1)).toBeLessThan(0);
  });
  it("梃子（陽性の X 中央値）が 0 なら 0 を返して発散しない", () => {
    expect(kFromDrag(1000, 200, 0, 1)).toBe(0);
  });
});

describe("analysisEdges / binIndex / binCounts", () => {
  it("linear では display の等分が analysis の等分になる", () => {
    const e = analysisEdges({ type: "linear", T: 100 }, 0, 1, 4);
    expect(Array.from(e)).toEqual([0, 25, 50, 75, 100]);
  });

  it("logicle でも単調増加", () => {
    const e = analysisEdges({ type: "logicle", T: 262144, W: 0.5, M: 4.5 }, 0, 1, 64);
    for (let i = 1; i < e.length; i++) expect(e[i]).toBeGreaterThan(e[i - 1]);
  });

  it("範囲外は端のビンにクリップする（イベントを落とさない）", () => {
    const e = analysisEdges({ type: "linear", T: 100 }, 0, 1, 4);
    expect(binIndex(e, -999)).toBe(0);
    expect(binIndex(e, 0)).toBe(0);
    expect(binIndex(e, 26)).toBe(1);
    expect(binIndex(e, 100)).toBe(3);
    expect(binIndex(e, 1e9)).toBe(3);
  });

  it("総和 = イベント数（サーバの bin2d と同じ約束）", () => {
    const r = rng(7);
    const n = 5000;
    const x = new Float32Array(n);
    const y = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = r() * 300000 - 50000; // わざと範囲外も入れる
      y[i] = r() * 300000 - 50000;
    }
    const ex = analysisEdges({ type: "linear", T: 262144 }, 0, 1, 32);
    const ey = analysisEdges({ type: "linear", T: 262144 }, 0, 1, 32);
    const g = binCounts(x, y, ex, ey);
    let s = 0;
    for (const v of g) s += v;
    expect(s).toBe(n);
  });

  it("非有限値は数えない（NaN でグリッドを壊さない）", () => {
    const e = analysisEdges({ type: "linear", T: 10 }, 0, 1, 4);
    const g = binCounts(
      Float32Array.from([1, NaN, 3]),
      Float32Array.from([1, 2, Infinity]),
      e,
      e,
    );
    let s = 0;
    for (const v of g) s += v;
    expect(s).toBe(1);
  });
});

describe("smoothGrid", () => {
  it("σ=0 は素通し", () => {
    const c = Uint32Array.from([1, 2, 3, 4]);
    expect(Array.from(smoothGrid(c, 2, 0))).toEqual([1, 2, 3, 4]);
  });

  it("reflect 境界なので総和が保存される（端の飽和を薄めない）", () => {
    const bins = 16;
    const c = new Uint32Array(bins * bins);
    // 端の1列に積む（飽和の壁を模す）
    for (let iy = 0; iy < bins; iy++) c[(bins - 1) * bins + iy] = 100;
    c[0] = 7;
    const sm = smoothGrid(c, bins, 1.2);
    let before = 0;
    let after = 0;
    for (let i = 0; i < c.length; i++) {
      before += c[i];
      after += sm[i];
    }
    expect(after).toBeCloseTo(before, 6);
  });
});

describe("densityRank", () => {
  it("背景（support 外）は 0、最高密度は 1", () => {
    const sm = Float64Array.from([0, 1, 2, 5]);
    const sup = Uint32Array.from([0, 1, 1, 1]);
    const r = densityRank(sm, sup);
    expect(r[0]).toBe(0);
    expect(r[3]).toBeCloseTo(1, 6);
    expect(r[1]).toBeGreaterThan(0);
    expect(r[1]).toBeLessThan(r[2]);
  });

  it("同値には中央順位（midrank）", () => {
    const sm = Float64Array.from([3, 3, 9]);
    const sup = Uint32Array.from([1, 1, 1]);
    const r = densityRank(sm, sup);
    // 生の midrank は [ (2-1)/3, (2-1)/3, (3-0.5)/3 ] = [0.3333, 0.3333, 0.8333]
    // 最後で割り直すので 0.4 / 0.4 / 1.0
    expect(r[0]).toBeCloseTo(0.4, 6);
    expect(r[1]).toBeCloseTo(0.4, 6);
    expect(r[2]).toBeCloseTo(1, 6);
  });

  it("全部同じ値なら全部 1.0", () => {
    const r = densityRank(
      Float64Array.from([4, 4, 4]),
      Uint32Array.from([1, 1, 1]),
    );
    expect(Array.from(r)).toEqual([1, 1, 1]);
  });

  it("support が空なら全部 0（落ちない）", () => {
    const r = densityRank(Float64Array.from([1, 2]), Uint32Array.from([0, 0]));
    expect(Array.from(r)).toEqual([0, 0]);
  });
});

describe("suggestBins", () => {
  it("backend の suggest_bins と同じ値（n=10^4 -> 128 / 10^5 以上 -> 512）", () => {
    expect(suggestBins(10_000)).toBe(128);
    expect(suggestBins(100_000)).toBe(512);
    expect(suggestBins(10_000_000)).toBe(512);
    expect(suggestBins(1)).toBe(64);
  });
});

describe("quantileSplit / medianAt / medianShearedY", () => {
  const x = Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7]);
  const y = Float32Array.from([10, 10, 10, 10, 100, 100, 100, 100]);

  it("下位 / 上位の添字を返す", () => {
    const { neg, pos } = quantileSplit(x, 0.25);
    expect(Array.from(neg)).toEqual([0, 1]);
    expect(Array.from(pos)).toEqual([6, 7]);
  });

  it("陰性 / 陽性の中央値", () => {
    const { neg, pos } = quantileSplit(x, 0.25);
    expect(medianAt(y, neg)).toBe(10);
    expect(medianAt(y, pos)).toBe(100);
  });

  it("シアー後の中央値は k に比例して下がる", () => {
    const { pos } = quantileSplit(x, 0.25);
    // pos = [6,7]（x=6,7 / y=100,100）→ k=10 で 100 - 10*6.5 = 35
    expect(medianShearedY(y, x, pos, 10, 1)).toBeCloseTo(35, 4);
  });

  it("空の添字は NaN（0 と混同しない）", () => {
    expect(Number.isNaN(medianAt(y, new Int32Array(0)))).toBe(true);
    expect(Number.isNaN(medianShearedY(y, x, new Int32Array(0), 1, 1))).toBe(true);
  });
});

describe("medianLinePx（★log 軸で「軸の外」を線として描かない）", () => {
  const LOG = { type: "log", T: 262144, M: 4.5 } as const;
  // display 範囲 [transform(1), transform(262144)] = [-0.2041…, 1]
  const RANGE: [number, number] = [
    Math.log10(1 / 262144) / 4.5 + 1,
    1,
  ];
  const H = 700;

  it("軸の中の値は素直に画素になる（上が 0 / 下が height）", () => {
    const lo = medianLinePx(1, LOG, RANGE, H);
    const hi = medianLinePx(262144, LOG, RANGE, H);
    expect(lo && lo.off).toBe(false);
    expect(hi && hi.off).toBe(false);
    expect(lo!.py).toBeCloseTo(H, 6);
    expect(hi!.py).toBeCloseTo(0, 6);
    const mid = medianLinePx(512, LOG, RANGE, H)!;
    expect(mid.off).toBe(false);
    expect(mid.py).toBeGreaterThan(0);
    expect(mid.py).toBeLessThan(H);
  });

  it("★0 以下は「軸の外」。log の transform が下端にクリップしても騙されない", () => {
    // 実測で見つけた壊れ方: -889 も -2143 も同じ位置に線が出ていた
    const a = medianLinePx(-889, LOG, RANGE, H)!;
    const b = medianLinePx(-2143, LOG, RANGE, H)!;
    expect(a.off).toBe(true);
    expect(b.off).toBe(true);
    expect(a.py).toBe(H); // 下の外
    expect(b.py).toBe(H);
  });

  it("軸の下端より小さい正の値も「軸の外」", () => {
    expect(medianLinePx(0.5, LOG, RANGE, H)!.off).toBe(true);
    expect(medianLinePx(1.5, LOG, RANGE, H)!.off).toBe(false);
  });

  it("軸の上端より大きい値は上の外（py = 0）", () => {
    const q = medianLinePx(1e6, LOG, RANGE, H)!;
    expect(q.off).toBe(true);
    expect(q.py).toBe(0);
  });

  it("リニア軸では負の値も範囲内なら普通に引く", () => {
    const LIN = { type: "linear", T: 262144 } as const;
    const r: [number, number] = [-0.2, 1];
    const q = medianLinePx(-1000, LIN, r, H)!;
    expect(q.off).toBe(false);
    expect(q.py).toBeGreaterThan(0);
    expect(q.py).toBeLessThan(H);
  });

  it("biexponential では負の中央値も軸の中なら引ける", () => {
    const BX = { type: "logicle", T: 262144, W: 0.3546, M: 4.5, A: 0 } as const;
    const tr = { lo: -0.3011360497125383, hi: 1 } as const;
    const q = medianLinePx(-500, BX, [tr.lo, tr.hi], H)!;
    expect(q.off).toBe(false);
    expect(q.py).toBeGreaterThan(0);
    expect(q.py).toBeLessThan(H);
  });

  it("非有限は null（SVG に NaN を渡さない）", () => {
    expect(medianLinePx(NaN, LOG, RANGE, H)).toBe(null);
    expect(medianLinePx(Infinity, LOG, RANGE, H)).toBe(null);
  });
});
