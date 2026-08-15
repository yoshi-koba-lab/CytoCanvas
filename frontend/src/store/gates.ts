/**
 * ゲート木（§5.3 / §6 gates[]）。
 *
 * ★頂点は analysis space（§3.1）。表示変換を変えても座標は動かさない。
 * ★ゲートは引いた時点の comp_key を持つ。現在の comp_key と食い違ったら
 *   UI で警告する（scatter だけのゲートは補正の影響を受けないので警告不要）。
 *
 * 実際の描画・ドラッグ編集は後続担当の GateLayer.tsx / GateTree.tsx が
 * このストアを使う。ここは「木の保持 + サーバ同期」だけを持つ。
 */
import { create } from "zustand";
import api from "../api/client.ts";
import type { Gate, GateCounts, GateDeleteResponse } from "../api/types.ts";
import { useUIStore } from "./ui.ts";

type CountsBySample = Record<string, Record<string, GateCounts>>;

interface GateState {
  gates: Gate[];
  counts: CountsBySample; // sample_id -> gate_id -> counts
  selectedGateId: string | null;
  busy: boolean;

  select: (id: string | null) => void;
  setGates: (gates: Gate[]) => void;
  /** サーバが持っているゲート木を取り直す（起動時・ワークスペース読込後）。 */
  load: () => Promise<void>;
  add: (gate: Gate, compKey: string | null) => Promise<void>;
  update: (gate: Gate, compKey: string | null) => Promise<void>;
  remove: (gateId: string) => Promise<void>;
  recompute: (sampleIds: string[], compKey: string | null) => Promise<void>;
}

function mergeCounts(
  prev: CountsBySample,
  gateId: string,
  counts: Record<string, GateCounts>,
): CountsBySample {
  const next: CountsBySample = { ...prev };
  for (const [sid, c] of Object.entries(counts)) {
    next[sid] = { ...(next[sid] ?? {}), [gateId]: c };
  }
  return next;
}

/** 消えたゲートの件数を落とす。 */
function dropCounts(prev: CountsBySample, dead: Set<string>): CountsBySample {
  const next: CountsBySample = {};
  for (const [sid, per] of Object.entries(prev)) {
    const kept: Record<string, GateCounts> = {};
    for (const [gid, c] of Object.entries(per ?? {})) {
      if (!dead.has(gid)) kept[gid] = c;
    }
    next[sid] = kept;
  }
  return next;
}

export const useGateStore = create<GateState>()((set, get) => ({
  gates: [],
  counts: {},
  selectedGateId: null,
  busy: false,

  select: (id) => set({ selectedGateId: id }),
  setGates: (gates) => set({ gates }),

  load: async () => {
    try {
      const res = await api.gates.list();
      set({ gates: res.gates ?? [] });
    } catch (e) {
      useUIStore.getState().pushError(e, "ゲート一覧の取得");
    }
  },

  add: async (gate, compKey) => {
    set({ busy: true });
    try {
      const res = await api.gates.create(gate, compKey);
      set((s) => ({
        gates: [
          ...s.gates.filter((g) => g.id !== res.gate_id),
          { ...gate, id: res.gate_id, comp_key: compKey },
        ],
        counts: mergeCounts(s.counts, res.gate_id, res.counts ?? {}),
        selectedGateId: res.gate_id,
      }));
    } catch (e) {
      useUIStore.getState().pushError(e, "ゲートの作成");
    } finally {
      set({ busy: false });
    }
  },

  update: async (gate, compKey) => {
    set({ busy: true });
    try {
      const res = await api.gates.update(gate, compKey);
      set((s) => ({
        gates: s.gates.map((g) => (g.id === gate.id ? { ...gate, comp_key: compKey } : g)),
        counts: mergeCounts(s.counts, res.gate_id, res.counts ?? {}),
      }));
    } catch (e) {
      useUIStore.getState().pushError(e, "ゲートの更新");
    } finally {
      set({ busy: false });
    }
  },

  remove: async (gateId) => {
    set({ busy: true });
    let res: GateDeleteResponse | null = null;
    try {
      res = await api.gates.remove(gateId);
    } catch (e) {
      useUIStore.getState().pushError(e, "ゲートの削除");
      set({ busy: false });
      return;
    }
    // ★**サーバが実際に消した一覧（deleted）が正**。手元で親子リンクを辿り直すと
    //   boolean ゲート（B = NOT P のように operands でしか P を参照しない段）が
    //   取り残される。サーバは operand の参照ごと消す（backend/api/gates.py の
    //   _descendants + _boolean_refs）ので、残った行は件数が「—」のゴーストになり、
    //   触ると 404。読み直すまで消えない。
    const listed = Array.isArray(res?.deleted)
      ? res.deleted.filter((x): x is string => typeof x === "string" && !!x)
      : [];
    // deleted を返さない古いサーバのときだけ、同じ範囲を手元で組み立てる。
    const dead = listed.length
      ? new Set<string>(listed)
      : deleteCascadeOf(get().gates, gateId);
    dead.add(gateId);
    set((s) => ({
      gates: s.gates.filter((g) => !dead.has(g.id)),
      // 消えたゲートの件数は残さない（id が再利用されたときに古い数字を出さない）。
      counts: dropCounts(s.counts, dead),
      selectedGateId: dead.has(s.selectedGateId ?? "") ? null : s.selectedGateId,
      busy: false,
    }));
  },

  recompute: async (sampleIds, compKey) => {
    if (!get().gates.length) return;
    set({ busy: true });
    try {
      // ★ゲート木はサーバ側にある。gate_ids=null で全ゲートを再計算する。
      const res = await api.gates.recompute({
        sample_ids: sampleIds.length ? sampleIds : null,
        gate_ids: null,
        comp_key: compKey,
      });
      set({ counts: res.counts ?? {} });
      for (const w of res.warnings ?? []) {
        useUIStore.getState().push("warning", `${w.code} ${w.ch ?? ""} ${w.detail ?? ""}`);
      }
    } catch (e) {
      useUIStore.getState().pushError(e, "ゲートの再計算");
    } finally {
      set({ busy: false });
    }
  },
}));

