/** 並べたプロットの絵のもと（格子・ヒストグラム）を、変わったものだけまとめて取る。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { toAPIError } from "../../api/client.ts";
import { LatestRequest, isAbort } from "../../lib/latest.ts";
import type { PlotData } from "../../render/plotData.ts";
import { recallPlot, rememberPlot } from "../../store/plotCache.ts";
import type { PlotPlan } from "../../store/plotRequest.ts";
import { fetchPlots } from "../../store/tileFetch.ts";
import type { PlotJob } from "../../store/tileFetch.ts";

export const NO_DATA: PlotData = { grid: null, hist: null, loading: false, err: null };

/** これより大きいプロットは、細かい格子で描く（px）。 */
export const LARGE_PX = 500;

export function usePlotData(plans: readonly PlotPlan[]): Record<string, PlotData> {
  const [data, setData] = useState<Record<string, PlotData>>({});
  /** いま出している絵の key。 */
  const shown = useRef(new Map<string, string>());
  const now = useRef(plans);
  now.current = plans;
  const latest = useMemo(() => new LatestRequest(), []);
  useEffect(() => () => latest.dispose(), [latest]);

  const signature = JSON.stringify(plans.map((p) => [p.id, p.key]));
  useEffect(() => {
    const stale: (PlotPlan & { job: PlotJob })[] = [];
    const known = new Map<string, PlotData>();
    const ids = new Set(now.current.map((p) => p.id));
    for (const id of shown.current.keys()) if (!ids.has(id)) shown.current.delete(id);
    for (const p of now.current) {
      if (shown.current.get(p.id) === p.key) continue;
      const d = p.job ? recallPlot(p.key) : { ...NO_DATA, note: p.problem };
      if (d) {
        known.set(p.id, d);
        shown.current.set(p.id, p.key);
      } else {
        stale.push({ ...p, job: p.job! });
      }
    }
    const waiting = new Set(stale.map((p) => p.id));
    setData((prev) => Object.fromEntries(now.current.map((p) => {
      const old = prev[p.id] ?? NO_DATA;
      if (known.has(p.id)) return [p.id, known.get(p.id)!];
      // 取れるまでは、前の絵を出しておく
      if (waiting.has(p.id)) return [p.id, { ...old, err: null, note: null, loading: true }];
      return [p.id, old.loading ? { ...old, loading: false } : old];
    })));
    if (!stale.length) return;

    const put = (got: Record<string, PlotData>, ok: (p: PlotPlan) => boolean) => {
      const wanted = new Map(now.current.map((p) => [p.id, p.key]));
      const add: Record<string, PlotData> = {};
      for (const p of stale) {
        const d = got[p.id];
        if (!d || wanted.get(p.id) !== p.key) continue;
        add[p.id] = d;
        if (ok(p)) {
          shown.current.set(p.id, p.key);
          rememberPlot(p.key, d);
        }
      }
      setData((prev) => ({ ...prev, ...add }));
    };
    const run = latest.run();
    void (async () => {
      const got: Record<string, PlotData> = {};
      try {
        const results = await fetchPlots(stale.map((p) => p.job), run.signal);
        stale.forEach((p, i) => { got[p.id] = results[i]!; });
      } catch (e) {
        if (isAbort(e)) return;
        const err = toAPIError(e).userMessage;
        for (const p of stale) got[p.id] = { ...NO_DATA, err };
      }
      run.commit(() => put(got, (p) => !got[p.id]!.err));
    })();
    // signature に、並び・頼むもの・母集団の形が全部入っている
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, latest]);

  return data;
}
