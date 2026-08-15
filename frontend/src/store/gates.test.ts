/**
 * ゲート木ストア（store/gates.ts）の削除まわり。
 *
 * ★確かめること
 *   - 削除で消える範囲は **サーバの `deleted` が正**。手元で親子リンクだけを
 *     辿り直すと、boolean ゲート（B = NOT P）が画面に取り残される
 *     （件数「—」のゴースト行になり、触ると 404 になる）。
 *   - 確認ダイアログ用の数え上げ（deleteCascadeOf）も同じ範囲を返すこと。
 * ★実バックエンド（8777）には触らない。fetch を差し替える。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteCascadeOf, useGateStore } from "./gates.ts";
import { useUIStore } from "./ui.ts";
import type { Gate } from "../api/types.ts";

const g = (patch: Partial<Gate> & { id: string }): Gate =>
  ({ parent: null, name: patch.id, type: "rect", channels: [], ...patch }) as Gate;

/** P1 →（子）P2、および P1 を operand に持つ boolean B。 */
const P1 = g({ id: "g1", name: "P1" });
const P2 = g({ id: "g2", name: "P2", parent: "g1" });
const B = g({ id: "b1", name: "not P1", type: "boolean", op: "not", operands: ["!g1"] });
/** B にぶら下がる子。B が消えればこれも消える。 */
const BKID = g({ id: "b2", name: "B の子", parent: "b1" });

describe("deleteCascadeOf", () => {
  it("親子だけでなく boolean の operand 参照も辿る（サーバと同じ範囲）", () => {
    const dead = deleteCascadeOf([P1, P2, B, BKID], "g1");
    expect([...dead].sort()).toEqual(["b1", "b2", "g1", "g2"]);
  });

  it("operand の書き方（!g1 / ~g1 / g1 / {gate}）をどれも拾う", () => {
    for (const operands of [["!g1"], ["~g1"], ["g1"], [{ gate: "g1", negate: true }]]) {
      const bool = g({ id: "b9", type: "boolean", operands: operands as never });
      expect(deleteCascadeOf([P1, bool], "g1").has("b9")).toBe(true);
    }
  });

  it("無関係なゲートは巻き込まない。循環しても止まる", () => {
    const other = g({ id: "z1", name: "別系統" });
    expect(deleteCascadeOf([P1, P2, other], "g1").has("z1")).toBe(false);
    const a = g({ id: "c1", parent: "c2" });
    const b = g({ id: "c2", parent: "c1" });
    expect(deleteCascadeOf([a, b], "c1").size).toBe(2);
  });
});

describe("useGateStore.remove", () => {
  let deleted: string[] = [];
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    deleted = [];
    useUIStore.setState({ messages: [] });
    useGateStore.setState({
      gates: [P1, P2, B, BKID],
      counts: { s1: { g1: { n: 1 }, g2: { n: 2 }, b1: { n: 3 } } } as never,
      selectedGateId: "b1",
      busy: false,
    });
    (globalThis as { fetch: unknown }).fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ deleted, counts: {}, comp_key: "raw" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
  });

  afterEach(() => {
    (globalThis as { fetch: unknown }).fetch = realFetch;
    useUIStore.getState().clearMessages();
  });

  it("★サーバが消したもの（boolean の従属を含む）を全部消す", async () => {
    deleted = ["g1", "g2", "b1", "b2"];   // サーバの応答（api/gates.py の doomed）
    await useGateStore.getState().remove("g1");
    expect(useGateStore.getState().gates).toHaveLength(0);
    // 選択が消えたゲートなら外す。件数も残さない
    expect(useGateStore.getState().selectedGateId).toBeNull();
    expect(useGateStore.getState().counts.s1).toEqual({});
    expect(useGateStore.getState().busy).toBe(false);
  });

  it("応答に deleted が無い古いサーバでは手元で同じ範囲を組み立てる", async () => {
    deleted = [];
    await useGateStore.getState().remove("g1");
    expect(useGateStore.getState().gates).toHaveLength(0);
  });

  it("失敗したら1つも消さない（画面とサーバをずらさない）", async () => {
    (globalThis as { fetch: unknown }).fetch = vi.fn(
      async () => new Response(JSON.stringify({ detail: "boom" }), { status: 500 }),
    );
    await useGateStore.getState().remove("g1");
    expect(useGateStore.getState().gates).toHaveLength(4);
    expect(useUIStore.getState().messages.some((m) => m.kind === "error")).toBe(true);
    expect(useGateStore.getState().busy).toBe(false);
  });
});
