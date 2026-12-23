/**
 * ワークシートのタイル1枚が持つもの、置き方、ファイルの形（layouts[]）との行き来。
 * ★保存の形はバックエンドの LayoutTile（api/models.py）。知らないキーはサーバが保つ。
 */
import type { Gate, Layout, LayoutTileSpec, SampleMeta } from "../api/types.ts";
import type { PlotMode } from "../store/display.ts";
import type { RangeMode } from "../lib/ranges.ts";
import { buildGatingStrategy } from "./autoLayout.ts";
import { NO_EXTRAS, extrasFromSpec, extrasToSpec } from "../lib/extras.ts";
import type { PlotExtras } from "../lib/extras.ts";
import { ROOT_LABEL } from "../lib/gates.ts";
import { plotAxesOf } from "../lib/channels.ts";
import type { Tile as AutoTile } from "./autoLayout.ts";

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
  /**
   * ★このタイルに重ねて描くゲート（枠だけ。母集団は gateId のまま）。
   * null なら「gateId の直下の子ゲートを自動で描く」。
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
   *   fallbackDisplayRange（= 全範囲）に落ちる（lib/ranges.ts の
   *   resolveDisplayRange）。自動かどうかを決めるのは xRangeMode だけ。
   */
  xRange: [number, number] | null;
  yRange: [number, number] | null;
  /** 重ねるものと、点の色。 */
  extras: PlotExtras;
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
    overlayGateIds: null,
    // ★既定は固定。新しいタイルもサンプルで軸が動かない
    xRangeMode: "fixed",
    yRangeMode: "fixed",
    xRange: null,
    yRange: null,
    extras: NO_EXTRAS,
    // ★自由配置の座標は「まだ置いていない」= null。自動整列 OFF にした
    //   ときに、見えている位置をそのまま入れる。
    freeX: null,
    freeY: null,
    freeW: null,
    freeH: null,
    ...patch,
  };
}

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

/**
 * 有限の数値だけ通す（壊れた保存値で NaN の座標にしない）。
 * ★null / undefined / "" / true を 0 や 1 にしないこと。
 *   `Number(null) === 0` なので「未設定」が「左上に置く」に化ける。
 */
export function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// ゲート木からレイアウトを組む（= gating strategy 図の自動生成）
//
// ★組み立ての本体は layout/autoLayout.ts（DOM 非依存・単体テスト付き）。
//   ここは「autoLayout の Tile → ストアの Tile」の写しだけを持つ。
// ---------------------------------------------------------------------------
/** autoLayout の kind → ストアの PlotMode。 */
function modeOfKind(kind: AutoTile["kind"]): PlotMode {
  return kind === "hist1d" ? "hist" : "density";
}

/** autoLayout のタイル → ストアのタイル。 */
function fromAutoTile(t: AutoTile, followActive = true): Tile {
  return {
    id: t.id,
    // ★既定では sampleId を持たせない = アクティブサンプルに追従する。
    //   「一括サンプル」で固定したいときだけ実 id を入れる。
    sampleId: followActive ? null : t.sampleId,
    gateId: t.gateId,
    xChannel: t.x,
    yChannel: t.y,
    mode: modeOfKind(t.kind),
    overlayGateIds: t.overlays.length ? t.overlays.map((o) => o.gateId) : null,
    // ★自動生成したタイルも既定は固定（サンプルを変えても軸が動かない）
    xRangeMode: "fixed",
    yRangeMode: "fixed",
    xRange: null,
    yRange: null,
    extras: NO_EXTRAS,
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
 *   - 全イベントの 前方散乱 × 側方散乱 に P1 を重ねる
 *   - P1 母集団の SSC-W × SSC-H に P2 を重ねる
 * 深さ優先なので上流→下流の順に読める。
 */
export function tilesFromGateTree(
  gates: Gate[],
  sample: SampleMeta | null,
  opts: { includeRoot?: boolean; mode?: "strategy" | "leaves" } = {},
): Tile[] {
  const [fallbackX, fallbackY] = plotAxesOf(sample);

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

// ---------------------------------------------------------------------------
// ワークスペース（layouts[]）との相互変換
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
  plate: "plate",
  heat: "heat",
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
    case "plate":
    case "heat":
      return kind;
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
    overlay_gate_ids: t.overlayGateIds ?? [],
    x_range: t.xRange,
    y_range: t.yRange,
    // ★モードも保存する。バックエンドの LayoutTile は extra="allow" なので
    //   未知キーもワークスペース JSON まで往復する（api/models.py）。
    x_range_mode: t.xRangeMode,
    y_range_mode: t.yRangeMode,
    ...extrasToSpec(t.extras),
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
    overlayGateIds: ov.length ? [...ov] : null,
    xRangeMode: modeOf(s.x_range_mode),
    yRangeMode: modeOf(s.y_range_mode),
    xRange: pairOf(s.x_range),
    yRange: pairOf(s.y_range),
    extras: extrasFromSpec(s),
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

/**
 * 保存する `cols`。★列数は一次情報ではない（画面は tile_w と窓幅から決まる）。
 * 窓の大きさを変えただけで中身が変わったことにならないよう、画面の実測値は
 * 使わず、枚数と自由配置の枠だけから決める。
 */
export function colsFor(tiles: Tile[], autoArrange: boolean): number {
  const clamp = (n: number) => Math.max(1, Math.min(12, Math.round(n)));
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
