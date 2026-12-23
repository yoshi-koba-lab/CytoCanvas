/**
 * 統計の表の値。サンプル × 母集団 × 列ごとに覚えておき、足りない分だけをサーバに頼む。
 * ゲートや補正を変えると、変わった母集団の分だけが取り直しになる。
 */
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import api from "../api/client.ts";
import type { FitRequest, Gate, PopulationStats, SampleGroup, SampleMeta, StatsRow } from "../api/types.ts";
import { fitRequest, fitStat } from "../lib/fit.ts";
import type { FitModel } from "../lib/fit.ts";
import { gateMaps, populationKey } from "../lib/gates.ts";
import { STATS } from "../lib/statistics.ts";
import { RAW, useCompStore } from "./comp.ts";
import { useGateStore } from "./gates.ts";
import { useSessionStore } from "./session.ts";
import type { StatColumn } from "./statsTable.ts";
import { useUIStore } from "./ui.ts";

/** 1回に頼むサンプルの数と、同時に頼む数。 */
const BATCH = 6;
const AT_ONCE = 3;
/** 覚えておく数。超えたら捨てて取り直す。 */
const MAX_KEPT = 200_000;

type Cell = PopulationStats | null;

const counts = new Map<string, number | null>();
const cells = new Map<string, Cell>();
/** 当てはめの値（できなければ null）。 */
const fits = new Map<string, Record<string, number | null> | null>();
/** 頼んで失敗したもの。条件が変わるまで、頼み直さない。 */
const failed = new Set<string>();
/** 頼んで、まだ返ってきていないもの。 */
const pending = new Set<string>();
/** その値を、いま頼む必要があるか。 */
const missing = (k: string) =>
  !counts.has(k) && !cells.has(k) && !fits.has(k) && !failed.has(k) && !pending.has(k);
/** 母集団の見分け（長い文字列）を、短い番号にする。 */
const names = new Map<string, number>();
const short = (s: string) => {
  let n = names.get(s);
  if (n === undefined) names.set(s, (n = names.size));
  return n;
};

const useTick = create<{ version: number; busy: boolean }>()(() => ({ version: 0, busy: false }));

/** 忘れた回数。それより前に頼んだ分の返事は、捨てる。 */
let epoch = 0;

/** 書類が入れ替わった（同じ名前のサンプルでも中身は別物）。 */
export function forgetStats(): void {
  epoch += 1;
  counts.clear();
  cells.clear();
  fits.clear();
  failed.clear();
  pending.clear();
  names.clear();
  plan = [];
  useTick.setState((s) => ({ version: s.version + 1 }));
}

// ---------------------------------------------------------------------------
// 何が要るか
// ---------------------------------------------------------------------------
interface Keys {
  count: (sampleId: string, gateId: string | null) => string;
  cell: (sampleId: string, gateId: string | null, channel: string) => string;
  fit: (sampleId: string, gateId: string | null, channel: string, model: FitModel) => string;
}

function keysFor(gatesOf: ReturnType<typeof gateMaps>, applied: Record<string, string>): Keys {
  // 形がサンプルで違わなければ、gatesOf は同じ Map を返す（鍵を作るのは1度で済む）
  const made = new Map<ReadonlyMap<string, Gate>, Map<string | null, number>>();
  const pop = (sid: string, id: string | null) => {
    const byId = gatesOf(sid);
    let pops = made.get(byId);
    if (!pops) made.set(byId, (pops = new Map()));
    let n = pops.get(id);
    if (n === undefined) pops.set(id, (n = short(populationKey(byId, id))));
    return n;
  };
  const count = (sid: string, gid: string | null) => `${sid}\n${applied[sid] ?? RAW}\n${pop(sid, gid)}`;
  const cell = (sid: string, gid: string | null, ch: string) => `${count(sid, gid)}\n${ch}`;
  return {
    count, cell,
    // 位置をほかのサンプルで決めるなら、そのサンプルの集団が変わっても、答えが変わる
    fit: (sid, gid, ch, { kind, at, like }) =>
      `${cell(sid, gid, ch)}\n${kind}\n${at ?? ""}\n${at === null && like ? count(like, gid) : ""}`,
  };
}

/** 当てはめから出す列なら、当てはめるものと、その中の値の名前。 */
function fitOf(c: StatColumn): { model: FitModel; value: string } | null {
  const s = fitStat(c.stat);
  return s && { model: { kind: s.kind, at: c.ref?.at ?? null, like: c.ref?.like ?? null }, value: s.value };
}

/** その列の値に要る母集団（件数だけのもの）と、列ごとの統計。 */
function needsOf(c: StatColumn, gates: ReadonlyMap<string, Gate>): { count: (string | null)[]; channel: string | null } {
  if (STATS[c.stat].channel) return { count: [], channel: c.channel };
  const base = c.stat === "pct_parent" ? (gates.get(c.gateId ?? "")?.parent ?? null)
    : c.stat === "pct_of" ? c.of
      : null;
  return { count: c.stat === "n" ? [c.gateId] : [c.gateId, base], channel: null };
}

