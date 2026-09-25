/**
 * レイアウト画面 → 1ページの図（PNG / SVG / PDF）への橋渡し。
 *
 * ★2系統ある。版面（余白・タイル寸法・プロットを正方形にする規則）も
 *   プロットに焼く文字（"81.4% of Cells" など）も **shared/axis-ticks.json / shared/page-layout.json**
 *   1本から出すので、どちらの経路でも同じ図・同じ文字になる。
 *   ここで既定値を書くと（かつて tile_height に 300 と書いていたように）
 *   サーバの既定を黙って上書きして、経路ごとに形が変わる。
 *   1. **ブラウザ側**（layout/exportPage.ts）… いま画面に出ている密度ラスタを
 *      そのまま焼く。配色・背景・ズーム・ドット/等高線の切替まで見たまま出る。PNG / SVG。
 *   2. **サーバ側**（POST /api/export/page）… 仕様だけ送って Pillow で合成する。
 *      PDF はこちらだけ。ブラウザに canvas が無くても出る。
 *
 * ここは「ストアのタイル + 取得済みの描画データ」を、それぞれの入力に写すだけ。
 * 描画そのものは exportPage.ts / backend/api/export_page.py が持つ。
 */
import {
  DEFAULT_TILE_HEIGHT,
  DEFAULT_TILE_WIDTH,
  computePageLayout,
  exportPagePng,
  exportPageSvg,
} from "./exportPage.ts";
import type { PageOptions, PageTile, TileAxis } from "./exportPage.ts";
import RENDER_SPEC from "../render/spec.ts";
import type { GridData, HistData, PlotData } from "../components/PlotView.tsx";
import type { Tile } from "../store/layout.ts";
import { tileTitle } from "../store/layout.ts";
import type {
  DisplaySpec,
  ExportPageRequest,
  ExportPageTileRequest,
  Gate,
  GateCounts,
  SampleMeta,
} from "../api/types.ts";
import {
  backgroundCss,
  plotInk,
  rankGridToImageData,
} from "../render/colormap.ts";
import type { Background, Colormap } from "../render/colormap.ts";
import {
  drawContours,
  drawDots,
  drawGrid,
  drawHistogram,
  paintBehind,
} from "../render/canvas.ts";
import { gateColorOf } from "../components/GateLayer.tsx";
import { fallbackDisplayRange } from "../store/display.ts";
import { channelLabel } from "../store/labels.ts";

const DEFAULT_SPEC: DisplaySpec = { type: "linear", T: 262144 };

export interface PageContext {
  tiles: Tile[];
  /** tile.id -> 取得済みの描画データ（LayoutView が持っているもの）。 */
  data: Record<string, PlotData>;
  gates: Gate[];
  samples: SampleMeta[];
  /** sample_id -> gate_id -> 件数。 */
  counts: Record<string, Record<string, GateCounts>>;
  activeSampleId: string | null;
  specs: Record<string, DisplaySpec>;
  /**
   * ページを組む列数。
   * ★列数の UI は廃止したので、**画面で実測した列数**を渡すこと
   *   （自動整列なら grid の auto-fill が作った列数、自由配置なら
   *   store/layout.ts の `flowOrder` が数えた「いちばん多い行の枚数」）。
   *   見た目と書き出しが食い違わないようにするための唯一の根拠。
   */
  columns: number;
  colormap: Colormap;
  /** LUT を逆順にする。 */
  colormapReverse?: boolean;
  /** プロットの背景（白 / 黒。種別を問わず効く）。既定は light。 */
  background?: Background;
  showOutliers: boolean;
  bins: number | "auto";
  sigma: number;
  compKey: string | null;
  title?: string | null;
  footer?: string | null;
  /** 出力倍率（1 / 2 / 4）。 */
  scale?: number;
  tileWidth?: number;
  tileHeight?: number;
}

function sampleOf(ctx: PageContext, t: Tile): string | null {
  return t.sampleId ?? ctx.activeSampleId;
}

function specOf(ctx: PageContext, ch: string | null): DisplaySpec {
  return (ch && ctx.specs[ch]) || DEFAULT_SPEC;
}

/**
 * 軸ラベル。★画面と同じ表示名を焼く（store/labels.ts が一次情報）。
 * $PnS はこのパネルでは $PnN と同値で役に立たないので使わない。
 */
