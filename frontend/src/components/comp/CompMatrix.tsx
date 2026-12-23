/**
 * 行列の表。行 = 漏れる色素、列 = 受ける検出器。
 *
 * ★30色を超えると 1000 マス以上になる。入力欄は編集中の1マスだけに置き、
 *   行ごとに memo して、触った行だけを描き直す。
 * ★1 を超える値も正当（検出器の電圧しだいで起きる）。異常の色は負の値だけに使う。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import type { Provenance } from "../../api/types.ts";
import { aligned, setCell } from "../../store/compWork.ts";
import type { Matrix, Measurement } from "../../store/compWork.ts";
import type { ChannelNames } from "./names.ts";

export interface Cell {
  i: number;
  j: number;
}

export function cellText(v: number): string {
  if (!Number.isFinite(v)) return "—";
  if (v === 0) return "0";
  return Math.abs(v) < 0.0005 ? (v < 0 ? "-0.000" : "0.000") : v.toFixed(3);
}

/** 入力欄に出す値。表より1桁細かく、端数は出さない。 */
export const editText = (v: number): string => String(Number(v.toFixed(4)));

/**
 * 入力された文字を値に直す。null = 何もしない。
 * ★空欄や、変わっていない値は確定しない。確定するとそのマスの出所が「手入力」に
 *   なり、ファイルや実測から来た値だったことが分からなくなる。
 */
export function commitNumber(text: string, now: number): number | null {
  const t = text.trim();
  if (!t || t === editText(now)) return null;
  const v = Number(t);
  return !Number.isFinite(v) || v === now ? null : v;
}

interface Editing extends Cell {
  text: string;
  /** 打ち始めの1字で開いた（全選択すると、次の字がそれを消してしまう）。 */
  typed: boolean;
}

interface RowProps {
  i: number;
  name: string;
  title: string;
  values: number[];
  prov: Provenance[];
  /** 測った値（裏づけのあるマスだけ）。 */
  measured: (number | null)[] | null;
  /** この行で選んでいる列。 */
  sel: number | null;
  /** 選んでいるマスの列（十字）。 */
  col: number | null;
  /** この行で編集中のマス。 */
  edit: Editing | null;
  onText: (text: string) => void;
  onDone: (keep: boolean) => void;
}

const Row = memo(function Row(p: RowProps) {
  return (
    <tr className={p.sel !== null ? "on" : undefined}>
      <th scope="row" title={p.title}>
        {p.name}
      </th>
      {p.values.map((v, j) => {
        if (j === p.i) {
          return (
            <td key={j} className={`diag${p.col === j ? " col" : ""}`} data-i={p.i} data-j={j}>
              1
            </td>
          );
        }
        const from = p.prov[j] ?? "default";
        const m = p.measured?.[j] ?? null;
        const other = m !== null && Math.abs(m - v) >= 0.0005 ? m : null;
        const cls = [
          `prov-${from}`,
          p.sel === j ? "sel" : "",
          p.col === j ? "col" : "",
          v < 0 ? "neg" : Math.abs(v) < 0.005 ? "tiny" : v >= 0.1 ? "big" : "",
        ];
        return (
          <td
            key={j}
            className={cls.filter(Boolean).join(" ")}
            data-i={p.i}
            data-j={j}
            /* 0..1 の値。濃さは CSS が決める（√ で小さい漏れ込みも見えるように） */
            style={{ "--heat": Math.sqrt(Math.min(Math.abs(v), 1)) } as React.CSSProperties}
          >
            {p.edit?.j === j ? (
              <input
                autoFocus
                className="cmx-in"
                inputMode="decimal"
                value={p.edit.text}
                aria-label={`${p.name} の漏れ込み`}
                onFocus={(e) => {
                  if (!p.edit?.typed) e.currentTarget.select();
                }}
                onChange={(e) => p.onText(e.target.value)}
                onBlur={() => p.onDone(true)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === "Escape") {
                    e.preventDefault();
                    p.onDone(e.key === "Enter");
                  }
                  e.stopPropagation();
                }}
              />
            ) : (
              <span className="v">{cellText(v)}</span>
            )}
            {other !== null && (
              <button
                type="button"
                className="alt"
                tabIndex={-1}
                data-take=""
                title="単染色で測った値。押すとこの値にする"
              >
                {cellText(other)}
              </button>
            )}
          </td>
        );
      })}
    </tr>
  );
});

