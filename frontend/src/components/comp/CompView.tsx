/**
 * 補正の画面。左 = 単染色の割り当て / 中央 = 行列 / 右 = 選んだ組と、行列全体の確認。
 *
 * ★直した値は「適用」を押すまで書類に入らない。押す前から、図と残差は
 *   画面に出ている行列で描く（useCompCheck）。
 */
import { useEffect, useMemo, useState } from "react";
import type { Provenance, SampleMeta } from "../../api/types.ts";
import { plotAxesOf } from "../../lib/channels.ts";
import { detectorsOf, rolesOf, tubeName } from "../../lib/controls.ts";
import { groupOf, ownScope, useCompStore } from "../../store/comp.ts";
import {
  adoptMeasurement,
  applyMatrix,
  clearMatrix,
  discardDraft,
  isDirty,
  measuredCount,
  setNotes,
  shownMatrix,
  startFromZero,
  takeFileMatrix,
  useCompWork,
  workOf,
} from "../../store/compWork.ts";
import type { Matrix } from "../../store/compWork.ts";
import { useSessionStore } from "../../store/session.ts";
import Icon from "../Icon.tsx";
import Menu from "../Menu.tsx";
import type { MenuEntry } from "../Menu.tsx";
import CompControls from "./CompControls.tsx";
import CompMatrix from "./CompMatrix.tsx";
import type { Cell } from "./CompMatrix.tsx";
import CompSide, { PROV_LABEL } from "./CompSide.tsx";
import { useChannelNames } from "./names.ts";
import { useCompCheck } from "./useCompCheck.ts";

const NONE = {};

/** 凡例に出す出所。 */
const LEGEND: Provenance[] = ["file", "measured", "manual", "default"];

/** ファイルに記録された行列を、中身の違うものだけにまとめる。 */
export function fileMatrices(
  samples: readonly SampleMeta[],
): { sample: SampleMeta; count: number; empty: boolean }[] {
  const by = new Map<string, { sample: SampleMeta; count: number; empty: boolean }>();
  for (const s of samples) {
    const sp = s.spillover;
    if (!sp?.names.length) continue;
    const key = JSON.stringify([sp.names, sp.matrix]);
    const cur = by.get(key);
    if (cur) cur.count += 1;
    else {
      const empty = sp.matrix.every((r, i) => r.every((v, j) => i === j || v === 0));
      by.set(key, { sample: s, count: 1, empty });
    }
  }
  // 漏れ込みの入っていない行列（単染色を録る前の雛形）は後ろへ
  return [...by.values()].sort((a, b) => Number(a.empty) - Number(b.empty) || b.count - a.count);
}

/** いちばん大きい漏れ込み（最初に見る組）。 */
export function largestCell(m: Matrix): Cell | null {
  let best: Cell | null = null;
  let top = -1;
  m.matrix.forEach((row, i) =>
    row.forEach((v, j) => {
      if (i !== j && Math.abs(v) > top) {
        top = Math.abs(v);
        best = { i, j };
      }
    }),
  );
  return best;
}