function labelOf(sample: SampleMeta | null, ch: string | null): string {
  if (!ch) return "";
  return channelLabel(ch, sample?.sample_id ?? null);
}

/**
 * そのタイルに重ねるゲート。
 * `overlayGateIds` が無ければ「描いている母集団の直下の子ゲート」
 * （＝ PlotView / GateOutlines と同じ既定）。
 */
export function overlayGatesOf(ctx: PageContext, t: Tile): Gate[] {
  const sid = sampleOf(ctx, t);
  const applies = (g: Gate) => {
    const a = g.applies_to;
    if (!a || a === "all") return true;
    if (Array.isArray(a)) return !!sid && a.includes(sid);
    return a === sid;
  };
  if (t.overlayGateIds && t.overlayGateIds.length) {
    const want = new Set(t.overlayGateIds);
    return ctx.gates.filter((g) => want.has(g.id) && applies(g));
  }
  return ctx.gates.filter(
    (g) =>
      g.type !== "boolean" &&
      (g.parent ?? null) === (t.gateId ?? null) &&
      applies(g),
  );
}

// ---------------------------------------------------------------------------
// プロットに焼く文字（shared/axis-ticks.json / shared/page-layout.json の annotations）
//
// ★サーバ（backend/api/export_page.py の _tile_headings / _draw_tile）と
//   **1文字も違ってはいけない**。違うと PNG/SVG と PDF で本文が変わるだけでなく、
//   文字幅が変わってゲート名の衝突回避（下にずらす回数）まで変わる。
// ---------------------------------------------------------------------------
const ANN = RENDER_SPEC.annotations;

function fillTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
}

function pctText(pct: number): string {
  return pct.toFixed(ANN.pct_decimals);
}

/**
 * 「◯% of ここ」の母集団名。サーバの解決順をそのまま写す:
 *   親ゲートが引ける → その名前（名前が空なら id） / 親が無い（ルート直下）→ "all"
 *   親 id が木に無い → "parent"（この語をそのまま焼くのはここだけ）
 */
export function parentLabelOf(gates: Gate[], gateId: string | null): string {
  const gate = gateId ? gates.find((g) => g.id === gateId) : null;
  const parentId = gate ? (gate.parent ?? null) : null;
  if (!parentId) return ANN.parent_root_name;
  const parent = gates.find((g) => g.id === parentId);
  if (!parent) return ANN.parent_unknown_name;
  return parent.name || parentId;
}

/** プロット右上に重ねる行（n と %）。 */
export function statsLines(
  ctx: PageContext,
  t: Tile,
  d: PlotData | undefined,
): string[] {
  const out: string[] = [];
  const sid = sampleOf(ctx, t);
  const n =
    d?.grid?.nEvents ??
    (d?.hist ? d.hist.counts.reduce((a, b) => a + b, 0) : null);
  // ★桁区切りはロケールで変わらない形にする（サーバは常に f"{n:,}" のカンマ）。
  //   素の toLocaleString() だと de-DE のブラウザで "3.149" になり PDF と食い違う。
  if (n != null) out.push(`n = ${n.toLocaleString("en-US")}`);
  const c = sid && t.gateId ? ctx.counts[sid]?.[t.gateId] : null;
  if (c) {
    out.push(
      fillTemplate(ANN.stats_pct_of, {
        pct: pctText(c.pct_parent),
        parent: parentLabelOf(ctx.gates, t.gateId),
      }),
    );
  }
  return out;
}

/**
 * 重ねたゲートの輪郭に添える名前。件数が取れているなら **% を付ける**
 * （サーバは "Live 81.4%" と焼くのに、こちらは "Live" だけだった）。
 */
export function gateLabelsOf(
  ctx: PageContext,
  t: Tile,
  gates: Gate[],
): Record<string, string> {
  const sid = sampleOf(ctx, t);
  const counts = sid ? ctx.counts[sid] : undefined;
  const out: Record<string, string> = {};
  for (const g of gates) {
    const name = g.name || g.id || "";
    const c = counts?.[g.id];
    out[g.id] = c
      ? fillTemplate(ANN.gate_label, { name, pct: pctText(c.pct_parent) })
      : name;
  }
  return out;
}

