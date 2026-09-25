/**
 * ゲートの SVG 重ね描き + 作図・頂点ドラッグ編集（§3.1 / §4.5）。
 *
 * ★座標系（§3.1）:
 *   頂点は **analysis space**（補正済み・表示変換前のリニアチャネル値）でのみ保持する。
 *   描画は毎フレーム analysis -> display -> 画素 と写す。画素で保持すると
 *   W や cofactor を変えた瞬間にゲートがずれる（罠 T12）。
 *   マウス入力は 画素 -> display -> analysis の逆変換を通してから保存する。
 *
 * ★非線形軸では analysis space の直線は画面上で曲がる。
 *   サーバの polygon_mask は analysis space で ray casting するので、
 *   辺を分割して写した「本当の境界」を描く（見た目 = 実際に数える領域）。
 *
 * ★多角形は「画面上で直線」になるように引く（§4.5）。
 *   引いた瞬間に **画面上の直線に沿って点を取り**、その各点を analysis space に
 *   写して頂点として保存する。こうすると
 *     - 画面では直線に見える（逸脱は STRAIGHT_FLAT_PX 以下）
 *     - サーバの内外判定（analysis space の折れ線）とも一致する
 *   の両方が同時に成り立つ。ユーザがクリックした点（＝角）の添字は
 *   `corners` に持ち、**ハンドルは角にだけ**出す。角を動かしたら
 *   その場の変換で辺を引き直す。
 *   `corners` が無い多角形（旧データ・`.Experiment` 取込）は
 *   **今までどおり** 全頂点にハンドルを出し、辺は曲がったまま描く。
 *
 * ★イベントの取り回し:
 *   PlotView はこの層の**後ろ**にズーム用の透明 rect を敷いており、SVG の
 *   ヒットテストは描画順（後が上）なのでこの層は直接クリックを受け取れない。
 *   そこで描画物はすべて pointer-events:none にし、window の **capture** で
 *   mousedown / dblclick / contextmenu を拾う。ゲート操作のときだけ
 *   stopPropagation して React のズームハンドラに渡さない。
 *   ツールパレットは .plot-area への portal（SVG より後ろの DOM = 上に載る）。
 *
 * ★ドラッグ中はサーバに投げない（§3 データフロー）。SVG だけを動かし、
 *   確定（mouseup）で PUT /api/gates → 再計算する。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import api from "../api/client.ts";
import type { DisplaySpec, Gate } from "../api/types.ts";
import { beginDrag } from "../lib/drag.ts";
import type { DragSession } from "../lib/drag.ts";
import { buildAxisTransform } from "../render/axis.ts";
import type { AxisSpec, AxisTransform } from "../render/axis.ts";
import { backgroundCss, backgroundInk } from "../render/colormap.ts";
import Icon from "./Icon.tsx";
import type { IconName } from "./Icon.tsx";
import { useCompDragMode, useCompStore } from "../store/comp.ts";
import { useDisplayStore } from "../store/display.ts";
import type { PlotMode } from "../store/display.ts";
import { deleteCascadeOf, useGateStore } from "../store/gates.ts";
import { channelTarget } from "../store/labels.ts";
import { useSessionStore } from "../store/session.ts";
import { useUIStore } from "../store/ui.ts";

// ---------------------------------------------------------------------------
// 定数
// ---------------------------------------------------------------------------
/**
 * ハンドルの半径（px）。
 * ★当たり判定 {@link HIT_PX} より **小さく** 描く。見た目より広く掴めるのは
 *   親切だが、逆（描いてあるのに掴めない）は嘘になるため。
 */
const HANDLE_R = 5;
const MID_R = 3.4;
/** ハンドルの下敷き（縁色の面）を外側へ出す量（px）。 */
const PLATE_PAD = 1.6;
/** 画素でのヒット判定の許容。 */
const HIT_PX = 7;
/**
 * analysis space の辺を画面に写すときの平坦判定（px）。
 * 弦からの逸脱がこれ以下なら折らない（＝リニア軸では 1 本の線分のまま）。
 * 固定分割（旧 EDGE_STEPS=14）より、曲がる所は細かく・曲がらない所は粗くなる。
 */
const RENDER_FLAT_PX = 0.3;
/** 辺の再帰分割の深さ上限（最大 2^n 分割）。 */
const RENDER_MAX_DEPTH = 6;
/**
 * 多角形を「画面上の直線」に落とすときの許容逸脱（px）。
 * 保存された頂点を結んだ **実際に数える境界** が、引いた直線から
 * これ以上離れないところまで補間点を足す。線幅（1.5〜2.2px）より十分小さい。
 */
const STRAIGHT_FLAT_PX = 0.5;
/** 直線化の再帰分割の深さ上限（1辺あたり最大 2^n 点）。 */
const STRAIGHT_MAX_DEPTH = 6;
/** 直線化で作る頂点数の上限。超えたら許容を緩めて取り直す（保存・判定を重くしない）。 */
const STRAIGHT_MAX_PTS = 320;
/** 平坦判定のプローブ位置（中点だけだと偶然一致して見逃すことがある）。 */
const PROBE_T = [0.25, 0.5, 0.75] as const;
/** 点を間引くときのプローブ位置（一気に飛ばすので細かく見る）。 */
const MERGE_PROBE_T = [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875] as const;
/** 楕円の輪郭サンプル数。 */
const ELLIPSE_STEPS = 96;

export const GATE_COLORS = [
  "#1f4e79",
  "#b3462f",
  "#1e7a3c",
  "#7b4fa0",
  "#b26a00",
  "#00838f",
  "#a3195b",
  "#4e5b6e",
];

/**
 * 輪郭・ラベル・ハンドルの下に敷く「縁」の実色。
 *
 * ★プロットの**描画背景**は白/黒のユーザー設定（store/display の
 *   plot.background。種別を問わず効く ―― PlotView の `darkPlot` と
 *   同じ条件にしてある）。UI のテーマとは別物。
 * ★{@link GATE_COLORS} は全て濃い中間色なので
 *     白背景 … 芯（ゲート色）がそのまま読める。縁は密なデータから線を浮かせる役。
 *     黒背景 … 芯は沈む。**縁が線の本体として読める**。
 *   どちらでも縁は「明るい側」なので、白背景では背景色そのもの、
 *   黒背景では「背景に載せる線の色」を使う。
 * ★実色をここに書かず render/colormap.ts から取るのは、背景の選択肢が
 *   増えたときに追える場所を1つに保つため（生の #fff を撒かない）。
 */
export function gateCasing(darkPlot: boolean): string {
  return darkPlot ? backgroundInk("dark") : backgroundCss("light");
}

// ---------------------------------------------------------------------------
// 作図ツールの共有状態（GateTree からも使う）
// ---------------------------------------------------------------------------
export type GateTool =
  | "select"
  | "rect"
  | "polygon"
  | "ellipse"
  | "quadrant"
  | "interval";

export const TOOL_LABELS: Record<GateTool, string> = {
  select: "選択",
  rect: "長方形",
  polygon: "多角形",
  ellipse: "楕円",
  quadrant: "四分割",
  interval: "区間",
};

export const TOOL_HINTS: Record<GateTool, string> = {
  select:
    "ゲートの輪郭をクリックで選択。選択中は内側ドラッグで移動、□ハンドルで頂点編集、Delete で削除。",
  rect: "ドラッグで長方形ゲート。Esc で中止。",
  polygon:
    "クリックで頂点を追加。ダブルクリック / 右クリック / Enter で確定、Esc で中止。",
  ellipse: "ドラッグした範囲に内接する楕円ゲート。Esc で中止。",
  quadrant: "クリックした位置で十字に4分割（Q1〜Q4 の4ゲートを作る）。",
  interval: "横方向にドラッグで X 軸の区間ゲート（1次元）。",
};

/** キーボードショートカット（入力欄にフォーカスが無いときだけ効く）。 */
const TOOL_KEYS: Record<string, GateTool> = {
  v: "select",
  r: "rect",
  p: "polygon",
  e: "ellipse",
  q: "quadrant",
  i: "interval",
};

/** ツール名 → ショートカットキー（tooltip に出す）。TOOL_KEYS の逆引き。 */
const TOOL_KEY_OF: Partial<Record<GateTool, string>> = Object.fromEntries(
  Object.entries(TOOL_KEYS).map(([k, t]) => [t, k.toUpperCase()]),
);

/**
 * ツールの図形。
 * ★自前で SVG を描かず Icon.tsx に寄せる（16×16 グリッド・線幅 1.5・
 *   端は丸め）。1つでも自作を混ぜると、線の太さと角の丸めが揃わずに
 *   その1つだけ浮く。
 * ★GateTree も同じツール列を持っているので export する。2箇所で別の絵を
 *   選ぶと「同じ道具なのに違うアイコン」になる。
 */
export const TOOL_ICON: Record<GateTool, IconName> = {
  select: "pointer",
  rect: "rect",
  polygon: "polygon",
  ellipse: "ellipse",
  quadrant: "quadrant",
  interval: "range",
};

interface GateEditState {
  tool: GateTool;
  /** 表示中の母集団の直下以外のゲートも描くか。 */
  showAll: boolean;
  showLabels: boolean;
  setTool: (t: GateTool) => void;
  setShowAll: (v: boolean) => void;
  setShowLabels: (v: boolean) => void;
}

export const useGateEditStore = create<GateEditState>()((set) => ({
  tool: "select",
  showAll: false,
  showLabels: true,
  setTool: (tool) => set({ tool }),
  setShowAll: (showAll) => set({ showAll }),
  setShowLabels: (showLabels) => set({ showLabels }),
}));

// ---------------------------------------------------------------------------
// ゲート木のヘルパ（GateTree と共用）
// ---------------------------------------------------------------------------
export function descendantsOf(gates: Gate[], id: string): Set<string> {
  const dead = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const g of gates) {
      if (g.id === id || dead.has(g.id)) continue;
      const p = g.parent ?? null;
      if (p === id || (p && dead.has(p))) {
        dead.add(g.id);
        changed = true;
      }
    }
  }
  return dead;
}

export function nextGateId(gates: Gate[], extra: Set<string> = new Set()): string {
  const used = new Set(gates.map((g) => g.id));
  let i = 1;
  while (used.has(`g${i}`) || extra.has(`g${i}`)) i += 1;
  return `g${i}`;
}

export function nextGateName(
  gates: Gate[],
  prefix = "P",
  extra: Set<string> = new Set(),
): string {
  const used = new Set(gates.map((g) => g.name));
  let i = 1;
  while (used.has(`${prefix}${i}`) || extra.has(`${prefix}${i}`)) i += 1;
  return `${prefix}${i}`;
}

export function gateColorOf(gate: Gate, gates: Gate[]): string {
  if (gate.color) return gate.color;
  const i = gates.findIndex((g) => g.id === gate.id);
  return GATE_COLORS[(i < 0 ? 0 : i) % GATE_COLORS.length];
}

/** 全サンプルのゲート件数を取り直す（%parent / %total の分母が変わるため）。 */
export async function refreshGateCounts(): Promise<void> {
  const sampleIds = useSessionStore.getState().samples.map((s) => s.sample_id);
  const compKey = useCompStore.getState().compKey;
  countsKey = `${sampleIds.join(",")}|${useCompStore.getState().compKey ?? ""}|${useGateStore
    .getState()
    .gates.map((g) => g.id)
    .join(",")}`;
  await useGateStore.getState().recompute(sampleIds, compKey);
}

/**
 * 同じ状態で二重に再計算しないためのガード（StrictMode の二重実行対策も兼ねる）。
 * モジュールレベルに置くのは、GateLayer / GateTree のどちらから呼ばれても
 * 同じ鍵で判定するため。
 */
let countsKey = "";

/** 状態が変わっていれば件数を取り直す。 */
export function refreshGateCountsIfStale(): void {
  const sampleIds = useSessionStore.getState().samples.map((s) => s.sample_id);
  const gs = useGateStore.getState().gates;
  if (!sampleIds.length || !gs.length) return;
  const key = `${sampleIds.join(",")}|${useCompStore.getState().compKey ?? ""}|${gs
    .map((g) => g.id)
    .join(",")}`;
  if (key === countsKey) return;
  void refreshGateCounts();
}

/** 新規ゲートを作る。comp_key は「引いた時点」の値を刻む（§3.1）。 */
export async function createGate(gate: Gate): Promise<void> {
  const compKey = useCompStore.getState().compKey;
  await useGateStore.getState().add({ ...gate, comp_key: compKey }, compKey);
  await refreshGateCounts();
}

/**
 * 既存ゲートを更新する。
 *
 * `restamp=true`（ジオメトリを引き直した）なら comp_key を現在値で刻み直す。
 * `restamp=false`（名前・親・色だけ変えた）なら **元の comp_key を保つ** ——
 * リネームしただけで「補正前に引いたゲート」の警告が消えてはいけない。
 * 件数の計算自体は常に現在の comp_key で行う（リクエストの comp_key）。
 */
export async function commitGate(gate: Gate, restamp: boolean): Promise<void> {
  const compKey = useCompStore.getState().compKey;
  const next: Gate = {
    ...gate,
    comp_key: restamp ? compKey : (gate.comp_key ?? compKey),
  };
  try {
    await api.gates.update(next, compKey);
    const gs = useGateStore.getState();
    gs.setGates(gs.gates.map((g) => (g.id === next.id ? next : g)));
  } catch (e) {
    useUIStore.getState().pushError(e, "ゲートの更新");
    return;
  }
  await refreshGateCounts();
}

/**
 * 同じ十字を共有する四分割ゲートの id（自分を含む）。四分割でない・
 * グループ印が無いものは自分1件だけ。
 *
 * ★グループ印（`quadrant_group`）が無い旧データ・`.Experiment` 取込は束ねない。
 *   「同じ splits を持つから仲間だろう」と推測してまとめて消すのは、
 *   たまたま重なっただけの別ゲートを巻き込むので危ない。
 */
