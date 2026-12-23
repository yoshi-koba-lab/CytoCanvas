/**
 * レイアウト（ワークシート）= 2次元プロットを1ページに並べた gating strategy 図。
 *
 * ★タイルは「どの母集団を描くか」を gate_id で持つ。下流の母集団は
 *   サーバ側で既に計算済みなので、POST /api/plot/grid に gate_id を渡すだけで
 *   その母集団だけのプロットが返る。フロントは並べるだけ。
 * ★ゲート頂点は analysis space なので、タイルごとに表示変換を変えても
 *   ゲートは動かない。
 *
 * undo/redo は {tiles, tileSize, autoArrange} のスナップショット方式。タイル数は
 * せいぜい数十なので構造共有の最適化は要らない。
 *
 * ★文書との出し入れは currentLayout / adoptLayouts の2本だけ（下の方）。
 *   サーバへ送るのは store/persist.ts、開いたときに読むのは store/document.ts。
 */
import { create } from "zustand";
import type { Gate, Layout, SampleMeta } from "../api/types.ts";
import type { RangeMode } from "../lib/ranges.ts";
import { onNewAxis } from "../lib/extras.ts";
import {
  type Tile,
  type TileFrame,
  newTileId,
  emptyTile,
  MIN_TILE_W,
  MIN_TILE_H,
  MAX_TILE_W,
  MAX_TILE_H,
  DEFAULT_TILE_W,
  clampTileW,
  num,
  tilesFromGateTree,
  layoutTileWidth,
  layoutAutoArrange,
  layoutToTiles,
  tilesToLayout,
  colsFor,
} from "../layout/tiles.ts";


export interface LayoutSnapshot {
  tiles: Tile[];
  autoArrange: boolean;
  /** 共有タイル幅（px）。古いスナップショットには無いので任意。 */
  tileSize?: number;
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
  /** 文書の中での id と名前（layouts[]）。 */
  layoutId: string;
  layoutName: string;
  /**
   * 自動で組んだままで、まだ誰も触っていないか。
   * ★あとから .Experiment でゲートを取り込んだとき、触っていなければ
   *   ゲート木から組み直す（触った配置は変えない）。
   */
  autoBuilt: boolean;
  /** 列数しか入っていない古い保存の列数。版面を測れたら幅に直して null に戻す。 */
  colsHint: number | null;
  past: LayoutSnapshot[];
  future: LayoutSnapshot[];

