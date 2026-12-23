/** 1個ずつ選んだ細胞（store/picked.ts）：選び方と、集団にするときに送るもの。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Gate, GateBatchRequest } from "../api/types.ts";
import { useGateStore } from "./gates.ts";
import { clearPicked, gatePicked, pick, usePicked } from "./picked.ts";

const g = (id: string, parent: string | null = null): Gate =>
  ({ id, parent, name: id, type: "rect", channels: ["A", "B"] }) as Gate;
const now = () => {
  const { picked } = usePicked.getState();
  return picked && { ...picked, events: [...picked.events].sort((a, b) => a - b) };
};

beforeEach(() => {
  clearPicked();
  useGateStore.setState({ gates: [g("p"), g("a", "p"), g("b", "p"), g("aa", "a")], counts: {}, selectedGateId: null, busy: false });
});

describe("選び方", () => {
  it("クリックは1つだけ、⌘ は足し引き、⇧ は足す", () => {
    pick("s1", "a", [5]);
    pick("s1", "a", [8], "toggle");
    expect(now()).toMatchObject({ events: [5, 8], last: 8 });
    pick("s1", "a", [8], "toggle");
    expect(now()).toMatchObject({ events: [5], last: 5 });
    pick("s1", "a", [5, 6, 7], "add");
    expect(now()).toMatchObject({ events: [5, 6, 7], last: 7 });
    pick("s1", "a", [2]);
    expect(now()).toMatchObject({ events: [2] });
  });

  it("⌘ でウェルを選ぶとき、一部だけ選ばれていれば残りを足し、全部なら外す", () => {
    pick("s1", null, [1, 2]);
    pick("s1", null, [2, 3], "toggle");
    expect(now()!.events).toEqual([1, 2, 3]);
    pick("s1", null, [2, 3], "toggle");
    expect(now()!.events).toEqual([1]);
    pick("s1", null, [1], "toggle");
    expect(now()).toBeNull();
  });

  it("細胞の無いウェルだけなら、何も選ばない", () => {
    pick("s1", null, [3]);
    pick("s1", null, []);
    expect(now()).toBeNull();
  });

  it("別のサンプルで選ぶと、前のサンプルの分は無くなる", () => {
    pick("s1", null, [1]);
    pick("s2", null, [1], "add");
    expect(now()).toMatchObject({ sampleId: "s2", events: [1] });
  });

  it("別々の集団から選ぶと、両方を含む集団のものになる", () => {
    pick("s1", "aa", [1]);
    pick("s1", "b", [2], "add");
    expect(now()!.gateId).toBe("p");
    pick("s1", null, [3], "add");
    expect(now()!.gateId).toBeNull();
    pick("s1", "aa", [1]);
    pick("s1", "a", [2], "toggle");
    expect(now()!.gateId).toBe("a");
  });
});

describe("集団にする", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const serve = (status: number) => {
    const sent: GateBatchRequest[] = [];
    (globalThis as { fetch: unknown }).fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as GateBatchRequest;
      sent.push(body);
      const made = (body.create ?? []).map((c, i) => ({ ...c, id: `new${i}` }));
      return new Response(JSON.stringify(status === 200
        ? { created: made.map((c) => c.id), updated: [], deleted: [], gates: made, counts: {} }
        : { error: { code: "X", message: "だめ" } }), { status, headers: { "Content-Type": "application/json" } });
    });
    return sent;
  };

  it("番号の順に、そのサンプルだけのゲートとして送り、選んだ印は消す", async () => {
    const sent = serve(200);
    pick("s1", "a", [30, 4]);
    await gatePicked("A1–B6");
    expect(sent[0]!.create).toMatchObject([{
      type: "events", events: [4, 30], channels: [], applies_to: ["s1"], parent: "a", name: "A1–B6",
    }]);
    expect(now()).toBeNull();
    expect(useGateStore.getState().selectedGateId).toBe("new0");
  });

  it("作れなければ、選んだままにする", async () => {
    serve(400);
    pick("s1", null, [4]);
    await gatePicked();
    expect(now()!.events).toEqual([4]);
  });
});
