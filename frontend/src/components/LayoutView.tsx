/**
 * ワークシート = 2次元プロットを1ページに並べた gating strategy 図。
 * FlowJo の layout / worksheet に相当する。
 *
 * ★画面に出す名前は「ワークシート」で統一する（旧「レイアウト」）。
 *   内部の識別子・API のパス・JSON のキー（layouts[] / /api/layout/*）は
 *   互換のためそのまま。
 *
 * ★下流の母集団は「gate_id を渡してプロットを取る」だけで出る（§5.2）。
 *   母集団の計算はサーバ側で済んでいるので、ここは並べて配るだけ。
 * ★描画データは store/layout.ts の fetchTiles() で **一括取得** する。
 *   バックエンドに POST /api/plot/grids が生えたら自動でそちらを使う。
 * ★編集できるゲート層（GateLayer）は **選択中のタイル1枚だけ** に載せる。
 *   GateLayer は window の capture でマウスを拾うので、複数枚載せると
 *   ツールパレットも複数出てしまう。他のタイルは読み取り専用の輪郭を描く。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import PlotView, { ColormapControl } from "./PlotView.tsx";
import type { PlotData } from "./PlotView.tsx";
import { decodeGridResponse, toHistData } from "./PlotView.tsx";
import {
  AXIS_SIDE_W_COMPACT,
  DEFAULT_CHROME,
  GATE_PALETTE_H_COMPACT,
  tileHeightFor,
} from "../layout/tileChrome.ts";
import type { TileChrome } from "../layout/tileChrome.ts";
import { refreshGateCountsIfStale } from "./GateLayer.tsx";
import {
  fetchTiles,
  pullLayoutFromServer,
  tileTitle,
  tilesFromGateTree,
  useLayoutStore,
  emptyTile,
  flowOrder,
  placeFreeFrames,
  clampTileW,
  MAX_TILE_H,
  MAX_TILE_W,
  MIN_TILE_H,
  MIN_TILE_W,
} from "../store/layout.ts";
import type { Tile, TileFrame, TileRequest } from "../store/layout.ts";
import { useSessionStore, displayName } from "../store/session.ts";
import {
  useDisplayStore,
  DEFAULT_SPEC,
  buildAxisRequest,
  fallbackDisplayRange,
  resolveDisplayRange,
} from "../store/display.ts";
import type { PlotMode } from "../store/display.ts";
import type { AxisRangeHandlers, AxisRangeSource } from "./AxisControl.tsx";
import { useChannelLabeler } from "../store/labels.ts";
import { useCompStore } from "../store/comp.ts";
import { useGateStore } from "../store/gates.ts";
import { useUIStore } from "../store/ui.ts";
import api, { APIError, downloadBlob } from "../api/client.ts";
import type { Gate } from "../api/types.ts";
import { beginDrag } from "../lib/drag.ts";
import type { DragSession } from "../lib/drag.ts";
import { LatestRequest, isAbort } from "../lib/latest.ts";
import {
  buildExportPageRequest,
  exportLayoutPng,
  exportLayoutSvg,
  stripColormapFields,
} from "../layout/pageExport.ts";
import type { PageContext } from "../layout/pageExport.ts";
import { svgBlob } from "../layout/exportPage.ts";

const MODE_LABEL: Record<PlotMode, string> = {
  density: "密度",
  dot: "散布",
  contour: "等高線",
  hist: "ヒスト",
};

/** 自由配置のタイル同士の隙間（px）。 */
const FREE_GAP = 12;

/**
 * タイル幅の下限（px）。**これ以上は詰めない。足りなければ横に巻く。**
 *
 * ★軸コントロールが Y 側の帯（AXIS_SIDE_W_COMPACT）をタイルの中で使うので、
 *   タイルを無制限に細くすると、プロットが PlotView の下限（compact で 120px）に
 *   引っかかって**枠からはみ出し**、X 側のコントロールに乗り上げる
 *   （1150px の窓・4列＝タイル 125px で実測: プロットが枠より 19px 下に出た）。
 *   枠 2px + Y帯 + PlotView の下限(120px) が要る。
 *   ストアの MIN_TILE_W（220px）より大きいので、実質こちらが効く。
 */
const MIN_COL_W = Math.max(MIN_TILE_W, 2 + AXIS_SIDE_W_COMPACT + 120);

/* ★TileChrome / DEFAULT_CHROME / tileHeightFor は layout/tileChrome.ts へ移した
   （PlotView と同じ数字を見るため。純関数なので単体テストもそこから当てる）。 */

/** 自由配置の1枚の大きさを下限・上限に収める（潰れない／掴み直せる）。 */
const clampW = (w: number) => Math.round(Math.max(MIN_COL_W, Math.min(MAX_TILE_W, w)));
const clampH = (h: number) => Math.round(Math.max(MIN_TILE_H, Math.min(MAX_TILE_H, h)));

/** 版面の内寸・隙間・タイルの中身。ResizeObserver で測る。 */
interface GridBox extends TileChrome {
  /** グリッドの内寸（padding を除いた幅）。0 = まだ測っていない。 */
  avail: number;
  /** タイル同士の隙間。 */
  gap: number;
}

const DEFAULT_BOX: GridBox = { ...DEFAULT_CHROME, avail: 0, gap: 10 };

function sameBox(a: GridBox, b: GridBox): boolean {
  return (
    a.avail === b.avail &&
    a.gap === b.gap &&
    a.side === b.side &&
    a.axisX === b.axisX &&
    a.head === b.head &&
    a.cfg === b.cfg &&
    a.pal === b.pal
  );
}

/** タイル1枚ぶんの取得計画（要求と、その要求を一意に表す鍵）。 */
interface TilePlan {
  id: string;
  key: string;
  request: TileRequest;
}

/**
 * 母集団の中身に効くゲートの属性だけを並べた鍵。
 *
 * ★`name` / `color` / `imported_from` は**入れない**。見た目だけの項目なので、
 *   入れるとゲートの名前を直しただけでそのゲートを使う全タイルが取り直しになる。
 * ★逆に `angle_rad` / `quadrant` / `op` / `operands` / `channels` / `space` は
 *   **必ず入れる**。以前の鍵はここが抜けていて、楕円を回しても四分割の境目を
 *   動かしても取り直されなかった（画面のゲート枠だけが動いて中身が古いまま）。
 * ★列挙は固定順。オブジェクトを丸ごと文字列にするとキーの並び順の違いだけで
 *   鍵が変わり、無駄な取り直しが起きる。
 */
function gateGeomKey(g: Gate): string {
  return JSON.stringify([
    g.id, g.parent ?? null, g.type, g.channels ?? null, g.space ?? null,
    g.vertices ?? null,
    g.xmin ?? null, g.xmax ?? null, g.ymin ?? null, g.ymax ?? null,
    g.cx ?? null, g.cy ?? null, g.rx ?? null, g.ry ?? null, g.angle_rad ?? null,
    g.lo ?? null, g.hi ?? null, g.xsplit ?? null, g.ysplit ?? null,
    g.quadrant ?? null, g.op ?? null, g.operands ?? null,
    g.comp_key ?? null, g.applies_to ?? null,
  ]);
}

/**
 * 取得結果の入れ物が実質同じか（キーの集合と各値の参照が同じか）。
 * ★差分取得では「今回は何も変わっていない」再描画が普通に起きる。
 *   毎回新しいオブジェクトを setData すると、そのたびに全タイルが再描画される。
 */
function sameData(
  a: Record<string, PlotData>,
  b: Record<string, PlotData>,
): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => a[k] === b[k]);
}

/**
 * 起動時の「支度」を **ブラウザを開いてから1回だけ** 走らせるための状態。
 *
 * ★コンポーネントの ref ではダメ。単独表示とワークシートを行き来するたびに
 *   この画面は mount し直されるので、ref だとそのたびに復元が走って
 *   ユーザが組んだタイルを保存版で上書きしてしまう。
 * ★フラグではなく **Promise** を持つのは、支度の途中でタブを切り替えられても
 *   （＝mount し直されても）新しい mount が同じ支度の完了を待てるようにするため。
 * ★このフラグが塞ぐのは **この画面自身の mount 時の復元**だけ。
 *   ワークスペースを読み込んだ後の復元は ProjectBar が
 *   `pullLayoutFromServer()` を直接呼ぶので、ここは一切邪魔をしない
 *   （tiles はストア購読なので、画面はその結果に自動で追従する）。
 */
let bootPromise: Promise<void> | null = null;
let bootDone = false;
/**
 * ゲート木からの自動生成を1回に絞るフラグ。
 * ★「タイルが無いなら生成する」だけだと、ユーザが全部消したあとにゲートを
 *   1本引いた瞬間に**勝手にワークシートが生えてくる**（生成の材料である
 *   gates が effect の引き金に入っているため）。準備が整った時点で1回試みて、
 *   以後は二度と走らせない。
 */
let autoBuildDone = false;

