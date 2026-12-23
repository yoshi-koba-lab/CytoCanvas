/** サンプルのグループ分け（store/sampleGroups.ts）。 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupSpec, SampleGroup, SampleMeta } from "../api/types.ts";
import { useCompStore } from "./comp.ts";
import { dissolveGroup, makeGroup, moveToGroup, renameGroup, sampleSections, stepSample } from "./sampleGroups.ts";
import { useSessionStore } from "./session.ts";

const sample = (id: string) => ({ sample_id: id, name: id, channels: [] }) as unknown as SampleMeta;
const group = (id: string, samples: string[], own_comp = false) =>
  ({ id, name: id, samples, own_comp, comp_key: null, panel: "" }) as unknown as SampleGroup;

/** サーバへ送った並び。"名前:所属" で、補正を分けたものは * を付ける。 */
let sent: string[] = [];
const line = (g: GroupSpec) => `${g.name}${g.own_comp ? "*" : ""}:${g.samples.join("")}`;

const set = (groups: SampleGroup[]) => useCompStore.setState({
  groups,
  setGroups: vi.fn(async (next: GroupSpec[]) => {
    sent = next.map(line);
    set(next.map((g, i) => ({ ...group(g.id ?? `new${i}`, g.samples, g.own_comp), name: g.name })));
    return true;
  }),
} as never);

beforeEach(() => {
  sent = [];
  useSessionStore.setState({ samples: ["a", "b", "c", "d", "e"].map(sample), activeSampleId: "a" });
  set([group("X", ["a", "c"]), group("Y", ["b", "d"], true)]);
});

describe("一覧の並び", () => {
  it("グループごとに並べ、入れていないものは最後", () => {
    const { samples } = useSessionStore.getState();
    expect(sampleSections(samples, useCompStore.getState().groups)
      .map((s) => `${s.group?.id ?? "-"}:${s.samples.map((x) => x.sample_id).join("")}`)).toEqual(["X:ac", "Y:bd", "-:e"]);
    expect(sampleSections([], [])).toEqual([{ group: null, samples: [] }]);
  });

  it("⌥↑ / ⌥↓ は一覧で見えている順。端で止まる", () => {
    const seen: (string | null)[] = [];
    for (let i = 0; i < 5; i += 1) {
      stepSample(1);
      seen.push(useSessionStore.getState().activeSampleId);
    }
    expect(seen.join("")).toBe("cbdee");
    stepSample(-1);
    expect(useSessionStore.getState().activeSampleId).toBe("d");
  });
});

describe("グループを変える", () => {
  it("新しいグループは、抜き出した元のすぐ下", async () => {
    expect(await makeGroup(["c"])).not.toBeNull();
    expect(sent).toEqual(["X:a", "グループ 3:c", "Y*:bd"]);
  });

  it("補正を分けたグループから抜き出せば、その補正も引き継ぐ。混ざっていれば共通の補正", async () => {
    await makeGroup(["b"]);
    expect(sent).toEqual(["X:ac", "Y*:d", "グループ 3*:b"]);
    set([group("X", ["a", "c"]), group("Y", ["b", "d"], true)]);
    await makeGroup(["b", "a"]);
    expect(sent).toEqual(["X:c", "Y*:d", "グループ 3:ba"]);
  });

  it("全部を抜いたグループは無くなる。どこにも入れていないものは最後に置く", async () => {
    await makeGroup(["a", "c"]);
    expect(sent).toEqual(["Y*:bd", "グループ 3:ac"]);
    await makeGroup(["e"]);
    expect(sent.at(-1)).toBe("グループ 4:e");
  });

  it("別のグループへ入れる・外す。もう入っていれば何もしない", async () => {
    await moveToGroup(["a", "e"], "Y");
    expect(sent).toEqual(["X:c", "Y*:bdae"]);
    sent = [];
    await moveToGroup(["a"], "Y");
    expect(sent).toEqual([]);
    await moveToGroup(["a"], null);
    expect(sent).toEqual(["X:c", "Y*:bde"]);
  });

  it("名前を変える（空や同じ名前なら何もしない）", async () => {
    await renameGroup("X", "  ");
    await renameGroup("X", "X");
    expect(sent).toEqual([]);
    await renameGroup("X", " 対照 ");
    expect(sent).toEqual(["対照:ac", "Y*:bd"]);
  });

  it("補正を分けたグループを解くときは、確かめる", async () => {
    const ask = vi.fn(() => false);
    vi.stubGlobal("window", { confirm: ask });
    await dissolveGroup("Y");
    expect(ask).toHaveBeenCalledOnce();
    expect(sent).toEqual([]);
    await dissolveGroup("X");
    expect(ask).toHaveBeenCalledOnce();
    expect(sent).toEqual(["Y*:bd"]);
    vi.unstubAllGlobals();
  });
});
