/** 図の書き出し（PDF・PNG・SVG）。ワークシートのページも、単一プロットも、ここを通る。 */
import api from "../api/client.ts";
import { computePageLayout, drawPage } from "../layout/exportPage.ts";
import type { PageOptions, PageTile } from "../layout/exportPage.ts";
import { buildPageTiles } from "../layout/pageExport.ts";
import type { PageContext } from "../layout/pageExport.ts";
import { CanvasPainter, ScenePainter, SvgPainter } from "../layout/painter.ts";
import type { Painter } from "../layout/painter.ts";
import type { PlotData } from "../render/plotData.ts";
import { withDpi } from "../render/png.ts";
import type { Pose } from "../render/relief/camera.ts";
import { lookOf, useDisplayStore } from "./display.ts";
import { documentName, exclusive, useDocumentStore } from "./document.ts";
import { deliver, safe } from "./exports.ts";
import { useGateStore } from "./gates.ts";
import { gateMapsNow } from "./gateScope.ts";
import { emptyTile } from "../layout/tiles.ts";
import type { Tile } from "../layout/tiles.ts";
import { useOrbit } from "./orbit.ts";
import { ALL_SAMPLES, currentEnv, planPlot, tileProblem } from "./plotRequest.ts";
import { usePrefs } from "./prefs.ts";
import { samplesInOrder } from "./sampleGroups.ts";
import { displayName, useSessionStore } from "./session.ts";
import { fetchPlots } from "./tileFetch.ts";

export type FigureFormat = "pdf" | "png" | "svg";

export interface FigurePage {
  /** 並び順のタイル。 */
  tiles: Tile[];
  cols: number;
  /** サンプルを決めていないタイルが描くサンプル。 */
  sampleId: string | null;
  /** 単一プロットのときだけ: 立体の図を傾ける向き。真上からなら null。 */
  pose?: Pose | null;
}

/** 単一プロットの画面を、タイル1枚のページとして見る。 */
export function singlePlotPage(): FigurePage | null {
  const { plot } = useDisplayStore.getState();
  const sampleId = useSessionStore.getState().activeSampleId;
  if (!sampleId || !plot.xChannel) return null;
  const { xChannel, yChannel, gateId, mode, xRangeMode, yRangeMode, extras } = plot;
  return {
    tiles: [emptyTile({ sampleId, xChannel, yChannel, gateId, mode, xRangeMode, yRangeMode, extras })],
    cols: 1,
    sampleId,
    pose: plot.relief ? useOrbit.getState().pose : null,
  };
}

/** 同じページを、サンプルの数だけ。1枚も描けないサンプル（軸の列が無いなど）は除く。 */
export function everySample(page: FigurePage): FigurePage[] {
  const gatesOf = gateMapsNow();
  const own = page.tiles.filter((t) => !t.sampleId && !t.extras.pool);
  if (!own.length) return [page];
  return samplesInOrder()
    .filter((s) => own.some((t) => !tileProblem(t, s, gatesOf(s.sample_id))))
    .map((s) => ({ ...page, sampleId: s.sample_id }));
}

// ---------------------------------------------------------------------------
async function fetchPage(page: FigurePage): Promise<Record<string, PlotData>> {
  const env = currentEnv();
  const { samples } = useSessionStore.getState();
  const gatesOf = gateMapsNow();
  const plans = page.tiles.map((t) => planPlot(t, t.sampleId ?? page.sampleId, env, samples, gatesOf, false));
  const ready = plans.flatMap(({ id, job }) => (job ? [{ id, job }] : []));
  const got = await fetchPlots(ready.map((p) => p.job));
  return {
    ...Object.fromEntries(plans.map((p): [string, PlotData] =>
      [p.id, { grid: null, hist: null, loading: false, err: p.problem ?? "軸が決まっていません" }])),
    ...Object.fromEntries(ready.map((p, i) => [p.id, got[i]!])),
  };
}

/** そのページで描くサンプルが1つだけなら、その名前。 */
function onlySample(page: FigurePage): string | null {
  const ids = new Set(page.tiles.map((t) => (t.extras.pool ? ALL_SAMPLES : (t.sampleId ?? page.sampleId))));
  if (ids.size !== 1) return null;
  if (ids.has(ALL_SAMPLES)) return ALL_SAMPLES;
  const s = useSessionStore.getState().samples.find((x) => ids.has(x.sample_id));
  return s ? displayName(s) : null;
}