/**
 * 支度の本体: 保存済みワークシートを復元し、ゲートが出揃うのを待つ。
 *
 * ★ゲートを待つ理由（実際に踏んだ不具合）
 *   App の bootstrap は `refresh()`（サンプル）→ … → `loadGates()` の順に
 *   **直列で** await する。つまりサンプルはゲートより先に届く。ゲートを待たずに
 *   自動生成すると gates=[] のまま「全イベント」1枚だけを作ってしまい、
 *   「タイルが有る」ので二度と組み直されない＝**gating strategy 図が永久に
 *   出てこない**（リロードのたびに再現した）。
 * ★ゲートストアには「読み込み済みか」の旗が無いので、空のときだけ自分で
 *   1回取りに行って「本当に無い」のか「まだ来ていない」のかを確定させる
 *   （同じ GET を高々1回増やすだけ。中身は App の loadGates と同じ）。
 *
 * @param avail 版面の内寸と隙間。★`tile_w` を持たない**古い保存**を開くときに
 *   `cols` からタイル幅を逆算するのに要る（DOM を持たないストアには測れない）。
 */
function bootLayoutSession(avail?: { width: number; gap: number }): Promise<void> {
  if (!bootPromise) {
    bootPromise = (async () => {
      try {
        // ★既にタイルが有るなら復元済み（この画面を初めて開く前に ProjectBar が
        //   ワークスペースを読み、その場で pull し終えている）。投げ直さない。
        if (!useLayoutStore.getState().tiles.length) {
          await pullLayoutFromServer({ avail });
        }
      } catch {
        /* 復元できなくても画面は開ける（ゲート木から組み直せる） */
      }
      if (!useGateStore.getState().gates.length) {
        await useGateStore.getState().load();
      }
    })().finally(() => {
      bootDone = true;
    });
  }
  return bootPromise;
}

