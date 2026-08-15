/**
 * ドラッグ補正のプレビュー（ブラウザ内シアー + 再ビニング）。
 *
 * ★なぜブラウザで計算するのか
 *   ドラッグ 1 フレームごとにサーバへ行くと 60fps は絶対に出ない。だが補正の
 *   1エントリ変更は **シアー1回**で厳密に書けるので、対象 2ch の値を掴む前に
 *   1度だけ取っておけば、あとはローカルで完結する。
 *
 * ★数式（Sherman–Morrison。厳密であって近似ではない）
 *   補正は `TRUE = OBS @ inv(S)`（§1.5）。S の1エントリだけを
 *   `S[a,b] -> S[a,b] + δ` に動かすと
 *
 *       k          = δ / (1 + δ · inv(S)[b,a])
 *       TRUE'[:,b] = TRUE[:,b] - k · inv(S)[b,b] · TRUE[:,a]
 *       TRUE'[:,a] = TRUE[:,a] · (1 - k · inv(S)[b,a])
 *
 *   a = X軸チャネルの行（送り出す色素）、b = Y軸チャネルの列（受ける検出器）。
 *   つまり画面で起きるのは **Y のシアー + X の定数倍** だけ。
 *   inv(S) の2要素はサーバ（/api/comp/drag-source）が返す。
 *
 *   **逆方向**（S[b,a] = Y軸の色素 → X軸の検出器）も同じ式で、a と b を
 *   入れ替えるだけ（{@link shearSwapped}）。画面では X のシアーになる。
 *
 * ★再ビニングは backend/core/binning.py と同じ手順に揃える
 *   bin2d（範囲外は端のビンにクリップ）→ ガウス平滑（reflect）→
 *   equal-area の midrank ランク（support = 平滑前の生カウント > 0）。
 *   同じ配色 LUT（render/colormap.ts）に通すので、ドラッグ中の絵と
 *   離したあとのサーバ描画が地続きに見える。
 *
 * ★ビニングは **display space** で行う（軸が非線形なので）。ただし
 *   1フレームに 5万点 × logicle の Newton 反復を回すと間に合わないので、
 *   「display space の等間隔ビン境界を analysis space に写した配列」を
 *   1度だけ作り（{@link analysisEdges}）、各点は二分探索でビンに落とす。
 *   結果は display space で等間隔にビニングしたのと同じ。
 */
import { buildAxisTransform } from "./axis.ts";
import type { AxisSpec } from "./axis.ts";

/**
 * どちらの係数を動かすか（プロットを対角線で2つに割る）。
 * - `"y"` … 縦ドラッグ（対角の**右下**側）→ `S[X軸の色素 → Y軸の検出器]`
 * - `"x"` … 横ドラッグ（対角の**左上**側）→ `S[Y軸の色素 → X軸の検出器]`
 */
export type DragDir = "y" | "x";

/**
 * プロット内の画素位置 → どちらの領域か。
 *
 * 対角線は **左下 (0,h) → 右上 (w,0)**、すなわち `x/w + y/h = 1`。
 * 線より右下（和 > 1）が縦ドラッグ、左上が横ドラッグ。
 * ★境界そのもの（和 = 1）は左上（横）に入れる。どちらでもよいが、
 *   実装と検証で同じ約束にしておく必要がある。
 */
export function dirAt(px: number, py: number, w: number, h: number): DragDir {
  if (!(w > 0) || !(h > 0)) return "y";
  return px / w + py / h > 1 ? "y" : "x";
}

/** δ（S エントリの増分）→ シアー係数 k。 */
export function shearK(delta: number, sinvYX: number): number {
  const d = 1 + delta * sinvYX;
  return d === 0 ? NaN : delta / d;
}

/** シアー係数 k → δ（{@link shearK} の逆）。 */
export function deltaFromK(k: number, sinvYX: number): number {
  const d = 1 - k * sinvYX;
  return d === 0 ? NaN : k / d;
}

/**
 * シアーを当てる。`outX`/`outY` は `x0`/`y0` と同じ長さ。
 * `outX === x0` のように同じ配列を渡してはいけない（Y が X の元値を使う）。
 */
