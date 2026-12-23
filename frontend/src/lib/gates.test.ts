import { describe, expect, it } from "vitest";
import type { Gate } from "../api/types.ts";
import {
  ROOT_LABEL, clustersOf, dependsOnGroup, descendantsOf, gateColorOf, gateFor, gateMaps, gateRows, gateSiblings, nextGateName,
  freeName, populationKey, populationName, shapeScopeOf, targetOf, withAligned, withScope, withShape, withTarget,
  withThresholds,
} from "./gates.ts";

const gate = (id: string, extra: Partial<Gate> = {}): Gate =>
  ({ id, name: id, type: "range", channels: ["FSC-A"], lo: 0, hi: 1, parent: null, ...extra }) as Gate;
const key = (gates: Gate[], id: string | null) => populationKey(new Map(gates.map((g) => [g.id, g])), id);

describe("populationKey", () => {
  it("形が変わると変わる。名前と色では変わらない", () => {
    const base = key([gate("a")], "a");
    expect(key([gate("a", { hi: 2 })], "a")).not.toBe(base);
    expect(key([gate("a", { name: "別名", color: "#f00" } as Partial<Gate>)], "a")).toBe(base);
  });

  it("親・演算の相手の形が変わっても変わる。関係のないゲートでは変わらない", () => {
    const tree = (hi: number, other = 1) => [
      gate("top", { hi }),
      gate("mid", { parent: "top" }),
      gate("or", { type: "boolean", op: "or", operands: ["mid"] } as unknown as Partial<Gate>),
      gate("x", { hi: other }),
    ];
    expect(key(tree(1), "mid")).not.toBe(key(tree(2), "mid"));
    expect(key(tree(1), "or")).not.toBe(key(tree(2), "or"));
    expect(key(tree(1, 1), "mid")).toBe(key(tree(1, 9), "mid"));
  });

  it("NOT を付けた相手の形が変わっても変わる", () => {
    const pair = (hi: number) => [
      gate("a", { hi }), gate("b"), gate("x", { type: "boolean", op: "and", operands: ["b", "!a"] }),
    ];
    expect(key(pair(1), "x")).not.toBe(key(pair(2), "x"));
  });

  it("全イベントは空。親が輪になっていても止まる", () => {
    expect(key([gate("a")], null)).toBe("");
    expect(key([gate("a", { parent: "b" }), gate("b", { parent: "a" })], "a")).not.toBe("");
  });
});

