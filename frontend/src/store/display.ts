/**
 * 表示設定（チャネルごとの display spec）とプロットの見た目。
 *
 * ★display spec を変えても **ゲートは動かない**。ゲート頂点は
 *   analysis space に保存されているので、ここは純粋に見た目だけの状態。
 * ★軸レンジは **display space** で持つ（サーバの x_range/y_range と同じ空間）。
 *   ズームもこの空間の区間として持つので、非線形軸でも素直に効く。
 * ★軸の **表示名**（"APC-A" → "CD4 (APC-A)"）はここではなく
 *   store/labels.ts が持つ。チャネルの一次キーはあくまで $PnN で、
 *   ここの specs / plot.xChannel も $PnN のまま（表示名では引かない）。
 *
 * ---------------------------------------------------------------------------
 * 軸レンジの持ち方（★ここが仕様の核心）
 *
 *   旧: `plot.xRange = null` を「サーバに測らせる（自動）」の意味で使っていた。
 *       既定が null だったので、**サンプルを切り替えるたびに軸が測り直され**、
 *       単染色を並べて比べられなかった。
 *   新: 軸ごとに `rangeMode: "fixed" | "auto"` を持つ。**既定は "fixed"**。
 *       - fixed … レンジは (チャネル, 表示変換) だけで決まる。
 *                 **サンプルには一切依存しない**（= サンプルを変えても動かない）。
 *                 表示変換の既定は装置ごと（{@link pickSpec}）。
 *                 値は `fixedRanges[channel]`、無ければ `fallbackDisplayRange(spec)`。
 *       - auto  … 従来どおりサーバに `range:null` を送ってサンプルごとに測らせる。
 *
 *   `null` が「自動」を意味するのは **API に載せる直前の値**（AxisRequest.range）
 *   だけ。ストアの中では `fixedRanges` に「有るか無いか」しか無く、モードは
 *   `plot.xRangeMode` / `plot.yRangeMode` が単独で決める。
 *   → 「固定にしたのにサンプルを変えたら動く」が構造的に起きない
 *     （{@link resolveDisplayRange} は sampleId を受け取らない）。
 * ---------------------------------------------------------------------------
 */
import { useCallback } from "react";
import { create } from "zustand";
import api from "../api/client.ts";
import type { DisplaySpec } from "../api/types.ts";
import {
  DEFAULT_BACKGROUND,
  DEFAULT_COLORMAP,
  normalizeColormap,
  recommendedBackground,
} from "../render/colormap.ts";
import type { Background, Colormap } from "../render/colormap.ts";
import { axesDiffer, axisDefaults, isDefaultAxis, specKey } from "../lib/channels.ts";
import type { HasChannels } from "../lib/channels.ts";
import { NO_EXTRAS, onNewAxis } from "../lib/extras.ts";
import type { PlotExtras } from "../lib/extras.ts";
import type { PlotLook } from "../layout/plotContent.ts";
import type { ReliefStyle } from "../render/relief/field.ts";
import { canDraw, onSupport } from "../render/relief/gl.ts";
import type { Terrain } from "../render/relief/look.ts";
import { useSessionStore } from "./session.ts";
import { DEFAULT_SPEC, withDefaultSpecs } from "../lib/scales.ts";
import { type RangeMode, validPair, cleanRanges, resolveDisplayRange } from "../lib/ranges.ts";



export const MODE_IDS = ["density", "dot", "contour", "hist", "plate", "heat"] as const;
export type PlotMode = (typeof MODE_IDS)[number];

/**
 * 密度プロットの描き方。スタンダード（これまでの密度の絵）・等高線・模型・粒。
 * ★プロットの種別の "contour"（輪郭線）とは別のもの。
 */
export const STYLE_IDS = ["standard", "contour", "model", "bead"] as const satisfies readonly ("standard" | ReliefStyle)[];
export type PlotStyle = (typeof STYLE_IDS)[number];

/** 軸に置くチャネルの数。 */
export const axisCount = (mode: PlotMode): 0 | 1 | 2 =>
  mode === "heat" ? 0 : mode === "hist" || mode === "plate" ? 1 : 2;

