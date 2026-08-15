/**
 * レイアウト（ワークシート）= 2次元プロットを1ページに並べた gating strategy 図。
 *
 * ★タイルは「どの母集団を描くか」を gate_id で持つ。下流の母集団は
 *   サーバ側で既に計算済みなので、POST /api/plot/grid に gate_id を渡すだけで
 *   その母集団だけのプロットが返る（§5.2）。フロントは並べるだけ。
 * ★ゲート頂点は analysis space なので、タイルごとに表示変換を変えても
 *   ゲートは動かない（§3.1）。
 *
 * undo/redo は {tiles, tileSize, autoArrange} のスナップショット方式。タイル数は
 * せいぜい数十なので構造共有の最適化は要らない。
 *
 * ★永続化は pushLayoutToServer / pullLayoutFromServer の2本だけ（下の方）。
 *   ワークスペース JSON の layouts[] は **サーバ側 state.layouts から**組まれる
 *   （backend/api/workspace.py build_doc）ので、画面のタイルを
 *   POST /api/layout/save で押し上げていないと、保存した .fcsws に
 *   空か古いワークシートが載る。
 */
import { create } from "zustand";
import { API_BASE, APIError } from "../api/client.ts";
import api from "../api/client.ts";
import type {
  Gate,
  GridRequest,
  GridResponse,
  HistogramRequest,
  HistogramResponse,
  Layout,
  LayoutTileSpec,
  SampleMeta,
} from "../api/types.ts";
import type { PlotMode, RangeMode } from "./display.ts";
import { buildGatingStrategy } from "../layout/autoLayout.ts";
import type { Tile as AutoTile } from "../layout/autoLayout.ts";
import { useUIStore } from "./ui.ts";

// ---------------------------------------------------------------------------
// タイル
// ---------------------------------------------------------------------------
export interface Tile {
  id: string;
  /** null なら「アクティブなサンプル」に追従する。 */
  sampleId: string | null;
  /** 描く母集団。null = 全イベント（root）。 */
  gateId: string | null;
  xChannel: string | null;
  yChannel: string | null;
  mode: PlotMode;
  /** null なら母集団名から自動生成。 */
  title: string | null;
  /**
   * ★このタイルに重ねて描くゲート（枠だけ。母集団は gateId のまま）。
   * null なら「gateId の直下の子ゲートを自動で描く」= PlotView の既定。
   * gating strategy 図では「親母集団を描いて子ゲートを重ねる」ので、
   * ここには子ゲートの id が入る。
   */
  overlayGateIds: string[] | null;
  /**
   * 軸レンジのモード（タイルごと・軸ごと）。★既定は "fixed"。
   * "auto" のときだけサーバにサンプルごとに測らせる（AxisRequest.range=null）。
   */
  xRangeMode: RangeMode;
  yRangeMode: RangeMode;
  /**
   * display space の軸レンジ（タイルごとの明示値）。
   * ★`null` は「自動」ではなく **「このタイルは明示していない」**。
   *   固定モードでは display ストアの fixedRanges[チャネル]、それも無ければ
   *   fallbackDisplayRange（= 全範囲）に落ちる（store/display.ts の
   *   resolveDisplayRange）。自動かどうかを決めるのは xRangeMode だけ。
   */
  xRange: [number, number] | null;
  yRange: [number, number] | null;
  /**
   * 自由配置（自動整列 OFF）のときの版面上の位置と大きさ（px）。
   * ★`null` = 「まだ置いていない」。自動整列 ON に戻しても **捨てない**ので、
   *   もう一度 OFF にすると同じ場所へ戻る。
   * ★ワークスペースには free_x / free_y / free_w / free_h で載る
   *   （LayoutTileSpec の x / y は **チャネル名**なので名前を分ける）。
   */
  freeX: number | null;
  freeY: number | null;
  freeW: number | null;
  freeH: number | null;
}