/**
 * ヒストグラムの縦軸（イベント数）。
 *
 * ★`range` は **display space**。linear 軸の display space は `(x-A)/(T-A)`
 *   すなわち 0..1 に正規化された値なので、`[0, max]` ではなく `[0, 1]` を渡す
 *   （`[0, max]` にすると目盛が inverse で max 倍されて 2,000 が 4M になる）。
 *   drawHistogram は最大値が枠いっぱいになるように描くので、これで一致する。
 */
function countAxis(max: number): TileAxis {
  const top = max > 0 ? max : 1;
  return {
    channel: "count",
    label: "イベント数",
    display: { type: "linear", T: top },
    range: [0, 1],
  };
}

// ---------------------------------------------------------------------------
// ブラウザ側の書き出し
// ---------------------------------------------------------------------------
function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

/**
 * 黒背景をラスタに焼き込む（白は透明のまま = 用紙の白が透ける）。
 *
 * ★白まで焼かないのは、密度の既存の書き出しを1画素も変えないため。
 * ★密度は配色（rankGridToImageData）が空ビンを既に黒で塗っているので
 *   ここは実質何もしない。散布・等高線・ヒストグラムのための処理。
 */
function bakeBackground(ctx: CanvasRenderingContext2D, background: Background): void {
  if (background === "dark") paintBehind(ctx, backgroundCss("dark"));
}

/**
 * グリッド1枚 → プロット領域の実画素のラスタ（画面と同じ描き方）。
 *
 * ★背景（白 / 黒）は**種別を問わず**効かせる。画面（PlotView）と同じ規則。
 *   線と点は背景ごとのインク（render/colormap.ts の plotInk）で描く。
 */
function rasterOfGrid(
  grid: GridData,
  mode: Tile["mode"],
  w: number,
  h: number,
  cmap: Colormap,
  showOutliers: boolean,
  reverse = false,
  background: Background = "light",
): HTMLCanvasElement | null {
  const c = makeCanvas(w, h);
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  const ink = plotInk(background);
  if (mode === "dot") {
    drawDots(ctx, grid.counts, grid.bins, ink.dot);
  } else if (mode === "contour") {
    drawContours(ctx, grid.rank, grid.bins, undefined, ink.contour);
  } else {
    const img = rankGridToImageData(grid.rank, grid.bins, cmap, {
      reverse,
      background,
    });
    drawGrid(ctx, img, showOutliers ? grid.outliers : [], ink.outlier);
  }
  bakeBackground(ctx, background);
  return c;
}

function rasterOfHist(
  hist: HistData,
  w: number,
  h: number,
  background: Background = "light",
): HTMLCanvasElement | null {
  const c = makeCanvas(w, h);
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  const ink = plotInk(background);
  drawHistogram(ctx, hist.counts, { fill: ink.histFill, stroke: ink.histStroke });
  bakeBackground(ctx, background);
  return c;
}

export interface PageBuild {
  tiles: PageTile[];
  options: PageOptions;
  /** 描けなかったタイルの理由（画面にそのまま出す）。 */
  skipped: string[];
}

/**
 * ストアのタイル → exportPage.ts の PageTile[]。
 *
 * ★ラスタはページ版面が決まってからでないと実画素が分からないので、
 *   いったん source=null で組んでから computePageLayout を通し、
 *   返ってきた plot.w / plot.h でもう一度描き直す（1:1 になる）。
 */
