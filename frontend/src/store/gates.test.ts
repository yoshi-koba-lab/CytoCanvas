/** ゲートを消したときに一緒に消えるゲートの数え方（確認の文に使う。サーバと同じ範囲）。 */
import { describe, expect, it } from "vitest";
import { deleteCascadeOf } from "./gates.ts";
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