describe("グループ・サンプルごとの違い", () => {
  const groups = [{ id: "A", samples: ["s1", "s2"] }, { id: "B", samples: ["s3"] }];
  const g = gate("a", {
    hi: 1, comp_key: "m0", variants: { "group:A": { lo: 0, hi: 2, comp_key: "m1" }, s2: { lo: 0, hi: 3 } },
  });
  const hi = (x: Gate, sid: string | null) => gateFor(x, sid, groups).hi;

  it("サンプル → グループ → 共通 の順に使う", () => {
    expect(["s1", "s2", "s3", "s9", null].map((s) => hi(g, s))).toEqual([2, 3, 1, 1, 1]);
    expect(["s1", "s2", "s3"].map((s) => shapeScopeOf(g, s, groups))).toEqual(["group", "sample", "all"]);
    const plain = gate("b");
    expect(gateFor(plain, "s1", groups)).toBe(plain);
  });

  it("動かした形は、共有している範囲にだけ書く", () => {
    const moved = (sid: string) => withShape(g, { ...gateFor(g, sid, groups), hi: 9, name: "無関係" }, sid, groups);
    expect(moved("s1")).toMatchObject({ hi: 1, name: "a", variants: { "group:A": { hi: 9 }, s2: { hi: 3 } } });
    expect(moved("s2")).toMatchObject({ hi: 1, variants: { "group:A": { hi: 2 }, s2: { hi: 9 } } });
    expect(moved("s3")).toMatchObject({ hi: 9, variants: { "group:A": { hi: 2 } } });
  });

  it("形は丸ごと入れ替える（多角形の角の印が、別の形に残らない）", () => {
    const poly = gate("p", {
      type: "polygon", vertices: [[0, 0], [1, 0], [2, 0], [1, 1]], corners: [0, 2, 3],
      variants: { s1: { vertices: [[0, 0], [5, 0], [5, 5]] } },
    });
    expect(gateFor(poly, "s1", groups).corners).toBeUndefined();
    const moved = withShape({ ...poly, variants: null }, { ...poly, vertices: [[0, 0], [9, 0], [9, 9]], corners: undefined }, "s1", groups);
    expect(moved.corners).toBeUndefined();
  });

  it("範囲を狭めても動かない。広げると、その範囲の形に戻る", () => {
    const own = withScope(g, "sample", "s1", groups);
    expect(own.variants).toMatchObject({ s1: { hi: 2, comp_key: "m1" } });
    expect(hi(withScope(g, "group", "s2", groups), "s2")).toBe(2);
    expect(withScope(g, "all", "s2", groups).variants).toBeNull();
    // グループの外のサンプルの違いは残す
    expect(withScope({ ...g, variants: { s3: { hi: 5 }, s1: { hi: 6 } } }, "all", "s1", groups).variants).toEqual({ s3: { hi: 5 } });
  });

  it("使うサンプル", () => {
    const only = withTarget(gate("b"), "group", "s1", groups);
    expect(only.only_group).toBe("A");
    expect(gateFor(only, "s2", groups)).toBe(only);
    expect(gateFor(only, "s3", groups).applies_to).toEqual([]);
    expect([only, withTarget(only, "sample", "s1", groups), withTarget(only, "all", "s1", groups)]
      .map((x) => targetOf(x, "s1"))).toEqual(["group", "sample", "all"]);
    expect(targetOf(gate("c", { applies_to: ["s1", "s2"] }), "s1")).toBe("some");
    expect([only, g, gate("b")].map(dependsOnGroup)).toEqual([true, true, false]);
  });

  it("違いが無ければ、どのサンプルにも同じ Map を渡す", () => {
    const same = gateMaps([gate("a")], groups);
    expect(same("s1")).toBe(same("s3"));
    const varied = gateMaps([g], groups);
    expect(varied("s1")).not.toBe(varied("s3"));
    expect(varied("s1")).toBe(varied("s1"));
    expect(populationKey(varied("s1"), "a")).not.toBe(populationKey(varied("s3"), "a"));
  });
});

describe("ゲートの木", () => {
  const tree = [
    gate("a"), gate("b", { parent: "a" }), gate("x"), gate("c", { parent: "b" }), gate("d", { parent: "a" }),
    gate("lost", { parent: "無い親" }),
  ];

  it("親のすぐ下に子を並べる。親が無いものは、いちばん上の段に置く", () => {
    expect(gateRows(tree).map((r) => `${r.depth}${r.gate.id}`)).toEqual(["0a", "1b", "2c", "1d", "0x", "0lost"]);
  });

  it("子孫（自分の下にだけは入れられない）", () => {
    expect([...descendantsOf(tree, "a")].sort()).toEqual(["b", "c", "d"]);
    expect(descendantsOf(tree, "x").size).toBe(0);
  });

  it("四分割は4枚で1組", () => {
    const quad = (id: string, g: string) => gate(id, { type: "quadrant", quadrant_group: g } as Partial<Gate>);
    const all = [quad("q1", "k"), quad("q2", "k"), gate("p"), quad("z", "m")];
    expect(gateSiblings(all, all[0]!).map((g) => g.id)).toEqual(["q1", "q2"]);
    expect(gateSiblings(all, all[2]!).map((g) => g.id)).toEqual(["p"]);
  });

  it("名前と色", () => {
    expect(populationName(null, tree)).toBe(ROOT_LABEL);
    expect(populationName("b", tree)).toBe("b");
    expect(populationName("消した", tree)).toBe("（削除されたゲート）");
    expect(nextGateName([gate("P1"), gate("P3")])).toBe("P2");
    const colors = tree.map((g) => gateColorOf(g, tree));
    expect(new Set(colors).size).toBe(tree.length);
    expect(gateColorOf(gate("a", { color: "#123456" }), tree)).toBe("#123456");
  });
});

