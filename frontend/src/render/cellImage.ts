/**
 * 細胞画像（BD FACSDiscover S8 / A8 の CellView）の復号と描画。
 *
 * ★サーバは**生の値**を返す（平面ごとに [lo, hi] を 0..65535 に詰めたもの。
 *   backend/api/images.py の encode_image）。明るさ・色・重ね合わせはここでやる。
 *   表示を変えるたびにサーバへ戻らない（密度プロットの配色と同じ方針）。
 * ★明るさの尺度: チャネルごとの「全幅」（status.scale。見本 48 枚の画素の 99.9% 点）を
 *   1 として、black〜white の間を 0〜1 に引き伸ばし、ガンマをかける。
 *   FACSChorus の BD_IMAGEWALL_SETTINGS（Threshold / Saturation / Gamma）と同じ形の設定。
 * ★重ね合わせは**加算**（各チャネルの色 × 明るさを足して 255 で頭打ち）。
 *   BD の画像ウォールと FlowJo の CellView Lens の既定（Blended）と同じ。
 *
 * 平面の向き: 縦 = キャリア（流路を横切る向き）、横 = 時間（流れの向き）。
 * 列の幅は行の高さの `aspect` 倍なので、描くときは横を cols × aspect に伸ばす。
 */
import type { CellImagePayload, ImageChannelDisplay } from "../api/types.ts";
import { decodeU16 } from "./decode.ts";

export interface CellPlanes {
  event: number;
  rows: number;
  cols: number;
  /** 列の幅 / 行の高さ。 */
  aspect: number;
  slots: number[];
  /** slots と同じ並び。row-major（rows × cols）。 */
  planes: Float32Array[];
}

/** 詰めた 16bit を値に戻す（展開済みの u16 を受け取る。テストしやすいよう分けてある）。 */
export function unpackCellImage(p: CellImagePayload, u16: Uint16Array): CellPlanes {
  const n = p.rows * p.cols;
  if (u16.length < n * p.slots.length) {
    throw new Error(
      `細胞画像のデータが足りない（${u16.length} 値 / 必要 ${n * p.slots.length}）`,
    );
  }
  const planes = p.slots.map((_, k) => {
    const out = new Float32Array(n);
    const lo = p.lo[k] ?? 0;
    const step = ((p.hi[k] ?? lo) - lo) / 65535;
    const base = k * n;
    for (let i = 0; i < n; i++) out[i] = lo + u16[base + i] * step;
    return out;
  });
  return {
    event: p.event,
    rows: p.rows,
    cols: p.cols,
    aspect: p.aspect > 0 && Number.isFinite(p.aspect) ? p.aspect : 1,
    slots: [...p.slots],
    planes,
  };
}

export async function decodeCellImage(p: CellImagePayload): Promise<CellPlanes> {
  return unpackCellImage(p, await decodeU16(p.data));
}

/** `#rrggbb` → [r, g, b]。読めなければ白。 */
export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex ?? "").trim());
  if (!m) return [255, 255, 255];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** status.scale（slot の文字列 → 全幅）から1チャネル分。無ければ 1。 */
export function scaleOf(scale: Record<string, number> | undefined, slot: number): number {
  const v = scale?.[String(slot)];
  return typeof v === "number" && v > 0 && Number.isFinite(v) ? v : 1;
}

/** 箱型の平滑化（半径 radius、端は内側の値で埋める）。 */
export function boxBlur(
  plane: Float32Array,
  rows: number,
  cols: number,
  radius: number,
): Float32Array {
  const r = Math.max(0, Math.floor(radius));
  if (r === 0) return plane;
  const tmp = new Float32Array(plane.length);
  const out = new Float32Array(plane.length);
  // 横
  for (let y = 0; y < rows; y++) {
    const row = y * cols;
    for (let x = 0; x < cols; x++) {
      let s = 0;
      let n = 0;
      for (let k = Math.max(0, x - r); k <= Math.min(cols - 1, x + r); k++) {
        s += plane[row + k];
        n++;
      }
      tmp[row + x] = s / n;
    }
  }
  // 縦
  for (let x = 0; x < cols; x++) {
    for (let y = 0; y < rows; y++) {
      let s = 0;
      let n = 0;
      for (let k = Math.max(0, y - r); k <= Math.min(rows - 1, y + r); k++) {
        s += tmp[k * cols + x];
        n++;
      }
      out[y * cols + x] = s / n;
    }
  }
  return out;
}

