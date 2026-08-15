/**
 * gating strategy 図の自動組み立て（純粋ロジック / DOM 非依存）。
 *
 * ユーザの要望「2次元プロットを1ページにいくつも並べて、Gating して下流を
 * 順々に表示したい」＝ FlowJo のレイアウトに相当する図を、**ゲート木だけから**
 * 組み立てる。ここは計算だけで、描画・fetch は呼び出し側（UI）が持つ。
 *
 * ## 基本の考え方
 * 1タイル ＝「**親の母集団を描いて、その上に自分のゲートを重ねる**」。
 *   - FSC-A × SSC-A に P1 を重ねる（描く母集団 = All Events）
 *   - SSC-W × SSC-H に P2 を重ねる（描く母集団 = P1）
 *   - …と下流へ続く
 * サーバは `POST /api/plot/grid` に `gate_id` を渡すとその母集団だけを返すので、
 * タイルの `gateId` をそのまま `gate_id` に渡せばよい（`null` = All Events）。
 *
 * ## 軸
 * 各ゲートの定義チャネル（`channels`）をそのまま軸に使う。
 *   - 2ch → `dot2d`（x = channels[0], y = channels[1]）
 *   - `range`（区間）と 1ch → `hist1d`（1次元ヒストグラム、y = null）
 *   - `boolean` などチャネルを持たないゲートは自分のタイルを作らない。
 *     ただし**その子孫は辿る**（母集団としては有効なので、子のタイルの
 *     描画母集団になる）。
 *
 * ## 四分割
 * 四分割は「1つのゲート」ではなく、同じ親・同じ軸・同じ分割点を持つ
 * `quadrant: "Q1".."Q4"` の4ゲートとして保持される（§5.3）。
 * したがって**4つまとめて1タイル**にし、overlays に4象限を並べる。
 *
 * ## 枝分かれ
 * 1つの親に複数の子がある場合、既定（`mergeSiblings: true`）では
 * **同じ軸の兄弟は1タイルに重ねる**（FlowJo と同じ見え方）。
 * 軸が違えば別タイルになる。`mergeSiblings: false` で1ゲート1タイルにできる。
 */
import type { Gate, GateType } from "../api/types.ts";

/** ゲート木のノード。ワークスペース JSON / `GET /api/gates` の gates[] と同じ形。 */
export type GateNode = Gate;

/** ルート母集団（ゲートを1つも通っていない全イベント）の既定名。 */
export const ROOT_POPULATION_NAME = "All Events";

/** ルートタイルの軸が決められないときの保険。列インデックスは使わない（罠 P6）。 */
const DEFAULT_ROOT_AXES: [string, string | null] = ["FSC-A", "SSC-A"];

export type TileKind = "dot2d" | "hist1d";

/** タイルの役割。`root` = 素の母集団、`strategy` = 親にゲートを重ねる、`leaf` = 末端母集団。 */
export type TileRole = "root" | "strategy" | "leaf";

/** タイルに重ねて描くゲート1つ分。 */
export interface TileOverlay {
  gateId: string;
  name: string;
  type: GateType;
  /** 四分割のときだけ "Q1".."Q4"。それ以外は null。 */
  quadrant: "Q1" | "Q2" | "Q3" | "Q4" | null;
  color: string | null;
  /** 頂点などの描画に必要な情報がそのまま入っている（引き直し不要）。 */
  gate: GateNode;
}

/** 1ページに並べるプロット1枚分。 */
export interface Tile {
  /** サンプルとゲート木が同じなら安定。React の key に使える。 */
  id: string;
  sampleId: string;
  kind: TileKind;
  role: TileRole;
  /** ★描画する母集団。`POST /api/plot/grid` の `gate_id` にそのまま渡す。null = All Events。 */
  gateId: string | null;
  /** 描画する母集団の名前。 */
  populationName: string;
  /** x 軸チャネル（$PnN）。 */
  x: string;
  /** y 軸チャネル。`hist1d` では null。 */
  y: string | null;
  /** この母集団の上に重ねるゲート。root / leaf タイルでは空。 */
  overlays: TileOverlay[];
  /** 「母集団名 (親名の中)」。 */
  title: string;
  /** ルート母集団を 0 とした深さ。strategy タイルは overlay の深さ。 */
  depth: number;
  /** 並び順（0 始まり）。 */
  index: number;
  /** ルートから描画母集団までの名前の経路（leaf タイルは自分自身まで）。 */
  path: string[];
  /** 図に矢印を引くための上流タイル。無ければ null。 */
  parentTileId: string | null;
}