describe("コントロールから決めた位置", () => {
  const at = { "FSC-A": 5, "SSC-A": 7 };

  it("区間は、下の端を合わせる。上の端より高ければ、上は枠まで開く", () => {
    expect(withThresholds(gate("a", { lo: 1, hi: 9 }), at)).toMatchObject({ lo: 5, hi: 9, open: undefined });
    expect(withThresholds(gate("a", { lo: 1, hi: 3 }), at)).toMatchObject({ lo: 5, hi: 5, open: ["x+"] });
    expect(withThresholds(gate("a", { lo: 1, hi: 9, open: ["x+"] }), at)).toMatchObject({ lo: 5, open: ["x+"] });
  });

  it("下の枠まで引いた区間（陰性）は、上の端を合わせる", () => {
    expect(withThresholds(gate("a", { lo: 0, hi: 9, open: ["x-"] }), at)).toMatchObject({ lo: 0, hi: 5, open: ["x-"] });
  });

  it("四角と四分割は、選んだ軸だけを動かす", () => {
    const rect = gate("a", { type: "rect", channels: ["FSC-A", "SSC-A"], xmin: 1, xmax: 9, ymin: 2, ymax: 8 });
    expect(withThresholds(rect, { "SSC-A": 7 })).toMatchObject({
      xmin: 1, xmax: 9, ymin: 7, ymax: 8, vertices: [[1, 7], [9, 7], [9, 8], [1, 8]],
    });
    const quad = gate("q", { type: "quadrant", channels: ["FSC-A", "SSC-A"], xsplit: 1, ysplit: 2 });
    expect(withThresholds(quad, at)).toMatchObject({ xsplit: 5, ysplit: 7 });
  });
});

describe("サンプルごとの位置合わせ", () => {
  const groups = [{ id: "g1", samples: ["s1", "s2"] }, { id: "g2", samples: ["s3", "s4"] }];
  const look = (g: Gate, sid: string) => gateFor(g, sid, groups).lo;
  const run = (g: Gate, moved: Record<string, Partial<Gate>>) =>
    withAligned(g, "s1", ["s2", "s3", "s4"], moved, groups, () => "k");

  it("ずれているサンプルだけが、別の形を持つ", () => {
    const g = run(gate("a", { lo: 3 }), { s3: { lo: 4, hi: 1 } });
    expect(Object.keys(g.variants!)).toEqual(["s3"]);
    expect(["s1", "s2", "s3", "s4"].map((s) => look(g, s))).toEqual([3, 3, 4, 3]);
    expect(g.variants!.s3!.comp_key).toBe("k");
  });

  it("前に合わせた形は、新しい見本に置き換わる", () => {
    const old = gate("a", { lo: 3, variants: { s2: { lo: 8, hi: 9 }, s4: { lo: 7, hi: 9 } } });
    expect(run(old, {}).variants).toBeNull();
    expect(["s2", "s3", "s4"].map((s) => look(run(old, { s4: { lo: 5 } }), s))).toEqual([3, 3, 5]);
  });

  it("グループで形が違っていても、見本の形にそろう", () => {
    const g = run(gate("a", { lo: 3, variants: { "group:g2": { lo: 6, hi: 1 } } }), {});
    expect(["s1", "s2", "s3", "s4"].map((s) => look(g, s))).toEqual([3, 3, 3, 3]);
  });
});

it("クラスタの番号ごとのゲートだけを、名前と色の表にする", () => {
  const on = (id: string, lo: number, hi: number, more: Partial<Gate> = {}) =>
    gate(id, { name: id, type: "range", channels: ["FlowSOM"], lo, hi, color: "#112233", ...more });
  const got = clustersOf([
    on("全部", 0.5, 3.5), on("C1", 0.5, 1.5), on("C2 の写し", 1.5, 2.5), on("C2", 1.6, 2.4),
    on("別の列", 2.5, 3.5, { channels: ["PE-A"] }), on("間", 2.6, 2.9),
  ], "FlowSOM");
  expect([...got]).toEqual([[1, { name: "C1", color: "#112233" }], [2, { name: "C2 の写し", color: "#112233" }]]);
});

it("使われている名前には番号が付く", () => {
  expect(freeName([gate("a", { name: "P1" })], "単一細胞")).toBe("単一細胞");
  expect(freeName([gate("a", { name: "単一細胞" })], "単一細胞")).toBe("単一細胞 2");
  expect(freeName([gate("a", { name: "単一細胞" }), gate("b", { name: "単一細胞 2" })], "単一細胞")).toBe("単一細胞 3");
});