export function shear(
  x0: Float32Array,
  y0: Float32Array,
  k: number,
  sinvYY: number,
  sinvYX: number,
  outX: Float32Array,
  outY: Float32Array,
): void {
  const cy = k * sinvYY;
  const sx = 1 - k * sinvYX;
  for (let i = 0; i < x0.length; i++) {
    const x = x0[i];
    outX[i] = x * sx;
    outY[i] = y0[i] - cy * x;
  }
}

/**
 * **逆方向**のシアー: `S[Y軸の色素 → X軸の検出器]`（= S[b,a]）を動かしたとき。
 *
 * ★式は {@link shear} と同じ Sherman–Morrison。**X と Y の役割を入れ替えるだけ**
 *   なので、引数を入れ替えて {@link shear} を呼ぶ。近似ではなく厳密。
 *
 *       outY[i] = y0[i] * (1 - k · inv(S)[a,b])
 *       outX[i] = x0[i] - k · inv(S)[a,a] · y0[i]
 *
 *   （a = X軸チャネルの添字、b = Y軸チャネルの添字。inv(S) の2要素は
 *   サーバが `sinv_xx` / `sinv_xy` として返す。）
 *
 * 画面では **X のシアー + Y の定数倍**になる ＝ 左へ引くと X軸の集団が寝る。
 */
export function shearSwapped(
  x0: Float32Array,
  y0: Float32Array,
  k: number,
  sinvXX: number,
  sinvXY: number,
  outX: Float32Array,
  outY: Float32Array,
): void {
  shear(y0, x0, k, sinvXX, sinvXY, outY, outX);
}

/**
 * display space で等間隔な `bins` 本のビン境界を analysis space に写した
 * `bins+1` 要素の単調増加配列。
 */
export function analysisEdges(
  spec: AxisSpec,
  displayLo: number,
  displayHi: number,
  bins: number,
): Float64Array {
  const tr = buildAxisTransform(spec);
  const out = new Float64Array(bins + 1);
  for (let i = 0; i <= bins; i++) {
    out[i] = tr.inverse(displayLo + ((displayHi - displayLo) * i) / bins);
  }
  return out;
}

/**
 * 値 → ビン添字（0..bins-1）。範囲外は端のビンにクリップする
 * （サーバの bin2d と同じ。落とさないので総和 = イベント数）。
 */
export function binIndex(edges: Float64Array, v: number): number {
  const bins = edges.length - 1;
  if (!(v > edges[0])) return 0;
  if (v >= edges[bins]) return bins - 1;
  let lo = 0;
  let hi = bins;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (v >= edges[mid]) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** 2D ヒストグラム。`counts[ix * bins + iy]`（ix = X ビン, iy = Y ビン）。 */
export function binCounts(
  x: Float32Array,
  y: Float32Array,
  xEdges: Float64Array,
  yEdges: Float64Array,
): Uint32Array {
  const bins = xEdges.length - 1;
  const out = new Uint32Array(bins * bins);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const xv = x[i];
    const yv = y[i];
    if (!Number.isFinite(xv) || !Number.isFinite(yv)) continue;
    out[binIndex(xEdges, xv) * bins + binIndex(yEdges, yv)]++;
  }
  return out;
}

/**
 * 可分ガウス平滑。境界は `reflect`（= numpy の `symmetric`）で、
 * backend/core/binning.py の `smooth()` と同じ意味にしてある（総和を保存する）。
 */
