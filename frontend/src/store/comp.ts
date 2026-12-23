/**
 * 補正行列と、それがどのサンプルに掛かっているか。
 *
 * ★行列は「共通」に1つと、分けたグループに1つずつ。ここに読み込んであるのは
 *   そのうちの1つ（`scope`）で、サンプルごとの状態は `applied` を見る。
 * ★comp_key が変わると値そのものが変わるので、ゲートの中の細胞も変わる。
 */
import { create } from "zustand";
import api, { APIError } from "../api/client.ts";
import type {
  CompPutRequest,
  CompPutResponse,
  CompQC,
  CompSource,
  GroupSpec,
  GroupsPayload,
  Provenance,
  SampleGroup,
} from "../api/types.ts";
import { dependsOnGroup } from "../lib/gates.ts";
import { refreshGateCountsIfStale } from "./gateCounts.ts";
import { useGateStore } from "./gates.ts";
import { useUIStore } from "./ui.ts";

export const RAW = "raw";

interface CompState {
  /** 読み込んである行列を使う範囲。グループの id、共通なら null。 */
  scope: string | null;
  channels: string[];
  matrix: number[][];
  provenance: Provenance[][] | null;
  source: CompSource;
  notes: string;
  qc: CompQC | null;
  /** 対照としての役割（lib/controls.ts の Role）。適用したときのもの。 */
  roles: Record<string, string>;

  /** 要求に付ける鍵（グループごとの割り当ても含めた、いまの補正全体）。 */
  compKey: string | null;
  commonKey: string | null;
  groups: SampleGroup[];
  /** {sample_id: 掛かっている行列の鍵。掛かっていなければ "raw"}。 */
  applied: Record<string, string>;
  busy: boolean;

  /** 行列を読み込む。分けていないグループを渡したら、共通のものになる。 */
  load: (scope?: string | null) => Promise<void>;
  /** 応答に付いてきた「どのサンプルに何が掛かっているか」を取り込む。 */
  takeGroups: (p: GroupsPayload | null | undefined) => void;
  /** グループを差し替える（元に戻せる1段）。 */
  setGroups: (groups: GroupSpec[], label: string) => Promise<boolean>;
}

let loads = 0;

/** 補正を分けているグループなら、その id。共通の補正を使うなら null。 */
export const ownScope = (groups: readonly SampleGroup[], id: string | null): string | null =>
  groups.some((g) => g.id === id && g.own_comp) ? id : null;

export const useCompStore = create<CompState>()((set, get) => ({
  scope: null,
  channels: [],
  matrix: [],
  provenance: null,
  source: "none",
  notes: "",
  qc: null,
  roles: {},
  compKey: null,
  commonKey: null,
  groups: [],
  applied: {},
  busy: false,

  load: async (scope = get().scope) => {
    const mine = ++loads;
    let want = scope;
    try {
      const res = await api.comp.get(want).catch((e: unknown) => {
        // グループが無くなった・補正を分けなくなった（元に戻した後など）
        if (!want || !(e instanceof APIError) || (e.status !== 400 && e.status !== 404)) throw e;
        want = null;
        return api.comp.get(null);
      });
      if (mine !== loads) return;
      get().takeGroups(res);
      set({
        scope: want,
        channels: res.channels ?? [],
        matrix: res.matrix ?? [],
        provenance: res.provenance ?? null,
        source: res.source ?? "none",
        notes: res.notes ?? "",
        qc: res.qc ?? null,
        roles: res.roles ?? {},
      });
    } catch (e) {
      const err = useUIStore.getState().pushError(e, "補正行列の取得");
      if (err.kind === "network") set({ compKey: null });
    }
  },

  takeGroups: (p) => {
    if (!p) return;
    const next: Partial<CompState> = {};
    if (p.comp_key !== undefined) next.compKey = p.comp_key;
    if (p.common_key !== undefined) next.commonKey = p.common_key;
    if (p.groups) next.groups = p.groups;
    if (p.applied) next.applied = p.applied;
    set(next);
  },

  setGroups: async (groups, label) => {
    set({ busy: true });
    try {
      const res = await api.groups.put({ groups, label });
      get().takeGroups(res);
      // 無くなったグループだけのゲートは、サーバが書き直している
      if (useGateStore.getState().gates.some(dependsOnGroup)) await useGateStore.getState().load();
      refreshGateCountsIfStale();
      return true;
    } catch (e) {
      useUIStore.getState().pushError(e, "グループの変更");
      return false;
    } finally {
      set({ busy: false });
    }
  },
}));

// ---------------------------------------------------------------------------
// サンプルから見た補正
// ---------------------------------------------------------------------------
export function groupOf(
  groups: readonly SampleGroup[],
  sampleId: string | null | undefined,
): SampleGroup | null {
  return groups.find((g) => !!sampleId && g.samples.includes(sampleId)) ?? null;
}

/** そのサンプルに使うと決めた行列の鍵（列が足りず掛かっていないこともある）。 */
export function chosenKey(s: CompState, sampleId: string | null | undefined): string | null {
  const g = groupOf(s.groups, sampleId);
  return g?.own_comp ? g.comp_key : s.commonKey;
}

/** そのサンプルに補正が掛かっているか。 */
export function isCompensated(s: CompState, sampleId: string | null | undefined): boolean {
  return !!sampleId && (s.applied[sampleId] ?? RAW) !== RAW;
}

/** いま使われている行列の鍵（共通 + グループごと）。 */
export function keysInUse(s: CompState): Set<string | null> {
  return new Set([s.commonKey, ...s.groups.filter((g) => g.own_comp).map((g) => g.comp_key)]);
}

