/**
 * 表示設定（チャネルごとの display spec）とプロットの見た目。
 *
 * ★display spec を変えても **ゲートは動かない**（§3.1）。ゲート頂点は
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
import { create } from "zustand";
import api from "../api/client.ts";
import type { AxisRequest, DisplaySpec, DisplaySuggestion } from "../api/types.ts";
import {
  DEFAULT_BACKGROUND,
  DEFAULT_COLORMAP,
  normalizeColormap,
  recommendedBackground,
} from "../render/colormap.ts";
import type { Background, Colormap } from "../render/colormap.ts";
import { buildAxisTransform } from "../render/axis.ts";
import type { AxisSpec } from "../render/axis.ts";
import { useUIStore } from "./ui.ts";

export type PlotMode = "density" | "dot" | "contour" | "hist";

/** 軸レンジの決め方。★既定は "fixed"（サンプルを移動しても軸が動かない）。 */
export type RangeMode = "fixed" | "auto";

/** どちらの軸か。 */
export type AxisKey = "x" | "y";

export interface PlotSettings {
  xChannel: string | null;
  yChannel: string | null;
  gateId: string | null;
  mode: PlotMode;
  bins: number;
  sigma: number;
  /** 配色 id。★候補は shared/colormaps.json が持つ（render/colormap.ts 経由）。 */
  colormap: Colormap;
  /** LUT を逆順にする（配色 14 種 × 反転で実質 28 通り）。 */
  colormapReverse: boolean;
  /**
   * プロットの背景（白 / 黒）。**種別を問わず効く**（密度は空ビンをこの色にし、
   * 散布・等高線・ヒストグラムは線と点をこの背景用のインクで描く）。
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
}

const DEFAULT_PLOT: PlotSettings = {
  xChannel: null,
  yChannel: null,
  gateId: null,
  mode: "density",
  bins: 128, // §4.6 suggest_bins: n=10^4 なら 128（512 だと 98% が外れ値ビンになる）
  sigma: 1.2,
  colormap: DEFAULT_COLORMAP,
  colormapReverse: false,
  background: DEFAULT_BACKGROUND,
  backgroundLocked: false,
  showOutliers: true,
  xRangeMode: "fixed",
  yRangeMode: "fixed",
  histBins: 256,
};

/** 数値入力の検証結果。弾いたときは `reason` を画面に出す（黙って壊さない）。 */
export interface RangeCheck {
  ok: boolean;
  /** display space のレンジ（ok のときだけ入る）。 */
  range?: [number, number];
  /** 弾いた理由（日本語1行）。 */
  reason?: string;
}

interface DisplayState {
  specs: Record<string, DisplaySpec>;
  suggestions: Record<string, DisplaySuggestion>;
  plot: PlotSettings;
  suggesting: boolean;
  /**
   * ★チャネルごとの固定レンジ（display space）。
   * 無いチャネルは {@link fallbackDisplayRange}（= その表示変換の全範囲）。
   * **軸ではなくチャネルで引く**ので、X を APC-A → PE-A → APC-A と
   * 戻したときに前の設定がそのまま復活する。
   */
  fixedRanges: Record<string, [number, number]>;

  specFor: (ch: string | null) => DisplaySpec;
  setSpec: (ch: string, spec: DisplaySpec) => void;
  /** サーバの表示設定（GET /api/session/state の displays）で置き換える。 */
  setSpecs: (specs: Record<string, DisplaySpec>) => void;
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
  suggestAll: (sampleId: string, compKey: string | null) => Promise<void>;
  /**
   * 診断値（負値の割合・推定 W）だけ取り込む。**spec は触らない**。
   * ★ワークシートを読み込んだ直後に使う。ユーザが保存した表示変換を
   *   上書きせずに、チャネル一覧の「負」列を埋めるため。
   */
  loadDiagnostics: (sampleId: string, compKey: string | null) => Promise<void>;

