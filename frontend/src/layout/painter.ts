/**
 * 図を描く相手。PNG（canvas）・SVG・PDF が同じ手順（layout/exportPage.ts）で描かれる。
 * 座標は CSS px（1/96 インチ）で、左上が原点。
 */
import type { PdfScene } from "../api/types.ts";
import { dotImage } from "../render/canvas.ts";
import type { Dots } from "../render/canvas.ts";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type Point = [number, number];

export interface ShapeStyle {
  fill?: string | null;
  stroke?: string | null;
  width?: number;
  alpha?: number;
}

export interface TextStyle {
  size: number;
  color: string;
  /** 横の揃え。 */
  ha?: "l" | "c" | "r";
  /** 縦の揃え。y が文字の 上 / 中 / 下 のどこか。 */
  va?: "t" | "m" | "b";
  bold?: boolean;
  /** 左へ 90° 回す（Y 軸の名前）。 */
  turn?: boolean;
  /** (x, y) を中心に、右へ回す角度（ラジアン）。 */
  angle?: number;
  /** 文字は塗らず、縁だけを引く。絵の上の文字を読めるように、先に下へ敷く。 */
  outline?: { color: string; width: number; alpha: number };
}

export interface Painter {
  /** 格子の点（密度・散布）。`paper` は点の無いところの色（null = 透明）。 */
  dots(bins: number, groups: readonly Dots[], paper: string | null, b: Box): void;
  /** 線や文字にできない絵。`draw` は、1px あたりの画素数を受け取って、b の大きさの絵を返す。 */
  picture(b: Box, draw: (fine: number) => HTMLCanvasElement): void;
  rect(b: Box, style: ShapeStyle): void;
  path(pts: Point[], style: ShapeStyle, close?: boolean): void;
  text(x: number, y: number, s: string, style: TextStyle): void;
}

/** 円に見える多角形（どの形式にも、円の命令は無い）。 */
export function circle(x: number, y: number, r: number): Point[] {
  const n = Math.max(12, Math.min(48, Math.round(r * 5)));
  return Array.from({ length: n }, (_, i) => [
    x + r * Math.cos((2 * Math.PI * i) / n), y + r * Math.sin((2 * Math.PI * i) / n),
  ]);
}

export const FONT_STACK = "'Helvetica Neue', Helvetica, Arial, 'Hiragino Sans', 'Yu Gothic', sans-serif";
const fontOf = (size: number, bold?: boolean) => `${bold ? "700 " : ""}${size}px ${FONT_STACK}`;

/** y から、文字の下端（baseline）まで。どの形式でも同じ位置に出すため、書体に聞かずに決める。 */
const drop = (t: TextStyle) =>
  t.va === "t" ? 0.8 * t.size : t.va === "m" ? 0.34 * t.size : t.va === "b" ? -0.16 * t.size : 0;

const angleOf = (t: TextStyle) => t.angle ?? (t.turn ? -Math.PI / 2 : 0);

export function makeCanvas(w: number, h: number): CanvasRenderingContext2D {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  const g = c.getContext("2d");
  if (!g) throw new Error("この大きさの絵は作れません。");
  return g;
}

let ruler: CanvasRenderingContext2D | null = null;

export function textWidth(s: string, size: number, bold = false): number {
  try {
    ruler ??= makeCanvas(1, 1);
    ruler.font = fontOf(size, bold);
    return ruler.measureText(s).width;
  } catch {
    let w = 0; // 画面の無いところ（テスト）での目安
    for (const c of s) w += c.codePointAt(0)! > 0x2e80 ? 1 : 0.56;
    return w * size;
  }
}

/** 塗った画素の後ろに、下地の色を敷く。 */
function paintBehind(g: CanvasRenderingContext2D, color: string, x: number, y: number, w: number, h: number): void {
  g.save();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalCompositeOperation = "destination-over";
  g.fillStyle = color;
  g.fillRect(x, y, w, h);
  g.restore();
}

/** 紙の図として足りる細かさ（点は 600 dpi、陰影のある絵は 400 dpi）。 */
const PRINT = 600 / 96;
const SHADED = 400 / 96;

/**
 * 点の絵を PNG にする（PDF と SVG 用）。
 * ビン1つが整数の画素になる大きさで描く（半端だと、ビンの幅がまだらになる）。
 */
function dotsUrl(bins: number, groups: readonly Dots[], paper: string | null, width: number): string {
  const side = bins * Math.max(1, Math.ceil((width * PRINT) / bins));
  const g = makeCanvas(side, side);
  g.putImageData(dotImage(g, bins, groups, side, side, side / width), 0, 0);
  if (paper) paintBehind(g, paper, 0, 0, side, side);
  return g.canvas.toDataURL("image/png");
}

