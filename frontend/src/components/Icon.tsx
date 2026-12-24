/**
 * アイコン。
 *
 * ★外部のアイコンフォント/パッケージを入れない。数が知れているし、
 *   依存を増やすとオフライン起動（このアプリの前提）が壊れる。
 * ★すべて 16×16 グリッド・線幅 1.5・端は丸め。混ぜると急に素人くさくなる。
 * ★`currentColor` で描く。色は必ず親の color から来る（トークン経由）。
 */
import type { SVGProps } from "react";

export type IconName =
  | "worksheet" | "plot" | "comp" | "undo" | "redo" | "save" | "open"
  | "export" | "add" | "copy" | "layers" | "trash" | "reset" | "grid" | "free"
  | "chevron-down" | "chevron-right" | "chevron-left" | "close" | "check"
  | "sun" | "moon" | "folder" | "file" | "gate" | "stats" | "channels"
  | "warning" | "info" | "search" | "lock" | "eye" | "eye-off" | "more"
  | "density" | "dots" | "contour" | "histogram" | "plate" | "heat" | "pointer" | "rect" | "polygon" | "ellipse" | "quadrant" | "range"
  | "pencil"
  | "image" | "vector" | "document"
  | "clock" | "drive" | "arrow-up" | "cloud"
  | "cells" | "shuffle" | "arrow-down" | "expand" | "tune" | "pin" | "grip" | "wand"
  | "terrain" | "cube";