  // ------------------------------------------------------------- 軸外の実測
  /**
   * 「その表示変換の軸（display 0〜1）に載らないイベント」の実測値。
   * キーは {@link offscaleKey}（サンプル・補正・チャネル・spec の組）。
   * ★log を既定にした副作用（負値と 8.29 未満が消える）を画面に出すためのもの。
   */
  offscale: Record<string, OffscaleInfo>;
  /** 測定中のキー。二重に投げない。 */
  offscaleBusy: Record<string, true>;
  /**
   * 未測定のチャネルだけ測る（測り済みは何もしない）。
   * ★失敗しても赤帯は出さない（あくまで補助情報。測れなければ「—」のまま）。
   */
  measureOffscale: (
    sampleId: string,
    compKey: string | null,
    channels: string[],
  ) => Promise<void>;
}

/** {@link DisplayState.offscale} の中身。 */
export interface OffscaleInfo {
  channel: string;
  /** 全イベント数（ゲートなし）。 */
  nTotal: number;
  /** 軸（display 0〜1）に載らなかった件数。 */
  nOff: number;
  /** nOff / nTotal * 100。 */
  pct: number;
  /** 測ったときの軸の窓（データ値）。log なら [T/10^M, T]。 */
  window: [number, number];
  /** 測ったときの表示変換の種類（表示の但し書きに使う）。 */
  type: DisplaySpec["type"];
}

/** T=$PnR=262144。262143 ではない（§2-F、罠 T6）。 */
export const DEFAULT_T = 262144;

export const DEFAULT_SPEC: DisplaySpec = { type: "linear", T: DEFAULT_T };

// ---------------------------------------------------------------------------
// 読み込み直後の既定の表示変換（★ユーザ指定の規則。ここが唯一の定義）
//
//     チャネル名が FSC / SSC / BSC で始まる … リニア（大小文字を問わない）
//     Time                                  … リニア
//     それ以外                              … Log（log10）
//
// ★判定は **チャネル名だけ**で決める（$PnN）。is_fluor などのメタに依存しない
//   ので、サーバの提案が無くても、サンプルを開く前でも同じ答になる。
// ★log の副作用（必ず画面に出すこと）:
//   log10 は 0 以下を描けない。さらに軸下端は T/10^M = 262144/10^4.5 = 8.29 なので、
//   **8.29 未満の小さい正値も軸外**になる。このパネルの蛍光chは 9.9〜18.1% が
//   負値で、Alexa 488-A では合計 16.2% が軸外という実測がある。
//   黙って軸下端に積み上がると気づけないので、{@link measureOffscale} で
//   実件数を測り ChannelPanel の「軸外」列に出す。
// ---------------------------------------------------------------------------

/** リニアにするチャネル名の接頭辞（大小文字を問わない）。 */
export const LINEAR_CHANNEL_PREFIXES = ["FSC", "SSC", "BSC", "TIME"] as const;

/** その名前が「既定でリニア」か（FSC-A / ssc-w / BSC-H / Time など）。 */
export function isLinearChannelName(channelName: string | null | undefined): boolean {
  const n = String(channelName ?? "").trim().toUpperCase();
  if (!n) return false;
  return LINEAR_CHANNEL_PREFIXES.some((p) => n.startsWith(p));
}

/** 読み込み直後にそのチャネルへ当てる表示変換の種類。 */
export function defaultDisplayType(
  channelName: string | null | undefined,
): "linear" | "log" {
  return isLinearChannelName(channelName) ? "linear" : "log";
}

/**
 * 読み込み直後の既定 spec。
 * ★第2引数（is_fluor）は互換のために残してあるが **見ない**。種類は名前だけで決まる
 *   （FSC/SSC/BSC/Time = リニア、それ以外 = Log）。
 */
export function defaultSpecFor(
  channelName: string | null,
  _isFluor?: boolean,
  T: number = DEFAULT_T,
): DisplaySpec {
  if (!channelName) return { type: "linear", T };
  return specOfType(defaultDisplayType(channelName), { type: "linear", T });
}

// ---------------------------------------------------------------------------
// 表示変換（軸スケール）の選択肢
//
// ★ユーザの語彙は **リニア / Log / biexponential**。実装上の logicle が
//   biexponential なので、画面ではその名前で出す（FlowJo と同じ呼び方）。
//   asinh / hyperlog は残すが主役ではない。
// ---------------------------------------------------------------------------
export const SCALE_TYPES: DisplaySpec["type"][] = [
  "linear",
  "log",
  "logicle",
  "asinh",
];

/** セレクトに出す名前（広いとき）。 */
export const SCALE_LABEL: Record<string, string> = {
  linear: "リニア",
  log: "Log",
  logicle: "biexponential",
  asinh: "asinh",
  hyperlog: "hyperlog",
};

/** セレクトに出す名前（小さいタイル用に詰めたもの）。 */
export const SCALE_LABEL_SHORT: Record<string, string> = {
  linear: "リニア",
  log: "Log",
  logicle: "Bi-exp",
  asinh: "asinh",
  hyperlog: "hyperlog",
};

/**
 * 変換の種類だけを差し替えた spec を作る（§4.2 build_transform に渡す形）。
 * ★W は「いまの spec の値 → サーバの提案 → 0.5」の順に引き継ぐ。
 *   ここを1箇所にしておかないと、軸の隣のセレクトとツールバーの
 *   ScaleControl で既定値がずれる。
 */
export function specOfType(
  type: DisplaySpec["type"],
  cur?: DisplaySpec | null,
  estimatedW?: number | null,
): DisplaySpec {
  const T = Number((cur as { T?: number } | null | undefined)?.T) || DEFAULT_T;
  if (type === "logicle" || type === "hyperlog") {
    const curW =
      cur && (cur.type === "logicle" || cur.type === "hyperlog") ? cur.W : undefined;
    const W = curW ?? (Number.isFinite(Number(estimatedW)) ? Number(estimatedW) : 0.5);
    return { type, T, W, M: 4.5, A: 0 };
  }
  if (type === "asinh") {
    const cof = cur && cur.type === "asinh" ? cur.cofactor : undefined;
    return { type, T, cofactor: cof ?? 150 };
  }
  if (type === "log") return { type, T, M: 4.5 };
  return { type: "linear", T };
}

const CHANNEL_KEY: Record<AxisKey, "xChannel" | "yChannel"> = {
  x: "xChannel",
  y: "yChannel",
};
const MODE_KEY: Record<AxisKey, "xRangeMode" | "yRangeMode"> = {
  x: "xRangeMode",
  y: "yRangeMode",
};

/** 2要素の有限値ペアで min<max か。 */
function validPair(r: unknown): r is [number, number] {
  return (
    Array.isArray(r) &&
    r.length === 2 &&
    Number.isFinite(Number(r[0])) &&
    Number.isFinite(Number(r[1])) &&
    Number(r[0]) < Number(r[1])
  );
}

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
  suggestions: {},
  plot: { ...DEFAULT_PLOT },
  suggesting: false,
  fixedRanges: {},