export function smoothGrid(
  counts: Uint32Array,
  bins: number,
  sigma: number,
): Float64Array {
  const src = new Float64Array(counts.length);
  for (let i = 0; i < counts.length; i++) src[i] = counts[i];
  if (!(sigma > 0)) return src;

  const radius = Math.trunc(4.0 * sigma + 0.5);
  if (radius < 1) return src;
  const kern = new Float64Array(2 * radius + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kern[i + radius] = v;
    sum += v;
  }
  for (let i = 0; i < kern.length; i++) kern[i] /= sum;

  /** reflect（symmetric）: -1 -> 0, -2 -> 1, n -> n-1, n+1 -> n-2 */
  const refl = (i: number, n: number): number => {
    let v = i;
    while (v < 0 || v >= n) {
      if (v < 0) v = -v - 1;
      if (v >= n) v = 2 * n - v - 1;
    }
    return v;
  };

  const tmp = new Float64Array(src.length);
  // 軸0（ix 方向）
  for (let iy = 0; iy < bins; iy++) {
    for (let ix = 0; ix < bins; ix++) {
      let acc = 0;
      for (let t = -radius; t <= radius; t++) {
        acc += kern[t + radius] * src[refl(ix + t, bins) * bins + iy];
      }
      tmp[ix * bins + iy] = acc;
    }
  }
  const out = new Float64Array(src.length);
  // 軸1（iy 方向）
  for (let ix = 0; ix < bins; ix++) {
    const base = ix * bins;
    for (let iy = 0; iy < bins; iy++) {
      let acc = 0;
      for (let t = -radius; t <= radius; t++) {
        acc += kern[t + radius] * tmp[base + refl(iy + t, bins)];
      }
      out[base + iy] = acc;
    }
  }
  return out;
}

/**
 * equal-area（パーセンタイル）ランク。backend の `density_rank(method="midrank")`
 * と同じ: 非ゼロビンだけを順位付けし、同値には中央順位、最後に最大値で
 * 割り直して最高密度が 1.0 になるようにする。
 *
 * `support` には **平滑前の生カウント**を渡す（平滑でにじんだ空ビンを背景に残す）。
 */
export function densityRank(
  smoothed: Float64Array,
  support: Uint32Array,
): Float32Array {
  const n = smoothed.length;
  const out = new Float32Array(n);
  const idx: number[] = [];
  for (let i = 0; i < n; i++) if (support[i] > 0) idx.push(i);
  const total = idx.length;
  if (total === 0) return out;
  if (total === 1) {
    out[idx[0]] = 1;
    return out;
  }
  idx.sort((p, q) => smoothed[p] - smoothed[q]);
  const ranks = new Float64Array(total);
  let i = 0;
  while (i < total) {
    const v = smoothed[idx[i]];
    let j = i;
    while (j < total && smoothed[idx[j]] === v) j++;
    const cnt = j - i;
    const r = (j - 0.5 * cnt) / total;
    for (let m = i; m < j; m++) ranks[m] = r;
    i = j;
  }
  const last = ranks[total - 1];
  for (let m = 0; m < total; m++) {
    out[idx[m]] = last > 0 ? ranks[m] / last : 1;
  }
  return out;
}

/**
 * イベント数からビン数（backend の `suggest_bins` と同じ式）。
 * 1ビンあたり約 0.6 イベントを狙って 2 の冪に丸め、[64, 512] にクリップ。
 */
export function suggestBins(nEvents: number, maxBins = 512, minBins = 64): number {
  const n = Math.max(Math.trunc(nEvents), 1);
  const ideal = Math.sqrt(n / 0.6);
  const b = 2 ** Math.round(Math.log2(Math.max(ideal, 1)));
  return Math.min(maxBins, Math.max(minBins, b));
}

/**
 * X の下位 / 上位 `frac` のイベント添字（陰性 / 陽性の代用）。
 *
 * ★シアーで X は正の定数倍にしかならない（`1 - k·inv(S)[b,a]` > 0）ので、
 *   **X の順位はドラッグ中も変わらない**。だから添字は1度だけ作ればよい。
 */
export function quantileSplit(
  x: Float32Array,
  frac = 0.25,
): { neg: Int32Array; pos: Int32Array } {
  const n = x.length;
  if (n === 0) return { neg: new Int32Array(0), pos: new Int32Array(0) };
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  const arr = Array.from(order);
  arr.sort((a, b) => x[a] - x[b]);
  const k = Math.max(1, Math.round(n * frac));
  return {
    neg: Int32Array.from(arr.slice(0, k)),
    pos: Int32Array.from(arr.slice(n - k)),
  };
}