export interface BuildGatingStrategyOptions {
  sampleId: string;
  /** "depth"（既定, 親→子の深さ優先） / "breadth"（段ごと）。 */
  order?: "depth" | "breadth";
  /** ルート母集団そのもののタイルを先頭に足す。 */
  includeRoot?: boolean;
  /** "strategy"（既定, 上流から順に）/ "leaves"（末端母集団だけを並べる）。 */
  mode?: "strategy" | "leaves";
  /** ルート母集団の表示名。既定 "All Events"。 */
  rootName?: string;
  /** ルートタイル・軸不明の末端で使う軸。既定は先頭ゲートの軸 → FSC-A × SSC-A。 */
  rootAxes?: [string, string | null];
  /** 同じ親・同じ軸の兄弟を1タイルに重ねる（既定 true）。false でも四分割はまとめる。 */
  mergeSiblings?: boolean;
  /** `applies_to` がこのサンプルを含まないゲート（とその子孫）を除く（既定 true）。 */
  applySampleFilter?: boolean;
}

// ---------------------------------------------------------------------------
// 小道具
// ---------------------------------------------------------------------------

/** 「母集団名 (親名の中)」。親が無ければ母集団名だけ。 */
export function formatTileTitle(subject: string, context: string | null): string {
  return context ? `${subject} (${context} の中)` : subject;
}

function axesOf(g: GateNode): { kind: TileKind; x: string; y: string | null } | null {
  const ch = (g.channels ?? []).filter(
    (c): c is string => typeof c === "string" && c.length > 0,
  );
  if (!ch.length) return null;
  // 区間ゲートは常に1次元ヒストグラム
  if (g.type === "range" || ch.length === 1) return { kind: "hist1d", x: ch[0], y: null };
  return { kind: "dot2d", x: ch[0], y: ch[1] };
}

function appliesToSample(g: GateNode, sampleId: string): boolean {
  const a = g.applies_to;
  if (a == null || a === "all") return true;
  if (Array.isArray(a)) return a.includes(sampleId);
  return true;
}

function toOverlay(g: GateNode): TileOverlay {
  return {
    gateId: g.id,
    name: g.name ?? g.id,
    type: g.type,
    quadrant: g.quadrant ?? null,
    color: g.color ?? null,
    gate: g,
  };
}

interface Group {
  kind: TileKind;
  x: string;
  y: string | null;
  gates: GateNode[];
}

function groupKey(g: GateNode, ax: { kind: TileKind; x: string; y: string | null },
                  merge: boolean): string {
  if (merge) return `${ax.kind}|${ax.x}|${ax.y ?? ""}`;
  // ★四分割は「1つのゲートの4象限」なので merge を切っても必ずまとめる
  if (g.type === "quadrant") {
    return `quad|${ax.x}|${ax.y ?? ""}|${g.xsplit ?? ""}|${g.ysplit ?? ""}`;
  }
  return `id|${g.id}`;
}

/**
 * ゲート木を整える。
 *  - id 重複は最初の1つを採る
 *  - `applies_to` が別サンプル限定のゲートは子孫ごと落とす
 *  - 親 id が木に存在しないゲート（取りこぼし）はルート直下に付け替える
 *  - 循環（a→b→a）は輪を閉じている辺を1本切ってルート直下に上げる（無限ループ防止）
 */
function normalize(
  gates: GateNode[],
  sampleId: string,
  applySampleFilter: boolean,
): { nodes: GateNode[]; parentOf: Map<string, string | null>; children: Map<string, GateNode[]> } {
  const byId = new Map<string, GateNode>();
  for (const g of gates) {
    if (!g || typeof g.id !== "string" || !g.id) continue;
    if (!byId.has(g.id)) byId.set(g.id, g);
  }

  // 1) applies_to で落とす（親が落ちたら子孫も落とす）
  const dropped = new Set<string>();
  if (applySampleFilter) {
    for (const g of byId.values()) if (!appliesToSample(g, sampleId)) dropped.add(g.id);
    let changed = true;
    while (changed) {
      changed = false;
      for (const g of byId.values()) {
        const p = g.parent ?? null;
        if (p && byId.has(p) && dropped.has(p) && !dropped.has(g.id)) {
          dropped.add(g.id);
          changed = true;
        }
      }
    }
  }

  const nodes = [...byId.values()].filter((g) => !dropped.has(g.id));
  const alive = new Set(nodes.map((g) => g.id));

  // 2) 親を解決。木に無い親はルート扱い。
  const parentOf = new Map<string, string | null>();
  for (const g of nodes) {
    const p = g.parent ?? null;
    parentOf.set(g.id, p && alive.has(p) ? p : null);
  }

  // 3) 循環を断つ（ルートに到達できないものはルート直下へ上げる）
  for (const g of nodes) {
    const seen = new Set<string>([g.id]);
    let cur = parentOf.get(g.id) ?? null;
    let looped = false;
    while (cur) {
      if (seen.has(cur)) {
        looped = true;
        break;
      }
      seen.add(cur);
      cur = parentOf.get(cur) ?? null;
    }
    if (looped) parentOf.set(g.id, null);
  }

  const children = new Map<string, GateNode[]>();
  for (const g of nodes) {
    const key = parentOf.get(g.id) ?? "";
    const list = children.get(key);
    if (list) list.push(g);
    else children.set(key, [g]);
  }
  return { nodes, parentOf, children };
}