  specFor: (ch) => {
    if (!ch) return { ...DEFAULT_SPEC };
    return get().specs[ch] ?? { ...DEFAULT_SPEC };
  },

  setSpec: (ch, spec) =>
    set((s) => ({
      specs: { ...s.specs, [ch]: spec },
      // ★表示変換を変えたら、そのチャネルの固定値（display space の区間）は
      //   意味を失う。**モードは変えない**（fixed のまま、新しい変換の全範囲を
      //   採り直す）= resolveDisplayRange が fallbackDisplayRange を返す。
      fixedRanges: withoutChannels(s.fixedRanges, [ch]),
    })),

  setSpecs: (specs) =>
    set((s) => ({
      specs: { ...s.specs, ...specs },
      fixedRanges: withoutChannels(s.fixedRanges, Object.keys(specs)),
    })),

  setPlot: (patch) => set((s) => ({ plot: { ...s.plot, ...patch } })),

  setAxisChannel: (axis, channel) =>
    set((s) => ({ plot: { ...s.plot, [CHANNEL_KEY[axis]]: channel } })),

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

  setFixedRanges: (ranges) => {
    const clean: Record<string, [number, number]> = {};
    for (const [ch, r] of Object.entries(ranges ?? {})) {
      if (ch && validPair(r)) clean[ch] = [Number(r[0]), Number(r[1])];
    }
    set({ fixedRanges: clean });
  },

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
      s.specFor(ch),
      s.fixedRanges,
    );
  },

  /**
   * 全チャネルの表示変換を既定の規則で当て直す。
   *
   * ★種類を決めるのは **クライアントの規則**（{@link defaultDisplayType}）。
   *   FSC/SSC/BSC/Time = リニア、それ以外 = Log。
   * ★サーバの提案（POST /api/transform/suggest）は捨てずに `suggestions` に
   *   残す。T（=$PnR）と診断値（負値の割合・推定 W）が要るため:
   *     - T はチャネルごとに違いうるので spec に写す
   *     - 推定 W は後から biexponential に切り替えたときの初期値になる
   *       （specOfType の estimatedW）
   * ★サーバが落ちていても既定は当たる（T は $PnR の既定値 262144）。
   */
  suggestAll: async (sampleId, compKey) => {
    set({ suggesting: true });
    try {
      const res = await api.transform.suggest({
        sample_id: sampleId,
        channels: null,
        comp_key: compKey,
      });
      const specs: Record<string, DisplaySpec> = {};
      const sugs: Record<string, DisplaySuggestion> = {};
      for (const [ch, sug] of Object.entries(res)) {
        // ★"_meta" はチャネルではなくレスポンスの付帯情報（backend/api/transform.py）。
        //   これを spec に入れると存在しないチャネルの行が増える。
        if (!ch || ch.startsWith("_")) continue;
        sugs[ch] = sug;
        const T = Number((sug as { T?: number }).T);
        specs[ch] = defaultSpecFor(ch, undefined, Number.isFinite(T) && T > 0 ? T : DEFAULT_T);
      }
      set((s) => ({
        specs: { ...s.specs, ...specs },
        suggestions: { ...s.suggestions, ...sugs },
        // ★変換が変わったチャネルの固定値は捨てる（display space が別物になる）。
        //   モードは触らない = fixed のまま新しい変換の全範囲になる。
        fixedRanges: withoutChannels(s.fixedRanges, Object.keys(specs)),
      }));
    } catch (e) {
      useUIStore.getState().pushError(e, "表示変換の提案");
    } finally {
      set({ suggesting: false });
    }
  },

  loadDiagnostics: async (sampleId, compKey) => {
    if (!sampleId) return;
    try {
      const res = await api.transform.suggest({
        sample_id: sampleId,
        channels: null,
        comp_key: compKey,
      });
      const sugs: Record<string, DisplaySuggestion> = {};
      for (const [ch, sug] of Object.entries(res)) {
        if (!ch || ch.startsWith("_")) continue;
        sugs[ch] = sug;
      }
      set((s) => ({ suggestions: { ...s.suggestions, ...sugs } }));
    } catch {
      /* 診断値は補助情報。取れなければ「—」のままでよい（赤帯は出さない） */
    }
  },

  offscale: {},
  offscaleBusy: {},

  measureOffscale: async (sampleId, compKey, channels) => {
    if (!sampleId) return;
    const todo: { ch: string; key: string; spec: DisplaySpec }[] = [];
    // ★「測る対象を決める」と「busy を立てる」を **1回の set の中で**やる。
    //   React の StrictMode は effect を2回走らせるので、決めてから立てる
    //   2段構えだと同じチャネルを2回サーバへ投げてしまう。
    set((s) => {
      const busy = { ...s.offscaleBusy };
      for (const ch of channels) {
        if (!ch) continue;
        const spec = s.specFor(ch);
        const key = offscaleKey(sampleId, compKey, ch, spec);
        if (s.offscale[key] || busy[key]) continue;
        todo.push({ ch, key, spec });
        busy[key] = true;
      }
      return { offscaleBusy: busy };
    });
    if (!todo.length) return;

    // ★1本ずつ順に投げる。12ch を同時に投げるとサーバが全イベントを
    //   12 回同時に変換して、ユーザの操作（プロット描画）を待たせてしまう。
    for (const t of todo) {
      let info: OffscaleInfo | null = null;
      try {
        info = await fetchOffscale(sampleId, compKey, t.ch, t.spec);
      } catch {
        /* 補助情報なので握りつぶす（画面は「—」のまま） */
      }
      set((s) => {
        const busy = { ...s.offscaleBusy };
        delete busy[t.key];
        return {
          offscaleBusy: busy,
          offscale: info ? { ...s.offscale, [t.key]: info } : s.offscale,
        };
      });
    }
  },
}));