async function compose(page: FigurePage): Promise<{ tiles: PageTile[]; options: PageOptions }> {
  const { counts } = useGateStore.getState();
  const ctx: PageContext = {
    data: await fetchPage(page),
    gatesOf: gateMapsNow(),
    counts,
    samples: useSessionStore.getState().samples,
    activeSampleId: page.sampleId,
    env: currentEnv(),
    look: lookOf(useDisplayStore.getState().plot),
    pose: page.pose,
  };
  const heading = usePrefs.getState().figureHeading;
  const sample = onlySample(page);
  const several = page.tiles.length > 1;
  return {
    // サンプル名は、ページで1つなら見出しに1回だけ。混ざっていればタイルごとに書く
    tiles: buildPageTiles(ctx, page.tiles, heading && !(sample && several)),
    options: {
      cols: page.cols,
      title: heading && several
        ? (sample ?? documentName(useDocumentStore.getState().status) ?? undefined)
        : undefined,
      footer: heading ? new Date().toLocaleString("ja-JP") : undefined,
    },
  };
}

// ---------------------------------------------------------------------------
/** 1ページに描くもの。形式によらず、同じ手順で描く。 */
export interface Drawing {
  width: number;
  height: number;
  draw: (p: Painter) => void;
}

/** canvas の1辺の上限。超えるなら、入るところまで粗くする。 */
const MAX_SIDE = 16000;

function toPng({ width, height, draw }: Drawing): Blob {
  const dpi = Math.min(usePrefs.getState().figureDpi, (96 * MAX_SIDE) / Math.max(width, height));
  const p = new CanvasPainter(width, height, dpi / 96);
  draw(p);
  // toBlob は、ブラウザの手が空くまで数秒待たされることがある
  const [, data] = p.g.canvas.toDataURL("image/png").split(",");
  if (!data) throw new Error("図が大きすぎて PNG にできません。解像度を下げるか、PDF にしてください。");
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return new Blob([withDpi(bytes, dpi)], { type: "image/png" });
}

/**
 * 図を作って保存する。複数ページにできるのは PDF だけ。`pages` は、そのページを描く直前に呼ぶ。
 * 描けないところがあれば、`warn` の返す文を出す。
 */
async function saveDrawings(
  format: FigureFormat,
  pages: (() => Drawing | Promise<Drawing>)[],
  stem: string,
  warn?: () => string | null,
): Promise<void> {
  if (!pages.length) return;
  const kind = format.toUpperCase();
  await exclusive(`${kind} を書き出しています`, `${kind} を書き出せませんでした`, async (progress) => {
    let blob: Blob;
    if (format === "pdf") {
      const p = new ScenePainter();
      for (const [i, make] of pages.entries()) {
        progress(i, pages.length);
        const { width, height, draw } = await make();
        p.page(width, height);
        draw(p);
      }
      blob = await api.exports.pdf(p.done(stem));
    } else {
      const page = await pages[0]!();
      if (format === "png") blob = toPng(page);
      else {
        const p = new SvgPainter(page.width, page.height);
        page.draw(p);
        blob = new Blob([p.done()], { type: "image/svg+xml;charset=utf-8" });
      }
    }
    void deliver(blob, `${safe(stem)}.${format}`, warn?.());
  });
}

/** ワークシートのページ・単一プロットを、図にして保存する。 */
export async function exportFigure(format: FigureFormat, pages: FigurePage[], stem: string): Promise<void> {
  const missing = new Set<string>();
  const make = (page: FigurePage) => async (): Promise<Drawing> => {
    const { tiles, options } = await compose(page);
    for (const t of tiles) if (!t.content) missing.add(`${t.title}: ${t.note}`);
    const lay = computePageLayout(tiles, options);
    return { width: lay.width, height: lay.height, draw: (p) => drawPage(p, tiles, lay, options) };
  };
  await saveDrawings(format, pages.filter((p) => p.tiles.length).map(make), stem, () =>
    missing.size ? `描けなかったプロットがあります（${[...missing].join("、")}）` : null);
}

/** 統計のグラフを、図にして保存する。 */
export const exportDrawing = (format: FigureFormat, drawing: Drawing, stem: string): Promise<void> =>
  saveDrawings(format, [() => drawing], stem);