export function quadrantGroupIds(gates: Gate[], gateId: string): string[] {
  const g = gates.find((x) => x.id === gateId);
  if (!g || g.type !== "quadrant") return [gateId];
  const group = gateGroup(g);
  if (!group) return [gateId];
  const ids = gates
    .filter((x) => x.type === "quadrant" && gateGroup(x) === group)
    .map((x) => x.id);
  return ids.length ? ids : [gateId];
}

/**
 * ゲートを消す。★四分割は **4枚まとめて** 消す。
 *
 * 1枚だけ消すと、残りは「排他かつ網羅（4つ足して親）」という四分割の
 * 意味を失ったまま件数だけ出し続ける。ユーザが「Q1 を消す」と言うとき
 * 期待しているのは十字そのものを消すことで、3枚だけ残すことではない。
 * （呼び出し側の確認ダイアログには `quadrantGroupIds` の件数を出すこと。）
 *
 * ★まとめて消す API は無いので DELETE は4本になる。途中で失敗したら
 *   **そこで止めて**、残った枚数を言う。残りは十字も描かれる
 *   （描画担当は「Q1」ではなく「いま描く先頭の1枚」）ので掴んで消し直せる。
 */
export async function removeGate(gateId: string): Promise<void> {
  const ids = quadrantGroupIds(useGateStore.getState().gates, gateId);
  let stopped = false;
  for (const id of ids) {
    // 直前の削除が親子連鎖で巻き取っていたら、もう投げない
    if (!useGateStore.getState().gates.some((g) => g.id === id)) continue;
    await useGateStore.getState().remove(id);
    // ストアは失敗しても例外を投げず赤帯を出すだけなので、消えたかで判定する
    if (useGateStore.getState().gates.some((g) => g.id === id)) {
      stopped = true;
      break;
    }
  }
  const left = ids.filter((id) =>
    useGateStore.getState().gates.some((g) => g.id === id),
  ).length;
  if (stopped && left) {
    useUIStore
      .getState()
      .push("error", `四分割ゲートを全部は削除できませんでした（${left} 枚残っています）。`);
  } else if (ids.length > 1) {
    // 木から1枚を選んで消した場合、確認文には1枚ぶんしか出ていないことがある
    useUIStore
      .getState()
      .push("info", `四分割ゲートは十字ごと ${ids.length} 枚まとめて削除しました。`);
  }
  if (useGateStore.getState().gates.length) await refreshGateCounts();
}

// ---------------------------------------------------------------------------
// 軸（analysis <-> display <-> 画素）
//
// ★このブロック以降のジオメトリ関数は **純関数**（React に依存しない）ので
//   `export` して gatePolygon.test.ts から直接測っている。UI からは使わない。
// ---------------------------------------------------------------------------
export interface Ax {
  tr: AxisTransform;
  lo: number;
  hi: number;
  len: number;
  /** 画素の向きが display と逆（= Y 軸）。 */
  flip: boolean;
}

export function makeAx(
  spec: DisplaySpec,
  range: [number, number],
  len: number,
  flip: boolean,
): Ax {
  const [lo, hi] = range;
  const span = hi - lo;
  return {
    tr: buildAxisTransform(spec as AxisSpec),
    lo,
    hi: Math.abs(span) < 1e-12 ? lo + 1 : hi,
    len: Math.max(1, len),
    flip,
  };
}

/** analysis space の値 -> 画素。 */
export function vpx(a: Ax, v: number): number {
  const d = a.tr.transform(v);
  const t = (d - a.lo) / (a.hi - a.lo);
  return a.flip ? a.len - t * a.len : t * a.len;
}

/** 画素 -> analysis space の値。 */
export function pxv(a: Ax, p: number): number {
  const t = a.flip ? (a.len - p) / a.len : p / a.len;
  return a.tr.inverse(a.lo + t * (a.hi - a.lo));
}