// ---------------------------------------------------------------------------
// 軸外（display 0〜1 に載らないイベント）の実測
//
// ★なぜサーバの pct_offscale をそのまま使えないか:
//   POST /api/transform/suggest が返す pct_offscale は **サーバが提案した spec**
//   （蛍光なら logicle）での値。既定を Log にした以上、画面に出す数字は
//   **いま当たっている spec** で測り直さないと嘘になる。
// ★なぜ「軸レンジを送ったヒストグラムの n_in_range」では測れないか:
//   log 変換は 0 以下を **軸下端(display 0)にクリップ**して返す仕様なので
//   （backend/core/transforms.py LogTransform.clip_display）、log の軸で測ると
//   軸外のイベントが軸内に化けて 0 件になる。
//   → **リニアの物差し**（display=linear）で、log の軸の窓を analysis space の
//     レンジとして渡す。リニアはクリップしないので n_in_range が厳密に出る。
//     軸外 = 全イベント - n_in_range。
// ---------------------------------------------------------------------------

/** spec を1行の文字列にする（キャッシュのキー）。 */
export function specKey(spec: DisplaySpec): string {
  const s = spec as { type?: string; T?: number; W?: number; M?: number; A?: number; cofactor?: number };
  return [s.type, s.T, s.W, s.M, s.A, s.cofactor].map((v) => (v == null ? "" : v)).join(":");
}