// ---------------------------------------------------------------------------
// 本体
// ---------------------------------------------------------------------------

/**
 * ゲート木から gating strategy 図（タイル列）を組み立てる。
 *
 * @example
 * // All Events → P1(FSC-A×SSC-A) → P2(SSC-W×SSC-H)
 * buildGatingStrategy(gates, { sampleId: "Tube_001" })
 * // => [ {gateId:null, overlays:[P1], x:"FSC-A", y:"SSC-A", title:"P1 (All Events の中)"},
 * //      {gateId:"p1",  overlays:[P2], x:"SSC-W", y:"SSC-H", title:"P2 (P1 の中)"} ]
 */
export function buildGatingStrategy(
  gates: GateNode[],
  opts: BuildGatingStrategyOptions,
): Tile[] {
  const sampleId = opts.sampleId;
  const order = opts.order ?? "depth";
  const mode = opts.mode ?? "strategy";
  const rootName = opts.rootName ?? ROOT_POPULATION_NAME;
  const merge = opts.mergeSiblings ?? true;
  const applySampleFilter = opts.applySampleFilter ?? true;

  const { nodes, parentOf, children } = normalize(
    Array.isArray(gates) ? gates : [],
    sampleId,
    applySampleFilter,
  );
  const byId = new Map(nodes.map((g) => [g.id, g]));
  const childrenOf = (id: string | null): GateNode[] => children.get(id ?? "") ?? [];

  const tid = (suffix: string) => `tile:${sampleId}:${suffix}`;

  // ---- ルートタイルの軸（最初の plottable なルート直下ゲートに合わせる）----
  const rootAxes: { kind: TileKind; x: string; y: string | null } = (() => {
    if (opts.rootAxes) {
      const [x, y] = opts.rootAxes;
      return { kind: y ? "dot2d" : "hist1d", x, y: y ?? null };
    }
    for (const g of childrenOf(null)) {
      const ax = axesOf(g);
      if (ax) return ax;
    }
    const [x, y] = DEFAULT_ROOT_AXES;
    return { kind: "dot2d", x, y };
  })();

  const tiles: Tile[] = [];

  if (opts.includeRoot) {
    tiles.push({
      id: tid("root"),
      sampleId,
      kind: rootAxes.kind,
      role: "root",
      gateId: null,
      populationName: rootName,
      x: rootAxes.x,
      y: rootAxes.y,
      overlays: [],
      title: formatTileTitle(rootName, null),
      depth: 0,
      index: 0,
      path: [rootName],
      parentTileId: null,
    });
  }

  if (mode === "leaves") {
    collectLeafTiles({
      sampleId, rootName, tid, byId, parentOf, childrenOf, rootAxes, tiles,
    });
  } else {
    walkStrategy({
      sampleId, rootName, tid, childrenOf, merge, tiles,
      popId: null, popName: rootName, popDepth: 0, path: [rootName],
    });
  }

  // ---- 並び替え（breadth は段ごと。DFS の左右順は保つ）----
  const body = tiles.filter((t) => t.role !== "root");
  const head = tiles.filter((t) => t.role === "root");
  const ordered =
    order === "breadth"
      ? [...head, ...body.map((t, i) => ({ t, i }))
          .sort((a, b) => a.t.depth - b.t.depth || a.i - b.i)
          .map((e) => e.t)]
      : [...head, ...body];

  // ---- index / parentTileId を確定 ----
  const tileOfGate = new Map<string, string>();
  for (const t of ordered) for (const o of t.overlays) tileOfGate.set(o.gateId, t.id);
  const rootTileId = head.length ? head[0].id : null;

  return ordered.map((t, i) => ({
    ...t,
    index: i,
    parentTileId: t.gateId ? (tileOfGate.get(t.gateId) ?? rootTileId) : (t.role === "root" ? null : rootTileId),
  }));
}