/** そのサンプルに、その列があるか。 */
type HasChannel = (sampleId: string, channel: string) => boolean;

function channelsOf(samples: readonly SampleMeta[]): HasChannel {
  const by = new Map(samples.map((s) => [s.sample_id, new Set(s.channels.map((c) => c.name))]));
  return (sid, ch) => by.get(sid)?.has(ch) ?? false;
}

interface Job {
  samples: string[];
  gates: string[];
  root: boolean;
  channels: string[];
}

/** 当てはめの値を頼む分。 */
interface FitJob {
  samples: string[];
  gate: string | null;
  channel: string;
  model: FitModel;
}

const inBatches = (samples: readonly string[]): string[][] =>
  Array.from({ length: Math.ceil(samples.length / BATCH) }, (_, i) => samples.slice(i * BATCH, (i + 1) * BATCH));

function fitJobsFor(
  sampleIds: readonly string[], columns: readonly StatColumn[], keys: Keys, has: HasChannel,
): FitJob[] {
  const seen = new Set<string>();
  return columns.flatMap((c) => {
    const model = fitOf(c)?.model;
    if (!model) return [];
    const samples = sampleIds.filter((sid) => {
      const k = keys.fit(sid, c.gateId, c.channel!, model);
      if (!has(sid, c.channel!) || seen.has(k) || !missing(k)) return false;
      seen.add(k); // 1回の当てはめで、いくつもの列が埋まる
      return true;
    });
    return inBatches(samples).map((part) => ({ samples: part, gate: c.gateId, channel: c.channel!, model }));
  });
}

/** 足りない分を、まとめて頼める形に分ける。 */
function jobsFor(
  sampleIds: readonly string[],
  columns: readonly StatColumn[],
  gates: readonly Gate[],
  keys: Keys,
  has: HasChannel,
): Job[] {
  const byId = new Map(gates.map((g) => [g.id, g]));
  /** 頼み方（列の組）→ 母集団 → 足りないサンプル。 */
  const byChannels = new Map<string | null, Map<string | null, Set<string>>>();
  const want = (channel: string | null, gate: string | null, sid: string) => {
    let g = byChannels.get(channel);
    if (!g) byChannels.set(channel, (g = new Map()));
    const s = g.get(gate);
    if (s) s.add(sid);
    else g.set(gate, new Set([sid]));
  };
  for (const c of columns) {
    if (fitOf(c)) continue;
    const { count, channel } = needsOf(c, byId);
    for (const sid of sampleIds) {
      for (const gid of count) {
        if (missing(keys.count(sid, gid))) want(null, gid, sid);
      }
      if (channel && has(sid, channel) && missing(keys.cell(sid, c.gateId, channel))) want(channel, c.gateId, sid);
    }
  }
  /** 同じ母集団・同じサンプルの列は、一緒に頼む。 */
  const merged = new Map<string, { gates: (string | null)[]; samples: string[]; channels: string[] }>();
  for (const [channel, pops] of byChannels) {
    const bySamples = new Map<string, { gates: (string | null)[]; samples: string[] }>();
    for (const [gate, sids] of pops) {
      const samples = [...sids];
      const k = samples.join("\n");
      const e = bySamples.get(k);
      if (e) e.gates.push(gate);
      else bySamples.set(k, { gates: [gate], samples });
    }
    for (const [k, e] of bySamples) {
      const key = channel === null ? `#${k}` : `${e.gates.join("\t")}#${k}`;
      const m = merged.get(key);
      if (m && channel !== null) m.channels.push(channel);
      else merged.set(key, { ...e, channels: channel === null ? [] : [channel] });
    }
  }
  return [...merged.values()].flatMap(({ gates: pops, samples, channels }) => inBatches(samples).map((part) => ({
    samples: part,
    gates: pops.filter((g): g is string => g !== null),
    root: pops.includes(null),
    channels,
  })));
}

// ---------------------------------------------------------------------------
// 頼む
// ---------------------------------------------------------------------------
let plan: (Job | FitJob)[] = [];
let workers = 0;
/** 頼んだ時点の条件（返ってきたものを、どこに入れるか）。 */
let now: { keys: Keys; compKey: string | null } | null = null;

interface Task {
  /** 頼む値の鍵。 */
  asked: string[];
  /** 頼んで、返ってきた値をしまう関数を返す。 */
  get: () => Promise<() => void>;
}

function statsTask(job: Job, keys: Keys, compKey: string | null): Task {
  const pops = [...(job.root ? [null] : []), ...job.gates];
  return {
    asked: job.samples.flatMap((sid) => pops.flatMap((gid) =>
      job.channels.length ? job.channels.map((ch) => keys.cell(sid, gid, ch)) : [keys.count(sid, gid)])),
    get: async () => {
      const res = await api.stats.query({
        sample_ids: job.samples, gate_ids: job.gates, include_root: job.root,
        channels: job.channels, comp_key: compKey,
      });
      const rows = new Map((res.rows ?? []).map((r: StatsRow) => [`${r.sample_id}\n${r.gate_id ?? ""}`, r]));
      return () => {
        for (const sid of job.samples) {
          for (const gid of pops) {
            const r = rows.get(`${sid}\n${gid ?? ""}`);
            counts.set(keys.count(sid, gid), r?.n ?? null);
            for (const ch of job.channels) cells.set(keys.cell(sid, gid, ch), r?.channels[ch] ?? null);
          }
        }
      };
    },
  };
}

