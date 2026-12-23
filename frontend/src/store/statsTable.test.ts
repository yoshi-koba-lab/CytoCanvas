import { describe, expect, it } from "vitest";
import type { Gate, SampleMeta } from "../api/types.ts";
import type { SampleSection } from "./sampleGroups.ts";
import {
  EMPTY_STATS, columnsOf, insertColumns, isUsed, moveColumn, readStatsDoc, sortSamples, statLabel, statsDoc, tableText,
} from "./statsTable.ts";
import type { NewColumn, StatColumn } from "./statsTable.ts";

const gate = (id: string, parent: string | null = null) => ({ id, name: id.toUpperCase(), parent }) as unknown as Gate;
const gates = [gate("p"), gate("q", "p")];
const col = (id: string, gateId: string | null, stat: StatColumn["stat"], extra: Partial<StatColumn> = {}): StatColumn =>
  ({ id, gateId, stat, channel: null, of: null, ...extra });
const add = (gateId: string | null, stat: StatColumn["stat"], channel: string | null = null): NewColumn =>
  ({ gateId, stat, channel, of: null });
const sample = (id: string, extra: Partial<SampleMeta> = {}) =>
  ({ sample_id: id, tube_name: id, duplicate_of: null, ...extra }) as unknown as SampleMeta;

describe("columnsOf", () => {
  it("決めていなければ、全部のゲートの「親の %」。ゲートが無ければ個数", () => {
    expect(columnsOf(null, gates).map((c) => [c.gateId, c.stat])).toEqual([["p", "pct_parent"], ["q", "pct_parent"]]);
    expect(columnsOf(null, []).map((c) => [c.gateId, c.stat])).toEqual([[null, "n"]]);
  });
  it("消えたゲートの列は出さない", () => {
    const cols = [col("1", "p", "n"), col("2", "x", "n"), col("3", "p", "pct_of", { of: "x" }), col("4", null, "n")];
    expect(columnsOf(cols, gates).map((c) => c.id)).toEqual(["1", "4"]);
  });
});

describe("当てはめから出す列", () => {
  const ref = (at: number | null, like: string | null = null) => ({ ...add("p", "cycle.s", "PI-A"), ref: { at, like } });

  it("基準の山の位置が違えば、別の列。書類からも、そのまま戻る", () => {
    const cols = insertColumns([], [ref(null), ref(500), ref(null, "s1")]);
    expect(cols).toHaveLength(3);
    expect(insertColumns(cols, [ref(500), ref(null)])).toHaveLength(3);
    expect(insertColumns(cols, [ref(600)])).toHaveLength(4);
    const doc = { ...EMPTY_STATS, columns: cols };
    expect(readStatsDoc(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    expect(readStatsDoc({ columns: [{ id: "a", stat: "cycle.s", channel: "PI-A" }, { stat: "cycle.x", channel: "PI-A" }] }).columns)
      .toEqual([{ id: "a", gateId: null, stat: "cycle.s", channel: "PI-A", of: null, ref: { at: null, like: null } }]);
  });
});

describe("列の出し入れ", () => {
  const base = [col("1", "p", "n"), col("2", "q", "n")];
  it("もうある列は足さない", () => {
    const next = insertColumns(base, [add("p", "n"), add("p", "median", "X")]);
    expect(next.map((c) => c.stat)).toEqual(["n", "n", "median"]);
    expect(new Set(next.map((c) => c.id)).size).toBe(3);
  });
  it("入れ替えると、1つめが元の列を引き継ぐ（図の選択が外れない）", () => {
    const next = insertColumns(base, [add("p", "median", "X"), add("p", "mean", "X")], 0, true);
    expect(next.map((c) => c.stat)).toEqual(["median", "mean", "n"]);
    expect(next[0]!.id).toBe("1");
  });
  it("同じものに入れ替えても、消えない", () => {
    expect(insertColumns(base, [add("p", "n")], 0, true).map((c) => c.gateId)).toEqual(["p", "q"]);
  });
  it("前へも後ろへも動かせる", () => {
    const abc = ["a", "b", "c"].map((id) => col(id, "p", "n"));
    expect(moveColumn(abc, "a", 3).map((c) => c.id).join("")).toBe("bca");
    expect(moveColumn(abc, "c", 0).map((c) => c.id).join("")).toBe("cab");
    expect(moveColumn(abc, "b", 1).map((c) => c.id).join("")).toBe("abc");
    expect(moveColumn(abc, "b", 2).map((c) => c.id).join("")).toBe("abc");
  });
});

describe("書類への出し入れ", () => {
  it("何も変えていなければ、書かない", () => {
    expect(statsDoc(EMPTY_STATS)).toBeNull();
  });
  it("書いたものが、そのまま戻る", () => {
    const doc = {
      columns: [col("1", "p", "median", { channel: "X" }), col("2", null, "pct_of", { of: "q" })],
      use: { s1: false }, chart: { kind: "dot", error: "sem", by: "sample" } as const, shade: true,
    };
    expect(readStatsDoc(JSON.parse(JSON.stringify(statsDoc(doc))))).toEqual(doc);
  });
  it("分からないものは、既定に落とす", () => {
    expect(readStatsDoc(null)).toEqual(EMPTY_STATS);
    expect(readStatsDoc({ columns: [null, { stat: "?" }, { stat: "median" }], use: { a: 1 }, chart: { kind: 3 } }))
      .toEqual({ ...EMPTY_STATS, columns: [] });
  });
});

it("sortSamples は、値の無いものを後ろに", () => {
  const v: Record<string, number | null> = { a: 2, b: null, c: 9, d: 1 };
  const order = (dir: 1 | -1) => sortSamples(["a", "b", "c", "d"].map((id) => sample(id)), (id) => v[id], dir);
  expect(order(1).map((s) => s.sample_id).join("")).toBe("dacb");
  expect(order(-1).map((s) => s.sample_id).join("")).toBe("cadb");
});

it("statLabel", () => {
  const label = (c: Partial<StatColumn>) => statLabel({ stat: "n", channel: null, of: null, ...c }, gates, (ch) => `<${ch}>`);
  expect(label({ stat: "median", channel: "X" })).toBe("中央値 <X>");
  expect(label({ stat: "pct_of", of: "p" })).toBe("P の %");
  expect(label({ stat: "pct_of", of: null })).toBe("全イベント の %");
});

describe("tableText", () => {
  const sections: SampleSection[] = [
    { group: { id: "g", name: "対照, 1" } as never, samples: [sample("a"), sample("a2", { duplicate_of: "a" })] },
    { group: null, samples: [sample("b\tc")] },
  ];
  const base = {
    columns: [col("1", "p", "pct_parent"), col("2", null, "n")], sections, gates, use: {}, grouped: true,
    value: (sid: string, c: StatColumn) => (sid === "a" ? (c.stat === "n" ? 1234567 : 12.3456789) : null),
    labelOf: (ch: string) => ch,
  };
  it("数えないサンプルは入れない。数値は丸めた表示ではなく元の値", () => {
    expect(isUsed({}, sections[0]!.samples[1]!)).toBe(false);
    expect(tableText({ ...base, sep: "\t" }).split("\n")).toEqual([
      "グループ\tサンプル\tP | 親の %\t全イベント | 個数",
      "対照, 1\ta\t12.34568\t1234567",
      "\tb c\t\t",
      "",
    ]);
  });
  it("CSV では、区切りを含む文字を囲む", () => {
    expect(tableText({ ...base, sep: ",", grouped: true }).split("\n")[1]).toBe('"対照, 1",a,12.34568,1234567');
  });
});
