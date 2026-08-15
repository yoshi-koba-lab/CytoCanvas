/**
 * QC パネル（飽和率・補正状態・ノイズ増幅・取得時の警告）。§9.3 / §8.5 R9。
 *
 * 設計書が「このツールの価値そのもの」と結論した部分なので **黙って通さない**:
 *  - `PERFORMANCE QC STATUS = Fail` は最上段に赤で常時表示（実データは全9ファイル Fail）
 *  - 飽和率（FSC-A 21.2% / SSC-A 16.2% が 262143 に張り付き。罠 R9）
 *  - 補正状態は**量子化格子テスト**の結果（`APPLY COMPENSATION` は判定に使わない — 罠 C1）
 *  - ノイズ増幅 > 3.0（S_recommended でも BV711 は 3.10〜3.32。罠 C12）
 *  - 単染色の輝度不足（CD8 PE-Cy7 は未染色比 4.5 で行を測定できない。罠 C10）
 *  - 行列の恒等行（file 行列の Alexa 488-A。実測 0.574 があるのに未補正。罠 C7）
 *  - FMO 不在（サーバ側に判定が無いのでこのパネルで見る）
 *  - 二重エクスポート（`duplicate_of`。罠 P8）
 *
 * 各項目に「なぜ問題か」を日本語1行で添える（WHY）。サーバの detail は
 * 「何が起きたか」なので、その下に補足として並べる。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import api from "../api/client.ts";
import { useCompStore } from "../store/comp.ts";
import { useChannelLabeler } from "../store/labels.ts";
import { useSessionStore } from "../store/session.ts";
import { useUIStore } from "../store/ui.ts";
// 単染色の推定（tube 名 → 主検出器）は補正側の関心事なので CompEditor に置いてある。
import { guessControls, sampleLabel } from "./CompEditor.tsx";

export interface QCPanelProps {
  sampleId: string | null;
}

// ---------------------------------------------------------------------------
// /api/qc の返り値。api/types.ts の QCResponse より細かく見るのでここで定義する。
// ---------------------------------------------------------------------------
type Severity = "error" | "warning" | "info";

interface QcIssue {
  code: string;
  severity?: Severity;
  sample_id?: string | null;
  ch?: string | null;
  detail?: string | null;
}

interface QcSaturation {
  pct_at_max: number;
  pct_negative: number;
  pnr: number;
  n_at_max?: number;
  n_negative?: number;
  min?: number;
  max?: number;
}

interface QcSample {
  sample_id: string;
  tube_name: string | null;
  n_events: number;
  duplicate_of: string | null;
  performance_qc_status: string | null;
  cytometer?: string | null;
  creator?: string | null;
  configuration?: string | null;
  threshold?: string | null;
  btim?: string | null;
  date?: string | null;
  compensation_state?: { state: string; evidence: string } | null;
  saturation: Record<string, QcSaturation>;
  worst_saturated_channel: string | null;
  worst_pct_at_max: number;
  warnings: string[];
}

interface QcComp {
  comp_key: string;
  source?: string;
  notes?: string;
  channels?: string[];
  ok?: boolean;
  cond_2?: number | null;
  det?: number | null;
  noise_gain_per_ch?: Record<string, number>;
  identity_rows?: (string | null)[];
  residual_rms?: number | null;
  residual_max?: number | null;
}

interface QcControl {
  sample_id: string;
  primary_channel: string;
  brightness_ratio: number;
  usable: boolean;
  threshold?: number;
  reason?: string;
}

interface QcResult {
  ok: boolean;
  n_warnings: number;
  n_errors?: number;
  warnings: QcIssue[];
  samples: QcSample[];
  compensation?: QcComp | null;
  controls?: QcControl[];
  comp_key?: string;
}

// ---------------------------------------------------------------------------
// 「なぜ問題か」。サーバの detail が「何が起きたか」なので、こちらは意味を書く。
// ---------------------------------------------------------------------------
const WHY: Record<string, string> = {
  PERFORMANCE_QC_FAIL:
    "サイトメータの日常QC（ビーズ）が通っていない状態での取得。蛍光強度の絶対値と検出器の分離が保証されないので、定量に使うか予備扱いにするかは実験者の判断。",
  HIGH_SATURATION:
    "上限に張り付いたイベントは真の値が失われている。ゲートの分画比率が歪み、表示変換でも補正でも救えない（取得時ゲインの問題）。",
  DUPLICATE_SAMPLE:
    "同じ取得を二重に書き出したファイル。両方を統計に入れると n が水増しされる。",
  NO_COMPENSATION:
    "このデータは未補正のまま保存されている。補正しないと他色素の漏れ込みを陽性集団と誤読する。",
  IDENTITY_ROW:
    "この色素の行が恒等（漏れ込み 0）。実在する漏れ込みが全く補正されない。単染色があるなら実測値でエントリ単位に上書きすること。",
  HIGH_NOISE_GAIN:
    "補正後にこのチャネルのノイズがこの倍率で増幅される。色素の重なりが大きい＝パネル設計の問題を示すサイン。",
  NOT_DIAG_DOMINANT:
    "対角より非対角の和が大きい行。★非対角 >1 自体は異常ではない（PerCP-Cy5.5→BV711 = 2.86 は実測値）が、この行の補正はノイズに敏感になる。",
  DIM_CONTROL:
    "単染色が暗すぎて陽性集団を分離できない。この色素の行は測定できないので、ファイルの $SPILLOVER 値を残すこと。",
  NO_UNSTAINED:
    "未染色が無いと自家蛍光を差し引けない。組織によっては自家蛍光がチャネル間で2桁以上違うので、素の中央値差では係数が壊れる。",
  DOUBLE_COMPENSATION_RISK:
    "既に補正済みのデータにさらに行列を掛けると二重補正になり、陽性集団が負側に飛ぶ。",
  FMO_MISSING:
    "FMO 対照が無いと陽性/陰性の境界を決められない。単染色は補正係数を決めるだけで、ゲートの位置は決められない。",
  NOT_SQUARE: "行列が正方でない。補正の逆行列が作れない。",
  NOT_FINITE: "行列に NaN/Inf が含まれる。補正後の値が全て NaN になる。",
  BAD_DIAGONAL: "対角が 1.0 でない。補正の規約（TRUE = OBS @ inv(S)）が壊れる。",
  SINGULAR:
    "行列が特異に近い。逆行列が数値的に不安定で、補正後の値が信用できない。",
  COMP_KEY_MISMATCH:
    "そのゲートは別の補正行列の下で引かれている。蛍光軸のゲートは補正を変えると意味が変わる。",
};

const CODE_LABEL: Record<string, string> = {
  PERFORMANCE_QC_FAIL: "PERFORMANCE QC STATUS = Fail",
  HIGH_SATURATION: "飽和（上限張り付き）",
  DUPLICATE_SAMPLE: "二重エクスポート",
  NO_COMPENSATION: "補正行列が未設定",
  IDENTITY_ROW: "行列の恒等行",
  HIGH_NOISE_GAIN: "ノイズ増幅",
  NOT_DIAG_DOMINANT: "非対角優位の行",
  DIM_CONTROL: "単染色の輝度不足",
  NO_UNSTAINED: "未染色コントロール不在",
  DOUBLE_COMPENSATION_RISK: "二重補正のおそれ",
  FMO_MISSING: "FMO 不在",
};

// ---------------------------------------------------------------------------
// 表示ヘルパ（styles.css は他担当のファイルなので、独自の見た目はインラインで持つ）
// ---------------------------------------------------------------------------
const COLOR: Record<Severity, string> = {
  error: "#b32020",
  warning: "#b26a00",
  info: "#6b7075",
};
const BG: Record<Severity, string> = {
  error: "#fdf3f2",
  warning: "#fff9ee",
  info: "#f7f8f9",
};
const BORDER: Record<Severity, string> = {
  error: "#f3b6ae",
  warning: "#ecc98a",
  info: "#e2e5e8",
};

function num(v: number | null | undefined, digits = 3): string {
  return v == null || !Number.isFinite(v) ? "—" : v.toFixed(digits);
}
function pct(v: number | null | undefined, digits = 2): string {
  return v == null || !Number.isFinite(v) ? "—" : `${v.toFixed(digits)}%`;
}

function Section(props: {
  title: string;
  count?: number;
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details open={props.open ?? true} style={{ borderTop: "1px solid #e2e5e8" }}>
      <summary
        style={{
          cursor: "pointer",
          padding: "6px 10px",
          fontWeight: 600,
          background: "#fafbfc",
          userSelect: "none",
        }}
      >
        {props.title}
        {props.count != null && (
          <span style={{ color: "#6b7075", fontWeight: 400 }}> （{props.count}）</span>
        )}
      </summary>
      <div style={{ padding: "6px 10px 10px" }}>{props.children}</div>
    </details>
  );
}

export default function QCPanel({ sampleId }: QCPanelProps) {
  const samples = useSessionStore((s) => s.samples);
  const compKey = useCompStore((s) => s.compKey);
  const pushError = useUIStore((s) => s.pushError);
  /** チャネルの表示名（"APC-A" → "CD4 (APC-A)"）。第2引数でサンプルを切り替える。 */
  const labelOf = useChannelLabeler(sampleId);

  const [res, setRes] = useState<QcResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [satThresh, setSatThresh] = useState(5);
  const [brightMin, setBrightMin] = useState(10);
  const [guess, setGuess] = useState(true);

  const guessed = useMemo(() => guessControls(samples), [samples]);
  const nSamples = samples.length;

  const run = useCallback(async () => {
    if (!nSamples) {
      setRes(null);
      return;
    }
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        sample_ids: null,
        comp_key: compKey,
        saturation_threshold_pct: satThresh,
        brightness_min: brightMin,
      };
      // サーバに対照が登録されていない段階でも輝度不足を出したいので、tube 名から
      // 推定した対照を送る（補正タブで確定するとサーバ側の設定が優先される）。
      if (guess && guessed.controls.length) {
        body.controls = guessed.controls;
        body.unstained_sample_id = guessed.unstained;
      }
      const r = (await api.qc.run(body as never)) as unknown as QcResult;
      setRes(r);
    } catch (e) {
      pushError(e, "QC の取得");
      setRes(null);
    } finally {
      setBusy(false);
    }
  }, [nSamples, compKey, satThresh, brightMin, guess, guessed, pushError]);

  useEffect(() => {
    void run();
  }, [run]);

  const tubeOf = useCallback(
    (sid: string | null | undefined): string => {
      if (!sid) return "";
      const s = samples.find((x) => x.sample_id === sid);
      return s ? sampleLabel(s) : sid;
    },
    [samples],
  );

  // --- サーバに判定が無いものをクライアント側で足す -------------------------
  const extraIssues = useMemo<QcIssue[]>(() => {
    const live = samples.filter((s) => !s.duplicate_of);
    if (!live.length) return [];
    const hasFmo = live.some((s) => /fmo/i.test(sampleLabel(s)));
    if (hasFmo) return [];
    return [
      {
        code: "FMO_MISSING",
        severity: "warning",
        sample_id: null,
        ch: null,
        detail: `読み込んだ ${live.length} 本に FMO 対照が1本も無い（tube 名に "FMO" を含むファイルが無い）。`,
      },
    ];
  }, [samples]);

  const issues = useMemo<QcIssue[]>(
    () => [...(res?.warnings ?? []), ...extraIssues],
    [res, extraIssues],
  );

  const grouped = useMemo(() => {
    const m = new Map<string, QcIssue[]>();
    for (const w of issues) {
      const arr = m.get(w.code);
      if (arr) arr.push(w);
      else m.set(w.code, [w]);
    }
    const rank = (s: Severity) => (s === "error" ? 0 : s === "warning" ? 1 : 2);
    return [...m.entries()].sort(
      (a, b) =>
        rank(a[1][0].severity ?? "warning") - rank(b[1][0].severity ?? "warning") ||
        b[1].length - a[1].length,
    );
  }, [issues]);

  const nErr = issues.filter((w) => (w.severity ?? "warning") === "error").length;
  const nWarn = issues.filter((w) => (w.severity ?? "warning") === "warning").length;

  const qcFail = useMemo(() => {
    const rows = (res?.samples ?? []).filter(
      (s) => (s.performance_qc_status ?? "").trim().toLowerCase() !== "pass",
    );
    return { n: rows.length, total: res?.samples.length ?? 0, rows };
  }, [res]);

  const active =
    (res?.samples ?? []).find((s) => s.sample_id === sampleId) ?? res?.samples?.[0] ?? null;

  const satRows = useMemo(() => {
    if (!active) return [];
    return Object.entries(active.saturation)
      .map(([ch, s]) => ({ ch, ...s }))
      .sort((a, b) => b.pct_at_max - a.pct_at_max);
  }, [active]);

  const comp = res?.compensation ?? null;
  const noiseRows = useMemo(
    () => Object.entries(comp?.noise_gain_per_ch ?? {}).sort((a, b) => b[1] - a[1]),
    [comp],
  );

  if (!nSamples) {
    return (
      <div className="placeholder">
        サンプルを読み込むと QC を表示します（PERFORMANCE QC STATUS・飽和率・補正状態・
        ノイズ増幅・単染色の輝度・FMO の有無）。
      </div>
    );
  }

  return (
    <div style={{ fontSize: 12 }}>
      {/* ------------------------------------------------ 常時出す赤バナー */}
      {qcFail.n > 0 && (
        <div
          style={{
            margin: "8px 10px",
            padding: "8px 10px",
            border: `1px solid ${BORDER.error}`,
            background: BG.error,
            borderRadius: 4,
            color: COLOR.error,
          }}
        >
          <div style={{ fontWeight: 700 }}>
            PERFORMANCE QC STATUS = Fail（{qcFail.n}/{qcFail.total} ファイル）
          </div>
          <div style={{ marginTop: 3, color: "#7a3b3b" }}>{WHY.PERFORMANCE_QC_FAIL}</div>
          <div style={{ marginTop: 3, fontSize: 11, color: "#8a5a5a" }}>
            {qcFail.rows.map((s) => s.tube_name ?? s.sample_id).join(", ")}
          </div>
        </div>
      )}

      {/* ---------------------------------------------------------- 操作行 */}
      <div className="panel-actions">
        <button onClick={() => void run()} disabled={busy}>
          {busy ? "判定中…" : "QC を再取得"}
        </button>
        <label className="chk" title="この割合以上が $PnR-1 に張り付いていたら警告する">
          飽和閾値
          <input
            type="number"
            step={1}
            min={0}
            value={satThresh}
            style={{ width: 52 }}
            onChange={(e) => setSatThresh(Number(e.target.value))}
          />
          %
        </label>
        <label className="chk" title="未染色比がこれ未満の単染色は行を測定できない（罠 C10）">
          輝度比下限
          <input
            type="number"
            step={1}
            min={0}
            value={brightMin}
            style={{ width: 52 }}
            onChange={(e) => setBrightMin(Number(e.target.value))}
          />
        </label>
        <label className="chk" title="補正タブで対照を確定していないときの暫定判定">
          <input
            type="checkbox"
            checked={guess}
            onChange={(e) => setGuess(e.target.checked)}
          />
          対照を tube 名から推定
        </label>
      </div>

      <div style={{ padding: "0 10px 8px", color: "#6b7075" }}>
        エラー <b style={{ color: nErr ? COLOR.error : "inherit" }}>{nErr}</b> ／ 警告{" "}
        <b style={{ color: nWarn ? COLOR.warning : "inherit" }}>{nWarn}</b>
        {res?.comp_key && (
          <>
            {"　"}comp_key: {res.comp_key === "raw" ? "raw（無補正）" : res.comp_key.slice(0, 8)}
          </>
        )}
      </div>

      {/* ------------------------------------------------------ 警告の一覧 */}
      <Section title="警告" count={issues.length}>
        {grouped.length === 0 && <div className="hint">警告はありません。</div>}
        {grouped.map(([code, ws]) => {
          const sev = (ws[0].severity ?? "warning") as Severity;
          return (
            <div
              key={code}
              style={{
                marginBottom: 8,
                border: `1px solid ${BORDER[sev]}`,
                background: BG[sev],
                borderRadius: 4,
                padding: "6px 8px",
              }}
            >
              <div style={{ fontWeight: 600, color: COLOR[sev] }}>
                {sev === "error" ? "エラー" : sev === "warning" ? "警告" : "情報"}:{" "}
                {CODE_LABEL[code] ?? code}
                {ws.length > 1 && (
                  <span style={{ fontWeight: 400, color: "#6b7075" }}> ×{ws.length}</span>
                )}
              </div>
              <div style={{ marginTop: 2 }}>{WHY[code] ?? "（この項目の説明は未登録）"}</div>
              {/* 同じ detail が並ぶ（全ファイルが同じ警告）ときは1行にまとめる */}
              {new Set(ws.map((w) => w.detail ?? "")).size === 1 && ws.length > 1 ? (
                <div style={{ marginTop: 4, color: "#5a5f64" }}>
                  <div>{ws[0].detail ?? code}</div>
                  <div style={{ fontSize: 11, marginTop: 2 }}>
                    対象:{" "}
                    {ws
                      .map((w) =>
                        [tubeOf(w.sample_id), w.ch].filter(Boolean).join(" / "),
                      )
                      .join("、")}
                  </div>
                </div>
              ) : (
                <ul style={{ margin: "4px 0 0", paddingLeft: 16, color: "#5a5f64" }}>
                  {ws.slice(0, 12).map((w, i) => (
                    <li key={i} style={{ marginBottom: 1 }}>
                      {w.sample_id && <b>{tubeOf(w.sample_id)}</b>}
                      {w.ch && (
                        <span title={w.ch}> / {labelOf(w.ch, w.sample_id ?? undefined)}</span>
                      )}
                      {(w.sample_id || w.ch) && ": "}
                      {w.detail ?? code}
                    </li>
                  ))}
                  {ws.length > 12 && <li>… 他 {ws.length - 12} 件</li>}
                </ul>
              )}
            </div>
          );
        })}
      </Section>

      {/* ------------------------------------------------------ 飽和レポート */}
      <Section title={`飽和率（${active ? (active.tube_name ?? active.sample_id) : "—"}）`}>
        <div className="hint" style={{ marginBottom: 4 }}>
          $PnR-1 = 262143 に張り付いたイベントの割合。{WHY.HIGH_SATURATION}
        </div>
        <table className="chtable">
          <thead>
            <tr>
              <th>$PnN</th>
              <th title="上限に張り付いた割合">飽和</th>
              <th title="負値の割合">負値</th>
              <th>最小</th>
              <th>最大</th>
            </tr>
          </thead>
          <tbody>
            {satRows.map((r) => (
              <tr key={r.ch}>
                <td>{r.ch}</td>
                <td
                  style={{
                    color: r.pct_at_max >= satThresh ? COLOR.error : "inherit",
                    fontWeight: r.pct_at_max >= satThresh ? 700 : 400,
                  }}
                >
                  {pct(r.pct_at_max)}
                </td>
                <td style={{ color: r.pct_negative > 0 ? COLOR.warning : "inherit" }}>
                  {pct(r.pct_negative)}
                </td>
                <td>{num(r.min, 0)}</td>
                <td>{num(r.max, 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      {/* ---------------------------------------------------------- 補正状態 */}
      <Section title="補正状態（量子化格子テスト）">
        <div className="hint" style={{ marginBottom: 4 }}>
          ★判定に <code>APPLY COMPENSATION</code> キーワードは使わない（罠 C1）。保存値が
          LASERnASF の整数格子に乗るかどうかで見る。行にカーソルを置くと根拠が出る。
        </div>
        <table className="chtable">
          <thead>
            <tr>
              <th>サンプル</th>
              <th>判定</th>
              <th>n</th>
            </tr>
          </thead>
          <tbody>
            {(res?.samples ?? []).map((s) => {
              const st = s.compensation_state?.state ?? "unknown";
              return (
                <tr key={s.sample_id} title={s.compensation_state?.evidence ?? ""}>
                  <td>
                    {s.tube_name ?? s.sample_id}
                    {s.duplicate_of && (
                      <span className="badge dup" style={{ marginLeft: 4 }}>
                        重複
                      </span>
                    )}
                  </td>
                  <td style={{ color: st === "raw" ? COLOR.warning : "inherit" }}>
                    {st === "raw" ? "未補正" : st === "compensated" ? "補正済み" : "不明"}
                  </td>
                  <td>{s.n_events.toLocaleString()}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Section>

      {/* ------------------------------------------------------ 補正行列の QC */}
      <Section title="補正行列">
        {!comp || !comp.channels?.length ? (
          <div style={{ color: COLOR.warning }}>
            補正行列が未設定（comp_key = raw）。{WHY.NO_COMPENSATION}
          </div>
        ) : (
          <>
            <div style={{ marginBottom: 4 }}>
              出所: {comp.source ?? "—"} ／ comp_key {comp.comp_key.slice(0, 8)} ／ cond₂{" "}
              {num(comp.cond_2, 2)} ／ det {num(comp.det, 4)}
            </div>
            <div style={{ marginBottom: 6 }}>
              残差 RMS <b>{num(comp.residual_rms, 4)}</b> ／ max {num(comp.residual_max, 4)}
              <span className="hint"> （★採否は cond ではなく残差で判定する — §8.2-C16）</span>
            </div>
            {!!comp.identity_rows?.filter(Boolean).length && (
              <div style={{ color: COLOR.warning, marginBottom: 6 }}>
                恒等行: {comp.identity_rows.filter(Boolean).join(", ")} — {WHY.IDENTITY_ROW}
              </div>
            )}
            <div className="hint" style={{ marginBottom: 4 }}>
              ノイズ増幅率（inv(S) の列ノルム）。{WHY.HIGH_NOISE_GAIN}
            </div>
            <table className="chtable">
              <thead>
                <tr>
                  <th>検出器</th>
                  <th>増幅率</th>
                </tr>
              </thead>
              <tbody>
                {noiseRows.map(([ch, g]) => (
                  <tr key={ch}>
                    <td title={ch}>{labelOf(ch)}</td>
                    <td
                      style={{
                        color: g > 3 ? COLOR.error : g > 2 ? COLOR.warning : "inherit",
                        fontWeight: g > 3 ? 700 : 400,
                      }}
                    >
                      {num(g, 2)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </Section>

      {/* -------------------------------------------------------- 単染色の輝度 */}
      <Section title="単染色の輝度（未染色比）" count={res?.controls?.length ?? 0}>
        <div className="hint" style={{ marginBottom: 4 }}>
          p99.5 / 未染色。{WHY.DIM_CONTROL}
          {guess && guessed.controls.length > 0 && (
            <> ／ 対照は tube 名から推定（補正タブで確定できる）。</>
          )}
        </div>
        {!res?.controls?.length ? (
          <div className="hint">
            対照が指定されていないので判定していません。補正タブで単染色を割り当てるか、
            上の「対照を tube 名から推定」を有効にしてください。
          </div>
        ) : (
          <table className="chtable">
            <thead>
              <tr>
                <th>対照</th>
                <th>主検出器</th>
                <th>未染色比</th>
                <th>採用</th>
              </tr>
            </thead>
            <tbody>
              {res.controls.map((c) => (
                <tr key={`${c.sample_id}:${c.primary_channel}`} title={c.reason ?? ""}>
                  <td>{tubeOf(c.sample_id)}</td>
                  <td title={c.primary_channel}>
                    {labelOf(c.primary_channel, c.sample_id)}
                  </td>
                  <td
                    style={{
                      color: c.usable ? "inherit" : COLOR.error,
                      fontWeight: c.usable ? 400 : 700,
                    }}
                  >
                    ×{num(c.brightness_ratio, 1)}
                  </td>
                  <td style={{ color: c.usable ? "#1e7a3c" : COLOR.error }}>
                    {c.usable ? "可" : "不可"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      {/* ---------------------------------------------------------- 取得条件 */}
      <Section title="取得条件" open={false}>
        {active ? (
          <table className="chtable">
            <tbody>
              <tr>
                <td>サイトメータ</td>
                <td style={{ textAlign: "left" }}>{active.cytometer ?? "—"}</td>
              </tr>
              <tr>
                <td>取得ソフト</td>
                <td style={{ textAlign: "left" }}>{active.creator ?? "—"}</td>
              </tr>
              <tr>
                <td>構成</td>
                <td style={{ textAlign: "left" }}>{active.configuration ?? "—"}</td>
              </tr>
              <tr>
                <td>閾値</td>
                <td style={{ textAlign: "left" }}>{active.threshold ?? "—"}</td>
              </tr>
              <tr>
                <td>取得日時</td>
                <td style={{ textAlign: "left" }}>
                  {active.date ?? "—"} {active.btim ?? ""}
                </td>
              </tr>
              <tr>
                <td>PERFORMANCE QC</td>
                <td
                  style={{
                    textAlign: "left",
                    color:
                      (active.performance_qc_status ?? "").toLowerCase() === "pass"
                        ? "#1e7a3c"
                        : COLOR.error,
                    fontWeight: 700,
                  }}
                >
                  {active.performance_qc_status ?? "—"}
                </td>
              </tr>
            </tbody>
          </table>
        ) : (
          <div className="hint">サンプルを選択してください。</div>
        )}
      </Section>
    </div>
  );
}