/** 1平面の明るさ [0, 1]: (値 / 全幅 − black) / (white − black) をガンマで曲げる。 */
export function channelBrightness(
  plane: Float32Array,
  rows: number,
  cols: number,
  d: Pick<ImageChannelDisplay, "black" | "white" | "gamma" | "smoothing">,
  scale: number,
): Float32Array {
  const src = d.smoothing > 1 ? boxBlur(plane, rows, cols, d.smoothing - 1) : plane;
  const s = scale > 0 ? scale : 1;
  const black = Math.min(Math.max(d.black, 0), 1);
  const white = Math.min(Math.max(d.white, 0), 1);
  const span = Math.max(1e-6, white - black);
  const g = d.gamma > 0 ? 1 / d.gamma : 1;
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    let t = (src[i] / s - black) / span;
    t = t > 0 ? (t < 1 ? t : 1) : 0;
    out[i] = g === 1 ? t : Math.pow(t, g);
  }
  return out;
}

/** 有効なチャネルを色で足し合わせた RGBA（不透明）。 */
export function compositeRgba(
  img: CellPlanes,
  displays: readonly ImageChannelDisplay[],
  scale: Record<string, number> | undefined,
): Uint8ClampedArray<ArrayBuffer> {
  const n = img.rows * img.cols;
  const acc = new Float32Array(n * 3);
  for (const d of displays) {
    if (!d.enabled) continue;
    const k = img.slots.indexOf(d.slot);
    if (k < 0) continue;
    const b = channelBrightness(img.planes[k], img.rows, img.cols, d, scaleOf(scale, d.slot));
    const [r, g, bl] = hexToRgb(d.color);
    for (let i = 0; i < n; i++) {
      acc[3 * i] += r * b[i];
      acc[3 * i + 1] += g * b[i];
      acc[3 * i + 2] += bl * b[i];
    }
  }
  const out = new Uint8ClampedArray(new ArrayBuffer(n * 4));
  for (let i = 0; i < n; i++) {
    out[4 * i] = acc[3 * i];
    out[4 * i + 1] = acc[3 * i + 1];
    out[4 * i + 2] = acc[3 * i + 2];
    out[4 * i + 3] = 255;
  }
  return out;
}

/** 1チャネルの RGBA。tint=false なら白黒（論文の図で単チャネルを並べるとき）。 */
export function channelRgba(
  img: CellPlanes,
  display: ImageChannelDisplay,
  scale: Record<string, number> | undefined,
  tint = false,
): Uint8ClampedArray<ArrayBuffer> {
  const n = img.rows * img.cols;
  const out = new Uint8ClampedArray(new ArrayBuffer(n * 4));
  const k = img.slots.indexOf(display.slot);
  if (k < 0) return out;
  const b = channelBrightness(
    img.planes[k],
    img.rows,
    img.cols,
    display,
    scaleOf(scale, display.slot),
  );
  const [r, g, bl] = tint ? hexToRgb(display.color) : [255, 255, 255];
  for (let i = 0; i < n; i++) {
    out[4 * i] = r * b[i];
    out[4 * i + 1] = g * b[i];
    out[4 * i + 2] = bl * b[i];
    out[4 * i + 3] = 255;
  }
  return out;
}

/** 縦 `height` px に合わせたときの描画の大きさ（横は cols × aspect の比で伸ばす）。 */
export function displaySize(
  img: Pick<CellPlanes, "rows" | "cols" | "aspect">,
  height: number,
): { w: number; h: number } {
  const h = Math.max(1, Math.round(height));
  const w = Math.max(1, Math.round((img.cols * img.aspect * h) / Math.max(1, img.rows)));
  return { w, h };
}

/** 画像特徴量らしいチャネル名（並べ替えの候補と詳細の表で先に出す）。 */
export const IMAGE_FEATURE_RE =
  /eccentric|moment|\bsize\b|intensity|diffusiv|correlation|center\s*of\s*mass|delta|\bcom\b/i;