export interface CompMatrixProps {
  m: Matrix;
  run: Measurement | null;
  sel: Cell | null;
  onSel: (c: Cell) => void;
  names: ChannelNames;
  /** 測った値との違いをマスの下に出すか。 */
  showMeasured: boolean;
}

export default function CompMatrix({ m, run, sel, onSel, names, showMeasured }: CompMatrixProps) {
  const box = useRef<HTMLDivElement | null>(null);
  const [edit, setEdit] = useState<Editing | null>(null);
  const n = m.channels.length;

  const measured = useMemo(() => {
    if (!run || !showMeasured) return null;
    const v = aligned(run.measured, run.channels, m.channels);
    const at = m.channels.map((c) => run.channels.indexOf(c));
    return v.map((row, i) => row.map((x, j) => (run.prov[at[i]!]?.[at[j]!] === "measured" ? x : null)));
  }, [run, showMeasured, m.channels]);

  // 別の行列に替わったら、編集中の欄を閉じる
  useEffect(() => setEdit(null), [m.channels]);

  const take = (e: MouseEvent): Cell | null => {
    const td = (e.target as HTMLElement).closest<HTMLElement>("td[data-i]");
    return td ? { i: Number(td.dataset.i), j: Number(td.dataset.j) } : null;
  };

  const begin = (c: Cell, first?: string) => {
    if (c.i === c.j) return;
    setEdit({ ...c, text: first ?? editText(m.matrix[c.i]?.[c.j] ?? 0), typed: first !== undefined });
  };

  // ★行の memo を効かせるため、渡す関数は作り直さない
  const now = useRef({ edit, m });
  now.current = { edit, m };
  const onText = useCallback(
    (text: string) => setEdit((cur) => (cur ? { ...cur, text } : cur)),
    [],
  );
  const onDone = useCallback((keep: boolean) => {
    const { edit: e, m: cur } = now.current;
    if (!e) return;
    now.current.edit = null; // Enter の後に続けて来る blur で二度確定しない
    if (keep) {
      const v = commitNumber(e.text, cur.matrix[e.i]?.[e.j] ?? 0);
      if (v !== null) setCell(e.i, e.j, v);
    }
    setEdit(null);
    box.current?.focus({ preventScroll: true });
  }, []);

  const onKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || !n) return;
    const step = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
    if (step) {
      e.preventDefault();
      const c = sel ?? { i: 0, j: 0 };
      const clamp = (v: number) => Math.max(0, Math.min(n - 1, v));
      onSel({ i: clamp(c.i + step[0]!), j: clamp(c.j + step[1]!) });
    } else if (sel && (e.key === "Enter" || /^[0-9.-]$/.test(e.key))) {
      e.preventDefault();
      begin(sel, e.key === "Enter" ? undefined : e.key);
    }
  };

  // キーで動かしたマスを見える所に出す
  useEffect(() => {
    if (!sel) return;
    box.current
      ?.querySelector(`td[data-i="${sel.i}"][data-j="${sel.j}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [sel]);

  return (
    <div
      ref={box}
      className={`cmx-box${n > 16 ? " dense" : ""}`}
      tabIndex={0}
      onKeyDown={onKey}
      onClick={(e) => {
        const c = take(e);
        if (!c) return;
        const v = measured?.[c.i]?.[c.j];
        if ((e.target as HTMLElement).closest("[data-take]") && v != null) {
          setCell(c.i, c.j, v, "measured");
        }
        onSel(c);
      }}
      onDoubleClick={(e) => {
        const c = take(e);
        if (c) begin(c);
      }}
    >
      <table className="cmx" style={{ "--n": n } as React.CSSProperties}>
        <thead>
          <tr>
            <th className="corner">
              <span>色素</span>
              <span>検出器</span>
            </th>
            {m.channels.map((c, j) => (
              <th key={c} scope="col" className={sel?.j === j ? "col" : undefined} title={names.full(c)}>
                {names.short(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {m.channels.map((c, i) => (
            <Row
              key={c}
              i={i}
              name={names.short(c)}
              title={names.full(c)}
              values={m.matrix[i]!}
              prov={m.prov[i]!}
              measured={measured?.[i] ?? null}
              sel={sel?.i === i ? sel.j : null}
              col={sel?.j ?? null}
              edit={edit?.i === i ? edit : null}
              onText={onText}
              onDone={onDone}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}