const P: Record<IconName, string> = {
  worksheet: "M2 3h5v5H2zM9 3h5v5H9zM2 10h5v3H2zM9 10h5v3H9z",
  // 散布図。棒にするとヒストグラムと取り違える（この分野では棒＝ヒストグラム）。
  plot: "M2 2v12h12M5.2 10.3a0.3 0.3 0 1 0 0.6 0a0.3 0.3 0 1 0 -0.6 0M8 8.4a0.3 0.3 0 1 0 0.6 0a0.3 0.3 0 1 0 -0.6 0M10.8 6.3a0.3 0.3 0 1 0 0.6 0a0.3 0.3 0 1 0 -0.6 0M9.5 10.6a0.3 0.3 0 1 0 0.6 0a0.3 0.3 0 1 0 -0.6 0M12.3 9.2a0.3 0.3 0 1 0 0.6 0a0.3 0.3 0 1 0 -0.6 0",
  // 補正の本質はスペクトルの**重なり**（漏れ込み）。「%」に見える図形は避ける。
  comp: "M1.8 8a4.2 4.2 0 1 0 8.4 0a4.2 4.2 0 1 0-8.4 0M5.8 8a4.2 4.2 0 1 0 8.4 0a4.2 4.2 0 1 0-8.4 0",
  undo: "M3 7h7a3 3 0 010 6H6M3 7l3-3M3 7l3 3",
  redo: "M13 7H6a3 3 0 000 6h4M13 7l-3-3M13 7l-3 3",
  save: "M3 2h8l2 2v10H3zM5 2v4h5V2M5 9h6v5H5z",
  open: "M2 4h4l1.5 2H14v7H2z",
  export: "M8 2v8M8 2L5 5M8 2l3 3M2.5 10v3h11v-3",
  add: "M8 3v10M3 8h10",
  copy: "M5.5 5.5h7v7h-7zM3.5 10.5v-7h7",
  layers: "M8 2.5l5.5 3L8 8.5l-5.5-3zM2.5 8L8 11l5.5-3M2.5 10.5L8 13.5l5.5-3",
  trash: "M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 9h5.8l.6-9M6.6 7v4M9.4 7v4",
  reset: "M13 8a5 5 0 11-1.6-3.7M13 2v3h-3",
  grid: "M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z",
  free: "M2.5 3h4v4h-4zM8 5.5h5.5v6H8zM3 9.5h3.5v4H3z",
  "chevron-down": "M4 6.5L8 10l4-3.5",
  "chevron-right": "M6.5 4L10 8l-3.5 4",
  "chevron-left": "M9.5 4L6 8l3.5 4",
  close: "M4 4l8 8M12 4l-8 8",
  check: "M3.5 8.5l3 3 6-7",
  sun: "M8 4.5a3.5 3.5 0 100 7 3.5 3.5 0 000-7zM8 1v1.6M8 13.4V15M15 8h-1.6M2.6 8H1M12.9 3.1l-1.1 1.1M4.2 11.8l-1.1 1.1M12.9 12.9l-1.1-1.1M4.2 4.2L3.1 3.1",
  moon: "M13 9.5A5.6 5.6 0 016.5 3a5.6 5.6 0 106.5 6.5z",
  folder: "M2 3.5h4.2l1.3 2H14v7H2z",
  file: "M4 2h5l3 3v9H4zM9 2v3h3",
  gate: "M2.5 12.5L5 4l5 1.5 3.5 7z",
  stats: "M2.5 13.5h11M4.5 13.5V8M7.5 13.5V4M10.5 13.5v-6.5",
  channels: "M3 4.5h10M3 8h10M3 11.5h10M5.5 3v3M9.5 6.5v3M6.5 10v3",
  warning: "M8 2.5l6 10.5H2zM8 6.5v3.2M8 11.2v.6",
  info: "M8 14A6 6 0 108 2a6 6 0 000 12zM8 7.2v4M8 5v.6",
  search: "M7 12a5 5 0 100-10 5 5 0 000 10zM10.6 10.6L14 14",
  lock: "M4 7.5h8v6H4zM6 7.5V5.5a2 2 0 014 0v2",
  eye: "M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 10a2 2 0 100-4 2 2 0 000 4z",
  "eye-off": "M6.2 4A6.6 6.6 0 018 3.5c4 0 6.5 4.5 6.5 4.5a12 12 0 01-2.2 2.7M9.9 11.9a6.6 6.6 0 01-1.9.6c-4 0-6.5-4.5-6.5-4.5A12 12 0 014 5.2M2 2l12 12",
  more: "M8 4.2v.1M8 7.95v.1M8 11.7v.1",
  // ---- 描き方 ----
  terrain: "M1.5 12.5L6 4.5l3 5.2M7.6 7.4L9.8 5l4.7 7.5zM1.5 12.5h13",
  cube: "M8 1.8l5.5 3v6.4L8 14.2l-5.5-3V4.800zM2.5 4.8L8 7.9l5.5-3.100M8 7.9v6.3",
  // ---- プロットの種別 ----
  density: "M2 2v12h12M5 4h8v8H5zM5 6.67h8M5 9.33h8M7.67 4v8M10.33 4v8",
  dots: "M2 2v12h12M5.2 10.3a0.3 0.3 0 1 0 0.6 0a0.3 0.3 0 1 0 -0.6 0M8 8.4a0.3 0.3 0 1 0 0.6 0a0.3 0.3 0 1 0 -0.6 0M10.8 6.3a0.3 0.3 0 1 0 0.6 0a0.3 0.3 0 1 0 -0.6 0M9.5 10.6a0.3 0.3 0 1 0 0.6 0a0.3 0.3 0 1 0 -0.6 0M12.3 9.2a0.3 0.3 0 1 0 0.6 0a0.3 0.3 0 1 0 -0.6 0",
  contour: "M2 2v12h12M5.7 7.5a3.8 2.8 0 1 0 7.6 0a3.8 2.8 0 1 0 -7.6 0M7.9 7.5a1.6 1.1 0 1 0 3.2 0a1.6 1.1 0 1 0 -3.2 0",
  histogram: "M2 2v12h12M4 13.5V10h2V6.5h2V4h2v3.5h2V10h1.5v3.5",
  plate: "M1.5 3h13v10h-13zM4.6 5.6v.1M8 5.6v.1M11.4 5.6v.1M4.6 8v.1M8 8v.1M11.4 8v.1M4.6 10.4v.1M8 10.4v.1M11.4 10.4v.1",
  heat: "M2.5 2.5h11v11h-11zM2.5 6.2h11M2.5 9.8h11M6.2 2.5v11M9.8 2.5v11",
  // ---- ゲートの道具 ----
  pointer: "M4 2.5v10l2.8-2.6 1.9 4.2 1.7-.8-1.9-4.1h3.8z",
  rect: "M3 4.5h10v7H3z",
  polygon: "M3 11.5L4.5 4l6-1.5 3 5-4 5.5z",
  ellipse: "M1.8 8a6.2 4.3 0 1 0 12.4 0a6.2 4.3 0 1 0 -12.4 0",
  quadrant: "M2.5 2.5h11v11h-11zM8 2.5v11M2.5 8h11",
  range: "M2 8h12M2 5v6M14 5v6",
  pencil: "M10.5 3l2.5 2.5-7 7L3 13l.5-3zM9 4.5l2.5 2.5",
  // ---- 書き出し形式（PNG=画像 / SVG=ベクタ / PDF=文書）----
  image: "M2.5 3h11v10h-11zM2.5 10.5l3-3 2.5 2.5 2-2 3.5 3.5M10.5 6.2a.7.7 0 100-1.4.7.7 0 000 1.4z",
  vector: "M3 13L8 3l5 10M4.6 9.8h6.8M2 12h2v2H2zM12 12h2v2h-2zM7 2h2v2H7z",
  document: "M4 2h5l3 3v9H4zM9 2v3h3M6 8h4M6 10.5h4",
  // ---- 場所 ----
  clock: "M8 14A6 6 0 108 2a6 6 0 000 12zM8 4.8V8l2.2 1.4",
  drive: "M2 9.5l1.6-5.5h8.8L14 9.5M2 9.5h12v3.5H2zM11.2 11.25h.1",
  "arrow-up": "M8 13V3M8 3L4 7M8 3l4 4",
  cloud: "M4.6 12.5h6.6a2.6 2.6 0 000-5.2 3.6 3.6 0 00-7-.6 2.9 2.9 0 00.4 5.8z",
  // ---- 細胞画像 ----
  // 細胞 = 膜（円）+ 偏った核。目と取り違えないよう核を中心から外す。
  cells: "M8 13.5A5.5 5.5 0 108 2.5a5.5 5.5 0 000 11zM9.3 9.2a1.8 1.8 0 100-3.6 1.8 1.8 0 000 3.6z",
  shuffle: "M2 4.5h2.5l7 7H14M2 11.5h2.5l2-2M9.5 6.5l2-2H14M12 2.5l2 2-2 2M12 9.5l2 2-2 2",
  "arrow-down": "M8 3v10M8 13l-4-4M8 13l4-4",
  expand: "M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10",
  pin: "M6 2.5h4l-.6 4.2 2.1 2.3h-7l2.1-2.3zM8 9v4.5",
  grip: "M6 4.2v.1M10 4.2v.1M6 7.95v.1M10 7.95v.1M6 11.7v.1M10 11.7v.1",
  wand: "M2.5 13.5L9.5 6.5M8 5l3 3M11.8 1.8v2.6M10.5 3.1h2.6M13.4 8.4v2.2M12.3 9.5h2.2M5.6 2.2v2.2M4.5 3.3h2.2",
  tune: "M2.5 5h6M11.5 5h2M2.5 11h2M7.5 11h6M10 3.5v3M6 9.5v3",
};

/** 塗りで描くもの（線だと潰れるアイコン）。 */
const FILLED = new Set<IconName>(["more", "grip"]);

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "name"> {
  name: IconName;
  size?: number;
}

export default function Icon({ name, size = 15, ...rest }: IconProps) {
  const filled = FILLED.has(name);
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={filled ? 2.6 : 1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      /* ★飾りなので読み上げない。意味はボタン側の aria-label が持つ。 */
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      <path d={P[name]} />
    </svg>
  );
}
