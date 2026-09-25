/**
 * ★ドラッグ補正モード — プロットの上で直接ドラッグして補正係数を合わせる。
 *
 * 「コンペンセーションモードのボタンを押したら、各プロットの中で
 *   ドラッグ&ドロップするだけでコンペがかかるようにしたい」（要望）
 * 「左下から右上に斜めの破線を入れ、その右下側では縦に、左上側では横に
 *   ドラッグでコンペをかけられるようにしてください」（要望・2方向化）
 * 「補正モードの時の説明書きは一切不要です、表示スペースが狭くなるので」（要望）
 *
 * 仕様（設計の要点をそのままコードに置く）
 * ---------------------------------------------------------------------------
 * 1. モードは {@link useCompDragMode}。ON の間だけプロット上のドラッグが補正操作
 *    になり、**ゲート作図とは排他**（GateLayer は window capture の入口で降りる）。
 * 2. 蛍光×蛍光のプロットを **左下→右上の対角破線**で2つに割る。
 *    - **右下側**（x/w + y/h > 1）: **縦ドラッグ** = `S[X軸の色素 → Y軸の検出器]`。
 *      下へ引く = 係数が増える = Y軸方向に集団が寝る。
 *    - **左上側**: **横ドラッグ** = `S[Y軸の色素 → X軸の検出器]`（逆方向の漏れ込み）。
 *      左へ引く = 係数が増える = X軸方向に集団が寝る。
 *    どちらかは **押した瞬間の位置**で決め、ドラッグ中は変えない。
 *    ★文字では説明しない。**カーソルの形**（右下 ns-resize / 左上 ew-resize）と
 *      基準線の向き（右下=水平 / 左上=垂直）だけで示す。
 * 3. **ドラッグ中はサーバに行かない**。掴む前に 2ch ぶんの値を1回だけ取り
 *    （/api/comp/drag-source、最大5万イベント）、ブラウザ内でシアー＋再ビニング
 *    して 60fps で追従する。離した時点で PUT /api/comp（＝全体を計算し直す）。
 * 4. **陰性 / 陽性の中央値**を基準線として重ねる（縦ドラッグ = 水平線・
 *    X の下位/上位25%、横ドラッグ = 垂直線・Y の下位/上位25%）。
 *    ★線は残す（合わせる目印なので機能する）。添える文字は**数値だけ**。
 * 5. ドラッグ中だけ、いま動かしている係数を隅に小さく出す（例
 *    「CD4→CD8 2.860」）。離したら消す。**それ以外の文字は出さない**。
 * 6. 確定したセルの出所は **「手入力」**（provenance='manual'）として記録する。
 *    行列エディタ（CompView）がセルを色で分けているので、後から
 *    「どのセルを手で合わせたか」が分かる。★論文で問われる情報。
 * 7. モードを抜ければ通常操作。PUT は履歴に1段積まれるので **Undo で戻せる**。
 * 8. 確定してよいのは **いまの状態で取り直した元データ**だけ。PUT /api/comp は
 *    差分ではなく **全置換**（クライアントが組み立てた行列がそのまま採用される）
 *    なので、古い応答の `matrix` を土台に1セルだけ書き換えて送ると、その間に
 *    入った補正が**黙って巻き戻る**。連続で微調整したときに1回目が消えるのがこれ。
 *    ★comp_key の一致だけでは足りない。自分の PUT が飛んでいる最中は comp_key が
 *      まだ古いままなので「一致している＝新しい」と誤判定する。軸やゲートを
 *      変えた直後も `src` は古い応答を持ったままで、そのまま確定すると
 *      **別のセル**（古い x_index / y_index）を書き換えてしまう。
 *    ★追いついていない間は掴んでも**保留**にし、届いた瞬間にその位置から本番の
 *      ドラッグに変える（指を離さずに続けられる ＝ 連続の微調整を捨てない）。
 *
 * ★シアーが厳密である理由と数式は render/compPreview.ts の冒頭に書いてある。
 *   逆方向は shearSwapped（X と Y を入れ替えるだけ。近似ではない）。
 * ★ドラッグ中はゲートの輪郭が隠れる（プレビューが上に載る）。これは意図的で、
 *   古い comp_key で引かれたゲートの位置は、係数を動かしている最中は
 *   もう正しくないため（§3.1）。離せば新しい comp_key で数え直して再表示される。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import api from "../api/client.ts";
import type { CompDragSourceResponse, DisplaySpec } from "../api/types.ts";
import { inflateBase64 } from "../render/decode.ts";
import { backgroundCss, rankGridToImageData } from "../render/colormap.ts";
import { drawGrid, fitCanvas } from "../render/canvas.ts";
import { buildAxisTransform } from "../render/axis.ts";
import type { AxisSpec } from "../render/axis.ts";
import { beginDrag } from "../lib/drag.ts";
import type { DragSession } from "../lib/drag.ts";
import {
  analysisEdges,
  binCounts,
  deltaFromK,
  densityRank,
  dirAt,
  kFromDrag,
  medianAt,
  medianLinePx,
  medianShearedY,
  quantileSplit,
  shear,
  shearK,
  shearSwapped,
  smoothGrid,
  suggestBins,
} from "../render/compPreview.ts";
import type { DragDir } from "../render/compPreview.ts";
import {
  applyCompDragEntry,
  useCompDragMode,
  useCompStore,
} from "../store/comp.ts";
import { useDisplayStore } from "../store/display.ts";
import { useChannelLabeler } from "../store/labels.ts";
import { useSessionStore } from "../store/session.ts";
import { useUIStore } from "../store/ui.ts";

/** プレビューに載せるイベント数の上限（サーバ側も同じ値でクランプする）。 */
export const PREVIEW_MAX_EVENTS = 50_000;
/** 陰性 / 陽性とみなす裾の割合。 */
export const TAIL_FRAC = 0.25;
/** 係数の可動域。これを超える値は行列として意味を持たない。 */
export const S_MIN = -5;
export const S_MAX = 50;
/**
 * 「保留のまま離した」ときに知らせるかの閾値（画素・|dx|+|dy|）。
 * ★ただ押しただけ（＝値は変わらない）で毎回メッセージを出すと邪魔なので、
 *   実際に引いた（＝合わせようとした）ときだけ「反映していない」と言う。
 */
