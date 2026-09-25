/**
 * グリッド -> canvas（§4.10）。
 *
 * サーバは密度グリッド（bins²）を返すだけで、色付け・拡大・外れ値の重ね描きは
 * ここで行う（§8.5 R6）。canvas はプロット領域と同じ画素数で作り、
 * ImageData を `drawImage` で最近傍拡大する（ビンの粒が見えるほうが FlowJo に近い）。
 *
 * ビン座標の約束（§4.6 bin2d: `idx = ix*bins + iy`）:
 *   - グリッドの1次元 index = ix * bins + iy
 *   - ix = x ビン（左→右）、iy = y ビン（下→上）
 *   - 画像は左上原点なので row = bins-1-iy、col = ix
 *
 * 線と点の色の既定は**白背景用**。黒背景では呼び出し側が
 * render/colormap.ts の `plotInk("dark")` を渡す（色の出所はそこ1つ）。
 */
import { plotInk } from "./colormap.ts";

/** 既定のインク（白背景）。 */
const INK = plotInk("light");

/** CSS 画素 -> 実画素の比。点の大きさを CSS 基準で決めるために使う。 */
function dprOf(canvas: HTMLCanvasElement): number {
  const cssW = parseFloat(canvas.style.width || "");
  return cssW > 0 ? canvas.width / cssW : 1;
}

/**
 * 点の一辺（実画素）。ビンが大きくても点は大きくしない。
 * ★ビン塗りにすると外れ値の黒が画面を覆う（All.fcs / 128² で占有ビンの 62% が
 *   count 1〜2）。FlowJo の 'Show Outliers' も小さな点で描く。
 */
function dotSize(canvas: HTMLCanvasElement, sx: number, sy: number,
                 maxCssPx = 1.6): number {
  return Math.max(1, Math.min(sx * 0.7, sy * 0.7, maxCssPx * dprOf(canvas)));
}

/** ImageData を素早く拡大するための作業用 canvas（毎フレーム作らない）。 */
let scratch: HTMLCanvasElement | null = null;
let scratchCtx: CanvasRenderingContext2D | null = null;

function getScratch(w: number, h: number): CanvasRenderingContext2D {
  if (!scratch) {
    scratch = document.createElement("canvas");
    scratchCtx = scratch.getContext("2d", { willReadFrequently: false });
  }
  if (scratch.width !== w || scratch.height !== h) {
    scratch.width = w;
    scratch.height = h;
  }
  if (!scratchCtx) throw new Error("2D コンテキストを作れません");
  return scratchCtx;
}

/**
 * ★§4.10 の契約関数。
 *
 * @param ctx       描画先。`ctx.canvas` の幅高さいっぱいに引き伸ばす
 * @param img       色付け済みラスタ（`applyColormap` / `rankGridToImageData`）
 * @param outliers  低密度ビン `[row(=ix), col(=iy)]`（§4.6 outlier_bins）
 * @param outlierColor 外れ値の点の色（背景に合わせる。既定は白背景用）
 */
export function drawGrid(
  ctx: CanvasRenderingContext2D,
  img: ImageData,
  outliers: [number, number][],
  outlierColor: string = INK.outlier,
): void {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  ctx.clearRect(0, 0, W, H);

  const sctx = getScratch(img.width, img.height);
  sctx.putImageData(img, 0, 0);
  const prev = ctx.imageSmoothingEnabled;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(sctx.canvas, 0, 0, img.width, img.height, 0, 0, W, H);
  ctx.imageSmoothingEnabled = prev;

  if (outliers && outliers.length) {
    drawOutliers(ctx, outliers, img.width, img.height, outlierColor);
  }
}

/** 外れ値ビンを点で重ねる（平滑で消える希少集団。§8.5 R3）。 */
export function drawOutliers(
  ctx: CanvasRenderingContext2D,
  outliers: [number, number][],
  binsX: number,
  binsY: number,
  color: string = INK.outlier,
): void {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  const sx = W / binsX;
  const sy = H / binsY;
  const size = dotSize(ctx.canvas, sx, sy);
  const off = size / 2;
  ctx.fillStyle = color;
  for (const [ix, iy] of outliers) {
    const x = ix * sx + sx / 2 - off;
    const y = (binsY - 1 - iy) * sy + sy / 2 - off;
    ctx.fillRect(x, y, size, size);
  }
}

/**
 * ドットプロット: count > 0 のビンを一律の色で描く（密度で色を変えない）。
 * 生イベントは送られてこない（§8.5 R5）ので「点」の実体はビン。
 */
export function drawDots(
  ctx: CanvasRenderingContext2D,
  counts: Uint16Array,
  bins: number,
  color: string = INK.dot,
): void {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  ctx.clearRect(0, 0, W, H);
  const sx = W / bins;
  const sy = H / bins;
  const size = dotSize(ctx.canvas, sx, sy, 1.8);
  const off = size / 2;
  ctx.fillStyle = color;
  for (let ix = 0; ix < bins; ix++) {
    const base = ix * bins;
    for (let iy = 0; iy < bins; iy++) {
      if (counts[base + iy] > 0) {
        ctx.fillRect(
          ix * sx + sx / 2 - off,
          (bins - 1 - iy) * sy + sy / 2 - off,
          size,
          size,
        );
      }
    }
  }
}