export function buildPageTiles(ctx: PageContext): PageBuild {
  const skipped: string[] = [];
  const usable: { t: Tile; d: PlotData }[] = [];

  for (const t of ctx.tiles) {
    const d = ctx.data[t.id];
    const name = tileTitle(t, ctx.gates);
    if (!d || (!d.grid && !d.hist)) {
      skipped.push(`${name}: 描画データが無い（読み込み中 or エラー）`);
      continue;
    }
    if (!t.xChannel) {
      skipped.push(`${name}: X 軸が未設定`);
      continue;
    }
    if (t.mode !== "hist" && !t.yChannel) {
      skipped.push(`${name}: Y 軸が未設定`);
      continue;
    }
    usable.push({ t, d });
  }

  const options: PageOptions = {
    cols: Math.max(1, ctx.columns),
    scale: ctx.scale ?? 2,
    // ★既定はサーバと同じ値（shared/axis-ticks.json / shared/page-layout.json）。ここで 300 を既定にすると
    //   サーバの 316（プロットが正方形になる高さ）を黙って上書きしてしまう。
    tileWidth: ctx.tileWidth ?? DEFAULT_TILE_WIDTH,
    tileHeight: ctx.tileHeight ?? DEFAULT_TILE_HEIGHT,
    title: ctx.title ?? undefined,
    footer: ctx.footer ?? undefined,
    arrows: true,
  };

  const shells: PageTile[] = usable.map(({ t, d }, i) => {
    const sid = sampleOf(ctx, t);
    const sample = ctx.samples.find((s) => s.sample_id === sid) ?? null;
    const xSpec = specOf(ctx, t.xChannel);
    const ySpec = specOf(ctx, t.yChannel);
    const gates = overlayGatesOf(ctx, t);
    const colors: Record<string, string> = {};
    for (const g of gates) colors[g.id] = gateColorOf(g, ctx.gates);

    const xRange: [number, number] =
      d.grid?.xRange ?? d.hist?.range ?? t.xRange ?? fallbackDisplayRange(xSpec);
    const yAxis: TileAxis =
      t.mode === "hist"
        ? countAxis(d.hist ? Math.max(0, ...d.hist.counts) : 1)
        : {
            channel: t.yChannel!,
            label: labelOf(sample, t.yChannel),
            display: ySpec,
            range: d.grid?.yRange ?? t.yRange ?? fallbackDisplayRange(ySpec),
          };

    return {
      source: null,
      x: {
        channel: t.xChannel!,
        label: labelOf(sample, t.xChannel),
        display: xSpec,
        range: xRange,
      },
      y: yAxis,
      title: tileTitle(t, ctx.gates),
      subtitle: sample ? (sample.tube_name ?? sample.sample_id) : undefined,
      stats: statsLines(ctx, t, d),
      gates,
      gateLabels: gateLabelsOf(ctx, t, gates),
      gateColors: colors,
      // 背景は種別を問わず効く（PlotView と同じ規則）
      darkPlot: (ctx.background ?? "light") === "dark",
      // 直前のタイルで重ねたゲートが、この枚の母集団になっているときだけ矢印。
      // （枝分かれでつながっていない2枚を線で結ぶと嘘になる）
      arrowFromPrev:
        i > 0 &&
        !!t.gateId &&
        overlayGatesOf(ctx, usable[i - 1].t).some((g) => g.id === t.gateId),
    } satisfies PageTile;
  });

  if (!shells.length) return { tiles: shells, options, skipped };

  // ★版面を先に決めて、その実画素でラスタを作る
  const layout = computePageLayout(shells, options);
  shells.forEach((pt, i) => {
    const { t, d } = usable[i];
    const box = layout.tiles[i].plot;
    if (t.mode === "hist" && d.hist) {
      pt.source = rasterOfHist(d.hist, box.w, box.h, ctx.background ?? "light");
    } else if (d.grid) {
      pt.source = rasterOfGrid(
        d.grid,
        t.mode,
        box.w,
        box.h,
        ctx.colormap,
        ctx.showOutliers,
        ctx.colormapReverse ?? false,
        ctx.background ?? "light",
      );
    }
  });

  return { tiles: shells, options, skipped };
}

export async function exportLayoutPng(ctx: PageContext): Promise<{
  blob: Blob;
  skipped: string[];
}> {
  const { tiles, options, skipped } = buildPageTiles(ctx);
  if (!tiles.length) throw new Error("書き出せるタイルが1枚もありません。");
  return { blob: await exportPagePng(tiles, options), skipped };
}

export function exportLayoutSvg(ctx: PageContext): {
  svg: string;
  skipped: string[];
} {
  const { tiles, options, skipped } = buildPageTiles(ctx);
  if (!tiles.length) throw new Error("書き出せるタイルが1枚もありません。");
  return { svg: exportPageSvg(tiles, options), skipped };
}

// ---------------------------------------------------------------------------
// サーバ側の書き出し（PDF はこちら）
// ---------------------------------------------------------------------------
/**
 * サーバ側 PNG/PDF 合成に渡す配色の指定は
 * {@link ColormapRequestFields}（api/types.ts）に移した。
 * `ExportPageTileRequest` が最初から持っているので交差型は要らないが、
 * 名前を使っている箇所のために別名だけ残す。
 *
 * ★サーバの `PageTileRequest` は `extra="forbid"` なので、サーバが古いと
 *   422 になる → 呼び出し側（LayoutView）は 422 を受けたら
 *   {@link stripColormapFields} で落として1回だけ投げ直す。
 */
