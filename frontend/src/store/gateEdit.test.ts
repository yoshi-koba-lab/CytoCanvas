/** ゲートの作成・変更・削除（store/gateEdit.ts）。サーバへは fetch の代役で答える。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Gate, GateBatchRequest, SampleMeta } from "../api/types.ts";
import { useCompStore } from "./comp.ts";
import { useDisplayStore } from "./display.ts";
import {
  createGate, createQuadrants, editGate, removeGate, reshapeGate, setShapeScope, shareShape,
} from "./gateEdit.ts";
import { useGateStore } from "./gates.ts";
import { useHistoryStore } from "./history.ts";
import { useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";

const g = (patch: Partial<Gate> & { id: string }): Gate =>
  ({ parent: null, name: patch.id, type: "rect", channels: ["A", "B"], ...patch }) as Gate;

const P1 = g({ id: "g1", name: "P1" });
const P2 = g({ id: "g2", name: "P2", parent: "g1" });
const B = g({ id: "b1", name: "not P1", type: "boolean", op: "not", operands: ["!g1"] });
const quads = ["Q1", "Q2", "Q3", "Q4"].map((q, i) =>
  g({
    id: `q${i + 1}`, name: q, type: "quadrant", quadrant: q as Gate["quadrant"],
    quadrant_group: "qg1", xsplit: 10, ysplit: 20,
  }));

const realFetch = globalThis.fetch;
let sent: { url: string; method: string; body: GateBatchRequest }[] = [];
let answer: (req: GateBatchRequest) => object = () => ({});
let status = 200;

beforeEach(() => {
  sent = [];
  status = 200;
  answer = (req) => {
    const created = (req.create ?? []).map((c, i) => ({ ...c, id: `new${i + 1}` }));
    return {
      created: created.map((c) => c.id),
      updated: (req.gates ?? []).map((c) => c.id),
      deleted: req.remove ?? [],
      gates: [...created, ...(req.gates ?? [])],
      counts: { s1: Object.fromEntries(created.map((c) => [c.id, { n: 5, pct_parent: 50, pct_total: 5 }])) },
    };
  };
  (globalThis as { fetch: unknown }).fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    sent.push({ url: String(url), method: init?.method ?? "GET", body });
    return new Response(JSON.stringify(status === 200 ? answer(body) : { error: { code: "X", message: "だめ" } }), {
      status, headers: { "Content-Type": "application/json" },
    });
  });
  (globalThis as { window?: unknown }).window = { confirm: () => true };
  useUIStore.setState({ messages: [] });
  useHistoryStore.getState().reset();
  useCompStore.setState({ compKey: "raw" });
  useSessionStore.setState({
    samples: [{ sample_id: "s1", channels: [], n_events: 10 } as unknown as SampleMeta],
    activeSampleId: "s1",
  });
  useGateStore.setState({ gates: [P1, P2, B, ...quads], counts: { s1: {} }, selectedGateId: null, busy: false });
});

afterEach(() => {
  (globalThis as { fetch: unknown }).fetch = realFetch;
  delete (globalThis as { window?: unknown }).window;
});

const ids = () => useGateStore.getState().gates.map((x) => x.id);

describe("ゲートを作る", () => {
  it("引いた母集団の下に入れて、選ぶ", async () => {
    await createGate({ type: "rect", channels: ["A", "B"], xmin: 0, xmax: 1, ymin: 0, ymax: 1 }, {
      sampleId: "s1", gateId: "g1",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.create![0]).toMatchObject({ parent: "g1", type: "rect", name: "P3" });
    expect(ids()).toContain("new1");
    expect(useGateStore.getState().selectedGateId).toBe("new1");
    expect(useGateStore.getState().counts.s1!.new1!.n).toBe(5);
  });

  it("四分割は1回で4枚送る。戻すも1回", async () => {
    await createQuadrants(["A", "B"], [100, 200], { sampleId: "s1", gateId: null });
    expect(sent).toHaveLength(1);
    const made = sent[0]!.body.create!;
    expect(made.map((m) => m.quadrant)).toEqual(["Q1", "Q2", "Q3", "Q4"]);
    expect(new Set(made.map((m) => m.quadrant_group)).size).toBe(1);
    expect(made.every((m) => m.xsplit === 100 && m.ysplit === 200)).toBe(true);
    expect(useHistoryStore.getState().past).toHaveLength(1);
    expect(useHistoryStore.getState().past[0]!.label).toMatch(/^四分割 /);
  });
});

describe("ゲートを変える", () => {
  it("名前を変えても、引いたときの補正は変えない", async () => {
    useGateStore.setState({ gates: [{ ...P1, comp_key: "old" }] });
    await editGate("g1", { name: "細胞" });
    expect(sent[0]!.body.gates![0]).toMatchObject({ name: "細胞", comp_key: "old" });
    expect(useGateStore.getState().gates[0]!.name).toBe("細胞");
  });

  it("四分割を動かすと、4枚とも同じ十字になる", async () => {
    await reshapeGate(quads[2]!, (x) => ({ ...x, xsplit: 77, ysplit: 88 }), "s1");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.gates!.map((x) => [x.id, x.xsplit, x.ysplit])).toEqual(
      ["q1", "q2", "q3", "q4"].map((id) => [id, 77, 88]),
    );
  });
});

describe("サンプルごとの形", () => {
  const cut = (xsplit: number) => (x: Gate) => ({ ...x, xsplit, ysplit: 5 });
  const now = (id: string) => useGateStore.getState().gates.find((x) => x.id === id)!;

  it("このサンプルだけ別にすると、動かしても、ほかのサンプルの形は変わらない（四分割は4枚とも）", async () => {
    await setShapeScope(now("q1"), "sample", "s1");
    expect(now("q3").variants).toEqual({ s1: { xsplit: 10, ysplit: 20 } });
    await reshapeGate(now("q3"), cut(77), "s1");
    for (const id of ["q1", "q2", "q3", "q4"]) {
      expect(now(id)).toMatchObject({ xsplit: 10, ysplit: 20, variants: { s1: { xsplit: 77, ysplit: 5 } } });
    }
    // 別のサンプルを見て動かすと、共通の形の方が変わる
    await reshapeGate(now("q3"), cut(33), "s2");
    expect(now("q3")).toMatchObject({ xsplit: 33, variants: { s1: { xsplit: 77 } } });
    expect(sent.map((r) => r.body.gates!.length)).toEqual([4, 4, 4]);
  });

  it("共通に戻すと、違いが消える。形を全部に使うと、共通の形の方が変わる", async () => {
    const own = { ...P1, xmin: 1, variants: { s1: { xmin: 9 } } };
    useGateStore.setState({ gates: [own] });
    await setShapeScope(own, "all", "s1");
    expect(now("g1").variants).toBeNull();
    expect(now("g1").xmin).toBe(1);
    await shareShape(own, "s1");
    expect(now("g1")).toMatchObject({ xmin: 9, variants: null });
  });
});

describe("ゲートを消す", () => {
  it("サーバが消したもの（演算ゲートを含む）を全部外す", async () => {
    answer = () => ({ created: [], updated: [], deleted: ["g1", "g2", "b1"], gates: [], counts: {} });
    useGateStore.setState({ selectedGateId: "b1" });
    useDisplayStore.getState().setPlot({ gateId: "g2" });
    expect(await removeGate(P1)).toBe(true);
    expect(ids()).toEqual(["q1", "q2", "q3", "q4"]);
    expect(useGateStore.getState().selectedGateId).toBeNull();
    expect(useDisplayStore.getState().plot.gateId).toBeNull();
    expect(useHistoryStore.getState().past[0]!.label).toBe("ゲートを削除 P1");
  });

  it("四分割は、4枚まとめて1回で消す", async () => {
    await removeGate(quads[0]!);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.remove).toEqual(["q1", "q2", "q3", "q4"]);
  });

  it("確認でやめたら、何も送らない", async () => {
    (globalThis as { window?: unknown }).window = { confirm: () => false };
    expect(await removeGate(P1)).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("失敗したら1つも消さず、知らせる", async () => {
    status = 500;
    expect(await removeGate(P1)).toBe(false);
    expect(ids()).toHaveLength(7);
    expect(useGateStore.getState().busy).toBe(false);
    expect(useUIStore.getState().messages.some((m) => m.kind === "error")).toBe(true);
  });
});