/** 自由配置の1枚ぶんの枠（px）。 */
export interface TileFrame {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 自由配置で座標を持たないタイルを置くときの既定の大きさと隙間（px）。 */
export interface FreePlacement {
  w: number;
  h: number;
  gap: number;
  cols: number;
}

function overlaps(a: TileFrame, b: TileFrame): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * 自由配置（自動整列 OFF）の各タイルの枠を決める。
 *
 * ★座標を持っているタイルはその位置のまま。**持っていない**タイル
 *   （掘り下げや「＋ 追加」で今できた1枚）は、升目を順に見て
 *   **既に置いてあるどれとも重ならない**最初の空きに入れる。
 *   添字だけで決めると、タイルを動かした後に増えた1枚が既存の上に
 *   乗って隠してしまう（実測で 28,000px² ほど重なった）。
 * ★どこも空いていなければ一番下の段の下に置く。重ねるよりは伸ばす。
 */
export function placeFreeFrames(
  tiles: Tile[],
  place: FreePlacement,
): Record<string, TileFrame> {
  const cols = Math.max(1, place.cols);
  const step = { x: place.w + place.gap, y: place.h + place.gap };
  /** 既に位置が決まっている枠（座標持ち + このループで置いた分）。 */
  const placed: TileFrame[] = [];
  for (const t of tiles) {
    if (t.freeX != null && t.freeY != null) {
      placed.push({ x: t.freeX, y: t.freeY, w: t.freeW ?? place.w, h: t.freeH ?? place.h });
    }
  }
  const out: Record<string, TileFrame> = {};
  for (const t of tiles) {
    const w = t.freeW ?? place.w;
    const h = t.freeH ?? place.h;
    if (t.freeX != null && t.freeY != null) {
      out[t.id] = { x: t.freeX, y: t.freeY, w, h };
      continue;
    }
    let f: TileFrame | null = null;
    const limit = tiles.length * 2 + cols * 4;
    for (let k = 0; k < limit; k++) {
      const cand = { x: (k % cols) * step.x, y: Math.floor(k / cols) * step.y, w, h };
      if (!placed.some((p) => overlaps(cand, p))) {
        f = cand;
        break;
      }
    }
    if (!f) {
      const bottom = placed.reduce((m, p) => Math.max(m, p.y + p.h), 0);
      f = { x: 0, y: bottom + place.gap, w, h };
    }
    placed.push(f);
    out[t.id] = f;
  }
  return out;
}

/**
 * 自由配置のタイルを「読み順」に並べ直し、そこから列数を数える。
 *
 * ★ページ書き出し（PNG / SVG / PDF）は **版面の座標をそのまま使わない**。
 *   layout/exportPage.ts もサーバの export_page.py も「cols 列のグリッドに
 *   詰める」組み方しか持っていない（枠の重なりや隙間を再現する仕組みが無い）。
 *   そこで、せめて**並び順と列数だけは画面から取る**:
 *     - 行 = **上端がだいたい揃っている**ものをひとまとめ
 *     - 行の中は左から、行同士は上から
 *     - 列数 = いちばんタイルが多い行の枚数
 *   これで「左上から右下へ」という読み方は画面と一致する（間隔だけ揃う）。
 *
 * ★行の許容ずれは「その行のいちばん低いタイルの高さの半分」（最低 24px）。
 *   上下いっぱいに伸ばした背の高い1枚が、その右に**縦に積んだ**2枚を
 *   同じ行に飲み込んでしまうのを防ぐ（飲み込むと列数が水増しされる）。
 *
 * 枠が分からないタイル（座標がまだ無い等）は元の並び順のまま最後に回す。
 */
export function flowOrder(
  tiles: Tile[],
  frames: Record<string, TileFrame>,
): { tiles: Tile[]; cols: number } {
  const known: { t: Tile; f: TileFrame; i: number }[] = [];
  const rest: Tile[] = [];
  tiles.forEach((t, i) => {
    const f = frames[t.id];
    if (f && Number.isFinite(f.x) && Number.isFinite(f.y)) known.push({ t, f, i });
    else rest.push(t);
  });
  if (!known.length) return { tiles, cols: Math.max(1, Math.min(3, tiles.length)) };

  const tolOf = (f: TileFrame) => Math.max(24, (Number(f.h) || 0) / 2);
  known.sort((a, b) => a.f.y - b.f.y || a.f.x - b.f.x || a.i - b.i);
  const rows: { top: number; tol: number; items: { t: Tile; x: number }[] }[] = [];
  for (const k of known) {
    const row = rows.find((R) => Math.abs(k.f.y - R.top) < R.tol);
    if (row) {
      row.items.push({ t: k.t, x: k.f.x });
      row.tol = Math.min(row.tol, tolOf(k.f));
    } else {
      rows.push({ top: k.f.y, tol: tolOf(k.f), items: [{ t: k.t, x: k.f.x }] });
    }
  }
  const out: Tile[] = [];
  let cols = 1;
  for (const R of rows) {
    R.items.sort((a, b) => a.x - b.x);
    out.push(...R.items.map((x) => x.t));
    cols = Math.max(cols, R.items.length);
  }
  out.push(...rest);
  return { tiles: out, cols };
}

export interface LayoutSnapshot {
  tiles: Tile[];
  autoArrange: boolean;
  /** 共有タイル幅（px）。古いスナップショットには無いので任意。 */
  tileSize?: number;
}

let seq = 1;
export function newTileId(): string {
  return `t${Date.now().toString(36)}${(seq++).toString(36)}`;
}

export function emptyTile(patch: Partial<Tile> = {}): Tile {
  return {
    id: newTileId(),
    sampleId: null,
    gateId: null,
    xChannel: null,
    yChannel: null,
    mode: "density",
    title: null,
    overlayGateIds: null,
    // ★既定は固定。新しいタイルもサンプルで軸が動かない
    xRangeMode: "fixed",
    yRangeMode: "fixed",
    xRange: null,
    yRange: null,
    // ★自由配置の座標は「まだ置いていない」= null。自動整列 OFF にした
    //   ときにその場の見た目のまま採寸して入れる（LayoutView）。
    freeX: null,
    freeY: null,
    freeW: null,
    freeH: null,
    ...patch,
  };
}

/**
 * ★履歴の深さ。**上限を変えるのはここ1箇所**（store/history.ts の
 *   HISTORY_LIMIT もこの定数を読む）。
 *
 * メモリ方針: 履歴に入るのは {tiles, tileSize, autoArrange} だけ = タイル1枚
 * あたり十数個のスカラーなので、5段でも数KB。イベントデータ（EventStore の
 * float 配列）は**絶対にここへ入れない**（snapshotTile が明示的に
 * 必要なフィールドだけを写すので、参照が紛れ込むことはない）。
 */
export const MAX_HISTORY = 5;

/**
 * タイルの最小の大きさ（px）。自動整列・自由配置の**両方**の下限。
 * ★これより小さくすると軸コントロールとプロットが同居できない
 *   （軸の隣の欄は幅 250px 程度で成立する設計）。
 */
export const MIN_TILE_W = 220;
export const MIN_TILE_H = 240;

/**
 * タイルの最大の大きさ（px）。
 * ★上限が無いと、つまみを画面外まで引っぱったときに 1 枚が版面から
 *   はみ出して掴み直せなくなる（自動整列では 1 列になって縦に伸び続ける）。
 */
export const MAX_TILE_W = 900;
export const MAX_TILE_H = 1200;

/**
 * 共有タイル幅の既定（px）。
 * ★従来の「3列 / 窓幅 1100px 程度」とほぼ同じ見た目になる値。
 *   列数セレクトを廃止したので、**大きさが一次情報で列数は結果**になった。
 */
export const DEFAULT_TILE_W = 340;

/**
 * 共有タイル幅を下限・上限に収める。
 * ★壊れた保存値（null / "" / true / NaN）は **既定**に落とす。
 *   `Number(null) === 0` なので素直に Number() すると「未設定」が
 *   「下限まで潰れたタイル」に化ける（num() が弾く）。
 */
export function clampTileW(v: unknown): number {
  const n = num(v);
  if (n == null) return DEFAULT_TILE_W;
  return Math.round(Math.max(MIN_TILE_W, Math.min(MAX_TILE_W, n)));
}

// ---------------------------------------------------------------------------
// 統合 Undo/Redo への通知（store/history.ts）
//
// ★依存の向きは history.ts -> layout.ts の一方向だけ。ここから history.ts を
//   import すると循環参照になるので、リスナを注入させる形にしてある。
// ---------------------------------------------------------------------------
export type LayoutOpListener = (label: string) => void;

let layoutOpListener: LayoutOpListener | null = null;

/** 履歴側（store/history.ts）が起動時に1度だけ登録する。null で解除。 */
export function setLayoutOpListener(fn: LayoutOpListener | null): void {
  layoutOpListener = fn;
}

function notifyLayoutOp(label: string): void {
  try {
    layoutOpListener?.(label);
  } catch {
    /* 履歴の記録に失敗してもレイアウト操作自体は成立させる */
  }
}

/** `{record:false}` = この変更は履歴に積まない（自動処理用）。 */
export interface RecordOpt {
  record?: boolean;
}

interface LayoutState {
  tiles: Tile[];
  /**
   * ★共有タイル幅（px）。自動整列 ON のときの **全タイル共通の大きさ**。
   *   どれか1枚の右下をつまんで変えると全部が同じ大きさで追従する。
   *   列数はこの幅と窓幅から**結果として**決まる（grid の auto-fill）。
   */
  tileSize: number;
  /**
   * ★自動整列。既定 true = 従来どおり列数ぶんのグリッドに並べる。
   *   false にすると各タイルを freeX/freeY/freeW/freeH の位置に置く
   *   （ヘッダをドラッグで移動・右下ハンドルで大きさ変更）。
   */
  autoArrange: boolean;
  selectedId: string | null;
  past: LayoutSnapshot[];
  future: LayoutSnapshot[];