/** 軸の上に細胞を並べた図か（ゲートを引いたり、ほかの集団を重ねたりできる）。 */
export const hasPlane = (mode: PlotMode): boolean => mode !== "plate" && mode !== "heat";

/** どちらの軸か。 */
export type AxisKey = "x" | "y";

export interface PlotSettings {
  xChannel: string | null;
  yChannel: string | null;
  gateId: string | null;
  mode: PlotMode;
  /** 配色 id。★候補は shared/colormaps.json が持つ（render/colormap.ts 経由）。 */
  colormap: Colormap;
  /** LUT を逆順にする（配色 14 種 × 反転で実質 28 通り）。 */
  colormapReverse: boolean;
  /**
   * プロットの背景（白 / 黒）。**種別を問わず効く**（密度は空ビンをこの色にし、
   * 散布・輪郭線・ヒストグラムは線と点をこの背景用のインクで描く）。
   */
  background: Background;
  /**
   * ユーザが背景を明示的に触ったか。
   * ★true の間は配色変更で推奨背景を当てない（ユーザの選択を尊重する）。
   */
  backgroundLocked: boolean;
  showOutliers: boolean;
  /**
   * 軸レンジのモード（軸ごと）。★既定は "fixed"。
   * "auto" のときだけ AxisRequest.range に null を載せてサーバに測らせる。
   */
  xRangeMode: RangeMode;
  yRangeMode: RangeMode;
  histBins: number;
  /** ヒストグラムの山をならして描く。 */
  histSmooth: boolean;
  /** 密度プロットの描き方。 */
  style: PlotStyle;
  /** 山を立てて見せる（等高線・模型・粒）。false なら真上から。 */
  relief: boolean;
  /** 「等高線」の色。ほかの描き方の配色とは別に覚える。 */
  terrain: Terrain;
  terrainReverse: boolean;
  /** 単一プロットに重ねるもの。 */
  extras: PlotExtras;
}

/** 図の見せ方だけを取り出す。 */
export const lookOf = (p: PlotSettings): PlotLook => ({
  colormap: p.colormap, colormapReverse: p.colormapReverse, background: p.background,
  showOutliers: p.showOutliers, histSmooth: p.histSmooth,
  relief: p.relief, terrain: p.terrain, terrainReverse: p.terrainReverse,
});

/** 使う描き方。立体を描けない環境では、選んであってもスタンダード。 */
export const styleOf = (p: PlotSettings): PlotStyle => (canDraw() ? p.style : "standard");

/** 保存されていた値を読む。知らない値は既定に戻す。 */
export const plotStyle = (v: unknown): PlotStyle => STYLE_IDS.find((s) => s === v) ?? "standard";

export const DEFAULT_PLOT: PlotSettings = {
  xChannel: null,
  yChannel: null,
  gateId: null,
  mode: "density",
  colormap: DEFAULT_COLORMAP,
  colormapReverse: false,
  background: DEFAULT_BACKGROUND,
  backgroundLocked: false,
  showOutliers: true,
  xRangeMode: "fixed",
  yRangeMode: "fixed",
  histBins: 256,
  histSmooth: true,
  style: "standard",
  relief: true,
  terrain: "terrain",
  terrainReverse: false,
  extras: NO_EXTRAS,
};

/** 軸の表。どのサンプルにどれを使うかは {@link pickSpec}。 */
export interface AxisBook {
  /** {チャネル: 変換}。既定のままのチャネルには、全サンプルが収まる軸が入っている。 */
  specs: Record<string, DisplaySpec>;
  /** 装置によって既定の軸が違うチャネルを変えたとき {装置: {チャネル: 変換}}。 */
  ownSpecs: Record<string, Record<string, DisplaySpec>>;
}

interface DisplayState extends AxisBook {
  plot: PlotSettings;
  /**
   * ★チャネルごとの固定レンジ（display space）。
   * 無いチャネルは {@link fallbackDisplayRange}（= その表示変換の全範囲）。
   * **軸ではなくチャネルで引く**ので、X を APC-A → PE-A → APC-A と
   * 戻したときに前の設定がそのまま復活する。
   */
  fixedRanges: Record<string, [number, number]>;