/** {@link DisplayState.offscale} のキー。 */
export function offscaleKey(
  sampleId: string,
  compKey: string | null,
  channel: string,
  spec: DisplaySpec,
): string {
  return `${sampleId}|${compKey ?? ""}|${channel}|${specKey(spec)}`;
}

/**
 * その表示変換の軸（display 0〜1）が覆うデータ値の窓。
 *   log     … [T/10^M, T]  = [8.29, 262144]（★ここが罠。0 以下だけでなく 8.29 未満も外）
 *   linear  … [A, T]
 *   biexp   … [inverse(0), T]（負値も入る）
 */
export function axisWindowData(spec: DisplaySpec): [number, number] {
  const tr = buildAxisTransform(spec as AxisSpec);
  return [tr.inverse(0), tr.inverse(1)];
}

/** 1チャネル分を測る（POST /api/plot/histogram を1回）。 */
async function fetchOffscale(
  sampleId: string,
  compKey: string | null,
  channel: string,
  spec: DisplaySpec,
): Promise<OffscaleInfo | null> {
  const [lo, hi] = axisWindowData(spec);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > lo)) return null;
  const T = Number((spec as { T?: number }).T) || DEFAULT_T;
  const res = await api.plot.histogram({
    sample_id: sampleId,
    channel,
    // ★物差しはリニア。spec そのものを渡すと log がクリップして測れない。
    display: { type: "linear", T },
    range: [lo, hi],
    range_space: "analysis",
    gate_id: null,
    bins: 8,
    comp_key: compKey,
  });
  const counts = Array.isArray(res.counts) ? res.counts : [];
  const nTotal = Number(res.n_events ?? counts.reduce((a, b) => a + Number(b || 0), 0));
  const nIn = Number(res.n_in_range);
  if (!Number.isFinite(nTotal) || nTotal <= 0 || !Number.isFinite(nIn)) return null;
  const nOff = Math.max(0, Math.round(nTotal - nIn));
  return {
    channel,
    nTotal: Math.round(nTotal),
    nOff,
    pct: (100 * nOff) / nTotal,
    window: [lo, hi],
    type: spec.type,
  };
}

/** 「軸外 1,234 件（16.2%）」の1行。件数が 0 なら「0 件」。 */
export function formatOffscale(info: OffscaleInfo | undefined | null): string {
  if (!info) return "—";
  return `${info.nOff.toLocaleString()} 件（${info.pct.toFixed(1)}%）`;
}

/**
 * 軸レンジの既定値（サーバが range:null のときに返す値と揃える）。
 * ★[0,1] に固定してはいけない。logicle の負イベントが軸下端に積み上がる（罠 T10）。
 * ★**サンプルに依存しない**。固定モードの初期値はここ。
 */
export function fallbackDisplayRange(spec: DisplaySpec): [number, number] {
  if (spec.type === "linear") return [-0.02, 1.02];
  return [-0.06, 1.05];
}

/**
 * 実際に使う軸レンジを決める（★この関数は **sampleId を受け取らない**）。
 *
 * @param mode    "fixed" なら実値、"auto" なら null（サーバが測る）
 * @param channel 固定値を引くキー（$PnN）
 * @param spec    表示変換（fallback の算出に使う）
 * @param fixed   チャネルごとの固定値の表
 * @param explicit レイアウトのタイルが持つ明示値。あれば優先（null は「無指定」）
 */
export function resolveDisplayRange(
  mode: RangeMode,
  channel: string | null,
  spec: DisplaySpec,
  fixed: Record<string, [number, number]>,
  explicit?: [number, number] | null,
): [number, number] | null {
  if (mode === "auto") return null;
  if (validPair(explicit)) return [explicit[0], explicit[1]];
  const f = channel ? fixed[channel] : undefined;
  if (validPair(f)) return [f[0], f[1]];
  return fallbackDisplayRange(spec);
}

