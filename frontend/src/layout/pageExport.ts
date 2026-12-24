/**
 * ワークシートのタイル → 図の1枚（layout/exportPage.ts の PageTile）。
 * 画面と同じデータ・配色・背景・範囲で描く。
 */
import type { Gate, GateCounts, SampleMeta } from "../api/types.ts";
import { gateColorOf, gateText, hasShape, populationName } from "../lib/gates.ts";
import { gateInk } from "../render/colormap.ts";
import { countOf } from "../render/plotData.ts";
import type { PlotData } from "../render/plotData.ts";
import type { Pose } from "../render/relief/camera.ts";
import { hasPlane } from "../store/display.ts";
import { fallbackDisplayRange } from "../lib/ranges.ts";
import { gateApplies } from "../store/gates.ts";
import { channelLabel } from "../store/labels.ts";
import type { Tile } from "./tiles.ts";
import { pooledCounts } from "../store/gateCounts.ts";
import { ALL_SAMPLES, drawnOf, overlayOf } from "../store/plotRequest.ts";
import type { PlotEnv } from "../store/plotRequest.ts";
import { displayName } from "../store/session.ts";
import type { PageTile, TileAxis } from "./exportPage.ts";
import { legendOf } from "./legend.ts";
import { contentOf, countAxisOf } from "./plotContent.ts";
import type { PlotContent, PlotLook } from "./plotContent.ts";

export interface PageContext {
  /** tile.id → 描くデータ。 */
  data: Record<string, PlotData>;
  /** そのサンプルで使う形にしたゲート。 */
  gatesOf: (sampleId: string | null) => ReadonlyMap<string, Gate>;
  samples: SampleMeta[];
  /** sample_id → gate_id → 件数。 */
  counts: Record<string, Record<string, GateCounts>>;
  /** サンプルを決めていないタイルが描くサンプル。 */
  activeSampleId: string | null;
  env: PlotEnv;
  look: PlotLook;
  /** 単一プロットのときだけ: 立体の図を傾ける向き。真上からなら null。 */
  pose?: Pose | null;
}

const drawn = (ctx: PageContext, t: Tile) =>
  drawnOf(t, t.sampleId ?? ctx.activeSampleId, ctx.samples, ctx.gatesOf);

/** その図に出す件数（まとめて描く図なら、合計）。 */
function countsOf(ctx: PageContext, t: Tile): Record<string, GateCounts> | undefined {
  const { sampleId, pool } = drawn(ctx, t);
  return pool
    ? pooledCounts([...ctx.gatesOf(null).values()], ctx.counts, ctx.samples, pool)
    : ctx.counts[sampleId ?? ""];
}

/** そのタイルに重ねるゲート（指定が無ければ、描いている集団のすぐ下のゲート）。 */
export function overlayGatesOf(ctx: PageContext, t: Tile): Gate[] {
  const sid = drawn(ctx, t).sampleId;
  const extra = new Set(t.overlayGateIds);
  return [...ctx.gatesOf(sid).values()].filter((g) =>
    gateApplies(g, sid) &&
    (extra.has(g.id) || (hasShape(g) && (g.parent ?? null) === (t.gateId ?? null))));
}

// ---------------------------------------------------------------------------
// プロットに重ねる文字
// ---------------------------------------------------------------------------
/** 「◯% of ここ」の集団の名前。すぐ上が全イベントなら "all"。 */
export function parentLabelOf(gates: readonly Gate[], gateId: string | null): string {
  const parent = gates.find((g) => g.id === gateId)?.parent;
  if (!parent) return "all";
  return gates.find((g) => g.id === parent)?.name || parent;
}

/** プロットの右上に重ねる行（n と %）。 */
export function statsLines(ctx: PageContext, t: Tile, d: PlotData | undefined): string[] {
  const n = countOf(d);
  const c = t.gateId ? countsOf(ctx, t)?.[t.gateId] : undefined;
  return [
    // 桁区切りは、使っている言語によらずカンマ
    ...(n == null ? [] : [`n = ${n.toLocaleString("en-US")}`]),
    ...(c ? [`${c.pct_parent.toFixed(1)}% of ${parentLabelOf([...ctx.gatesOf(null).values()], t.gateId)}`] : []),
  ];
}