// ---------------------------------------------------------------------------
// 木のヘルパ（GateTree / GateLayer が使う）
// ---------------------------------------------------------------------------
export function childrenOf(gates: Gate[], parent: string | null): Gate[] {
  return gates.filter((g) => (g.parent ?? null) === parent);
}

export function gateById(gates: Gate[], id: string | null): Gate | null {
  if (!id) return null;
  return gates.find((g) => g.id === id) ?? null;
}

/**
 * boolean ゲートが参照している operand のゲート id。
 * ★書き方は "g4" / "!g4" / "~g4" / {gate:"g4", negate:true}
 *   （backend/core/gating.py の _parse_operand と同じ範囲を受ける）。
 */
function booleanRefs(g: Gate): string[] {
  if (String(g.type ?? "").toLowerCase() !== "boolean") return [];
  const raw =
    (g as { operands?: unknown; gates?: unknown }).operands ??
    (g as { gates?: unknown }).gates;
  const list = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
  const out: string[] = [];
  for (const t of list) {
    if (t && typeof t === "object") {
      const o = t as { gate?: unknown; id?: unknown };
      const v = typeof o.gate === "string" ? o.gate : typeof o.id === "string" ? o.id : "";
      if (v) out.push(v);
      continue;
    }
    const s = String(t ?? "").replace(/^[!~\s]+/, "").trim();
    if (s) out.push(s);
  }
  return out;
}

/**
 * そのゲートを消したときに**一緒に消える**ゲートの id（自分自身を含む）。
 *
 * ★親子リンクだけを辿ってはいけない。boolean ゲート（B = NOT P）は operands で
 *   参照しているだけで parent は別の場所を指しうるが、サーバは参照ごと消す
 *   （backend/api/gates.py の _descendants + _boolean_refs）。確認ダイアログの
 *   「子孫 n 件」がここを使わないと、**実際より少ない数**を見せることになる。
 * ★親の付け替え（循環チェック）にこれを使ってはいけない。あちらは
 *   「親子で循環しないか」だけを見るので、operand は無関係。
 */
export function deleteCascadeOf(gates: Gate[], id: string): Set<string> {
  const dead = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of gates) {
      if (dead.has(g.id)) continue;
      const byParent = !!g.parent && dead.has(g.parent);
      const byOperand = booleanRefs(g).some((r) => dead.has(r));
      if (byParent || byOperand) {
        dead.add(g.id);
        grew = true;
      }
    }
  }
  return dead;
}

/**
 * ★comp_key の不整合警告（§3.1）。
 * scatter チャネルだけのゲートは補正の影響を受けないので対象外。
 */
export function compKeyMismatches(
  gates: Gate[],
  currentCompKey: string | null,
  fluorChannels: Set<string>,
): Gate[] {
  return gates.filter((g) => {
    const touchesFluor = (g.channels ?? []).some((c) => fluorChannels.has(c));
    if (!touchesFluor) return false;
    if (!g.comp_key) return false;
    return g.comp_key !== currentCompKey;
  });
}