  /**
   * 共有タイル幅（px）を変える。自動整列 ON で右下のつまみを**離したとき**に
   * 1回だけ呼ぶ（★ドラッグ中は呼ばない。履歴が埋まるしカクつく）。
   */
  setTileSize: (w: number, opts?: RecordOpt) => void;
  select: (id: string | null) => void;
  addTile: (patch?: Partial<Tile>, afterId?: string | null) => string;
  duplicateTile: (id: string) => string | null;
  removeTile: (id: string) => void;
  updateTile: (id: string, patch: Partial<Tile>) => void;
  /**
   * 軸レンジ（ズーム・数値入力・固定/自動）を変える。
   * ★履歴に積まない（連続操作で深さ5の履歴が埋まる。見た目だけの状態）。
   * ★レンジを渡したら、そのタイルのその軸は **fixed になる**
   *   （範囲をいじる操作は必ず固定。auto は明示的に選ぶときだけ）。
   */
  setTileRange: (
    id: string,
    r: {
      xRange?: [number, number] | null;
      yRange?: [number, number] | null;
      xRangeMode?: RangeMode;
      yRangeMode?: RangeMode;
    },
  ) => void;
  /**
   * 自動整列の ON/OFF。★OFF にするときは、いま画面に見えている位置を
   * `frames` で渡すと **座標を持っていないタイルにだけ**入れる
   * （前に自由配置した位置は上書きしない = もう一度 OFF にすると元へ戻る）。
   *
   * ★`{record:false}` は自動復元用（保存済みワークシートの読み直し）。
   *   これが無かったせいで、画面を開いただけで「自動整列 ON」の段が
   *   統合履歴に積まれ、手動の読込では 2〜3 段に化けていた。
   * ★同じ値なら何もしない（setTileSize と同じ約束）。`frames` は
   *   ON→OFF に切り替える瞬間の採寸なので、値が変わらないときは意味を持たない。
   */
  setAutoArrange: (
    on: boolean,
    frames?: Record<string, TileFrame>,
    opts?: RecordOpt,
  ) => void;
  /**
   * 自由配置の枠を1枚ぶん書き換える（ドラッグ移動・大きさ変更の確定）。
   * ★ドラッグ中は呼ばない（履歴が埋まる）。離した1回だけ呼ぶこと。
   */
  setTileFrame: (id: string, frame: TileFrame) => void;
  moveTile: (id: string, toIndex: number) => void;
  /**
   * タイルを丸ごと入れ替える。`{record:false}` を渡すと履歴に積まない。
   * ★画面を初めて開いたときの自動生成・保存済みレイアウトの自動復元は
   *   「ユーザがやった操作」ではないので積まない（5段を自動処理で潰さない）。
   */
  replaceTiles: (tiles: Tile[], opts?: RecordOpt) => void;
  /** 全タイルを同じサンプルに切り替える（サンプル間比較）。 */
  setAllSamples: (sampleId: string | null) => void;
  clear: () => void;
  /**
   * ★UI から直接呼ばないこと。統合履歴（store/history.ts の
   *   useHistoryStore.undo/redo）が「最後の操作がレイアウトだったとき」だけ
   *   ここを呼ぶ。直接呼ぶと統合ログと段数がずれる。
   */
  undo: () => void;
  redo: () => void;
}

/**
 * 履歴に積むタイル。**必要なフィールドだけを写す**（deep copy）。
 * ★`{...t}` で済ませないのは、呼び出し側が Tile に余計なフィールド
 *   （プロットデータ・イベント配列への参照など）を足したとき、それが履歴に
 *   居座って GC されなくなるのを防ぐため。
 */
function snapshotTile(t: Tile): Tile {
  return {
    id: t.id,
    sampleId: t.sampleId,
    gateId: t.gateId,
    xChannel: t.xChannel,
    yChannel: t.yChannel,
    mode: t.mode,
    title: t.title,
    overlayGateIds: t.overlayGateIds ? [...t.overlayGateIds] : null,
    xRangeMode: t.xRangeMode,
    yRangeMode: t.yRangeMode,
    xRange: t.xRange ? [t.xRange[0], t.xRange[1]] : null,
    yRange: t.yRange ? [t.yRange[0], t.yRange[1]] : null,
    freeX: t.freeX,
    freeY: t.freeY,
    freeW: t.freeW,
    freeH: t.freeH,
  };
}

function snapshot(s: LayoutState): LayoutSnapshot {
  return {
    tiles: s.tiles.map(snapshotTile),
    autoArrange: s.autoArrange,
    tileSize: s.tileSize,
  };
}

/**
 * 有限の数値だけ通す（壊れた保存値で NaN の座標にしない）。
 * ★null / undefined / "" / true を 0 や 1 にしないこと。
 *   `Number(null) === 0` なので「未設定」が「左上に置く」に化ける。
 */
function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export const useLayoutStore = create<LayoutState>()((set, get) => {
  /**
   * 変更前の状態を履歴に積んでから patch を当てる。
   * `label` は統合履歴（store/history.ts）の tooltip に出る日本語1行。
   */
  const commit = (label: string, fn: (s: LayoutState) => Partial<LayoutState>) => {
    set((s) => ({
      past: [...s.past, snapshot(s)].slice(-MAX_HISTORY),
      future: [],
      ...fn(s),
    }));
    // ★set の外で呼ぶ（別ストアの set を zustand の更新中に走らせない）。
    notifyLayoutOp(label);
  };

  return {
    tiles: [],
    tileSize: DEFAULT_TILE_W,
    autoArrange: true,
    selectedId: null,
    past: [],
    future: [],

    setTileSize: (w, opts) => {
      const tileSize = clampTileW(w);
      if (tileSize === get().tileSize) return;   // 同じ値なら履歴を汚さない
      if (opts?.record === false) {
        set({ tileSize });                   // ★自動復元。履歴には積まない
        return;
      }
      commit(`タイルの大きさ ${tileSize}px`, () => ({ tileSize }));
    },

    select: (id) => set({ selectedId: id }),

    addTile: (patch = {}, afterId = null) => {
      const t = emptyTile(patch);
      commit("タイル追加", (s) => {
        const i = afterId ? s.tiles.findIndex((x) => x.id === afterId) : -1;
        const tiles = [...s.tiles];
        if (i >= 0) tiles.splice(i + 1, 0, t);
        else tiles.push(t);
        return { tiles, selectedId: t.id };
      });
      return t.id;
    },

    duplicateTile: (id) => {
      const src = get().tiles.find((t) => t.id === id);
      if (!src) return null;
      const copy: Tile = { ...src, id: newTileId() };
      commit("タイル複製", (s) => {
        const i = s.tiles.findIndex((x) => x.id === id);
        const tiles = [...s.tiles];
        tiles.splice(i < 0 ? tiles.length : i + 1, 0, copy);
        return { tiles, selectedId: copy.id };
      });
      return copy.id;
    },

    removeTile: (id) =>
      commit("タイル削除", (s) => ({
        tiles: s.tiles.filter((t) => t.id !== id),
        selectedId: s.selectedId === id ? null : s.selectedId,
      })),

    updateTile: (id, patch) =>
      commit("タイル変更", (s) => ({
        tiles: s.tiles.map((t) => (t.id === id ? { ...t, ...patch } : t)),
      })),

    setTileRange: (id, r) =>
      set((s) => ({
        tiles: s.tiles.map((t) => {
          if (t.id !== id) return t;
          const next: Tile = { ...t, ...r };
          // レンジを明示したら固定モードにする（ズーム・数値入力の両方）
          if (r.xRange != null && r.xRangeMode === undefined) next.xRangeMode = "fixed";
          if (r.yRange != null && r.yRangeMode === undefined) next.yRangeMode = "fixed";
          return next;
        }),
      })),

    setAutoArrange: (on, frames, opts) => {
      // ★同じ値なら履歴を汚さない（自動復元が「自動整列 ON」の段を作らない）。
      if (on === get().autoArrange) return;
      /** 座標を持っていないタイルにだけ、いまの見た目を焼く。 */
      const bake = (s: LayoutState): Partial<LayoutState> => {
        // 既に自由配置したことがあるタイルはその位置を保つ。
        const tiles = frames
          ? s.tiles.map((t) => {
              if (t.freeX != null && t.freeY != null) return t;
              const f = frames[t.id];
              if (!f) return t;
              return {
                ...t,
                freeX: num(f.x) ?? 0,
                freeY: num(f.y) ?? 0,
                freeW: num(f.w) ?? t.freeW,
                freeH: num(f.h) ?? t.freeH,
              };
            })
          : s.tiles;
        return { autoArrange: on, tiles };
      };
      if (opts?.record === false) {
        set(bake);                           // ★自動復元。履歴には積まない
        return;
      }
      commit(on ? "自動整列 ON" : "自動整列 OFF", bake);
    },

    setTileFrame: (id, frame) =>
      commit("タイルの配置", (s) => ({
        tiles: s.tiles.map((t) =>
          t.id === id
            ? {
                ...t,
                freeX: Math.max(0, num(frame.x) ?? 0),
                freeY: Math.max(0, num(frame.y) ?? 0),
                // ★上限も掛ける。つまみを画面外まで引っぱっても掴み直せる大きさに留める
                freeW: Math.min(MAX_TILE_W, Math.max(MIN_TILE_W, num(frame.w) ?? MIN_TILE_W)),
                freeH: Math.min(MAX_TILE_H, Math.max(MIN_TILE_H, num(frame.h) ?? MIN_TILE_H)),
              }
            : t,
        ),
      })),

    moveTile: (id, toIndex) =>
      commit("タイル移動", (s) => {
        const from = s.tiles.findIndex((t) => t.id === id);
        if (from < 0) return {};
        const tiles = [...s.tiles];
        const [t] = tiles.splice(from, 1);
        const to = Math.max(0, Math.min(tiles.length, toIndex));
        tiles.splice(to, 0, t);
        return { tiles };
      }),

    replaceTiles: (tiles, opts) => {
      if (opts?.record === false) {
        // ★自動生成・自動復元。履歴に積まない（＝⌘Z で消えない）。
        set({ tiles, selectedId: tiles[0]?.id ?? null });
        return;
      }
      commit(`ワークシート再構成（${tiles.length}枚）`, () => ({
        tiles,
        selectedId: tiles[0]?.id ?? null,
      }));
    },

    setAllSamples: (sampleId) =>
      commit("全タイルのサンプル変更", (s) => ({
        tiles: s.tiles.map((t) => ({ ...t, sampleId })),
      })),

    clear: () => commit("ワークシート消去", () => ({ tiles: [], selectedId: null })),

    undo: () =>
      set((s) => {
        const prev = s.past[s.past.length - 1];
        if (!prev) return {};
        return {
          past: s.past.slice(0, -1),
          future: [snapshot(s), ...s.future].slice(0, MAX_HISTORY),
          tiles: prev.tiles,
          tileSize: prev.tileSize ?? s.tileSize,
          autoArrange: prev.autoArrange ?? s.autoArrange,
          selectedId: prev.tiles.some((t) => t.id === s.selectedId)
            ? s.selectedId
            : null,
        };
      }),

    redo: () =>
      set((s) => {
        const next = s.future[0];
        if (!next) return {};
        return {
          past: [...s.past, snapshot(s)].slice(-MAX_HISTORY),
          future: s.future.slice(1),
          tiles: next.tiles,
          tileSize: next.tileSize ?? s.tileSize,
          autoArrange: next.autoArrange ?? s.autoArrange,
          selectedId: next.tiles.some((t) => t.id === s.selectedId)
            ? s.selectedId
            : null,
        };
      }),
  };
});

// ---------------------------------------------------------------------------
// ゲート木からレイアウトを組む（= gating strategy 図の自動生成）
//
// ★組み立ての本体は layout/autoLayout.ts（DOM 非依存・単体テスト付き）。
//   ここは「autoLayout の Tile → ストアの Tile」の写しだけを持つ。
// ---------------------------------------------------------------------------
export const ROOT_LABEL = "全イベント";

/** autoLayout の kind → ストアの PlotMode。 */
function modeOfKind(kind: AutoTile["kind"]): PlotMode {
  return kind === "hist1d" ? "hist" : "density";
}

/** autoLayout のタイル → ストアのタイル。 */
export function fromAutoTile(t: AutoTile, followActive = true): Tile {
  return {
    id: t.id,
    // ★既定では sampleId を持たせない = アクティブサンプルに追従する。
    //   「一括サンプル」で固定したいときだけ実 id を入れる。
    sampleId: followActive ? null : t.sampleId,
    gateId: t.gateId,
    xChannel: t.x,
    yChannel: t.y,
    mode: modeOfKind(t.kind),
    title: t.title,
    overlayGateIds: t.overlays.length ? t.overlays.map((o) => o.gateId) : null,
    // ★自動生成したタイルも既定は固定（サンプルを変えても軸が動かない）
    xRangeMode: "fixed",
    yRangeMode: "fixed",
    xRange: null,
    yRange: null,
    freeX: null,
    freeY: null,
    freeW: null,
    freeH: null,
  };
}

/**
 * ゲート木から gating strategy 図を組む。
 *
 * 1タイル ＝「**親の母集団を描いて、その上に自分のゲートを重ねる**」:
 *   - 全イベントの FSC-A × SSC-A に P1 を重ねる
 *   - P1 母集団の SSC-W × SSC-H に P2 を重ねる
 * 深さ優先なので上流→下流の順に読める。
 */
export function tilesFromGateTree(
  gates: Gate[],
  sample: SampleMeta | null,
  opts: { includeRoot?: boolean; mode?: "strategy" | "leaves" } = {},
): Tile[] {
  const names = (sample?.channels ?? []).map((c) => c.name);
  const fallbackX = names.find((n) => n === "FSC-A") ?? names[0] ?? null;
  const fallbackY = names.find((n) => n === "SSC-A") ?? names[1] ?? null;

  const built = sample
    ? buildGatingStrategy(gates, {
        sampleId: sample.sample_id,
        rootName: ROOT_LABEL,
        includeRoot: opts.includeRoot ?? false,
        mode: opts.mode ?? "strategy",
        rootAxes:
          fallbackX != null ? [fallbackX, fallbackY] : undefined,
      })
    : [];

  const out = built.map((t) => fromAutoTile(t));
  if (!out.length) {
    // ゲートが1つも無い（or サンプル未選択）なら素の1枚を出す
    out.push(
      emptyTile({ gateId: null, xChannel: fallbackX, yChannel: fallbackY }),
    );
  }
  return out;
}

/** タイルの既定タイトル（母集団名）。 */
export function tileTitle(tile: Tile, gates: Gate[]): string {
  if (tile.title) return tile.title;
  if (!tile.gateId) return ROOT_LABEL;
  return gates.find((g) => g.id === tile.gateId)?.name ?? tile.gateId;
}

// ---------------------------------------------------------------------------
// ワークスペース（§6 layouts[]）との相互変換
//
// ★保存形式はバックエンドの LayoutTile（api/models.py）。未知キーは
//   サーバが保持するので、ズーム区間は x_range / y_range で載せる
//   （rect は版面の [x,y,w,h] で意味が違う）。
// ---------------------------------------------------------------------------
const KIND_OF_MODE: Record<PlotMode, string> = {
  density: "density",
  dot: "dot2d",
  contour: "contour2d",
  hist: "hist",
};

function modeOfSpecKind(kind: string | undefined): PlotMode {
  switch (kind) {
    case "hist":
    case "hist1d":
    case "histogram":
      return "hist";
    case "dot2d":
      return "dot";
    case "contour2d":
      return "contour";
    default:
      return "density";
  }
}

export function tileToSpec(t: Tile): LayoutTileSpec {
  return {
    id: t.id,
    kind: KIND_OF_MODE[t.mode],
    sample_id: t.sampleId,
    gate_id: t.gateId,
    x: t.xChannel,
    y: t.yChannel,
    title: t.title,
    overlay_gate_ids: t.overlayGateIds ?? [],
    x_range: t.xRange,
    y_range: t.yRange,
    // ★モードも保存する。バックエンドの LayoutTile は extra="allow" なので
    //   未知キーもワークスペース JSON まで往復する（api/models.py）。
    x_range_mode: t.xRangeMode,
    y_range_mode: t.yRangeMode,
    // ★自由配置の位置。**x / y は既にチャネル名で埋まっている**ので
    //   free_ を付けて別のキーにする（rect は版面の [x,y,w,h] で意味が違う）。
    free_x: t.freeX,
    free_y: t.freeY,
    free_w: t.freeW,
    free_h: t.freeH,
  };
}

/** 保存値 -> RangeMode。未知・欠落は "fixed"（★旧ワークスペースも固定で開く）。 */
function modeOf(v: unknown): RangeMode {
  return v === "auto" ? "auto" : "fixed";
}

function pairOf(v: unknown): [number, number] | null {
  if (!Array.isArray(v) || v.length !== 2) return null;
  const a = Number(v[0]);
  const b = Number(v[1]);
  return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
}

export function specToTile(s: LayoutTileSpec): Tile {
  const mode = modeOfSpecKind(s.kind);
  const ov = Array.isArray(s.overlay_gate_ids) ? s.overlay_gate_ids : [];
  return {
    id: typeof s.id === "string" && s.id ? s.id : newTileId(),
    sampleId: (s.sample_id as string | null | undefined) ?? null,
    gateId: (s.gate_id as string | null | undefined) ?? null,
    xChannel: (s.x as string | null | undefined) ?? null,
    yChannel: mode === "hist" ? null : ((s.y as string | null | undefined) ?? null),
    mode,
    title: (s.title as string | null | undefined) ?? null,
    overlayGateIds: ov.length ? [...ov] : null,
    xRangeMode: modeOf(s.x_range_mode),
    yRangeMode: modeOf(s.y_range_mode),
    xRange: pairOf(s.x_range),
    yRange: pairOf(s.y_range),
    freeX: num(s.free_x),
    freeY: num(s.free_y),
    freeW: num(s.free_w),
    freeH: num(s.free_h),
  };
}

/**
 * 保存値 -> 共有タイル幅（px）。
 *
 * ★後方互換の要。保存の形は3世代ある:
 *   1. `tile_w` がある（このリリース以降）… そのまま使う
 *   2. `cols` しか無い（列数セレクトがあった頃）… **列数から幅を逆算**する。
 *      `avail`（版面の内寸と隙間）が分かるときだけ。分からなければ既定へ。
 *   3. どちらも無い … `null` を返す（呼び出し側が既定のまま開く）
 *   壊れた値（NaN・文字列・0列）は「無かったこと」にする。**開けなくしない**。
 */
export function layoutTileWidth(
  layout: Layout | null | undefined,
  avail?: { width: number; gap: number },
): number | null {
  const raw = layout as { tile_w?: unknown; cols?: unknown } | null | undefined;
  const w = num(raw?.tile_w);
  if (w != null && w > 0) return clampTileW(w);
  const cols = num(raw?.cols);
  if (cols != null && cols >= 1 && avail && avail.width > 0) {
    const n = Math.floor(cols);
    // ★**切り上げてはいけない**。並べるのは `repeat(auto-fill, <幅>px)` なので、
    //   n 枚が1行に収まる条件は `n*幅 + (n-1)*gap <= 版面`。0.5px 上へ丸めると
    //   この式を 1〜2px 超えて **列が1つ減る**（実測: 版面 1180px の cols=3 は
    //   386.67 → 387 で 2列になった。386 なら 3列で開く）。
    return clampTileW(Math.floor((avail.width - avail.gap * (n - 1)) / n));
  }
  return null;
}

/** 保存値 -> 自動整列。★欠けていたら true（従来のレイアウトはグリッド）。 */
export function layoutAutoArrange(layout: Layout | null | undefined): boolean {
  return (layout as { auto_arrange?: unknown } | null | undefined)
    ?.auto_arrange === false
    ? false
    : true;
}

/** 旧形式（plots[]）も新形式（tiles[]）も1枚ずつ取り出す。 */
export function layoutToTiles(layout: Layout | null | undefined): Tile[] {
  if (!layout) return [];
  const raw = Array.isArray(layout.tiles)
    ? layout.tiles
    : Array.isArray(layout.plots)
      ? (layout.plots as unknown as LayoutTileSpec[])
      : [];
  return raw.map(specToTile);
}

/**
 * ストア -> ワークスペースの layouts[] 1件。
 *
 * @param columns 保存する `cols`。★列数はもう一次情報ではないので、
 *   呼び出し側は「**画面で実測した列数**」を渡すこと（見た目と書き出しを
 *   合わせるため／古いフロントで開いたときのため）。
 * @param tileSize 共有タイル幅（px）。これが新しい一次情報。
 */
export function tilesToLayout(
  tiles: Tile[],
  columns: number,
  name: string,
  id?: string | null,
  autoArrange = true,
  tileSize?: number,
): Layout {
  return {
    id: id ?? "",
    name,
    cols: columns,
    tiles: tiles.map(tileToSpec),
    // ★LayoutSpec も extra="allow" なので未知キーとして往復する。
    auto_arrange: autoArrange,
    tile_w: clampTileW(tileSize ?? DEFAULT_TILE_W),
  };
}

// ---------------------------------------------------------------------------
// サーバへの記憶（POST /api/layout/save）と復元（GET /api/layout/list）
//
// ★ここが無いと**ワークシートは1つも保存されない**。ワークスペース JSON の
//   layouts[] は backend/api/workspace.py が **サーバ側の state.layouts** から
//   組むだけで、画面のタイルを見に来ない。つまり /api/layout/save を叩かない限り
//   「ワークスペース保存」は空か古いワークシートを書き、ブラウザを再読込した
//   時点で並べたものが消える。
// ★失敗しても**投げない**。ワークシートの記憶に失敗したせいでゲート・補正・
//   サンプルの保存まで落ちる方が損なので、通知だけ出して先へ通す。
// ---------------------------------------------------------------------------

/** ワークシート名の既定（画面の入力欄の初期値と揃える）。 */
export const DEFAULT_LAYOUT_NAME = "ワークシート1";

/**
 * 直近に読み書きしたサーバ側ワークシートの id。
 * ★これを覚えていないと、保存するたびに `id:""` で POST して
 *   サーバが L1, L2, L3... と**新しいレイアウトを積み増す**（api/plot.py の
 *   _next_layout_id）。次に開くのは最後の1件なので実害は見えにくいが、
 *   ワークスペース JSON に使わないレイアウトが溜まっていく。
 */
let serverLayoutId: string | null = null;
let serverLayoutName = DEFAULT_LAYOUT_NAME;
/** /api/layout/* が生えているか。null=未確認 / false=無い（以後は黙って諦める）。 */
let layoutApiSupported: boolean | null = null;

/** テスト・バックエンド差し替え用（batchSupport と同じ扱い）。 */
export function resetLayoutServerState(): void {
  serverLayoutId = null;
  serverLayoutName = DEFAULT_LAYOUT_NAME;
  layoutApiSupported = null;
}

/** 直近に push / pull したサーバ側ワークシートの目印（画面のメッセージ用）。 */
export function layoutServerRef(): { id: string | null; name: string } {
  return { id: serverLayoutId, name: serverLayoutName };
}

/** 404/405/501 = このバックエンドにその口が無い。 */
function isUnsupported(e: unknown): boolean {
  if (!(e instanceof APIError)) return false;
  return e.kind === "http" && (e.status === 404 || e.status === 405 || e.status === 501);
}

/**
 * 保存する `cols`。★列数はもう一次情報ではない（画面は tile_w と窓幅から
 * 決まる）ので、これは「古いフロントで開いたとき」と「tile_w が読めなかった
 * ときの逆算元」のための目安でしかない。
 *   - 実測値（画面で数えた列数）を渡されたらそれ
 *   - 自由配置なら置いてある枠から読み順で数える（flowOrder と同じ規則）
 *   - 自動整列で実測値も無ければ枚数から丸める（DOM を持たないので数えられない）
 */
function colsFor(tiles: Tile[], autoArrange: boolean, hint?: number): number {
  const clamp = (n: number) => Math.max(1, Math.min(12, Math.round(n)));
  const h = num(hint);
  if (h != null && h >= 1) return clamp(h);
  if (!tiles.length) return 1;
  if (!autoArrange) {
    const frames: Record<string, TileFrame> = {};
    for (const t of tiles) {
      if (t.freeX != null && t.freeY != null) {
        frames[t.id] = {
          x: t.freeX,
          y: t.freeY,
          w: t.freeW ?? DEFAULT_TILE_W,
          h: t.freeH ?? DEFAULT_TILE_W,
        };
      }
    }
    if (Object.keys(frames).length) return clamp(flowOrder(tiles, frames).cols);
  }
  const n = tiles.length;
  return n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
}

export interface PushLayoutOpts {
  /** 画面で実測した列数（LayoutView が数えている値）。省略時は推定する。 */
  cols?: number;
  /** 上書き先の layout id。省略時は直近に読み書きしたものを使う。 */
  id?: string | null;
  /** サーバ側の「いま開いているワークシート」にするか（既定 true）。 */
  activate?: boolean;
}

/** いま画面にあるタイルをサーバ（state.layouts）へ書き戻す。 */
export async function pushLayoutToServer(
  name?: string,
  opts: PushLayoutOpts = {},
): Promise<void> {
  if (layoutApiSupported === false) return;   // 無いと分かっている口は叩かない
  // ★**呼ばれた時点の**ストアを読む（呼び出し側が握ったスナップショットでは
  //   なく、いま画面に出ているタイルを保存する）。
  const s = useLayoutStore.getState();
  const label = (name ?? "").trim() || serverLayoutName || DEFAULT_LAYOUT_NAME;
  if (!s.tiles.length) {
    // ★空を押し上げない。起動直後（ワークシートを組む前）に保存を押しても、
    //   ワークスペースから復元した layouts[] を空で潰さないため。
    serverLayoutName = label;
    return;
  }
  const layout = tilesToLayout(
    s.tiles,
    colsFor(s.tiles, s.autoArrange, opts.cols),
    label,
    opts.id !== undefined ? opts.id : serverLayoutId,
    s.autoArrange,
    s.tileSize,
  );
  try {
    const res = await api.layout.save({
      layout,
      activate: opts.activate !== false,
    });
    layoutApiSupported = true;
    const saved = typeof res?.saved === "string" ? res.saved : null;
    serverLayoutId = saved || (layout.id ? String(layout.id) : serverLayoutId);
    serverLayoutName = label;
  } catch (e) {
    if (isUnsupported(e)) {
      layoutApiSupported = false;            // 古いバックエンド。以後は黙る
      return;
    }
    // ★pushError（赤帯）ではなく warning。ワークスペース保存そのものは
    //   続いて成功するので、「保存できなかった」と誤解させない。
    //   よくある 400 は LAYOUT_INVALID（消したゲートを指すタイルが残っている）。
    const err = e instanceof APIError ? e : null;
    useUIStore
      .getState()
      .push(
        "warning",
        "ワークシートの配置をサーバに記憶できませんでした" +
          "（ワークスペースの他の内容は保存されます）。",
        err ? (err.detail ?? err.userMessage) : String(e),
      );
  }
}

export interface PullLayoutOpts {
  /**
   * 版面の内寸と隙間（px）。★`tile_w` を持たない古い保存を開くときだけ使う
   *   （`cols` からタイル幅を逆算するのに要る）。渡さなければ幅は触らない。
   */
  avail?: { width: number; gap: number };
}

/**
 * サーバの state.layouts から復元してタイルを置き換える（履歴に積まない）。
 * 復元できたら true。
 *
 * ★「履歴に積まない」が要点。画面を開いたときの自動復元はユーザ操作ではない
 *   ので、深さ5の統合履歴を自動処理で潰してはいけないし、⌘Z で復元前の空の
 *   ワークシートに戻ってしまってもいけない。
 */
export async function pullLayoutFromServer(
  opts: PullLayoutOpts = {},
): Promise<boolean> {
  if (layoutApiSupported === false) return false;
  let list: Layout[] = [];
  let active: string | null = null;
  try {
    const res = await api.layout.list();
    layoutApiSupported = true;
    list = Array.isArray(res?.layouts) ? res.layouts : [];
    active = typeof res?.active_layout === "string" ? res.active_layout : null;
  } catch (e) {
    if (isUnsupported(e)) {
      layoutApiSupported = false;
      return false;
    }
    // 未接続でも画面は動く（復元できなかっただけ）。赤帯は出さない。
    return false;
  }
  if (!list.length) return false;
  const pick = list.find((L) => L && String(L.id) === (active ?? "")) ?? list[list.length - 1];
  const tiles = layoutToTiles(pick);
  if (!tiles.length) return false;

  const st = useLayoutStore.getState();
  st.replaceTiles(tiles, { record: false });
  const w = layoutTileWidth(pick, opts.avail);
  if (w != null) st.setTileSize(w, { record: false });
  st.setAutoArrange(layoutAutoArrange(pick), undefined, { record: false });
  serverLayoutId = typeof pick.id === "string" && pick.id ? pick.id : serverLayoutId;
  serverLayoutName = typeof pick.name === "string" && pick.name ? pick.name : serverLayoutName;
  return true;
}

// ---------------------------------------------------------------------------
// 一括取得（★差し替え点はここ1箇所）
// ---------------------------------------------------------------------------
export type TileRequest =
  | { kind: "grid"; req: GridRequest }
  | { kind: "hist"; req: HistogramRequest };

export type TileResult =
  | { ok: true; kind: "grid"; res: GridResponse }
  | { ok: true; kind: "hist"; res: HistogramResponse }
  | { ok: false; error: APIError };

/**
 * バッチ API の有無。初回に1度だけ探る。
 *   "unknown" 未確認 / "yes" 有る / "no" 無い（= /api/plot/grid を並列で叩く）
 */
let batchSupport: "unknown" | "yes" | "no" = "unknown";

/** テスト・再判定用。 */
export function resetBatchSupport(): void {
  batchSupport = "unknown";
}

export function batchSupportState(): string {
  return batchSupport;
}

async function postRaw<T>(
  path: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    const err = e as { name?: string; message?: string };
    if (err?.name === "AbortError") throw new APIError("aborted", path, "aborted");
    throw new APIError("network", path, err?.message ?? String(e));
  }
  if (!res.ok) {
    throw new APIError("http", path, `HTTP ${res.status}`, res.status, null);
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new APIError("parse", path, "invalid JSON");
  }
}

