/**
 * 細胞画像の一覧を1枚の PNG にする（論文の図・記録用）。
 *
 * ★画面と同じ描き方（render/cellImage.ts の compositeRgba / channelRgba）で、
 *   元の解像度から拡大する。表示の調整（色・黒点・白点・γ）はそのまま焼く。
 * ★余白と文字の色はプロットの背景（白 / 黒）に合わせる。色の出所は
 *   render/colormap.ts（backgroundCss / backgroundInk）。UI のトークンは使わない
 *   （書き出した図は UI のテーマと無関係に読める必要がある）。
 */
import type { ImageChannelDisplay } from "../api/types.ts";
import { backgroundCss, backgroundInk } from "./colormap.ts";
import type { Background } from "./colormap.ts";
import { channelRgba, compositeRgba, displaySize } from "./cellImage.ts";
import type { CellPlanes } from "./cellImage.ts";

export interface WallExportItem {
  event: number;
  cell: CellPlanes;
  /** 番号の横に添える値（並べ替えの値など）。 */
  note?: string;
}

export interface WallExportOptions {
  /** 1細胞の高さ（出力の px）。 */
  height: number;
  /** 1行に並べる最大の幅（出力の px）。 */
  maxWidth: number;
  view: "composite" | number;
  background: Background;
  title?: string;
  /** 番号を細胞の下に書く。 */
  labels?: boolean;
}

const GAP = 8;
const PAD = 16;
const FONT_PX = 12;

function cellBitmap(
  item: WallExportItem,
  displays: readonly ImageChannelDisplay[],
  scale: Record<string, number> | undefined,
  view: WallExportOptions["view"],
): HTMLCanvasElement {
  const { cell } = item;
  let rgba: Uint8ClampedArray<ArrayBuffer>;
  if (view === "composite") rgba = compositeRgba(cell, displays, scale);
  else {
    const d = displays.find((x) => x.slot === view);
    rgba = d
      ? channelRgba(cell, d, scale)
      : new Uint8ClampedArray(new ArrayBuffer(cell.rows * cell.cols * 4));
  }
  const c = document.createElement("canvas");
  c.width = cell.cols;
  c.height = cell.rows;
  c.getContext("2d")?.putImageData(new ImageData(rgba, cell.cols, cell.rows), 0, 0);
  return c;
}

/** 一覧 → canvas。PNG にするのは {@link exportCellWallPng}。 */
export function renderCellWall(
  items: readonly WallExportItem[],
  displays: readonly ImageChannelDisplay[],
  scale: Record<string, number> | undefined,
  o: WallExportOptions,
): HTMLCanvasElement {
  const labelH = o.labels === false ? 0 : FONT_PX + 6;
  const titleH = o.title ? FONT_PX + 12 : 0;
  // 行に詰める
  const rows: { item: WallExportItem; w: number }[][] = [];
  let row: { item: WallExportItem; w: number }[] = [];
  let x = 0;
  for (const it of items) {
    const { w } = displaySize(it.cell, o.height);
    if (row.length && x + w > o.maxWidth) {
      rows.push(row);
      row = [];
      x = 0;
    }
    row.push({ item: it, w });
    x += w + GAP;
  }
  if (row.length) rows.push(row);
  const width =
    PAD * 2 + Math.max(0, ...rows.map((r) => r.reduce((s, c) => s + c.w, 0) + GAP * (r.length - 1)));
  const height = PAD * 2 + titleH + rows.length * (o.height + labelH) + Math.max(0, rows.length - 1) * GAP;

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D コンテキストを作れません");
  ctx.fillStyle = backgroundCss(o.background);
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = backgroundInk(o.background);
  ctx.font = `${FONT_PX}px -apple-system, "Helvetica Neue", Arial, sans-serif`;
  ctx.textBaseline = "top";
  if (o.title) ctx.fillText(o.title, PAD, PAD);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  let y = PAD + titleH;
  for (const r of rows) {
    let cx = PAD;
    for (const { item, w } of r) {
      ctx.drawImage(cellBitmap(item, displays, scale, o.view), cx, y, w, o.height);
      if (labelH) {
        const text = item.note ? `${item.event}  ${item.note}` : String(item.event);
        ctx.fillText(text, cx, y + o.height + 3, w);
      }
      cx += w + GAP;
    }
    y += o.height + labelH + GAP;
  }
  return canvas;
}

export async function exportCellWallPng(
  items: readonly WallExportItem[],
  displays: readonly ImageChannelDisplay[],
  scale: Record<string, number> | undefined,
  o: WallExportOptions,
): Promise<Blob> {
  const canvas = renderCellWall(items, displays, scale, o);
  return await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG にできませんでした"))), "image/png"),
  );
}
