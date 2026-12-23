import { afterEach, describe, expect, it, vi } from "vitest";
import type { Gate, GateCounts, SampleMeta } from "../api/types.ts";
import { pooledCounts, refreshGateCounts, takeGateCounts } from "./gateCounts.ts";
import { useGateStore } from "./gates.ts";
import { useSessionStore } from "./session.ts";

const samples = [["a", 100], ["b", 300], ["c", 50]].map(([sample_id, n_events]) => ({ sample_id, n_events })) as unknown as SampleMeta[];
const gates = [{ id: "g1", parent: null }, { id: "g2", parent: "g1" }] as unknown as Gate[];
const n = (g1: number, g2: number) => ({ g1: { n: g1 }, g2: { n: g2 } }) as unknown as Record<string, GateCounts>;

describe("まとめて描く図の件数", () => {
  it("個数を足し、割合は足した個数どうしから出す", () => {
    const got = pooledCounts(gates, { a: n(50, 10), b: n(150, 90), c: n(1, 1) }, samples, ["a", "b"]);
    expect(got).toEqual({ g1: { n: 200, pct_parent: 50, pct_total: 50 }, g2: { n: 100, pct_parent: 50, pct_total: 25 } });
  });

  it("まだ数えていないサンプルがあれば、出さない", () => {
    expect(pooledCounts(gates, { a: n(50, 10) }, samples, ["a", "b"])).toEqual({});
    expect(pooledCounts(gates, { a: n(0, 0) }, samples, ["a"]).g2).toEqual({ n: 0, pct_parent: 0, pct_total: 0 });
  });
});

describe("数えている印", () => {
  const real = globalThis.fetch;
  afterEach(() => void ((globalThis as { fetch: unknown }).fetch = real));

  it("数えている途中で全部の件数を受け取ったら、もう待たない", async () => {
    let answer = (_: Response) => {};
    (globalThis as { fetch: unknown }).fetch = vi.fn(() => new Promise<Response>((r) => (answer = r)));
    useSessionStore.setState({ samples });
    useGateStore.setState({ gates, counts: {}, busy: false });
    const old = refreshGateCounts();
    expect(useGateStore.getState().busy).toBe(true);
    takeGateCounts({ a: n(1, 1), b: n(2, 2), c: n(3, 3) });
    expect(useGateStore.getState().busy).toBe(false);
    answer(new Response(JSON.stringify({ counts: { a: n(9, 9) } }), { headers: { "Content-Type": "application/json" } }));
    await old;
    expect(useGateStore.getState()).toMatchObject({ busy: false, counts: { a: { g1: { n: 1 } } } }); // 遅れて来た古い数は捨てる
  });
});
