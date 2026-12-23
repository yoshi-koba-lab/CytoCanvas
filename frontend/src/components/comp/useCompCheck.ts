/**
 * 表示中の行列を、適用する前に確かめる（行列の判定・残差・図に使う鍵）。
 *
 * ★書類は変えない。残差は、単染色で測って裏づけのある組だけで見る
 *   （ほかの組は自家蛍光が混ざり、行列の良し悪しを表さない）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import api, { toAPIError } from "../../api/client.ts";
import type { CompQC, CompResidualsResponse } from "../../api/types.ts";
import type { Role } from "../../lib/controls.ts";
import { RAW, useCompStore } from "../../store/comp.ts";
import {
  controlsOf,
  measure,
  measureKey,
  measuredPairs,
  scopeKey,
  useCompWork,
  workOf,
} from "../../store/compWork.ts";
import type { Matrix, Measurement } from "../../store/compWork.ts";

export interface CompCheck {
  /** 図・残差に使う鍵。まだ決まっていなければ null。 */
  key: string | null;
  qc: CompQC | null;
  /** いまの割り当てで測った結果。 */
  run: Measurement | null;
  /** 設定を変える前に測った分も（新しい順）。 */
  runs: Measurement[];
  residuals: CompResidualsResponse | null;
  busy: boolean;
  /** 測れなかった理由。 */
  error: string | null;
}

interface Input {
  /** 行列の読み込みが済んでいるか。 */
  ready: boolean;
  scope: string | null;
  matrix: Matrix;
  dirty: boolean;
  roles: Record<string, Role>;
  base: string | null;
}

export function useCompCheck({ ready, scope, matrix, dirty, roles, base }: Input): CompCheck {
  const params = useCompWork((s) => s.params);
  const runs = useCompWork((s) => workOf(s, scope).runs);
  const applied = useCompStore((s) => scopeKey(s, scope));
  const appliedQc = useCompStore((s) => s.qc);
  const want = measureKey(roles, base, params);
  const run = runs.find((r) => r.key === want) ?? null;

  // ---- 単染色から測る -------------------------------------------------------
  const rolesRef = useRef(roles);
  rolesRef.current = roles;
  const [measuring, setMeasuring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const have = run !== null;
  const any = controlsOf(roles).controls.length > 0;
  useEffect(() => {
    setError(null);
    if (!ready || have || !any) return;
    const stop = new AbortController();
    const timer = setTimeout(() => {
      setMeasuring(true);
      measure(scope, rolesRef.current, base, stop.signal)
        .catch((e: unknown) => {
          const err = toAPIError(e);
          if (err.kind !== "aborted") setError(err.userMessage);
        })
        .finally(() => {
          if (!stop.signal.aborted) setMeasuring(false);
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      stop.abort();
      setMeasuring(false);
    };
  }, [ready, have, any, want, scope, base]);

  // ---- 未適用の行列を試す ---------------------------------------------------
  const [tried, setTried] = useState<{ of: Matrix; key: string | null; qc: CompQC } | null>(null);
  useEffect(() => {
    if (!ready || !dirty || !matrix.channels.length) return;
    const stop = new AbortController();
    const timer = setTimeout(() => {
      api.comp
        .preview({ channels: matrix.channels, matrix: matrix.matrix }, { signal: stop.signal })
        .then((r) => setTried({ of: matrix, key: r.comp_key, qc: r.qc }))
        .catch((e: unknown) => {
          const err = toAPIError(e);
          if (err.kind !== "aborted") setError(err.userMessage);
        });
    }, 120);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [ready, dirty, matrix]);
  const fresh = tried?.of === matrix;
  const key = !ready ? null : dirty ? (tried?.key ?? null) : applied;
  const qc = dirty ? (tried?.qc ?? null) : matrix.channels.length ? appliedQc : null;

  // ---- 残差 -----------------------------------------------------------------
  const pairs = useMemo(() => {
    const all = measuredPairs(run);
    if (!matrix.channels.length) return all;
    const has = new Set(matrix.channels);
    return all.filter(([a, b]) => has.has(a) && has.has(b));
  }, [run, matrix.channels]);
  const [resid, setResid] = useState<{ of: string; res: CompResidualsResponse } | null>(null);
  const [checking, setChecking] = useState(false);
  const ask = key && pairs.length ? `${key}|${run?.key}|${pairs.length}` : null;
  useEffect(() => {
    if (!ask || !key) return;
    const stop = new AbortController();
    setChecking(true);
    api.comp
      .residuals(
        {
          comp_key: key,
          controls: controlsOf(rolesRef.current).controls,
          chan_pairs: pairs,
          channels: key === RAW ? (run?.channels ?? null) : null,
        },
        { signal: stop.signal, timeoutMs: 120_000 },
      )
      .then((res) => setResid({ of: ask, res }))
      .catch((e: unknown) => {
        const err = toAPIError(e);
        if (err.kind !== "aborted") setError(err.userMessage);
      })
      .finally(() => {
        if (!stop.signal.aborted) setChecking(false);
      });
    return () => stop.abort();
    // pairs と run は ask に含めてある
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask, key]);

  return {
    key,
    qc,
    run,
    runs,
    residuals: ask ? (resid?.res ?? null) : null,
    busy: measuring || checking || (dirty && !fresh),
    error,
  };
}
