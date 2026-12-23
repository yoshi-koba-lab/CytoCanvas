/** 右: 選んだ組の補正前後の図と、その値の候補。行列全体の残差と注意。 */
import { useMemo, useState } from "react";
import type { CompQC, Provenance, SampleMeta } from "../../api/types.ts";
import { num } from "../../lib/format.ts";
import { tubeName } from "../../lib/controls.ts";
import type { Role } from "../../lib/controls.ts";
import { RAW } from "../../store/comp.ts";
import { aligned, setCell } from "../../store/compWork.ts";
import type { Matrix, Measurement } from "../../store/compWork.ts";
import { useSpecOf } from "../../store/display.ts";
import { fallbackDisplayRange } from "../../lib/ranges.ts";
import { scatterPopulation } from "../../store/gates.ts";
import { useGatesFor } from "../../store/gateScope.ts";
import { cellText, commitNumber, editText } from "./CompMatrix.tsx";
import type { Cell } from "./CompMatrix.tsx";
import MiniPlot from "./MiniPlot.tsx";
import type { ChannelNames } from "./names.ts";
import type { CompCheck } from "./useCompCheck.ts";

/** 残差の目安。これを超えたら色を付ける。 */
const RMS_OK = 0.15;
const MAX_OK = 0.35;

export const PROV_LABEL: Record<Provenance, string> = {
  self: "対角",
  file: "ファイル",
  measured: "単染色",
  manual: "手入力",
  default: "未設定",
};

/** 判定の注意を、何が起きるかの1行にする。 */
const ISSUE: Record<string, string> = {
  NOT_SQUARE: "行と列の数が合っていません",
  NOT_FINITE: "数でない値が入っています",
  DIAG_NOT_ONE: "対角が 1 ではありません",
  SINGULAR: "似た行があって、補正を計算できません",
  NEGATIVE_OFFDIAG: "負の値があります（補正のしすぎ）",
  IDENTITY_ROW: "漏れ込みがすべて 0 です",
  HIGH_NOISE_GAIN: "補正でばらつきが大きく広がります",
  ILL_CONDITIONED: "色素どうしがよく似ていて、補正が不安定です",
  NOT_DIAG_DOMINANT: "ほかの検出器への漏れが、自分の検出器より大きい色素です",
};

export interface CompSideProps {
  m: Matrix;
  sel: Cell | null;
  onSel: (c: Cell) => void;
  check: CompCheck;
  /** 図に出せるサンプル。 */
  samples: SampleMeta[];
  roles: Record<string, Role>;
  /** 土台にするファイル。 */
  base: SampleMeta | null;
  names: ChannelNames;
  /** 行列が無いときに図に出す2軸。 */
  fallback: [string | null, string | null];
}

interface Candidate {
  key: string;
  label: string;
  note?: string;
  value: number;
  prov: Provenance;
}

function candidates(
  m: Matrix,
  sel: Cell,
  runs: Measurement[],
  base: SampleMeta | null,
  samples: SampleMeta[],
): Candidate[] {
  const from = m.channels[sel.i]!;
  const to = m.channels[sel.j]!;
  const out: Candidate[] = [];
  const file = base?.spillover
    ? aligned(base.spillover.matrix, base.spillover.names, [from, to])[0]![1]
    : null;
  if (base && file !== null && file !== undefined) {
    out.push({ key: "file", label: "ファイル", note: tubeName(base), value: file, prov: "file" });
  }
  for (const [k, run] of runs.entries()) {
    const i = run.channels.indexOf(from);
    const j = run.channels.indexOf(to);
    if (i < 0 || j < 0 || run.prov[i]?.[j] !== "measured") continue;
    out.push({
      key: `run${k}`,
      label: "単染色",
      note: runs.length > 1 ? run.label : undefined,
      value: run.measured[i]![j]!,
      prov: "measured",
    });
  }
  // 同じ色の対照が何本かあるとき、または裏づけが弱くて採らなかったとき
  const latest = runs[0];
  const tubes = (latest?.perControl ?? []).filter((c) => c.primary_channel === from);
  const taken = out.some((c) => c.prov === "measured");
  for (const c of tubes) {
    const v = c.row?.[to];
    if (v == null || !Number.isFinite(v) || (taken && tubes.length < 2)) continue;
    const s = samples.find((x) => x.sample_id === c.sample_id);
    const snr = c.snr?.[to];
    out.push({
      key: `tube${c.sample_id}`,
      label: s ? tubeName(s) : c.sample_id,
      note: [snr != null ? `S/N ${snr.toFixed(1)}` : "", c.accepted?.[to] === false ? "裏づけが弱い" : ""]
        .filter(Boolean)
        .join("・"),
      value: v,
      prov: "measured",
    });
  }
  return out;
}