  specFor: (ch: string | null, sampleId?: string | null) => DisplaySpec;
  /**
   * 表示変換を変える。画面からは store/axes.ts の setAxisSpec を使う（範囲も置き直す）。
   * @param sampleId どのサンプルを見て変えたか。装置で軸が違うチャネルは、その装置の分だけ変わる
   */
  setSpec: (ch: string, spec: DisplaySpec, sampleId?: string | null) => void;
  /** 書類を開いたとき: 表示変換と軸の固定範囲を丸ごと入れ替える。 */
  replaceSpecs: (
    specs: Record<string, DisplaySpec>,
    ranges: Record<string, [number, number]>,
    ownSpecs?: AxisBook["ownSpecs"],
  ) => void;
  /** 開いているサンプルに足したとき: 既定のままの軸を、足した分も収まるように決め直す。 */
  addSampleAxes: (opened: readonly HasChannels[], before: readonly HasChannels[]) => void;
  /** 軸の設定を忘れる（同じ名前で、中身の違う列ができたとき）。 */
  forgetSpecs: (channels: readonly string[]) => void;
  /** 既定の軸に戻す。@param sampleId 渡すと、装置で軸が違うチャネルはその装置の分だけ */
  resetSpecs: (channels: readonly string[], sampleId?: string) => void;
  setPlot: (patch: Partial<PlotSettings>) => void;
  /**
   * 軸のチャネルを差し替える。
   * ★レンジは触らない（固定値はチャネルごとに覚えてあるので、戻せば復活する）。
   */
  setAxisChannel: (axis: AxisKey, channel: string | null) => void;
  /** 固定 / 自動の切り替え。 */
  setRangeMode: (axis: AxisKey, mode: RangeMode) => void;
  /**
   * 軸の固定値を display space で入れる。
   * ★同時にその軸を "fixed" にする（範囲をいじる操作は必ず固定モードになる）。
   */
  setAxisRange: (axis: AxisKey, range: [number, number]) => boolean;
  /** その軸を全範囲（fallbackDisplayRange）に戻す。モードは "fixed" になる。 */
  resetAxisRange: (axis: AxisKey) => void;
  /** 固定値の表を丸ごと差し替える（ワークスペース読込）。 */
  setFixedRanges: (ranges: Record<string, [number, number]>) => void;
  /** ドラッグズームの確定。渡した軸の固定値を書き換え、その軸を "fixed" にする。 */
  zoomAxes: (r: {
    xRange?: [number, number] | null;
    yRange?: [number, number] | null;
  }) => void;
  /**
   * 配色を変える。**推奨背景（JSON の bg）を自動で当てる**が、
   * ユーザが背景を明示操作した後（backgroundLocked）は上書きしない。
   */
  setColormap: (cmap: string) => void;
  /** 反転トグル。 */
  setColormapReverse: (reverse: boolean) => void;
  /** 背景を明示的に選ぶ。以後は配色変更で勝手に変わらない。 */
  setBackground: (bg: Background) => void;
  /** 背景の自動追従に戻す（いまの配色の推奨背景に戻る）。 */
  resetBackground: () => void;
  /** 両軸を全範囲に戻す（「全体表示」/ プロットのダブルクリック）。 */
  resetZoom: () => void;
  /** API に載せる値。auto なら null（サーバが測る）、fixed なら実値。 */
  axisRangeFor: (axis: AxisKey) => [number, number] | null;

  // ------------------------------------------------------------- 軸外の実測
  /** いまの軸（display 0〜1）の外に出るイベントの数。キーは {@link offscaleKey}。 */
  offscale: Record<string, OffscaleInfo>;
  /** 数えている最中のキー。二重に投げない。 */
  offscaleBusy: Record<string, true>;
  /** まだ数えていないチャネルだけ数える。失敗しても知らせない（出ないだけ）。 */
  measureOffscale: (
    sampleId: string,
    compKey: string | null,
    channels: readonly string[],
  ) => Promise<void>;
}

/** {@link DisplayState.offscale} の中身（件数）。 */
export interface OffscaleInfo {
  n: number;
  below: number;
  above: number;
}