export default function LayoutView() {
  const tiles = useLayoutStore((s) => s.tiles);
  /** ★共有タイル幅（px）。列数は「これと窓幅から決まる結果」。 */
  const tileSize = useLayoutStore((s) => s.tileSize);
  const autoArrange = useLayoutStore((s) => s.autoArrange);
  const selectedId = useLayoutStore((s) => s.selectedId);
  /**
   * ★戻す/進むのボタンは**上部ツールバーの統合履歴だけ**に置く（store/history.ts）。
   *   ここに同じボタンを出すと二重で場所も食うので置かない。
   */
  const setTileSize = useLayoutStore((s) => s.setTileSize);
  const select = useLayoutStore((s) => s.select);
  const addTile = useLayoutStore((s) => s.addTile);
  const duplicateTile = useLayoutStore((s) => s.duplicateTile);
  const removeTile = useLayoutStore((s) => s.removeTile);
  const updateTile = useLayoutStore((s) => s.updateTile);
  const setTileRange = useLayoutStore((s) => s.setTileRange);
  const setAutoArrange = useLayoutStore((s) => s.setAutoArrange);
  const setTileFrame = useLayoutStore((s) => s.setTileFrame);
  const moveTile = useLayoutStore((s) => s.moveTile);
  const replaceTiles = useLayoutStore((s) => s.replaceTiles);
  const setAllSamples = useLayoutStore((s) => s.setAllSamples);

  const samples = useSessionStore((s) => s.samples);
  const activeSampleId = useSessionStore((s) => s.activeSampleId);
  /** チャネルの表示名（"APC-A" → "CD4 (APC-A)"）。タイルごとにサンプルが違う。 */
  const labelOf = useChannelLabeler(activeSampleId);
  const gates = useGateStore((s) => s.gates);
  const gateCounts = useGateStore((s) => s.counts);
  const compKey = useCompStore((s) => s.compKey);
  const specs = useDisplayStore((s) => s.specs);
  const fixedRanges = useDisplayStore((s) => s.fixedRanges);
  const bins = useDisplayStore((s) => s.plot.bins);
  const sigma = useDisplayStore((s) => s.plot.sigma);
  const histBins = useDisplayStore((s) => s.plot.histBins);
  const showOutliers = useDisplayStore((s) => s.plot.showOutliers);
  const colormap = useDisplayStore((s) => s.plot.colormap);
  const colormapReverse = useDisplayStore((s) => s.plot.colormapReverse);
  const background = useDisplayStore((s) => s.plot.background);
  const setPlot = useDisplayStore((s) => s.setPlot);
  const push = useUIStore((s) => s.push);
  const pushError = useUIStore((s) => s.pushError);

  const [data, setData] = useState<Record<string, PlotData>>({});
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropIdx, setDropIdx] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [scale, setScale] = useState(2);
  /** Export のプルダウンを開いているか。 */
  const [exportOpen, setExportOpen] = useState(false);
  /**
   * 支度（保存済みワークシートの復元 ＋ ゲートの到着）が済んだか。
   * ★自動生成はこれが true になるまで動かさない。先に走らせると
   *   自動生成したタイルで「タイルが有る」状態になり、復元が黙って捨てられる。
   */
  const [booted, setBooted] = useState(bootDone);
  /** 一括取得の「最後に投げたものだけ画面へ入れる」制御（lib/latest.ts）。 */
  const latestRef = useRef(new LatestRequest());
  /**
   * **確定済み**のタイル鍵（tileId -> key）。
   * ★書き込むのは画面へ反映できた瞬間だけ。途中で abort された要求の鍵を
   *   先に覚えてしまうと、そのタイルが「取得済み」に見えて永久に読み込み中の
   *   ままになる。ここが古いままなら次の run で必ず拾い直される。
   */
  const tileKeyRef = useRef<Record<string, string>>({});
  /** **いま欲しい**タイル鍵（tileId -> key）。遅れて届いた応答の要否を判定する。 */
  const wantRef = useRef<Record<string, string>>({});

  /** タイルの DOM。採寸・ドラッグ・自動整列 OFF への切替に使う。 */
  const gridRef = useRef<HTMLDivElement | null>(null);
  const tileRefs = useRef<Record<string, HTMLDivElement | null>>({});

  // ------------------------------------------------------------- 版面の採寸
  /**
   * ★列数はもう**設定しない**。共有タイル幅（store の tileSize）と
   *   版面の内寸から `repeat(auto-fill, <幅>px)` が並べた結果を**数える**だけ。
   */
  const [box, setBox] = useState<GridBox>(DEFAULT_BOX);
  /**
   * 版面の内寸と隙間の**最新の実測値**。
   * ★state ではなく ref なのは、下の復元 effect が **mount と同じ回**に
   *   これを読むため。measure() は（宣言順で）復元 effect より先に走るので
   *   ref なら既に埋まっているが、setBox の結果は次の描画まで見えない。
   *   古い保存（`tile_w` が無く `cols` しか無い）のタイル幅逆算に要る。
   */
  const availRef = useRef<{ width: number; gap: number } | null>(null);
  useEffect(() => {
    const g = gridRef.current;
    if (!g) return;
    const measure = () => {
      const cs = getComputedStyle(g);
      const padX =
        (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const gap = parseFloat(cs.columnGap);
      const first = tiles[0] ? tileRefs.current[tiles[0].id] : null;
      const hOf = (sel: string, fallback: number) =>
        (first?.querySelector(sel) as HTMLElement | null)?.offsetHeight || fallback;
      const wOf = (sel: string, fallback: number) =>
        (first?.querySelector(sel) as HTMLElement | null)?.offsetWidth || fallback;
      /**
       * ゲートのパレット段。
       * ★**全タイルの最大**を取る。パレットは選択中の1枚にしか出ないので、
       *   1枚目だけ見ると空の段（CSS が確保した min-height）しか測れない。
       *   最大を取っておけば、パレットが確保ぶんより高くなっても
       *   「全タイル同じ高さ」を保てる（選択で大きさが変わらない）。
       */
      const palMax = [...g.querySelectorAll(".gate-palette-slot")].reduce(
        (m, el) => Math.max(m, (el as HTMLElement).offsetHeight),
        0,
      );
      const next: GridBox = {
        avail: Math.max(0, g.clientWidth - padX),
        gap: Number.isFinite(gap) ? gap : DEFAULT_BOX.gap,
        side: wOf(".axis-side.y", DEFAULT_CHROME.side),
        axisX: hOf(".axis-side.x", DEFAULT_CHROME.axisX),
        head: hOf(".lay-head", DEFAULT_CHROME.head),
        cfg: hOf(".lay-cfg", DEFAULT_CHROME.cfg),
        pal: palMax || GATE_PALETTE_H_COMPACT,
      };
      availRef.current =
        next.avail > 0 ? { width: next.avail, gap: next.gap } : null;
      // ★同じ値なら state を触らない（ResizeObserver → 再描画 → … の往復を切る）
      setBox((prev) => (sameBox(prev, next) ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(g);
    return () => ro.disconnect();
  }, [autoArrange, tiles]);

  /**
   * 実際に使うタイル幅（px）。★ストアの値を**窓に収まる範囲へ丸めるだけ**で、
   *   ストアは書き換えない（窓を狭めて広げれば元の大きさに戻る）。
   */
  const tileW = useMemo(() => {
    const cap = box.avail > 0 ? Math.min(MAX_TILE_W, box.avail) : MAX_TILE_W;
    return Math.round(Math.max(MIN_COL_W, Math.min(clampTileW(tileSize), cap)));
  }, [tileSize, box.avail]);
  /** タイル1枚の高さ（= grid の行の高さ）。幅から一意に決まる。 */
  const tileH = useMemo(() => tileHeightFor(tileW, box), [tileW, box]);
  /**
   * ★いま画面に並んでいる列数（実測）。書き出しと見積りはこれを使う。
   *   `repeat(auto-fill, tileW px)` が1行に入れる枚数と同じ式。
   */
  const gridCols = useMemo(() => {
    if (box.avail <= 0) return 1;
    return Math.max(1, Math.floor((box.avail + box.gap) / (tileW + box.gap)));
  }, [box.avail, box.gap, tileW]);

  /**
   * 「全タイルのサンプル」セレクトに出す値。
   * 全タイルが同じなら その sampleId（null は "__active__"）、違えば "" = 混在。
   */
  const bulkSampleValue = useMemo(() => {
    if (!tiles.length) return "";
    const first = tiles[0].sampleId;
    return tiles.every((t) => t.sampleId === first) ? (first ?? "__active__") : "";
  }, [tiles]);

  /** そのタイルが実際に描くサンプル（null は「アクティブに追従」）。 */
  const sampleOf = useCallback(
    (t: Tile) => t.sampleId ?? activeSampleId,
    [activeSampleId],
  );

  /**
   * ゲートを右クリック → その母集団に降りた次のプロットを、元のタイルの
   * すぐ後ろに足して選択する（gating strategy を掘り進める操作）。
   * 軸は「その母集団の中に既に子ゲートがあるならその子の軸」を使う。
   * 無ければ元のタイルと同じ軸のまま（FlowJo で開いたときと同じで、
   * 開いてから軸を変える運用）。
   */
  const drillDown = useCallback(
    (from: Tile, gateId: string, mode: PlotMode) => {
      const child = gates.find((g) => (g.parent ?? null) === gateId) ?? null;
      const gate = gates.find((g) => g.id === gateId) ?? null;
      const id = addTile(
        {
          sampleId: from.sampleId,
          gateId,
          xChannel: child?.channels?.[0] ?? from.xChannel,
          yChannel: child?.channels?.[1] ?? from.yChannel,
          mode,
        },
        from.id,
      );
      select(id);
      push("info", `「${gate?.name ?? gateId}」の中を開いた。`);
    },
    [gates, addTile, select, push],
  );

  /** チャネルの表示変換。 */
  const specOf = useCallback(
    (ch: string | null) => (ch ? (specs[ch] ?? DEFAULT_SPEC) : DEFAULT_SPEC),
    [specs],
  );

  /**
   * タイルごとの軸レンジ（display space）。
   * ★`null` = 自動（サーバに測らせる）。固定モードなら
   *   タイルの明示値 → チャネルごとの固定値 → 表示変換の全範囲 の順に落ちる。
   *   **サンプルは一切見ない**ので、タイルのサンプルを変えても軸は動かない。
   */
  const ranges = useMemo(() => {
    const out: Record<string, { x: [number, number] | null; y: [number, number] | null }> = {};
    for (const t of tiles) {
      out[t.id] = {
        x: resolveDisplayRange(t.xRangeMode, t.xChannel, specOf(t.xChannel), fixedRanges, t.xRange),
        y: resolveDisplayRange(t.yRangeMode, t.yChannel, specOf(t.yChannel), fixedRanges, t.yRange),
      };
    }
    return out;
  }, [tiles, specOf, fixedRanges]);

  /** タイルの軸範囲エディタ（★共通部品 AxisControl.tsx を単独表示と共用）。 */
  const axisSourceFor = useCallback(
    (t: Tile, shown?: { x: [number, number] | null; y: [number, number] | null }): AxisRangeSource => {
      const xSpec = specOf(t.xChannel);
      const ySpec = specOf(t.yChannel);
      const handlers: AxisRangeHandlers = {
        setMode: (axis, m) =>
          setTileRange(t.id, axis === "x" ? { xRangeMode: m } : { yRangeMode: m }),
        setRange: (axis, r) =>
          setTileRange(t.id, axis === "x" ? { xRange: r } : { yRange: r }),
        // ★「全体」はタイルに全範囲を **明示**する（チャネル共通の固定値を
        //   引き継がないため）。モードは fixed。
        full: (axis) =>
          setTileRange(
            t.id,
            axis === "x"
              ? { xRange: fallbackDisplayRange(xSpec), xRangeMode: "fixed" }
              : { yRange: fallbackDisplayRange(ySpec), yRangeMode: "fixed" },
          ),
      };
      const sid = sampleOf(t);
      return {
        x: {
          channel: t.xChannel,
          spec: xSpec,
          mode: t.xRangeMode,
          fixed:
            resolveDisplayRange("fixed", t.xChannel, xSpec, fixedRanges, t.xRange) ??
            fallbackDisplayRange(xSpec),
          shown: shown?.x ?? null,
          channelLabel: t.xChannel ? labelOf(t.xChannel, sid) : undefined,
        },
        y:
          t.mode === "hist"
            ? null
            : {
                channel: t.yChannel,
                spec: ySpec,
                mode: t.yRangeMode,
                fixed:
                  resolveDisplayRange("fixed", t.yChannel, ySpec, fixedRanges, t.yRange) ??
                  fallbackDisplayRange(ySpec),
                shown: shown?.y ?? null,
                channelLabel: t.yChannel ? labelOf(t.yChannel, sid) : undefined,
              },
        handlers,
      };
    },
    [specOf, fixedRanges, setTileRange, sampleOf, labelOf],
  );

  // ---------------------------------------------------------- 初期タイル
  /**
   * ゲート木から最初のワークシートを組む。**材料が揃ってから1回だけ**。
   *
   * ★「揃った」= 復元の試行が済み（booted）、サンプルが居て、ゲートが出揃った状態。
   *   以前はサンプルだけを引き金にしていて、ゲートは deps にすら入っていなかった
   *   （eslint-disable が付いていた）ため、gates=[] のまま「全イベント」1枚を
   *   作って終わっていた。gates を deps に足すだけでは逆に、ユーザが組んだ後に
   *   ゲートを1本足すたびに組み直してしまう。**揃うまで待って、1回**が答え。
   * ★ゲートの到着は bootLayoutSession() が保証する（booted に畳んである）。
   */
  useEffect(() => {
    if (!booted || autoBuildDone) return;
    const sample = samples.find((s) => s.sample_id === activeSampleId) ?? null;
    if (!sample) return; // サンプルが来るまでは「揃った」ではない（描く相手が無い）
    autoBuildDone = true;
    if (tiles.length) return; // 復元できていた or もう組んである = そちらが正
    // ★{record:false}: これはユーザ操作ではない（画面を開いたら勝手に並ぶ）ので
    //   統合履歴に積まない。積むと⌘Z 一回で自動生成が消えるし、5段しかない
    //   履歴を画面遷移だけで1段潰してしまう。
    replaceTiles(tilesFromGateTree(gates, sample), { record: false });
  }, [booted, samples, activeSampleId, tiles.length, gates, replaceTiles]);

  // 件数（n / %parent）はタイトルに出すので取り直しておく
  useEffect(() => {
    refreshGateCountsIfStale();
  }, [gates, samples, compKey]);

  // ------------------------------------------------------ 選択タイル→ストア同期
  // ★GateLayer は「いま表示している母集団」を display ストアから読む
  //   （新しく引いたゲートの親になる）。選択中のタイルの母集団を映しておく。
  // ★単独表示へ戻したときの巻き戻しは **App.tsx が持つ**（singlePlot）。
  //   この画面はもう mount されっぱなし（表示を切り替えても unmount しない。
  //   毎回外すとタイルの復号済みデータを捨てて全部取り直しになる）なので、
  //   ここに unmount 時の復元を書いても二度と走らない。
  const selected = tiles.find((t) => t.id === selectedId) ?? null;
  useEffect(() => {
    if (!selected) return;
    // ★軸レンジ（固定値・モード）は **タイル側が持つ**のでここでは同期しない。
    //   ストアへ写すと、レイアウトのタイルをクリックしただけで単独表示の
    //   軸設定が書き換わってしまう。
    setPlot({
      gateId: selected.gateId,
      mode: selected.mode,
      xChannel: selected.xChannel,
      yChannel: selected.yChannel,
    });
  }, [
    selected?.id,
    selected?.gateId,
    selected?.mode,
    selected?.xChannel,
    selected?.yChannel,
    selected,
    setPlot,
  ]);

  // ---------------------------------------------------------------- 一括取得
  /** id 引きのゲート表（親を辿るのに毎回 find しない）。 */
  const gateById = useMemo(() => {
    const m = new Map<string, Gate>();
    for (const g of gates) m.set(g.id, g);
    return m;
  }, [gates]);

  /**
   * そのタイルの母集団に**実際に効く**ゲートだけを集めた鍵。
   *
   * ★以前は「全ゲートのジオメトリ」を1本の鍵に混ぜていたので、**どのタイルにも
   *   出ていないゲートを1px動かしただけで全タイルが取り直し**になっていた
   *   （512² のグリッドが1枚あたり ~1.5MB。10枚なら毎フレーム 15MB を捨てる）。
   *   母集団は「自分＋親をずっと遡ったもの」でしか決まらないので、そこだけ見る。
   * ★boolean ゲートは親ではなく operands の中身で決まるので、そちらも辿る。
   * ★並べる順は走査順に依存させない（sort）。同じ集合なら必ず同じ鍵になる。
   */
  const gateChainKey = useCallback(
    (gateId: string | null): string => {
      if (!gateId) return ""; // 全イベント = どのゲートにも依存しない
      const parts: string[] = [];
      const seen = new Set<string>();
      const stack = [gateId];
      while (stack.length) {
        const id = stack.pop()!;
        if (seen.has(id)) continue; // 壊れた保存で親が輪になっていても止まる
        seen.add(id);
        const g = gateById.get(id);
        if (!g) continue;
        parts.push(gateGeomKey(g));
        if (g.parent) stack.push(g.parent);
        for (const o of g.operands ?? []) stack.push(o);
      }
      parts.sort();
      return parts.join("|");
    },
    [gateById],
  );

  /**
   * 取りに行く1枚ぶんの計画（要求そのもの ＋ その要求を一意に表す鍵）。
   * ★鍵は **要求オブジェクトを丸ごと** 文字列にしたもの。「鍵に入れ忘れた項目が
   *   あって取り直されない」という取りこぼしが原理的に起きない。
   */
  const plans = useMemo<TilePlan[]>(() => {
    const out: TilePlan[] = [];
    for (const t of tiles) {
      const sid = sampleOf(t);
      if (!sid || !t.xChannel) continue;
      if (t.mode !== "hist" && !t.yChannel) continue;
      const xSpec = specs[t.xChannel] ?? { type: "linear" as const, T: 262144 };
      // ★解決済みのレンジを送る（null のときだけサーバが測る = 自動モード）
      const xr = ranges[t.id]?.x ?? null;
      const yr = ranges[t.id]?.y ?? null;
      let request: TileRequest;
      if (t.mode === "hist") {
        request = {
          kind: "hist",
          req: {
            sample_id: sid,
            channel: t.xChannel,
            display: xSpec,
            range: xr,
            range_space: "display" as const,
            gate_id: t.gateId,
            bins: histBins,
            comp_key: compKey,
          },
        };
      } else {
        const ySpec = specs[t.yChannel!] ?? { type: "linear" as const, T: 262144 };
        request = {
          kind: "grid",
          req: {
            sample_id: sid,
            // ★軸指定の組み立ては単独プロットと同じ関数（store/display.ts）。
            //   range は解決済み（null = 自動）なので explicit にそのまま渡す。
            x: buildAxisRequest({
              channel: t.xChannel,
              spec: xSpec,
              mode: t.xRangeMode,
              fixed: fixedRanges,
              explicit: xr,
            }),
            y: buildAxisRequest({
              channel: t.yChannel!,
              spec: ySpec,
              mode: t.yRangeMode,
              fixed: fixedRanges,
              explicit: yr,
            }),
            gate_id: t.gateId,
            bins,
            sigma,
            comp_key: compKey,
            show_outliers: showOutliers,
          },
        };
      }
      out.push({
        id: t.id,
        key: JSON.stringify([request, gateChainKey(t.gateId)]),
        request,
      });
    }
    return out;
  }, [
    tiles, sampleOf, specs, ranges, fixedRanges,
    compKey, bins, sigma, histBins, showOutliers, gateChainKey,
  ]);

  /**
   * effect の引き金。★中身は plans と同じだが、**文字列**なので
   *   「実際には何も変わっていない再描画」では effect が起きない。
   *   タイルの id 並びも入れる（消えた1枚を data から落とすため）。
   */
  const plansKey = useMemo(
    () => JSON.stringify([tiles.map((t) => t.id), plans.map((p) => [p.id, p.key])]),
    [tiles, plans],
  );

  useEffect(() => {
    const live = new Set(tiles.map((t) => t.id));
    // 画面から消えたタイルは鍵も忘れる（同じ id が戻ってきたら取り直す）
    for (const id of Object.keys(tileKeyRef.current)) {
      if (!live.has(id)) delete tileKeyRef.current[id];
    }
    // ★いま欲しい鍵。飛んでいる要求が戻ってきたときに「まだ欲しい結果か」を
    //   これで確かめる。ズームして**すぐ元に戻す**と、要求は飛んだまま欲しい
    //   鍵だけが元へ戻る。この確認が無いと、その古い応答が新しい表示を
    //   上書きしてしまう（鍵まで巻き添えでずれる）。
    const want: Record<string, string> = {};
    for (const p of plans) want[p.id] = p.key;
    wantRef.current = want;

    // ★**変わった1枚だけ**を取り直す。鍵が同じタイルは前の結果をそのまま使う。
    const stale = plans.filter((p) => tileKeyRef.current[p.id] !== p.key);
    const staleIds = new Set(stale.map((p) => p.id));

    setData((prev) => {
      const next: Record<string, PlotData> = {};
      for (const t of tiles) {
        const old = prev[t.id];
        if (staleIds.has(t.id)) {
          // ★取り直す1枚だけ「読み込み中」にする。**前の絵は残す**
          //   （消すと差し替わるまでそのタイルだけ白く点滅する）。
          next[t.id] = { grid: old?.grid ?? null, hist: old?.hist ?? null, loading: true, err: null };
        } else if (!old) {
          next[t.id] = { grid: null, hist: null, loading: false, err: null };
        } else {
          // ★取り直す必要が無い＝いま持っている絵が正しい。読み込み中の札は外す
          //   （上の「すぐ元に戻した」場合、札だけが残って回り続けて見える）。
          next[t.id] = old.loading ? { ...old, loading: false } : old;
        }
      }
      return sameData(prev, next) ? prev : next;
    });
    if (!stale.length) return;

    // ★run() は**前の要求を abort する**。abort されたぶんの鍵は確定していないので、
    //   そのタイルは次の run で必ずもう一度 stale として拾われる（取り残さない）。
    const run = latestRef.current.run();
    void (async () => {
      try {
        const results = await fetchTiles(
          stale.map((p) => p.request),
          run.signal,
        );
        const decoded: Record<string, PlotData> = {};
        await Promise.all(
          results.map(async (r, i) => {
            const id = stale[i].id;
            if (!r) {
              decoded[id] = { grid: null, hist: null, loading: false, err: "応答なし" };
              return;
            }
            if (!r.ok) {
              decoded[id] = {
                grid: null,
                hist: null,
                loading: false,
                err: r.error.userMessage,
              };
              return;
            }
            if (r.kind === "grid") {
              decoded[id] = {
                grid: await decodeGridResponse(r.res),
                hist: null,
                loading: false,
                err: null,
              };
            } else {
              decoded[id] = { grid: null, hist: toHistData(r.res), loading: false, err: null };
            }
          }),
        );
        // ★展開（DecompressionStream）は abort が効かない後段なので、
        //   ここでもう一度「自分が最新か」を見てから画面へ入れる（lib/latest.ts）。
        run.commit(() => {
          // 待っている間に消されたタイル・条件が変わったタイルの結果は捨てる
          const now = new Set(useLayoutStore.getState().tiles.map((t) => t.id));
          const add: Record<string, PlotData> = {};
          for (const p of stale) {
            if (!now.has(p.id) || wantRef.current[p.id] !== p.key) continue;
            if (!decoded[p.id]) continue;
            add[p.id] = decoded[p.id];
            // ★鍵を覚えるのは**画面に入れられた**この瞬間だけ。
            //   失敗した1枚は覚えない＝次に何か動いたときにもう一度取りに行く。
            if (!decoded[p.id].err) tileKeyRef.current[p.id] = p.key;
          }
          if (Object.keys(add).length) setData((prev) => ({ ...prev, ...add }));
        });
      } catch (e) {
        if (isAbort(e)) return;
        const msg = e instanceof APIError ? e.userMessage : String(e);
        run.commit(() => {
          setData((prev) => {
            const next = { ...prev };
            for (const p of stale) {
              if (!(p.id in next) || wantRef.current[p.id] !== p.key) continue;
              next[p.id] = { grid: null, hist: null, loading: false, err: msg };
            }
            return next;
          });
        });
      }
    })();
    // ★ここで abort しない。次に stale が出た run が前を切る。
    //   何も変わっていない再描画で切ってしまうと、進行中の取得が
    //   永久に完了しなくなる（読み込み中のまま止まる）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plansKey]);

  // 画面を離れたら進行中の取得を止め、以後の反映も塞ぐ（死んだ画面へ setState しない）
  useEffect(() => {
    const latest = latestRef.current;
    return () => latest.dispose();
  }, []);

  // ---------------------------------------------------------------- 並べ替え
  const onDrop = (toIndex: number) => {
    if (dragId) moveTile(dragId, toIndex);
    setDragId(null);
    setDropIdx(null);
  };

  const activeSample = samples.find((s) => s.sample_id === activeSampleId) ?? null;

  // ------------------------------------------------------------- 自動整列 / 自由配置
  /**
   * 自動整列 OFF のときの各タイルの枠。
   * ★store に座標が無いタイル（追加したばかり等）は、並び順から仮の位置を作る。
   *   実際に動かした時点で store に焼かれる（= ワークスペースに載る）。
   */
  const freeFrames = useMemo(
    () =>
      placeFreeFrames(tiles, {
        // ★まだ置いていない1枚は「いまの共有タイルサイズ」で置く
        //   （自動整列から切り替えた直後の見た目と揃う）。
        w: tileW,
        h: tileH,
        gap: FREE_GAP,
        cols: gridCols,
      }),
    [tiles, tileW, tileH, gridCols],
  );
  const frameOf = useCallback(
    (t: Tile): TileFrame =>
      freeFrames[t.id] ?? {
        x: 0,
        y: 0,
        w: t.freeW ?? tileW,
        h: t.freeH ?? tileH,
      },
    [freeFrames, tileW, tileH],
  );

  /** いま掴んでいるタイル（見た目＝影と重なり順のためだけの state）。 */
  const [draggingId, setDraggingId] = useState<string | null>(null);
  /**
   * 進行中のドラッグ（lib/drag.ts）。
   * ★mousemove では **state を更新しない**（タイル10枚ぶんの再描画が毎フレーム
   *   走ってカクつく）。掴んでいる1枚の style を直接動かし、離したときに
   *   1回だけストアへ書く。実体は beginDrag のクロージャが持つので、ここは
   *   「アンマウント時に降りる」ためだけに掴んでおく。
   */
  const dragRef = useRef<DragSession | null>(null);
  // ★掴んだまま画面を離れたら（タブ切替・ワークスペース読込）必ず降ろす。
  //   降ろさないと死んだ画面のハンドラが後から発火して、消えたタイルの
  //   座標を確定させてしまう。
  useEffect(
    () => () => {
      dragRef.current?.stop();
      dragRef.current = null;
    },
    [],
  );

  /**
   * 自動整列を切り替える。
   * ★OFF にするときは **いま画面に見えている位置**を採寸して渡す（座標を
   *   持っていないタイルにだけ入る）。こうすると「OFF にした瞬間に
   *   タイルが飛ぶ」ことがなく、そのまま掴んで動かせる。
   */
  const toggleAutoArrange = useCallback(() => {
    if (!autoArrange) {
      setAutoArrange(true);
      push("info", "自動整列 ON。グリッドに並べ直しました（自由配置の位置は覚えています）。");
      return;
    }
    const frames: Record<string, TileFrame> = {};
    for (const t of tiles) {
      const el = tileRefs.current[t.id];
      if (!el) continue;
      frames[t.id] = {
        // offsetLeft/offsetTop は .lay-grid の padding 辺からの位置。
        // 自由配置側も同じ基準（absolute の left/top）なので座標が一致する。
        x: el.offsetLeft,
        y: el.offsetTop,
        w: Math.max(MIN_TILE_W, el.offsetWidth),
        h: Math.max(MIN_TILE_H, el.offsetHeight),
      };
    }
    setAutoArrange(false, frames);
    push("info", "自動整列 OFF。ヘッダを掴んで移動、右下の角で大きさを変えられます。");
  }, [autoArrange, tiles, setAutoArrange, push]);

  /**
   * 自由配置のドラッグを始める（ヘッダ = 移動 / 右下のつまみ = 大きさ変更）。
   *
   * ★mousemove / mouseup は **window** で拾う。タイルの外へマウスが出た
   *   瞬間にドラッグが切れないようにするため（PlotView のズームと同じ作法）。
   * ★window に貼るのは lib/drag.ts に任せる。以前はここで直接貼っていて、
   *   **ブラウザの窓の外でボタンを離す**と mouseup が届かずタイルが指に
   *   付いたままになり、次の無関係なクリックで位置が確定していた
   *   （2px のしきい値は mousedown 地点の近くしか抑えないので、遠くを
   *   クリックすると必ず確定した ＝ 5段しかない履歴を1段潰していた）。
   * ★取り消し（Escape / 窓外リリース / アンマウント）では **確定しない**。
   *   ストアは触っていないので、直接動かした style を base へ書き戻して
   *   React が描いている値に合わせる（React は props が同じままなので
   *   自分では書き直してくれない）。
   */
  const beginFreeDrag = useCallback(
    (
      e: React.MouseEvent,
      t: Tile,
      base: TileFrame,
      kind: "move" | "resize",
    ) => {
      if (e.button !== 0) return;
      const el = tileRefs.current[t.id];
      if (!el) return;
      e.preventDefault();
      e.stopPropagation();
      select(t.id);
      dragRef.current?.stop(); // 掴み直し（前のが生きていることは無いはずだが念のため）
      setDraggingId(t.id);

      const sx = e.clientX;
      const sy = e.clientY;
      const frameAt = (dx: number, dy: number): TileFrame =>
        kind === "move"
          ? { ...base, x: Math.max(0, base.x + dx), y: Math.max(0, base.y + dy) }
          : { ...base, w: clampW(base.w + dx), h: clampH(base.h + dy) };
      const paint = (f: TileFrame) => {
        if (kind === "move") {
          el.style.left = `${f.x}px`;
          el.style.top = `${f.y}px`;
        } else {
          el.style.width = `${f.w}px`;
          el.style.height = `${f.h}px`;
        }
      };

      dragRef.current = beginDrag({
        onMove: (ev) => paint(frameAt(ev.clientX - sx, ev.clientY - sy)),
        onEnd: (ev, canceled) => {
          dragRef.current = null;
          setDraggingId(null);
          if (canceled || !ev) {
            paint(base); // 掴む前の見た目へ戻す（ストアは触らない）
            return;
          }
          const dx = ev.clientX - sx;
          const dy = ev.clientY - sy;
          if (Math.abs(dx) < 2 && Math.abs(dy) < 2) {
            // ただのクリック。座標を既に持っているなら履歴を汚さない
            const cur = useLayoutStore.getState().tiles.find((x) => x.id === t.id);
            if (cur?.freeX != null && cur?.freeY != null) return;
          }
          setTileFrame(t.id, frameAt(dx, dy));
        },
      });
    },
    [select, setTileFrame],
  );

  // --------------------------------------------------- 共有サイズのつまみ（自動整列 ON）
  /**
   * ★自動整列 ON では、タイルの大きさは **grid のトラック幅**そのもの。
   *   ドラッグ中に触るのはグリッド1要素の style だけにする
   *   （タイルを N 枚 React で再描画すると毎フレーム重い）。
   *   これで**全タイルが同時に**同じ大きさへ追従する。
   */
  const applySharedWidth = useCallback(
    (w: number): number => {
      const g = gridRef.current;
      const cap = box.avail > 0 ? Math.min(MAX_TILE_W, box.avail) : MAX_TILE_W;
      const cw = Math.round(Math.max(MIN_COL_W, Math.min(w, cap)));
      if (g) {
        g.style.gridTemplateColumns = `repeat(auto-fill, ${cw}px)`;
        g.style.gridAutoRows = `${tileHeightFor(cw, box)}px`;
      }
      return cw;
    },
    [box],
  );

  /**
   * 全タイル共通の大きさを変える（自動整列 ON のときの右下つまみ）。
   *
   * ★プロットが正方形なので**縦横比は固定**。斜めに引いたときは
   *   「幅換算でよく動いたほう」を採る（縦だけ引いても大きくなる）。
   * ★ストアへ書くのは**離したときの1回だけ**（履歴も1段だけ積む）。
   * ★**動かさずに離したら何もしない**。掴む基準は「いま画面に出ている幅」＝
   *   窓が狭いと版面で頭打ちになった値なので、そのまま書くと *ただの
   *   クリック* で記憶していた大きさが縮み、窓を広げても戻らなくなる
   *   （567px を記憶した状態で窓を 900px にすると表示 320px → つまみを
   *   クリックしただけで記憶まで 320px になった、と実測）。
   */
  const beginSharedResize = useCallback(
    (e: React.MouseEvent, t: Tile) => {
      if (e.button !== 0) return;
      const el = tileRefs.current[t.id];
      if (!el || !gridRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      select(t.id);
      dragRef.current?.stop();
      setDraggingId(t.id);
      const sx = e.clientX;
      const sy = e.clientY;
      const baseW = el.offsetWidth || tileW;
      const baseH = el.offsetHeight || tileH;
      const ratio = baseH > 0 ? baseW / baseH : 1;
      let latest = baseW;
      /** 手が動いたか（クリックとドラッグの区別。自由配置側と同じ 2px）。 */
      let moved = false;

      // ★window への貼り付けと「必ず1回だけ終わる」保証は lib/drag.ts に任せる。
      //   窓の外で離すと mouseup が届かず、全タイルの大きさが指に付いたまま
      //   になっていた（次のクリックで共有サイズが確定 = 履歴を1段消費）。
      dragRef.current = beginDrag({
        onMove: (ev) => {
          const dx = ev.clientX - sx;
          const dy = ev.clientY - sy;
          if (Math.abs(dx) >= 2 || Math.abs(dy) >= 2) moved = true;
          const dw = Math.abs(dx) >= Math.abs(dy * ratio) ? dx : dy * ratio;
          latest = applySharedWidth(baseW + dw);
        },
        onEnd: (_ev, canceled) => {
          dragRef.current = null;
          setDraggingId(null);
          if (canceled || !moved) {
            // 取り消し、または 1〜2px だけ動いていた場合。見た目を React が
            // 描く値へ戻す（ストアは触っていないので再描画は起きない
            // ＝ 自分で書き直す）。
            applySharedWidth(tileW);
            return;
          }
          // ★ここで初めてストアへ。React が同じ値を書き直すので inline は残さない。
          setTileSize(latest);
        },
      });
    },
    [select, setTileSize, applySharedWidth, tileW, tileH],
  );

  /** 自由配置の版面の大きさ（一番外側のタイルより少し先まで＝ここまで巻ける）。 */
  const freeCanvas = useMemo(() => {
    if (autoArrange) return null;
    let right = 0;
    let bottom = 0;
    tiles.forEach((t) => {
      const f = frameOf(t);
      right = Math.max(right, f.x + f.w);
      bottom = Math.max(bottom, f.y + f.h);
    });
    return { w: right + 24, h: bottom + 24 };
  }, [autoArrange, tiles, frameOf]);

  // ------------------------------------------------------------------ 書き出し
  /**
   * 書き出しの並びと列数。**画面から取るのが唯一の根拠**（要望4）。
   *  - 自動整列 ON  … 並びはそのまま、列数は grid が作った実測値
   *  - 自由配置     … 版面の座標から読み順に並べ直し、列数も数える
   *                   （書き出しは必ずグリッドに組み直す。README「既知の制限」）
   */
  const exportFlow = useMemo(
    () =>
      autoArrange
        ? { tiles, cols: gridCols }
        : flowOrder(tiles, freeFrames),
    [autoArrange, tiles, gridCols, freeFrames],
  );

  const pageContext = useCallback(
    (): PageContext => ({
      tiles: exportFlow.tiles,
      data,
      gates,
      samples,
      counts: gateCounts,
      activeSampleId,
      specs,
      columns: exportFlow.cols,
      colormap,
      colormapReverse,
      background,
      showOutliers,
      bins,
      sigma,
      compKey,
      title: activeSample
        ? `${displayName(activeSample)} — gating strategy`
        : "gating strategy",
      footer: new Date().toLocaleString("ja-JP"),
      scale,
    }),
    [
      exportFlow, data, gates, samples, gateCounts, activeSampleId, specs,
      colormap, colormapReverse, background, showOutliers, bins, sigma, compKey,
      activeSample, scale,
    ],
  );

  const baseName = () =>
    `${activeSample ? displayName(activeSample).replace(/\s+/g, "_") : "layout"}_gating`;

  /**
   * 1ページぶんを書き出す。
   *  - PNG / SVG … ブラウザ側で合成（いま見えている配色・ズームのまま）
   *  - PDF       … サーバ側（POST /api/export/page）
   * ブラウザ側が失敗したらサーバ側に切り替える。
   */
  const exportPage = useCallback(
    async (format: "png" | "svg" | "pdf") => {
      if (!tiles.length) {
        push("error", "タイルがありません。");
        return;
      }
      setBusy(format);
      const ctx = pageContext();
      try {
        if (format !== "pdf") {
          try {
            if (format === "png") {
              const { blob, skipped } = await exportLayoutPng(ctx);
              downloadBlob(blob, `${baseName()}.png`);
              for (const s of skipped) push("warning", `書き出しから除外: ${s}`);
            } else {
              const { svg, skipped } = exportLayoutSvg(ctx);
              downloadBlob(svgBlob(svg), `${baseName()}.svg`);
              for (const s of skipped) push("warning", `書き出しから除外: ${s}`);
            }
            push("info", `ページを ${format.toUpperCase()} で書き出しました。`);
            return;
          } catch (e) {
            push(
              "warning",
              `ブラウザ側の合成に失敗したのでサーバ側で書き出します: ${
                e instanceof Error ? e.message : String(e)
              }`,
            );
          }
        }
        const { req, skipped } = buildExportPageRequest(ctx, format);
        if (!req.tiles.length) {
          push("error", "サーバ側で書き出せるタイルがありません。");
          for (const s of skipped) push("warning", s);
          return;
        }
        // ★配色キー（colormap / colormap_reverse / background）はサーバが
        //   対応していないと 422 になる（PageTileRequest は extra="forbid"）。
        //   その場合だけキーを落として1回投げ直す（色はサーバ既定になる）。
        let blob: Blob;
        try {
          blob = await api.exports.page(req);
        } catch (e) {
          if (e instanceof APIError && e.status === 422) {
            push(
              "warning",
              "サーバが配色指定に未対応でした。既定の配色で書き出します" +
                "（バックエンドを更新してください）。",
            );
            blob = await api.exports.page(stripColormapFields(req));
          } else {
            throw e;
          }
        }
        downloadBlob(blob, `${baseName()}.${format}`);
        for (const s of skipped) push("warning", `書き出しから除外: ${s}`);
        push("info", `ページを ${format.toUpperCase()} で書き出しました（サーバ側合成）。`);
      } catch (e) {
        pushError(e, "ページの書き出し");
      } finally {
        setBusy(null);
      }
    },
    [tiles.length, pageContext, push, pushError],
  );

  // ------------------------------------------------------- ワークシートの復元
  /**
   * 起動時の支度（保存済みワークシートの復元 ＋ ゲートの到着）を1回だけ待つ。
   *
   * ★復元そのものは store/layout.ts の `pullLayoutFromServer()` が持つ。
   *   同じ復元をワークスペース読込の直後に ProjectBar からも呼ぶので、
   *   手順を2箇所に書き写さない（履歴に積まないのもストア側の約束）。
   * ★この画面の「読込」ボタンは無い（ワークシートの出し入れはプロジェクトバーに
   *   一本化した）。ここは黙って拾うだけなので、成否のメッセージも出さない。
   */
  useEffect(() => {
    if (bootDone) {
      setBooted(true);
      return;
    }
    let alive = true;
    void bootLayoutSession(availRef.current ?? undefined).finally(() => {
      if (alive) setBooted(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  const disabled = busy !== null;

  // Export のプルダウンは Escape と外側の mousedown で閉じる。
  // ★以前は onMouseLeave でしか閉じなかったので、Export を押してからタイルを
  //   クリックすると **メニューが1行目のタイルの上に浮いたまま** クリックを
  //   横取りしていた。作法は PlotView のチャネル選択（.chan-menu）と同じにする。
  useEffect(() => {
    if (!exportOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExportOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      // ★Export ボタン自身も .lay-export の中。ここで閉じてしまうと
      //   ボタンの onClick が「閉じる → 開く」になって開きっぱなしに見える。
      if ((e.target as HTMLElement | null)?.closest?.(".lay-export")) return;
      setExportOpen(false);
    };
    window.addEventListener("keydown", onKey);
    // ★capture で拾う（下の要素が stopPropagation しても閉じられる）
    window.addEventListener("mousedown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown, true);
    };
  }, [exportOpen]);

  return (
    <div className="lay-root">
      <style>{CSS}</style>

      <div className="lay-toolbar">
        {/* ★自動整列。既定 ON（グリッド）。OFF にすると自由配置になる。 */}
        <button
          className={autoArrange ? "on" : undefined}
          aria-pressed={autoArrange}
          title={
            autoArrange
              ? "自動整列 ON: 窓幅に合わせて折り返して並べる。タイルの右下を摘むと全部が同じ大きさで変わる。押すと自由配置。"
              : "自由配置中: ヘッダを掴んで移動、右下の角で摘んだ1枚だけ大きさ変更。押すとグリッドに整列（位置は覚えておく）。"
          }
          onClick={() => toggleAutoArrange()}
        >
          {autoArrange ? "⊞ 自動整列 ON" : "✥ 自由配置"}
        </button>

        <button
          onClick={() =>
            addTile(
              {
                sampleId: selected?.sampleId ?? null,
                gateId: selected?.gateId ?? null,
                xChannel: selected?.xChannel ?? activeSample?.channels[0]?.name ?? null,
                yChannel: selected?.yChannel ?? activeSample?.channels[1]?.name ?? null,
                mode: selected?.mode ?? "density",
              },
              selected?.id ?? null,
            )
          }
        >
          ＋ 追加
        </button>
        <button disabled={!selected} onClick={() => selected && duplicateTile(selected.id)}>
          複製
        </button>
        <button disabled={!selected} onClick={() => selected && removeTile(selected.id)}>
          削除
        </button>

        <span className="lay-sep" />

        <label title="全タイルを同じサンプルに切り替える（サンプル間比較）">
          全タイルのサンプル
          <select
            /* ★選んだものをそのまま出す。以前は選択後に "" へ戻していたので、
                 切り替えたのに「— 選択 —」のままで、効いていないように見えた。
                 タイルごとにサンプルが違う（混在）ときだけ空にする。 */
            value={bulkSampleValue}
            onChange={(e) => {
              if (!e.target.value) return;
              setAllSamples(e.target.value === "__active__" ? null : e.target.value);
            }}
          >
            <option value="">— 混在 —</option>
            <option value="__active__">アクティブに追従</option>
            {samples.map((s) => (
              <option key={s.sample_id} value={s.sample_id}>
                {displayName(s)}
              </option>
            ))}
          </select>
        </label>

        <button
          title="空のタイル1枚にする"
          disabled={disabled}
          onClick={() =>
            replaceTiles([
              emptyTile({
                xChannel: activeSample?.channels[0]?.name ?? null,
                yChannel: activeSample?.channels[1]?.name ?? null,
              }),
            ])
          }
        >
          初期化
        </button>

        <span className="lay-sep" />

        {/* ★配色・反転・背景は全タイル共通（単独表示と同じストアを見る）。 */}
        <ColormapControl />

        <span className="lay-sep" />

        <label
          title={
            "書き出す画像の解像度。画面の見た目は変わらず、保存されるファイルの" +
            "画素数だけが変わる。論文figに貼るなら 4x。"
          }
        >
          解像度
          <select value={scale} onChange={(e) => setScale(Number(e.target.value))}>
            {[1, 2, 4].map((s) => (
              <option key={s} value={s}>
                {s}x
              </option>
            ))}
          </select>
        </label>
        {/* ★Export は1つのボタンにまとめ、形式はプルダウンで選ぶ（ツールバーの幅を稼ぐ）。
            ★見た目は下の CSS 定数（.lay-export / .lay-menu）に置く。ここに
              インラインで書くと、色や枠がアプリのトークン（--line 等）から
              外れて、この1箇所だけ別のアプリのように見える。 */}
        <div className="lay-export">
          <button
            disabled={disabled || !tiles.length}
            title="ページ全体を書き出す（形式を選ぶ）"
            aria-haspopup="menu"
            aria-expanded={exportOpen}
            onClick={() => setExportOpen((v) => !v)}
          >
            {/* ★busy は3形式まとめて1つ。どれを書き出していても「…」になる。 */}
            {busy === "png" || busy === "svg" || busy === "pdf" ? "…" : "Export ▾"}
          </button>
          {exportOpen && (
            <div className="lay-menu" role="menu">
              {([
                ["pdf", "PDF", "サーバ側で合成した PDF"],
                ["png", "PNG", "いま見えているとおりに1枚の PNG にする"],
                ["svg", "SVG", "枠・目盛・ゲートをベクタにした SVG（密度だけ画像で埋め込む）"],
              ] as [ "pdf" | "png" | "svg", string, string ][]).map(([f, label, tip]) => (
                <button
                  key={f}
                  type="button"
                  className="lay-menu-item"
                  role="menuitem"
                  title={tip}
                  onClick={() => {
                    setExportOpen(false);
                    void exportPage(f);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>



        <span className="lay-spacer" />
        <span className="lay-hint">
          {selected ? "" : "タイルをクリックすると、その上でゲートが引けます"}
        </span>
      </div>

      {/* ★いま実際に押せるボタンだけを案内する。以前は「ゲート木から生成」を
          押させていたが、そのボタンは整理のときに撤去済みで**どこにも無い**。
          ★本文は1行で書く。JSX は改行を半角スペース1つに潰すので、複数行に
          分けると日本語の文中に空きが入る（折り返しはブラウザに任せる）。 */}
      {!tiles.length && (
        <div className="lay-empty">
          タイルがありません。「＋ 追加」で1枚置くか、「初期化」で空のタイル1枚から始めてください。
        </div>
      )}

      <div
        className={"lay-grid" + (autoArrange ? "" : " free")}
        ref={gridRef}
        style={
          autoArrange
            ? {
                // ★列数は指定しない。**タイルの大きさ**を決めて、1行に何枚
                //   入るかは窓幅に任せる（auto-fill）。入らなければ折り返す。
                gridTemplateColumns: `repeat(auto-fill, ${tileW}px)`,
                // ★行の高さは幅から計算して決める（CSS の aspect-ratio では
                //   軸コントロールのぶんが行に数えられず切れる）
                gridAutoRows: `${tileH}px`,
              }
            : undefined
        }
      >
        {tiles.map((t, i) => {
          const sid = sampleOf(t);
          const isSel = t.id === selectedId;
          const cnt = sid && t.gateId ? gateCounts[sid]?.[t.gateId] : null;
          const d = data[t.id];
          const nEvents = d?.grid?.nEvents ?? null;
          const f = autoArrange ? null : frameOf(t);
          const dragging = draggingId === t.id;
          return (
            <div
              key={t.id}
              // ★測定スクリプト（.run/*）がタイルを id で引けるようにしておく
              data-tile-id={t.id}
              ref={(el) => {
                tileRefs.current[t.id] = el;
              }}
              className={
                "lay-tile" +
                (isSel ? " sel" : "") +
                (f ? " free" : "") +
                (dragging ? " dragging" : "") +
                (dropIdx === i && dragId && dragId !== t.id ? " drop" : "")
              }
              style={
                f
                  ? {
                      left: f.x,
                      top: f.y,
                      width: f.w,
                      height: f.h,
                      // 掴んでいる1枚と選択中の1枚を前に出す
                      zIndex: dragging ? 30 : isSel ? 3 : 1,
                    }
                  : undefined
              }
              onMouseDown={() => select(t.id)}
              onDragOver={(e) => {
                if (!dragId) return;
                e.preventDefault();
                setDropIdx(i);
              }}
              onDrop={(e) => {
                e.preventDefault();
                onDrop(i);
              }}
            >
              <div
                className="lay-head"
                // ★自動整列 ON = HTML5 ドラッグで並べ替え。
                //   OFF = 版面上の移動なので、自前の mousedown で掴む。
                draggable={autoArrange}
                onDragStart={autoArrange ? () => setDragId(t.id) : undefined}
                onDragEnd={
                  autoArrange
                    ? () => {
                        setDragId(null);
                        setDropIdx(null);
                      }
                    : undefined
                }
                onMouseDown={
                  f ? (e) => beginFreeDrag(e, t, f, "move") : undefined
                }
                title={autoArrange ? "ドラッグで並べ替え" : "ドラッグで移動"}
              >
                <span className="lay-grip">⋮⋮</span>
                <span className="lay-title" title={tileTitle(t, gates)}>
                  {tileTitle(t, gates)}
                </span>
                <span className="lay-sub">
                  {cnt
                    ? `${cnt.n.toLocaleString()} (${cnt.pct_parent.toFixed(1)}% 親)`
                    : nEvents != null
                      ? `${nEvents.toLocaleString()}`
                      : ""}
                </span>
                <button
                  className="lay-x"
                  title="複製"
                  onClick={(e) => {
                    e.stopPropagation();
                    duplicateTile(t.id);
                  }}
                >
                  ⧉
                </button>
                <button
                  className="lay-x"
                  title="削除"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeTile(t.id);
                  }}
                >
                  ✕
                </button>
              </div>

              <div className="lay-cfg">
                <select
                  title="サンプル"
                  value={t.sampleId ?? ""}
                  onChange={(e) =>
                    updateTile(t.id, { sampleId: e.target.value || null })
                  }
                >
                  <option value="">
                    {activeSample ? `↺ ${displayName(activeSample)}` : "↺ アクティブ"}
                  </option>
                  {samples.map((s) => (
                    <option key={s.sample_id} value={s.sample_id}>
                      {displayName(s)}
                    </option>
                  ))}
                </select>
                <select
                  title="母集団（この中のイベントだけを描く）"
                  value={t.gateId ?? ""}
                  onChange={(e) =>
                    updateTile(t.id, {
                      gateId: e.target.value || null,
                      xRange: null,
                      yRange: null,
                    })
                  }
                >
                  <option value="">全イベント</option>
                  {gates
                    .filter((g) => g.type !== "boolean")
                    .map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                </select>
                {/* ★X / Y の**チャネル**はここでは選ばない。プロットの軸に
                    出ているチャネル名をクリックして選ぶ（要望）。 */}
                <select
                  title="プロット種別"
                  value={t.mode}
                  onChange={(e) =>
                    updateTile(t.id, { mode: e.target.value as PlotMode })
                  }
                >
                  {(Object.keys(MODE_LABEL) as PlotMode[]).map((m) => (
                    <option key={m} value={m}>
                      {MODE_LABEL[m]}
                    </option>
                  ))}
                </select>
              </div>

              <div className="lay-plot">
                <PlotView
                  compact
                  showToolbar={false}
                  gating={isSel}
                  sampleId={sid}
                  gateId={t.gateId}
                  x={t.xChannel}
                  y={t.yChannel}
                  plotType={t.mode}
                  overlayGateIds={t.overlayGateIds}
                  xRange={ranges[t.id]?.x ?? null}
                  yRange={ranges[t.id]?.y ?? null}
                  axisRange={axisSourceFor(t, {
                    x: d?.grid?.xRange ?? d?.hist?.range ?? ranges[t.id]?.x ?? null,
                    y: d?.grid?.yRange ?? ranges[t.id]?.y ?? null,
                  })}
                  data={d ?? { grid: null, hist: null, loading: true, err: null }}
                  onZoom={(r) => setTileRange(t.id, r)}
                  onSelect={() => select(t.id)}
                  // ★軸名クリックのチャネル選択。xRange:null =「このタイルは
                  //   明示しない」。モードは保つので、新しいチャネルの固定値
                  //   （無ければ全範囲）に落ちる。
                  onAxisChannel={(axis, ch) =>
                    updateTile(
                      t.id,
                      axis === "x"
                        ? { xChannel: ch, xRange: null }
                        : { yChannel: ch, yRange: null },
                    )
                  }
                  onDrillDown={(gid, m) => drillDown(t, gid, m)}
                />
              </div>

              {/* ★大きさ変更のつまみ（右下）。**どちらのモードでも出す**。
                  自動整列 ON = 全タイル連動 / OFF = 摘んだ1枚だけ。 */}
              <div
                className="lay-resize"
                title={
                  f
                    ? "ドラッグでこのタイルの大きさを変える"
                    : "ドラッグで全タイルの大きさを変える"
                }
                onMouseDown={(e) =>
                  f ? beginFreeDrag(e, t, f, "resize") : beginSharedResize(e, t)
                }
              />
            </div>
          );
        })}

        {/* 自由配置では絶対配置なので、版面ぶんの高さ・幅を出す当て板を置く */}
        {freeCanvas && (
          <div
            className="lay-canvas-pad"
            style={{ width: freeCanvas.w, height: freeCanvas.h }}
          />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// スタイル（このコンポーネント専用。styles.css は触らない）
// ---------------------------------------------------------------------------
const CSS = `
.lay-root { display:flex; flex-direction:column; height:100%; min-height:0; }
.lay-toolbar {
  display:flex; flex-wrap:wrap; align-items:center; gap:8px;
  padding:6px 10px; background:var(--panel); border-bottom:1px solid var(--line);
}
.lay-toolbar label {
  display:inline-flex; align-items:center; gap:4px; font-size:12px; color:var(--muted);
}
.lay-sep { width:1px; height:18px; background:var(--line); }
.lay-lbl { font-size:11.5px; color:var(--muted); }
.lay-spacer { flex:1; }
.lay-hint { font-size:11.5px; color:var(--muted); }
.lay-empty { padding:24px; color:var(--muted); font-size:13px; }
/* Export のプルダウン。★閉じる作法（Escape / 外側 mousedown）は
   PlotView の .chan-menu と揃えてあるので、見た目もそちらに合わせる。 */
.lay-export { position:relative; display:inline-flex; }
.lay-menu {
  position:absolute; top:100%; left:0; margin-top:2px;
  /* ★タイルより前に出す（掴んでいるタイルの z-index が 30）。ただし
     .chan-menu（80, body へ portal）よりは後ろでよい。 */
  z-index:40;
  min-width:96px; padding:3px;
  background:var(--panel); border:1px solid var(--line); border-radius:6px;
  box-shadow:0 4px 14px rgba(0,0,0,0.16);
}
.lay-menu-item {
  display:block; width:100%; text-align:left; padding:4px 8px;
  font-size:12px; line-height:18px; white-space:nowrap;
  border:1px solid transparent; border-radius:4px;
  background:transparent; color:var(--text); cursor:pointer;
}
.lay-menu-item:hover:not(:disabled) { background:#e7eef6; }
/* ★position:relative = 自動整列 OFF に切り替えるときの採寸の基準
   （タイルの offsetLeft/offsetTop がこの padding 辺からの値になる）。
   自由配置の absolute も同じ基準なので、切り替えても位置が飛ばない。 */
.lay-grid {
  display:grid; gap:10px; padding:10px; overflow:auto; flex:1; min-height:0;
  align-content:start; justify-content:start; position:relative;
}
/* 自由配置: グリッドをやめて版面にする */
.lay-grid.free { display:block; }
/* 絶対配置のタイルは高さを作らないので、巻ける範囲を当て板で確保する */
.lay-canvas-pad { pointer-events:none; }
/* ★position:relative = 右下のつまみ（.lay-resize）の基準。自動整列 ON でも
   つまみを出すので、ここが static だとグリッド全体の右下に1個だけ出てしまう。 */
.lay-tile {
  display:flex; flex-direction:column; min-width:0; position:relative;
  border:1px solid var(--line); border-radius:6px; background:#fff; overflow:hidden;
}
.lay-tile.free { position:absolute; }
.lay-tile.free.dragging {
  box-shadow:0 12px 28px rgba(0,0,0,0.28); opacity:0.97; cursor:grabbing;
}
.lay-tile.sel { border-color:#1f4e79; box-shadow:0 0 0 1px #1f4e79 inset; }
.lay-tile.free.sel { box-shadow:0 0 0 1px #1f4e79 inset, 0 2px 8px rgba(0,0,0,0.10); }
.lay-tile.drop { outline:2px dashed #1f4e79; outline-offset:-2px; }
/* 大きさ変更のつまみ（右下） */
.lay-resize {
  position:absolute; right:0; bottom:0; width:16px; height:16px;
  cursor:nwse-resize; z-index:5;
  background:linear-gradient(135deg, transparent 50%, #b9c2ca 50%, #b9c2ca 68%,
             transparent 68%, transparent 78%, #b9c2ca 78%, #b9c2ca 96%, transparent 96%);
}
.lay-resize:hover { background-color:rgba(31,78,121,0.08); }
.lay-head {
  display:flex; align-items:center; gap:5px; padding:3px 5px;
  background:#f4f6f8; border-bottom:1px solid var(--line); cursor:grab;
}
.lay-grip { color:#9aa1a8; font-size:11px; letter-spacing:-2px; }
.lay-title {
  font-size:12px; font-weight:600; white-space:nowrap; overflow:hidden;
  text-overflow:ellipsis; flex:1; min-width:0;
}
.lay-sub { font-size:10.5px; color:var(--muted); white-space:nowrap; }
.lay-x {
  padding:0 4px; font-size:11px; line-height:16px; border:1px solid transparent;
  background:transparent; color:#6b7278; cursor:pointer; border-radius:3px;
}
.lay-x:hover { background:#e6eaee; color:#1c1f22; }
.lay-cfg {
  display:flex; flex-wrap:wrap; gap:3px; padding:3px 5px;
  border-bottom:1px solid var(--line);
}
.lay-cfg select { flex:1 1 30%; min-width:64px; font-size:10.5px; padding:1px 2px; }
/* ★プロットは行の残り全部を使う。行の高さ自体は JS（rowH）が
   「タイル幅から正方形の一辺を出して必要なぶん」を計算して決める。
   CSS の aspect-ratio に任せると、軸コントロールのぶんが grid の行に
   数えられず overflow:hidden で切れた（Chrome で実測）。 */
.lay-plot { position:relative; flex:1 1 auto; min-height:0; }
.lay-plot .plotview { height:100%; }
.lay-plot .plot-area { background:#fff; }

/* ★GateLayer のツールパレットはタイル幅に合わせて詰める。
   GateLayer 側はインラインスタイルなので !important で上書きする。 */
.lay-tile .gate-toolbar > div:first-child {
  flex-wrap:nowrap !important; padding:2px !important; gap:1px !important;
}
.lay-tile .gate-toolbar button {
  padding:1px 4px !important; font-size:10px !important; white-space:nowrap;
}
.lay-tile .gate-toolbar label { display:none !important; }
.lay-tile .gate-toolbar > div:first-child > span { display:none !important; }
.lay-tile .gate-toolbar > div:not(:first-child) {
  font-size:10px !important;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; display:block;
}
/* ★ゲートのツールパレットの段は **選択していないタイルでも確保する**。
   パレットは選択中の1枚にしか portal されないので、出た段だけプロットが
   縮む（実測 47px = 選んだタイルだけプロットが小さい、という不具合）。
   高さは tileChrome.ts の定数をそのまま埋め込む（tileHeightFor が
   同じ値を行の高さに足しているので、数字がずれない）。 */
.lay-tile .plotview.compact > .gate-palette-slot,
.lay-tile .plotview.compact > .gate-palette-slot:empty {
  display:block; box-sizing:border-box; min-height:${GATE_PALETTE_H_COMPACT}px;
}
.plot-tile-title { font-size:12px; font-weight:600; padding:2px 6px; }
.plot-loading {
  position:absolute; right:6px; top:6px; font-size:10.5px; color:#5a6066;
  background:rgba(255,255,255,0.85); border:1px solid var(--line);
  border-radius:3px; padding:1px 5px; pointer-events:none;
}
`;