export default function CompView({ onClose }: { onClose: () => void }) {
  const comp = useCompStore();
  const samples = useSessionStore((s) => s.samples);
  const active = useSessionStore((s) => s.samples.find((x) => x.sample_id === s.activeSampleId));

  // ---- どの行列を見るか -----------------------------------------------------
  const [group, setGroup] = useState<string | null>(
    () => groupOf(useCompStore.getState().groups, active?.sample_id)?.id ?? null,
  );
  const chosen = comp.groups.find((g) => g.id === group) ?? null;
  const scope = ownScope(comp.groups, group);
  const ready = comp.compKey !== null && comp.scope === scope;
  const { load } = comp;
  useEffect(() => void load(scope), [scope, load]);

  // その行列を使うサンプル
  const members = useMemo(() => {
    const mine = scope ? comp.groups.find((g) => g.id === scope) : null;
    if (mine) return samples.filter((s) => mine.samples.includes(s.sample_id));
    const apart = new Set(comp.groups.filter((g) => g.own_comp).flatMap((g) => g.samples));
    return samples.filter((s) => !apart.has(s.sample_id));
  }, [samples, comp.groups, scope]);

  // ---- 行列と対照 -----------------------------------------------------------
  const work = useCompWork((s) => workOf(s, scope));
  const saved = ready ? comp.roles : NONE;
  const roles = useMemo(() => rolesOf(members, work.picked, saved), [members, work.picked, saved]);
  const dirty = ready && isDirty(comp, work);
  const { channels, matrix, provenance, source, notes, commonKey, groups } = comp;
  const m = useMemo(
    () => shownMatrix(useCompStore.getState(), work),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [work, channels, matrix, provenance, source, notes, commonKey, groups],
  );
  const files = useMemo(() => fileMatrices(members), [members]);
  const base =
    members.find((s) => s.sample_id === work.base) ??
    files.find((f) => !f.empty)?.sample ??
    null;
  const check = useCompCheck({
    ready,
    scope,
    matrix: m,
    dirty,
    roles,
    base: base?.sample_id ?? null,
  });

  const shape = m.channels.join("\n");
  const [picked, setPicked] = useState<{ of: string; cell: Cell } | null>(null);
  // 行列が替わったときだけ決め直す（値を直すたびに選択が動かないように）
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const first = useMemo(() => largestCell(m), [shape]);
  const sel = picked?.of === shape ? picked.cell : first;
  const select = (cell: Cell) => setPicked({ of: shape, cell });

  const [showMeasured, setShowMeasured] = useState(true);
  const names = useChannelNames(
    members.find((s) => detectorsOf(s).some((c) => m.channels.includes(c.name))) ??
      members[0] ??
      null,
  );

  const sources = (): MenuEntry[] => [
    ...(check.runs.length
      ? [
          { heading: "単染色で測った値" },
          ...check.runs.map((r) => ({
            label: r.label,
            note: `${measuredCount(r)} マス`,
            disabled: !measuredCount(r),
            run: () => adoptMeasurement(r),
          })),
        ]
      : []),
    ...(files.length
      ? [
          { heading: "ファイルの行列" },
          ...files.map((f) => ({
            label: tubeName(f.sample),
            note: f.empty ? "すべて 0" : f.count > 1 ? `ほか ${f.count - 1} 本も同じ` : undefined,
            run: () => takeFileMatrix(f.sample),
          })),
        ]
      : []),
    ...(check.runs.length || files.length ? ["sep" as const] : []),
    { label: "すべて 0 から入力", run: () => startFromZero(members[0] ?? null) },
  ];

  return (
    <div className="cv">
      <header className="cv-bar">
        <h2>補正</h2>
        {comp.groups.length > 0 && (
          <>
            <select
              aria-label="どのサンプルの補正か"
              value={group ?? ""}
              onChange={(e) => setGroup(e.target.value || null)}
            >
              <option value="">共通</option>
              {comp.groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
            {chosen && (
              <label className="chk">
                <input
                  type="checkbox"
                  checked={chosen.own_comp}
                  disabled={comp.busy}
                  onChange={(e) =>
                    void comp.setGroups(
                      comp.groups.map((g) => ({
                        id: g.id,
                        name: g.name,
                        samples: g.samples,
                        own_comp: g.id === chosen.id ? e.target.checked : g.own_comp,
                      })),
                      e.target.checked ? `補正を分ける（${chosen.name}）` : `共通の補正にする（${chosen.name}）`,
                    )
                  }
                />
                このグループだけの行列
              </label>
            )}
          </>
        )}
        <span className="cv-n">{members.length} サンプル</span>
        {m.channels.length > 0 && (
          <Menu items={sources} ariaLabel="行列を選ぶ">
            行列を選ぶ
            <Icon name="chevron-down" size={12} />
          </Menu>
        )}
        <span className="cv-gap" />
        {dirty && (
          <>
            <span className="badge accent">未適用</span>
            <button type="button" className="ghost" onClick={discardDraft}>
              変更を捨てる
            </button>
          </>
        )}
        <button
          type="button"
          disabled={comp.busy || !ready || !comp.channels.length}
          onClick={() => void clearMatrix()}
        >
          補正しない
        </button>
        <button
          type="button"
          className="primary"
          disabled={comp.busy || !dirty || !m.channels.length || (check.qc !== null && !check.qc.ok)}
          onClick={() => void applyMatrix(roles)}
        >
          適用
        </button>
        <button type="button" className="ghost icon" aria-label="閉じる" title="閉じる" onClick={onClose}>
          <Icon name="close" />
        </button>
      </header>

      <div className="cv-body">
        <CompControls scope={scope} samples={members} roles={roles} run={check.run} names={names} />

        <section className="cv-mid">
          {m.channels.length > 0 ? (
            <>
              <CompMatrix
                key={scope ?? ""}
                m={m}
                run={check.run}
                sel={sel}
                onSel={select}
                names={names}
                showMeasured={showMeasured}
              />
              <footer className="cv-foot">
                <ul className="cv-legend">
                  {LEGEND.map((p) => (
                    <li key={p} className={`prov-${p}`}>
                      {PROV_LABEL[p]}
                    </li>
                  ))}
                </ul>
                {check.run && (
                  <label className="chk">
                    <input
                      type="checkbox"
                      checked={showMeasured}
                      onChange={(e) => setShowMeasured(e.target.checked)}
                    />
                    単染色の値と違うマスに、その値を出す
                  </label>
                )}
                <Notes key={m.notes} value={m.notes} />
              </footer>
            </>
          ) : (
            <div className="cv-none">
              <h3>補正なし</h3>
              {check.run && measuredCount(check.run) > 0 && (
                <button type="button" className="primary" onClick={() => adoptMeasurement(check.run!)}>
                  単染色で測った値を使う（{measuredCount(check.run)} マス）
                </button>
              )}
              {files
                .filter((f) => !f.empty)
                .slice(0, 3)
                .map((f) => (
                  <button key={f.sample.sample_id} type="button" onClick={() => takeFileMatrix(f.sample)}>
                    ファイルの行列を使う（{tubeName(f.sample)}
                    {f.count > 1 ? ` ほか ${f.count - 1} 本` : ""}）
                  </button>
                ))}
              <button type="button" onClick={() => startFromZero(members[0] ?? null)}>
                すべて 0 から入力
              </button>
            </div>
          )}
        </section>

        <CompSide
          m={m}
          sel={sel}
          onSel={select}
          check={check}
          samples={members}
          roles={roles}
          base={base}
          names={names}
          fallback={fallbackPair(members[0] ?? null)}
        />
      </div>
    </div>
  );
}

/** 行列が無いときの2軸（はじめの2色。無ければ散乱）。 */
function fallbackPair(s: SampleMeta | null): [string | null, string | null] {
  const d = detectorsOf(s);
  return d.length >= 2 ? [d[0]!.name, d[1]!.name] : plotAxesOf(s);
}

function Notes({ value }: { value: string }) {
  return (
    <textarea
      className="cv-notes"
      rows={1}
      defaultValue={value}
      placeholder="メモ"
      aria-label="メモ"
      onBlur={(e) => setNotes(e.target.value)}
    />
  );
}