/** ワークシートの並び順のタイルを、図の並びにする。描けない1枚は、枠と理由を残す。 */
export function buildPageTiles(ctx: PageContext, tiles: Tile[], subtitles: boolean): PageTile[] {
  const all = [...ctx.gatesOf(null).values()]; // 名前・色・親は、どのサンプルでも同じ
  return tiles.map((t, i): PageTile => {
    const { sampleId: sid, pool } = drawn(ctx, t);
    const sample = ctx.samples.find((s) => s.sample_id === sid) ?? null;
    const d = ctx.data[t.id];
    const picture = d && !d.err ? {
      hist: d.hist, plate: d.plate, heat: d.heat, density: d.grid, dot: d.grid, contour: d.grid,
    }[t.mode] : null;
    const over = overlayOf(t, sid, ctx.env, ctx.samples, ctx.gatesOf);
    const content = picture ? contentOf(t.mode, d!, over, ctx.look, (ch) => channelLabel(ch, sid)) : null;
    const counts = countsOf(ctx, t);
    const xSpec = ctx.env.specOf(t.xChannel, sid);
    const ySpec = ctx.env.specOf(t.yChannel, sid);
    return {
      content,
      pose: ctx.pose,
      note: picture ? undefined : (d?.note ?? d?.err ?? "データがありません"),
      x: t.mode === "heat" ? BARE_AXIS : {
        channel: t.xChannel ?? "",
        label: channelLabel(t.xChannel, sid),
        display: xSpec,
        range: d?.grid?.xRange ?? d?.hist?.range ?? d?.plate?.range ?? t.xRange ?? fallbackDisplayRange(xSpec),
      },
      y:
        !hasPlane(t.mode)
          ? BARE_AXIS
          : t.mode === "hist"
          ? countAxis(content)
          : {
              channel: t.yChannel ?? "",
              label: channelLabel(t.yChannel, sid),
              display: ySpec,
              range: d?.grid?.yRange ?? t.yRange ?? fallbackDisplayRange(ySpec),
            },
      title: populationName(t.gateId, all),
      subtitle: subtitles && sample ? (pool ? ALL_SAMPLES : displayName(sample)) : undefined,
      // 重ねたときは、凡例に数が出る
      stats: picture && !over.layers.length ? statsLines(ctx, t, d) : [],
      legend: content
        ? (side, size, top) => legendOf(content, over, d!, side, size, (ch) => channelLabel(ch, sid), top)
        : undefined,
      gates: (hasPlane(t.mode) ? overlayGatesOf(ctx, t) : []).map((gate) => ({
        gate,
        own: gateColorOf(gate, all),
        color: gateInk(gateColorOf(gate, all), ctx.look.background),
        counts: counts?.[gate.id],
        ...gateText(gate.name || gate.id, counts?.[gate.id]),
      })),
      // 前のタイルに重ねたゲートの中を描いているときだけ（つながっていない2枚を結ばない）
      arrowFromPrev:
        i > 0 && !!t.gateId && overlayGatesOf(ctx, tiles[i - 1]!).some((g) => g.id === t.gateId),
    };
  });
}

/** 目盛も名前も無い軸。 */
const BARE_AXIS: TileAxis = { channel: "", display: { type: "linear", T: 1 }, range: [0, 1], bare: true };

/** ヒストグラムの縦軸。範囲は display space なので、0..上端の値 は [0, 1]。 */
function countAxis(content: PlotContent | null): TileAxis {
  const { name, top } = content ? countAxisOf(content) : { name: "イベント数", top: null };
  return { channel: "count", label: name, display: { type: "linear", T: top ?? 1 }, range: [0, 1], bare: top === null };
}