function finite(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// ---------------------------------------------------------------------------
// ジオメトリ（すべて analysis space。プロットの (X軸, Y軸) の並びに正規化済み）
// ---------------------------------------------------------------------------
export type Geom =
  /**
   * `pts` は保存される全頂点（＝サーバが内外判定に使う折れ線）。
   * `corners` はそのうち **ユーザがクリックした角** の添字（昇順・重複なし）。
   * `corners = null` は「角と補間点の区別が無い」旧形式で、辺は曲がったまま描く。
   */
  | { k: "poly"; pts: [number, number][]; corners: number[] | null }
  | { k: "rect"; x0: number; x1: number; y0: number; y1: number }
  | { k: "ellipse"; cx: number; cy: number; rx: number; ry: number; a: number }
  | { k: "quad"; xs: number; ys: number; q: string }
  | { k: "rangeX"; lo: number; hi: number }
  | { k: "rangeY"; lo: number; hi: number };

export interface Drawable {
  gate: Gate;
  geom: Geom;
  /** チャネルの並びがプロットと逆（描画のみ、編集不可）。 */
  swapped: boolean;
  editable: boolean;
}

type QuadGate = Gate & { quadrant_group?: string };
/** 多角形の追加キー。`corners` は「画面上の直線に沿って引いた」印でもある。 */
export type PolyGate = Gate & { corners?: number[] };

function gateGroup(g: Gate): string | null {
  const v = (g as QuadGate).quadrant_group;
  return typeof v === "string" && v ? v : null;
}

/**
 * 保存された `corners` を検算する。壊れていたら null（＝旧形式として扱う）。
 * 昇順・重複なし・範囲内・3点以上を要求する。
 */
export function sanitizeCorners(raw: unknown, n: number): number[] | null {
  if (!Array.isArray(raw) || raw.length < 3 || raw.length > n) return null;
  const out: number[] = [];
  let prev = -1;
  for (const v of raw) {
    const i = Number(v);
    if (!Number.isInteger(i) || i <= prev || i < 0 || i >= n) return null;
    out.push(i);
    prev = i;
  }
  return out;
}

/** ゲートを現在の軸の並びに正規化する。描けないなら null。 */
export function toGeom(
  gate: Gate,
  xChannel: string | null,
  yChannel: string | null,
  histMode: boolean,
): Drawable | null {
  const ch = gate.channels ?? [];
  const type = gate.type;

  if (type === "boolean") return null; // ジオメトリを持たない

  if (type === "range") {
    const c = ch[0];
    if (c && c === xChannel) {
      return {
        gate,
        geom: { k: "rangeX", lo: finite(gate.lo, -Infinity), hi: finite(gate.hi, Infinity) },
        swapped: false,
        editable: true,
      };
    }
    if (!histMode && c && c === yChannel) {
      return {
        gate,
        geom: { k: "rangeY", lo: finite(gate.lo, -Infinity), hi: finite(gate.hi, Infinity) },
        swapped: true,
        editable: false,
      };
    }
    return null;
  }

  if (histMode) return null; // 2次元ゲートは 1D プロットには載らない
  if (!xChannel || !yChannel || ch.length < 2) return null;

  let swapped: boolean;
  if (ch[0] === xChannel && ch[1] === yChannel) swapped = false;
  else if (ch[0] === yChannel && ch[1] === xChannel) swapped = true;
  else return null;

  const editable = !swapped;

  if (type === "polygon") {
    const raw = gate.vertices ?? [];
    if (raw.length < 3) return null;
    const pts: [number, number][] = raw.map((p) =>
      swapped ? [finite(p[1]), finite(p[0])] : [finite(p[0]), finite(p[1])],
    );
    // ★軸を入れ替えても点の順序は変わらないので、角の添字はそのまま使える。
    const corners = sanitizeCorners((gate as PolyGate).corners, pts.length);
    return { gate, geom: { k: "poly", pts, corners }, swapped, editable };
  }

  if (type === "rect") {
    let x0: number, x1: number, y0: number, y1: number;
    if (
      gate.xmin !== undefined &&
      gate.xmax !== undefined &&
      gate.ymin !== undefined &&
      gate.ymax !== undefined
    ) {
      x0 = finite(gate.xmin);
      x1 = finite(gate.xmax);
      y0 = finite(gate.ymin);
      y1 = finite(gate.ymax);
    } else if (gate.vertices && gate.vertices.length >= 2) {
      const xs = gate.vertices.map((p) => finite(p[0]));
      const ys = gate.vertices.map((p) => finite(p[1]));
      x0 = Math.min(...xs);
      x1 = Math.max(...xs);
      y0 = Math.min(...ys);
      y1 = Math.max(...ys);
    } else {
      return null;
    }
    const g: Geom = swapped
      ? { k: "rect", x0: y0, x1: y1, y0: x0, y1: x1 }
      : { k: "rect", x0, x1, y0, y1 };
    return { gate, geom: g, swapped, editable };
  }

  if (type === "ellipse") {
    if (gate.cx === undefined || gate.cy === undefined) return null;
    const cx = finite(gate.cx);
    const cy = finite(gate.cy);
    const rx = Math.abs(finite(gate.rx));
    const ry = Math.abs(finite(gate.ry));
    const a = finite(gate.angle_rad);
    // 軸を入れ替える = y=x に関する鏡映。方向角は θ -> π/2-θ（mod π）。
    const g: Geom = swapped
      ? { k: "ellipse", cx: cy, cy: cx, rx, ry, a: Math.PI / 2 - a }
      : { k: "ellipse", cx, cy, rx, ry, a };
    return { gate, geom: g, swapped, editable };
  }

  if (type === "quadrant") {
    if (gate.xsplit === undefined || gate.ysplit === undefined) return null;
    const xs = finite(gate.xsplit);
    const ys = finite(gate.ysplit);
    const q = gate.quadrant ?? "Q1";
    const g: Geom = swapped
      ? { k: "quad", xs: ys, ys: xs, q }
      : { k: "quad", xs, ys, q };
    return { gate, geom: g, swapped, editable };
  }

  return null;
}

/** 編集後のジオメトリをゲート dict に戻す（swapped は編集不可なので常に正順）。 */
export function geomToGate(base: Gate, geom: Geom): Gate {
  const g = { ...base } as Gate & {
    range?: unknown;
    split?: unknown;
    corners?: number[];
  };
  delete g.range; // core/gating の _range_bounds は "range" を優先するので消す
  delete g.split; // 同様に quadrant の "split" も消す
  switch (geom.k) {
    case "poly": {
      const out = { ...g, vertices: geom.pts.map((p) => [p[0], p[1]]) };
      // ★旧形式（角の区別が無い）に corners を生やさない。生やすと
      //   「曲がったまま保存された辺」の中間点まで角として扱ってしまう。
      if (geom.corners) out.corners = geom.corners.slice();
      else delete out.corners;
      return out;
    }
    case "rect": {
      const xmin = Math.min(geom.x0, geom.x1);
      const xmax = Math.max(geom.x0, geom.x1);
      const ymin = Math.min(geom.y0, geom.y1);
      const ymax = Math.max(geom.y0, geom.y1);
      return {
        ...g,
        xmin,
        xmax,
        ymin,
        ymax,
        // vertices も同じ矩形に揃えておく（書き出し・他実装との整合）
        vertices: [
          [xmin, ymin],
          [xmax, ymin],
          [xmax, ymax],
          [xmin, ymax],
        ],
      };
    }
    case "ellipse":
      return {
        ...g,
        cx: geom.cx,
        cy: geom.cy,
        rx: Math.abs(geom.rx),
        ry: Math.abs(geom.ry),
        angle_rad: geom.a,
        vertices: undefined,
      };
    case "quad":
      return { ...g, xsplit: geom.xs, ysplit: geom.ys };
    case "rangeX":
    case "rangeY":
      return { ...g, lo: geom.lo, hi: geom.hi };
  }
}

// ---------------------------------------------------------------------------
// 画素での輪郭
// ---------------------------------------------------------------------------
export interface Px {
  x: number;
  y: number;
}

/**
 * analysis space の線分 p–q を画面に写したときの、弦からの最大逸脱（px）。
 * 非有限（log 軸の負値など）は測れないので無視する。
 */
function analysisEdgeDeviation(
  p: [number, number],
  q: [number, number],
  a: Px,
  b: Px,
  ax: Ax,
  ay: Ax,
  probes: readonly number[] = PROBE_T,
): number {
  let worst = 0;
  for (const t of probes) {
    const px = vpx(ax, p[0] + (q[0] - p[0]) * t);
    const py = vpx(ay, p[1] + (q[1] - p[1]) * t);
    const d = Math.hypot(px - (a.x + (b.x - a.x) * t), py - (a.y + (b.y - a.y) * t));
    if (Number.isFinite(d) && d > worst) worst = d;
  }
  return worst;
}

/**
 * analysis space の線分を、画面で曲がって見える分だけ折って写す（**始点だけ**積む。
 * 終点は次の辺の始点として積まれる）。
 * リニア軸では 1 点 = 元の頂点そのままになり、旧 EDGE_STEPS の 14 倍の点を作らない。
 */
function edgePx(
  p: [number, number],
  q: [number, number],
  ax: Ax,
  ay: Ax,
  out: Px[],
  depth = 0,
): void {
  const a = { x: vpx(ax, p[0]), y: vpx(ay, p[1]) };
  if (depth >= RENDER_MAX_DEPTH) {
    out.push(a);
    return;
  }
  const b = { x: vpx(ax, q[0]), y: vpx(ay, q[1]) };
  // 画面で 1px も無い辺、または非有限（NaN 比較は false）はこれ以上折らない
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (!(len > 1) || analysisEdgeDeviation(p, q, a, b, ax, ay) <= RENDER_FLAT_PX) {
    out.push(a);
    return;
  }
  const m: [number, number] = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  edgePx(p, m, ax, ay, out, depth + 1);
  edgePx(m, q, ax, ay, out, depth + 1);
}

// ---------------------------------------------------------------------------
// 多角形の直線化（画面上の直線 -> analysis space の頂点列）
// ---------------------------------------------------------------------------
/** 多角形の「角」の添字。corners が無い旧形式は全頂点が角。 */
export function cornerIdx(geom: { pts: [number, number][]; corners: number[] | null }): number[] {
  return geom.corners ?? geom.pts.map((_, i) => i);
}

/** 角を画素で返す（ハンドルの位置・角のドラッグはここを起点にする）。 */
export function cornerPx(
  geom: { pts: [number, number][]; corners: number[] | null },
  ax: Ax,
  ay: Ax,
): Px[] {
  return cornerIdx(geom).map((i) => ({
    x: vpx(ax, geom.pts[i][0]),
    y: vpx(ay, geom.pts[i][1]),
  }));
}

/**
 * **画面上の**線分 a–b の上に点を取り、analysis space に写して積む（始点だけ）。
 * 積んだ点はすべて画面の直線上に乗る。残る誤差は「積んだ点どうしを
 * analysis space の直線で結んだときの膨らみ」だけなので、それを直接測って
 * 許容以下になるまで割る（＝サーバが数える境界の逸脱そのものを抑える）。
 */
function sampleStraightSeg(
  a: Px,
  b: Px,
  ax: Ax,
  ay: Ax,
  tol: number,
  depth: number,
  out: [number, number][],
): void {
  const va: [number, number] = [pxv(ax, a.x), pxv(ay, a.y)];
  if (depth >= STRAIGHT_MAX_DEPTH || !(Math.hypot(b.x - a.x, b.y - a.y) > 1.5)) {
    out.push(va);
    return;
  }
  const vb: [number, number] = [pxv(ax, b.x), pxv(ay, b.y)];
  if (analysisEdgeDeviation(va, vb, a, b, ax, ay) <= tol) {
    out.push(va);
    return;
  }
  const m: Px = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  sampleStraightSeg(a, m, ax, ay, tol, depth + 1, out);
  sampleStraightSeg(m, b, ax, ay, tol, depth + 1, out);
}

/**
 * 1辺ぶんの頂点（始点＝角を含み、終点は含まない）。
 *
 * 二分割は「両半分が独立に許容を満たす」まで割るので必ず取りすぎる。
 * 取ったあとに **落としても許容内なら落とす** 貪欲パスを1回かけて、
 * 同じ精度で頂点数を減らす（保存も内外判定も軽くする）。
 */
function straightEdgePts(a: Px, b: Px, ax: Ax, ay: Ax, tol: number): [number, number][] {
  const raw: [number, number][] = [];
  sampleStraightSeg(a, b, ax, ay, tol, 0, raw);
  if (raw.length <= 2) return raw;
  // 終点を一時的に足して「間引いた結果」を測れるようにする（返す前に外す）
  raw.push([pxv(ax, b.x), pxv(ay, b.y)]);
  const px = raw.map((v) => ({ x: vpx(ax, v[0]), y: vpx(ay, v[1]) }));
  const out: [number, number][] = [raw[0]];
  let anchor = 0;
  for (let i = 1; i < raw.length - 1; i += 1) {
    const dev = analysisEdgeDeviation(
      raw[anchor],
      raw[i + 1],
      px[anchor],
      px[i + 1],
      ax,
      ay,
      MERGE_PROBE_T,
    );
    if (dev > tol) {
      out.push(raw[i]);
      anchor = i;
    }
  }
  return out;
}

/**
 * 画面上の角の列 -> 「画面で直線に見える」多角形（頂点は analysis space）。
 * 頂点が増えすぎたら許容を緩めて取り直す（保存も内外判定も重くしない）。
 */
export function straightenPolyPx(cpx: Px[], ax: Ax, ay: Ax): Geom {
  const n = cpx.length;
  let pts: [number, number][] = [];
  let corners: number[] = [];
  for (let tol = STRAIGHT_FLAT_PX, round = 0; ; tol *= 2.5, round += 1) {
    pts = [];
    corners = [];
    for (let i = 0; i < n; i += 1) {
      corners.push(pts.length);
      for (const v of straightEdgePts(cpx[i], cpx[(i + 1) % n], ax, ay, tol)) pts.push(v);
    }
    if (pts.length <= STRAIGHT_MAX_PTS || round >= 3) break;
  }
  return { k: "poly", pts, corners };
}

/** 閉じた輪郭（poly / rect / ellipse）を画素で返す。他は null。 */
export function outlinePx(geom: Geom, ax: Ax, ay: Ax): Px[] | null {
  if (geom.k === "poly") {
    const n = geom.pts.length;
    const out: Px[] = [];
    for (let i = 0; i < n; i += 1) {
      edgePx(geom.pts[i], geom.pts[(i + 1) % n], ax, ay, out);
    }
    return out;
  }
  if (geom.k === "rect") {
    // 矩形は各軸単調写像なので画面上でも矩形（辺を分割する必要は無い）
    const x0 = vpx(ax, geom.x0);
    const x1 = vpx(ax, geom.x1);
    const y0 = vpx(ay, geom.y0);
    const y1 = vpx(ay, geom.y1);
    return [
      { x: x0, y: y0 },
      { x: x1, y: y0 },
      { x: x1, y: y1 },
      { x: x0, y: y1 },
    ];
  }
  if (geom.k === "ellipse") {
    const out: Px[] = [];
    const ca = Math.cos(geom.a);
    const sa = Math.sin(geom.a);
    for (let i = 0; i < ELLIPSE_STEPS; i += 1) {
      const t = (2 * Math.PI * i) / ELLIPSE_STEPS;
      const u = geom.rx * Math.cos(t);
      const v = geom.ry * Math.sin(t);
      const x = geom.cx + u * ca - v * sa;
      const y = geom.cy + u * sa + v * ca;
      out.push({ x: vpx(ax, x), y: vpx(ay, y) });
    }
    return out;
  }
  return null;
}

function pathD(pts: Px[]): string {
  if (!pts.length) return "";
  const good = pts.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (!good.length) return "";
  return (
    `M ${good[0].x.toFixed(2)} ${good[0].y.toFixed(2)} ` +
    good
      .slice(1)
      .map((p) => `L ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
      .join(" ") +
    " Z"
  );
}

function distToSegment(p: Px, a: Px, b: Px): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function distToOutline(p: Px, pts: Px[]): number {
  let best = Infinity;
  for (let i = 0; i < pts.length; i += 1) {
    const d = distToSegment(p, pts[i], pts[(i + 1) % pts.length]);
    if (d < best) best = d;
  }
  return best;
}

function pointInPolyPx(p: Px, pts: Px[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const yi = pts[i].y;
    const yj = pts[j].y;
    if (yi > p.y !== yj > p.y) {
      const xc = pts[i].x + ((p.y - yi) / (yj - yi)) * (pts[j].x - pts[i].x);
      if (p.x < xc) inside = !inside;
    }
  }
  return inside;
}

// ---------------------------------------------------------------------------
// ハンドル
// ---------------------------------------------------------------------------
export interface Handle {
  id: string;
  x: number;
  y: number;
  /** 頂点の挿入用（小さい○）。 */
  mid?: boolean;
}

export function handlesFor(geom: Geom, ax: Ax, ay: Ax): Handle[] {
  switch (geom.k) {
    case "poly": {
      // ★ハンドルは **角にだけ** 出す（`v{j}` / `m{j}` の j は角の番号。
      //   旧形式は全頂点が角なので、番号は頂点の添字と一致する）。
      const out: Handle[] = [];
      const cp = cornerPx(geom, ax, ay);
      const idx = cornerIdx(geom);
      const n = cp.length;
      for (let j = 0; j < n; j += 1) out.push({ id: `v${j}`, x: cp[j].x, y: cp[j].y });
      for (let j = 0; j < n; j += 1) {
        const k = (j + 1) % n;
        if (geom.corners) {
          // 直線化済みの辺は画面上の直線なので、中点も画面上で取る
          out.push({
            id: `m${j}`,
            x: (cp[j].x + cp[k].x) / 2,
            y: (cp[j].y + cp[k].y) / 2,
            mid: true,
          });
        } else {
          const a = geom.pts[idx[j]];
          const b = geom.pts[idx[k]];
          out.push({
            id: `m${j}`,
            x: vpx(ax, (a[0] + b[0]) / 2),
            y: vpx(ay, (a[1] + b[1]) / 2),
            mid: true,
          });
        }
      }
      return out;
    }
    case "rect": {
      const x0 = vpx(ax, geom.x0);
      const x1 = vpx(ax, geom.x1);
      const y0 = vpx(ay, geom.y0);
      const y1 = vpx(ay, geom.y1);
      const mx = (x0 + x1) / 2;
      const my = (y0 + y1) / 2;
      return [
        { id: "c00", x: x0, y: y0 },
        { id: "c10", x: x1, y: y0 },
        { id: "c11", x: x1, y: y1 },
        { id: "c01", x: x0, y: y1 },
        { id: "ex0", x: x0, y: my },
        { id: "ex1", x: x1, y: my },
        { id: "ey0", x: mx, y: y0 },
        { id: "ey1", x: mx, y: y1 },
      ];
    }
    case "ellipse": {
      const ca = Math.cos(geom.a);
      const sa = Math.sin(geom.a);
      const pt = (u: number, v: number): Px => ({
        x: vpx(ax, geom.cx + u * ca - v * sa),
        y: vpx(ay, geom.cy + u * sa + v * ca),
      });
      const rxp = pt(geom.rx, 0);
      const ryp = pt(0, geom.ry);
      const rot = pt(geom.rx * 1.35, 0);
      return [
        { id: "rx", x: rxp.x, y: rxp.y },
        { id: "ry", x: ryp.x, y: ryp.y },
        { id: "rot", x: rot.x, y: rot.y, mid: true },
        { id: "ctr", x: vpx(ax, geom.cx), y: vpx(ay, geom.cy), mid: true },
      ];
    }
    case "quad": {
      const x = vpx(ax, geom.xs);
      const y = vpx(ay, geom.ys);
      return [
        { id: "ctr", x, y },
        { id: "vx", x, y: ay.len * 0.15 },
        { id: "hy", x: ax.len * 0.85, y },
      ];
    }
    case "rangeX": {
      const lo = vpx(ax, geom.lo);
      const hi = vpx(ax, geom.hi);
      return [
        { id: "lo", x: lo, y: ay.len / 2 },
        { id: "hi", x: hi, y: ay.len / 2 },
      ];
    }
    case "rangeY": {
      const lo = vpx(ay, geom.lo);
      const hi = vpx(ay, geom.hi);
      return [
        { id: "lo", x: ax.len / 2, y: lo },
        { id: "hi", x: ax.len / 2, y: hi },
      ];
    }
  }
}

/**
 * ポインタの形。実際の CSS カーソルは gates.css の
 * `.plot-area[data-gate-cursor=...]` が持つ（値はその添字）。
 */
type GateCursor =
  | "move"
  | "grab"
  | "grabbing"
  | "copy"
  | "ew"
  | "ns"
  | "nwse"
  | "nesw"
  | "crosshair";

/**
 * ハンドルの上のカーソル。
 *
 * ★id だけでは決まらない（区間ゲートの `lo`/`hi` は横にも縦にもある、
 *   四分割の `vx` は「v」で始まるが頂点ではない）ので、必ず geom の種類と
 *   組で見る。判定の順序を変えるときはそこに注意。
 */
function cursorForHandle(kind: Geom["k"], id: string): GateCursor {
  if (id === "ctr") return "move";
  if (id === "rot") return "grab"; // 回転専用のカーソルは CSS に無い
  switch (kind) {
    case "quad":
      return id === "vx" ? "ew" : "ns";
    case "rangeX":
      return "ew";
    case "rangeY":
      return "ns";
    case "ellipse":
      return id === "ry" ? "ns" : "ew";
    case "rect":
      if (id === "c00" || id === "c11") return "nwse";
      if (id === "c10" || id === "c01") return "nesw";
      return id.startsWith("ex") ? "ew" : "ns";
    case "poly":
      // 中点は「クリックすると頂点が増える」。+ の付くカーソルでそれを示す。
      return id.startsWith("m") ? "copy" : "move";
  }
}

/** ハンドルのドラッグを反映する（px は画素、返り値は analysis space）。 */
export function applyHandle(geom: Geom, id: string, p: Px, ax: Ax, ay: Ax): Geom {
  const vx = pxv(ax, p.x);
  const vy = pxv(ay, p.y);
  switch (geom.k) {
    case "poly": {
      const j = Number(id.slice(1));
      if (!Number.isInteger(j)) return geom;
      // ★直線化済み: 角を動かしたら、その場の変換で **辺を引き直す**。
      if (geom.corners) {
        const cp = cornerPx(geom, ax, ay);
        if (id.startsWith("v")) {
          if (j < 0 || j >= cp.length) return geom;
          cp[j] = p;
        } else if (id.startsWith("m")) {
          if (j < 0 || j >= cp.length) return geom;
          cp.splice(j + 1, 0, p); // 中点ハンドルは「角を挿入して掴む」
        } else {
          return geom;
        }
        return straightenPolyPx(cp, ax, ay);
      }
      // 旧形式: 頂点をそのまま動かす（辺は曲がったまま。今までどおり）
      if (id.startsWith("v")) {
        const pts = geom.pts.map((q, k) => (k === j ? ([vx, vy] as [number, number]) : q));
        return { k: "poly", pts, corners: null };
      }
      if (id.startsWith("m")) {
        const pts = geom.pts.slice();
        pts.splice(j + 1, 0, [vx, vy]);
        return { k: "poly", pts, corners: null };
      }
      return geom;
    }
    case "rect": {
      const g = { ...geom };
      if (id === "c00" || id === "c01" || id === "ex0") g.x0 = vx;
      if (id === "c10" || id === "c11" || id === "ex1") g.x1 = vx;
      if (id === "c00" || id === "c10" || id === "ey0") g.y0 = vy;
      if (id === "c01" || id === "c11" || id === "ey1") g.y1 = vy;
      return g;
    }
    case "ellipse": {
      const dx = vx - geom.cx;
      const dy = vy - geom.cy;
      const ca = Math.cos(geom.a);
      const sa = Math.sin(geom.a);
      if (id === "ctr") return { ...geom, cx: vx, cy: vy };
      if (id === "rx") {
        const u = Math.abs(dx * ca + dy * sa);
        return { ...geom, rx: Math.max(u, 1e-9) };
      }
      if (id === "ry") {
        const v = Math.abs(-dx * sa + dy * ca);
        return { ...geom, ry: Math.max(v, 1e-9) };
      }
      if (id === "rot") {
        return { ...geom, a: Math.atan2(dy, dx) };
      }
      return geom;
    }
    case "quad": {
      if (id === "vx") return { ...geom, xs: vx };
      if (id === "hy") return { ...geom, ys: vy };
      return { ...geom, xs: vx, ys: vy };
    }
    case "rangeX":
      return id === "lo" ? { ...geom, lo: vx } : { ...geom, hi: vx };
    case "rangeY":
      return id === "lo" ? { ...geom, lo: vy } : { ...geom, hi: vy };
  }
}

/** 画素で dx/dy だけ平行移動する（画面上の移動量が一定になるよう毎点で往復する）。 */
export function moveGeom(geom: Geom, dx: number, dy: number, ax: Ax, ay: Ax): Geom {
  const mx = (v: number) => pxv(ax, vpx(ax, v) + dx);
  const my = (v: number) => pxv(ay, vpx(ay, v) + dy);
  switch (geom.k) {
    case "poly":
      // ★直線化済みは角を画素で平行移動してから引き直す（移動先でも画面直線）。
      if (geom.corners) {
        const cp = cornerPx(geom, ax, ay).map((q) => ({ x: q.x + dx, y: q.y + dy }));
        return straightenPolyPx(cp, ax, ay);
      }
      return { k: "poly", pts: geom.pts.map((p) => [mx(p[0]), my(p[1])]), corners: null };
    case "rect":
      return {
        k: "rect",
        x0: mx(geom.x0),
        x1: mx(geom.x1),
        y0: my(geom.y0),
        y1: my(geom.y1),
      };
    case "ellipse":
      // rx / ry は analysis space の量なので保つ（中心だけ動かす）
      return { ...geom, cx: mx(geom.cx), cy: my(geom.cy) };
    case "quad":
      return { ...geom, xs: mx(geom.xs), ys: my(geom.ys) };
    case "rangeX":
      return { k: "rangeX", lo: mx(geom.lo), hi: mx(geom.hi) };
    case "rangeY":
      return { k: "rangeY", lo: my(geom.lo), hi: my(geom.hi) };
  }
}

// ---------------------------------------------------------------------------
// 作図中の状態
// ---------------------------------------------------------------------------
type Interaction =
  | { kind: "drawBox"; tool: "rect" | "ellipse"; a: Px; b: Px }
  | { kind: "drawPoly"; pts: Px[]; cursor: Px }
  | { kind: "drawInterval"; a: number; b: number }
  | { kind: "move"; gateId: string; from: Px; to: Px; base: Geom }
  | {
      kind: "handle";
      gateId: string;
      handle: string;
      base: Geom;
      grab: Px;
      cur: Px;
      /**
       * 中点ハンドルを掴んだ = `base` には **もう頂点が1つ挿入されている**。
       *
       * ★掴んだ瞬間に `m{j}` は `v{j+1}` に改名する（続くドラッグが
       *   「新しい頂点」を動かすようにするため）。改名後は id から
       *   「挿入だったか」を読めないので、ここに残す。これが無いと
       *   mouseup の「動いていないならクリック扱いで捨てる」判定に
       *   引っかかって、**ただのクリックでは頂点が入らない**。
       */
      inserted?: boolean;
    };

function clientToLocal(g: SVGGElement, cx: number, cy: number): Px | null {
  const ctm = g.getScreenCTM();
  if (!ctm) return null;
  const inv = ctm.inverse();
  return {
    x: cx * inv.a + cy * inv.c + inv.e,
    y: cx * inv.b + cy * inv.d + inv.f,
  };
}

function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toUpperCase();
  return (
    tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable
  );
}

// ---------------------------------------------------------------------------
// props（前段の契約どおり）
// ---------------------------------------------------------------------------
export interface GateLayerProps {
  /** プロット領域の画素サイズ（軸マージンを除いた内側）。 */
  width: number;
  height: number;
  /** 軸のチャネル名（$PnN）。null なら未選択。 */
  xChannel: string | null;
  yChannel: string | null;
  /** 軸の表示変換。analysis -> display の写像に使う。 */
  xSpec: DisplaySpec;
  ySpec: DisplaySpec;
  /** 軸レンジ（display space）。 */
  xDisplayRange: [number, number];
  yDisplayRange: [number, number];
  /** 表示中のサンプル。`applies_to` の絞り込みに使う。 */
  sampleId: string | null;
  /**
   * ゲートの上で右クリック → 種別を選ぶメニュー → 選んだときに呼ばれる。
   * そのゲートを親母集団にした次のプロットを開く。
   * 省略時は単独表示として自分の母集団と種別を切り替える（レイアウトは
   * 新しいタイルを足すものを渡す）。
   */
  onDrillDown?: (gateId: string, mode: PlotMode) => void;
}

export default function GateLayer(props: GateLayerProps) {
  const {
    width,
    height,
    xChannel,
    yChannel,
    xSpec,
    ySpec,
    xDisplayRange,
    yDisplayRange,
    sampleId,
  } = props;

  const gRef = useRef<SVGGElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const clipId = `gate-clip-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const gates = useGateStore((s) => s.gates);
  const counts = useGateStore((s) => s.counts);
  const selectedGateId = useGateStore((s) => s.selectedGateId);
  const selectGate = useGateStore((s) => s.select);
  const compKey = useCompStore((s) => s.compKey);
  const plotGateId = useDisplayStore((s) => s.plot.gateId);
  const plotMode = useDisplayStore((s) => s.plot.mode);
  const plotBackground = useDisplayStore((s) => s.plot.background);
  const samples = useSessionStore((s) => s.samples);
  const push = useUIStore((s) => s.push);

  const tool = useGateEditStore((s) => s.tool);
  const setTool = useGateEditStore((s) => s.setTool);
  const showAll = useGateEditStore((s) => s.showAll);
  const setShowAll = useGateEditStore((s) => s.setShowAll);
  const showLabels = useGateEditStore((s) => s.showLabels);
  const setShowLabels = useGateEditStore((s) => s.setShowLabels);

  const [act, setActState] = useState<Interaction | null>(null);
  const actRef = useRef<Interaction | null>(null);
  /**
   * ★ref を state と同時に更新する。ref を render で同期させるだけだと、
   *   同一フレーム内に2回クリックが来たとき（多角形の頂点追加）に
   *   actRef.current が古いままになって頂点を取りこぼす。
   */
  const setAct = useCallback((next: Interaction | null) => {
    actRef.current = next;
    setActState(next);
  }, []);

  /** ドラッグ中に張った window リスナの解除関数。 */
  const dragCleanup = useRef<null | (() => void)>(null);

  /**
   * 右クリックの掘り下げ。★ref に載せる: window の capture リスナは
   * 張り直しの依存に入れていないので、props をクロージャで閉じ込めると
   * 古い関数を掴んだままになる。
   */
  const drillDownRef = useRef<(gateId: string, mode: PlotMode) => void>(() => {});
  drillDownRef.current =
    props.onDrillDown ??
    ((gateId: string, mode: PlotMode) =>
      useDisplayStore.getState().setPlot({ gateId, mode }));

  /** 右クリックで出す種別メニュー（画面座標）。 */
  const [menu, setMenu] = useState<
    { gateId: string; name: string; x: number; y: number } | null
  >(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const [host, setHost] = useState<HTMLElement | null>(null);
  /** プロット領域そのもの（origin の実測に使う）。portal 先とは別。 */
  const [areaEl, setAreaEl] = useState<HTMLElement | null>(null);
  /** パレットを .gate-palette-slot（プロットの外）に出しているか。 */
  const [inSlot, setInSlot] = useState(false);
  const [origin, setOrigin] = useState<Px>({ x: 0, y: 0 });

  const histMode = plotMode === "hist";

  /**
   * プロットの描画背景が黒か。
   * ★PlotView の `darkPlot` と **同じ条件**（種別を問わず、背景の設定だけで
   *   決まる）にしておく。ここだけずれると、縁の色が実際の背景と食い違って
   *   輪郭もラベルも消える。
   */
  const darkPlot = plotBackground === "dark";

  const ax = useMemo(
    () => makeAx(xSpec, xDisplayRange, width, false),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(xSpec), xDisplayRange[0], xDisplayRange[1], width],
  );
  const ay = useMemo(
    () => makeAx(ySpec, yDisplayRange, height, true),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(ySpec), yDisplayRange[0], yDisplayRange[1], height],
  );

  const axRef = useRef(ax);
  const ayRef = useRef(ay);
  axRef.current = ax;
  ayRef.current = ay;

  const sample = samples.find((s) => s.sample_id === sampleId) ?? null;
  const fluorSet = useMemo(
    () => new Set((sample?.channels ?? []).filter((c) => c.is_fluor).map((c) => c.name)),
    [sample],
  );

  /** そのサンプルに適用されるゲートだけ。 */
  const appliesHere = useCallback(
    (g: Gate) => {
      const a = g.applies_to;
      if (!a || a === "all") return true;
      if (Array.isArray(a)) return sampleId ? a.includes(sampleId) : false;
      return a === sampleId;
    },
    [sampleId],
  );

  const drawables: Drawable[] = useMemo(() => {
    const out: Drawable[] = [];
    for (const g of gates) {
      if (!appliesHere(g)) continue;
      // 既定では「いま表示している母集団の直下」だけ描く（FlowJo と同じ）。
      if (!showAll && (g.parent ?? null) !== (plotGateId ?? null) && g.id !== selectedGateId)
        continue;
      const d = toGeom(g, xChannel, yChannel, histMode);
      if (d) out.push(d);
    }
    return out;
  }, [
    gates,
    appliesHere,
    showAll,
    plotGateId,
    selectedGateId,
    xChannel,
    yChannel,
    histMode,
  ]);

  const drawablesRef = useRef(drawables);
  drawablesRef.current = drawables;

  /** 補正行列が変わってから引き直されていないゲート（§3.1）。 */
  const mismatched = useMemo(() => {
    const s = new Set<string>();
    for (const g of gates) {
      if (!g.comp_key || g.comp_key === compKey) continue;
      if ((g.channels ?? []).some((c) => fluorSet.has(c))) s.add(g.id);
    }
    return s;
  }, [gates, compKey, fluorSet]);

  // ------------------------------------------------------------ portal の位置
  useEffect(() => {
    const g = gRef.current;
    if (!g) return;
    const area = (g.closest(".plot-area") as HTMLElement | null) ?? null;
    setAreaEl(area);
    // ★パレットはデータ領域の外に出す。PlotView が用意した受け皿があればそこへ。
    //   無い場合だけ従来どおり .plot-area に絶対配置する（後方互換）。
    // ★受け皿は .plot-area の兄弟とは限らない（軸コントロールを軸の隣に置いた
    //   ぶん、間に .plot-main / .plot-body が挟まる）。素の親を見るだけだと
    //   見つからず、パレットがデータ領域に重なって作図の邪魔になる。
    const slot =
      (area?.parentElement?.querySelector(":scope > .gate-palette-slot") as HTMLElement | null) ??
      (g
        .closest(".plotview")
        ?.querySelector(":scope > .gate-palette-slot") as HTMLElement | null) ??
      null;
    setInSlot(!!slot);
    setHost(slot ?? area);
  }, []);

  useEffect(() => {
    const g = gRef.current;
    if (!g || !areaEl) return;
    const measure = () => {
      const ctm = g.getScreenCTM();
      if (!ctm) return;
      const r = areaEl.getBoundingClientRect();
      setOrigin({ x: ctm.e - r.left, y: ctm.f - r.top });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(areaEl);
    return () => ro.disconnect();
  }, [areaEl, width, height]);

  // ---------------------------------------------------------------- 作図の確定
  const cancel = useCallback(() => {
    dragCleanup.current?.();
    setAct(null);
  }, [setAct]);

  /**
   * ★ドラッグ補正モード（CompDragLayer.tsx）と**排他**にする。
   *   ON の間はこの層は入力を一切拾わない（下の window capture が入口で降りる）。
   *   作図の途中で切り替えられたら、その場で中止する。
   */
  const compDrag = useCompDragMode((s) => s.enabled);
  const toggleCompDrag = useCompDragMode((s) => s.toggle);
  useEffect(() => {
    if (compDrag) cancel();
  }, [compDrag, cancel]);

  /** 新規ゲートの共通フィールド。親は「いま表示している母集団」（ストアから直読み）。 */
  const baseGateFields = useCallback((extraIds: Set<string>, extraNames: Set<string>) => {
    const gs = useGateStore.getState().gates;
    return {
      id: nextGateId(gs, extraIds),
      name: nextGateName(gs, "P", extraNames),
      parent: useDisplayStore.getState().plot.gateId ?? null,
      applies_to: "all" as const,
      space: "analysis" as const,
    };
  }, []);

  const commitNew2D = useCallback(
    async (type: Gate["type"], extra: Partial<PolyGate>) => {
      if (!xChannel || !yChannel) return;
      const base = baseGateFields(new Set(), new Set());
      const gate: Gate = {
        ...base,
        type,
        channels: [xChannel, yChannel],
        color: GATE_COLORS[useGateStore.getState().gates.length % GATE_COLORS.length],
        ...extra,
      };
      await createGate(gate);
      setTool("select");
    },
    [xChannel, yChannel, baseGateFields, setTool],
  );

  const commitInterval = useCallback(
    async (lo: number, hi: number) => {
      if (!xChannel) return;
      const base = baseGateFields(new Set(), new Set());
      const gate: Gate = {
        ...base,
        type: "range",
        channels: [xChannel],
        lo: Math.min(lo, hi),
        hi: Math.max(lo, hi),
        color: GATE_COLORS[useGateStore.getState().gates.length % GATE_COLORS.length],
      };
      await createGate(gate);
      setTool("select");
    },
    [xChannel, baseGateFields, setTool],
  );

  const commitQuadrant = useCallback(
    async (xs: number, ys: number) => {
      if (!xChannel || !yChannel) return;
      const group = `qg${Date.now().toString(36)}`;
      const ids = new Set<string>();
      const names = new Set<string>();
      const quads: ("Q1" | "Q2" | "Q3" | "Q4")[] = ["Q1", "Q2", "Q3", "Q4"];
      // ★ターゲット名が付いていれば "CD19- CD8+" と名付ける（象限の位置より
      //   マーカーの正負のほうが読める）。未設定のパネルでは従来の位置語のまま。
      const xT = channelTarget(xChannel, sampleId);
      const yT = channelTarget(yChannel, sampleId);
      const xN = xT ?? xChannel;
      const yN = yT ?? yChannel;
      const label: Record<string, string> =
        xT || yT
          ? {
              Q1: `${xN}- ${yN}+`,
              Q2: `${xN}+ ${yN}+`,
              Q3: `${xN}- ${yN}-`,
              Q4: `${xN}+ ${yN}-`,
            }
          : { Q1: "左上", Q2: "右上", Q3: "左下", Q4: "右下" };
      const gs = useGateStore.getState().gates;
      const stem = nextGateName(gs, "Q", names);
      for (const q of quads) {
        const id = nextGateId(useGateStore.getState().gates, ids);
        ids.add(id);
        const gate: QuadGate = {
          id,
          name: `${stem}-${q}(${label[q]})`,
          parent: useDisplayStore.getState().plot.gateId ?? null,
          type: "quadrant",
          channels: [xChannel, yChannel],
          xsplit: xs,
          ysplit: ys,
          quadrant: q,
          applies_to: "all",
          space: "analysis",
          color: GATE_COLORS[quads.indexOf(q) % GATE_COLORS.length],
          quadrant_group: group,
        };
        await createGate(gate as Gate);
      }
      setTool("select");
    },
    [xChannel, yChannel, sampleId, setTool],
  );

  /**
   * 十字を1回動かしたぶんの確定（四分割グループ）。**1操作として扱う**。
   *
   * ★4枚が同じ xsplit / ysplit を持って初めて「排他かつ網羅（4つ足して親）」
   *   になる。以前は 1枚ずつ `commitGate` していたので、1回のドラッグで
   *     - PUT が4本 → サーバ履歴（backend/core/history.py の MAX_HISTORY = 5）が
   *       1回のドラッグで4段埋まる
   *     - ⌘Z 1回で **最後に PUT した1枚だけ** 元の splits に戻り、
   *       描かれている十字と数えている領域が食い違う
   *     - 全ゲートの再計算が4回走る
   *   という壊れ方をしていた。
   *
   * ★PUT /api/gates/batch に1回で投げる。サーバ側が
   *     - 全部検証してから適用（1枚でも通らなければ1枚も変えない）
   *     - 履歴は **1段だけ**
   *   を保証するので、ここで巻き戻しを組み立てる必要は無い。
   *
   * ★飛ぶ前に手元だけ新しい位置に描き替える（楽観更新）ことはしない。
   *   件数はまだ古いので「描かれている十字 ≠ 数えている領域」が
   *   一瞬できてしまう。ここで守りたいのは正にその一致なので、
   *   確定するまでは古い十字と古い件数を一緒に見せる。
   */
  const commitQuadGroup = useCallback(
    async (targets: Gate[], geom: Extract<Geom, { k: "quad" }>) => {
      if (!targets.length) return;
      const compKey = useCompStore.getState().compKey;
      const next = targets.map((t) =>
        // ジオメトリを引き直したので comp_key は現在値で刻み直す（§3.1）
        geomToGate({ ...t, comp_key: compKey }, { ...geom, q: t.quadrant ?? "Q1" }),
      );

      try {
        await api.gates.updateMany(
          next,
          compKey,
          null,
          next.length > 1 ? `四分割ゲートの移動: ${next.length}枚` : undefined,
        );
      } catch (e) {
        useUIStore.getState().pushError(e, "四分割ゲートの更新");
        // サーバは1枚も変えていないはずだが、手元の推測ではなく実物に合わせる
        await useGateStore.getState().load();
        await refreshGateCounts();
        return;
      }

      const gs = useGateStore.getState();
      const byId = new Map(next.map((g) => [g.id, g]));
      gs.setGates(gs.gates.map((g) => byId.get(g.id) ?? g));
      await refreshGateCounts();
    },
    [],
  );

  /** ジオメトリ編集の確定。quadrant はグループ4枚まとめて（1操作）。 */
  const commitGeom = useCallback(
    async (gateId: string, geom: Geom) => {
      const gs = useGateStore.getState().gates;
      const g = gs.find((x) => x.id === gateId);
      if (!g) return;
      if (geom.k === "quad") {
        const group = gateGroup(g);
        const targets = group
          ? gs.filter((x) => gateGroup(x) === group && x.type === "quadrant")
          : [g];
        await commitQuadGroup(targets, geom);
        return;
      }
      await commitGate(geomToGate(g, geom), true);
    },
    [commitQuadGroup],
  );

  // ------------------------------------------------------------ ヒットテスト
  const hitHandle = useCallback(
    (p: Px): { gateId: string; handle: string; geom: Geom } | null => {
      // ★選択IDはストアから直接読む。クロージャに閉じ込めると
      //   「クリック→即ドラッグ」が1フレーム内に来たとき古い値を見る。
      const selId = useGateStore.getState().selectedGateId;
      const sel = drawablesRef.current.find((d) => d.gate.id === selId && d.editable);
      if (!sel) return null;
      const hs = handlesFor(sel.geom, axRef.current, ayRef.current);
      let best: { h: Handle; d: number } | null = null;
      for (const h of hs) {
        if (!Number.isFinite(h.x) || !Number.isFinite(h.y)) continue;
        const d = Math.hypot(p.x - h.x, p.y - h.y);
        const tol = h.mid ? HIT_PX - 1 : HIT_PX;
        if (d <= tol && (!best || d < best.d)) best = { h, d };
      }
      if (!best) return null;
      return { gateId: sel.gate.id, handle: best.h.id, geom: sel.geom };
    },
    [],
  );

  /**
   * 右クリックの掘り下げ用の当たり判定。
   * ★hitGate は「輪郭の近く」しか拾わない（選択用。選択中のゲートだけ内側も掴める）。
   *   掘り下げは「ゲートの中を右クリック」が自然なので、内側を拾う判定を別に持つ。
   *   入れ子のときは**小さい方**（＝内側の母集団）を優先する。
   *   四分割は象限の帰属判定が別物なので、ここでは拾わず hitGate に任せる。
   */
  const hitGateInside = useCallback((p: Px): Drawable | null => {
    const a = axRef.current;
    const b = ayRef.current;
    let best: { d: Drawable; size: number } | null = null;
    for (const d of drawablesRef.current) {
      let inside = false;
      let size = Infinity;
      if (d.geom.k === "rangeX") {
        const lo = vpx(a, d.geom.lo);
        const hi = vpx(a, d.geom.hi);
        inside = p.x >= Math.min(lo, hi) && p.x <= Math.max(lo, hi);
        size = Math.abs(hi - lo);
      } else if (d.geom.k === "rangeY") {
        const lo = vpx(b, d.geom.lo);
        const hi = vpx(b, d.geom.hi);
        inside = p.y >= Math.min(lo, hi) && p.y <= Math.max(lo, hi);
        size = Math.abs(hi - lo);
      } else if (d.geom.k !== "quad") {
        const outline = outlinePx(d.geom, a, b);
        if (outline && pointInPolyPx(p, outline)) {
          inside = true;
          // 面積（shoelace）。小さいゲートほど内側とみなす。
          let s = 0;
          for (let i = 0, n = outline.length; i < n; i++) {
            const q = outline[i];
            const r = outline[(i + 1) % n];
            s += q.x * r.y - r.x * q.y;
          }
          size = Math.abs(s) / 2;
        }
      }
      if (inside && (!best || size < best.size)) best = { d, size };
    }
    return best ? best.d : null;
  }, []);

  const hitGate = useCallback((p: Px): Drawable | null => {
    const selId = useGateStore.getState().selectedGateId;
    let best: { d: Drawable; dist: number } | null = null;
    for (const d of drawablesRef.current) {
      const a = axRef.current;
      const b = ayRef.current;
      let dist = Infinity;
      if (d.geom.k === "quad") {
        const x = vpx(a, d.geom.xs);
        const y = vpx(b, d.geom.ys);
        dist = Math.min(Math.abs(p.x - x), Math.abs(p.y - y));
      } else if (d.geom.k === "rangeX") {
        dist = Math.min(
          Math.abs(p.x - vpx(a, d.geom.lo)),
          Math.abs(p.x - vpx(a, d.geom.hi)),
        );
      } else if (d.geom.k === "rangeY") {
        dist = Math.min(
          Math.abs(p.y - vpx(b, d.geom.lo)),
          Math.abs(p.y - vpx(b, d.geom.hi)),
        );
      } else {
        const outline = outlinePx(d.geom, a, b);
        if (!outline) continue;
        dist = distToOutline(p, outline);
        // 選択中のゲートは内側もつかめる（移動用）
        if (d.gate.id === selId && dist > HIT_PX && pointInPolyPx(p, outline)) {
          dist = HIT_PX;
        }
      }
      if (dist <= HIT_PX && (!best || dist < best.dist)) best = { d, dist };
    }
    return best?.d ?? null;
  }, []);

  /**
   * ★ドラッグ中の mousemove / mouseup は **mousedown の中で同期的に** 張る。
   *   useEffect（= React のコミット後）で張ると、押してから離すまでが
   *   1フレーム内に収まった素早い操作で mouseup を取りこぼし、
   *   ゲートがドラッグ状態のまま固まる。
   *
   * ★リスナの張り方は `lib/drag.ts` の `beginDrag` に寄せてある。
   *   自前で mousemove / mouseup を張っていたときは **窓の外でボタンを離すと
   *   mouseup が来ない** ので、掴んだまま指に付いて動き続け、
   *   次の無関係な窓内クリックが古い up ハンドラを走らせて
   *   「引いていない箱」「選んでいないハンドル位置」を確定していた
   *   （<4px / <1px / <2px の小移動ガードは、離してから大きく動いた場合を
   *   まったく防げない）。`beginDrag` は move のたびに `ev.buttons` を見て
   *   0 なら **確定せず取り消す**。
   *
   * ★`onEnd` は正常離し / 窓外離し / Escape / stop() のどれでも必ず1回だけ
   *   走るので、二重確定（＝履歴を2段消費）にならない。
   */
  const startDrag = useCallback(() => {
    dragCleanup.current?.();
    const el = gRef.current;
    if (!el) return;
    let raf = 0;
    let pending: Px | null = null;
    let session: DragSession | null = null;
    /**
     * ★`detach()` 経由で降りるときは onEnd で `act` に触らない。
     *   触ると「掴み直し」（新しい mousedown が `setAct(...)` してから
     *   `startDrag()` を呼ぶ）で、**今しがた立てたばかりの操作**を
     *   古いセッションの片付けが消してしまう。`detach` の呼び出し側
     *   （cancel / アンマウント）が自分で始末する。
     */
    let silenced = false;

    const flush = () => {
      raf = 0;
      const p = pending;
      pending = null;
      if (!p) return;
      const cur = actRef.current;
      if (!cur) return;
      if (cur.kind === "drawBox") setAct({ ...cur, b: p });
      else if (cur.kind === "drawPoly") setAct({ ...cur, cursor: p });
      else if (cur.kind === "drawInterval") setAct({ ...cur, b: p.x });
      else if (cur.kind === "move") setAct({ ...cur, to: p });
      else if (cur.kind === "handle") setAct({ ...cur, cur: p });
    };

    /** 溜めていた rAF と登録を落とす（確定の可否には関わらない）。 */
    const release = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      if (dragCleanup.current === detach) dragCleanup.current = null;
    };

    /**
     * ★張り直し（次の mousedown）とアンマウントから呼ばれる降り口。
     *   `stop()` は canceled=true で onEnd を1回だけ走らせる（＝確定しない）。
     *   `onEnd` の中から release() 経由で再入しても `beginDrag` 側が
     *   done を見て弾くので、無限には回らない。
     */
    const detach = () => {
      silenced = true;
      release();
      session?.stop();
    };

    const onEnd = (ev: MouseEvent | null, canceled: boolean) => {
      release();
      // Escape / 窓外リリース / 張り直し / アンマウント。**確定しない**。
      if (canceled || !ev) {
        if (!silenced) setAct(null);
        return;
      }
      const p = clientToLocal(el, ev.clientX, ev.clientY);
      const cur = actRef.current;
      if (!cur) return;
      if (cur.kind === "drawPoly") return; // クリックで頂点を足す方式なので mouseup では閉じない
      const a = axRef.current;
      const b = ayRef.current;
      const end = p ?? (cur.kind === "drawBox" ? cur.b : { x: 0, y: 0 });

      if (cur.kind === "drawBox") {
        cancel();
        const w = Math.abs(end.x - cur.a.x);
        const h = Math.abs(end.y - cur.a.y);
        if (w < 4 || h < 4) return;
        const x0 = pxv(a, Math.min(cur.a.x, end.x));
        const x1 = pxv(a, Math.max(cur.a.x, end.x));
        const y0 = pxv(b, Math.max(cur.a.y, end.y)); // 画素は下が大きい
        const y1 = pxv(b, Math.min(cur.a.y, end.y));
        if (cur.tool === "rect") {
          void commitNew2D("rect", {
            xmin: Math.min(x0, x1),
            xmax: Math.max(x0, x1),
            ymin: Math.min(y0, y1),
            ymax: Math.max(y0, y1),
            vertices: [
              [Math.min(x0, x1), Math.min(y0, y1)],
              [Math.max(x0, x1), Math.min(y0, y1)],
              [Math.max(x0, x1), Math.max(y0, y1)],
              [Math.min(x0, x1), Math.max(y0, y1)],
            ],
          });
        } else {
          void commitNew2D("ellipse", {
            cx: (x0 + x1) / 2,
            cy: (y0 + y1) / 2,
            rx: Math.abs(x1 - x0) / 2,
            ry: Math.abs(y1 - y0) / 2,
            angle_rad: 0,
          });
        }
        return;
      }

      if (cur.kind === "drawInterval") {
        cancel();
        const x1 = p ? p.x : cur.b;
        if (Math.abs(x1 - cur.a) < 4) return;
        void commitInterval(pxv(a, cur.a), pxv(a, x1));
        return;
      }

      if (cur.kind === "move") {
        cancel();
        const dx = end.x - cur.from.x;
        const dy = end.y - cur.from.y;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
        void commitGeom(cur.gateId, moveGeom(cur.base, dx, dy, a, b));
        return;
      }

      if (cur.kind === "handle") {
        cancel();
        // ★動かさずにハンドルを「クリックしただけ」で頂点が最大 HIT_PX ぶん
        //   飛ばないようにする（掴んだ位置ではなく離した位置が採用されるため）。
        // ★ただし中点ハンドルは **掴んだ時点で頂点を挿入している**ので、
        //   動かさなくても確定する（＝ただのクリックで頂点が増える）。
        //   ここを `cur.handle.startsWith("m")` で判定していたときは、
        //   mousedown で `m{j}` → `v{j+1}` に改名済みのため常に false になり、
        //   免除が死んで「2px 以上ドラッグしないと頂点が入らない」状態だった。
        const moved = Math.hypot(end.x - cur.grab.x, end.y - cur.grab.y);
        if (moved < 2 && !cur.inserted) return;
        // クリックだけなら **押した場所** に置く（離した位置の 2px 未満の
        // ぶれで、挿入したばかりの頂点をずらさない）。
        const at = moved < 2 ? cur.grab : end;
        void commitGeom(cur.gateId, applyHandle(cur.base, cur.handle, at, a, b));
      }
    };

    session = beginDrag({
      onMove: (ev) => {
        const p = clientToLocal(el, ev.clientX, ev.clientY);
        if (!p) return;
        pending = p;
        if (!raf) raf = requestAnimationFrame(flush);
      },
      onEnd,
    });
    dragCleanup.current = detach;
  }, [cancel, setAct, commitNew2D, commitInterval, commitGeom]);

  // 多角形の作図中だけ、ボタンを押していないカーソル追従を張る（ラバーバンド）
  const polyActive = act?.kind === "drawPoly";
  useEffect(() => {
    if (!polyActive) return;
    const el = gRef.current;
    if (!el) return;
    let raf = 0;
    let pending: Px | null = null;
    const flush = () => {
      raf = 0;
      const p = pending;
      pending = null;
      const cur = actRef.current;
      if (!p || !cur || cur.kind !== "drawPoly") return;
      setAct({ ...cur, cursor: p });
    };
    const onMove = (ev: MouseEvent) => {
      const p = clientToLocal(el, ev.clientX, ev.clientY);
      if (!p) return;
      pending = p;
      if (!raf) raf = requestAnimationFrame(flush);
    };
    window.addEventListener("mousemove", onMove);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("mousemove", onMove);
    };
  }, [polyActive, setAct]);

  // アンマウント時にドラッグ用リスナが残らないようにする
  useEffect(() => () => dragCleanup.current?.(), []);

  // ---------------------------------------------------------------- マウス入力
  const inPlot = useCallback(
    (p: Px) => p.x >= -2 && p.x <= width + 2 && p.y >= -2 && p.y <= height + 2,
    [width, height],
  );

  const finishPoly = useCallback(
    (pts: Px[]) => {
      const a = axRef.current;
      const b = ayRef.current;
      // ダブルクリックで重なった終端の頂点を落とす
      const clean: Px[] = [];
      for (const p of pts) {
        const last = clean[clean.length - 1];
        if (last && Math.hypot(p.x - last.x, p.y - last.y) < 4) continue;
        clean.push(p);
      }
      cancel();
      if (clean.length < 3) {
        push("warning", "多角形ゲートには3点以上が必要です。");
        return;
      }
      // ★クリックした点を結ぶ **画面上の直線** に沿って点を取り、
      //   その各点を analysis space に写して頂点にする（見た目 = 数える領域）。
      const geom = straightenPolyPx(clean, a, b);
      if (geom.k !== "poly") return;
      void commitNew2D("polygon", {
        vertices: geom.pts.map((p) => [p[0], p[1]]),
        corners: geom.corners ?? undefined,
      });
    },
    [cancel, commitNew2D, push],
  );

  useEffect(() => {
    const el = gRef.current;
    if (!el) return;

    const localOf = (ev: MouseEvent): Px | null => clientToLocal(el, ev.clientX, ev.clientY);
    const inToolbar = (t: EventTarget | null) =>
      (!!toolbarRef.current && t instanceof Node && toolbarRef.current.contains(t)) ||
      // ★種別メニューの上のクリックは window の capture で食わない
      (!!menuRef.current && t instanceof Node && menuRef.current.contains(t)) ||
      // ★軸のバー（最大値のつまみ）の上も食わない。データ領域の外なので
      //   inPlot でも弾かれるが、掴む操作を capture に奪われないよう明示する。
      (t instanceof Element && !!t.closest("[data-axis-rail]"));

    /**
     * ★ドラッグ補正モードの間は**この層は何も拾わない**（排他）。
     *   ストアから直読みするのは、この capture リスナを張り直す依存に
     *   compDrag を入れていないため（入れると作図中に張り替わる）。
     */
    const compMode = () => useCompDragMode.getState().enabled;

    const onDown = (ev: MouseEvent) => {
      if (ev.button !== 0) return;
      if (compMode()) return;
      if (inToolbar(ev.target)) return;
      // メニューの外を押したら閉じる（押した先の操作はそのまま通す）
      setMenu(null);
      const p = localOf(ev);
      if (!p || !inPlot(p)) return;

      // ★ツールもストアから直接読む（パレットのクリック直後に再レンダリングが
      //   挟まらなくても正しいツールで動くように）
      const tool = useGateEditStore.getState().tool;
      const selectedGateId = useGateStore.getState().selectedGateId;
      const cur = actRef.current;
      // 多角形の作図中はクリックのたびに頂点を足す
      if (cur && cur.kind === "drawPoly") {
        ev.preventDefault();
        ev.stopPropagation();
        const first = cur.pts[0];
        if (cur.pts.length >= 3 && Math.hypot(p.x - first.x, p.y - first.y) <= HIT_PX) {
          finishPoly(cur.pts);
          return;
        }
        setAct({ kind: "drawPoly", pts: [...cur.pts, p], cursor: p });
        return;
      }

      if (tool !== "select") {
        ev.preventDefault();
        ev.stopPropagation();
        if (!xChannel) return;
        if (tool === "polygon") {
          setAct({ kind: "drawPoly", pts: [p], cursor: p });
        } else if (tool === "rect" || tool === "ellipse") {
          if (!yChannel || histMode) {
            push("warning", "2次元ゲートには X/Y 両方のチャネルが要ります。");
            return;
          }
          setAct({ kind: "drawBox", tool, a: p, b: p });
          startDrag();
        } else if (tool === "interval") {
          setAct({ kind: "drawInterval", a: p.x, b: p.x });
          startDrag();
        } else if (tool === "quadrant") {
          if (!yChannel || histMode) {
            push("warning", "四分割ゲートには X/Y 両方のチャネルが要ります。");
            return;
          }
          void commitQuadrant(pxv(axRef.current, p.x), pxv(ayRef.current, p.y));
        }
        return;
      }

      // --- 選択ツール ---
      const h = hitHandle(p);
      if (h) {
        ev.preventDefault();
        ev.stopPropagation();
        // ★中点ハンドルは掴んだ瞬間に頂点を挿入し、以後のドラッグが
        //   **新しい頂点**を動かすように `m{j}` → `v{j+1}` へ改名する。
        //   改名で「挿入だった」印が消えるので `inserted` に残す
        //   （mouseup の小移動ガードがこれを見て、クリックだけでも確定する）。
        const inserted = h.handle.startsWith("m");
        const base = inserted
          ? applyHandle(h.geom, h.handle, p, axRef.current, ayRef.current)
          : h.geom;
        const handle = inserted ? `v${Number(h.handle.slice(1)) + 1}` : h.handle;
        setAct({
          kind: "handle",
          gateId: h.gateId,
          handle,
          base,
          grab: p,
          cur: p,
          inserted,
        });
        startDrag();
        return;
      }

      const hit = hitGate(p);
      if (hit) {
        ev.preventDefault();
        ev.stopPropagation();
        if (hit.gate.id !== selectedGateId) selectGate(hit.gate.id);
        if (hit.editable) {
          setAct({ kind: "move", gateId: hit.gate.id, from: p, to: p, base: hit.geom });
          startDrag();
        }
        return;
      }

      // 何も掴まなかった: 選択を外してズームドラッグに渡す
      if (selectedGateId) selectGate(null);
    };

    const onDbl = (ev: MouseEvent) => {
      if (compMode()) return;
      if (inToolbar(ev.target)) return;
      const p = localOf(ev);
      if (!p || !inPlot(p)) return;
      const cur = actRef.current;
      if (cur && cur.kind === "drawPoly") {
        ev.preventDefault();
        ev.stopPropagation();
        finishPoly(cur.pts);
        return;
      }
      if (useGateEditStore.getState().tool !== "select") {
        ev.preventDefault();
        ev.stopPropagation();
      }
    };

    const onCtx = (ev: MouseEvent) => {
      if (compMode()) return;
      if (inToolbar(ev.target)) return;
      const p = localOf(ev);
      if (!p || !inPlot(p)) return;
      const cur = actRef.current;
      if (cur && cur.kind === "drawPoly") {
        ev.preventDefault();
        ev.stopPropagation();
        finishPoly(cur.pts);
        return;
      }
      // 選択中の多角形の頂点を右クリックで削除（頂点の上のときだけ）
      const h = hitHandle(p);
      if (!h || !h.handle.startsWith("v") || h.geom.k !== "poly") {
        // ★ゲートの上で右クリック = その母集団に降りて次のプロットを開く。
        //   FlowJo でゲートをダブルクリックしたときと同じ「掘り下げ」操作。
        //   頂点ハンドルの上でないことを先に確かめているので、頂点削除とは衝突しない。
        // 内側を優先し、外していたら輪郭（四分割もここで拾う）
        const g = hitGateInside(p) ?? hitGate(p);
        if (g) {
          ev.preventDefault();
          ev.stopPropagation();
          // ★即座に開かず、種別（散布/密度/等高線/ヒスト）を選ばせる
          setMenu({
            gateId: g.gate.id,
            name: g.gate.name ?? g.gate.id,
            x: ev.clientX,
            y: ev.clientY,
          });
          return;
        }
      }
      if (h && h.handle.startsWith("v") && h.geom.k === "poly") {
        ev.preventDefault();
        ev.stopPropagation();
        // ★数えるのは「角」。補間点は角ではないので勘定に入れない。
        const geom = h.geom;
        const j = Number(h.handle.slice(1));
        if (cornerIdx(geom).length <= 3) {
          push("warning", "多角形は3点未満にできません。");
          return;
        }
        if (geom.corners) {
          const cp = cornerPx(geom, axRef.current, ayRef.current).filter((_, k) => k !== j);
          void commitGeom(h.gateId, straightenPolyPx(cp, axRef.current, ayRef.current));
        } else {
          const pts = geom.pts.filter((_, k) => k !== j);
          void commitGeom(h.gateId, { k: "poly", pts, corners: null });
        }
      }
    };

    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("dblclick", onDbl, true);
    window.addEventListener("contextmenu", onCtx, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("dblclick", onDbl, true);
      window.removeEventListener("contextmenu", onCtx, true);
    };
  }, [
    xChannel,
    yChannel,
    histMode,
    inPlot,
    hitHandle,
    hitGate,
    selectGate,
    finishPoly,
    commitQuadrant,
    commitGeom,
    startDrag,
    setAct,
    push,
  ]);

  // ドラッグ中の move / up は window で拾う（プロット外に出ても切れない）

  // ------------------------------------------------------------------ カーソル
  /** 掴めるものの上に居るときの形（ドラッグ中は下の dragCursor が勝つ）。 */
  const [hoverCursor, setHoverCursor] = useState<GateCursor | null>(null);

  /**
   * ★ドラッグ中の形は `act` から決まる（当たり判定を走らせない）。
   *   掴んだ瞬間の geom は `act.base` にあるので、辺・角の向きもそこから出る。
   */
  const dragCursor: GateCursor | null =
    !act
      ? null
      : act.kind === "move"
        ? "grabbing"
        : act.kind === "handle"
          ? cursorForHandle(act.base.k, act.handle)
          : "crosshair";

  useEffect(() => {
    const el = gRef.current;
    if (!el) return;
    let raf = 0;
    let last: MouseEvent | null = null;

    const evaluate = () => {
      raf = 0;
      const ev = last;
      if (!ev) return;
      // 補正モード中は CompDragLayer が自分のカーソルを持つので触らない（排他）
      if (useCompDragMode.getState().enabled) {
        setHoverCursor(null);
        return;
      }
      // ドラッグ中は dragCursor が決めるので、古いホバーを残さない
      if (actRef.current) {
        setHoverCursor(null);
        return;
      }
      // 作図ツールを選んでいる間は PlotView の rect の crosshair がそのまま正しい
      if (useGateEditStore.getState().tool !== "select") {
        setHoverCursor(null);
        return;
      }
      const p = clientToLocal(el, ev.clientX, ev.clientY);
      if (!p || !inPlot(p)) {
        setHoverCursor(null);
        return;
      }
      // ★ハンドルは「選択中のゲートの分」だけなので安い。hitGate は
      //   1ゲートずつ輪郭を写すので、rAF で1フレーム1回に間引く。
      const h = hitHandle(p);
      if (h) {
        setHoverCursor(cursorForHandle(h.geom.k, h.handle));
        return;
      }
      setHoverCursor(hitGate(p) ? "move" : null);
    };

    const onMove = (ev: MouseEvent) => {
      last = ev;
      if (!raf) raf = requestAnimationFrame(evaluate);
    };
    window.addEventListener("mousemove", onMove, { passive: true });
    return () => {
      window.removeEventListener("mousemove", onMove);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [inPlot, hitHandle, hitGate]);

  /**
   * ★カーソルは `.plot-area` の data 属性で渡す。SVG の描画物は
   *   pointer-events:none なので自分にカーソルを持てず、最前面の当たり判定は
   *   PlotView のズーム用 rect（inline で cursor:crosshair）だからである。
   *   gates.css は **属性が立っている間だけ** その rect のカーソルを
   *   継承に落とす。掴めるものの上とドラッグ中しか立てないので、
   *   軸ラベルの cursor:pointer を奪わない。
   */
  useEffect(() => {
    if (!areaEl) return;
    const c = dragCursor ?? hoverCursor;
    if (c) areaEl.setAttribute("data-gate-cursor", c);
    else areaEl.removeAttribute("data-gate-cursor");
    return () => areaEl.removeAttribute("data-gate-cursor");
  }, [areaEl, dragCursor, hoverCursor]);

  // ------------------------------------------------------------------ キー操作
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (isTypingTarget(ev.target)) return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      // ★補正モード中はゲートのキー操作を止める（排他）。Esc でモードを抜ける。
      //   ドラッグ中の Esc は CompDragLayer が capture で先に食う（＝ここへ来ない）。
      if (useCompDragMode.getState().enabled) {
        if (ev.key === "Escape") {
          ev.preventDefault();
          useCompDragMode.getState().setEnabled(false);
        }
        return;
      }
      const cur = actRef.current;
      if (ev.key === "Escape") {
        // 種別メニューが開いていれば、まずそれを閉じる
        if (menuRef.current) {
          setMenu(null);
          ev.preventDefault();
          return;
        }
        if (cur) {
          cancel();
          ev.preventDefault();
        } else if (tool !== "select") {
          setTool("select");
          ev.preventDefault();
        } else if (selectedGateId) {
          selectGate(null);
        }
        return;
      }
      if (ev.key === "Enter" && cur && cur.kind === "drawPoly") {
        ev.preventDefault();
        finishPoly(cur.pts);
        return;
      }
      if ((ev.key === "Delete" || ev.key === "Backspace") && selectedGateId && !cur) {
        ev.preventDefault();
        const gs = useGateStore.getState().gates;
        const g = gs.find((x) => x.id === selectedGateId);
        // ★四分割は十字ごと（4枚まとめて）消える。確認文にもそう出す
        //   —— 1枚だけ消して残り3枚が「見えないのに数えている」状態を作らない。
            // ★数えるのは **deleteCascadeOf**（親子だけでなく boolean ゲートの
        //   operand 参照もたどる）。descendantsOf は親子しか見ないので、
        //   B = NOT P のような依存を数え落として「1枚」と言いながら2枚消える。
        //   （親の付け替えの循環チェックは親子だけで正しいので、あちらは変えない。）
        const group = quadrantGroupIds(gs, selectedGateId);
        const doomed = new Set<string>();
        for (const id of group) for (const k of deleteCascadeOf(gs, id)) doomed.add(k);
        for (const id of group) doomed.delete(id); // 仲間は「子」ではない
        const kids = doomed.size;
        const what =
          group.length > 1
            ? `四分割ゲート「${g?.name ?? selectedGateId}」を含む十字の ${group.length} 枚`
            : `ゲート「${g?.name ?? selectedGateId}」`;
        const msg = kids
          ? `${what}と子ゲート ${kids} 個を削除します。よろしいですか？`
          : `${what}を削除します。よろしいですか？`;
        if (window.confirm(msg)) void removeGate(selectedGateId);
        return;
      }
      const t = TOOL_KEYS[ev.key.toLowerCase()];
      if (t) {
        ev.preventDefault();
        cancel();
        setTool(t);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cancel, finishPoly, selectedGateId, selectGate, setTool, tool]);

  // 軸・サンプル・モードが変わったら作図を中断する（座標が意味を失う）
  useEffect(() => {
    cancel();
  }, [xChannel, yChannel, sampleId, plotMode, cancel]);

  // ★件数はプロット上のラベルにも出すので、ゲートタブを開かなくても取りに行く。
  //   補正行列が変わったときも取り直す（ゲートは正当に動く。§3.1）。
  useEffect(() => {
    refreshGateCountsIfStale();
  }, [gates, samples, compKey]);

  // ------------------------------------------------------------------ 描画
  /** ドラッグ中は保存済みではなくドラフトを描く。 */
  const draftFor = (d: Drawable): Geom => {
    if (!act) return d.geom;
    if (act.kind === "move") {
      if (act.gateId === d.gate.id) {
        return moveGeom(act.base, act.to.x - act.from.x, act.to.y - act.from.y, ax, ay);
      }
      return d.geom;
    }
    if (act.kind === "handle") {
      if (act.gateId === d.gate.id) {
        return applyHandle(act.base, act.handle, act.cur, ax, ay);
      }
      // 四分割は4枚まとめて動く
      const src = gates.find((g) => g.id === act.gateId);
      if (
        src &&
        d.geom.k === "quad" &&
        gateGroup(src) &&
        gateGroup(src) === gateGroup(d.gate)
      ) {
        const moved = applyHandle(act.base, act.handle, act.cur, ax, ay);
        if (moved.k === "quad") return { ...moved, q: d.geom.q };
      }
      return d.geom;
    }
    return d.geom;
  };

  /**
   * 十字（縦横の線）を引く担当のゲート id。
   *
   * ★以前は「`geom.q === "Q1"` の1枚が引く」ことにしていたが、Q1 を消すと
   *   残る Q2〜Q4 は **線が1本も描かれないまま件数だけ出す** ゲートになり、
   *   画面から掴めない＝直せない・消せない状態が残った。木から Q2 だけを
   *   選んだとき（showAll=off で Q1 が drawables に入らない）も同じ。
   *   そこで「いま描く四分割のうち **先頭の1枚** が引く」に変える。特定の
   *   象限が居ることに依存しない。
   * ★hitGate は4枚に同じ距離を出して先勝ちで拾うので、十字をクリックすると
   *   ここで担当になったのと同じ1枚が選ばれる（描き手と掴み手が一致する）。
   * ★グループ印の無い四分割（旧データ・取込）は1枚で1つの十字として扱う。
   *   束ねる根拠が無いものを束ねると、別々の十字が1本しか描かれなくなる。
   */
  const crossOwners = useMemo(() => {
    const own = new Map<string, string>();
    for (const d of drawables) {
      if (d.geom.k !== "quad") continue;
      const key = gateGroup(d.gate) ?? `solo:${d.gate.id}`;
      if (!own.has(key)) own.set(key, d.gate.id);
    }
    return new Set(own.values());
  }, [drawables]);

  const countsHere = sampleId ? (counts[sampleId] ?? {}) : {};

  /**
   * 選択中のゲートが属する四分割グループ（無ければ null）。
   *
   * ★四分割は4枚で1つの十字。十字を引くのは crossOwners が決めた1枚だけなので、
   *   「選ばれた1枚だけを強調」にすると、Q2 を選んだときに **Q2 のラベルだけ
   *   太くなって肝心の十字は細いまま** になる。1枚選べば4枚とも選択中の
   *   見た目にする（消すのも動かすのも4枚まとめて、という実際の挙動と揃う）。
   * ★グループ印の無い四分割（旧データ・取込）は null 同士で一致させない。
   */
  const selQuadGroup = useMemo(() => {
    const g = gates.find((x) => x.id === selectedGateId);
    return g && g.type === "quadrant" ? gateGroup(g) : null;
  }, [gates, selectedGateId]);

  const labelFor = (g: Gate): string => {
    const c = countsHere[g.id];
    if (!c) return g.name;
    return `${g.name}  ${c.n.toLocaleString()} (${c.pct_parent.toFixed(2)}%)`;
  };

  const renderGate = (d: Drawable) => {
    const geom = draftFor(d);
    const g = d.gate;
    const sel =
      g.id === selectedGateId ||
      (geom.k === "quad" && !!selQuadGroup && gateGroup(g) === selQuadGroup);
    const color = gateColorOf(g, gates);
    const warn = mismatched.has(g.id);
    /**
     * ★表示中の母集団の直下でないゲート（showAll）は大きく落とし、選択中でない
     *   ゲートは軽く落とす。選択中の1枚だけが手前に立たないと、10枚あるときに
     *   どれを編集しているのか分からない。
     * ★掛け算にはしない（0.45 × 0.72 = 0.32 まで沈むと、縁を敷いても
     *   黒背景で消える）。既に落ちているものは落とさず、下限で押さえる。
     */
    const dim = (() => {
      const base = !showAll || (g.parent ?? null) === (plotGateId ?? null) ? 1 : 0.45;
      return sel || !selectedGateId ? base : Math.min(base, 0.75);
    })();
    /** ★破線の優先順位（補正前 > 軸入れ替え）はここ1箇所で決める。 */
    const dash = warn ? "5 3" : d.swapped ? "2 3" : undefined;
    /** 線幅・不透明度は gates.css（.gate-shape / .sel）が持つ。 */
    const cls = sel ? "gate-shape sel" : "gate-shape";
    const nodes: ReactNode[] = [];

    if (geom.k === "quad") {
      const x = vpx(ax, geom.xs);
      const y = vpx(ay, geom.ys);
      // 十字は同じグループで1回だけ描く（担当は crossOwners が決める）
      // ★縁2本を先に、芯2本を後に描く。交互に描くと、縦線の縁が横線の芯を
      //   交点で消してしまう。
      if (crossOwners.has(g.id)) {
        nodes.push(
          <g key="cross">
            <line className="gate-under" x1={x} y1={0} x2={x} y2={height} strokeDasharray={dash} />
            <line className="gate-under" x1={0} y1={y} x2={width} y2={y} strokeDasharray={dash} />
            <line
              className="gate-core"
              x1={x}
              y1={0}
              x2={x}
              y2={height}
              stroke={color}
              strokeDasharray={dash}
            />
            <line
              className="gate-core"
              x1={0}
              y1={y}
              x2={width}
              y2={y}
              stroke={color}
              strokeDasharray={dash}
            />
          </g>,
        );
      }
      const lx = geom.q === "Q1" || geom.q === "Q3" ? x - 6 : x + 6;
      const ly = geom.q === "Q1" || geom.q === "Q2" ? y - 6 : y + 14;
      const anchor = geom.q === "Q1" || geom.q === "Q3" ? "end" : "start";
      if (showLabels) {
        nodes.push(
          <text key="lab" className="gate-label" x={lx} y={ly} textAnchor={anchor} fill={color}>
            {labelFor(g)}
          </text>,
        );
      }
      return (
        <g key={g.id} className={cls} opacity={dim}>
          {nodes}
        </g>
      );
    }

    if (geom.k === "rangeX" || geom.k === "rangeY") {
      const horiz = geom.k === "rangeX";
      const a = horiz ? ax : ay;
      const p0 = Number.isFinite(geom.lo) ? vpx(a, geom.lo) : horiz ? 0 : height;
      const p1 = Number.isFinite(geom.hi) ? vpx(a, geom.hi) : horiz ? width : 0;
      const lo = Math.min(p0, p1);
      const hi = Math.max(p0, p1);
      /** 境界線の位置（縁 → 芯の2周分）。 */
      const edge = (v: number) => ({
        x1: horiz ? v : 0,
        y1: horiz ? 0 : v,
        x2: horiz ? v : width,
        y2: horiz ? height : v,
      });
      return (
        <g key={g.id} className={cls} opacity={dim}>
          <rect
            className="gate-band"
            x={horiz ? lo : 0}
            y={horiz ? 0 : lo}
            width={horiz ? hi - lo : width}
            height={horiz ? height : hi - lo}
            fill={color}
          />
          {[lo, hi].map((v, i) => (
            <line key={`u${i}`} className="gate-under" {...edge(v)} strokeDasharray={dash} />
          ))}
          {[lo, hi].map((v, i) => (
            <line
              key={`c${i}`}
              className="gate-core"
              {...edge(v)}
              stroke={color}
              strokeDasharray={dash}
            />
          ))}
          {showLabels && (
            <text
              className="gate-label"
              x={horiz ? (lo + hi) / 2 : width / 2}
              y={horiz ? 12 : (lo + hi) / 2 - 4}
              textAnchor="middle"
              fill={color}
            >
              {labelFor(g)}
            </text>
          )}
        </g>
      );
    }

    const outline = outlinePx(geom, ax, ay);
    if (!outline) return null;
    const xs = outline.map((p) => p.x).filter(Number.isFinite);
    const ys = outline.map((p) => p.y).filter(Number.isFinite);
    if (!xs.length || !ys.length) return null;
    const lx = Math.min(...xs);
    const ly = Math.min(...ys);

    const d2 = pathD(outline);
    return (
      <g key={g.id} className={cls} opacity={dim}>
        {/* 縁（明るい側）→ 芯（ゲート色）の2枚重ね。片方だけだと、
            白/黒どちらかの描画背景で必ず消える。 */}
        <path className="gate-under" d={d2} fill={color} strokeDasharray={dash} />
        <path className="gate-core" d={d2} stroke={color} strokeDasharray={dash} />
        {showLabels && (
          <text
            className="gate-label"
            x={Math.max(2, Math.min(lx, width - 4))}
            y={Math.max(11, ly - 4)}
            fill={color}
          >
            {warn ? "⚠ " : ""}
            {labelFor(g)}
          </text>
        )}
      </g>
    );
  };

  const renderHandles = () => {
    const d = drawables.find((x) => x.gate.id === selectedGateId && x.editable);
    if (!d) return null;
    if (act && (act.kind === "drawBox" || act.kind === "drawPoly")) return null;
    const geom = draftFor(d);
    const color = gateColorOf(d.gate, gates);
    /*
     * ★下敷き（縁色の面）＋ 本体（縁色の塗り + ゲート色の枠）の2枚重ね。
     *   下敷きが無いと、黒い描画背景ではゲート色の枠線しか残らず、密な
     *   データの上でハンドルが消える。
     * ★`mid` は「小さい丸で描く」印で、**頂点の挿入専用ではない**
     *   （楕円の rot / ctr も mid）。中を抜いた丸にして角（■）と区別する。
     */
    return handlesFor(geom, ax, ay).map((h) =>
      Number.isFinite(h.x) && Number.isFinite(h.y) ? (
        h.mid ? (
          <g key={h.id}>
            <circle className="gate-handle-plate" cx={h.x} cy={h.y} r={MID_R + PLATE_PAD} />
            <circle className="gate-handle mid" cx={h.x} cy={h.y} r={MID_R} stroke={color} />
          </g>
        ) : (
          <g key={h.id}>
            <rect
              className="gate-handle-plate"
              x={h.x - HANDLE_R - PLATE_PAD}
              y={h.y - HANDLE_R - PLATE_PAD}
              width={(HANDLE_R + PLATE_PAD) * 2}
              height={(HANDLE_R + PLATE_PAD) * 2}
              rx={2}
            />
            <rect
              className="gate-handle"
              x={h.x - HANDLE_R}
              y={h.y - HANDLE_R}
              width={HANDLE_R * 2}
              height={HANDLE_R * 2}
              rx={1.5}
              stroke={color}
            />
          </g>
        )
      ) : null,
    );
  };

  /**
   * 作図中のプレビュー。
   * ★「まだゲートではない」ことが分かるように、破線・不透明度を落とし、
   *   色はゲート色ではなく accent にする（gates.css の .gate-preview*）。
   *   確定前のものにデータの色を与えると、既にあるゲートと見分けがつかない。
   * ★ここも縁 → 芯の2枚重ね（白/黒どちらの描画背景でも見える）。
   */
  const renderPreview = () => {
    if (!act) return null;
    if (act.kind === "drawBox") {
      const x = Math.min(act.a.x, act.b.x);
      const y = Math.min(act.a.y, act.b.y);
      const w = Math.abs(act.b.x - act.a.x);
      const h = Math.abs(act.b.y - act.a.y);
      const box = { x, y, width: w, height: h };
      const ell = { cx: x + w / 2, cy: y + h / 2, rx: w / 2, ry: h / 2 };
      return act.tool === "rect" ? (
        <g>
          <rect className="gate-preview-under" {...box} />
          <rect className="gate-preview" {...box} />
        </g>
      ) : (
        <g>
          <ellipse className="gate-preview-under" {...ell} />
          <ellipse className="gate-preview" {...ell} />
        </g>
      );
    }
    if (act.kind === "drawInterval") {
      const lo = Math.min(act.a, act.b);
      const hi = Math.max(act.a, act.b);
      const band = { x: lo, y: 0, width: hi - lo, height };
      return (
        <g>
          <rect className="gate-preview-under" {...band} />
          <rect className="gate-preview" {...band} />
        </g>
      );
    }
    if (act.kind === "drawPoly") {
      const pts = [...act.pts, act.cursor];
      const d =
        `M ${pts[0].x} ${pts[0].y} ` +
        pts.slice(1).map((p) => `L ${p.x} ${p.y}`).join(" ");
      return (
        <g>
          <path className="gate-preview-under" d={`${d} Z`} />
          <path className="gate-preview" d={`${d} Z`} />
          {act.pts.map((p, i) => (
            // ★最初の点は「ここをクリックすると閉じる」目標なので、塗って大きくする。
            <circle
              key={i}
              className={i === 0 ? "gate-preview-pt first" : "gate-preview-pt"}
              cx={p.x}
              cy={p.y}
              r={i === 0 ? 4 : 3}
            />
          ))}
        </g>
      );
    }
    return null;
  };

  // ------------------------------------------------------------ ツールパレット
  /** いま線を引いている途中か（作図中だけツールを塗って知らせる）。 */
  const drawing =
    !!act &&
    (act.kind === "drawBox" || act.kind === "drawPoly" || act.kind === "drawInterval");

  const toolbar =
    host &&
    createPortal(
      <div
        ref={toolbarRef}
        className={inSlot ? "gate-toolbar gate-callout" : "gate-toolbar"}
        /* ★見た目（面・枠・影・寸法）は gates.css。ここに書くのは
             **実測して決まる位置**だけ。色を inline で持つと、テーマを
             切り替えたときにパレットだけ白いままになる。 */
        style={
          inSlot
            ? {
                // ★吹き出しはプロットの左端に合わせる（下向きの突起がプロットを指す）。
                //   インデントした分を幅から引かないと、狭いタイルで右にはみ出して
                //   隣のタイルにかかる。
                marginLeft: Math.max(0, origin.x - 9),
                maxWidth: `calc(100% - ${Math.max(0, origin.x - 9)}px)`,
                pointerEvents: "auto",
              }
            : {
                position: "absolute",
                left: origin.x + 6,
                top: origin.y + 6,
                zIndex: 4,
                pointerEvents: "auto",
              }
        }
      >
        {/* ★構造を変えるときは LayoutView.tsx の注入CSSを見ること。あちらは
             タイル用に「.gate-toolbar の最初の子の div」「その直下の span」
             「label」を名指しで詰める/隠す !important を持っている。
             狭いタイルの収まりは gates.css の .plotview.compact 側だけで
             完結させてあるので、あの上書きが外れても破綻はしない。 */}
        <div className="gate-row" data-drawing={drawing ? "1" : undefined}>
          {/*
            ★モードの切り替え（ゲート作図 ⇄ 補正ドラッグ）。
              同じ場所に置いて「いまどちらか」を1目で分かるようにする。
            ★作図ツールの**外**に置き、ON のときは accent ではなく警戒色にする
              （ON の間は作図が止まるので、7つ目のツールに見えてはいけない）。
          */}
          <button
            type="button"
            className="gate-mode sm"
            aria-pressed={compDrag}
            onClick={() => {
              cancel();
              toggleCompDrag();
            }}
            title={
              compDrag
                ? "補正モードを抜けて通常操作（ゲート作図）に戻る（Esc）"
                : "補正モード: 対角線の右下を縦ドラッグ = S[X→Y]、左上を横ドラッグ = S[Y→X]（ゲート作図は止まる）"
            }
          >
            <Icon name="comp" />
            {/* ★狭いタイルでは gates.css がこの語を隠してアイコンだけにする。 */}
            <span className="gate-mode-text">{compDrag ? "補正モード ON" : "補正モード"}</span>
          </button>
          <span className="sep" />
          {/*
            作図ツールは択一なので隙間なく連結する（.btn-group）。
            ★説明書きは画面に出さない（要望: 表示領域を食うため）。
              ラベルと操作方法は title に全部入れてあるので、そこから読む。
          */}
          <div className="btn-group">
            {(Object.keys(TOOL_LABELS) as GateTool[]).map((t) => {
              const disabled =
                compDrag ||
                (!xChannel && t !== "select") ||
                (histMode &&
                  (t === "rect" || t === "ellipse" || t === "quadrant" || t === "polygon"));
              const key = TOOL_KEY_OF[t];
              return (
                <button
                  key={t}
                  type="button"
                  className="gate-tool sm icon"
                  disabled={disabled}
                  // ★補正モード中は「選択中のツール」も押した見た目にしない（効かないため）
                  aria-pressed={tool === t && !compDrag}
                  aria-label={TOOL_LABELS[t]}
                  title={`${TOOL_LABELS[t]}${key ? `（${key}）` : ""}\n${TOOL_HINTS[t]}`}
                  onClick={() => {
                    cancel();
                    setTool(t);
                  }}
                >
                  <Icon name={TOOL_ICON[t]} />
                </button>
              );
            })}
          </div>
          <span className="sep" />
          <div className="gate-opts">
            <label className="chk" title="表示中の母集団の直下だけでなく全ゲートを描く">
              <input
                type="checkbox"
                checked={showAll}
                onChange={(e) => setShowAll(e.target.checked)}
              />
              全ゲート
            </label>
            <label className="chk" title="ゲート名と件数をプロットの上に出す">
              <input
                type="checkbox"
                checked={showLabels}
                onChange={(e) => setShowLabels(e.target.checked)}
              />
              ラベル
            </label>
          </div>
        </div>
        {mismatched.size > 0 && (
          <div
            className="gate-warn"
            style={{ maxWidth: Math.max(160, width - 20) }}
            title="補正行列を変えると analysis space が変わるのでゲートは正当に動きます（§3.1）。引き直すか、元の行列に戻してください。"
          >
            <Icon name="warning" size={12} />
            {mismatched.size}
            {/* ★狭いタイルでは gates.css がこの文を隠す（件数だけ残る）。
                 段の高さは先に確保されているので、2行目を伸ばせない。 */}
            <span className="gate-warn-text">個のゲートは補正前の設定で引かれています</span>
          </div>
        )}
      </div>,
      host,
    );

  /**
   * ゲートを右クリックしたときに出す「この母集団を何で開くか」のメニュー。
   * ★body に portal して position:fixed で出す。プロットの中に出すと
   *   小さいタイルでは入りきらないし、データの上に被る。
   * ★画面の右端・下端では向きを反転させてはみ出さないようにする。
   */
  const MENU_W = 200;
  const MENU_H = 168;
  /** どのゲートに対する操作かを見せるための色の点。 */
  const menuGate = menu ? (gates.find((g) => g.id === menu.gateId) ?? null) : null;
  const drillMenu =
    menu &&
    createPortal(
      <div
        ref={menuRef}
        /* ★見た目は base.css の .menu（面・影・角丸・出入り）。ここは
             画面端で反転させる**位置の計算**だけを持つ。 */
        className="menu gate-menu"
        role="menu"
        style={{
          position: "fixed",
          left:
            menu.x + MENU_W > window.innerWidth
              ? Math.max(4, menu.x - MENU_W)
              : menu.x,
          top:
            menu.y + MENU_H > window.innerHeight
              ? Math.max(4, menu.y - MENU_H)
              : menu.y,
          minWidth: MENU_W,
        }}
      >
        {/* ★どのゲートに対する操作かを必ず見せる。掘り下げは「右クリックした
             場所の内側で一番小さいゲート」を選ぶので、狙ったものと違うことが
             ある（入れ子の母集団）。名前を出さないと、開いてから気づく。 */}
        <div className="gate-menu-head">
          <span
            className="dot"
            /* ★ゲート色はデータの色なので、ここだけは inline で入れる。 */
            style={menuGate ? { background: gateColorOf(menuGate, gates) } : undefined}
          />
          <span>
            <b>{menu.name}</b>
            の中を開く
          </span>
        </div>
        {(
          [
            ["dot", "散布（Dot）", "dots"],
            ["density", "密度（Density）", "density"],
            ["contour", "等高線（Contour）", "contour"],
            ["hist", "ヒストグラム", "histogram"],
          ] as [PlotMode, string, IconName][]
        ).map(([m, label, icon]) => (
          <button
            key={m}
            type="button"
            className="menu-item"
            role="menuitem"
            onClick={() => {
              const g = menu;
              setMenu(null);
              drillDownRef.current(g.gateId, m);
            }}
          >
            <Icon name={icon} />
            {label}
          </button>
        ))}
      </div>,
      document.body,
    );

  return (
    <>
      {/* 描画物は全て pointer-events:none。入力は window の capture で拾う。 */}
      <g
        ref={gRef}
        className="gate-layer"
        pointerEvents="none"
        /* ★縁の色をこの層の全要素へ流す。実色は描画背景（ユーザー設定）で
             決まるので CSS には書けない（gateCasing を見よ）。 */
        style={{ "--gate-casing": gateCasing(darkPlot) } as CSSProperties}
      >
        <defs>
          <clipPath id={clipId}>
            <rect x={-2} y={-2} width={width + 4} height={height + 4} />
          </clipPath>
        </defs>
        <rect x={0} y={0} width={width} height={height} fill="none" />
        <g clipPath={`url(#${clipId})`}>
          {drawables.map(renderGate)}
          {renderHandles()}
          {renderPreview()}
        </g>
      </g>
      {toolbar}
      {drillMenu}
    </>
  );
}