export type ExportPageTileRequestWithColormap = ExportPageTileRequest;

/** 配色キーを落としたボディ（サーバが古いときのフォールバック）。 */
export function stripColormapFields(req: ExportPageRequest): ExportPageRequest {
  return {
    ...req,
    tiles: req.tiles.map((t) => {
      const {
        cmap: _c,
        reverse: _r,
        background: _b,
        ...rest
      } = t as ExportPageTileRequestWithColormap;
      return rest as ExportPageTileRequest;
    }),
  };
}

/**
 * ストアのタイル → POST /api/export/page のボディ。
 *
 * ★サーバ側は 2D プロットだけを扱う（PageTileRequest は x/y 必須）。
 *   1次元ヒストグラムのタイルは落として理由を返す。
 * ★配色・反転・背景も送る。サーバ側 PNG が flowjo 決め打ちで焼かれると
 *   画面と書き出しで色が食い違う（このリリースで直した不具合）。
 */
export function buildExportPageRequest(
  ctx: PageContext,
  format: "png" | "svg" | "pdf",
): { req: ExportPageRequest; skipped: string[] } {
  const skipped: string[] = [];
  const tiles: ExportPageTileRequestWithColormap[] = [];

  for (const t of ctx.tiles) {
    const name = tileTitle(t, ctx.gates);
    const sid = sampleOf(ctx, t);
    if (!sid) {
      skipped.push(`${name}: サンプルが未選択`);
      continue;
    }
    if (t.mode === "hist" || !t.yChannel) {
      skipped.push(`${name}: 1次元ヒストグラムはサーバ書き出しに未対応`);
      continue;
    }
    if (!t.xChannel) {
      skipped.push(`${name}: X 軸が未設定`);
      continue;
    }
    const sample = ctx.samples.find((s) => s.sample_id === sid) ?? null;
    const d = ctx.data[t.id];
    tiles.push({
      sample_id: sid,
      x: {
        channel: t.xChannel,
        display: specOf(ctx, t.xChannel),
        range: d?.grid?.xRange ?? t.xRange ?? null,
        range_space: "display",
      },
      y: {
        channel: t.yChannel,
        display: specOf(ctx, t.yChannel),
        range: d?.grid?.yRange ?? t.yRange ?? null,
        range_space: "display",
      },
      gate_id: t.gateId,
      bins: ctx.bins,
      sigma: ctx.sigma,
      comp_key: ctx.compKey,
      show_outliers: ctx.showOutliers,
      // ★画面と同じ配色でサーバに焼かせる（shared/colormaps.json の id）。
      //   background は "auto" ではなく **画面で解決済みの値**を送る
      //   （ユーザが推奨背景を上書きしていてもサーバが同じ色で焼く）。
      cmap: ctx.colormap,
      reverse: ctx.colormapReverse ?? false,
      background: ctx.background ?? "light",
      title: name,
      subtitle: sample ? (sample.tube_name ?? sample.sample_id) : null,
      x_label: labelOf(sample, t.xChannel),
      y_label: labelOf(sample, t.yChannel),
      // null なら子ゲートを自動。明示指定があればそれだけ描く。
      gate_ids: t.overlayGateIds ?? null,
      show_gates: true,
      show_stats: true,
    });
  }

  return {
    req: {
      tiles,
      cols: Math.max(1, ctx.columns),
      // ★サーバ既定と同じ値を明示的に送る（shared/axis-ticks.json / shared/page-layout.json）。
      //   300 を送るとサーバが正方形プロット用に導出した 316 を上書きしてしまい、
      //   PDF とブラウザ PNG で図の形が変わる。
      tile_width: ctx.tileWidth ?? DEFAULT_TILE_WIDTH,
      tile_height: ctx.tileHeight ?? DEFAULT_TILE_HEIGHT,
      dpi_scale: ctx.scale ?? 2,
      format,
      title: ctx.title ?? null,
      footer: ctx.footer ?? null,
      show_arrows: true,
    },
    skipped,
  };
}