/** そのサンプルの装置での、チャネルの既定の軸。 */
export function baseSpecOf(channel: string | null, sampleId: string | null): DisplaySpec | null {
  if (!channel) return null;
  const d = axisDefaults(useSessionStore.getState().samples);
  return d.by[(sampleId && d.of[sampleId]) || ""]?.[channel] ?? d.all[channel] ?? null;
}

/**
 * そのサンプルをそのチャネルで描くときの表示変換。
 *   その装置で選んだもの → 画面で選んだもの → 装置の既定
 */
export function pickSpec(
  book: AxisBook,
  samples: readonly HasChannels[],
  channel: string | null,
  sampleId: string | null | undefined,
): DisplaySpec {
  if (!channel) return DEFAULT_SPEC;
  const d = axisDefaults(samples);
  const who = (sampleId && d.of[sampleId]) || "";
  const mine = book.ownSpecs[who]?.[channel];
  if (mine) return mine;
  const cur = book.specs[channel];
  const base = d.by[who]?.[channel];
  // 装置を足す前に保存された既定の軸も「変えていない」と見る
  if (base && (!cur || isDefaultAxis(d, channel, cur))) return base;
  return cur ?? DEFAULT_SPEC;
}

/** {@link pickSpec} を画面で使う形（軸を変えると描き直る）。 */
export function useSpecOf(): (
  channel: string | null,
  sampleId: string | null | undefined,
) => DisplaySpec {
  const specs = useDisplayStore((s) => s.specs);
  const ownSpecs = useDisplayStore((s) => s.ownSpecs);
  const samples = useSessionStore((s) => s.samples);
  return useCallback(
    (channel, sampleId) => pickSpec({ specs, ownSpecs }, samples, channel, sampleId),
    [specs, ownSpecs, samples],
  );
}

/** 装置ごとに選んだ軸から、そのチャネルの分を落とす。 */
function withoutOwn(own: AxisBook["ownSpecs"], channels: Iterable<string>): AxisBook["ownSpecs"] {
  const drop = [...channels];
  if (!Object.values(own).some((t) => drop.some((ch) => ch in t))) return own;
  const out: AxisBook["ownSpecs"] = {};
  for (const [who, t] of Object.entries(own)) {
    const rest = Object.fromEntries(Object.entries(t).filter(([ch]) => !drop.includes(ch)));
    if (Object.keys(rest).length) out[who] = rest;
  }
  return out;
}

const CHANNEL_KEY: Record<AxisKey, "xChannel" | "yChannel"> = {
  x: "xChannel",
  y: "yChannel",
};
const MODE_KEY: Record<AxisKey, "xRangeMode" | "yRangeMode"> = {
  x: "xRangeMode",
  y: "yRangeMode",
};

/** チャネルのキーを落とした新しい表を返す（無ければ同じ参照）。 */
function withoutChannels(
  ranges: Record<string, [number, number]>,
  channels: Iterable<string>,
): Record<string, [number, number]> {
  const drop = [...channels].filter((c) => c in ranges);
  if (!drop.length) return ranges;
  const next = { ...ranges };
  for (const c of drop) delete next[c];
  return next;
}

