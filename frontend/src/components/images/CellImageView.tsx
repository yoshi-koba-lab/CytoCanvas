/**
 * 1細胞の画像（合成 or 1チャネル）を canvas に描く。
 *
 * ★元の解像度（rows × cols）で ImageData を作り、縦横比（aspect）を付けて
 *   拡大する。拡大は線形補間（FlowJo の CellView Lens の拡大表示と同じ）。
 *   画素が 104 × 数十しかないので、最近傍だとモザイクに見えて形が読めない。
 * ★色の計算は render/cellImage.ts。ここは「どの大きさで貼るか」だけ。
 */
import { useEffect, useRef } from "react";
import type { ImageChannelDisplay } from "../../api/types.ts";
import { channelRgba, compositeRgba, displaySize } from "../../render/cellImage.ts";
import type { CellPlanes } from "../../render/cellImage.ts";
import type { ImageView } from "../../store/images.ts";

/** ImageData を拡大するための作業用 canvas（毎回作らない）。 */
let scratch: HTMLCanvasElement | null = null;

export interface CellImageViewProps {
  cell: CellPlanes;
  displays: readonly ImageChannelDisplay[];
  scale: Record<string, number> | undefined;
  view: ImageView;
  /** 描く高さ（CSS px）。横は縦横比から決まる。 */
  height: number;
  /** 1チャネル表示を色付きにする（既定は白黒）。 */
  tint?: boolean;
  className?: string;
  title?: string;
}

export default function CellImageView(props: CellImageViewProps) {
  const { cell, displays, scale, view, height, tint = false, className, title } = props;
  const ref = useRef<HTMLCanvasElement | null>(null);
  const { w, h } = displaySize(cell, height);

  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.max(1, Math.round(w * dpr));
    const ph = Math.max(1, Math.round(h * dpr));
    if (c.width !== pw) c.width = pw;
    if (c.height !== ph) c.height = ph;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    let rgba: Uint8ClampedArray<ArrayBuffer>;
    if (view === "composite") {
      rgba = compositeRgba(cell, displays, scale);
    } else {
      const d = displays.find((x) => x.slot === view);
      rgba = d
        ? channelRgba(cell, d, scale, tint)
        : new Uint8ClampedArray(new ArrayBuffer(cell.rows * cell.cols * 4));
    }
    if (!scratch) scratch = document.createElement("canvas");
    scratch.width = cell.cols;
    scratch.height = cell.rows;
    const sctx = scratch.getContext("2d");
    if (!sctx) return;
    sctx.putImageData(new ImageData(rgba, cell.cols, cell.rows), 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, pw, ph);
    ctx.drawImage(scratch, 0, 0, cell.cols, cell.rows, 0, 0, pw, ph);
  }, [cell, displays, scale, view, tint, w, h]);

  return (
    <canvas
      ref={ref}
      className={"cellimg" + (className ? ` ${className}` : "")}
      style={{ width: w, height: h }}
      title={title}
    />
  );
}