const PENDING_SLOP = 3;

export type { DragDir };

export interface CompDragLayerProps {
  /** プロット枠（軸の内側）の画素サイズと、.plot-area 内での左上。 */
  width: number;
  height: number;
  left: number;
  top: number;
  sampleId: string | null;
  gateId: string | null;
  xChannel: string | null;
  yChannel: string | null;
  xSpec: DisplaySpec;
  ySpec: DisplaySpec;
  xDisplayRange: [number, number];
  yDisplayRange: [number, number];
  /** ヒストグラム表示（Y が「イベント数」なので補正ドラッグはできない）。 */
  histMode: boolean;
  compact?: boolean;
}

interface DragSource extends CompDragSourceResponse {
  /**
   * この元データを取ったときの srcKey（サンプル / ゲート / 2軸 / comp_key）。
   * ★「いまの srcKey と一致するか」が**確定してよいかの唯一の判定**。
   *   comp_key だけを見ると、軸を切り替えた直後の古い応答を「新しい」と誤判定して
   *   古い x_index / y_index のセルを書き換えてしまう。
   */
  fetchKey: string;
  xs: Float32Array;
  ys: Float32Array;
  /** X の下位 / 上位25%（**縦**ドラッグの陰性 / 陽性）。 */
  xNeg: Int32Array;
  xPos: Int32Array;
  /** Y の下位 / 上位25%（**横**ドラッグの陰性 / 陽性）。 */
  yNeg: Int32Array;
  yPos: Int32Array;
  /** シアーの梃子: X 上位の中央値（縦） / Y 上位の中央値（横）。 */
  xLever: number;
  yLever: number;
}

interface LiveDrag {
  dir: DragDir;
  /** 掴んだ位置の analysis 座標（dir="y" なら Y、"x" なら X）。 */
  grab: number;
  k: number;
  value: number;
}

/**
 * ドラッグ1回ぶんの不変量。**掴んだ瞬間（保留からの昇格なら昇格した瞬間）**に
 * 確定させて、離すまで差し替えない。
 * ★特に `src` をここに握るのが要点。window に貼ったハンドラは開始時の closure を
 *   持ち続けるので、確定処理が state の `src` を見ると「開始時の元データ」と
 *   「掴んだあとに届いた別の元データ」が混ざる（＝別の行列を土台に PUT する）。
 */
interface DragCtx {
  dir: DragDir;
  /** プロット枠の左上（client 座標）。 */
  left: number;
  top: number;
  /** シアーの梃子（漏れ込み元の陽性側の中央値）。 */
  lever: number;
  /** 動かす前の係数。 */
  base: number;
  sinvSelf: number;
  sinvCross: number;
  /** ★確定はこの元データに対してだけ行う。 */
  src: DragSource;
}

/** 元データが追いつくまで「押したまま」待っているドラッグ。 */
interface PendingDrag {
  /** ★向きは**押した瞬間の位置**で決める（昇格しても変えない）。 */
  dir: DragDir;
  /** 押した位置と、いちばん新しいマウス位置（昇格したらここを掴んだ点にする）。 */
  x0: number;
  y0: number;
  x: number;
  y: number;
  /** 押してから動いた距離（|dx|+|dy| の最大）。 */
  moved: number;
}