export const useDisplayStore = create<DisplayState>()((set, get) => ({
  specs: {},
  ownSpecs: {},
  plot: { ...DEFAULT_PLOT },
  fixedRanges: {},

  specFor: (ch, sampleId) => ({
    ...pickSpec(get(), useSessionStore.getState().samples, ch, sampleId),
  }),

  setSpec: (ch, spec, sampleId) =>
    set((s) => {
      const d = axisDefaults(useSessionStore.getState().samples);
      const who = sampleId ? d.of[sampleId] : undefined;
      // ★表示変換を変えたら、そのチャネルの固定値（display space の区間）は
      //   意味を失う。**モードは変えない**（fixed のまま、新しい変換の全範囲を
      //   採り直す）= resolveDisplayRange が fallbackDisplayRange を返す。
      const fixedRanges = withoutChannels(s.fixedRanges, [ch]);
      if (who !== undefined && axesDiffer(d, ch)) {
        const own = { ...s.ownSpecs, [who]: { ...s.ownSpecs[who], [ch]: spec } };
        return { ownSpecs: own, fixedRanges };
      }
      return {
        specs: { ...s.specs, [ch]: spec },
        ownSpecs: withoutOwn(s.ownSpecs, [ch]),
        fixedRanges,
      };
    }),

  replaceSpecs: (specs, ranges, ownSpecs = {}) =>
    set({
      specs,
      ownSpecs,
      fixedRanges: cleanRanges(ranges),
      offscale: {},
      offscaleBusy: {},
    }),

  addSampleAxes: (opened, before) =>
    set((s) => {
      const old = axisDefaults(before);
      const now = axisDefaults([...before, ...opened]);
      const specs = withDefaultSpecs(s.specs, opened, before);
      const ownSpecs = { ...s.ownSpecs };
      let moved = false;
      for (const [ch, spec] of Object.entries(now.all)) {
        // 変えてあった軸は、変えたときの装置のものとして残す（足した装置には合わない）
        if (specKey(specs[ch]!) === specKey(spec)) continue;
        if (!axesDiffer(now, ch) || axesDiffer(old, ch)) continue;
        for (const [who, axes] of Object.entries(old.by)) {
          if (axes[ch]) ownSpecs[who] = { ...ownSpecs[who], [ch]: specs[ch]! };
        }
        specs[ch] = spec;
        moved = true;
      }
      const changed = Object.keys(specs).some((ch) => specs[ch] !== s.specs[ch]);
      return changed || moved ? { specs, ownSpecs } : s;
    }),

  forgetSpecs: (channels) =>
    set((s) => {
      if (!channels.length) return s;
      const specs = { ...s.specs };
      for (const ch of channels) delete specs[ch];
      return {
        specs, fixedRanges: withoutChannels(s.fixedRanges, channels), ownSpecs: withoutOwn(s.ownSpecs, channels),
      };
    }),

  resetSpecs: (channels, sampleId) =>
    set((s) => {
      const d = axisDefaults(useSessionStore.getState().samples);
      const who = sampleId ? d.of[sampleId] : undefined;
      const specs = { ...s.specs };
      let own = s.ownSpecs;
      for (const ch of channels) {
        if (d.all[ch]) specs[ch] = d.all[ch];
        if (who === undefined || !axesDiffer(d, ch)) own = withoutOwn(own, [ch]);
        else if (own[who]) {
          const { [who]: mine, ...rest } = own;
          own = { ...rest, ...withoutOwn({ [who]: mine }, [ch]) };
        }
      }
      return {
        specs,
        ownSpecs: own,
        fixedRanges: withoutChannels(s.fixedRanges, channels),
      };
    }),

  setPlot: (patch) => set((s) => ({ plot: { ...s.plot, ...patch } })),

  setAxisChannel: (axis, channel) =>
    set((s) => ({
      plot: {
        ...s.plot, [CHANNEL_KEY[axis]]: channel,
        ...(axis === "x" && channel !== s.plot.xChannel ? { extras: onNewAxis(s.plot.extras) } : {}),
      },
    })),

  setRangeMode: (axis, mode) =>
    set((s) => ({ plot: { ...s.plot, [MODE_KEY[axis]]: mode } })),

  setAxisRange: (axis, range) => {
    if (!validPair(range)) return false;
    const s = get();
    const ch = s.plot[CHANNEL_KEY[axis]];
    set({
      plot: { ...s.plot, [MODE_KEY[axis]]: "fixed" },
      fixedRanges: ch
        ? { ...s.fixedRanges, [ch]: [range[0], range[1]] }
        : s.fixedRanges,
    });
    return true;
  },

  resetAxisRange: (axis) =>
    set((s) => {
      const ch = s.plot[CHANNEL_KEY[axis]];
      return {
        plot: { ...s.plot, [MODE_KEY[axis]]: "fixed" },
        fixedRanges: ch ? withoutChannels(s.fixedRanges, [ch]) : s.fixedRanges,
      };
    }),

  setFixedRanges: (ranges) => set({ fixedRanges: cleanRanges(ranges) }),

  zoomAxes: (r) =>
    set((s) => {
      const plot = { ...s.plot };
      const fixedRanges = { ...s.fixedRanges };
      for (const axis of ["x", "y"] as AxisKey[]) {
        const range = axis === "x" ? r.xRange : r.yRange;
        if (range === undefined) continue;
        // ★ドラッグは fixed でも auto でも効く。auto だった軸は
        //   「見えている範囲を焼いた」ことになるので fixed に落ちる。
        plot[MODE_KEY[axis]] = "fixed";
        const ch = plot[CHANNEL_KEY[axis]];
        if (!ch) continue;
        if (validPair(range)) fixedRanges[ch] = [range[0], range[1]];
        else delete fixedRanges[ch];
      }
      return { plot, fixedRanges };
    }),

  setColormap: (cmap) =>
    set((s) => {
      const id = normalizeColormap(cmap);
      return {
        plot: {
          ...s.plot,
          colormap: id,
          background: s.plot.backgroundLocked
            ? s.plot.background
            : recommendedBackground(id),
        },
      };
    }),

  setColormapReverse: (reverse) =>
    set((s) => ({ plot: { ...s.plot, colormapReverse: reverse } })),

  setBackground: (bg) =>
    set((s) => ({ plot: { ...s.plot, background: bg, backgroundLocked: true } })),

  resetBackground: () =>
    set((s) => ({
      plot: {
        ...s.plot,
        background: recommendedBackground(s.plot.colormap),
        backgroundLocked: false,
      },
    })),

  // ★「全体」= 固定モードで全範囲。auto のまま「全体」に戻す道は作らない
  //   （auto は明示的に選ぶときだけ）。
  resetZoom: () =>
    set((s) => ({
      plot: { ...s.plot, xRangeMode: "fixed", yRangeMode: "fixed" },
      fixedRanges: withoutChannels(
        s.fixedRanges,
        [s.plot.xChannel, s.plot.yChannel].filter((c): c is string => !!c),
      ),
    })),

  axisRangeFor: (axis) => {
    const s = get();
    const ch = s.plot[CHANNEL_KEY[axis]];
    return resolveDisplayRange(
      s.plot[MODE_KEY[axis]],
      ch,
      s.specFor(ch, useSessionStore.getState().activeSampleId),
      s.fixedRanges,
    );
  },

  offscale: {},
  offscaleBusy: {},

  measureOffscale: async (sampleId, compKey, channels) => {
    const todo: { ch: string; key: string; spec: DisplaySpec }[] = [];
    // ★「何を数えるか」と「数えている印」は1回の set の中で決める。分けると、
    //   effect が2回走ったとき（StrictMode）に同じものを2度頼む。
    set((s) => {
      const busy = { ...s.offscaleBusy };
      for (const ch of channels) {
        const spec = s.specFor(ch, sampleId);
        const key = offscaleKey(sampleId, compKey, ch, spec);
        if (s.offscale[key] || busy[key]) continue;
        todo.push({ ch, key, spec });
        busy[key] = true;
      }
      return todo.length ? { offscaleBusy: busy } : s;
    });
    // 描画の要求を待たせないように、少しずつ頼む
    for (let i = 0; i < todo.length; i += OFFSCALE_CHUNK) {
      const part = todo.slice(i, i + OFFSCALE_CHUNK);
      const got: Record<string, OffscaleInfo> = {};
      try {
        const res = await api.transform.offAxis({
          sample_id: sampleId,
          displays: Object.fromEntries(part.map((t) => [t.ch, t.spec])),
          comp_key: compKey,
        });
        for (const t of part) {
          const off = res.off[t.ch];
          if (off) got[t.key] = { n: res.n, below: off[0], above: off[1] };
        }
      } catch {
        /* 数えられなければ出さない */
      }
      set((s) => {
        const busy = { ...s.offscaleBusy };
        for (const t of part) delete busy[t.key];
        return { offscaleBusy: busy, offscale: { ...s.offscale, ...got } };
      });
    }
  },
}));

/** 1回の要求で数えるチャネルの数。 */
const OFFSCALE_CHUNK = 12;

/** {@link DisplayState.offscale} のキー。 */
export function offscaleKey(
  sampleId: string,
  compKey: string | null,
  channel: string,
  spec: DisplaySpec,
): string {
  return `${sampleId}|${compKey ?? ""}|${channel}|${specKey(spec)}`;
}

// styleOf の答えが変わるので、描き直す
onSupport(() => useDisplayStore.setState((s) => ({ plot: { ...s.plot } })));
