/**
 * 補正の画面の作業中の状態（まだ適用していない行列・単染色の割り当て・測った値）。
 *
 * ★行列ごと（共通・グループごと）に分けて持つ。画面を閉じても残し、書類が
 *   入れ替わったら捨てる（別の実験の s1 を、前の実験の s1 と取り違えないため）。
 */
import { create } from "zustand";
import api, { APIError } from "../api/client.ts";
import type {
  CompControlSpec,
  CompQC,
  CompSource,
  PerControlReport,
  Provenance,
  SampleMeta,
} from "../api/types.ts";
import { UNSTAINED, detectorsOf, tubeName } from "../lib/controls.ts";
import type { Role } from "../lib/controls.ts";
import { RAW, defaultProvenance, putMatrix, useCompStore } from "./comp.ts";
import { useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";

/** 行列1つ分。`matrix[行][列]` は、行の色素が列の検出器に漏れる割合。 */
export interface Matrix {
  channels: string[];
  matrix: number[][];
  prov: Provenance[][];
  source: CompSource;
  notes: string;
}

export const EMPTY_MATRIX: Matrix = { channels: [], matrix: [], prov: [], source: "none", notes: "" };

export interface EstParams {
  /** 陽性と陰性の自家蛍光を、散乱でそろえてから比べるか。 */
  method: "af_matched" | "classical";
  row_estimator: "regress" | "median_shift";
  /** null = 自動（core/compfit.py の compute_from_controls）。 */
  snr_min: number | null;
  brightness_min: number;
  /** 単染色で測れない組み合わせに使う値。 */
  merge_with: "file_spillover" | "none";
}

export const DEFAULT_PARAMS: EstParams = {
  method: "af_matched",
  row_estimator: "regress",
  snr_min: null,
  brightness_min: 10,
  merge_with: "file_spillover",
};

/** 単染色から測った結果。 */
export interface Measurement {
  /** 何から測ったか（対照・土台・設定）。同じなら測り直さない。 */
  key: string;
  label: string;
  channels: string[];
  /** 測れた値（測れなかったマスは 0）。 */
  measured: number[][];
  /** 測れなかったマスを土台で埋めたもの。 */
  merged: number[][];
  prov: Provenance[][];
  perControl: PerControlReport[];
  qc: CompQC | null;
}

export interface ScopeWork {
  /** まだ適用していない行列。`of` は、もとにした適用中の行列の鍵。 */
  draft: (Matrix & { of: string }) | null;
  /** 新しい順。先頭が、いまの割り当てと設定で測ったもの。 */
  runs: Measurement[];
  /** 自分で選んだ役割（選んでいないサンプルは名前から決める）。 */
  picked: Record<string, Role>;
  /** ファイルの行列を使うときの、もとのサンプル。 */
  base: string | null;
}

const EMPTY_WORK: ScopeWork = { draft: null, runs: [], picked: {}, base: null };
const MAX_RUNS = 4;

interface CompWorkState {
  scopes: Record<string, ScopeWork>;
  params: EstParams;
  setParams: (p: Partial<EstParams>) => void;
}

export const useCompWork = create<CompWorkState>()((set) => ({
  scopes: {},
  params: DEFAULT_PARAMS,
  setParams: (p) => set((s) => ({ params: { ...s.params, ...p } })),
}));

const slot = (scope: string | null): string => scope ?? "";

export const workOf = (s: CompWorkState, scope: string | null): ScopeWork =>
  s.scopes[slot(scope)] ?? EMPTY_WORK;

export function patchWork(scope: string | null, p: Partial<ScopeWork>): void {
  useCompWork.setState((s) => ({
    scopes: { ...s.scopes, [slot(scope)]: { ...workOf(s, scope), ...p } },
  }));
}

/** 書類が入れ替わった。 */
export function resetCompWork(): void {
  useCompWork.setState({ scopes: {} });
}

type CompData = ReturnType<typeof useCompStore.getState>;

/** その範囲で適用中の行列の鍵。 */
export function scopeKey(comp: CompData, scope: string | null): string {
  if (scope === null) return comp.commonKey ?? RAW;
  return comp.groups.find((g) => g.id === scope)?.comp_key ?? RAW;
}

/** いま画面に出す行列（未適用の編集があればそれ、無ければ適用中のもの）。 */
export function shownMatrix(comp: CompData, work: ScopeWork): Matrix {
  if (work.draft && work.draft.of === scopeKey(comp, comp.scope)) return work.draft;
  const n = comp.channels.length;
  if (!n || comp.matrix.length !== n) return { ...EMPTY_MATRIX, notes: comp.notes };
  return {
    channels: comp.channels,
    matrix: comp.matrix,
    prov: comp.provenance?.length === n ? comp.provenance : defaultProvenance(n, comp.source),
    source: comp.source,
    notes: comp.notes,
  };
}

export const isDirty = (comp: CompData, work: ScopeWork): boolean =>
  !!work.draft && work.draft.of === scopeKey(comp, comp.scope);

// ---------------------------------------------------------------------------
// 編集
// ---------------------------------------------------------------------------
function edit(f: (m: Matrix) => Matrix | null): void {
  const comp = useCompStore.getState();
  const scope = comp.scope;
  const next = f(shownMatrix(comp, workOf(useCompWork.getState(), scope)));
  if (next) patchWork(scope, { draft: { ...next, of: scopeKey(comp, scope) } });
}

/** 1マスだけ決める。対角（1.0）は動かさない。 */
export function setCell(i: number, j: number, v: number, prov: Provenance = "manual"): void {
  if (i === j || !Number.isFinite(v)) return;
  edit((m) => {
    if (m.matrix[i]?.[j] === undefined) return null;
    // 触った行だけ作り直す（ほかの行は描き直さなくて済む）
    const matrix = [...m.matrix];
    const p = [...m.prov];
    matrix[i] = [...matrix[i]!];
    p[i] = [...p[i]!];
    matrix[i]![j] = v;
    p[i]![j] = prov;
    return { ...m, matrix, prov: p, source: m.source === "none" ? "manual" : m.source };
  });
}

export function setNotes(notes: string): void {
  edit((m) => (m.notes === notes ? null : { ...m, notes }));
}

/** 未適用の編集を捨てて、適用中の行列に戻す。 */
export function discardDraft(): void {
  patchWork(useCompStore.getState().scope, { draft: null });
}

/** そのファイルに記録されている行列を使う。 */
export function takeFileMatrix(sample: SampleMeta): void {
  const sp = sample.spillover;
  if (!sp?.names.length) return;
  edit(() => ({
    channels: [...sp.names],
    matrix: sp.matrix.map((r) => [...r]),
    prov: defaultProvenance(sp.names.length, "file_spillover"),
    source: "file_spillover",
    notes: `${tubeName(sample)} に記録されている行列`,
  }));
  patchWork(useCompStore.getState().scope, { base: sample.sample_id });
}

/** 漏れ込みをすべて 0 にした行列から、手で入れていく。 */
export function startFromZero(sample: SampleMeta | null): void {
  const channels = detectorsOf(sample).map((c) => c.name);
  if (!channels.length) return;
  edit(() => ({
    channels,
    matrix: channels.map((_, i) => channels.map((__, j) => (i === j ? 1 : 0))),
    prov: defaultProvenance(channels.length, "none"),
    source: "manual",
    notes: "",
  }));
}

/** 測って裏づけのあったマスの数。 */
export const measuredCount = (run: Measurement): number =>
  run.prov.flat().filter((p) => p === "measured").length;

/** 単染色で測った値を使う（測れなかったマスは土台の値）。 */
export function adoptMeasurement(run: Measurement): void {
  const n = measuredCount(run);
  edit(() => ({
    channels: [...run.channels],
    matrix: run.merged.map((r) => [...r]),
    prov: run.prov.map((r) => [...r]),
    source: run.prov.flat().includes("file") ? "merged" : "measured",
    notes: `単染色で測った値 ${n} マス（${run.label}）`,
  }));
}

/** 行列 `src`（`from` の並び）を `to` の並びに読み替える。無いマスは null。 */
export function aligned(
  src: number[][] | null | undefined,
  from: readonly string[],
  to: readonly string[],
): (number | null)[][] {
  const at = to.map((c) => from.indexOf(c));
  return at.map((i) =>
    at.map((j) => {
      const v = i >= 0 && j >= 0 ? src?.[i]?.[j] : undefined;
      return v === undefined || !Number.isFinite(v) ? null : v;
    }),
  );
}

// ---------------------------------------------------------------------------
// 測る
// ---------------------------------------------------------------------------
export function controlsOf(roles: Readonly<Record<string, Role>>): {
  controls: CompControlSpec[];
  unstained: string | null;
} {
  const controls: CompControlSpec[] = [];
  let unstained: string | null = null;
  for (const [sample_id, role] of Object.entries(roles)) {
    if (role === UNSTAINED) unstained = sample_id;
    else if (role) controls.push({ sample_id, primary_channel: role });
  }
  return { controls, unstained };
}

const METHOD = { af_matched: "自家蛍光をそろえる", classical: "陽性と陰性の差" } as const;
const ROW = { regress: "回帰", median_shift: "中央値" } as const;
const paramsLabel = (p: EstParams): string =>
  [METHOD[p.method], ROW[p.row_estimator], ...(p.snr_min ? [`S/N ${p.snr_min} 以上`] : [])].join("・");

/** 何から測るか。変わったときだけ測り直す。 */
export function measureKey(
  roles: Readonly<Record<string, Role>>,
  base: string | null,
  params: EstParams,
): string {
  const used = Object.entries(roles).filter(([, r]) => r).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([used, params.merge_with === "none" ? null : base, params]);
}

/**
 * 単染色から測る。結果は控えるだけで、行列は変えない。
 * 同じ割り当てと設定で測ったものがあれば、それを返す。
 */
export async function measure(
  scope: string | null,
  roles: Readonly<Record<string, Role>>,
  base: string | null,
  signal?: AbortSignal,
): Promise<Measurement | null> {
  const { controls, unstained } = controlsOf(roles);
  if (!controls.length) return null;
  const params = useCompWork.getState().params;
  const key = measureKey(roles, base, params);
  const runs = workOf(useCompWork.getState(), scope).runs;
  const hit = runs.find((r) => r.key === key);
  if (hit) {
    if (runs[0] !== hit) patchWork(scope, { runs: [hit, ...runs.filter((r) => r !== hit)] });
    return hit;
  }
  const res = await api.comp.estimate(
    {
      controls,
      unstained_sample_id: unstained,
      base_sample_id: base,
      group: scope,
      ...params,
      apply: false,
    },
    { signal, timeoutMs: 180_000 },
  );
  const run: Measurement = {
    key,
    label: paramsLabel(params) + (unstained ? "" : "・未染色なし"),
    channels: res.channels,
    measured: res.measured ?? [],
    merged: res.matrix,
    prov: res.provenance,
    perControl: res.per_control ?? [],
    qc: res.qc ?? null,
  };
  const now = workOf(useCompWork.getState(), scope).runs.filter((r) => r.key !== key);
  patchWork(scope, { runs: [run, ...now].slice(0, MAX_RUNS) });
  return run;
}

/** 測って裏づけのある組（残差はこの組だけで測る。ほかは自家蛍光が混ざる）。 */
export function measuredPairs(run: Measurement | null | undefined): [string, string][] {
  const out: [string, string][] = [];
  run?.prov.forEach((row, i) =>
    row.forEach((p, j) => {
      if (p === "measured") out.push([run.channels[i]!, run.channels[j]!]);
    }),
  );
  return out;
}

// ---------------------------------------------------------------------------
// 適用
// ---------------------------------------------------------------------------
const same = (a: number[][], b: number[][]): boolean =>
  a.length === b.length && a.every((r, i) => r.every((v, j) => v === b[i]?.[j]));

/** 表示中の行列を適用する。`roles` は、書類に残す対照の割り当て。 */
export async function applyMatrix(roles: Readonly<Record<string, Role>>): Promise<boolean> {
  const comp = useCompStore.getState();
  const scope = comp.scope;
  const work = workOf(useCompWork.getState(), scope);
  const m = shownMatrix(comp, work);
  if (!m.channels.length) return false;
  // 測った結果をそのまま使うときだけ、そのとき測った残差も書類に残す
  const run = work.runs.find((r) => same(r.merged, m.matrix) && r.channels.join() === m.channels.join());
  return put(scope, {
    channels: m.channels,
    matrix: m.matrix,
    source: m.source === "none" ? "manual" : m.source,
    notes: m.notes,
    provenance: m.prov,
    qc: run?.qc ?? null,
    roles,
  });
}

/** 補正を掛けない状態に戻す。 */
export const clearMatrix = (): Promise<boolean> =>
  put(useCompStore.getState().scope, { matrix: null, source: "none", notes: "" });

async function put(
  scope: string | null,
  req: Omit<Parameters<typeof putMatrix>[0], "group" | "expected_comp_key">,
): Promise<boolean> {
  const ui = useUIStore.getState();
  useCompStore.setState({ busy: true });
  try {
    const res = await putMatrix({
      ...req,
      group: scope,
      expected_comp_key: useCompStore.getState().compKey,
    });
    patchWork(scope, { draft: null });
    const missed = res.not_applied ?? [];
    if (missed.length) {
      const names = useSessionStore
        .getState()
        .samples.filter((s) => missed.includes(s.sample_id))
        .map(tubeName);
      ui.push(
        "warning",
        `${missed.length} 本のサンプルは列の名前が違うので、この行列は掛かっていません。`,
        names.join("\n"),
      );
    }
    return true;
  } catch (e) {
    if (e instanceof APIError && e.status === 409) {
      ui.push("warning", "その間に補正が変わったので、適用しませんでした。");
      await useCompStore.getState().load(scope);
      // 編集はそのまま残す（もう一度「適用」を押せば、いまの補正を置き換える）
      const work = workOf(useCompWork.getState(), scope);
      if (work.draft) {
        patchWork(scope, {
          draft: { ...work.draft, of: scopeKey(useCompStore.getState(), scope) },
        });
      }
    } else {
      ui.pushError(e, "補正の適用");
    }
    return false;
  } finally {
    useCompStore.setState({ busy: false });
  }
}