/**
 * POST /api/plot/grid の1軸ぶん。
 * ★`range_space:"display"` を必ず載せる（サーバ既定は "analysis"）。
 * ★sampleId を受け取らないので、**同じチャネル・同じ変換なら常に同じ軸**になる。
 */
export function buildAxisRequest(opts: {
  channel: string;
  spec: DisplaySpec;
  mode: RangeMode;
  fixed: Record<string, [number, number]>;
  explicit?: [number, number] | null;
}): AxisRequest {
  return {
    channel: opts.channel,
    display: opts.spec,
    range: resolveDisplayRange(
      opts.mode,
      opts.channel,
      opts.spec,
      opts.fixed,
      opts.explicit,
    ),
    range_space: "display",
  };
}

// ---------------------------------------------------------------------------
// データ値 <-> display space（UI はデータの値で入力させる）
//
// ★ユーザに display space の内部座標（-0.06 とか 1.05）を触らせない。
//   入力は「0」「262144」「-100」のような **チャネル値** で受けて、
//   spec の transform / inverse で往復させる。
// ---------------------------------------------------------------------------

/**
 * 入力欄に出す丸めた文字列（{@link formatDataValue}）を、そのまま入れ直しても
 * 弾かれないように端を外側へ寄せる。
 *
 * ★丸めのせいで inverse(1.05)=440056.94 が "440057" と表示されるので、上限を
 *   440056.94 のままにすると **画面に出ている値を Enter しただけでエラー**
 *   になる（「全体」の直後に最小値だけ直す、が通らない）。
 */
function widenToShown(v: number, dir: 1 | -1): number {
  const shown = Number(formatDataValue(v));
  if (!Number.isFinite(shown)) return v;
  return dir > 0 ? Math.max(v, shown) : Math.min(v, shown);
}

/**
 * その軸で入力を受け付けるデータ値の範囲。
 * $PnR=T の 1.2 倍まで。ただし
 *   - **その表示変換の全範囲は必ず含める**
 *     （logicle の全範囲は inverse(1.05) = 440057 で T を超えるため）
 *   - **いま入力欄に出ている値は必ず含める**（`include`）
 *     自動モードの実測レンジは display 1.05 を超えることがあり
 *     （例 データ値 453681）、これを弾くと画面の値を入れ直せない
 * ★端は表示の丸め幅ぶん外へ寄せる（widenToShown）。エラー文に出す上限と
 *   実際に通る上限を一致させるため。
 *
 * @param include いま画面に出ているデータ値のペア（あれば必ず入力可能にする）
 */
export function axisInputLimits(
  spec: DisplaySpec,
  include?: [number, number] | null,
): [number, number] {
  const T = Number((spec as { T?: number }).T);
  const t = Number.isFinite(T) && T > 0 ? T : DEFAULT_T;
  const lim = t * 1.2;
  const [flo, fhi] = displayRangeToData(spec, fallbackDisplayRange(spec));
  let lo = Math.min(-lim, Number.isFinite(flo) ? flo : -lim);
  let hi = Math.max(lim, Number.isFinite(fhi) ? fhi : lim);
  if (include) {
    if (Number.isFinite(include[0])) lo = Math.min(lo, Number(include[0]));
    if (Number.isFinite(include[1])) hi = Math.max(hi, Number(include[1]));
  }
  return [widenToShown(lo, -1), widenToShown(hi, 1)];
}

/** 入力欄に出す文字列（桁が大きいので整数へ丸める）。 */
export function formatDataValue(v: number): string {
  if (!Number.isFinite(v)) return "";
  const a = Math.abs(v);
  if (a >= 100) return String(Math.round(v));
  if (a >= 1) return String(Math.round(v * 100) / 100);
  if (a === 0) return "0";
  return String(Number(v.toPrecision(3)));
}

/**
 * 入力欄の編集内容。**触った欄だけ**入れる（undefined = 触っていない）。
 * ★触っていない欄を「表示中の丸めた文字列」から読み直してはいけない。
 *   -0.06（= "-95.46"）を読み直すと -0.0599961 に化けるし、"440057" は
 *   上限をわずかに超えて弾かれる（そのせいで最小値だけ直せなかった）。
 */
export interface RangeEdit {
  min?: string;
  max?: string;
}