function pickArray(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    const o = payload as Record<string, unknown>;
    for (const k of ["results", "grids", "plots", "items"]) {
      if (Array.isArray(o[k])) return o[k] as unknown[];
    }
  }
  return null;
}

/**
 * バッチ応答の1要素 -> TileResult。
 * サーバは部分失敗を許容するので `{index, ok:false, error:{code,message}}` が
 * 混ざる（backend/api/plot.py grids()）。
 */
function batchItemToResult(v: unknown): TileResult {
  const o = (v ?? {}) as Record<string, unknown>;
  if (o.ok === false) {
    const e = (o.error ?? {}) as { code?: string; message?: string };
    return {
      ok: false,
      error: new APIError(
        "http",
        "/api/plot/grids",
        e.message ?? "バッチ描画に失敗",
        400,
        e.code ? `${e.code}: ${e.message ?? ""}`.trim() : (e.message ?? null),
      ),
    };
  }
  return { ok: true, kind: "grid", res: v as GridResponse };
}

/**
 * N 枚ぶんのプロットデータを取る。
 *
 * ★POST /api/plot/grids（一括）が生えていればそれを使い、無ければ
 *   /api/plot/grid を並列で叩く。呼び出し側はどちらかを気にしない。
 *   バックエンド側が実装されたら、この関数の中だけを見ればよい。
 */