// ---------------------------------------------------------------------------
// 適用
// ---------------------------------------------------------------------------

/**
 * 行列を差し替える。通ったら、読み込んである行列もそれに揃える。
 * ★行列は全体を差し替えるので、`expected_comp_key` を付けて「この行列を見て
 *   決めた」ことを伝える。その間に変わっていたら 409 で断られる。
 */
export async function putMatrix(req: CompPutRequest): Promise<CompPutResponse> {
  const res = await api.comp.put(req);
  const st = useCompStore.getState();
  st.takeGroups(res);
  loads += 1; // 行き違いで古い行列が後から届いても、上書きさせない
  const none = req.matrix == null;
  useCompStore.setState({
    scope: req.group ?? null,
    channels: none ? [] : [...(req.channels ?? [])],
    matrix: none ? [] : (req.matrix ?? []).map((r) => [...r]),
    provenance: none ? null : (req.provenance ?? null),
    source: none ? "none" : req.source,
    notes: req.notes ?? "",
    qc: res.qc ?? null,
    ...(req.roles ? { roles: req.roles } : {}),
  });
  refreshGateCountsIfStale();
  return res;
}

// ---------------------------------------------------------------------------
// プロットの上のドラッグで合わせる
// ★ゲート作図とは排他。ON の間、GateLayer は入力を一切拾わない。
// ---------------------------------------------------------------------------
interface CompDragModeState {
  enabled: boolean;
  setEnabled: (v: boolean) => void;
  toggle: () => void;
}

export const useCompDragMode = create<CompDragModeState>()((set) => ({
  enabled: false,
  setEnabled: (enabled) => set({ enabled }),
  toggle: () => set((s) => ({ enabled: !s.enabled })),
}));

/** 補正メモに書くドラッグ調整の行の頭（同じ行を積み増さないための目印）。 */
export const DRAG_NOTE_PREFIX = "ドラッグ補正:";

/**
 * 出所の記録が無い行列の、出所の既定。
 * ★手で決めていないマスは "default" にする（本当に手で合わせたマスが埋もれないように）。
 */
export function defaultProvenance(n: number, source: CompSource): Provenance[][] {
  const off: Provenance =
    source === "file_spillover" ? "file" : source === "measured" ? "measured" : "default";
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => (i === j ? "self" : off)),
  );
}

export interface CompDragCommit {
  /** この行列を使う範囲（/api/comp/drag-source が返したもの）。 */
  group?: string | null;
  /** 行列のチャネル順（同上）。 */
  channels: string[];
  /** 起点の行列（同上）。無補正のときは単位行列が来る。 */
  baseMatrix: number[][];
  /** 送り出す色素の行 / 受ける検出器の列。 */
  row: number;
  col: number;
  /** 確定した S[row][col]。 */
  value: number;
  /** ドラッグ前の値（メモに残す）。 */
  before: number;
}

/**
 * ドラッグで決めた1マスを、出所「手入力」として適用する。
 * ★ほかのマスと、その出所は触らない。
 */
export async function applyCompDragEntry(c: CompDragCommit): Promise<string | null> {
  const ui = useUIStore.getState();
  const group = c.group ?? null;
  const n = c.channels.length;
  if (!n || c.row < 0 || c.col < 0 || c.row >= n || c.col >= n) return null;
  // 出所とメモを引き継ぐために、触る行列を読み込んでおく
  if (useCompStore.getState().scope !== group) await useCompStore.getState().load(group);
  const st = useCompStore.getState();

  const matrix = c.baseMatrix.map((r) => [...r]);
  matrix[c.row]![c.col] = c.value;

  // 出所は、チャネルの並びが同じときだけ引き継ぐ
  const same = st.channels.length === n && st.channels.every((v, i) => v === c.channels[i]);
  const prov: Provenance[][] =
    same && st.provenance?.length === n
      ? st.provenance.map((r) => [...r])
      : defaultProvenance(n, same ? st.source : "none");
  prov[c.row]![c.col] = "manual";

  const from = c.channels[c.row]!;
  const to = c.channels[c.col]!;
  // ★置き換えるのは同じ組の行だけ。ほかの組を手で合わせた記録は残す。
  //   （目印に "=" まで入れるのは "PE-A" と "PE-A2" を取り違えないため）
  const marker = `${DRAG_NOTE_PREFIX} ${from} → ${to} =`;
  const notes = [
    ...st.notes.split("\n").filter((l) => l.trim() && !l.startsWith(marker)),
    `${marker} ${c.value.toFixed(4)}（前 ${c.before.toFixed(4)}／手入力）`,
  ].join("\n");

  useCompStore.setState({ busy: true });
  try {
    const res = await putMatrix({
      channels: c.channels,
      matrix,
      source: "manual",
      notes,
      provenance: prov,
      qc: null, // 前の行列で測った残差は、もう当てはまらない
      group,
      expected_comp_key: st.compKey,
    });
    ui.push("info", `${from} → ${to}: ${c.before.toFixed(4)} → ${c.value.toFixed(4)}`);
    return res.comp_key;
  } catch (e) {
    if (e instanceof APIError && e.status === 409) {
      ui.push("warning", "その間に補正が変わったので、適用しませんでした。もう一度合わせてください。");
      await useCompStore.getState().load(group);
    } else {
      ui.pushError(e, "補正の適用");
    }
    return null;
  } finally {
    useCompStore.setState({ busy: false });
  }
}
