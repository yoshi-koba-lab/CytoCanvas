/**
 * ゲートの件数（n / %parent / %total）の取り直し。
 *
 * 件数はサンプル・補正・ゲート木で変わる。どの画面から頼まれても同じ状態を二度数えないよう、
 * 最後に数えた状態を覚えておく。
 */
import { useMemo } from "react";
import api from "../api/client.ts";
import type { Gate, GateCounts, SampleMeta } from "../api/types.ts";
import { dependsOnGroup } from "../lib/gates.ts";
import { useCompStore } from "./comp.ts";
import { useGateStore } from "./gates.ts";
import { useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";

let counted = "";
/** 数えている間にゲートが変わったら、その結果は古い。 */
let turn = 0;

function currentKey(): string {
  const ids = useSessionStore.getState().samples.map((s) => s.sample_id);
  const { gates } = useGateStore.getState();
  const { compKey, groups } = useCompStore.getState();
  const members = gates.some(dependsOnGroup) ? groups.map((g) => `${g.id}:${g.samples.join("+")}`) : [];
  return [ids, compKey ?? "", gates.map((g) => g.id), members].map(String).join("|");
}

/** 全サンプルのゲート件数を取り直す。 */
export async function refreshGateCounts(): Promise<void> {
  counted = currentKey();
  if (!useGateStore.getState().gates.length) return;
  const mine = ++turn;
  useGateStore.setState({ busy: true });
  try {
    const res = await api.gates.recompute({
      sample_ids: useSessionStore.getState().samples.map((s) => s.sample_id),
      gate_ids: null,
      comp_key: useCompStore.getState().compKey,
    });
    if (mine === turn) useGateStore.setState({ counts: res.counts ?? {} });
  } catch (e) {
    useUIStore.getState().pushError(e, "ゲートの再計算");
  } finally {
    if (mine === turn) useGateStore.setState({ busy: false });
  }
}

/** 状態が変わっていれば件数を取り直す。 */
export function refreshGateCountsIfStale(): void {
  if (!useSessionStore.getState().samples.length) return;
  if (!useGateStore.getState().gates.length) return;
  if (currentKey() !== counted) void refreshGateCounts();
}

/**
 * ゲートを変えたときに返ってきた件数を入れる。返ってくるのは頼んだサンプルの分だけなので、
 * 残りがあれば続けて取り直す。
 */
export function takeGateCounts(counts: Record<string, Record<string, GateCounts>>): void {
  turn += 1;
  useGateStore.setState((s) => ({ counts: { ...s.counts, ...counts } }));
  const rest = useSessionStore.getState().samples.some((s) => !(s.sample_id in counts));
  if (rest) {
    void refreshGateCounts();
    return;
  }
  counted = currentKey();
  useGateStore.setState({ busy: false }); // 数えている途中のものは、もう待たない
}

type Counts = Record<string, GateCounts>;

/** サンプルをまとめて描く図のための合計。1つでも数えていないサンプルがあるゲートは、入らない。 */
export function pooledCounts(
  gates: readonly Gate[], counts: Record<string, Counts>, samples: readonly SampleMeta[], pool: readonly string[],
): Counts {
  const whole = samples.filter((s) => pool.includes(s.sample_id)).reduce((n, s) => n + s.n_events, 0);
  const sum = (id: string | null | undefined): number =>
    id ? pool.reduce((n, sid) => n + (counts[sid]?.[id]?.n ?? NaN), 0) : whole;
  const pct = (n: number, of: number) => (of > 0 ? (100 * n) / of : 0);
  return Object.fromEntries(gates.flatMap((g) => {
    const [n, parent] = [sum(g.id), sum(g.parent)];
    return Number.isNaN(n + parent) ? [] : [[g.id, { n, pct_parent: pct(n, parent), pct_total: pct(n, whole) }]];
  }));
}

/** 図に出す件数。`pool` は、まとめて描くサンプル。 */
export function useCountsOf(sampleId: string | null, pool: readonly string[] | null): Counts | undefined {
  const gates = useGateStore((s) => s.gates);
  const all = useGateStore((s) => (pool ? s.counts : null));
  const one = useGateStore((s) => (sampleId && !pool ? s.counts[sampleId] : undefined));
  const samples = useSessionStore((s) => s.samples);
  return useMemo(() => (pool && all ? pooledCounts(gates, all, samples, pool) : one), [gates, all, one, samples, pool]);
}

/** 書類が入れ替わった（同じ名前のサンプルでも中身は別物）。次は必ず数え直す。 */
export function forgetGateCounts(): void {
  counted = "";
  turn += 1;
  useGateStore.setState({ busy: false });
}