/**
 * 入力欄 -> display space の区間。**不正入力はここで弾く**。
 * 弾く条件: 数値でない / min>=max / 入力範囲外 / 変換後に区別できない狭さ。
 *
 * @param current いま効いている display space の区間。触っていない欄は
 *                丸めた表示ではなく **この実値** をそのまま使う。
 * @param edit    触った欄だけ（両方 undefined なら current をそのまま確定）
 */
export function editedDataRange(
  spec: DisplaySpec,
  current: [number, number] | null,
  edit: RangeEdit,
): RangeCheck {
  const shownData = current ? displayRangeToData(spec, current) : null;
  const [lo, hi] = axisInputLimits(spec, shownData);
  const tr = buildAxisTransform(spec as AxisSpec);

  /** 片側を display space の値にする。失敗したら RangeCheck を返す。 */
  const side = (i: 0 | 1, text: string | undefined): number | RangeCheck => {
    if (text === undefined) {
      if (!current) {
        return { ok: false, reason: "最小値・最大値を入れてください。" };
      }
      return current[i];
    }
    const s = text.trim();
    if (!s) return { ok: false, reason: "最小値・最大値を入れてください。" };
    const v = Number(s);
    if (!Number.isFinite(v)) {
      return { ok: false, reason: "数値として読めません（例: 0 / -100 / 262144）。" };
    }
    if (v < lo || v > hi) {
      return {
        ok: false,
        reason: `この軸で入力できるのは ${formatDataValue(lo)} 〜 ${formatDataValue(hi)} です。`,
      };
    }
    const d = tr.transform(v);
    if (!Number.isFinite(d)) {
      return { ok: false, reason: "この表示変換では扱えない値です。" };
    }
    return d;
  };

  const a = side(0, edit.min);
  if (typeof a !== "number") return a;
  const b = side(1, edit.max);
  if (typeof b !== "number") return b;
  if (b <= a) {
    return { ok: false, reason: "最小値が最大値以上です（最小 < 最大）。" };
  }
  if (b - a < 1e-9) {
    return { ok: false, reason: "この表示変換では区別できない狭さです。" };
  }
  return { ok: true, range: [a, b] };
}

/** display space の区間 -> データ値のペア（入力欄の初期値）。 */
export function displayRangeToData(
  spec: DisplaySpec,
  range: [number, number],
): [number, number] {
  const tr = buildAxisTransform(spec as AxisSpec);
  return [tr.inverse(range[0]), tr.inverse(range[1])];
}

// ---------------------------------------------------------------------------
// 軸に沿ったバー（つまみ）で最大値を動かす
//
// ★向き: **Y は上へ / X は右へで最大値が大きくなる**（要望そのまま）。
//   呼び出し側は「大きくする向き」を正にした画素数を渡す（deltaPx）。
// ★効き方: **つかんだ瞬間の目盛の縮尺**で読む。つまり
//     バーを 1px 動かす = その軸を 1px ぶん動かす
//   なので「掴んだ位置に目盛が追従する」感覚になり、拡大したあとでも
//   同じ精度で微調整できる（全範囲を基準にすると、拡大中は 1px が
//   現在の幅の何倍にもなって飛ぶ）。
//   非線形軸（log / biexponential）は **display space で線形**に動く。
//   display space は画素と線形なので、これが「目盛が指に付いてくる」動き。
// ★下限: 最大値が最小値を下回らないよう {@link MIN_RANGE_FRAC} で止める。
// ★上限: **数値入力欄が受け付ける上限と同じ**にする（axisInputLimits）。
//   バーで入れた値をそのまま入力欄で編集できないと辻褄が合わないため。
// ---------------------------------------------------------------------------

/** バーで縮められる下限（つかんだ瞬間の幅に対する割合）。 */
export const MIN_RANGE_FRAC = 0.02;

export interface AxisDragInput {
  spec: DisplaySpec;
  /** つかんだ瞬間の display space の区間。 */
  start: [number, number];
  /** 動かした画素数。**大きくする向き**（Y は上・X は右）を正にする。 */
  deltaPx: number;
  /** バー（＝軸）の長さ（px）。0 以下なら動かさない。 */
  lengthPx: number;
}

/**
 * その表示変換で最大値に許される上限（display space）。
 * ★{@link axisInputLimits} の上限をそのまま display space に写したもの。
 *   全範囲まで戻せて、そこから先へは行かない。
 */
