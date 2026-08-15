/**
 * 母集団統計テーブル（§5.4 / §4.7）。
 *
 * - `POST /api/stats` の rows をそのまま表にする（api.stats.query）。
 * - ★gMFI は通常の幾何平均ではない。蛍光chの 9.9〜18.1% が負値なので生値の幾何平均は
 *   定義できず、サーバは display 空間の平均を逆変換した値を返している。
 *   列名は **gMFI\*** とし、脚注で定義を明示する（§4.7）。
 * - %parent の分母は親マスクの件数。ルート（All Events）は全イベント。
 * - `duplicate_of` が立っているサンプルは既定で除外する（§1.3 の二重エクスポート）。
 * - CV は SD/|mean|、rCV は 1.4826·MAD/|median|、rSD は 1.4826·MAD（ロバスト統計）。
 *   飽和が 21% ある scatter や負値が 18% ある蛍光では、平均系より中央値系を見る。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import api, { downloadBlob } from "../api/client.ts";
import { useCompStore } from "../store/comp.ts";
import { useSessionStore } from "../store/session.ts";
import { useUIStore } from "../store/ui.ts";
import { useChannelLabeler } from "../store/labels.ts";
import { LatestRequest, isAbort } from "../lib/latest.ts";
import type { SampleMeta, StatsRow } from "../api/types.ts";

export interface StatsTableProps {
  sampleIds: string[];
  /** null なら全ゲート。 */
  gateIds?: string[] | null;
  /** 表示する統計チャネル（$PnN）。 */
  channels: string[];
}

/** サーバの population_stats（契約キー + UI 用の追加キー。§4.7）。 */
interface PopStats {
  n: number;
  median: number | null;
  mfi?: number | null;
  mean: number | null;
  sd?: number | null;
  cv?: number | null;
  rcv: number | null;
  rsd?: number | null;
  mad?: number | null;
  gmfi: number | null;
  min?: number | null;
  max?: number | null;
  pct_negative: number | null;
  pct_saturated: number | null;
}

interface Row extends Omit<StatsRow, "channels"> {
  tube_name?: string | null;
  duplicate_of?: string | null;
  channels: Record<string, PopStats>;
}

type Metric = "median" | "mean" | "cv" | "rcv" | "rsd" | "gmfi" | "pct_negative";

const METRIC_LABEL: Record<Metric, string> = {
  median: "median (MFI)",
  mean: "mean",
  cv: "CV%",
  rcv: "rCV%",
  rsd: "rSD",
  gmfi: "gMFI*",
  pct_negative: "%負値",
};

function fmt(v: number | null | undefined, digits = 1): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e6 || a < 1e-3)) return v.toExponential(2);
  return v.toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function label(s: SampleMeta): string {
  return s.tube_name ?? s.path.split("/").pop() ?? s.sample_id;
}

/** ゲートの深さ（rows の parent 連鎖から求める。木は行に閉じている）。 */
function depthOf(row: Row, byId: Map<string, Row>): number {
  let d = 0;
  let cur: Row | undefined = row;
  const seen = new Set<string>();
  while (cur?.parent) {
    if (seen.has(cur.parent)) break;
    seen.add(cur.parent);
    cur = byId.get(cur.parent);
    d += 1;
    if (d > 32) break;
  }
  return d;
}

