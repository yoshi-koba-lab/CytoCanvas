/**
 * プロット本体。**単独表示にもレイアウトのタイルにも同じものを使う。**
 *
 * サーバから密度グリッド（base64(zlib(uint16))）を受け取り、canvas に焼く。
 * ★生イベントは受け取らない（§8.5 R5: 10^7×19ch = 760MB になる）。
 * ★カラーマップ・表示種別の切り替えはサーバ往復なし（§8.5 R6）。
 * ★軸は display space。tick は render/axis.ts が自前で計算する（§4.10）。
 *
 * ズームは display space の区間として持つ。非線形軸でもドラッグした矩形が
 * そのまま新しいレンジになる。
 *
 * ---------------------------------------------------------------------------
 * props は **全部省略可**。省略したものはグローバルの display ストアを見る
 * ので、`<PlotView />` は従来どおり「単独表示」として動く（App.tsx の既存タブ）。
 * レイアウト（LayoutView.tsx）は props で母集団・軸・データを外から与えて
 * 同じコンポーネントをタイルとして並べる。
 * ---------------------------------------------------------------------------
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import api from "../api/client.ts";
import type {
  DisplaySpec,
  GridResponse,
  HistogramResponse,
  Tick,
} from "../api/types.ts";
import { decodeCounts, decodeRank } from "../render/decode.ts";
import {
  COLORMAP_LIST,
  backgroundCss,
  colormapGradient,
  colormapInfo,
  plotInk,
  rankGridToImageData,
} from "../render/colormap.ts";
import type { Background } from "../render/colormap.ts";
import {
  drawContours,
  drawDots,
  drawGrid,
  drawHistogram,
  fitCanvas,
} from "../render/canvas.ts";
import {
  buildAxisTransform,
  ticks,
  ticksForDisplayRange,
} from "../render/axis.ts";
import type { AxisSpec } from "../render/axis.ts";
import { LatestRequest, isAbort } from "../lib/latest.ts";
import {
  useDisplayStore,
  buildAxisRequest,
  fallbackDisplayRange,
  resolveDisplayRange,
  specOfType,
} from "../store/display.ts";
import type { AxisKey, PlotMode, RangeMode } from "../store/display.ts";
import { AxisInlineControl, AxisRangeRow } from "./AxisControl.tsx";
import type {
  AxisRangeHandlers,
  AxisRangeSource,
  AxisRangeState,
} from "./AxisControl.tsx";
import { useChannelLabeler } from "../store/labels.ts";
import { useSessionStore } from "../store/session.ts";
import { useCompStore } from "../store/comp.ts";
import { useGateStore } from "../store/gates.ts";
import { useUIStore } from "../store/ui.ts";
import GateLayer, { gateCasing, gateColorOf } from "./GateLayer.tsx";
import CompDragLayer from "./CompDragLayer.tsx";
import Icon from "./Icon.tsx";
import type { IconName } from "./Icon.tsx";

const MARGIN = { left: 68, right: 14, top: 12, bottom: 46 };
/**
 * ★寸法（余白・Y 帯の幅・パレット段）は layout/tileChrome.ts に置いてある。
 *   LayoutView の行の高さ計算と**同じ数字**を見るため。ここでは従来どおり
 *   PlotView から import できるように re-export だけする。
 */
import {
  MARGIN_COMPACT,
  AXIS_SIDE_W,
  AXIS_SIDE_W_COMPACT,
} from "../layout/tileChrome.ts";
export {
  MARGIN_COMPACT,
  AXIS_SIDE_W,
  AXIS_SIDE_W_COMPACT,
  GATE_PALETTE_H_COMPACT,
} from "../layout/tileChrome.ts";

/**
 * 目盛ラベルの帯の厚み（px）。ここを **ダブルクリック**すると範囲エディタ。
 * ★その外側（チャネル名が出ている帯）は **シングルクリック**でチャネル選択。
 *   2つの当たり判定は**隣り合うだけで重ねない**（同じ点で両方は起きない）。
 */
const TICK_BAND = { normal: 26, compact: 18 };
/**
 * Y 軸のチャネル名の列の幅（px）。軸名は margin.left の**いちばん外側**に
 * 描いてあるので、その列だけをクリックの的にする。
 * X は margin.bottom から目盛帯を引いた残り（下端の1行）を的にする。
 */
const NAME_COL_W = { normal: 25, compact: 19 };

/**
 * プロット種別のセグメント（ツールバー）。
 *
 * ★<select> ではなく **押しっぱなしのボタン列**にする。4択しかなく、
 *   しかもこの画面でいちばん頻繁に切り替えるものなので、1クリックで
 *   届くべき（select は「開く→選ぶ」の2動作）。
 * ★アイコンは付けない。Icon.tsx に「散布」「等高線」に相当する図形が無く、
 *   4つのうち2つだけ絵で1つだけ文字という混ぜ方をすると途端に素人くさい。
 *   （density/scatter/contour/histogram のアイコンは Icon.tsx へ追加を依頼済み）
 * ★文字は従来の <option> と**同じ**にする。略すと書き出し・ヘルプの
 *   呼び方とずれる。
 */
const PLOT_MODES: { id: PlotMode; label: string; title: string; icon: IconName }[] = [
  { id: "density", label: "密度", title: "密度: 2次元ヒストグラムを配色（LUT）で塗る", icon: "density" },
  { id: "dot", label: "散布", title: "散布: ビンに入ったイベントを点で描く", icon: "dots" },
  { id: "contour", label: "等高線", title: "等高線: 密度の等値線だけを描く", icon: "contour" },
  { id: "hist", label: "ヒストグラム", title: "ヒストグラム: X 軸だけの1次元分布", icon: "histogram" },
];

/**
 * ツールバーに W / cofactor の欄が出る表示変換。
 * ★ScaleControl は出す物が無いと空の <span> を返すだけなので、呼び出し側が
 *   「塊ごと出すか」をここで判断する。判断しないと、区切り（.sep）だけが
 *   宙に浮いた行になる。
 */
const SCALE_PARAM_TYPES = new Set<DisplaySpec["type"]>([
  "logicle",
  "hyperlog",
  "asinh",
]);

export interface GridData {
  bins: number;
  xRange: [number, number];
  yRange: [number, number];
  rank: Float32Array;
  counts: Uint16Array;
  outliers: [number, number][];
  nEvents: number;
  /** レンジ内のイベント数。★サーバの bin2d はレンジ外を端のビンにクリップするので、
   *  ズーム中は端が積み上がる。nInRange < nEvents なら UI で必ず知らせる。 */
  nInRange: number;
  gridMax: number;
}

export interface HistData {
  bins: number;
  range: [number, number];
  counts: number[];
}

/** タイルに外から渡す描画データ（LayoutView が一括取得して配る）。 */
export interface PlotData {
  grid: GridData | null;
  hist: HistData | null;
  loading: boolean;
  err: string | null;
}

/** GridResponse -> GridData（base64+zlib の展開は非同期）。 */
export async function decodeGridResponse(res: GridResponse): Promise<GridData> {
  const [rank, counts] = await Promise.all([
    decodeRank(res.rank),
    decodeCounts(res.grid),
  ]);
  return {
    bins: res.bins,
    xRange: res.x_range,
    yRange: res.y_range,
    rank,
    counts,
    outliers: res.outliers ?? [],
    nEvents: res.n_events,
    nInRange: res.n_in_range ?? res.n_events,
    gridMax: res.grid_max,
  };
}

export function toHistData(res: HistogramResponse): HistData {
  return { bins: res.bins, range: res.range, counts: res.counts ?? [] };
}

function toAxisSpec(spec: DisplaySpec): AxisSpec {
  return spec as AxisSpec;
}

export interface PlotViewProps {
  /** 描くサンプル。省略でアクティブサンプル。 */
  sampleId?: string | null;
  /** 描く母集団（この gate_id の中のイベントだけ）。省略でストアの値。 */
  gateId?: string | null;
  /** X / Y 軸のチャネル名（$PnN）。省略でストアの値。 */
  x?: string | null;
  y?: string | null;
  /** プロット種別。省略でストアの値。 */
  plotType?: PlotMode;
  /** 重ねて描くゲート（読み取り専用）。省略時は gateId の直下の子ゲート。 */
  overlayGateIds?: string[] | null;
  /** タイル上部に出す見出し。 */
  title?: string | null;
  /** 小さいタイルとして描く（余白・文字・目盛を詰める）。 */
  compact?: boolean;
  /** 外から与える描画データ。undefined なら自分で取りに行く。 */
  data?: PlotData;
  /** 上部のツールバー。省略時は compact でなければ出す。 */
  showToolbar?: boolean;
  /** GateLayer（作図・編集）を載せるか。省略時は true。 */
  gating?: boolean;
  /**
   * 軸レンジ（display space）。**解決済みの値**を渡すこと。
   * `null` = 「サーバに測らせる（自動モード）」。省略でストアから解決する。
   */
  xRange?: [number, number] | null;
  yRange?: [number, number] | null;
  /** ズーム操作の受け口。省略時はストアを更新する。 */
  onZoom?: (r: {
    xRange?: [number, number] | null;
    yRange?: [number, number] | null;
  }) => void;
  /**
   * 軸範囲の編集口（固定/自動・最小/最大）。
   * 省略時は display ストアを相手にする（単独表示）。レイアウトはタイルを
   * 相手にするものを渡す。★二重実装しないための受け口。
   */
  axisRange?: AxisRangeSource;
  /** タイルのクリック（選択）。 */
  onSelect?: () => void;
  /**
   * 軸のチャネルを変えたとき（軸名のクリック → メニュー）。
   * ★省略時は display ストアを相手にする（単独表示）。レイアウトは
   *   タイルの xChannel / yChannel を書き換えるものを渡す。
   *   セレクトはツールバー・設定行から**消した**ので、これが唯一の受け口。
   */
  onAxisChannel?: (axis: AxisKey, channel: string | null) => void;
  /**
   * ゲートの上で右クリック → 種別メニューで選んだときの掘り下げ。
   * 省略時は自分の母集団と種別を切り替える（単独表示）。
   * レイアウトは新しいタイルを足す。
   */
  onDrillDown?: (gateId: string, mode: PlotMode) => void;
}