/** base64(zlib(float32 LE)) -> Float32Array（バイト境界がずれても安全にコピー）。 */
async function decodeF32(b64: string): Promise<Float32Array> {
  const bytes = await inflateBase64(b64);
  const n = bytes.byteLength >> 2;
  const out = new Float32Array(n);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < n; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

function fmt(v: number, d = 4): string {
  return Number.isFinite(v) ? v.toFixed(d) : "—";
}

export default function CompDragLayer(props: CompDragLayerProps) {
  const {
    width,
    height,
    left,
    top,
    sampleId,
    gateId,
    xChannel,
    yChannel,
    xSpec,
    ySpec,
    xDisplayRange,
    yDisplayRange,
    histMode,
  } = props;

  const enabled = useCompDragMode((s) => s.enabled);
  const compKey = useCompStore((s) => s.compKey);
  /**
   * 補正の PUT が飛んでいる間。★comp_key はまだ古いままなので、これを見ないと
   * 「自分が今まさに置き換えている行列」を土台に2本目を確定してしまう。
   */
  const compBusy = useCompStore((s) => s.busy);
  const samples = useSessionStore((s) => s.samples);
  const plot = useDisplayStore((s) => s.plot);
  const push = useUIStore((s) => s.push);
  const pushError = useUIStore((s) => s.pushError);
  const labelOf = useChannelLabeler(sampleId);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const rafRef = useRef<number | null>(null);
  /** いま掴んでいるドラッグ（lib/drag.ts）。降りるのは stop() ひとつだけ。 */
  const sessionRef = useRef<DragSession | null>(null);
  /** ドラッグ中の値。60fps で動かすので state ではなく ref に持つ。 */
  const liveRef = useRef<LiveDrag | null>(null);
  /** 掴んでいる間だけ有る不変量（null = まだ本番になっていない）。 */
  const ctxRef = useRef<DragCtx | null>(null);
  /** 元データ待ちで保留にしているドラッグ。 */
  const pendingRef = useRef<PendingDrag | null>(null);
  /**
   * 確定した直後、サーバの新しい絵が来るまで見せ続けるシアー量。
   * ★離した瞬間に live を捨てるので、これが無いと保持中の描き直しが k=0 になり、
   *   「確定したのに一瞬だけ寝ていない絵に戻る」ちらつきが出る。
   */
  const heldRef = useRef<{ k: number; dir: DragDir } | null>(null);
  /** シアー後の値を書き込む作業用バッファ（毎フレーム確保しない）。 */
  const scratchRef = useRef<{ x: Float32Array; y: Float32Array } | null>(null);

  const [src, setSrc] = useState<DragSource | null>(null);
  const [loading, setLoading] = useState(false);
  const [live, setLive] = useState<LiveDrag | null>(null);
  /**
   * いまカーソルがどちらの領域にいるか。★カーソルの形と基準線の向きを
   * これで切り替える（文字を出さずに「どちらが効くか」を示す唯一の手段）。
   */
  const [hover, setHover] = useState<DragDir>("y");
  /**
   * 離してからサーバの新しい絵が来るまでプレビューを出したままにする。
   * ここを false にすると、確定直後に一瞬だけ**古い（寝ていない）絵**が出る。
   */
  const [holding, setHolding] = useState(false);

  // --------------------------------------------------------------- 使えるか
  const sample = useMemo(
    () => samples.find((s) => s.sample_id === sampleId) ?? null,
    [samples, sampleId],
  );
  const isFluor = useCallback(
    (ch: string | null) =>
      !!ch && !!sample?.channels.find((c) => c.name === ch && c.is_fluor),
    [sample],
  );

  /**
   * 使えない理由（null なら使える）。
   * ★**画面には出さない**（要望: 補正モードの説明書きは一切不要）。
   *   押したときにだけメッセージ帯へ流す。
   */
  const blocked: string | null = useMemo(() => {
    if (!sampleId) return "サンプルが選ばれていません。";
    if (histMode)
      return "ヒストグラムでは補正ドラッグできません（Y が「イベント数」）。散布図にしてください。";
    if (!xChannel || !yChannel) return "X / Y の両方にチャネルが要ります。";
    if (xChannel === yChannel) return "X と Y が同じチャネルです。";
    const bad = [xChannel, yChannel].filter((c) => !isFluor(c));
    if (bad.length)
      return `補正は蛍光×蛍光でしか効きません（散乱・Time は $SPILLOVER の対象外。§8.2-C4）。蛍光chでない軸: ${bad.join(
        " / ",
      )}`;
    return null;
  }, [sampleId, histMode, xChannel, yChannel, isFluor]);

  // ------------------------------------------------- 掴む前に1回だけ取りに行く
  const srcKey = enabled && !blocked
    ? [sampleId, gateId ?? "", xChannel, yChannel, compKey ?? ""].join(" ")
    : null;

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (!srcKey) {
      setSrc(null);
      // ★取りに行かないなら保持を解いておく。解かないと「確定できない」状態の
      //   まま固まり、モードに戻ってきたときに掴めなくなる。
      setHolding(false);
      return;
    }
    const key = srcKey;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    let alive = true;
    setLoading(true);
    (async () => {
      try {
        const res = await api.comp.dragSource(
          {
            sample_id: sampleId!,
            gate_id: gateId,
            x_channel: xChannel!,
            y_channel: yChannel!,
            comp_key: compKey,
            max_events: PREVIEW_MAX_EVENTS,
          },
          { signal: ctrl.signal },
        );
        const [xs, ys] = await Promise.all([decodeF32(res.x), decodeF32(res.y)]);
        if (!alive || ctrl.signal.aborted) return;
        // ★2方向ぶん。縦ドラッグは X の裾、横ドラッグは Y の裾で切る。
        const sx = quantileSplit(xs, TAIL_FRAC);
        const sy = quantileSplit(ys, TAIL_FRAC);
        setSrc({
          ...res,
          fetchKey: key,
          xs,
          ys,
          xNeg: sx.neg,
          xPos: sx.pos,
          yNeg: sy.neg,
          yPos: sy.pos,
          xLever: medianAt(xs, sx.pos),
          yLever: medianAt(ys, sy.pos),
        });
        scratchRef.current = {
          x: new Float32Array(xs.length),
          y: new Float32Array(ys.length),
        };
      } catch (e) {
        if (!alive || ctrl.signal.aborted) return;
        setSrc(null);
        pushError(e, "ドラッグ補正の元データ取得");
      } finally {
        if (alive) {
          setLoading(false);
          setHolding(false);
        }
      }
    })();
    return () => {
      alive = false;
      ctrl.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [srcKey, pushError]);

  useEffect(() => () => abortRef.current?.abort(), []);

  // --------------------------------------------------------------- 座標の写像
  // ★analysis 値 -> 画素 は medianLinePx（render/compPreview.ts）に置いた。
  //   log 軸のクリップを「軸の外」として区別する必要があり、そこはテストが要る。
  /** 画素（上が 0）-> analysis Y。 */
  const toAnalysisY = useCallback(
    (py: number): number => {
      const tr = buildAxisTransform(ySpec as AxisSpec);
      const [lo, hi] = yDisplayRange;
      return tr.inverse(lo + ((height - py) / height) * (hi - lo));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(ySpec), yDisplayRange[0], yDisplayRange[1], height],
  );
  /** 画素（左が 0）-> analysis X。 */
  const toAnalysisX = useCallback(
    (px: number): number => {
      const tr = buildAxisTransform(xSpec as AxisSpec);
      const [lo, hi] = xDisplayRange;
      return tr.inverse(lo + (px / width) * (hi - lo));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(xSpec), xDisplayRange[0], xDisplayRange[1], width],
  );

  /** 再ビニングのビン境界（analysis space）。ドラッグ中は変わらないので1度だけ。 */
  const bins = useMemo(
    () => Math.min(plot.bins, suggestBins(src?.n ?? 0)),
    [plot.bins, src],
  );
  const edges = useMemo(() => {
    if (!src) return null;
    return {
      x: analysisEdges(xSpec as AxisSpec, xDisplayRange[0], xDisplayRange[1], bins),
      y: analysisEdges(ySpec as AxisSpec, yDisplayRange[0], yDisplayRange[1], bins),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    src,
    bins,
    JSON.stringify(xSpec),
    JSON.stringify(ySpec),
    xDisplayRange[0],
    xDisplayRange[1],
    yDisplayRange[0],
    yDisplayRange[1],
  ]);

  // ------------------------------------------------------------- プレビュー描画
  const paint = useCallback(
    (k: number, dir: DragDir) => {
      const canvas = canvasRef.current;
      const s = src;
      const e = edges;
      if (!canvas || !s || !e) return;
      const ctx = fitCanvas(canvas, width, height);
      if (!ctx) return;
      // ★長さも見る。別のサンプル・別のゲートに切り替わると件数が変わるので、
      //   「あるかどうか」だけで使い回すと途中までしか描かれない。
      let scratch = scratchRef.current;
      if (!scratch || scratch.x.length !== s.xs.length) {
        scratch = { x: new Float32Array(s.xs.length), y: new Float32Array(s.ys.length) };
        scratchRef.current = scratch;
      }
      // ★向きで式を入れ替える（どちらも Sherman–Morrison で厳密）。
      if (dir === "y") {
        shear(s.xs, s.ys, k, s.sinv_yy, s.sinv_yx, scratch.x, scratch.y);
      } else {
        shearSwapped(s.xs, s.ys, k, s.sinv_xx, s.sinv_xy, scratch.x, scratch.y);
      }
      const counts = binCounts(scratch.x, scratch.y, e.x, e.y);
      const sm = smoothGrid(counts, bins, plot.sigma);
      const rank = densityRank(sm, counts);
      const img = rankGridToImageData(rank, bins, plot.colormap, {
        reverse: plot.colormapReverse,
        background: plot.background,
      });
      drawGrid(ctx, img, []);
    },
    [
      src,
      edges,
      bins,
      width,
      height,
      plot.sigma,
      plot.colormap,
      plot.colormapReverse,
      plot.background,
    ],
  );

  /**
   * 掴んだ瞬間・保持中・軸や配色が変わったときに描き直す。
   * ★依存に `live` そのものを入れてはいけない（1フレームに2回描くことになる。
   *   実測: mousemove 40 回で描画 80 回 → 40 回）。動かしている間の描画は
   *   onMove の requestAnimationFrame 1本に任せる。
   */
  const dragging = !!live;
  useEffect(() => {
    if (!dragging && !holding) return;
    // 掴んでいる間は live の k、離したあとの保持中は**確定した k**で描く
    // （liveRef は離した時点で捨てるので、ここで拾わないと k=0 の絵に戻る）。
    const l = liveRef.current ?? heldRef.current;
    paint(l?.k ?? 0, l?.dir ?? "y");
  }, [dragging, holding, paint]);

  /**
   * ドラッグ中に呼ぶ関数は**必ず最新のものを使う**。
   * ★保留から昇格したドラッグは、押した時点の closure のまま動き続けるので、
   *   paint をそこで捕まえると**古い元データ**を描き続ける（新しい絵が来ても
   *   古い集団を寝かせたプレビューが出る）。
   */
  const fnRef = useRef({ paint, toAnalysisX, toAnalysisY });
  useEffect(() => {
    fnRef.current = { paint, toAnalysisX, toAnalysisY };
  }, [paint, toAnalysisX, toAnalysisY]);

  // --------------------------------------------------------------- ドラッグ本体
  /**
   * いま画面に出ている元データで **確定してよいか**。
   * ★`src` が「ある」だけでは足りない。次のどれでも土台はもう古い:
   *   - サンプル / ゲート / 軸 / comp_key を変えた直後。取り直しが終わるまで
   *     `src` は古い応答を持ったままなので、確定すると**古い行列**を土台に、
   *     しかも軸を変えた場合は**古い x_index / y_index のセル**に書いてしまう。
   *   - 自分の確定が飛んでいる最中（holding / ストアの busy）。応答が返るまで
   *     comp_key は古いままなので、comp_key の一致では「古い」と分からない。
   *   PUT /api/comp は差分ではなく**全置換**なので、古い土台で確定すると
   *   直前の補正が黙って巻き戻る（連続の微調整で1回目が消えるのがこれ）。
   */
  const canCommit = !!src && src.fetchKey === srcKey && !holding && !compBusy;
  /** 元データが追いついていない最中（掴んでも保留になる）。 */
  const settling = !blocked && !canCommit && (loading || holding || compBusy);

  /**
   * 掴んだ向きと元データから、ドラッグ1回ぶんの不変量を作る。
   * ★梃子（漏れ込み元の陽性側）が無い組み合わせはここで閉じる ＝ 掴ませない。
   */
  const makeCtx = useCallback(
    (dir: DragDir, rect: { left: number; top: number }, s: DragSource): DragCtx | null => {
      const lever = dir === "y" ? s.xLever : s.yLever;
      if (!(lever > 0)) {
        push(
          "warning",
          `${dir === "y" ? "X" : "Y"}（${dir === "y" ? xChannel : yChannel}）の陽性側が` +
            `見つかりません（上位${Math.round(TAIL_FRAC * 100)}%の中央値 ${fmt(lever, 1)}）。` +
            "漏れ込み元が光っていない組み合わせでは、ドラッグしても集団は動きません。",
        );
        return null;
      }
      return {
        dir,
        left: rect.left,
        top: rect.top,
        lever,
        base: dir === "y" ? s.s_xy : s.s_yx,
        sinvSelf: dir === "y" ? s.sinv_yy : s.sinv_xx,
        sinvCross: dir === "y" ? s.sinv_yx : s.sinv_xy,
        src: s,
      };
    },
    [push, xChannel, yChannel],
  );

  /**
   * 本番のドラッグを始める。
   * ★掴んだ点は**その瞬間のマウス位置**に取る。保留から昇格したときに押した点を
   *   使うと、待っている間に動いたぶんだけ絵がいきなり飛ぶ。
   */
  const startLive = useCallback((ctx: DragCtx, clientX: number, clientY: number) => {
    const { toAnalysisX: tx, toAnalysisY: ty } = fnRef.current;
    const grab = ctx.dir === "y" ? ty(clientY - ctx.top) : tx(clientX - ctx.left);
    const start: LiveDrag = { dir: ctx.dir, grab, k: 0, value: ctx.base };
    ctxRef.current = ctx;
    liveRef.current = start;
    heldRef.current = null;
    setLive(start);
    setHolding(false);
  }, []);

  /**
   * 確定 / 取り消し。★元データは **ctx に握ったもの**だけを見る（state の `src` を
   * 見ると、掴んだあとに届いた別の元データで確定してしまう）。
   */
  const finishDrag = useCallback(
    (commit: boolean) => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      const l = liveRef.current;
      const ctx = ctxRef.current;
      liveRef.current = null;
      ctxRef.current = null;
      setLive(null);
      const drop = () => {
        heldRef.current = null;
        setHolding(false);
      };
      if (!commit || !l || !ctx) {
        drop();
        return;
      }
      const s = ctx.src;
      // ★向きでエントリが違う。縦 = S[x行, y列] / 横 = S[y行, x列]。
      const row = ctx.dir === "y" ? s.x_index : s.y_index;
      const col = ctx.dir === "y" ? s.y_index : s.x_index;
      if (l.value === ctx.base) {
        drop();
        return;
      }
      // ★離す直前に**もう一度**ストアの現物を見る（closure ではなく getState）。
      //   - comp_key が動いていたら土台はもう別物
      //   - busy = 別の適用（他のタイルのドラッグ確定 / 無補正に戻す）が飛んでいる
      //     最中。応答が返るまで comp_key は古いままなので、一致していても古い。
      //   どちらでもこの土台で PUT すると全置換なので相手の変更を巻き戻す。確定しない。
      const now = useCompStore.getState();
      if (now.busy || (now.compKey != null && now.compKey !== s.comp_key)) {
        drop();
        push(
          "warning",
          "掴んでいる間に補正行列が変わったので、この調整は適用しませんでした" +
            "（新しい行列の上で合わせ直してください）。",
        );
        return;
      }
      heldRef.current = { k: l.k, dir: l.dir };
      setHolding(true);
      void applyCompDragEntry({
        channels: s.channels,
        baseMatrix: s.matrix,
        row,
        col,
        value: l.value,
        before: ctx.base,
      }).then((key) => {
        // 適用できなかったら（QC 不合格など）保持をやめて元の絵に戻す。
        if (!key) drop();
      });
    },
    [push],
  );

  /** mousemove。保留中は位置を覚えるだけ、本番中はシアー量を追う。 */
  const onDragMove = useCallback((e: MouseEvent) => {
    const p = pendingRef.current;
    if (p) {
      p.x = e.clientX;
      p.y = e.clientY;
      p.moved = Math.max(
        p.moved,
        Math.abs(e.clientX - p.x0) + Math.abs(e.clientY - p.y0),
      );
      return;
    }
    const ctx = ctxRef.current;
    const cur = liveRef.current;
    if (!ctx || !cur) return;
    const { paint: pf, toAnalysisX: tx, toAnalysisY: ty } = fnRef.current;
    const at = ctx.dir === "y" ? ty(e.clientY - ctx.top) : tx(e.clientX - ctx.left);
    // ★下へ引く（縦）/ 左へ引く（横）で k が増える = 係数が増えて集団が寝る。
    const k = kFromDrag(cur.grab, at, ctx.lever, ctx.sinvSelf);
    const delta = deltaFromK(k, ctx.sinvCross);
    let value = ctx.base + delta;
    if (!Number.isFinite(value)) return;
    value = Math.min(S_MAX, Math.max(S_MIN, value));
    // クランプした後の値から k を引き直す（表示と絵を一致させる）。
    const kEff = shearK(value - ctx.base, ctx.sinvCross);
    const next: LiveDrag = { dir: ctx.dir, grab: cur.grab, k: kEff, value };
    liveRef.current = next;
    if (rafRef.current == null) {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const l = liveRef.current;
        if (!l) return;
        pf(l.k, l.dir);
        setLive(l);
      });
    }
  }, []);

  /**
   * カーソルの形と基準線の向きだけで「どちらが効くか」を示す（文字は出さない）。
   * ★ドラッグ中は押した瞬間の向きを保つので何もしない（保留中も同じ。待っている
   *   間に向きが変わると、届いた瞬間に押した側と違う係数が動く）。
   */
  const onMouseMove = useCallback(
    (ev: React.MouseEvent) => {
      if (liveRef.current || pendingRef.current) return;
      const rect = rootRef.current?.getBoundingClientRect();
      if (!rect) return;
      const d = dirAt(ev.clientX - rect.left, ev.clientY - rect.top, width, height);
      setHover((cur) => (cur === d ? cur : d));
    },
    [width, height],
  );

  const onMouseDown = useCallback(
    (ev: React.MouseEvent) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (blocked) {
        push("warning", blocked);
        return;
      }
      if (sessionRef.current?.active) return;
      const rect = rootRef.current?.getBoundingClientRect();
      if (!rect) return;
      // ★**押した瞬間の位置**で向きを決め、ドラッグ中は変えない。
      const dir = dirAt(ev.clientX - rect.left, ev.clientY - rect.top, width, height);
      setHover(dir);

      if (canCommit && src) {
        const ctx = makeCtx(dir, rect, src);
        if (!ctx) return;
        startLive(ctx, ev.clientX, ev.clientY);
      } else if (loading || holding || compBusy || src) {
        // ★元データが今の行列に追いついていない。ここで掴んで確定すると直前の
        //   補正が消えるので、**届くまで保留**にする。押したままなら届いた瞬間に
        //   その位置から本番になるので、続けて微調整する手つきのまま使える。
        pendingRef.current = {
          dir,
          x0: ev.clientX,
          y0: ev.clientY,
          x: ev.clientX,
          y: ev.clientY,
          moved: 0,
        };
      } else {
        push("info", "元データがありません。");
        return;
      }

      sessionRef.current = beginDrag({
        onMove: onDragMove,
        onEnd: (_e, canceled) => {
          sessionRef.current = null;
          const p = pendingRef.current;
          pendingRef.current = null;
          if (p) {
            // 保留のまま離した（元データが間に合わなかった）。★何も確定しない。
            //   引いた形跡があるときだけ「効いていない」と伝える。
            if (!canceled && p.moved > PENDING_SLOP) {
              push(
                "info",
                "元データの取り直しが終わる前に離したので、この操作は反映していません。",
              );
            }
            return;
          }
          // ★canceled（Escape / 窓の外で離した / stop()）では**確定しない**。
          //   離した位置が分からないまま確定すると、選んでいない係数が入る。
          finishDrag(!canceled);
        },
      });
    },
    [
      blocked,
      canCommit,
      src,
      loading,
      holding,
      compBusy,
      push,
      makeCtx,
      startLive,
      onDragMove,
      finishDrag,
      width,
      height,
    ],
  );

  /**
   * 保留していたドラッグを、届いた元データで本番にする。
   * ★これが「連続の微調整で2本目が捨てられない」ための仕掛け。掴んだ点は
   *   いまのマウス位置に取るので、絵は飛ばずにその場から動き始める。
   */
  useEffect(() => {
    const p = pendingRef.current;
    const session = sessionRef.current;
    if (!p || !canCommit || !src) return;
    pendingRef.current = null;
    // もう離している（＝待っている間に上がった）なら何もしない。
    if (!session?.active) return;
    // ★枠は待っている間に動いているかもしれないので取り直す。
    const rect = rootRef.current?.getBoundingClientRect();
    const ctx = rect ? makeCtx(p.dir, rect, src) : null;
    if (!ctx) {
      session.stop();
      return;
    }
    startLive(ctx, p.x, p.y);
  }, [src, canCommit, makeCtx, startLive]);

  /**
   * 掴んでいる最中にサンプル / ゲート / 軸 / comp_key が変わったら**降りる**。
   * ★その場で降ろす。プレビューは古い元データで描かれているので、続けさせると
   *   合わせている絵と確定される値が食い違う（確定側でも弾くが、ここで止めれば
   *   「動かしたのに効かなかった」時間が発生しない）。保留中のものは土台を
   *   まだ握っていないので、そのまま次の元データを待たせてよい。
   */
  useEffect(() => {
    const session = sessionRef.current;
    if (!session?.active) return;
    if (!ctxRef.current) {
      // まだ保留（土台を握っていない）。使える状態が続くなら、新しい元データを
      // そのまま待たせる。使えなくなったとき（モードを抜けた等）だけ降ろす。
      if (!srcKey) session.stop();
      return;
    }
    session.stop();
    push("info", "プロットの条件が変わったので、途中のドラッグを取り消しました。");
  }, [srcKey, push]);

  // ★アンマウント時に必ず降りる（死んだ画面のハンドラが後から発火しないように）。
  useEffect(() => () => sessionRef.current?.stop(), []);

  if (!enabled) return null;

  // ------------------------------------------------------------------- 見た目
  /** いま示す向き（ドラッグ中は掴んだ向き、それ以外はカーソルのある側）。 */
  const dir: DragDir = live?.dir ?? hover;
  const k = live?.k ?? 0;

  /**
   * 陰性 / 陽性の中央値（シアー後）。
   * - 縦ドラッグ: X の裾で切って **Y** の中央値 → **水平**の基準線。
   * - 横ドラッグ: Y の裾で切って **X** の中央値 → **垂直**の基準線。
   *   ★medianShearedY は「a[i] - k·sinv·b[i] の中央値」を計算するだけなので、
   *     引数を入れ替えれば X 側にもそのまま使える（shearSwapped と同じ理屈）。
   */
  const negV = src
    ? dir === "y"
      ? medianShearedY(src.ys, src.xs, src.xNeg, k, src.sinv_yy)
      : medianShearedY(src.xs, src.ys, src.yNeg, k, src.sinv_xx)
    : NaN;
  const posV = src
    ? dir === "y"
      ? medianShearedY(src.ys, src.xs, src.xPos, k, src.sinv_yy)
      : medianShearedY(src.xs, src.ys, src.yPos, k, src.sinv_xx)
    : NaN;
  /**
   * 中央値の画素と「軸の外か」。
   * ★log 軸の transform は 0 以下を**軸の下端にクリップ**する（-Inf にならない）。
   *   有限判定だけで線を引くと、行き過ぎて中央値が負に振れたときに線が端に
   *   貼り付いたまま動かなくなり、「破線を実線に合わせる」手がかりが
   *   いちばん必要な場面で嘘になる（実測: -889 でも -2143 でも同じ位置）。
   *   判定は render/compPreview.ts の medianLinePx に置いてテストしてある。
   * ★横ドラッグでは X 軸の spec / range / 幅で同じことをする。
   */
  const lineSpec = (dir === "y" ? ySpec : xSpec) as AxisSpec;
  const lineRange = dir === "y" ? yDisplayRange : xDisplayRange;
  const lineSpan = dir === "y" ? height : width;
  const negLine = medianLinePx(negV, lineSpec, lineRange, lineSpan);
  const posLine = medianLinePx(posV, lineSpec, lineRange, lineSpan);
  const showPreview = !!(live || holding);

  /**
   * 基準線1本。
   * ★縦ドラッグでは **水平**（画素は上からの y）、横ドラッグでは **垂直**
   *   （medianLinePx は「軸に沿った位置」を返すので、X 軸では
   *   `py` がそのまま左からの x になる ― 変換は下端 = 0 で同じ向き）。
   * ★色と太さは styles/comp.css（トークン由来）が持つ。ここは**位置だけ**。
   *   線を2本引くのは縁取りのため: プロットの描画背景は黒にも白にもなるので、
   *   背景色そのもので下敷きを1本引かないと、どちらかで必ず沈む。
   */
  const refLine = (p: number, cls: "neg" | "pos") => {
    const geom =
      dir === "y"
        ? { x1: 0, x2: width, y1: p, y2: p }
        : { x1: width - p, x2: width - p, y1: 0, y2: height };
    return (
      <>
        <line className="comp-ref-halo" {...geom} />
        <line className={"comp-ref " + cls} {...geom} />
      </>
    );
  };
  /** 基準線に添える**数値だけ**のラベル（説明語は出さない）。 */
  const refLabel = (p: number, v: number, cls: string) =>
    dir === "y" ? (
      <text x={3} y={p - 3} className={"comp-drag-lbl " + cls}>
        {fmt(v, 0)}
      </text>
    ) : (
      <text
        x={width - p + 3}
        y={cls === "neg" ? 11 : 22}
        className={"comp-drag-lbl " + cls}
      >
        {fmt(v, 0)}
      </text>
    );

  /** いま動かしている係数（★ドラッグ中だけ・数値だけ）。 */
  const coef =
    live && xChannel && yChannel
      ? `${labelOf(live.dir === "y" ? xChannel : yChannel)}→${labelOf(
          live.dir === "y" ? yChannel : xChannel,
        )} ${fmt(live.value, 3)}`
      : null;

  return (
    <div
      ref={rootRef}
      className={
        "comp-drag-layer" +
        (blocked ? " blocked" : dir === "x" ? " ew" : " ns") +
        // 掴んでいる間は領域の淡い塗りを止める（プレビューを濁らせるだけ）。
        (showPreview ? " dragging" : "") +
        (settling ? " settling" : "")
      }
      /*
        ★ここに残すインライン値は**プロット枠の実測寸法**（PlotView の
          offX/offY/plotW/plotH）と、**プロットの描画背景**だけ。
        - 寸法は毎フレーム変わり得るのでスタイルシートには置けない。
        - --comp-plot-bg は UI テーマではなく display ストアのユーザー設定
          （論文figを白背景で出すための設定）。トークンでは決められないので、
          render/colormap.ts の backgroundCss() を唯一の出所として渡す。
          canvas の下敷きと、線・文字の縁取りが同じ色である必要がある。
      */
      style={
        {
          left,
          top,
          width,
          height,
          "--comp-plot-bg": backgroundCss(plot.background),
        } as React.CSSProperties
      }
      title={
        settling
          ? "補正を反映した元データを取り直しています（届いたらそのまま合わせられます）"
          : undefined
      }
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/*
        ★背景色は CSS（--comp-plot-bg）が必ず敷く。ランク 0（データ無し）のビンは
          透明なので、敷かないと**下にある古いプロット**が透けて二重に見える
          （実測: シアー前の斜めのバンドが preview に重なって残った）。
      */}
      <canvas
        ref={canvasRef}
        className={"comp-drag-canvas" + (showPreview ? " on" : "")}
      />
      <svg
        className="comp-drag-svg"
        width={width}
        height={height}
        pointerEvents="none"
      >
        {/*
          ★左下 → 右上の対角破線。ここが2つの領域の境目。
            控えめ（細い・薄い）にしてデータを隠さない。
          ★効かない組み合わせでは**引かない**。引くと「ここで向きが変わる＝
            ドラッグできる」と誤って伝わる（枠と面が赤いだけでは弱い）。
        */}
        {!blocked && (
          <>
            <line className="comp-drag-diag-halo" x1={0} y1={height} x2={width} y2={0} />
            <line className="comp-drag-diag" x1={0} y1={height} x2={width} y2={0} />
          </>
        )}
        {negLine && !negLine.off && (
          <>
            {refLine(negLine.py, "neg")}
            {refLabel(negLine.py, negV, "neg")}
          </>
        )}
        {posLine && !posLine.off && (
          <>
            {refLine(posLine.py, "pos")}
            {refLabel(posLine.py, posV, "pos")}
          </>
        )}
        {/*
          ★軸の外に出た中央値。**線は引かない**（引くと端に貼り付いて
            「合わせられる」ように見えてしまう）。向きの印と数値だけ出す
            （要望: 「軸の外」の注記も数値だけの最小表現に）。
        */}
        {[
          { l: negLine, v: negV, cls: "neg" },
          { l: posLine, v: posV, cls: "pos" },
        ].map(({ l, v, cls }) => {
          if (!l || !l.off) return null;
          // medianLinePx は「軸に沿った位置」を返す。py<=0 = 軸の上端側
          // （Y なら上、X なら **右**）、py>=span = 下端側（X なら左）。
          const upper = l.py <= 0;
          return (
            <text
              key={cls}
              x={dir === "y" ? 3 : upper ? Math.max(3, width - 52) : 3}
              y={
                dir === "y"
                  ? upper
                    ? 12
                    : height - 4
                  : cls === "neg"
                    ? 11
                    : 22
              }
              className={"comp-drag-lbl " + cls}
            >
              {dir === "y" ? (upper ? "▲" : "▼") : upper ? "▶" : "◀"} {fmt(v, 0)}
            </text>
          );
        })}
      </svg>

      {/*
        ★元データが追いついていない印。**文字は出さない**（要望）ので、隅で
          息をする小さな点ひとつだけにする。この点が出ている間に掴んだ操作は
          保留になり、消えた瞬間からそのまま合わせられる。
        ★SVG の <animate> から DOM + CSS へ移した。動きを減らす設定
          （prefers-reduced-motion）を <animate> は尊重しないので、
          点滅を止められなかった。CSS なら --t-slow が 0ms になって静止する。
      */}
      {settling && <span className="comp-drag-busy" />}

      {/*
        ★残してよい文字は**これだけ**（要望）。いま動かしている係数の値を
          隅に小さく重ね、離したら消す。指示・ヒント・注意書きは一切出さない。
      */}
      {coef && <div className="comp-drag-coef">{coef}</div>}
    </div>
  );
}