  /** 版面の幅が分かったので、{@link colsHint} をタイル幅に直す。 */
  resolveColsHint: (avail: { width: number; gap: number }) => void;
  /**
   * 共有タイル幅（px）を変える。自動整列 ON で右下のつまみを**離したとき**に
   * 1回だけ呼ぶ（★ドラッグ中は呼ばない。履歴が埋まるしカクつく）。
   */
  setTileSize: (w: number, opts?: RecordOpt) => void;
  select: (id: string | null) => void;
  addTile: (patch?: Partial<Tile>, afterId?: string | null) => string;
  /** 何枚か並べて足す（1回の操作）。1枚目を選び、その id を返す。 */
  addTiles: (patches: readonly Partial<Tile>[], afterId?: string | null) => string | null;
  duplicateTile: (id: string) => string | null;
  removeTile: (id: string) => void;
  updateTile: (id: string, patch: Partial<Tile>, label?: string) => void;
  /** 何枚ものタイルを、1回の操作として変える。変えないタイルは、そのまま返す。 */
  mapTiles: (label: string, fn: (t: Tile) => Tile) => void;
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
   * そのチャネルの軸の範囲を置き直す（軸の変換が変わったとき。store/axes.ts）。
   * ★履歴の中のタイルも直す。直さないと、「戻す」で別の範囲になって返ってくる。
   */
  mapRanges: (
    channel: string,
    fn: (sampleId: string | null, range: [number, number]) => [number, number] | null,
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
    overlayGateIds: t.overlayGateIds ? [...t.overlayGateIds] : null,
    xRangeMode: t.xRangeMode,
    yRangeMode: t.yRangeMode,
    xRange: t.xRange ? [t.xRange[0], t.xRange[1]] : null,
    yRange: t.yRange ? [t.yRange[0], t.yRange[1]] : null,
    extras: t.extras,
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

/** 文書にまだ配置が無いときに使う id と名前。 */
export const DEFAULT_LAYOUT_ID = "L1";
export const DEFAULT_LAYOUT_NAME = "ワークシート1";

/** 何も組んでいない状態。 */
const EMPTY_LAYOUT = {
  tiles: [] as Tile[],
  tileSize: DEFAULT_TILE_W,
  autoArrange: true,
  selectedId: null as string | null,
  layoutId: DEFAULT_LAYOUT_ID,
  layoutName: DEFAULT_LAYOUT_NAME,
  autoBuilt: false,
  colsHint: null as number | null,
  past: [] as LayoutSnapshot[],
  future: [] as LayoutSnapshot[],
};

/** 「戻す」に出す、タイルの何を変えたか。 */
const changeName = (patch: Partial<Tile>): string =>
  patch.mode !== undefined ? "プロットの種類"
    : patch.xChannel !== undefined || patch.yChannel !== undefined ? "軸のチャネル"
      : patch.gateId !== undefined ? "描く集団"
        : patch.sampleId !== undefined ? "描くサンプル" : "タイル変更";

export const useLayoutStore = create<LayoutState>()((set, get) => {
  /**
   * 変更前の状態を履歴に積んでから patch を当てる。
   * `label` は統合履歴（store/history.ts）の tooltip に出る日本語1行。
   */
  const commit = (label: string, fn: (s: LayoutState) => Partial<LayoutState>) => {
    set((s) => ({
      past: [...s.past, snapshot(s)].slice(-MAX_HISTORY),
      future: [],
      autoBuilt: false,
      ...fn(s),
    }));
    // ★set の外で呼ぶ（別ストアの set を zustand の更新中に走らせない）。
    notifyLayoutOp(label);
  };

  return {
    ...EMPTY_LAYOUT,

    resolveColsHint: (avail) => {
      const cols = get().colsHint;
      if (cols == null || !(avail.width > 0)) return;
      const w = layoutTileWidth({ id: "", name: "", cols }, avail);
      set({ colsHint: null, ...(w != null ? { tileSize: w } : {}) });
    },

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

    addTile: (patch = {}, afterId = null) => get().addTiles([patch], afterId)!,

    addTiles: (patches, afterId = null) => {
      const added = patches.map((p) => emptyTile(p));
      const [first] = added;
      if (!first) return null;
      commit("タイル追加", (s) => {
        const i = afterId ? s.tiles.findIndex((x) => x.id === afterId) : -1;
        const tiles = [...s.tiles];
        tiles.splice(i < 0 ? tiles.length : i + 1, 0, ...added);
        return { tiles, selectedId: first.id };
      });
      return first.id;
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

    updateTile: (id, patch, label = changeName(patch)) =>
      commit(label, (s) => ({
        tiles: s.tiles.map((t) => {
          if (t.id !== id) return t;
          const moved = patch.xChannel !== undefined && patch.xChannel !== t.xChannel;
          return { ...t, ...(moved ? { extras: onNewAxis(t.extras) } : {}), ...patch };
        }),
      })),

    mapTiles: (label, fn) => commit(label, (s) => ({ tiles: s.tiles.map(fn) })),

    setTileRange: (id, r) =>
      set((s) => ({
        autoBuilt: false,
        tiles: s.tiles.map((t) => {
          if (t.id !== id) return t;
          const next: Tile = { ...t, ...r };
          // レンジを明示したら固定モードにする（ズーム・数値入力の両方）
          if (r.xRange != null && r.xRangeMode === undefined) next.xRangeMode = "fixed";
          if (r.yRange != null && r.yRangeMode === undefined) next.yRangeMode = "fixed";
          return next;
        }),
      })),

    mapRanges: (channel, fn) =>
      set((s) => {
        const map = (tiles: Tile[]): Tile[] => {
          let hit = false;
          const next = tiles.map((t) => {
            const x = t.xRange && t.xChannel === channel ? fn(t.sampleId, t.xRange) : t.xRange;
            const y = t.yRange && t.yChannel === channel ? fn(t.sampleId, t.yRange) : t.yRange;
            if (x === t.xRange && y === t.yRange) return t;
            hit = true;
            return { ...t, xRange: x, yRange: y };
          });
          return hit ? next : tiles;
        };
        const each = (list: LayoutSnapshot[]) => {
          const next = list.map((p) => {
            const tiles = map(p.tiles);
            return tiles === p.tiles ? p : { ...p, tiles };
          });
          return next.some((p, i) => p !== list[i]) ? next : list;
        };
        return { tiles: map(s.tiles), past: each(s.past), future: each(s.future) };
      }),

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
// 文書との出し入れ
//
// ★送る・受け取るのはここではない（store/persist.ts と store/document.ts）。
//   ここは「ストア ⇔ layouts[] の1件」の写しだけを持つ。
// ---------------------------------------------------------------------------

/** いま画面にあるワークシートを、layouts[] の1件にする（タイル0枚でもよい）。 */
export function currentLayout(): Layout {
  const s = useLayoutStore.getState();
  const out = tilesToLayout(
    s.tiles,
    colsFor(s.tiles, s.autoArrange),
    s.layoutName,
    s.layoutId,
    s.autoArrange,
    s.tileSize,
  );
  if (s.autoBuilt) out.auto_built = true;
  return out;
}

/**
 * 文書の layouts[] から1件を画面に出す（履歴に積まない）。1件も無ければ false。
 *
 * ★タイルが0枚の配置も「出した」に数える。全部消した状態で保存・再読込したのに
 *   勝手にタイルが生えてこないようにするため。
 */
export function adoptLayouts(
  layouts: Layout[] | null | undefined,
  active: string | null | undefined,
): boolean {
  const list = Array.isArray(layouts) ? layouts.filter((L) => !!L) : [];
  if (!list.length) return false;
  const pick = list.find((L) => String(L.id) === (active ?? "")) ?? list[list.length - 1];
  const tiles = layoutToTiles(pick);
  const w = layoutTileWidth(pick);
  const cols = num((pick as { cols?: unknown }).cols);
  useLayoutStore.setState({
    tiles,
    tileSize: w ?? DEFAULT_TILE_W,
    // 古い保存（tile_w が無い）は、版面の幅を測れてから列数を幅に直す
    colsHint: w == null && cols != null && cols >= 1 ? Math.floor(cols) : null,
    autoArrange: layoutAutoArrange(pick),
    selectedId: tiles[0]?.id ?? null,
    autoBuilt: pick.auto_built === true,
    layoutId: typeof pick.id === "string" && pick.id ? pick.id : DEFAULT_LAYOUT_ID,
    layoutName: typeof pick.name === "string" && pick.name ? pick.name : DEFAULT_LAYOUT_NAME,
    past: [],
    future: [],
  });
  return true;
}

/** ゲート木から最初のワークシートを組む（履歴に積まない）。 */
export function buildFirstLayout(gates: Gate[], sample: SampleMeta | null): void {
  useLayoutStore.setState({
    ...EMPTY_LAYOUT,
    tiles: tilesFromGateTree(gates, sample),
    autoBuilt: true,
  });
  const first = useLayoutStore.getState().tiles[0];
  useLayoutStore.setState({ selectedId: first?.id ?? null });
}

/** 何も開いていない状態に戻す（新規）。 */
export function resetLayout(): void {
  useLayoutStore.setState({ ...EMPTY_LAYOUT });
}
