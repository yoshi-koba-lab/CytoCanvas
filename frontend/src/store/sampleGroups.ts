/** サンプルのグループ分けと、一覧の並び。 */
import type { GroupSpec, SampleGroup, SampleMeta } from "../api/types.ts";
import { groupOf, useCompStore } from "./comp.ts";
import { useSessionStore } from "./session.ts";

export interface SampleSection {
  /** null は、どのグループにも入れていないもの。 */
  group: SampleGroup | null;
  samples: SampleMeta[];
}

/** 一覧に出す順。グループごとに並べ、入れていないものを最後に置く。 */
export function sampleSections(
  samples: readonly SampleMeta[],
  groups: readonly SampleGroup[],
): SampleSection[] {
  const out: SampleSection[] = groups.map((group) => ({
    group,
    samples: samples.filter((s) => group.samples.includes(s.sample_id)),
  }));
  const rest = samples.filter((s) => !groupOf(groups, s.sample_id));
  if (rest.length || !out.length) out.push({ group: null, samples: rest });
  return out;
}

/** 一覧と同じ順に並べたサンプル。 */
export function samplesInOrder(): SampleMeta[] {
  return sampleSections(useSessionStore.getState().samples, useCompStore.getState().groups)
    .flatMap((s) => s.samples);
}

/** 一覧で隣のサンプルへ移る。端では止まる。 */
export function stepSample(by: 1 | -1): void {
  const { activeSampleId, setActiveSample } = useSessionStore.getState();
  const all = samplesInOrder();
  const next = all[all.findIndex((s) => s.sample_id === activeSampleId) + by];
  if (next) setActiveSample(next.sample_id);
}

// ---------------------------------------------------------------------------
// グループを変える
// ---------------------------------------------------------------------------
const specs = (): GroupSpec[] =>
  useCompStore.getState().groups.map(({ id, name, samples, own_comp }) => ({ id, name, samples, own_comp }));

/** `ids` をほかのグループから抜く。空になったグループは無くなる。 */
const without = (groups: GroupSpec[], ids: readonly string[]) =>
  groups
    .map((g) => ({ ...g, samples: g.samples.filter((s) => !ids.includes(s)) }))
    .filter((g) => g.samples.length);

/** 新しいグループにする。作ったグループの id を返す。 */
export async function makeGroup(ids: readonly string[]): Promise<string | null> {
  const { groups, setGroups } = useCompStore.getState();
  const used = new Set(groups.map((g) => g.name));
  let k = groups.length + 1;
  while (used.has(`グループ ${k}`)) k += 1;
  // 補正を分けたグループの一部を抜き出すときは、その補正も引き継ぐ
  const from = groupOf(groups, ids[0]);
  const own_comp = !!from?.own_comp && ids.every((id) => from.samples.includes(id));
  const next = without(specs(), ids);
  // 抜き出した元のグループの、すぐ下に置く
  const at = next.findIndex((g) => g.id === from?.id) + 1 || next.length;
  next.splice(at, 0, { name: `グループ ${k}`, samples: [...ids], own_comp });
  const ok = await setGroups(next, `グループを作成（${ids.length}本）`);
  return ok ? (groupOf(useCompStore.getState().groups, ids[0])?.id ?? null) : null;
}

/** `ids` をグループに入れる。`groupId` が null なら、グループから外すだけ。 */
export async function moveToGroup(ids: readonly string[], groupId: string | null): Promise<void> {
  const { groups, setGroups } = useCompStore.getState();
  const going = ids.filter((id) => (groupOf(groups, id)?.id ?? null) !== groupId);
  if (!going.length) return;
  const to = groups.find((g) => g.id === groupId);
  const rest = without(specs(), going);
  await setGroups(
    to ? rest.map((g) => (g.id === groupId ? { ...g, samples: [...g.samples, ...going] } : g)) : rest,
    to ? `「${to.name}」に入れる（${going.length}本）` : `グループから外す（${going.length}本）`,
  );
}

export async function renameGroup(id: string, name: string): Promise<void> {
  const { groups, setGroups } = useCompStore.getState();
  const g = groups.find((x) => x.id === id);
  if (!g || !name.trim() || g.name === name.trim()) return;
  await setGroups(
    specs().map((x) => (x.id === id ? { ...x, name: name.trim() } : x)),
    `グループの名前 ${name.trim()}`,
  );
}

/** グループを無くす（サンプルは開いたまま）。 */
export async function dissolveGroup(id: string): Promise<void> {
  const { groups, setGroups } = useCompStore.getState();
  const g = groups.find((x) => x.id === id);
  if (!g) return;
  if (g.own_comp && !window.confirm(`「${g.name}」だけの補正も無くなり、共通の補正に変わります。グループを解きますか？`)) return;
  await setGroups(specs().filter((x) => x.id !== id), `グループを解く ${g.name}`);
}