interface WalkArgs {
  sampleId: string;
  rootName: string;
  tid: (s: string) => string;
  childrenOf: (id: string | null) => GateNode[];
  merge: boolean;
  tiles: Tile[];
  popId: string | null;
  popName: string;
  popDepth: number;
  path: string[];
}

/** 深さ優先。親のタイルを出してから、その子の部分木へ潜る。 */
function walkStrategy(a: WalkArgs): void {
  const kids = a.childrenOf(a.popId);
  const groups: Group[] = [];
  const byKey = new Map<string, Group>();
  const unplottable: GateNode[] = [];

  for (const g of kids) {
    const ax = axesOf(g);
    if (!ax) {
      unplottable.push(g); // boolean など。タイルは作らないが子孫は辿る
      continue;
    }
    const key = groupKey(g, ax, a.merge);
    const existing = byKey.get(key);
    if (existing) existing.gates.push(g);
    else {
      const grp: Group = { kind: ax.kind, x: ax.x, y: ax.y, gates: [g] };
      byKey.set(key, grp);
      groups.push(grp);
    }
  }

  for (const grp of groups) {
    const overlays = grp.gates.map(toOverlay);
    const subject = overlays.map((o) => o.name).join("・");
    a.tiles.push({
      id: a.tid(grp.gates[0].id),
      sampleId: a.sampleId,
      kind: grp.kind,
      role: "strategy",
      gateId: a.popId,
      populationName: a.popName,
      x: grp.x,
      y: grp.y,
      overlays,
      title: formatTileTitle(subject, a.popName),
      depth: a.popDepth + 1,
      index: 0,
      path: [...a.path],
      parentTileId: null,
    });
    for (const g of grp.gates) {
      walkStrategy({
        ...a,
        popId: g.id,
        popName: g.name ?? g.id,
        popDepth: a.popDepth + 1,
        path: [...a.path, g.name ?? g.id],
      });
    }
  }

  for (const g of unplottable) {
    walkStrategy({
      ...a,
      popId: g.id,
      popName: g.name ?? g.id,
      popDepth: a.popDepth + 1,
      path: [...a.path, g.name ?? g.id],
    });
  }
}

interface LeafArgs {
  sampleId: string;
  rootName: string;
  tid: (s: string) => string;
  byId: Map<string, GateNode>;
  parentOf: Map<string, string | null>;
  childrenOf: (id: string | null) => GateNode[];
  rootAxes: { kind: TileKind; x: string; y: string | null };
  tiles: Tile[];
}

/** 末端母集団だけを深さ優先で拾う。軸は自分（無ければ直近の祖先）の定義チャネル。 */
function collectLeafTiles(a: LeafArgs): void {
  const walk = (popId: string | null, depth: number, path: string[]): void => {
    const kids = a.childrenOf(popId);
    if (!kids.length && popId) {
      const g = a.byId.get(popId);
      if (!g) return;
      let ax = axesOf(g);
      let cur = a.parentOf.get(g.id) ?? null;
      while (!ax && cur) {
        const up = a.byId.get(cur);
        if (!up) break;
        ax = axesOf(up);
        cur = a.parentOf.get(up.id) ?? null;
      }
      const axis = ax ?? a.rootAxes;
      const parentGate = a.parentOf.get(g.id) ?? null;
      const parentName = parentGate
        ? (a.byId.get(parentGate)?.name ?? parentGate)
        : a.rootName;
      a.tiles.push({
        id: a.tid(`leaf:${g.id}`),
        sampleId: a.sampleId,
        kind: axis.kind,
        role: "leaf",
        gateId: g.id,
        populationName: g.name ?? g.id,
        x: axis.x,
        y: axis.y,
        overlays: [],
        title: formatTileTitle(g.name ?? g.id, parentName),
        depth,
        index: 0,
        path,
        parentTileId: null,
      });
      return;
    }
    for (const k of kids) {
      walk(k.id, depth + 1, [...path, k.name ?? k.id]);
    }
  };
  walk(null, 0, [a.rootName]);
}

// ---------------------------------------------------------------------------
// ★かつてここに buildLeafLayout / arrangeTiles / toGridRequest /
//   toHistogramRequest（+ ArrangedTile / TileRequestOptions）があったが、
//   呼んでいたのは自分のテストだけだった。実物のリクエスト組み立てと整列は
//   store/layout.ts と components/LayoutView.tsx が別に持っている（そちらが
//   ズーム区間・サンプル追従・自由配置まで見る）ので、この写しは
//   「更新されない2つ目の実装」でしかなかった。削除。
//   末端だけを並べる mode:"leaves" 本体は store/layout.ts の
//   tilesFromGateTree(opts.mode) から届くので残してある。
// ---------------------------------------------------------------------------