export default function CompSide(props: CompSideProps) {
  const { m, sel, check, samples, roles, names, fallback } = props;
  const pair = sel && sel.i !== sel.j ? sel : null;
  const from = pair ? (m.channels[pair.i] ?? null) : fallback[0];
  const to = pair ? (m.channels[pair.j] ?? null) : fallback[1];

  // 図のサンプル。選ばなければ、その色素の単染色
  const [picked, setPicked] = useState<string | null>(null);
  const control = samples.find((s) => roles[s.sample_id] === from) ?? null;
  const sample =
    samples.find((s) => s.sample_id === picked) ?? control ?? samples[0] ?? null;
  const gates = useGatesFor(sample?.sample_id ?? null);
  const pop = useMemo(() => scatterPopulation(gates, sample), [gates, sample]);

  const specOf = useSpecOf();
  const xSpec = specOf(from, sample?.sample_id);
  const ySpec = specOf(to, sample?.sample_id);
  const plot = {
    sampleId: sample?.sample_id ?? null,
    gateId: pop?.id ?? null,
    x: from,
    y: to,
    xSpec,
    ySpec,
    // 前と後で軸をそろえる
    xRange: fallbackDisplayRange(xSpec),
    yRange: fallbackDisplayRange(ySpec),
  };

  return (
    <aside className="cs">
      <header className="cs-pair">
        {from && to ? (
          <>
            <b>{names.short(from)}</b>
            <i>→</i>
            <b>{names.short(to)}</b>
          </>
        ) : (
          <b>—</b>
        )}
        {pair && <ValueBox m={m} cell={pair} />}
      </header>

      {pair && <Candidates {...props} cell={pair} />}

      <div className="cs-plots">
        <select
          aria-label="図のサンプル"
          value={picked ?? ""}
          onChange={(e) => setPicked(e.target.value || null)}
        >
          <option value="">{control ? `単染色: ${tubeName(control)}` : tubeName0(sample)}</option>
          {samples.map((s) => (
            <option key={s.sample_id} value={s.sample_id}>
              {tubeName(s)}
            </option>
          ))}
        </select>
        <MiniPlot title={pop ? `補正前（${pop.name}）` : "補正前"} {...plot} compKey={RAW} />
        <MiniPlot title={pop ? `補正後（${pop.name}）` : "補正後"} {...plot} compKey={check.key} />
      </div>

      <Residuals {...props} />
      <Issues qc={check.qc} names={names} />
    </aside>
  );
}

const tubeName0 = (s: SampleMeta | null): string => (s ? tubeName(s) : "サンプルなし");

function ValueBox({ m, cell }: { m: Matrix; cell: Cell }) {
  const v = m.matrix[cell.i]?.[cell.j] ?? 0;
  const commit = (el: HTMLInputElement) => {
    const x = commitNumber(el.value, v);
    if (x !== null) setCell(cell.i, cell.j, x);
    else el.value = editText(v);
  };
  return (
    <input
      key={`${cell.i}-${cell.j}-${v}`}
      type="number"
      step={0.01}
      defaultValue={editText(v)}
      aria-label="漏れ込みの値"
      onBlur={(e) => commit(e.currentTarget)}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit(e.currentTarget);
      }}
    />
  );
}