/**
 * 等高線（marching squares）。
 *
 * 密度ランク（equal-area 写像済み）に等間隔のレベルを引くので、線が
 * 「面積で等分した等高線」になる。生密度に等間隔レベルを引くと最頻集団の
 * まわりに全部集まって使い物にならない（§8.5 R4 と同じ理由）。
 */
export function drawContours(
  ctx: CanvasRenderingContext2D,
  rank: Float32Array,
  bins: number,
  levels: number[] = [0.2, 0.4, 0.6, 0.8, 0.95],
  color: string = INK.contour,
): void {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  ctx.clearRect(0, 0, W, H);
  const sx = W / (bins - 1);
  const sy = H / (bins - 1);
  const at = (ix: number, iy: number) => rank[ix * bins + iy];
  // ビン座標 -> 画素（y は反転）
  const px = (ix: number) => ix * sx;
  const py = (iy: number) => H - iy * sy;

  ctx.lineWidth = 1;
  ctx.strokeStyle = color;
  ctx.lineJoin = "round";

  for (const lv of levels) {
    ctx.beginPath();
    for (let ix = 0; ix < bins - 1; ix++) {
      for (let iy = 0; iy < bins - 1; iy++) {
        const v00 = at(ix, iy);
        const v10 = at(ix + 1, iy);
        const v11 = at(ix + 1, iy + 1);
        const v01 = at(ix, iy + 1);
        let code = 0;
        if (v00 >= lv) code |= 1;
        if (v10 >= lv) code |= 2;
        if (v11 >= lv) code |= 4;
        if (v01 >= lv) code |= 8;
        if (code === 0 || code === 15) continue;

        const lerp = (a: number, b: number) => {
          const d = b - a;
          return Math.abs(d) < 1e-12 ? 0.5 : (lv - a) / d;
        };
        // 各辺の交点（ビン座標）
        const bottom = () => [px(ix + lerp(v00, v10)), py(iy)] as const;
        const right = () => [px(ix + 1), py(iy + lerp(v10, v11))] as const;
        const top = () => [px(ix + lerp(v01, v11)), py(iy + 1)] as const;
        const left = () => [px(ix), py(iy + lerp(v00, v01))] as const;

        const seg = (
          a: readonly [number, number],
          b: readonly [number, number],
        ) => {
          ctx.moveTo(a[0], a[1]);
          ctx.lineTo(b[0], b[1]);
        };

        switch (code) {
          case 1:
          case 14:
            seg(left(), bottom());
            break;
          case 2:
          case 13:
            seg(bottom(), right());
            break;
          case 3:
          case 12:
            seg(left(), right());
            break;
          case 4:
          case 11:
            seg(right(), top());
            break;
          case 6:
          case 9:
            seg(bottom(), top());
            break;
          case 7:
          case 8:
            seg(left(), top());
            break;
          case 5: // 鞍点: 2本
            seg(left(), bottom());
            seg(right(), top());
            break;
          case 10:
            seg(left(), top());
            seg(bottom(), right());
            break;
          default:
            break;
        }
      }
    }
    ctx.stroke();
  }
}

/** 1次元ヒストグラム（§5.2 /api/plot/histogram の counts）。 */
export function drawHistogram(
  ctx: CanvasRenderingContext2D,
  counts: number[] | Int32Array | Float64Array,
  opts: { fill?: string; stroke?: string; logY?: boolean } = {},
): void {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  ctx.clearRect(0, 0, W, H);
  const n = counts.length;
  if (!n) return;
  let max = 0;
  for (let i = 0; i < n; i++) max = Math.max(max, counts[i]);
  if (max <= 0) return;
  const scale = (v: number) => {
    if (!opts.logY) return v / max;
    return v <= 0 ? 0 : Math.log10(1 + v) / Math.log10(1 + max);
  };
  const bw = W / n;
  ctx.fillStyle = opts.fill ?? INK.histFill;
  ctx.strokeStyle = opts.stroke ?? INK.histStroke;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, H);
  for (let i = 0; i < n; i++) {
    const h = scale(counts[i]) * (H - 2);
    const y = H - h;
    ctx.lineTo(i * bw, y);
    ctx.lineTo((i + 1) * bw, y);
  }
  ctx.lineTo(W, H);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

/**
 * いま描いてある絵の**下に**背景色を敷く（destination-over）。
 *
 * ★書き出し用。画面では canvas の CSS 背景が面を持つが、書き出しのラスタは
 *   白い用紙に貼られるので、黒背景はラスタ自身に焼き込まないと
 *   黒背景用の明るい線や点が白地に載って読めなくなる。
 * ★描いた後に敷くのは、各 draw* が最初に clearRect するため
 *   （先に塗っても消される）。
 */
export function paintBehind(ctx: CanvasRenderingContext2D, color: string): void {
  const prev = ctx.globalCompositeOperation;
  ctx.globalCompositeOperation = "destination-over";
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.globalCompositeOperation = prev;
}

/**
 * devicePixelRatio を考慮して canvas の実画素サイズを合わせる。
 * CSS サイズと実画素がずれるとビンが滲む。
 */
export function fitCanvas(
  canvas: HTMLCanvasElement,
  cssW: number,
  cssH: number,
  dpr = window.devicePixelRatio || 1,
): CanvasRenderingContext2D | null {
  const w = Math.max(1, Math.round(cssW * dpr));
  const h = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  return canvas.getContext("2d");
}
