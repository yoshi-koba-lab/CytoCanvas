import { beforeEach, describe, expect, it, vi } from "vitest";
import api from "../api/client.ts";
import type { FitStatsRequest, Gate, SampleMeta, StatsRequest } from "../api/types.ts";
import type { StatColumn } from "./statsTable.ts";
import { forgetStats, statsReader } from "./statsValues.ts";
import { useUIStore } from "./ui.ts";

const sample = (id: string, ...channels: string[]) =>
  ({ sample_id: id, channels: channels.map((name) => ({ name })) }) as unknown as SampleMeta;
const gate = (id: string, parent: string | null = null, hi = 1) =>
  ({ id, name: id, type: "range", channels: ["X"], lo: 0, hi, parent }) as unknown as Gate;
const column = (gateId: string | null, stat: StatColumn["stat"], extra: Partial<StatColumn> = {}): StatColumn =>
  ({ id: `${gateId}-${stat}`, gateId, stat, channel: null, of: null, ...extra });

const input = {
  samples: [sample("a", "X", "Y"), sample("b", "X")],
  gates: [gate("p"), gate("q", "p")],
  groups: [],
  applied: { a: "c1", b: "c1" },
  compKey: "c1",
};

const N: Record<string, number> = { "": 1000, p: 400, q: 100 };
let asked: StatsRequest[];

beforeEach(() => {
  forgetStats();
  asked = [];
  vi.restoreAllMocks();
  vi.spyOn(api.stats, "query").mockImplementation(async (req) => {
    asked.push(req);
    const pops = [...(req.include_root ? [null] : []), ...(req.gate_ids ?? [])];
    return {
      rows: req.sample_ids!.flatMap((sample_id) => pops.map((gate_id) => ({
        sample_id, gate_id, n: N[gate_id ?? ""],
        channels: Object.fromEntries((req.channels ?? []).map((ch) => [ch, { median: ch.length + N[gate_id ?? ""]! }])),
      }))),
    } as never;
  });
});

const settle = () => vi.waitFor(() => expect(asked.length).toBeGreaterThan(0)).then(() => new Promise((r) => setTimeout(r)));

describe("statsReader", () => {
  it("割合は、件数から計算する（分母の母集団も一緒に頼む）", async () => {
    const r = statsReader(input);
    const cols = [column("q", "pct_parent"), column("q", "pct_total"), column("q", "pct_of", { of: "p" }), column("p", "n")];
    expect(r.get("a", cols[0]!)).toBeUndefined();
    r.request(cols);
    await settle();
    expect(cols.map((c) => r.get("a", c))).toEqual([25, 10, 25, 400]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ sample_ids: ["a", "b"], include_root: true, channels: [], comp_key: "c1" });
  });

  it("サンプルに無いチャネルは頼まない", async () => {
    const r = statsReader(input);
    const c = column("p", "median", { channel: "Y" });
    r.request([c]);
    await settle();
    expect(asked.map((q) => q.sample_ids)).toEqual([["a"]]);
    expect([r.get("a", c), r.get("b", c)]).toEqual([401, null]);
  });

  it("もうある分は頼まない。ゲートの形が変わったら、その母集団だけ取り直す", async () => {
    const cols = [column("p", "n"), column("q", "n")];
    statsReader(input).request(cols);
    await settle();
    statsReader(input).request(cols);
    expect(asked).toHaveLength(1);
    const moved = statsReader({ ...input, gates: [gate("p"), gate("q", "p", 2)] });
    expect([moved.get("a", cols[0]!), moved.get("a", cols[1]!)]).toEqual([400, undefined]);
    moved.request(cols);
    await settle();
    expect(asked[1]?.gate_ids).toEqual(["q"]);
  });

  it("返事を待っている分を、もう一度頼まない", async () => {
    const r = statsReader(input);
    r.request([column("p", "n")]);
    r.request([column("p", "n"), column("q", "n")]);
    await settle();
    expect(asked.map((q) => q.gate_ids)).toEqual([["p"], ["q"]]);
  });

  it("サンプルが多いときは、分けて頼む", async () => {
    const samples = Array.from({ length: 14 }, (_, i) => sample(`s${i}`, "X"));
    statsReader({ ...input, samples }).request([column("p", "n")]);
    await vi.waitFor(() => expect(asked.map((q) => q.sample_ids?.length)).toEqual([6, 6, 2]));
  });

  it("当てはめの値は、列がいくつあっても1回だけ頼む。基準のサンプルのゲートが変わったら、取り直す", async () => {
    const got: FitStatsRequest[] = [];
    vi.spyOn(api.stats, "fits").mockImplementation(async (req) => {
      got.push(req);
      return { rows: req.sample_ids.map((sample_id) =>
        ({ sample_id, values: sample_id === "a" ? { g1: 60, s: 25 } : null, problem: null })) };
    });
    const ref = { at: null, like: "b" };
    const cols = (["cycle.g1", "cycle.s"] as const).map((stat) => column("p", stat, { channel: "X", ref }));
    const r = statsReader(input);
    r.request(cols);
    await vi.waitFor(() => expect(r.get("a", cols[0]!)).toBe(60));
    expect(got).toEqual([{ sample_ids: ["a", "b"], gate_id: "p", channel: "X", model: { kind: "cycle", like: "b" }, comp_key: "c1" }]);
    expect([r.get("a", cols[1]!), r.get("b", cols[0]!)]).toEqual([25, null]);
    expect(asked).toEqual([]);
    // Y は b に無い
    r.request([...cols, column("p", "cfse.divided", { channel: "Y" })]);
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(got[1]).toMatchObject({ sample_ids: ["a"], channel: "Y", model: { kind: "cfse" } });
    const own = { ...gate("p"), variants: { b: { lo: 0, hi: 9 } } } as unknown as Gate;
    const moved = statsReader({ ...input, gates: [own, gate("q", "p")] });
    expect(moved.get("a", cols[0]!)).toBeUndefined();
  });

  it("書類が入れ替わる前に頼んだ返事は捨てる", async () => {
    const r = statsReader(input);
    r.request([column("p", "n")]);
    forgetStats();
    await settle();
    expect(r.get("a", column("p", "n"))).toBeUndefined();
  });

  it("失敗したら知らせて、その分は空にする", async () => {
    vi.spyOn(api.stats, "query").mockRejectedValue(new Error("だめ"));
    const error = vi.spyOn(useUIStore.getState(), "pushError").mockImplementation(() => undefined as never);
    const r = statsReader(input);
    r.request([column("p", "n")]);
    await vi.waitFor(() => expect(r.get("a", column("p", "n"))).toBeNull());
    expect(error).toHaveBeenCalledTimes(1);
  });
});