function Candidates({
  m,
  cell,
  check,
  base,
  samples,
}: CompSideProps & { cell: Cell }) {
  const runs = check.runs;
  const list = useMemo(
    () => candidates(m, cell, runs, base, samples),
    [m, cell, runs, base, samples],
  );
  const v = m.matrix[cell.i]?.[cell.j] ?? 0;
  const from = m.prov[cell.i]?.[cell.j] ?? "default";
  const isNow = (c: Candidate) => c.prov === from && Math.abs(c.value - v) < 1e-9;
  return (
    <ul className="cs-cand">
      {!list.some(isNow) && (
        <li className={`on prov-${from}`}>
          <span className="l">{PROV_LABEL[from]}</span>
          <span className="v">{cellText(v)}</span>
        </li>
      )}
      {list.map((c) => (
        <li key={c.key} className={`prov-${c.prov}${isNow(c) ? " on" : ""}`}>
          <button type="button" onClick={() => setCell(cell.i, cell.j, c.value, c.prov)}>
            <span className="l">{c.label}</span>
            {c.note && <span className="n truncate">{c.note}</span>}
            <span className="v">{cellText(c.value)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Residuals({ m, check, names, onSel }: CompSideProps) {
  const r = check.residuals;
  const tone = (v: number | null | undefined, ok: number) =>
    v == null ? "" : Math.abs(v) < ok ? " ok" : " bad";
  const worst = useMemo(() => {
    // 同じ組を何本かで測っていたら、いちばん残っているものだけ
    const by = new Map<string, NonNullable<typeof r>["entries"][number]>();
    for (const e of r?.entries ?? []) {
      const k = `${e.from}\n${e.to}`;
      const cur = by.get(k);
      if (!cur || Math.abs(e.slope_comp) > Math.abs(cur.slope_comp)) by.set(k, e);
    }
    return [...by.values()]
      .filter((e) => Math.abs(e.slope_comp) >= 0.05)
      .sort((a, b) => Math.abs(b.slope_comp) - Math.abs(a.slope_comp))
      .slice(0, 4);
  }, [r]);
  if (!r && !check.busy && !check.error) return null;
  return (
    <section className="cs-res">
      <h4>
        残っている漏れ込み
        {check.busy && <span className="spinner" />}
      </h4>
      {check.error && <p className="cs-err">{check.error}</p>}
      {r && (
        <>
          <dl>
            <div className={tone(r.rms_comp, RMS_OK)} title={`${RMS_OK} 未満が目安`}>
              <dt>平均（RMS）</dt>
              <dd>{num(r.rms_comp)}</dd>
            </div>
            <div className={tone(r.max_comp, MAX_OK)} title={`${MAX_OK} 未満が目安`}>
              <dt>最大</dt>
              <dd>{num(r.max_comp)}</dd>
            </div>
            <div>
              <dt>補正前（RMS）</dt>
              <dd>{num(r.rms_raw)}</dd>
            </div>
          </dl>
          {worst.length > 0 && (
            <ul>
              {worst.map((e, k) => {
                const i = m.channels.indexOf(e.from);
                const j = m.channels.indexOf(e.to);
                return (
                  <li key={k}>
                    <button
                      type="button"
                      disabled={i < 0 || j < 0}
                      onClick={() => onSel({ i, j })}
                    >
                      <span>
                        {names.short(e.from)} → {names.short(e.to)}
                      </span>
                      <span className="v">{num(e.slope_comp)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function Issues({ qc, names }: { qc: CompQC | null; names: ChannelNames }) {
  // 同じ注意は、当てはまる検出器をまとめて1行にする
  const rows = useMemo(() => {
    const by = new Map<string, { bad: boolean; chs: string[] }>();
    for (const [list, bad] of [
      [qc?.errors ?? [], true],
      [qc?.warnings ?? [], false],
    ] as const) {
      for (const x of list) {
        const cur = by.get(x.code) ?? { bad, chs: [] };
        if (x.ch && !cur.chs.includes(x.ch)) cur.chs.push(x.ch);
        by.set(x.code, cur);
      }
    }
    return [...by];
  }, [qc]);
  if (!rows.length) return null;
  return (
    <ul className="cs-iss">
      {rows.map(([code, { bad, chs }]) => (
        <li key={code} className={bad ? "bad" : undefined}>
          <span>{ISSUE[code] ?? code}</span>
          {chs.length > 0 && <small>{chs.map((c) => names.short(c)).join("、")}</small>}
        </li>
      ))}
    </ul>
  );
}