/** 色を "#rrggbb" にそろえる（PDF の側は、これだけを読む）。 */
function hex(color: string | null | undefined): string | null {
  if (!color) return null;
  if (/^#[0-9a-f]{6}$/i.test(color)) return color;
  const g = makeCanvas(1, 1);
  g.fillStyle = "#000000";
  g.fillStyle = color; // 読めない色なら、黒のまま
  const [r, green, b] = String(g.fillStyle).match(/[\d.]+/g)?.map(Number) ?? [];
  if (String(g.fillStyle).startsWith("#")) return g.fillStyle;
  return `#${[r, green, b].map((v) => Math.round(v ?? 0).toString(16).padStart(2, "0")).join("")}`;
}

// ---------------------------------------------------------------------------
export class CanvasPainter implements Painter {
  readonly g: CanvasRenderingContext2D;
  /** 1 CSS px あたりの画素数。 */
  private readonly fine: number;

  /** `screen` を渡すと、画面の上のその canvas に描く（下地は透明のまま）。 */
  constructor(width: number, height: number, scale: number, screen?: CanvasRenderingContext2D) {
    this.fine = scale;
    this.g = screen ?? makeCanvas(width * scale, height * scale);
    this.g.setTransform(scale, 0, 0, scale, 0, 0);
    if (screen) this.g.clearRect(0, 0, width, height);
    else {
      this.g.fillStyle = "#ffffff";
      this.g.fillRect(0, 0, width, height);
    }
    this.g.lineJoin = "round";
  }

  dots(bins: number, groups: readonly Dots[], paper: string | null, b: Box): void {
    const { g, fine } = this;
    const x = Math.round(b.x * fine), y = Math.round(b.y * fine);
    const w = Math.round(b.w * fine), h = Math.round(b.h * fine);
    g.putImageData(dotImage(g, bins, groups, w, h, fine), x, y);
    if (paper) paintBehind(g, paper, x, y, w, h);
  }

  picture(b: Box, draw: (fine: number) => HTMLCanvasElement): void {
    const { g, fine } = this;
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(draw(fine), Math.round(b.x * fine), Math.round(b.y * fine), Math.round(b.w * fine), Math.round(b.h * fine));
    g.restore();
  }

  private shape(style: ShapeStyle, trace: () => void): void {
    const { g } = this;
    g.globalAlpha = style.alpha ?? 1;
    g.beginPath();
    trace();
    if (style.fill) {
      g.fillStyle = style.fill;
      g.fill();
    }
    if (style.stroke) {
      g.strokeStyle = style.stroke;
      g.lineWidth = Math.max(1 / this.fine, style.width ?? 1);
      g.stroke();
    }
    g.globalAlpha = 1;
  }

  rect(b: Box, style: ShapeStyle): void {
    this.shape(style, () => this.g.rect(b.x, b.y, b.w, b.h));
  }

  path(pts: Point[], style: ShapeStyle, close = false): void {
    if (pts.length < 2) return;
    this.shape(style, () => {
      pts.forEach(([x, y], i) => (i ? this.g.lineTo(x, y) : this.g.moveTo(x, y)));
      if (close) this.g.closePath();
    });
  }

  text(x: number, y: number, s: string, t: TextStyle): void {
    if (!s) return;
    const { g } = this;
    g.save();
    g.translate(x, y);
    g.rotate(angleOf(t));
    g.font = fontOf(t.size, t.bold);
    g.textAlign = t.ha === "c" ? "center" : t.ha === "r" ? "right" : "left";
    if (t.outline) {
      g.globalAlpha = t.outline.alpha;
      g.strokeStyle = t.outline.color;
      g.lineWidth = t.outline.width;
      g.strokeText(s, 0, drop(t));
    } else {
      g.fillStyle = t.color;
      g.fillText(s, 0, drop(t));
    }
    g.restore();
  }
}

// ---------------------------------------------------------------------------
const n2 = (v: number) => String(Math.round(v * 100) / 100);
/** ★文字も色も、必ずこれを通してから SVG に書く。ワークシートに書かれた文字列が入ってくる。 */
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export class SvgPainter implements Painter {
  private readonly parts: string[] = [];
  private readonly width: number;
  private readonly height: number;

  constructor(width: number, height: number, paper: string | null = "#ffffff") {
    this.width = width;
    this.height = height;
    if (paper) this.rect({ x: 0, y: 0, w: width, h: height }, { fill: paper });
  }

  private static look(s: ShapeStyle): string {
    const out = [`fill="${esc(s.fill ?? "none")}"`];
    if (s.stroke) out.push(`stroke="${esc(s.stroke)}" stroke-width="${n2(s.width ?? 1)}" stroke-linejoin="round"`);
    if ((s.alpha ?? 1) < 1) out.push(`opacity="${s.alpha}"`);
    return out.join(" ");
  }

  dots(bins: number, groups: readonly Dots[], paper: string | null, b: Box): void {
    this.parts.push(
      `<image x="${n2(b.x)}" y="${n2(b.y)}" width="${n2(b.w)}" height="${n2(b.h)}" ` +
        `preserveAspectRatio="none" xlink:href="${dotsUrl(bins, groups, paper, b.w)}"/>`,
    );
  }

  picture(b: Box, draw: (fine: number) => HTMLCanvasElement): void {
    this.parts.push(
      `<image x="${n2(b.x)}" y="${n2(b.y)}" width="${n2(b.w)}" height="${n2(b.h)}" ` +
        `preserveAspectRatio="none" xlink:href="${draw(SHADED).toDataURL("image/png")}"/>`,
    );
  }

  rect(b: Box, style: ShapeStyle): void {
    this.parts.push(
      `<rect x="${n2(b.x)}" y="${n2(b.y)}" width="${n2(b.w)}" height="${n2(b.h)}" ${SvgPainter.look(style)}/>`,
    );
  }

  path(pts: Point[], style: ShapeStyle, close = false): void {
    if (pts.length < 2) return;
    const d = pts.map((p) => `${n2(p[0])},${n2(p[1])}`).join(" ");
    this.parts.push(`<${close ? "polygon" : "polyline"} points="${d}" ${SvgPainter.look(style)}/>`);
  }

  text(x: number, y: number, s: string, t: TextStyle): void {
    if (!s) return;
    const anchor = t.ha === "c" ? "middle" : t.ha === "r" ? "end" : "start";
    const angle = angleOf(t);
    const at = angle
      ? `transform="translate(${n2(x)},${n2(y)}) rotate(${n2((angle * 180) / Math.PI)})" y="${n2(drop(t))}"`
      : `x="${n2(x)}" y="${n2(y + drop(t))}"`;
    const paint = t.outline
      ? `fill="none" stroke="${esc(t.outline.color)}" stroke-width="${n2(t.outline.width)}" ` +
        `stroke-linejoin="round" opacity="${t.outline.alpha}"`
      : `fill="${esc(t.color)}"`;
    this.parts.push(
      `<text ${at} font-family="${FONT_STACK}" font-size="${n2(t.size)}"` +
        `${t.bold ? ' font-weight="700"' : ""} ${paint} text-anchor="${anchor}" ` +
        `xml:space="preserve">${esc(s)}</text>`,
    );
  }

  /** 画面の <svg> の中に置く分だけ。 */
  inner(): string {
    return this.parts.join("");
  }

  /** 大きさは pt で書く（Illustrator などで、PDF と同じ大きさに開く）。 */
  done(): string {
    const { width: w, height: h } = this;
    return (
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
      `width="${n2(w * 0.75)}pt" height="${n2(h * 0.75)}pt" viewBox="0 0 ${n2(w)} ${n2(h)}">\n` +
      `${this.parts.join("\n")}\n</svg>\n`
    );
  }
}

// ---------------------------------------------------------------------------
/**
 * PDF 用に「描くもの」を並べるだけ。PDF にするのはサーバ（backend/core/pdf.py）で、
 * 文字に使った書体もそこで埋め込む。
 */
export class ScenePainter implements Painter {
  private readonly pages: PdfScene["pages"] = [];
  private readonly images: string[] = [];
  private ops: unknown[][] = [];

  /** 次のページを始める。 */
  page(width: number, height: number): void {
    this.ops = [];
    this.pages.push({ width, height, ops: this.ops });
  }

  dots(bins: number, groups: readonly Dots[], paper: string | null, b: Box): void {
    this.ops.push(["image", b.x, b.y, b.w, b.h, this.images.push(dotsUrl(bins, groups, paper, b.w)) - 1]);
  }

  picture(b: Box, draw: (fine: number) => HTMLCanvasElement): void {
    this.ops.push(["image", b.x, b.y, b.w, b.h, this.images.push(draw(SHADED).toDataURL("image/png")) - 1]);
  }

  rect(b: Box, s: ShapeStyle): void {
    this.ops.push(["rect", b.x, b.y, b.w, b.h, hex(s.fill), hex(s.stroke), s.width ?? 1, s.alpha ?? 1]);
  }

  path(pts: Point[], s: ShapeStyle, close = false): void {
    if (pts.length < 2) return;
    const flat = pts.flatMap(([x, y]) => [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000]);
    this.ops.push(["path", flat, close, hex(s.fill), hex(s.stroke), s.width ?? 1, s.alpha ?? 1]);
  }

  text(x: number, y: number, s: string, t: TextStyle): void {
    if (!s) return;
    const [dy, angle] = [drop(t), t.angle ?? !!t.turn];
    const [sin, cos] = angle === true ? [-1, 0] : [Math.sin(Number(angle)), Math.cos(Number(angle))];
    this.ops.push([
      "text", x - sin * dy, y + cos * dy, t.ha ?? "l", t.size, hex(t.color),
      !!t.bold, angle, s, textWidth(s, t.size, t.bold),
      ...(t.outline ? [[hex(t.outline.color), t.outline.width, t.outline.alpha]] : []),
    ]);
  }

  done(title: string): PdfScene {
    return { title, pages: this.pages, images: this.images };
  }
}