/** `idx` が指す位置の中央値。 */
export function medianAt(a: Float32Array, idx: Int32Array): number {
  if (idx.length === 0) return NaN;
  const buf = new Float32Array(idx.length);
  for (let i = 0; i < idx.length; i++) buf[i] = a[idx[i]];
  buf.sort();
  const m = buf.length >> 1;
  return buf.length % 2 ? buf[m] : (buf[m - 1] + buf[m]) / 2;
}

/** シアー後の Y の中央値（配列を作らずに済ませる版）。 */
export function medianShearedY(
  y0: Float32Array,
  x0: Float32Array,
  idx: Int32Array,
  k: number,
  sinvYY: number,
  scratch?: Float32Array,
): number {
  if (idx.length === 0) return NaN;
  const buf =
    scratch && scratch.length === idx.length ? scratch : new Float32Array(idx.length);
  const cy = k * sinvYY;
  for (let i = 0; i < idx.length; i++) {
    const j = idx[i];
    buf[i] = y0[j] - cy * x0[j];
  }
  buf.sort();
  const m = buf.length >> 1;
  return buf.length % 2 ? buf[m] : (buf[m - 1] + buf[m]) / 2;
}

/**
 * 掴んだ画素 → その時点の係数 k。
 *
 * 「陽性集団（X 上位）の中央値が、掴んだ点からカーソルまでの
 *  analysis space の移動ぶんだけ動く」ように k を決める。
 *  X の梃子（`xPos`）が 0 に近いとシアーは効かないので、呼ぶ側で
 *  `xPos > 0` を確かめてから使うこと。
 *
 * 下へ引く = `yAtCursor < yAtGrab` = k が増える = 係数が増えて集団が寝る。
 */
export function kFromDrag(
  yAtGrab: number,
  yAtCursor: number,
  xPos: number,
  sinvYY: number,
): number {
  const lever = sinvYY * xPos;
  if (!(Math.abs(lever) > 0)) return 0;
  return (yAtGrab - yAtCursor) / lever;
}

/**
 * 中央値の基準線をどこに引くか。
 *
 * ★これが要る理由（実測で見つけた落とし穴）
 *   log 軸の `transform()` は **0 以下を軸の下端（display 0）にクリップ**する
 *   （-Inf にはならない。render/axis.ts の罠 T9）。そのため「有限か」だけを
 *   見て線を引くと、行き過ぎて中央値が負に振れたときに
 *   **線が下端に貼り付いたまま動かなくなる**。
 *   実測: 陽性中央値が -889 でも -2143 でも同じ位置（実線の 81px 下）に出た。
 *   「破線を実線に合わせる」という手がかりが、いちばん必要な
 *   「行き過ぎた」場面で使えなくなる（合わせに行くと発散する）。
 *
 *   なので **値そのものが軸の外なら線は引かない**（`off: true`）。
 *   呼ぶ側は端に印と数値だけを出して「軸の外なので合わせられない」と伝える。
 *
 * @param v      analysis space の値（中央値）
 * @param spec   Y 軸の表示変換
 * @param range  Y 軸の表示範囲（display space）
 * @param height プロットの高さ（px）
 * @returns `null` = 値が非有限で描けない / `{ py, off }` = 画素と「軸の外か」
 */
export function medianLinePx(
  v: number,
  spec: AxisSpec,
  range: readonly [number, number],
  height: number,
): { py: number; off: boolean } | null {
  if (!Number.isFinite(v)) return null;
  const tr = buildAxisTransform(spec);
  const [lo, hi] = range;
  if (!(Number.isFinite(lo) && Number.isFinite(hi)) || lo === hi) return null;
  // 軸の両端が表す **値**（display space の端を analysis space へ戻す）
  const a = tr.inverse(lo);
  const b = tr.inverse(hi);
  const vLo = Math.min(a, b);
  const vHi = Math.max(a, b);
  const py = height - ((tr.transform(v) - lo) / (hi - lo)) * height;
  if (!Number.isFinite(py)) return null;
  const off = !(v >= vLo && v <= vHi);
  // 軸の外なら「どちら側か」だけを端で示す
  if (off) return { py: v < vLo ? height : 0, off: true };
  if (py < 0 || py > height) return { py: py < 0 ? 0 : height, off: true };
  return { py, off: false };
}
