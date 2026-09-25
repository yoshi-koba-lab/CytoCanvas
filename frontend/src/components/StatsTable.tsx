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
import { DASH } from "../lib/format.ts";
import Icon from "./Icon.tsx";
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

/**
 * 表の中の数値。
 * ★「有限でなければ欠測記号」の判定は lib/format.ts の DASH に合わせる
 *   （記号を変えるときに直す場所を1つにする）。
 * ★ここで num() をそのまま使えない理由: この表は MFI が 74047 のような大きな値と
 *   1e-4 のような小さな値を同じ列に並べる。桁区切りと指数表記が無いと、
 *   74047.000 と 7404.700 を目で見分けられない。
 */
function fmt(v: number | null | undefined, digits = 1): string {
  if (v == null || !Number.isFinite(v)) return DASH;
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

/** 母集団名のぶら下げ。深さは行の親連鎖から来るので px 計算で足す。 */
function indent(d: number): { paddingLeft: string } {
  return { paddingLeft: `calc(var(--sp-4) + ${d} * 10px)` };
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
    return (
      <div className="statspanel">
        <div className="placeholder">
          <Icon name="stats" size={28} />
          <span>サンプルを読み込むと、母集団ごとの統計を計算します。</span>
        </div>
      </div>
    );
  }

  const nSamplesInRows = new Set(rows.map((r) => r.sample_id)).size;
  const compShown =
    resCompKey === "raw" ? "raw（無補正）" : (resCompKey?.slice(0, 8) ?? DASH);

  // ---------------------------------------------------------------- 表の中身
  const detailTable = (
    <table className="chtable">
      <thead>
        <tr>
          <th>サンプル</th>
          <th>母集団</th>
          <th>チャネル</th>
          <th className="num" title="そのゲートに入ったイベント数">
            count
          </th>
          <th className="num" title="親ゲートに対する割合">
            %parent
          </th>
          <th className="num" title="全イベントに対する割合">
            %total
          </th>
          <th className="num" title="中央値（= MFI）">
            median
          </th>
          <th className="num">mean</th>
          <th className="num" title="SD / |mean| × 100">
            CV%
          </th>
          <th className="num" title="1.4826·MAD / |median| × 100（ロバストCV）">
            rCV%
          </th>
          <th className="num" title="1.4826·MAD（ロバストSD）">
            rSD
          </th>
          <th
            className="num"
            title="display 空間の平均を逆変換した値（通常の幾何平均ではない）"
          >
            gMFI*
          </th>
          <th className="num" title="負値の割合">
            %neg
          </th>
          <th className="num" title="$PnR-1 に張り付いた割合">
            %sat
          </th>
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
                <tr
                  key={`${r.sample_id}:${r.gate_id ?? "root"}:${ch}`}
                  // ★同じ母集団の2本目以降。1列目・2列目を空にするだけだと
                  //   表が壊れて見えるので、罫線も消して「続き」だと分かるようにする。
                  className={k === 0 ? "" : "st-cont"}
                >
                  <td className="st-txt st-name">
                    {k === 0 ? (r.tube_name ?? r.sample_id) : ""}
                  </td>
                  <td className="st-txt st-name" style={indent(d)}>
                    {k === 0 ? r.name : ""}
                  </td>
                  <td className="st-txt" title={ch}>
                    {labelOf(ch, r.sample_id)}
                  </td>
                  {/* ★count / %parent / %total は母集団の値で、チャネルの行ごとに
                      同じ数字が繰り返される。消すとコピーした表が欠けるので、
                      2行目以降は薄くして「繰り返し」だと分かるようにする。 */}
                  <td className={k === 0 ? "num" : "num st-rep"}>
                    {r.n.toLocaleString()}
                  </td>
                  <td className={k === 0 ? "num" : "num st-rep"}>
                    {fmt(r.pct_parent, 2)}
                  </td>
                  <td className={k === 0 ? "num" : "num st-rep"}>
                    {fmt(r.pct_total, 2)}
                  </td>
                  <td className="num">{fmt(s.median)}</td>
                  <td className="num">{fmt(s.mean)}</td>
                  <td className="num">{fmt(s.cv, 1)}</td>
                  <td className="num">{fmt(s.rcv, 1)}</td>
                  <td className="num">{fmt(s.rsd)}</td>
                  <td className="num">{fmt(s.gmfi)}</td>
                  {/* ★蛍光chの負値 9.9〜18.1% は正常値。10% 超だけを控えめに
                      色付けし、飽和（張り付き）の赤より弱くする。 */}
                  <td
                    className={
                      "num" + ((s.pct_negative ?? 0) >= 10 ? " pnl-sev-warn" : "")
                    }
                  >
                    {fmt(s.pct_negative, 2)}
                  </td>
                  <td
                    className={
                      "num" + ((s.pct_saturated ?? 0) >= 5 ? " pnl-sev-err" : "")
                    }
                  >
                    {fmt(s.pct_saturated, 2)}
                  </td>
                </tr>
              );
            });
        })}
      </tbody>
    </table>
  );

  const compareTable = (
    <table className="chtable">
      <thead>
        <tr>
          <th>サンプル</th>
          <th>母集団</th>
          <th className="num">count</th>
          <th className="num">%parent</th>
          <th className="num">%total</th>
          {selChannels.map((c) => (
            <th key={c} className="num" title={`${c} の ${METRIC_LABEL[metric]}`}>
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
              <td className="st-txt st-name">{r.tube_name ?? r.sample_id}</td>
              <td className="st-txt st-name" style={indent(d)}>
                {r.name}
              </td>
              <td className="num">{r.n.toLocaleString()}</td>
              <td className="num">{fmt(r.pct_parent, 2)}</td>
              <td className="num">{fmt(r.pct_total, 2)}</td>
              {selChannels.map((c) => (
                <td key={c} className="num">
                  {fmt(r.channels[c]?.[metric] as number | null | undefined)}
                </td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </table>
  );

  return (
    <div className="statspanel">
      <div className="panel-actions">
        <div className="pnl-title">
          <Icon name="stats" size={14} className="faint" />
          <span className="eyebrow">統計</span>
          {/* ★取り直しの間も表は消さない。回っているものが1つあれば足りる。 */}
          {busy && <span className="spinner" aria-label="計算中" />}
        </div>
        <span className="pnl-spacer" />
        <button
          className="icon sm ghost"
          aria-label="統計を再計算"
          title="統計を再計算"
          onClick={() => void query()}
          disabled={busy}
        >
          <Icon name="reset" size={13} />
        </button>
        <button
          className="sm primary"
          onClick={() => void exportCsv()}
          disabled={exporting || !rows.length}
          title="全指標・long 形式の CSV を書き出す"
        >
          {exporting ? (
            <span className="spinner" />
          ) : (
            <Icon name="export" size={12} />
          )}
          CSV
        </button>
      </div>

      {/* -------------------------------------------------------- サンプル選択 */}
      <details className="pnl-disc" open>
        <summary>
          <Icon name="chevron-right" size={11} />
          <span className="eyebrow">サンプル</span>
          <span className="badge">
            {effSamples.length}/{samples.length}
          </span>
        </summary>
        <div className="pnl-disc-body">
          <div className="st-quick">
            <button
              className="sm ghost"
              onClick={() => setSelSamples(samples.map((s) => s.sample_id))}
            >
              全選択
            </button>
            <button className="sm ghost" onClick={() => setSelSamples(sampleIds)}>
              アクティブのみ
            </button>
          </div>
          {/* ★チューブ名は長いのでチップにすると1行1枚になる。2列の格子にする。 */}
          <div className="st-grid">
            {samples.map((s) => (
              <label key={s.sample_id} className="chk" title={s.path}>
                <input
                  type="checkbox"
                  checked={selSamples.includes(s.sample_id)}
                  onChange={() => toggleSample(s.sample_id)}
                />
                <span className={s.duplicate_of && !includeDup ? "st-dup" : ""}>
                  {label(s)}
                </span>
                {s.duplicate_of && (
                  <span
                    className="badge warn"
                    title={`${s.duplicate_of} と DATA が完全一致`}
                  >
                    重複
                  </span>
                )}
              </label>
            ))}
          </div>
        </div>
      </details>

      {/* ---------------------------------------------------------- チャネル選択 */}
      <details className="pnl-disc">
        <summary>
          <Icon name="chevron-right" size={11} />
          <span className="eyebrow">チャネル</span>
          <span className="badge">{selChannels.length}</span>
        </summary>
        <div className="pnl-disc-body">
          <div className="st-quick">
            <button className="sm ghost" onClick={() => setSelChannels(channels)}>
              蛍光のみ
            </button>
            <button className="sm ghost" onClick={() => setSelChannels(allChannels)}>
              全チャネル
            </button>
          </div>
          {/* ★19本を縦1列のチェックボックスで並べると、それだけで画面1枚分になる。
              押せる札を敷いて、溢れたら箱の中でスクロールさせる。 */}
          <div className="st-chips">
            {allChannels.map((c) => (
              <button
                key={c}
                className="sm"
                aria-pressed={selChannels.includes(c)}
                title={c}
                onClick={() => toggleChannel(c)}
              >
                {labelOf(c)}
              </button>
            ))}
          </div>
        </div>
      </details>

      {/* ------------------------------------------------------------ 表示切替 */}
      <div className="panel-actions">
        <label className="pnl-field">
          <span className="eyebrow">表示</span>
          <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
            <option value="detail">母集団×チャネル（全指標）</option>
            <option value="compare">母集団×チャネル比較（1指標）</option>
          </select>
        </label>
        {mode === "compare" && (
          <label className="pnl-field">
            <span className="eyebrow">指標</span>
            <select value={metric} onChange={(e) => setMetric(e.target.value as Metric)}>
              {(Object.keys(METRIC_LABEL) as Metric[]).map((m) => (
                <option key={m} value={m}>
                  {METRIC_LABEL[m]}
                </option>
              ))}
            </select>
          </label>
        )}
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

      {warnings.length > 0 && (
        <div className="pnl-card warn">
          <Icon name="warning" size={14} className="pnl-card-icon" />
          <div className="pnl-card-body">
            <strong>サーバからの警告 {warnings.length} 件</strong>
            {warnings.map((w, i) => (
              <div key={i} className="mono">
                {w}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="st-meta">
        <span className="badge">{rows.length} 行</span>
        <span className="badge">{nSamplesInRows} サンプル</span>
        <span
          className="badge mono"
          title={
            resCompKey
              ? `comp_key = ${resCompKey}（この表を計算した補正行列）`
              : "補正行列がまだ決まっていません"
          }
        >
          comp {compShown}
        </span>
      </div>

      {/* ------------------------------------------------------------ 本体の表 */}
      {busy && !rows.length ? (
        <div className="pnl-skel" aria-label="統計を計算中">
          {Array.from({ length: 6 }, (_, i) => (
            <span key={i} className="skeleton" />
          ))}
        </div>
      ) : !rows.length ? (
        <div className="placeholder">
          <Icon name="stats" size={28} />
          <span>
            表示する行がありません。上でサンプルとチャネルを選んでください。
          </span>
        </div>
      ) : (
        // ★aria-busy のときは中身を消さずに沈めるだけ。チェックを続けて押したとき
        //   表が消えて出てを繰り返すと、どこを見ていたか分からなくなる。
        <div className="pnl-scroll st-table-wrap" aria-busy={busy}>
          {mode === "detail" ? detailTable : compareTable}
        </div>
      )}

      {/* ★定義は消してはいけない情報だが、常時4行の壁にする必要はない。 */}
      <details className="st-notes">
        <summary>
          <Icon name="chevron-right" size={11} />
          指標の定義（gMFI* / CV / %parent）
        </summary>
        <div className="st-notes-body">
          <b>gMFI*</b>: 通常の幾何平均ではない。蛍光chの 9.9〜18.1% が負値なので生値の
          幾何平均は定義できず、<b>display 空間（logicle 等）の平均を逆変換した値</b>を返している（§4.7）。
          <br />
          <b>CV%</b> = SD/|mean|×100、<b>rCV%</b> = 1.4826·MAD/|median|×100、
          <b>rSD</b> = 1.4826·MAD。飽和や負値が多いチャネルでは平均系よりロバスト系を見る。
          <br />
          <b>%parent</b> の分母は親ゲートの件数、ルート（All Events）は全イベント。
          統計は analysis space（補正済み・表示変換前）で計算している。
        </div>
      </details>
    </div>
  );
}