export async function fetchTiles(
  reqs: TileRequest[],
  signal?: AbortSignal,
): Promise<TileResult[]> {
  if (!reqs.length) return [];

  const gridIdx: number[] = [];
  const gridReqs: GridRequest[] = [];
  reqs.forEach((r, i) => {
    if (r.kind === "grid") {
      gridIdx.push(i);
      gridReqs.push(r.req);
    }
  });

  const out: TileResult[] = new Array(reqs.length);

  // --- 2D グリッド ---
  let batched = false;
  if (gridReqs.length > 1 && batchSupport !== "no") {
    try {
      // ★ボディは {items:[GridRequest...]}、返りは {results:[{index, ok, ...}]}
      //   （backend/api/plot.py grids()）。部分失敗は要素ごとに ok:false で来る。
      const payload = await postRaw<unknown>(
        "/api/plot/grids",
        { items: gridReqs },
        signal,
      );
      const arr = pickArray(payload);
      if (arr && arr.length === gridReqs.length) {
        batchSupport = "yes";
        arr.forEach((v, k) => {
          const o = v as { index?: number };
          const slot = typeof o?.index === "number" ? o.index : k;
          out[gridIdx[slot] ?? gridIdx[k]] = batchItemToResult(v);
        });
        batched = true;
      } else {
        batchSupport = "no";
      }
    } catch (e) {
      const err = e instanceof APIError ? e : new APIError("network", "/api/plot/grids", String(e));
      if (err.kind === "aborted") throw err;
      // 404/405/422 = まだ生えていない。それ以外でも1度落ちたら個別に切り替える。
      batchSupport = "no";
    }
  }

  const jobs: Promise<void>[] = [];
  if (!batched) {
    gridIdx.forEach((i, k) => {
      jobs.push(
        api.plot
          .grid(gridReqs[k], { signal })
          .then((res) => {
            out[i] = { ok: true, kind: "grid", res };
          })
          .catch((e: unknown) => {
            out[i] = {
              ok: false,
              error: e instanceof APIError ? e : new APIError("network", "/api/plot/grid", String(e)),
            };
          }),
      );
    });
  }

  // --- 1D ヒストグラム（一括 API の対象外。並列で叩く） ---
  reqs.forEach((r, i) => {
    if (r.kind !== "hist") return;
    jobs.push(
      api.plot
        .histogram(r.req, { signal })
        .then((res) => {
          out[i] = { ok: true, kind: "hist", res };
        })
        .catch((e: unknown) => {
          out[i] = {
            ok: false,
            error: e instanceof APIError ? e : new APIError("network", "/api/plot/histogram", String(e)),
          };
        }),
    );
  });

  await Promise.all(jobs);
  return out;
}