export default function PlotView(props: PlotViewProps = {}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  /**
   * 自分で取りに行くときの世代管理（lib/latest.ts）。
   * ★AbortController だけでは足りない。fetch が解決したあとの
   *   **展開（DecompressionStream）は abort で止まらない**ので、
   *   「abort したか」ではなく「まだ自分が最新か」で setState を塞ぐ。
   */
  const latestRef = useRef<LatestRequest | null>(null);
  const latest = (latestRef.current ??= new LatestRequest());

  const compact = !!props.compact;
  const external = props.data !== undefined;
  const showToolbar = props.showToolbar ?? !compact;
  const gating = props.gating ?? true;
  const margin = compact ? MARGIN_COMPACT : MARGIN;

  const [size, setSize] = useState({ w: 640, h: 520 });
  /**
   * 下限で持ち上げる前の**実寸**（.plot-area の contentRect）。
   * ★size は minW/minH で底上げしてあるので、極端に狭いタイルでは
   *   「計算上のプロット下端」が実際の枠より下に来る。軸コントロールを
   *   軸へ寄せる量はこの実寸で頭打ちにしないと、プロットに乗り上げる。
   */
  const [rawSize, setRawSize] = useState({ w: 640, h: 520 });
  /**
   * 軸のバーを**動かしている最中**の軸範囲（display space）。
   * ★ここに値が入っている間は **サーバへ行かない**。目盛・ゲート輪郭・
   *   キャンバスの拡縮だけをクライアント側で動かす（毎フレーム取りに行くと
   *   カクついて実用にならない）。離した瞬間に null に戻り、
   *   ストア側の値が変わることで **1回だけ**取り直しが走る。
   */
  const [axisPreview, setAxisPreview] = useState<{
    x: [number, number] | null;
    y: [number, number] | null;
  }>({ x: null, y: null });
  const onPreviewRange = useCallback(
    (axis: AxisKey, range: [number, number] | null) =>
      setAxisPreview((p) =>
        p[axis] === range ? p : { ...p, [axis]: range },
      ),
    [],
  );

  const [ownGrid, setOwnGrid] = useState<GridData | null>(null);
  const [ownHist, setOwnHist] = useState<HistData | null>(null);
  const [ownLoading, setOwnLoading] = useState(false);
  const [ownErr, setOwnErr] = useState<string | null>(null);
  const [drag, setDrag] = useState<
    { x0: number; y0: number; x1: number; y1: number } | null
  >(null);
  /** 目盛ラベルのダブルクリックで開く軸範囲エディタ。 */
  const [axisPopup, setAxisPopup] = useState<AxisKey | null>(null);
  /**
   * 軸名（チャネル名）のクリックで開くチャネル選択メニュー。
   * ★画面座標で持って body へ portal する。タイルは overflow:hidden なので、
   *   タイルの中に置くとメニューが切れる（4列のときに実測）。
   */
  const [chanMenu, setChanMenu] = useState<{
    axis: AxisKey;
    x: number;
    y: number;
  } | null>(null);

  const plot = useDisplayStore((s) => s.plot);
  const specs = useDisplayStore((s) => s.specs);
  const setSpec = useDisplayStore((s) => s.setSpec);
  const suggestions = useDisplayStore((s) => s.suggestions);
  const fixedRanges = useDisplayStore((s) => s.fixedRanges);
  const setPlot = useDisplayStore((s) => s.setPlot);
  const setAxisChannel = useDisplayStore((s) => s.setAxisChannel);
  const setRangeMode = useDisplayStore((s) => s.setRangeMode);
  const setAxisRange = useDisplayStore((s) => s.setAxisRange);
  const resetAxisRange = useDisplayStore((s) => s.resetAxisRange);
  const resetZoomStore = useDisplayStore((s) => s.resetZoom);
  const zoomAxes = useDisplayStore((s) => s.zoomAxes);
  const activeSampleId = useSessionStore((s) => s.activeSampleId);
  const samples = useSessionStore((s) => s.samples);
  const compKey = useCompStore((s) => s.compKey);
  const gates = useGateStore((s) => s.gates);
  const pushError = useUIStore((s) => s.pushError);

  // ------------------------------------------------------------ props の解決
  const sampleId =
    props.sampleId !== undefined ? props.sampleId : activeSampleId;
  const gateId = props.gateId !== undefined ? props.gateId : plot.gateId;
  const xChannel = props.x !== undefined ? props.x : plot.xChannel;
  const yChannel = props.y !== undefined ? props.y : plot.yChannel;
  const mode: PlotMode = props.plotType ?? plot.mode;
  /** 軸・母集団を props で受けている＝タイルとして使われている。 */
  const tileMode = props.x !== undefined || props.gateId !== undefined;

  const applyZoom = useCallback(
    (r: { xRange?: [number, number] | null; yRange?: [number, number] | null }) => {
      // ★ドラッグズームは「固定値そのものを書き換える」操作。
      //   自動モードだった軸は、見えている範囲を焼いて固定に落ちる。
      if (props.onZoom) props.onZoom(r);
      else zoomAxes(r);
    },
    [props.onZoom, zoomAxes],
  );

  const sample = useMemo(
    () => samples.find((s) => s.sample_id === sampleId) ?? null,
    [samples, sampleId],
  );

  /**
   * 軸ラベル・ドロップダウンの表示名（"APC-A" → "CD4 (APC-A)"）。
   * ★ストアを購読しているので、ChannelPanel でターゲット名を入れた瞬間に
   *   軸が描き直る。書式は render/axis.ts の formatAxisLabel 1本。
   */
  const labelOf = useChannelLabeler(sampleId);

  const xSpec: DisplaySpec = xChannel
    ? (specs[xChannel] ?? { type: "linear", T: 262144 })
    : { type: "linear", T: 262144 };
  const ySpec: DisplaySpec = yChannel
    ? (specs[yChannel] ?? { type: "linear", T: 262144 })
    : { type: "linear", T: 262144 };

  // --------------------------------------------------------------- 軸レンジ
  // ★ここが「サンプルを移動しても軸が動かない」の要。
  //   固定モードのレンジは (チャネル, 表示変換) だけから決まる
  //   （resolveDisplayRange は sampleId を受け取らない）。
  //   自動モードのときだけ null になり、サーバがサンプルごとに測る。
  const xMode: RangeMode = props.axisRange?.x.mode ?? plot.xRangeMode;
  const yMode: RangeMode = props.axisRange?.y?.mode ?? plot.yRangeMode;
  /** サーバへ送る軸指定。★range_space:"display" はここ1箇所で付ける。 */
  const xAxisReq = buildAxisRequest({
    channel: xChannel ?? "",
    spec: xSpec,
    mode: xMode,
    fixed: fixedRanges,
    // タイルは解決済みの値を props で受ける（null = 自動）
    explicit: props.xRange ?? null,
  });
  const yAxisReq = buildAxisRequest({
    channel: yChannel ?? "",
    spec: ySpec,
    mode: yMode,
    fixed: fixedRanges,
    explicit: props.yRange ?? null,
  });
  const xRange: [number, number] | null = xAxisReq.range;
  const yRange: [number, number] | null = yAxisReq.range;

  // 初回: チャネルが未選択なら FSC-A × SSC-A を既定にする（名前で解決。
  // 列インデックスは絶対にハードコードしない — 罠 P6）
  useEffect(() => {
    if (tileMode) return; // タイルの軸は呼び出し側が持つ
    if (!sample) return;
    if (plot.xChannel && plot.yChannel) return;
    const names = sample.channels.map((c) => c.name);
    const x = names.find((n) => n === "FSC-A") ?? names[0] ?? null;
    const y = names.find((n) => n === "SSC-A") ?? names[1] ?? null;
    setPlot({ xChannel: plot.xChannel ?? x, yChannel: plot.yChannel ?? y });
  }, [tileMode, sample, plot.xChannel, plot.yChannel, setPlot]);

  // サイズ追従
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const minW = compact ? 120 : 240;
    const minH = compact ? 100 : 200;
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const r = e.contentRect;
        const w = Math.max(minW, r.width);
        const h = Math.max(minH, r.height);
        // ★毎回新しいオブジェクトを入れない。ResizeObserver は寸法が
        //   変わっていなくても発火する（下限 minW/minH で頭打ちのタイルは
        //   実寸が動いても w/h が同じ）。共有リサイズのドラッグでは全タイルの
        //   Observer が毎フレーム鳴るので、同値の set が全タイルの再描画に化ける。
        setSize((p) => (p.w === w && p.h === h ? p : { w, h }));
        setRawSize((p) =>
          p.w === r.width && p.h === r.height ? p : { w: r.width, h: r.height },
        );
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [compact]);

  // ★プロット（軸の内側）は常に正方形にする。FACS では縦横の縮尺が揃っていないと
  //   集団の形が歪んで見えるため。余った側は中央に寄せる。
  const availW = Math.max(30, size.w - margin.left - margin.right);
  const availH = Math.max(30, size.h - margin.top - margin.bottom);
  const side = Math.max(30, Math.min(availW, availH));
  const plotW = side;
  const plotH = side;
  /** 正方形にした結果あまった分。軸ラベルもこの分だけ動く。 */
  const offX = margin.left + Math.floor((availW - side) / 2);
  const offY = margin.top + Math.floor((availH - side) / 2);
  /**
   * 正方形にするために中央へ寄せた「余り」。
   * ★軸コントロールは軸の**すぐ隣**に置きたいので、この余りぶんだけ寄せ直す。
   *   寄せ直さないと、横長のペイン（単一プロット）で Y のコントロールが
   *   目盛から 130px も離れて左端に取り残される（実測）。
   *   ずらす先はプロット枠の外側の余白（目盛ラベルの手前）なので、
   *   データ領域（canvas / gate-layer）には決してかからない。
   */
  const slackX = offX - margin.left;
  /**
   * X 側の寄せ量（正で上へ）。
   *
   * ★余っていれば「枠の下端 ＋ 目盛ぶん」まで上げる（軸のすぐ下に付ける）。
   * ★**負にもなる**。極端に狭いタイルでは size が下限（minH）で底上げされ、
   *   正方形が .plot-area の実寸を **下へはみ出す**。そのまま枠の下端に
   *   置くと軸のバーがデータ領域に乗る（1150px 幅の4列・最後のタイルで
   *   実測 372px²）。はみ出した分だけ**下げて**よける。
   *   ただし下げるのは「枠の下端にぴったり付く」ところまで。それ以上
   *   下げるとタイルの外へ出る（そのときは目盛ラベルの上に重なるが、
   *   データは1pxも隠さない）。
   */
  const slackY = (() => {
    /** プロット枠の下端から .plot-area の実際の下端まで。 */
    const below = rawSize.h - (offY + side);
    if (below >= margin.bottom) return Math.round(below - margin.bottom);
    return Math.round(Math.min(0, below));
  })();

  // ---------------------------------------------------------------- データ取得
  const fetchData = useCallback(async () => {
    if (external) return; // 外からもらう（loading も props 側）
    // ★取りに行けない条件（サンプル未選択・軸が空）になったら、
    //   ここで「読み込み中」を降ろす。effect の cleanup が飛んでいる要求を
    //   捨てたあとなので、その要求の finally はもう画面に触れない
    //   （旧: abortRef 比較で降ろしていた ぶんの穴埋め）。
    if (!sampleId || !xChannel || (mode !== "hist" && !yChannel)) {
      setOwnLoading(false);
      return;
    }
    // ★前の要求を止め、以後 commit も通さない（到着順ではなく世代で決める）
    const run = latest.run();
    setOwnLoading(true);
    setOwnErr(null);
    try {
      if (mode === "hist") {
        const res = await api.plot.histogram(
          {
            sample_id: sampleId,
            channel: xChannel,
            display: xSpec,
            range: xRange,
            // ★range は display space の値（サーバ既定は analysis なので明示する）
            range_space: "display",
            gate_id: gateId,
            bins: plot.histBins,
            comp_key: compKey,
          },
          { signal: run.signal },
        );
        const data = toHistData(res);
        run.commit(() => {
          setOwnHist(data);
          setOwnGrid(null);
        });
      } else {
        const res: GridResponse = await api.plot.grid(
          {
            sample_id: sampleId,
            // ★range は display space（store/display.ts の buildAxisRequest が
            //   range_space:"display" 付きで組む）。null のときだけサーバが測る。
            x: { ...xAxisReq, channel: xChannel },
            y: { ...yAxisReq, channel: yChannel! },
            gate_id: gateId,
            bins: plot.bins,
            sigma: plot.sigma,
            comp_key: compKey,
            show_outliers: plot.showOutliers,
          },
          { signal: run.signal },
        );
        // ★ここから先（139〜241KB の zlib 展開）は **abort が効かない**。
        //   応答が届いたあとの abort は何も reject しないので、
        //   古い要求のほうが遅く展開を終えて新しい表示を潰しうる
        //   （前のサンプルの密度が、新しいタイトル・軸・ゲートの下に出る）。
        //   展開の前後で「まだ最新か」を見る。
        if (!run.current) return;
        const data = await decodeGridResponse(res);
        run.commit(() => {
          setOwnGrid(data);
          setOwnHist(null);
        });
      }
    } catch (e) {
      if (isAbort(e)) return;
      const ae = pushError(e, "プロットの取得");
      // ★赤帯（pushError）は出すが、**画面の消去は最新のときだけ**。
      //   追い越された古い要求の失敗で、今出ているプロットを消さない。
      run.commit(() => {
        setOwnErr(ae.userMessage);
        setOwnGrid(null);
        setOwnHist(null);
      });
    } finally {
      run.commit(() => setOwnLoading(false));
    }
    // xSpec/ySpec はオブジェクトなので JSON で依存を取る
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    external,
    sampleId,
    xChannel,
    yChannel,
    gateId,
    // ★密度/散布/等高線の切り替えは同じグリッドを描き直すだけなので再取得しない
    //   （§8.5 R6）。ヒストグラムだけ別エンドポイントなので境界だけを見る。
    mode === "hist",
    plot.bins,
    plot.sigma,
    plot.histBins,
    // ★外れ値は **サーバ側の話**。false で投げると outliers:[] が返り、
    //   描画は手元のその空配列を描き直すだけなので、チェックを戻しても
    //   取り直さない限り点は永久に戻らない（描画側の show_outliers だけでは
    //   復元できない）。ここに必ず入れる。
    plot.showOutliers,
    JSON.stringify(xRange),
    JSON.stringify(yRange),
    JSON.stringify(xSpec),
    JSON.stringify(ySpec),
    compKey,
    pushError,
    latest,
  ]);

  useEffect(() => {
    void fetchData();
    // ★依存が変わった時点で、飛んでいる要求は必ず捨てる。
    //   新しい fetchData が早期 return する条件（サンプル未選択・軸が空・
    //   external）では run() が走らないので、ここで切らないと
    //   古い応答だけが後から届いて反映されてしまう。
    return () => latest.dispose();
  }, [fetchData, latest]);

  const grid = external ? (props.data?.grid ?? null) : ownGrid;
  const hist = external ? (props.data?.hist ?? null) : ownHist;
  const loading = external ? !!props.data?.loading : ownLoading;
  const err = external ? (props.data?.err ?? null) : ownErr;

  // ------------------------------------------------------------------ 描画
  /**
   * 背景（白 / 黒）は**種別を問わず**効かせる（密度・散布・等高線・ヒストグラム）。
   * ★線と点の色は背景ごとのインク（render/colormap.ts の plotInk）で描く。
   *   以前は散布・等高線・ヒストグラムを黒インク決め打ちで描いていたので、
   *   黒を密度にしか効かせられなかった。
   * ★GateLayer の `darkPlot` と**同じ条件**にしておく（ずれるとゲートの縁の色が
   *   実際の背景と食い違って、輪郭もラベルも消える）。
   */
  const darkPlot = plot.background === "dark";
  const ink = plotInk(plot.background);

  /**
   * 密度の ImageData（bins² の RGBA）。
   *
   * ★**キャンバスの大きさに依存しない**。中身は grid と配色だけで決まり、
   *   拡縮は drawGrid（drawImage）がやる。以前は描画 effect の中で作っていて、
   *   その effect が plotW/plotH に依存していたため、**リサイズのたびに
   *   bins² の色付けパスと 256KB（bins=256）の確保をやり直していた**。
   *   タイルの共有リサイズでは見えている全タイルが毎フレームこれをやる。
   * ★密度以外（散布・等高線・ヒストグラム）は img を使わないので作らない。
   *   種別を戻したときに作り直すが、リサイズの毎フレームに比べれば桁違いに稀。
   *   （LUT 自体は render/colormap.ts が持つ。ここで省くのは適用パスと確保）
   */
  const densityImage = useMemo(() => {
    if (mode !== "density" || !grid) return null;
    return rankGridToImageData(grid.rank, grid.bins, plot.colormap, {
      reverse: plot.colormapReverse,
      background: plot.background,
    });
  }, [grid, mode, plot.colormap, plot.colormapReverse, plot.background]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = fitCanvas(canvas, plotW, plotH);
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (mode === "hist") {
      if (hist) {
        drawHistogram(ctx, hist.counts, { fill: ink.histFill, stroke: ink.histStroke });
      }
      return;
    }
    if (!grid) return;
    if (mode === "density") {
      const img = densityImage;
      if (!img) return;
      drawGrid(ctx, img, plot.showOutliers ? grid.outliers : [], ink.outlier);
    } else if (mode === "dot") {
      drawDots(ctx, grid.counts, grid.bins, ink.dot);
    } else if (mode === "contour") {
      drawContours(ctx, grid.rank, grid.bins, undefined, ink.contour);
    }
    // ★配色そのものは依存に要らない（densityImage に畳んである）。
    //   ink は背景ごとに同じオブジェクトなので、背景が変わったときだけ描き直す。
    //   ここに残る size 依存（plotW/plotH）は **貼り直しだけ**を起こす。
  }, [grid, hist, mode, densityImage, ink, plot.showOutliers, plotW, plotH]);

  // ------------------------------------------------------------------ 軸
  // ★固定モードでは xRange をそのまま送っているので grid.xRange は同じ値が返る。
  //   自動モードのときだけサーバの実測値がここに入る（= 画面に見えている範囲）。
  const xrKey = JSON.stringify(xRange);
  const yrKey = JSON.stringify(yRange);
  /**
   * バーを離した直後の一瞬だけ **古い grid.xRange** が残るのを避ける。
   * ★固定モードでは要求したレンジがそのまま返ってくる（サーバは echo する）。
   *   なので固定なら要求値を先に信じてよく、そうしないと
   *   「離す → 目盛が一度元に戻る → 新しいデータで飛ぶ」とチラつく。
   *   自動モードのときだけサーバの実測値（grid.xRange）を待つ。
   */
  const xBase = useMemo<[number, number]>(
    () =>
      (xMode === "fixed" ? xRange : null) ??
      grid?.xRange ??
      hist?.range ??
      xRange ??
      fallbackDisplayRange(xSpec),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [grid, hist, xrKey, xMode, JSON.stringify(xSpec)],
  );
  const yBase = useMemo<[number, number]>(
    () =>
      (yMode === "fixed" ? yRange : null) ??
      grid?.yRange ??
      yRange ??
      fallbackDisplayRange(ySpec),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [grid, yrKey, yMode, JSON.stringify(ySpec)],
  );
  /**
   * 画面に出す軸範囲。★バーをドラッグしている間は preview が勝つ。
   * これ1本にしておけば、目盛・軸ラベル・ゲート輪郭・ズーム換算まで
   * 全部そのままライブで追従する（別々に配ると必ずズレる）。
   */
  const xDisplayRange: [number, number] = axisPreview.x ?? xBase;
  const yDisplayRange: [number, number] = axisPreview.y ?? yBase;

  // ------------------------------------------------- 軸範囲の編集口（共通部品）
  /** 単独表示のとき: display ストアを相手にする。 */
  const storeHandlers = useMemo<AxisRangeHandlers>(
    () => ({
      setMode: (axis, m) => setRangeMode(axis, m),
      setRange: (axis, r) => setAxisRange(axis, r),
      full: (axis) => resetAxisRange(axis),
    }),
    [setRangeMode, setAxisRange, resetAxisRange],
  );

  const storeSource = useMemo<AxisRangeSource>(
    () => ({
      x: {
        channel: xChannel,
        spec: xSpec,
        mode: plot.xRangeMode,
        fixed:
          resolveDisplayRange("fixed", xChannel, xSpec, fixedRanges) ??
          fallbackDisplayRange(xSpec),
        shown: null,
        channelLabel: labelOf(xChannel),
      },
      y:
        mode === "hist"
          ? null
          : {
              channel: yChannel,
              spec: ySpec,
              mode: plot.yRangeMode,
              fixed:
                resolveDisplayRange("fixed", yChannel, ySpec, fixedRanges) ??
                fallbackDisplayRange(ySpec),
              shown: null,
              channelLabel: labelOf(yChannel),
            },
      handlers: storeHandlers,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      xChannel,
      yChannel,
      JSON.stringify(xSpec),
      JSON.stringify(ySpec),
      plot.xRangeMode,
      plot.yRangeMode,
      fixedRanges,
      mode,
      labelOf,
      storeHandlers,
    ],
  );

  const axisSource = props.axisRange ?? storeSource;
  /**
   * 軸の隣のコントロールで使う操作口。
   * ★表示変換（リニア / Log / biexponential）は **チャネル単位**の設定なので、
   *   単独表示でもタイルでも display ストアの setSpec が受け口になる。
   *   レンジ側（固定/自動・最小/最大）は呼び出し側の handlers のまま。
   */
  const axisHandlers = useMemo<AxisRangeHandlers>(
    () => ({
      ...axisSource.handlers,
      setScale: (axis, type) => {
        const ch = axis === "x" ? xChannel : yChannel;
        if (!ch) return;
        setSpec(ch, specOfType(type, specs[ch] ?? null, suggestions[ch]?.estimated_W));
        // ★表示変換を変えたら、**そのタイルが持っている明示レンジも捨てる**。
        //   setSpec は「display space が別物になったから」チャネル共通の
        //   固定値（fixedRanges[ch]）を落とすが、タイル側の xRange/yRange は
        //   同じ理由で無意味になるのに残る。resolveDisplayRange はタイルの
        //   明示値を最優先するので、たとえば log の [0.55,0.9] が
        //   biexponential の [0.55,0.9] として読み直され、**誰も指定していない
        //   窓**にそのタイルだけ飛ぶ（同じチャネルの隣のタイルは全範囲に戻る）。
        //   戻しても元の窓には帰らない。
        // ★null = 「このタイルは明示しない」。onZoom の受け口は
        //   store/layout.ts の setTileRange なので、モード（固定/自動）は
        //   そのまま残る（レンジに値を入れたときだけ fixed に落ちる）。
        //   単独表示（props.onZoom なし）はそもそも明示値を持たないので
        //   何もしない — setSpec だけで正しく全範囲へ戻る。
        props.onZoom?.(axis === "x" ? { xRange: null } : { yRange: null });
      },
    }),
    [axisSource.handlers, xChannel, yChannel, specs, suggestions, setSpec, props.onZoom],
  );

  /**
   * 「表示範囲に固定」が焼く値は **いま画面に出ている範囲** にする。
   * ★preview（ドラッグ中の仮の値）は入れない。入れるとバーを掴んだ瞬間に
   *   「掴んだときの土台」が毎フレーム動いて、指の動きの倍だけ飛ぶ。
   */
  const xAxisState: AxisRangeState = { ...axisSource.x, shown: xBase };
  const yAxisState: AxisRangeState | null =
    mode === "hist" || !axisSource.y
      ? null
      : { ...axisSource.y, shown: yBase };

  /** 両軸を全範囲に戻す（「全体表示」/ プロットのダブルクリック）。 */
  const resetZoom = useCallback(() => {
    if (props.axisRange) {
      // タイル: 呼び出し側の受け口（タイルごとの明示値）を使う
      props.axisRange.handlers.full("x");
      if (mode !== "hist" && props.axisRange.y) props.axisRange.handlers.full("y");
      return;
    }
    resetZoomStore(); // 単独表示: 両軸を1回の更新で戻す
  }, [props.axisRange, mode, resetZoomStore]);

  const xTicksAll: Tick[] = useMemo(
    () =>
      ticksForDisplayRange(
        toAxisSpec(xSpec),
        xDisplayRange[0],
        xDisplayRange[1],
        plotW,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(xSpec), xDisplayRange[0], xDisplayRange[1], plotW],
  );
  const yTicksAll: Tick[] = useMemo(
    () =>
      mode === "hist"
        ? []
        : ticksForDisplayRange(
            toAxisSpec(ySpec),
            yDisplayRange[0],
            yDisplayRange[1],
            plotH,
          ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(ySpec), yDisplayRange[0], yDisplayRange[1], plotH, mode],
  );

  /** compact のときは目盛を間引いて潰れないようにする。 */
  const thin = useCallback(
    (ts: Tick[], px: number): Tick[] => {
      if (!compact || ts.length <= 2) return ts;
      const maxN = Math.max(2, Math.floor(px / 44));
      if (ts.length <= maxN) return ts;
      const step = Math.ceil(ts.length / maxN);
      return ts.filter((_, i) => i % step === 0);
    },
    [compact],
  );

  const xTicks = useMemo(() => thin(xTicksAll, plotW), [xTicksAll, plotW, thin]);
  const yTicks = useMemo(() => thin(yTicksAll, plotH), [yTicksAll, plotH, thin]);

  /**
   * ヒストグラムの縦軸（イベント数）の目盛。
   *
   * ★**ページ書き出しと同じ軸に載せる**。書き出し（layout/pageExport.ts の
   *   countAxis）は「T = 件数の最大値の linear spec」を作って display 0..1 を
   *   render/axis.ts の tick 生成に通す。ここだけ半 decade 刻み
   *   （10^floor(log10(max))/2）を手書きしていたので、同じデータで
   *   **画面と書き出しの目盛が食い違っていた**（max=3000 で画面 0/500/…/3000、
   *   書き出し 0/1K/2K/3K）。
   * ★さらに手書き版は 13 本で打ち切っていたので、max=800 では 600 で止まり
   *   **最大値が画面に出なかった**。刻みを niceStep に任せれば 0/200/…/800 と
   *   最大まで届く。
   * ★py の式（plotH - pos*(plotH-2)）は drawHistogram の棒の高さ
   *   （h = v/max * (H-2)）に合わせたもの。linear spec の pos は v/max に
   *   等しいので、目盛と棒の位置関係は従来のまま。
   */
  const histYTicks = useMemo(() => {
    if (mode !== "hist" || !hist) {
      return [] as { v: number; py: number; label: string }[];
    }
    const max = hist.counts.reduce((a, b) => Math.max(a, b), 0);
    if (max <= 0) return [];
    const countSpec: AxisSpec = { type: "linear", T: max };
    const ts = ticks(countSpec, 0, max, plotH);
    return ts.map((t) => ({
      v: t.value,
      py: plotH - t.pos * (plotH - 2),
      label: t.label,
    }));
  }, [hist, mode, plotH]);

  /**
   * バーを動かしている間、**すでに描いてあるキャンバスを CSS で拡縮**して
   * 目盛に付いてこさせる（データは取り直さない）。
   *
   * ★最小値は動かないので原点は「左下」。X は横、Y は縦にだけ効く。
   * ★clip-path は transform の**前**に効くので、拡大したとき（s>1）に
   *   はみ出すぶんを逆算して切る。画素で言えば
   *     見える元座標 = [0, plotW/s]  → 右の切り代 = plotW - plotW/s
   *   縮小（s<1）は内側に収まるので切らない。
   *   これで **枠の外へ 1px も出ない**（データ領域との交差 0px² を守る）。
   */
  const canvasLive = useMemo(() => {
    if (!axisPreview.x && !axisPreview.y) return undefined;
    const ext = (r: [number, number]) => r[1] - r[0];
    const sx = axisPreview.x && ext(xDisplayRange) > 0 ? ext(xBase) / ext(xDisplayRange) : 1;
    const sy =
      axisPreview.y && mode !== "hist" && ext(yDisplayRange) > 0
        ? ext(yBase) / ext(yDisplayRange)
        : 1;
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) return undefined;
    const clipR = sx > 1 ? plotW - plotW / sx : 0;
    const clipT = sy > 1 ? plotH - plotH / sy : 0;
    return {
      transform: `scale(${sx}, ${sy})`,
      transformOrigin: `0px ${plotH}px`,
      clipPath: clipR || clipT ? `inset(${clipT}px ${clipR}px 0px 0px)` : undefined,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [axisPreview, xBase, yBase, xDisplayRange, yDisplayRange, plotW, plotH, mode]);

  const xToPx = useCallback(
    (pos: number) =>
      ((pos - xDisplayRange[0]) / (xDisplayRange[1] - xDisplayRange[0])) * plotW,
    [xDisplayRange, plotW],
  );
  const yToPx = useCallback(
    (pos: number) =>
      plotH - ((pos - yDisplayRange[0]) / (yDisplayRange[1] - yDisplayRange[0])) * plotH,
    [yDisplayRange, plotH],
  );
  const pxToX = useCallback(
    (px: number) =>
      xDisplayRange[0] + (px / plotW) * (xDisplayRange[1] - xDisplayRange[0]),
    [xDisplayRange, plotW],
  );
  const pxToY = useCallback(
    (py: number) =>
      yDisplayRange[0] +
      ((plotH - py) / plotH) * (yDisplayRange[1] - yDisplayRange[0]),
    [yDisplayRange, plotH],
  );

  // ------------------------------------------------------------------ ズーム
  // ★ドラッグ中の mousemove / mouseup は **window** で拾う。要素だけに付けると
  //   プロット外へ出た瞬間にドラッグが切れる（矩形が確定しない）。
  const dragBox = useRef<DOMRect | null>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);

  const finishDrag = useCallback(
    (x1: number, y1: number) => {
      const st = dragStart.current;
      dragStart.current = null;
      dragBox.current = null;
      setDrag(null);
      if (!st) return;
      if (Math.abs(x1 - st.x) < 6 || Math.abs(y1 - st.y) < 6) return; // クリック扱い
      const xr: [number, number] = [
        pxToX(Math.min(st.x, x1)),
        pxToX(Math.max(st.x, x1)),
      ];
      const yr: [number, number] = [
        pxToY(Math.max(st.y, y1)),
        pxToY(Math.min(st.y, y1)),
      ];
      if (mode === "hist") applyZoom({ xRange: xr });
      else applyZoom({ xRange: xr, yRange: yr });
    },
    [pxToX, pxToY, mode, applyZoom],
  );

  const onMouseDown = (e: React.MouseEvent<SVGRectElement>) => {
    if (e.button !== 0) return;
    props.onSelect?.();
    e.preventDefault();
    const box = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - box.left;
    const y = e.clientY - box.top;
    dragBox.current = box;
    dragStart.current = { x, y };
    setDrag({ x0: x, y0: y, x1: x, y1: y });
  };

  useEffect(() => {
    if (!drag) return;
    const move = (ev: MouseEvent) => {
      const box = dragBox.current;
      const st = dragStart.current;
      if (!box || !st) return;
      setDrag({
        x0: st.x,
        y0: st.y,
        x1: ev.clientX - box.left,
        y1: ev.clientY - box.top,
      });
    };
    const up = (ev: MouseEvent) => {
      const box = dragBox.current;
      if (!box) return;
      finishDrag(ev.clientX - box.left, ev.clientY - box.top);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, [drag, finishDrag]);

  // 目盛ダブルクリックのポップアップは Esc で閉じる
  useEffect(() => {
    if (!axisPopup) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAxisPopup(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [axisPopup]);

  const channels = sample?.channels ?? [];

  // ------------------------------------------------- 軸名クリック → チャネル選択
  /**
   * 軸のチャネルを変える受け口。
   * ★レンジは触らない。固定値はチャネルごとに覚えてあるので、
   *   APC-A → PE-A → APC-A と戻せば前の設定が復活する（単独表示）。
   */
  const applyAxisChannel = useCallback(
    (axis: AxisKey, ch: string | null) => {
      if (props.onAxisChannel) props.onAxisChannel(axis, ch);
      else setAxisChannel(axis, ch);
      setChanMenu(null);
    },
    [props.onAxisChannel, setAxisChannel],
  );

  /** 軸名の的をクリックしたとき。★押した場所にメニューを出す。 */
  const openChanMenu = useCallback(
    (axis: AxisKey, e: React.MouseEvent) => {
      e.stopPropagation();
      props.onSelect?.();
      setAxisPopup(null);
      setChanMenu((cur) =>
        cur && cur.axis === axis
          ? null // 同じ軸をもう一度押したら閉じる
          : { axis, x: e.clientX, y: e.clientY },
      );
    },
    [props.onSelect],
  );

  // メニューは Esc / 外側クリックで閉じる
  useEffect(() => {
    if (!chanMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setChanMenu(null);
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest?.(".chan-menu")) return;
      // ★軸名の的そのものは除く。ここで閉じてしまうと、同じ軸をもう一度
      //   押したときに「閉じる → 開く」になって開きっぱなしに見える。
      if (t?.closest?.("[data-chan-pick]")) return;
      setChanMenu(null);
    };
    window.addEventListener("keydown", onKey);
    // ★capture で拾う（下の要素が stopPropagation しても閉じられる）
    window.addEventListener("mousedown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown, true);
    };
  }, [chanMenu]);
  const gateOptions = gates.filter(
    (g) =>
      g.applies_to === "all" ||
      !g.applies_to ||
      (Array.isArray(g.applies_to) && sampleId && g.applies_to.includes(sampleId)),
  );

  const tickStyle = compact ? { fontSize: 9 } : undefined;
  const axisLabelStyle = compact ? { fontSize: 10 } : undefined;

  /** 目盛ラベルの帯（ダブルクリック = 範囲エディタ）の厚み。 */
  const tickBand = compact ? TICK_BAND.compact : TICK_BAND.normal;
  /** Y 軸名の列（クリック = チャネル選択）の幅。 */
  const nameColW = compact ? NAME_COL_W.compact : NAME_COL_W.normal;
  /** チャネルを選べるか（サンプルが読めていて、その軸が意味を持つか）。 */
  const canPickX = channels.length > 0;
  const canPickY = mode !== "hist" && channels.length > 0;
  /**
   * 軸に出す名前。★未選択の軸は空文字になるので、押す場所が分かるように
   * 促し文を出す（軸名クリックが唯一のチャネル選択口なので、空だと詰む）。
   * ★ページ書き出しはこの文字を見ない（layout/pageExport.ts が別に組む）。
   */
  const PICK_HINT = "クリックしてチャネルを選ぶ";
  const xName = labelOf(xChannel) || (canPickX ? PICK_HINT : "");
  const yName =
    mode === "hist"
      ? "イベント数"
      : labelOf(yChannel) || (canPickY ? PICK_HINT : "");

  /**
   * ツールバーに変換パラメータ（logicle の W / asinh の cofactor）の塊を出すか。
   * ★ScaleControl は出す物が無いと**空の <span>**を返す。それを知らずに
   *   区切り（.sep）を並べると、何も無い場所に縦線だけが残る。
   * ★判定の材料は ScaleControl が読むのと同じ display ストアの spec
   *   （xSpec / ySpec は specs[channel] から解決済み）なので、食い違わない。
   */
  const showScaleParams =
    (!!xChannel && SCALE_PARAM_TYPES.has(xSpec.type)) ||
    (mode !== "hist" && !!yChannel && SCALE_PARAM_TYPES.has(ySpec.type));

  return (
    <div className={"plotview" + (compact ? " compact" : "")}>
      {props.title != null && (
        <div className="plot-tile-title" title={props.title}>
          {props.title}
        </div>
      )}
      {showToolbar && (
        <div className="plot-toolbar">
          {/*
            ★並びは「何を描くか（種別・母集団）→ どう描くか（解像度・配色）→
              操作（戻す・取り直す）→ 状態」。塊の境目は .sep だけで示す。
              以前は全部が同じ 8px 間隔だったので、どれが関係する組なのか
              読み取れなかった（＝フォームの羅列に見えていた原因）。
          */}
          <div className="tb-group" role="group" aria-label="プロット種別">
            <span className="eyebrow">種別</span>
            <div className="btn-group">
              {PLOT_MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className="sm"
                  aria-pressed={mode === m.id}
                  title={m.title}
                  onClick={() => setPlot({ mode: m.id })}
                >
                  {/* ★アイコンと語を両方出す。4種は形で見分けられるが、
                      「等高線」と「密度」は初見だと語が無いと迷う。 */}
                  <Icon name={m.icon} size={14} />
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <span className="sep" />

          <label className="tb-group">
            <span className="eyebrow">ゲート</span>
            <select
              className="tb-gate"
              value={gateId ?? ""}
              title="この母集団（ゲート）の中のイベントだけを描く"
              onChange={(e) => setPlot({ gateId: e.target.value || null })}
            >
              <option value="">全イベント</option>
              {gateOptions.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>

          {mode !== "hist" && (
            <>
              <span className="sep" />

              {/* 解像度の組（ビン数と平滑化は必ずセットで考える）。 */}
              <div className="tb-group">
                <label className="tb-group">
                  <span className="eyebrow">ビン</span>
                  <select
                    value={plot.bins}
                    title="密度グリッドの分割数（大きいほど細かいが重い）"
                    onChange={(e) => setPlot({ bins: Number(e.target.value) })}
                  >
                    {[64, 128, 256, 512].map((b) => (
                      <option key={b} value={b}>
                        {b}²
                      </option>
                    ))}
                  </select>
                </label>
                <label className="tb-group">
                  <span className="eyebrow">σ</span>
                  <input
                    className="tb-num"
                    type="number"
                    step="0.1"
                    min="0"
                    max="3"
                    title="密度グリッドにかけるガウス平滑化の強さ（0 で無し）"
                    value={plot.sigma}
                    onChange={(e) => setPlot({ sigma: Number(e.target.value) })}
                  />
                </label>
              </div>

              <span className="sep" />

              <ColormapControl disabled={mode !== "density"} />

              <label className="chk" title="密度グリッドの外れ値（極端に疎なビン）を点で重ねる">
                <input
                  type="checkbox"
                  checked={plot.showOutliers}
                  onChange={(e) => setPlot({ showOutliers: e.target.checked })}
                />
                外れ値
              </label>
            </>
          )}

          {/* ★背景は種別を問わず効くので、ヒストグラムでも出す
              （配色の組から外したのはそのため）。 */}
          <span className="sep" />
          <PlotBackgroundControl />

          {/* ★X / Y の**チャネル**はここでは選ばない。プロットの軸に出ている
              チャネル名をクリックして選ぶ（要望）。
              ★変換の種別（リニア/Log/biexponential）も軸のすぐ隣で選ぶ。
              ここに残すのは logicle の W / asinh の cofactor を触る欄だけで、
              その変換を使っているときしか出ない。 */}
          {showScaleParams && (
            <>
              <span className="sep" />
              <div className="tb-group">
                <span className="eyebrow">変換</span>
                <ScaleControl channel={xChannel} paramsOnly label="X" />
                <ScaleControl
                  channel={mode === "hist" ? null : yChannel}
                  paramsOnly
                  label="Y"
                />
              </div>
            </>
          )}

          <span className="spacer" />

          <div className="tb-group">
            <button
              type="button"
              className="ghost sm"
              onClick={() => resetZoom()}
              title="両軸をこの表示変換の全範囲に戻す（固定モードのまま）"
            >
              全体表示
            </button>
            <button
              type="button"
              className="ghost sm"
              onClick={() => void fetchData()}
              title="いまの設定でサーバからデータを取り直す"
            >
              <Icon name="reset" size={13} />
              再描画
            </button>
          </div>

          {/*
            件数。★数字は .mono（等幅）にする。桁で幅が揺れると、
              取り直すたびに右端の文字列が踊って落ち着かない。
            ★レンジ外が端のビンに積み上がっている状態は **必ず目に入れる**
              （黙って隠すと、クリップされた山を本物の集団と読んでしまう）。
          */}
          {loading ? (
            <span className="plot-status">
              <span className="spinner" aria-hidden="true" />
              読み込み中…
            </span>
          ) : grid ? (
            grid.nInRange < grid.nEvents ? (
              <span className="plot-status warn" role="status">
                <Icon name="warning" size={13} />
                範囲内 <span className="mono">{grid.nInRange.toLocaleString()}</span>
                {" / "}
                <span className="mono">{grid.nEvents.toLocaleString()}</span> イベント
                <span className="faint">（範囲外は端のビンに寄る）</span>
              </span>
            ) : (
              <span className="plot-status">
                <span className="mono">{grid.nEvents.toLocaleString()}</span> イベント
                <span className="faint">/</span>
                最大ビン <span className="mono">{grid.gridMax}</span>
              </span>
            )
          ) : hist ? (
            <span className="plot-status">
              <span className="mono">
                {hist.counts.reduce((a, b) => a + b, 0).toLocaleString()}
              </span>{" "}
              イベント
            </span>
          ) : null}
        </div>
      )}

      {/*
        ゲートのツールパレットを出す段。プロット領域の「外」に置くための受け皿で、
        GateLayer がここへ portal する（見つからなければ従来どおり .plot-area に出す）。
        データ領域に重ねると低FSC・高SSC のあたりが隠れて作図の邪魔になるため。

        ★**常に置く**（gating が false のタイルでも）。compact では CSS が
          min-height でこの段を確保するので、選択の有無でプロットの大きさが
          変わらない（選択中のタイルだけ 47px 小さかった不具合）。
      */}
      <div className="gate-palette-slot" />

      {/*
        ★軸コントロールは「それぞれの軸のすぐ隣」に置く（要望）。
          Y はプロットの左の縦帯（上端＝最大 / 下端＝最小）、
          X はプロットの下の横一列。ツールバーに軸範囲の段は作らない。
      */}
      <div className="plot-body">
        {yAxisState && (
          <div
            className={"axis-side y" + (compact ? " compact" : "")}
            style={{ width: compact ? AXIS_SIDE_W_COMPACT : AXIS_SIDE_W }}
          >
            <AxisInlineControl
              axis="y"
              state={yAxisState}
              handlers={axisHandlers}
              compact={compact}
              offset={offY}
              span={plotH}
              inset={slackX}
              onPreviewRange={onPreviewRange}
            />
          </div>
        )}
        <div className="plot-main">
      <div className="plot-area" ref={wrapRef}>
        <canvas
          ref={canvasRef}
          className="plot-canvas"
          // ★背景はプロット枠の内側だけ。canvas はプロット領域とぴったり
          //   同じ大きさなので枠と一致する。
          // ★**白も必ず塗る**。密度の空ビンは透明で描くので、背景を塗らないと
          //   下の面がそのまま見える。以前は「黒のときだけ塗る」で、白は旧 CSS の
          //   `.plot-area { background:#fff }` に頼っていた。UI を暗いテーマに
          //   したときにそれを外したら、「背景: 白」を選んでもプロットが暗い
          //   カードの色で出る（利用者の設定が画面で効かない）退行になった。
          //   プロットの背景は UI のテーマとは別の、利用者が選ぶ設定である。
          style={{
            left: offX,
            top: offY,
            background: backgroundCss(plot.background),
            // ★軸のバーを動かしている間だけ（それ以外は undefined = 素のまま）
            ...canvasLive,
          }}
        />
        <svg className="plot-svg" width={size.w} height={size.h}>
          <g transform={`translate(${offX},${offY})`}>
            {/*
              データ領域の枠。★色は CSS（.plot-frame → --plot-frame）が持つ。
                presentation attribute には var() が書けないのでクラスで渡す。
                ここを直に #c8c8c8 と書いていたので、暗いテーマだと
                明るい灰色の箱が浮いていた。
            */}
            <rect
              className="plot-frame"
              x={0}
              y={0}
              width={plotW}
              height={plotH}
              fill="none"
            />
            {/* X 目盛 */}
            {xTicks.map((t) => {
              const px = xToPx(t.pos);
              if (px < -1 || px > plotW + 1) return null;
              return (
                <g key={`x${t.value}`} transform={`translate(${px},${plotH})`}>
                  <line className="tick-mark" y2={compact ? 3 : 5} />
                  <text
                    y={compact ? 13 : 18}
                    textAnchor="middle"
                    className="tick"
                    style={tickStyle}
                  >
                    {t.label}
                  </text>
                </g>
              );
            })}
            {/* Y 目盛 */}
            {mode === "hist"
              ? histYTicks.map((t) => (
                  <g key={`hy${t.v}`} transform={`translate(0,${t.py})`}>
                    <line className="tick-mark" x2={compact ? -3 : -5} />
                    <text
                      x={compact ? -5 : -8}
                      dy={4}
                      textAnchor="end"
                      className="tick"
                      style={tickStyle}
                    >
                      {/* ★書式も tick 生成器のもの（formatTickLabel）をそのまま使う */}
                      {t.label}
                    </text>
                  </g>
                ))
              : yTicks.map((t) => {
                  const py = yToPx(t.pos);
                  if (py < -1 || py > plotH + 1) return null;
                  return (
                    <g key={`y${t.value}`} transform={`translate(0,${py})`}>
                      <line className="tick-mark" x2={compact ? -3 : -5} />
                      <text
                        x={compact ? -5 : -8}
                        dy={4}
                        textAnchor="end"
                        className="tick"
                        style={tickStyle}
                      >
                        {t.label}
                      </text>
                    </g>
                  );
                })}
            {/*
              軸ラベル（＝チャネル名）。**ここをクリックするとチャネルを選ぶ**。

              ★当たり判定は文字ではなく <rect>（軸名の帯）に持たせる。
                文字そのものだと 12px の細い的になり、狙って押せない。
              ★帯は「目盛ラベルの帯」と**隣り合うだけで重ならない**:
                  X: 枠のすぐ下 = 目盛（ダブルクリック）/ その下の1行 = 軸名（クリック）
                  Y: いちばん左の列 = 軸名（クリック）/ その右 = 目盛（ダブルクリック）
                同じ点で両方が起きることはないので、どちらが開くか予測できる。
              ★<g> ごと hover させて、軸名に下線が出る（押せると分かる）。
            */}
            <g
              className={"axis-name-hit x" + (canPickX ? "" : " off")}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={canPickX ? (e) => openChanMenu("x", e) : undefined}
            >
              {canPickX && (
                <rect
                  data-chan-pick="x"
                  x={0}
                  y={plotH + tickBand}
                  width={plotW}
                  height={Math.max(10, margin.bottom - tickBand)}
                  fill="transparent"
                >
                  <title>クリックで X 軸のチャネルを選ぶ</title>
                </rect>
              )}
              <text
                x={plotW / 2}
                y={plotH + (compact ? 26 : 38)}
                textAnchor="middle"
                className={"axis-label" + (labelOf(xChannel) ? "" : " axis-hint")}
                style={axisLabelStyle}
                pointerEvents="none"
              >
                {xName}
              </text>
            </g>
            <g
              className={"axis-name-hit y" + (canPickY ? "" : " off")}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={canPickY ? (e) => openChanMenu("y", e) : undefined}
            >
              {canPickY && (
                <rect
                  data-chan-pick="y"
                  x={-margin.left}
                  y={0}
                  width={nameColW}
                  height={plotH}
                  fill="transparent"
                >
                  <title>クリックで Y 軸のチャネルを選ぶ</title>
                </rect>
              )}
              <text
                transform={`translate(${-margin.left + (compact ? 10 : 14)},${plotH / 2}) rotate(-90)`}
                textAnchor="middle"
                className={
                  "axis-label" +
                  (mode === "hist" || labelOf(yChannel) ? "" : " axis-hint")
                }
                style={axisLabelStyle}
                pointerEvents="none"
              >
                {yName}
              </text>
            </g>

            {/* ゲート層。編集するタイルだけ GateLayer、それ以外は読み取り専用の輪郭 */}
            {gating ? (
              <GateLayer
                width={plotW}
                height={plotH}
                xChannel={xChannel}
                yChannel={yChannel}
                xSpec={xSpec}
                ySpec={ySpec}
                xDisplayRange={xDisplayRange}
                yDisplayRange={yDisplayRange}
                sampleId={sampleId}
                onDrillDown={props.onDrillDown}
              />
            ) : (
              <GateOutlines
                width={plotW}
                height={plotH}
                xChannel={xChannel}
                yChannel={yChannel}
                xSpec={xSpec}
                ySpec={ySpec}
                xDisplayRange={xDisplayRange}
                yDisplayRange={yDisplayRange}
                sampleId={sampleId}
                parentGateId={gateId}
                gateIds={props.overlayGateIds ?? null}
                histMode={mode === "hist"}
                compact={compact}
                /* ★縁は編集層（GateLayer）と **同じ規則**の gateCasing。
                     以前は「背景と同じ色」で縁取っていたため、黒背景では
                     縁も黒になり、濃い中間色のゲート（GATE_COLORS は全部そう）が
                     線も名前も沈んで読めなかった。選択中のタイル（編集層）とも
                     見た目が食い違っていた。白背景では従来どおり白い縁。 */
                halo={gateCasing(darkPlot)}
              />
            )}

            {/* ドラッグでズーム */}
            <rect
              x={0}
              y={0}
              width={plotW}
              height={plotH}
              fill="transparent"
              className="zoom-hit"
              onMouseDown={onMouseDown}
              onDoubleClick={() => resetZoom()}
            />
            {/* ★ズーム矩形の色も CSS（--accent / --accent-bg）。
                  presentation attribute には var() が書けないのでクラスで渡す。 */}
            {drag && (
              <rect
                x={Math.min(drag.x0, drag.x1)}
                y={Math.min(drag.y0, drag.y1)}
                width={Math.abs(drag.x1 - drag.x0)}
                height={Math.abs(drag.y1 - drag.y0)}
                className="zoom-marquee"
                strokeDasharray="4 3"
                pointerEvents="none"
              />
            )}

            {/*
              目盛ラベルの帯。**ダブルクリックで min/max を直接編集**する
              （プロットの内側ではないのでゲート作図の邪魔をしない）。
              ★すぐ上（左）のプロット面はダブルクリックが「全体に戻す」なので、
                的が薄いと数 px 外しただけで設定した軸範囲が消える。枠に接する
                側は 1px も削らず、**軸名の帯とは反対側で**区切る:
                  X: 枠の下 +1 から tickBand まで（その下が軸名）
                  Y: 軸名の列の右から 枠の左 -2 まで
            */}
            <rect
              x={0}
              y={plotH + 1}
              width={plotW}
              height={
                canPickX
                  ? Math.max(12, tickBand - 1)
                  : Math.max(tickBand, margin.bottom - 2)
              }
              fill="transparent"
              style={{ cursor: "text" }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                setAxisPopup("x");
              }}
            >
              <title>ダブルクリックで X 軸の最小・最大を編集</title>
            </rect>
            {mode !== "hist" && (
              <rect
                x={-margin.left + (canPickY ? nameColW : 2)}
                y={0}
                width={Math.max(
                  10,
                  margin.left - (canPickY ? nameColW : 2) - 2,
                )}
                height={plotH}
                fill="transparent"
                style={{ cursor: "text" }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  setAxisPopup("y");
                }}
              >
                <title>ダブルクリックで Y 軸の最小・最大を編集</title>
              </rect>
            )}
          </g>
        </svg>

        {/*
          ★ドラッグ補正モード。ON の間だけプロットの上に載り、縦ドラッグが
            S[X軸の色素 → Y軸の検出器] を動かす（ゲート作図とは排他）。
          ★svg の**後ろ**に置く = 上に載る。ドラッグ中はプレビューが
            ゲートの輪郭を隠すが、これは意図的（係数を動かしている最中の
            ゲート位置はもう正しくない。§3.1）。
          ★編集できるタイル（gating）にだけ出す。パレットもそこに出るので
            「今どちらのモードか」を同じ場所で示せる。
        */}
        {gating && (
          <CompDragLayer
            width={plotW}
            height={plotH}
            left={offX}
            top={offY}
            sampleId={sampleId}
            gateId={gateId}
            xChannel={xChannel}
            yChannel={yChannel}
            xSpec={xSpec}
            ySpec={ySpec}
            xDisplayRange={xDisplayRange}
            yDisplayRange={yDisplayRange}
            histMode={mode === "hist"}
            compact={compact}
          />
        )}

        {axisPopup && (axisPopup === "x" ? xAxisState : yAxisState) && (
          /* ★器は base.css の .menu（面・影・出現アニメ）に載せる。
               .axis-popup は位置と横一列だけを足す。 */
          <div
            className="menu axis-popup"
            style={
              axisPopup === "x"
                ? { left: Math.max(4, offX), top: Math.min(size.h - 46, offY + plotH + 24) }
                : { left: 4, top: Math.max(4, offY + plotH / 2 - 20) }
            }
          >
            <AxisRangeRow
              axis={axisPopup}
              state={(axisPopup === "x" ? xAxisState : yAxisState)!}
              handlers={axisHandlers}
              compact
            />
            <button
              type="button"
              className="ghost sm icon axis-popup-x"
              title="閉じる"
              aria-label="閉じる"
              onClick={() => setAxisPopup(null)}
            >
              <Icon name="close" size={12} />
            </button>
          </div>
        )}

        {/*
          状態の表示。★どれも「アイコン＋1行」で中央に落ち着かせる。
            素のテキストが枠の真ん中に浮いていると、説明なのか失敗なのか
            区別が付かない。
          ★pointer-events は CSS 側で切ってある（下のプロット・軸名クリックを
            取り上げない）。空の状態でも軸名を押してチャネルを選べる動線を
            塞がないため。
        */}
        {!sampleId && (
          <div className="plot-empty">
            <Icon name="open" size={compact ? 16 : 22} />
            {compact ? "サンプル未選択" : "左のリストから FCS を読み込んでください。"}
          </div>
        )}
        {sampleId && !xChannel && (
          <div className="plot-empty">
            <Icon name="channels" size={compact ? 16 : 22} />
            X 軸を選んでください
          </div>
        )}
        {/*
          ★compact（タイル）は従来どおり**隅のチップ**。中央に出すと、
            前のプロットが見えているのに全部隠す（共有リサイズでは毎フレーム出る）。
          ★単独表示では「まだ1枚も描けていない」ときだけ中央に出す。
            描き替えの最中は上のツールバーの件数欄が spinner を持つので、
            プロットの上に箱を重ねない（点滅して煩わしい）。
        */}
        {loading && (compact || (!grid && !hist)) && (
          <div className="plot-loading">
            <span className="spinner" aria-hidden="true" />
            読み込み中…
          </div>
        )}
        {err && (
          <div className="plot-error" role="alert">
            <Icon name="warning" size={compact ? 16 : 22} />
            {err}
          </div>
        )}
      </div>

          <div className={"axis-side x" + (compact ? " compact" : "")}>
            <AxisInlineControl
              axis="x"
              state={xAxisState}
              handlers={axisHandlers}
              compact={compact}
              // ★offset は **バーを軸に重ねる**ための実値。必ず offX を渡す。
              offset={offX}
              // ★軸の右に余っている幅。offset と対にして中身をバーの中央へ
              //   揃えるのに使う（rawSize = .plot-area の実寸 = 帯の幅）。
              trailing={Math.max(0, rawSize.w - offX - plotW)}
              span={plotW}
              inset={slackY}
              onPreviewRange={onPreviewRange}
            />
          </div>
        </div>
      </div>

      {/* 軸名クリックで開くチャネル選択メニュー（body へ portal） */}
      {chanMenu && (
        <ChannelMenu
          axis={chanMenu.axis}
          at={chanMenu}
          channels={channels}
          current={chanMenu.axis === "x" ? xChannel : yChannel}
          labelOf={labelOf}
          onPick={(ch) => applyAxisChannel(chanMenu.axis, ch)}
          onClose={() => setChanMenu(null)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 軸名クリックで開くチャネル選択メニュー
//
// ★body へ portal する。タイル（.lay-tile）は overflow:hidden なので、
//   タイルの中に置くと 4列のときにメニューが切れて選べない。
// ★19ch あるので絞り込み欄を付ける。上下キーと Enter でも選べる。
// ---------------------------------------------------------------------------
function ChannelMenu(props: {
  axis: AxisKey;
  at: { x: number; y: number };
  channels: { name: string }[];
  current: string | null;
  labelOf: (name: string | null) => string;
  onPick: (channel: string | null) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: props.at.x,
    top: props.at.y,
  });

  /** 開いた直後に、画面からはみ出さない位置へ寄せ直す。 */
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const left = Math.max(4, Math.min(props.at.x + 6, window.innerWidth - r.width - 6));
    const top = Math.max(4, Math.min(props.at.y + 6, window.innerHeight - r.height - 6));
    setPos((p) => (p.left === left && p.top === top ? p : { left, top }));
  }, [props.at.x, props.at.y]);

  const hits = props.channels.filter((c) => {
    if (!q.trim()) return true;
    const s = q.trim().toLowerCase();
    return (
      c.name.toLowerCase().includes(s) ||
      props.labelOf(c.name).toLowerCase().includes(s)
    );
  });

  return createPortal(
    /* ★器は base.css の .menu（面・枠・影・出現アニメ）。.chan-menu は
         「画面座標に固定」「縦積み」「幅」だけを足す。
         position:fixed は plot.css 側（base.css より後に読まれる）で勝つ。 */
    <div
      className="menu chan-menu"
      ref={boxRef}
      role="listbox"
      aria-label={`${props.axis === "x" ? "X" : "Y"} 軸のチャネル`}
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="chan-menu-head">
        <span className="eyebrow">
          {props.axis === "x" ? "X" : "Y"} 軸のチャネル
        </span>
        {/* ★19ch あるので「いま何件に絞れているか」を出す。打つ手応えになる。 */}
        <span className="eyebrow chan-menu-count">
          {hits.length}/{props.channels.length}
        </span>
      </div>
      <div className="chan-menu-search">
        <Icon name="search" size={12} />
        <input
          /* ★type を明示する。属性セレクタ（base.css の input[type="text"]）は
               属性が無いと当たらないので、付けないと素の入力欄に戻る。 */
          type="text"
          className="chan-menu-q"
          autoFocus
          value={q}
          placeholder="絞り込み（名前・ターゲット）"
          aria-label="チャネルの絞り込み"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") props.onClose();
            // ★1件に絞れているなら Enter で決める（打ちながら選べる）
            if (e.key === "Enter" && hits.length === 1) props.onPick(hits[0].name);
          }}
        />
      </div>
      <div className="chan-menu-list">
        <button
          type="button"
          role="option"
          aria-selected={!props.current}
          className={
            "menu-item chan-menu-item none" + (props.current ? "" : " on")
          }
          onClick={() => props.onPick(null)}
        >
          <span className="chan-menu-name">—（未選択）</span>
        </button>
        {hits.map((c) => {
          const label = props.labelOf(c.name);
          /**
           * 検出器名（$PnN）を等幅で右に添えると、"APC-A" / "BV510-A" が
           * 縦に揃って目で追える。
           * ★ラベル表記が "ターゲット (検出器)" のときは既に入っているので
           *   添えない（"CD4 (APC-A)  APC-A" になるのを防ぐ）。
           */
          const showDet = label !== c.name && !label.includes(`(${c.name})`);
          return (
            <button
              type="button"
              key={c.name}
              role="option"
              aria-selected={c.name === props.current}
              title={showDet ? `${label} — ${c.name}` : label}
              className={
                "menu-item chan-menu-item" +
                (c.name === props.current ? " on" : "")
              }
              onClick={() => props.onPick(c.name)}
            >
              <span className="chan-menu-name">{label}</span>
              {showDet && <span className="chan-menu-det">{c.name}</span>}
            </button>
          );
        })}
        {!hits.length && <div className="chan-menu-empty">該当なし</div>}
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// 読み取り専用のゲート輪郭（タイル用）
//
// ★編集できるレイヤ（GateLayer）はページに1つだけ載せたい（window の
//   capture でマウスを拾うため）。選択していないタイルにはこの軽い描画だけを
//   重ねる。頂点は analysis space なので、軸の表示変換を通して画素に写す。
// ---------------------------------------------------------------------------
interface OutlineProps {
  width: number;
  height: number;
  xChannel: string | null;
  yChannel: string | null;
  xSpec: DisplaySpec;
  ySpec: DisplaySpec;
  xDisplayRange: [number, number];
  yDisplayRange: [number, number];
  sampleId: string | null;
  parentGateId: string | null;
  gateIds: string[] | null;
  histMode: boolean;
  compact: boolean;
  /** ゲート名の袋文字の色。黒背景のときは黒で縁取る。 */
  halo: string;
}

function GateOutlines(p: OutlineProps) {
  const gates = useGateStore((s) => s.gates);
  const counts = useGateStore((s) => s.counts);
  const clipId = `tile-clip-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const tx = useMemo(
    () => buildAxisTransform(p.xSpec as AxisSpec),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(p.xSpec)],
  );
  const ty = useMemo(
    () => buildAxisTransform(p.ySpec as AxisSpec),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(p.ySpec)],
  );

  const px = (v: number) =>
    ((tx.transform(v) - p.xDisplayRange[0]) /
      (p.xDisplayRange[1] - p.xDisplayRange[0])) *
    p.width;
  const py = (v: number) =>
    p.height -
    ((ty.transform(v) - p.yDisplayRange[0]) /
      (p.yDisplayRange[1] - p.yDisplayRange[0])) *
      p.height;

  const shown = gates.filter((g) => {
    if (g.type === "boolean") return false;
    const a = g.applies_to;
    if (a && a !== "all") {
      if (Array.isArray(a)) {
        if (!p.sampleId || !a.includes(p.sampleId)) return false;
      } else if (a !== p.sampleId) return false;
    }
    if (p.gateIds) return p.gateIds.includes(g.id);
    return (g.parent ?? null) === (p.parentGateId ?? null);
  });

  /**
   * 四分割の十字を **1グループにつき1枚だけ** 描くための持ち主。
   * ★以前は `quadrant === "Q1"` の1枚が描いていた。そのため
   *   - Q1 を消すと、残る Q2〜Q4 は数え続けるのに線が1本も出ない
   *   - グループ印の無い旧データは誰も描かない
   *   という壊れ方をしていた（GateLayer 側と同じ規則に揃える）。
   * ★持ち主は「shown の中で最初に出てきた1枚」。GateLayer の当たり判定も
   *   同点なら先頭を採るので、描く枚と掴める枚が一致する。
   */
  const crossOwner = new Set<string>();
  {
    const seen = new Set<string>();
    for (const g of shown) {
      if (g.type !== "quadrant") continue;
      const grp = (g as { quadrant_group?: string }).quadrant_group;
      const key = typeof grp === "string" && grp ? grp : `solo:${g.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      crossOwner.add(g.id);
    }
  }

  const here = p.sampleId ? (counts[p.sampleId] ?? {}) : {};
  const fs = p.compact ? 9 : 10.5;

  const nodes = shown.map((g) => {
    const color = gateColorOf(g, gates);
    const label = (() => {
      const c = here[g.id];
      return c ? `${g.name} ${c.pct_parent.toFixed(1)}%` : g.name;
    })();
    const ch = g.channels ?? [];

    // 1次元（区間）ゲート
    if (g.type === "range") {
      const onX = ch[0] === p.xChannel;
      const onY = !p.histMode && ch[0] === p.yChannel;
      if (!onX && !onY) return null;
      const f = onX ? px : py;
      const lo = Number.isFinite(g.lo) ? f(g.lo as number) : onX ? 0 : p.height;
      const hi = Number.isFinite(g.hi) ? f(g.hi as number) : onX ? p.width : 0;
      const a = Math.min(lo, hi);
      const b = Math.max(lo, hi);
      return (
        <g key={g.id}>
          <rect
            x={onX ? a : 0}
            y={onX ? 0 : a}
            width={onX ? b - a : p.width}
            height={onX ? p.height : b - a}
            fill={color}
            fillOpacity={0.05}
          />
          {[a, b].map((v, i) => (
            <g key={i}>
              {/* 下地（縁）→ 芯の順。寸法は編集層の非選択時と同じ 3.6 / 1.4 */}
              <line
                x1={onX ? v : 0}
                y1={onX ? 0 : v}
                x2={onX ? v : p.width}
                y2={onX ? p.height : v}
                stroke={p.halo}
                strokeWidth={3.6}
                strokeOpacity={0.85}
              />
              <line
                x1={onX ? v : 0}
                y1={onX ? 0 : v}
                x2={onX ? v : p.width}
                y2={onX ? p.height : v}
                stroke={color}
                strokeWidth={1.4}
              />
            </g>
          ))}
          <text
            x={onX ? (a + b) / 2 : p.width / 2}
            y={onX ? 11 : (a + b) / 2 - 3}
            textAnchor="middle"
            fontSize={fs}
            fill={color}
            style={{ paintOrder: "stroke", stroke: p.halo, strokeWidth: 3 }}
          >
            {label}
          </text>
        </g>
      );
    }

    if (p.histMode) return null;

    // 軸の並び（チャネルが逆に刺さっているゲートも描くだけはする）
    const swapped = ch[0] === p.yChannel && ch[1] === p.xChannel;
    if (!swapped && !(ch[0] === p.xChannel && ch[1] === p.yChannel)) return null;
    const X = (v: number[]) => px(swapped ? v[1] : v[0]);
    const Y = (v: number[]) => py(swapped ? v[0] : v[1]);

    if (g.type === "quadrant") {
      const xs = swapped ? g.ysplit : g.xsplit;
      const ys = swapped ? g.xsplit : g.ysplit;
      if (xs == null || ys == null) return null;
      const cx = px(xs);
      const cy = py(ys);
      const q = g.quadrant ?? "Q1";
      const lx = q === "Q1" || q === "Q3" ? cx - 4 : cx + 4;
      const ly = q === "Q1" || q === "Q2" ? cy - 4 : cy + 12;
      return (
        <g key={g.id}>
          {crossOwner.has(g.id) && (
            <>
              <line x1={cx} y1={0} x2={cx} y2={p.height} stroke={p.halo} strokeWidth={3.6} strokeOpacity={0.85} />
              <line x1={0} y1={cy} x2={p.width} y2={cy} stroke={p.halo} strokeWidth={3.6} strokeOpacity={0.85} />
              <line x1={cx} y1={0} x2={cx} y2={p.height} stroke={color} strokeWidth={1.4} />
              <line x1={0} y1={cy} x2={p.width} y2={cy} stroke={color} strokeWidth={1.4} />
            </>
          )}
          <text
            x={lx}
            y={ly}
            textAnchor={q === "Q1" || q === "Q3" ? "end" : "start"}
            fontSize={fs}
            fill={color}
            style={{ paintOrder: "stroke", stroke: p.halo, strokeWidth: 3 }}
          >
            {label}
          </text>
        </g>
      );
    }

    let pts: [number, number][] = [];
    if (g.type === "polygon" && g.vertices?.length) {
      pts = g.vertices.map((v) => [X(v), Y(v)]);
    } else if (g.type === "rect") {
      const x0 = g.xmin ?? 0;
      const x1 = g.xmax ?? 0;
      const y0 = g.ymin ?? 0;
      const y1 = g.ymax ?? 0;
      const corners: number[][] = [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ];
      pts = corners.map((v) => [X(v), Y(v)]);
    } else if (g.type === "ellipse") {
      const cx = g.cx ?? 0;
      const cy = g.cy ?? 0;
      const rx = g.rx ?? 0;
      const ry = g.ry ?? 0;
      const th = g.angle_rad ?? 0;
      const N = 48;
      // ★analysis space で楕円を離散化してから画素へ写す。非線形軸では
      //   画素空間の楕円にはならない（SVG の <ellipse> は使えない）。
      for (let i = 0; i < N; i += 1) {
        const t = (i / N) * Math.PI * 2;
        const ax = rx * Math.cos(t);
        const ay = ry * Math.sin(t);
        const vx = cx + ax * Math.cos(th) - ay * Math.sin(th);
        const vy = cy + ax * Math.sin(th) + ay * Math.cos(th);
        pts.push([X([vx, vy]), Y([vx, vy])]);
      }
    } else {
      return null;
    }

    const clean = pts.filter(
      (q) => Number.isFinite(q[0]) && Number.isFinite(q[1]),
    );
    if (clean.length < 3) return null;
    const d =
      `M ${clean[0][0]} ${clean[0][1]} ` +
      clean.slice(1).map((q) => `L ${q[0]} ${q[1]}`).join(" ") +
      " Z";
    const lx = Math.max(2, Math.min(...clean.map((q) => q[0])));
    const ly = Math.max(fs, Math.min(...clean.map((q) => q[1])) - 3);
    return (
      <g key={g.id}>
        <path
          d={d}
          fill="none"
          stroke={p.halo}
          strokeWidth={3.6}
          strokeOpacity={0.85}
          strokeLinejoin="round"
          strokeDasharray={swapped ? "2 3" : undefined}
        />
        <path
          d={d}
          fill={color}
          fillOpacity={0.04}
          stroke={color}
          strokeWidth={1.4}
          strokeLinejoin="round"
          strokeDasharray={swapped ? "2 3" : undefined}
        />
        <text
          x={Math.min(lx, p.width - 4)}
          y={ly}
          fontSize={fs}
          fill={color}
          style={{ paintOrder: "stroke", stroke: p.halo, strokeWidth: 3 }}
        >
          {label}
        </text>
      </g>
    );
  });

  return (
    <g pointerEvents="none">
      <defs>
        <clipPath id={clipId}>
          <rect x={-2} y={-2} width={p.width + 4} height={p.height + 4} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>{nodes}</g>
    </g>
  );
}

// ---------------------------------------------------------------------------
// 配色 / 反転 / 背景（単独表示にもレイアウトにも同じものを置く）
//
// ★<select> の <option> には色が付けられない（OS 依存で無視される）ので、
//   グラデーション帯を出す小さなカスタムドロップダウンを自前で持つ。
//   色の定義は shared/colormaps.json（render/colormap.ts が読む）。
// ---------------------------------------------------------------------------
/**
 * カラーマップの見本帯。
 *
 * ★`background` だけは **インラインで良い**。これはテーマの色ではなく
 *   **データ（LUT そのもの）**で、shared/colormaps.json から作る値なので
 *   トークンには置けない。寸法・角丸・縁は CSS（.cmap-swatch）が持つ。
 */
function Swatch({
  cmap,
  reverse,
  wide,
}: {
  cmap: (typeof COLORMAP_LIST)[number]["id"];
  reverse: boolean;
  /** 一覧の中で使う大きい帯。 */
  wide?: boolean;
}) {
  return (
    <span
      aria-hidden
      className={"cmap-swatch" + (wide ? " wide" : "")}
      style={{ background: colormapGradient(cmap, reverse) }}
    />
  );
}

/**
 * 密度プロットの配色と反転。
 * ★背景（白 / 黒）はここに入れない（{@link PlotBackgroundControl}）。
 *   配色は密度にしか効かないので密度以外では止めるが、背景は全種別に効く。
 *   以前は背景もこの中にあったので、散布図などでは背景まで押せなかった。
 */
export function ColormapControl({ disabled = false }: { disabled?: boolean }) {
  const cmap = useDisplayStore((s) => s.plot.colormap);
  const reverse = useDisplayStore((s) => s.plot.colormapReverse);
  const setColormap = useDisplayStore((s) => s.setColormap);
  const setColormapReverse = useDisplayStore((s) => s.setColormapReverse);

  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const info = colormapInfo(cmap);

  // 外側クリック / Esc で閉じる
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    /* ★disabled（密度以外）は CSS の .off が opacity と pointer-events を持つ。
         見た目が死んでいるのに押せると、効かない操作を延々試させることになる。 */
    <span ref={rootRef} className={"cmap-ctl" + (disabled ? " off" : "")}>
      <span className="eyebrow">配色</span>

      {/*
        ★ボタンの顔は **グラデーションそのもの**。以前は白地に細い文字と
          小さな帯で、ただの飾りの付いた箱に見えていた。viridis と jet は
          帯を見れば一目で分かる（名前を読むより速い）。名前は帯の右に
          小さく残す（書き出しの設定と突き合わせるときに要る）。
      */}
      <button
        type="button"
        className="cmap-btn"
        title={`${info.label} — ${info.desc}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`配色: ${info.label}${reverse ? "（反転）" : ""}`}
        onClick={() => setOpen((v) => !v)}
      >
        <Swatch cmap={info.id} reverse={reverse} />
        <span className="cmap-name">
          {info.label}
          {reverse ? "（反転）" : ""}
        </span>
        <Icon name="chevron-down" size={12} className="cmap-caret" />
      </button>

      <label className="chk" title="LUT を逆順にする（低密度と高密度の色が入れ替わる）">
        <input
          type="checkbox"
          checked={reverse}
          onChange={(e) => setColormapReverse(e.target.checked)}
        />
        反転
      </label>

      {open && (
        /* ★器は base.css の .menu / .menu-item。1行 26px 固定なので、
             名前＋説明の2行に開くぶんだけ .cmap-item で高さを解放する。 */
        <div className="menu cmap-menu" role="listbox" aria-label="配色">
          {COLORMAP_LIST.map((c) => (
            <button
              type="button"
              key={c.id}
              role="option"
              aria-selected={c.id === info.id}
              title={c.desc}
              className={"menu-item cmap-item" + (c.id === info.id ? " on" : "")}
              onClick={() => {
                setColormap(c.id);
                setOpen(false);
              }}
            >
              <Swatch cmap={c.id} reverse={reverse} wide />
              <span className="cmap-item-text">
                <span className="cmap-item-name">
                  {c.label}
                  {c.bg === "dark" && (
                    <span className="cmap-item-bg">・黒背景推奨</span>
                  )}
                </span>
                <span className="cmap-item-desc">{c.desc}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

/**
 * プロットの描画背景（白 / 黒）。
 *
 * ★**種別を問わず効く**（密度・散布・等高線・ヒストグラム）。線と点の色は
 *   render/colormap.ts の plotInk が背景ごとに持つ。
 * ★**UI テーマとは別のユーザー設定**なので、sun / moon のアイコンは使わない
 *   （画面右上のテーマ切替と同じ絵になり、どちらを触っているか分からなくなる）。
 *   文字 "白" / "黒" は2文字しかないのでセグメントでも十分に小さい。
 * ★押下の色は base.css の button[aria-pressed="true"] が持つ。
 * ★配色を変えると推奨背景（shared/colormaps.json の bg）が自動で当たるが、
 *   ここを押した後はその選択を保つ（「自動」で追従に戻す）。
 */
export function PlotBackgroundControl() {
  const background = useDisplayStore((s) => s.plot.background);
  const locked = useDisplayStore((s) => s.plot.backgroundLocked);
  const setBackground = useDisplayStore((s) => s.setBackground);
  const resetBackground = useDisplayStore((s) => s.resetBackground);

  const bgBtn = (v: Background, label: string) => (
    <button
      type="button"
      key={v}
      className="sm"
      aria-pressed={background === v}
      title={
        `プロットの背景を${label}にする` +
        (locked ? "（配色を変えてもこの選択を保つ）" : "")
      }
      onClick={() => setBackground(v)}
    >
      {label}
    </button>
  );

  return (
    <span className="plot-bg-ctl" role="group" aria-label="プロットの背景">
      <span className="eyebrow">背景</span>
      <span className="btn-group">
        {bgBtn("light", "白")}
        {bgBtn("dark", "黒")}
      </span>
      {locked && (
        <button
          type="button"
          className="ghost sm"
          title="背景を配色の推奨値に自動追従させる"
          onClick={() => resetBackground()}
        >
          <Icon name="reset" size={12} />
          自動
        </button>
      )}
    </span>
  );
}

/**
 * 軸スケール（display spec）の切り替え。§4.2 build_transform の spec をそのまま作る。
 *
 * ★`paramsOnly` のときは種別セレクトを出さず、W / cofactor だけを出す。
 *   種別は **軸のすぐ隣**（AxisControl.tsx の AxisInlineControl）で選ぶので、
 *   同じセレクトを2箇所に出さないため。
 */
export function ScaleControl({
  channel,
  paramsOnly,
  label,
}: {
  channel: string | null;
  paramsOnly?: boolean;
  /**
   * 欄の前に出す軸の印（"X" / "Y"）。
   * ★paramsOnly のときは中身が空になることが多い（linear / log では
   *   W も cofactor も無い）。空の欄に印だけ残らないよう、**出す物が
   *   あるときだけ**印も出す。
   */
  label?: string;
}) {
  const spec = useDisplayStore((s) =>
    channel ? (s.specs[channel] ?? null) : null,
  );
  const setSpec = useDisplayStore((s) => s.setSpec);
  const suggestion = useDisplayStore((s) => (channel ? s.suggestions[channel] : undefined));
  if (!channel) return null;
  const cur: DisplaySpec = spec ?? { type: "linear", T: 262144 };
  const hasParam =
    cur.type === "logicle" || cur.type === "hyperlog" || cur.type === "asinh";

  const change = (type: DisplaySpec["type"]) =>
    setSpec(channel, specOfType(type, cur, suggestion?.estimated_W));

  return (
    <span className="scale-ctl">
      {label && (!paramsOnly || hasParam) && (
        <span className="scale-ctl-lbl">{label}</span>
      )}
      {!paramsOnly && (
        <select value={cur.type} onChange={(e) => change(e.target.value as DisplaySpec["type"])}>
          <option value="linear">linear</option>
          <option value="logicle">logicle</option>
          <option value="asinh">asinh</option>
          <option value="log">log10</option>
        </select>
      )}
      {(cur.type === "logicle" || cur.type === "hyperlog") && (
        <input
          type="number"
          step="0.05"
          min="0.1"
          max="2.25"
          title="W（線形化する decade 数。M=4.5 なら上限 2.25）"
          value={cur.W}
          onChange={(e) =>
            setSpec(channel, { ...cur, W: Number(e.target.value) } as DisplaySpec)
          }
        />
      )}
      {cur.type === "asinh" && (
        <input
          type="number"
          step="10"
          min="1"
          title="cofactor"
          value={cur.cofactor}
          onChange={(e) =>
            setSpec(channel, { ...cur, cofactor: Number(e.target.value) } as DisplaySpec)
          }
        />
      )}
    </span>
  );
}
