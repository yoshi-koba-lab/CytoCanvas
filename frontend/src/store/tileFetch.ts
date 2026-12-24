/**
 * タイル N 枚ぶんのプロットデータを、まとめて取る。
 * 2次元は1回の要求（POST /api/plot/grids）で、ほかは1枚ずつ並行に。
 * 1枚が失敗しても、ほかの結果はそのまま返る。
 */
import api, { APIError } from "../api/client.ts";
import type {
  GridRequest,
  GridResponse,
  HeatRequest,
  HeatResponse,
  HistogramRequest,
  HistogramResponse,
  PlateRequest,
  PlateResponse,
} from "../api/types.ts";
import { decodeGrid, toHistData, toPlateData } from "../render/plotData.ts";
import type { PlotData } from "../render/plotData.ts";

export type TileRequest =
  | { kind: "grid"; req: GridRequest }
  | { kind: "hist"; req: HistogramRequest }
  | { kind: "plate"; req: PlateRequest }
  | { kind: "heat"; req: HeatRequest };

export type TileResult =
  | { ok: true; kind: "grid"; res: GridResponse }
  | { ok: true; kind: "hist"; res: HistogramResponse }
  | { ok: true; kind: "plate"; res: PlateResponse }
  | { ok: true; kind: "heat"; res: HeatResponse }
  | { ok: false; error: APIError };

const GRIDS = "/api/plot/grids";
/** 1回に頼む枚数（サーバの上限は 128）。 */
const CHUNK = 32;

/** 失敗1件。中断だけは全体の中断として投げ直す。 */
function failed(e: unknown, path: string): TileResult {
  const error = e instanceof APIError ? e : new APIError("network", path, String(e));
  if (error.kind === "aborted") throw error;
  return { ok: false, error };
}

/** 一括応答の1件（部分失敗は `{ok:false, error:{code,message}}`）。 */
function gridResult(v: GridResponse | { ok: false; error?: { code?: string; message?: string } } | undefined): TileResult {
  if (!v) return { ok: false, error: new APIError("parse", GRIDS, "応答の件数が合わない") };
  if ("ok" in v && v.ok === false) {
    const { code, message } = v.error ?? {};
    const detail = [code, message].filter(Boolean).join(": ") || null;
    return { ok: false, error: new APIError("http", GRIDS, message ?? "", 400, detail) };
  }
  return { ok: true, kind: "grid", res: v as GridResponse };
}

/** 1枚の図に要るもの。重ねるものは、土台と同じ軸で、サンプルか集団だけを替えて取る。 */
export interface PlotJob {
  base: TileRequest;
  layers: readonly { id: string; sampleId: string; pool?: string[] | null; gateId: string | null }[];
}

const EMPTY: PlotData = { grid: null, hist: null, loading: false, err: null };

async function decoded(r: TileResult): Promise<Pick<PlotData, "grid" | "hist" | "plate" | "heat"> | null> {
  if (!r.ok) return null;
  return {
    grid: r.kind === "grid" ? await decodeGrid(r.res) : null,
    hist: r.kind === "hist" ? toHistData(r.res) : null,
    ...(r.kind === "plate" ? { plate: toPlateData(r.res) } : {}),
    ...(r.kind === "heat" ? { heat: r.res } : {}),
  };
}

/** 頼んだ順に返す。取れなかった1枚は `err` に理由が入る。 */
export async function fetchPlots(jobs: readonly PlotJob[], signal?: AbortSignal): Promise<PlotData[]> {
  const bases = await fetchTiles(jobs.map((j) => j.base), signal);
  // 範囲が自動でも、重ねるものは土台で決まった範囲に合わせる
  const over = jobs.flatMap(({ base, layers }, i) => {
    const r = bases[i]!;
    if (!r.ok || base.kind === "plate" || base.kind === "heat") return [];
    return layers.map((l) => {
      const who = { sample_id: l.sampleId, gate_id: l.gateId, pool: l.pool ?? undefined };
      const request: TileRequest = base.kind === "hist"
        ? { kind: "hist", req: { ...base.req, ...who, model: undefined, range: (r.res as HistogramResponse).range } }
        : {
            kind: "grid",
            req: {
              ...base.req, ...who, rank: false, z: undefined, relief: undefined, kinds: undefined,
              x: { ...base.req.x, range: (r.res as GridResponse).x_range },
              y: { ...base.req.y, range: (r.res as GridResponse).y_range },
            },
          };
      return { i, id: l.id, request };
    });
  });
  const got = over.length ? await fetchTiles(over.map((o) => o.request), signal) : [];
  const layers = await Promise.all(got.map(decoded));
  return Promise.all(bases.map(async (r, i): Promise<PlotData> => {
    if (!r.ok) return { ...EMPTY, err: r.error.userMessage };
    const { base } = jobs[i]!;
    return {
      ...EMPTY,
      ...(await decoded(r)),
      colored: base.kind === "grid" ? base.req.z?.channel : undefined,
      kinds: base.kind === "grid" ? base.req.kinds : undefined,
      layers: over.flatMap((o, k) => (o.i === i && layers[k] ? [{ id: o.id, ...layers[k] }] : [])),
    };
  }));
}

export async function fetchTiles(
  reqs: readonly TileRequest[],
  signal?: AbortSignal,
): Promise<TileResult[]> {
  const out = new Array<TileResult>(reqs.length);
  const grids: { at: number; req: GridRequest }[] = [];
  const jobs: Promise<void>[] = [];
  reqs.forEach((r, at) => {
    if (r.kind === "grid") {
      grids.push({ at, req: r.req });
      return;
    }
    const got: Promise<TileResult> = r.kind === "hist"
      ? api.plot.histogram(r.req, { signal }).then((res) => ({ ok: true, kind: "hist", res }))
      : r.kind === "plate"
      ? api.plot.plate(r.req, { signal }).then((res) => ({ ok: true, kind: "plate", res }))
      : api.plot.heat(r.req, { signal }).then((res) => ({ ok: true, kind: "heat", res }));
    jobs.push(got.catch((e: unknown) => failed(e, `/api/plot/${r.kind}`)).then((res) => {
      out[at] = res;
    }));
  });
  for (let k = 0; k < grids.length; k += CHUNK) {
    const part = grids.slice(k, k + CHUNK);
    jobs.push(
      api.plot.grids({ items: part.map((g) => g.req) }, { signal }).then(
        (res) => part.forEach((g, i) => {
          out[g.at] = gridResult(res.results[i]);
        }),
        (e: unknown) => {
          const r = failed(e, GRIDS);
          for (const g of part) out[g.at] = r;
        },
      ),
    );
  }
  await Promise.all(jobs);
  return out;
}