function fitTask({ samples, gate, channel, model }: FitJob, keys: Keys, compKey: string | null): Task {
  const key = (sid: string) => keys.fit(sid, gate, channel, model);
  return {
    asked: samples.map(key),
    get: async () => {
      const ask: FitRequest = fitRequest(model);
      const { rows } = await api.stats.fits({ sample_ids: samples, gate_id: gate, channel, model: ask, comp_key: compKey });
      return () => {
        for (const r of rows) fits.set(key(r.sample_id), r.values);
      };
    },
  };
}

async function work(): Promise<void> {
  workers += 1;
  useTick.setState({ busy: true });
  try {
    for (let job = plan.shift(); job; job = plan.shift()) {
      const { keys, compKey } = now!;
      const mine = epoch;
      const { asked, get } = "model" in job ? fitTask(job, keys, compKey) : statsTask(job, keys, compKey);
      for (const k of asked) pending.add(k);
      try {
        const take = await get();
        if (mine !== epoch) continue;
        take();
      } catch (e) {
        if (mine !== epoch) continue;
        for (const k of asked) failed.add(k);
        useUIStore.getState().pushError(e, "統計の計算");
      }
      for (const k of asked) pending.delete(k);
      useTick.setState((s) => ({ version: s.version + 1 }));
    }
  } finally {
    workers -= 1;
    if (!workers) useTick.setState({ busy: false });
  }
}

// ---------------------------------------------------------------------------
/** 表の値を決めるもの。 */
export interface StatsInput {
  samples: readonly SampleMeta[];
  gates: Gate[];
  groups: readonly SampleGroup[];
  /** サンプルごとの、効いている補正。 */
  applied: Record<string, string>;
  compKey: string | null;
}

/** undefined = 計算中、null = 出せない（列が無い・0 で割る）。 */
export type StatValue = (sampleId: string, c: StatColumn) => number | null | undefined;

/** `request` は足りない分を頼む。`get` は、いま分かっている値。 */
export function statsReader({ samples, gates, groups, applied, compKey }: StatsInput) {
  const keys = keysFor(gateMaps(gates, groups), applied);
  const has = channelsOf(samples);
  const byId = new Map(gates.map((g) => [g.id, g]));
  const request = (columns: readonly StatColumn[]) => {
    if (counts.size + cells.size + fits.size > MAX_KEPT) forgetStats();
    failed.clear();
    now = { keys, compKey };
    const ids = samples.map((s) => s.sample_id);
    plan = [...jobsFor(ids, columns, gates, keys, has), ...fitJobsFor(ids, columns, keys, has)];
    while (workers < AT_ONCE && plan.length) void work();
  };
  const get: StatValue = (sid, c) => {
    const fit = fitOf(c);
    if (fit) {
      const k = keys.fit(sid, c.gateId, c.channel!, fit.model);
      if (!has(sid, c.channel!) || failed.has(k)) return null;
      const values = fits.get(k);
      return values === undefined ? undefined : (values?.[fit.value] ?? null);
    }
    const { count, channel } = needsOf(c, byId);
    if (channel) {
      const k = keys.cell(sid, c.gateId, channel);
      if (!has(sid, channel) || failed.has(k)) return null;
      const s = cells.get(k);
      return s === undefined ? undefined : (s?.[c.stat as keyof PopulationStats] ?? null);
    }
    const [n, base] = count.map((gid) => {
      const k = keys.count(sid, gid);
      return failed.has(k) ? null : counts.get(k);
    });
    if (n == null || c.stat === "n") return n;
    return base == null ? base : base > 0 ? (100 * n) / base : null;
  };
  return { request, get };
}

/** 表に要る値をそろえる。足りない分は、頼んで届いたところから埋まる。 */
export function useStatsValues(columns: readonly StatColumn[]): { get: StatValue; busy: boolean } {
  const samples = useSessionStore((s) => s.samples);
  const gates = useGateStore((s) => s.gates);
  const groups = useCompStore((s) => s.groups);
  const applied = useCompStore((s) => s.applied);
  const compKey = useCompStore((s) => s.compKey);
  const { version, busy } = useTick();
  const reader = useMemo(
    () => statsReader({ samples, gates, groups, applied, compKey }),
    [samples, gates, groups, applied, compKey],
  );
  useEffect(() => reader.request(columns), [reader, columns]);
  // 値が届くたびに作り直す（使う側が、変わったことに気づけるように）
  return useMemo(() => ({ get: (...a: Parameters<StatValue>) => reader.get(...a), busy, version }), [reader, busy, version]);
}