export function axisMaxDisplayLimit(
  spec: DisplaySpec,
  current?: [number, number] | null,
): number {
  const shownData = current ? displayRangeToData(spec, current) : null;
  const hiData = axisInputLimits(spec, shownData)[1];
  const d = buildAxisTransform(spec as AxisSpec).transform(hiData);
  return Number.isFinite(d) ? d : Number.POSITIVE_INFINITY;
}

/**
 * 「最小と最大が **入力欄で同じ数字に見える**」ところまでは潰させない。
 *
 * ★{@link MIN_RANGE_FRAC} は「掴んだときの幅の 2%」という**相対**の下限なので、
 *   潰す操作を繰り返すと 2% の 2% の… と際限なく狭くなる。実測では
 *   biexponential の Y 軸をレール3本ぶん下へ3回引くと
 *   「最小 -202 / 最大 -202」（同じ数字が2つ並ぶ・目盛も0本）まで潰れた。
 * ★絶対的な下限を入れると「深く拡大したあとも 1px = 1px で詰められる」という
 *   取り柄が消える。そこで **表示できる分解能** を下限にする。
 * ★止め方は「まだ別の数字に見えるいちばん狭いところ」へ寄せる（二分探索）。
 *   掴んだときの値へ戻してしまうと、**下へ引いている最中に値が上へ跳ね返る**
 *   （実測: 幅20データ単位の logicle で 160px 引いたところで逆行した）。
 */
function clampToShowable(
  spec: DisplaySpec,
  lo: number,
  hi: number,
  next: number,
): number {
  const tr = buildAxisTransform(spec as AxisSpec);
  const shown = (v: number) => formatDataValue(tr.inverse(v));
  const sLo = shown(lo);
  if (shown(next) !== sLo) return next; // まだ別の数字に見える
  if (shown(hi) === sLo) return hi; // 掴む前から潰れている（動かさない）
  // next（潰れすぎ）と hi（区別できる）の間で境目を詰める
  let bad = next;
  let good = hi;
  for (let i = 0; i < 40; i++) {
    const mid = (bad + good) / 2;
    if (!(mid > bad) || !(mid < good)) break;
    if (shown(mid) === sLo) bad = mid;
    else good = mid;
  }
  return good;
}

/** バーの移動量 -> 新しい最大値（display space）。最小値は動かさない。 */
export function axisMaxAfterDrag(inp: AxisDragInput): number {
  const [lo, hi] = inp.start ?? [];
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return hi;
  const len = Number(inp.lengthPx);
  const d = Number(inp.deltaPx);
  if (!Number.isFinite(len) || len <= 0 || !Number.isFinite(d)) return hi;

  const extent = hi - lo;
  let next = hi + (extent * d) / len;

  // 最小値を下回らせない（潰れると目盛も入力欄も壊れる）
  const floor = lo + Math.max(extent * MIN_RANGE_FRAC, 1e-9);
  if (next < floor) next = floor;

  const cap = axisMaxDisplayLimit(inp.spec, inp.start);
  if (Number.isFinite(cap) && next > cap) next = Math.max(floor, cap);

  // ★これ以上潰すと最小・最大が同じ数字に見える、というところで止める。
  //   止まればつまみも数値欄もそこで止まるので「効いていない」と分かる（上限と同じ作法）。
  //   広げる向きは常に通す（潰れている状態から抜け出せなくなるため）。
  if (next < hi) next = clampToShowable(inp.spec, lo, hi, next);
  return next;
}

/** {@link axisMaxAfterDrag} を区間で返す（最小はそのまま）。 */
export function axisRangeAfterDrag(inp: AxisDragInput): [number, number] {
  return [inp.start[0], axisMaxAfterDrag(inp)];
}

/**
 * つまみをバーのどこに描くか（0 = 最小の端、1 = つかんだときの位置）。
 * ★動かしている最中だけ意味がある。止まっているときは常に 1（＝軸の最大の端）。
 *   上限・下限で値が止まったらつまみも止まる（効いていないことが見て分かる）。
 */
export function axisKnobFrac(
  start: [number, number],
  live: [number, number] | null,
): number {
  if (!live) return 1;
  const extent = start[1] - start[0];
  if (!(extent > 0)) return 1;
  const f = (live[1] - start[0]) / extent;
  if (!Number.isFinite(f)) return 1;
  return Math.min(1, Math.max(0, f));
}