export default function StatsTable({ sampleIds, gateIds, channels }: StatsTableProps) {
  const samples = useSessionStore((s) => s.samples);
  const compKey = useCompStore((s) => s.compKey);
  const pushError = useUIStore((s) => s.pushError);
  const push = useUIStore((s) => s.push);

  const [selSamples, setSelSamples] = useState<string[]>(sampleIds);
  const [selChannels, setSelChannels] = useState<string[]>(channels);
  const [includeRoot, setIncludeRoot] = useState(true);
  const [includeDup, setIncludeDup] = useState(false);
  const [mode, setMode] = useState<"detail" | "compare">("detail");
  const [metric, setMetric] = useState<Metric>("median");
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [resCompKey, setResCompKey] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  // props（アクティブサンプル・蛍光ch）が変わったら追従する。
  useEffect(() => {
    setSelSamples((prev) => (prev.length ? prev : sampleIds));
  }, [sampleIds]);
  useEffect(() => {
    setSelChannels((prev) => (prev.length ? prev : channels));
  }, [channels]);

  const dupIds = useMemo(
    () => new Set(samples.filter((s) => s.duplicate_of).map((s) => s.sample_id)),
    [samples],
  );

  const effSamples = useMemo(
    () => selSamples.filter((id) => includeDup || !dupIds.has(id)),
    [selSamples, includeDup, dupIds],
  );

  /**
   * 列見出し・チャネル名の表示名（"APC-A" → "CD4 (APC-A)"）。
   * ★1サンプルだけなら個別のターゲット名（PerCP-Cy5.5 = CD45 / CD11b）を、
   *   複数サンプルを並べているときは共通のターゲット名を出す。
   */
  const labelOf = useChannelLabeler(effSamples.length === 1 ? effSamples[0] : null);

  const allChannels = useMemo(() => {
    const out: string[] = [];
    for (const s of samples) {
      if (!selSamples.includes(s.sample_id)) continue;
      for (const c of s.channels) if (!out.includes(c.name)) out.push(c.name);
    }
    return out;
  }, [samples, selSamples]);

  /**
   * ★この表は「サンプル・チャネル・ゲート・comp_key・ルート込み」のどれかが
   *   変わるたびに自動で投げ直す。チェックボックスを続けて押すと **要求が重なる**
   *   ので、到着順に setRows すると、チェックは新しい選択なのに中身と comp_key は
   *   古い選択、という表が残る（次に何か触るまで直らない）。
   *   最後に投げたものだけを反映し、追い越された要求は abort する（lib/latest.ts）。
   */
  const latest = useRef(new LatestRequest());
  useEffect(() => () => latest.current.dispose(), []);

  const query = useCallback(async () => {
    // ★先に世代を進める（＝進行中の要求を捨てる）。空選択の早期 return より
    //   前でないと、「全部外した」あとに古い応答が届いて表が復活する。
    const run = latest.current.run();
    if (!effSamples.length || !selChannels.length) {
      setRows([]);
      setResCompKey(null);
      setWarnings([]);
      setBusy(false);
      return;
    }
    setBusy(true);
    try {
      const res = await api.stats.query(
        {
          sample_ids: effSamples,
          gate_ids: gateIds ?? null,
          channels: selChannels,
          comp_key: compKey,
          use_display_for_gmfi: true,
          include_root: includeRoot,
        },
        { signal: run.signal },
      );
      // ★rows・comp_key・warnings は同じ応答の3点セット。まとめて1回で入れる
      //   （別々に出すと、表とヘッダの comp_key が別の要求のものになりうる）。
      run.commit(() => {
        setRows((res.rows ?? []) as unknown as Row[]);
        setResCompKey(res.comp_key ?? null);
        setWarnings(
          (res.warnings ?? []).map(
            (w) => `${w.code} ${w.ch ?? ""} ${w.detail ?? ""}`.trim(),
          ),
        );
      });
    } catch (e) {
      // 自分で追い越した要求。ユーザは何も間違えていないので赤帯は出さない。
      if (isAbort(e)) return;
      run.commit(() => {
        pushError(e, "統計の取得");
        setRows([]);
      });
    } finally {
      // ★「計算中…」を消すのも最新の要求だけ。追い越された側が消すと、
      //   まだ走っている要求があるのにボタンが戻る。
      run.commit(() => setBusy(false));
    }
  }, [effSamples, selChannels, gateIds, compKey, includeRoot, pushError]);

  useEffect(() => {
    void query();
  }, [query]);

  const byId = useMemo(() => {
    const m = new Map<string, Row>();
    for (const r of rows) if (r.gate_id) m.set(r.gate_id, r);
    return m;
  }, [rows]);

  const exportCsv = async () => {
    setExporting(true);
    try {
      const blob = await api.exports.statsCsv({
        sample_ids: effSamples,
        gate_ids: gateIds ?? null,
        channels: selChannels,
        comp_key: compKey,
        include_root: includeRoot,
      });
      downloadBlob(blob, "stats.csv");
      push("info", "統計 CSV を書き出しました（全指標・long 形式）。");
    } catch (e) {
      pushError(e, "統計 CSV の書き出し");
    } finally {
      setExporting(false);
    }
  };

  const toggleSample = (id: string) =>
    setSelSamples((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  const toggleChannel = (name: string) =>
    setSelChannels((prev) =>
      prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name],
    );

  if (!samples.length) {
    return <div className="placeholder">サンプルを読み込むと統計を表示します。</div>;
  }

  const nSamplesInRows = new Set(rows.map((r) => r.sample_id)).size;

  return (
    <div style={{ fontSize: 12 }}>
      <div className="panel-actions">
        <button onClick={() => void query()} disabled={busy}>
          {busy ? "計算中…" : "統計を再計算"}
        </button>
        <button onClick={() => void exportCsv()} disabled={exporting || !rows.length}>
          {exporting ? "書き出し中…" : "CSV 書き出し"}
        </button>
        <label className="chk">
          <input
            type="checkbox"
            checked={includeRoot}
            onChange={(e) => setIncludeRoot(e.target.checked)}
          />
          ルート（All Events）
        </label>
        <label className="chk" title="§1.3 の二重エクスポート。既定で母数から外す">
          <input
            type="checkbox"
            checked={includeDup}
            onChange={(e) => setIncludeDup(e.target.checked)}
          />
          重複ファイルも含める
        </label>
      </div>

      {/* -------------------------------------------------------- サンプル選択 */}
      <details open style={{ borderTop: "1px solid #e2e5e8" }}>
        <summary
          style={{
            cursor: "pointer",
            padding: "5px 10px",
            fontWeight: 600,
            background: "#fafbfc",
          }}
        >
          サンプル
          <span style={{ fontWeight: 400, color: "#6b7075" }}>
            {" "}
            （{effSamples.length}/{samples.length} 本）
          </span>
        </summary>
        <div style={{ padding: "4px 10px 8px" }}>
          <div style={{ marginBottom: 4 }}>
            <button
              className="linklike"
              onClick={() => setSelSamples(samples.map((s) => s.sample_id))}
            >
              全選択
            </button>
            {" ／ "}
            <button className="linklike" onClick={() => setSelSamples(sampleIds)}>
              アクティブのみ
            </button>
          </div>
          {samples.map((s) => (
            <label
              key={s.sample_id}
              className="chk"
              style={{ display: "flex", gap: 5, padding: "1px 0" }}
              title={s.path}
            >
              <input
                type="checkbox"
                checked={selSamples.includes(s.sample_id)}
                onChange={() => toggleSample(s.sample_id)}
              />
              <span
                style={{
                  textDecoration:
                    s.duplicate_of && !includeDup ? "line-through" : "none",
                  color: s.duplicate_of && !includeDup ? "#9aa0a6" : "inherit",
                }}
              >
                {label(s)}
              </span>
              {s.duplicate_of && (
                <span className="badge dup" title={`${s.duplicate_of} と DATA が完全一致`}>
                  重複
                </span>
              )}
            </label>
          ))}
        </div>
      </details>

      {/* ---------------------------------------------------------- チャネル選択 */}
      <details style={{ borderTop: "1px solid #e2e5e8" }}>
        <summary
          style={{
            cursor: "pointer",
            padding: "5px 10px",
            fontWeight: 600,
            background: "#fafbfc",
          }}
        >
          チャネル
          <span style={{ fontWeight: 400, color: "#6b7075" }}>
            {" "}
            （{selChannels.length}）
          </span>
        </summary>
        <div style={{ padding: "4px 10px 8px" }}>
          <div style={{ marginBottom: 4 }}>
            <button className="linklike" onClick={() => setSelChannels(channels)}>
              蛍光のみ
            </button>
            {" ／ "}
            <button className="linklike" onClick={() => setSelChannels(allChannels)}>
              全チャネル
            </button>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "0 10px" }}>
            {allChannels.map((c) => (
              <label key={c} className="chk" title={c}>
                <input
                  type="checkbox"
                  checked={selChannels.includes(c)}
                  onChange={() => toggleChannel(c)}
                />
                {labelOf(c)}
              </label>
            ))}
          </div>
        </div>
      </details>

      {/* ------------------------------------------------------------ 表示切替 */}
      <div className="panel-actions" style={{ borderTop: "1px solid #e2e5e8" }}>
        <label className="chk">
          表示
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
            <option value="detail">母集団×チャネル（全指標）</option>
            <option value="compare">母集団×チャネル比較（1指標）</option>
          </select>
        </label>
        {mode === "compare" && (
          <label className="chk">
            指標
            <select value={metric} onChange={(e) => setMetric(e.target.value as Metric)}>
              {(Object.keys(METRIC_LABEL) as Metric[]).map((m) => (
                <option key={m} value={m}>
                  {METRIC_LABEL[m]}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {warnings.length > 0 && (
        <div
          style={{
            margin: "6px 10px",
            padding: "5px 8px",
            border: "1px solid #ecc98a",
            background: "#fff9ee",
            borderRadius: 4,
            color: "#b26a00",
          }}
        >
          {warnings.map((w, i) => (
            <div key={i}>{w}</div>
          ))}
        </div>
      )}

      <div style={{ padding: "4px 10px", color: "#6b7075" }}>
        {rows.length} 行 ／ {nSamplesInRows} サンプル ／ comp_key{" "}
        {resCompKey === "raw" ? "raw（無補正）" : (resCompKey?.slice(0, 8) ?? "—")}
      </div>

      {/* ------------------------------------------------------------ 本体の表 */}
      <div style={{ overflowX: "auto", padding: "0 0 4px" }}>
        {mode === "detail" ? (
          <table className="chtable" style={{ minWidth: 900 }}>
            <thead>
              <tr>
                <th>サンプル</th>
                <th>母集団</th>
                <th>チャネル</th>
                <th title="そのゲートに入ったイベント数">count</th>
                <th title="親ゲートに対する割合">%parent</th>
                <th title="全イベントに対する割合">%total</th>
                <th title="中央値（= MFI）">median</th>
                <th>mean</th>
                <th title="SD / |mean| × 100">CV%</th>
                <th title="1.4826·MAD / |median| × 100（ロバストCV）">rCV%</th>
                <th title="1.4826·MAD（ロバストSD）">rSD</th>
                <th title="display 空間の平均を逆変換した値（通常の幾何平均ではない）">
                  gMFI*
                </th>
                <th title="負値の割合">%neg</th>
                <th title="$PnR-1 に張り付いた割合">%sat</th>
              </tr>
            </thead>
            <tbody>
              {rows.flatMap((r) => {
                const d = depthOf(r, byId);
                return selChannels
                  .filter((ch) => r.channels[ch])
                  .map((ch, k) => {
                    const s = r.channels[ch];
                    return (
                      <tr key={`${r.sample_id}:${r.gate_id ?? "root"}:${ch}`}>
                        <td>{k === 0 ? (r.tube_name ?? r.sample_id) : ""}</td>
                        <td style={{ paddingLeft: 6 + d * 10 }}>{k === 0 ? r.name : ""}</td>
                        <td title={ch}>{labelOf(ch, r.sample_id)}</td>
                        <td>{r.n.toLocaleString()}</td>
                        <td>{fmt(r.pct_parent, 2)}</td>
                        <td>{fmt(r.pct_total, 2)}</td>
                        <td>{fmt(s.median)}</td>
                        <td>{fmt(s.mean)}</td>
                        <td>{fmt(s.cv, 1)}</td>
                        <td>{fmt(s.rcv, 1)}</td>
                        <td>{fmt(s.rsd)}</td>
                        <td>{fmt(s.gmfi)}</td>
                        <td
                          style={{
                            color: (s.pct_negative ?? 0) >= 10 ? "#b26a00" : "inherit",
                          }}
                        >
                          {fmt(s.pct_negative, 2)}
                        </td>
                        <td
                          style={{
                            color: (s.pct_saturated ?? 0) >= 5 ? "#b32020" : "inherit",
                            fontWeight: (s.pct_saturated ?? 0) >= 5 ? 700 : 400,
                          }}
                        >
                          {fmt(s.pct_saturated, 2)}
                        </td>
                      </tr>
                    );
                  });
              })}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={14} style={{ color: "#6b7075" }}>
                    表示する行がありません（サンプルとチャネルを選んでください）。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        ) : (
          <table className="chtable" style={{ minWidth: 200 + selChannels.length * 78 }}>
            <thead>
              <tr>
                <th>サンプル</th>
                <th>母集団</th>
                <th>count</th>
                <th>%parent</th>
                <th>%total</th>
                {selChannels.map((c) => (
                  <th key={c} title={`${c} の ${METRIC_LABEL[metric]}`}>
                    {labelOf(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const d = depthOf(r, byId);
                return (
                  <tr key={`${r.sample_id}:${r.gate_id ?? "root"}`}>
                    <td>{r.tube_name ?? r.sample_id}</td>
                    <td style={{ paddingLeft: 6 + d * 10 }}>{r.name}</td>
                    <td>{r.n.toLocaleString()}</td>
                    <td>{fmt(r.pct_parent, 2)}</td>
                    <td>{fmt(r.pct_total, 2)}</td>
                    {selChannels.map((c) => (
                      <td key={c}>{fmt(r.channels[c]?.[metric] as number | null | undefined)}</td>
                    ))}
                  </tr>
                );
              })}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={5 + selChannels.length} style={{ color: "#6b7075" }}>
                    表示する行がありません。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      <div className="hint" style={{ padding: "6px 10px 12px", lineHeight: 1.5 }}>
        <b>gMFI*</b>: 通常の幾何平均ではない。蛍光chの 9.9〜18.1% が負値なので生値の
        幾何平均は定義できず、<b>display 空間（logicle 等）の平均を逆変換した値</b>を返している（§4.7）。
        <br />
        <b>CV%</b> = SD/|mean|×100、<b>rCV%</b> = 1.4826·MAD/|median|×100、
        <b>rSD</b> = 1.4826·MAD。飽和や負値が多いチャネルでは平均系よりロバスト系を見る。
        <br />
        <b>%parent</b> の分母は親ゲートの件数、ルート（All Events）は全イベント。
        統計は analysis space（補正済み・表示変換前）で計算している。
      </div>
    </div>
  );
}
