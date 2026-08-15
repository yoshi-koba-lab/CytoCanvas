/**
 * autoLayout.ts の単体テスト（`npx vitest run`）。
 *
 * ゲート木は __fixtures__/gateTree.json（典型的な散乱ゲーティングの合成データ）
 * をそのまま読んで検証する。
 */
import { describe, expect, it } from "vitest";
import { buildGatingStrategy, formatTileTitle } from "./autoLayout.ts";
import type { GateNode, Tile } from "./autoLayout.ts";
import type { GateType } from "../api/types.ts";
import experimentGates from "./__fixtures__/gateTree.json";

const SID = "Tube_001";

function gate(
  id: string,
  name: string,
  parent: string | null,
  type: GateType,
  channels: string[],
  extra: Partial<GateNode> = {},
): GateNode {
  return { id, parent, name, type, channels, space: "analysis", ...extra };
}

/** タイルを読みやすい形に潰す（順序の検査用）。 */
function shape(tiles: Tile[]): string[] {
  return tiles.map(
    (t) =>
      `${t.populationName}[${t.x}${t.y ? "×" + t.y : ""}]<-${t.overlays
        .map((o) => o.name)
        .join("・") || "-"}`,
  );
}

// ---------------------------------------------------------------------------
describe("直列3段（All Events → P1 → P2 → P3）", () => {
  const gates = [
    gate("p1", "P1", null, "polygon", ["FSC-A", "SSC-A"]),
    gate("p2", "P2", "p1", "rect", ["SSC-W", "SSC-H"]),
    gate("p3", "P3", "p2", "polygon", ["CD45-A", "SSC-A"]),
  ];

  it("親の母集団に自分のゲートを重ねたタイルが3枚できる", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    expect(shape(tiles)).toEqual([
      "All Events[FSC-A×SSC-A]<-P1",
      "P1[SSC-W×SSC-H]<-P2",
      "P2[CD45-A×SSC-A]<-P3",
    ]);
  });

  it("gateId は描画する母集団（＝親）を指す。ルートは null", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    expect(tiles.map((t) => t.gateId)).toEqual([null, "p1", "p2"]);
    expect(tiles.every((t) => t.sampleId === SID)).toBe(true);
    expect(tiles.every((t) => t.kind === "dot2d")).toBe(true);
  });

  it("タイトルは「母集団名 (親名の中)」", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    expect(tiles.map((t) => t.title)).toEqual([
      "P1 (All Events の中)",
      "P2 (P1 の中)",
      "P3 (P2 の中)",
    ]);
  });

  it("depth・path・parentTileId が上流へ繋がる", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    expect(tiles.map((t) => t.depth)).toEqual([1, 2, 3]);
    expect(tiles.map((t) => t.index)).toEqual([0, 1, 2]);
    expect(tiles[2].path).toEqual(["All Events", "P1", "P2"]);
    expect(tiles[0].parentTileId).toBeNull();
    expect(tiles[1].parentTileId).toBe(tiles[0].id);
    expect(tiles[2].parentTileId).toBe(tiles[1].id);
    expect(new Set(tiles.map((t) => t.id)).size).toBe(3);
  });

  it("includeRoot でルート母集団のタイルが先頭に付く", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID, includeRoot: true });
    expect(tiles).toHaveLength(4);
    expect(tiles[0].role).toBe("root");
    expect(tiles[0].gateId).toBeNull();
    expect(tiles[0].overlays).toEqual([]);
    expect(tiles[0].title).toBe("All Events");
    expect(tiles[0].depth).toBe(0);
    // ルートタイルの軸は先頭ゲートに揃える（同じ絵にゲートが乗るだけ）
    expect([tiles[0].x, tiles[0].y]).toEqual(["FSC-A", "SSC-A"]);
    expect(tiles[1].parentTileId).toBe(tiles[0].id);
  });
});

// ---------------------------------------------------------------------------
describe("枝分かれ（1つの親に複数の子）", () => {
  const gates = [
    gate("p1", "P1", null, "polygon", ["FSC-A", "SSC-A"]),
    gate("cd4", "CD4", "p1", "rect", ["CD4-A", "CD8-A"]),
    gate("cd8", "CD8", "p1", "rect", ["CD4-A", "CD8-A"]),
    gate("nk", "NK", "p1", "polygon", ["NK1.1-A", "CD3-A"]),
    gate("treg", "Treg", "cd4", "polygon", ["FOXP3-A", "CD25-A"]),
  ];

  it("同じ軸の兄弟は1枚に重ね、軸が違えば別タイルになる（既定）", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    expect(shape(tiles)).toEqual([
      "All Events[FSC-A×SSC-A]<-P1",
      "P1[CD4-A×CD8-A]<-CD4・CD8",
      "CD4[FOXP3-A×CD25-A]<-Treg",
      "P1[NK1.1-A×CD3-A]<-NK",
    ]);
    expect(tiles[1].title).toBe("CD4・CD8 (P1 の中)");
    expect(tiles[1].overlays.map((o) => o.gateId)).toEqual(["cd4", "cd8"]);
  });

  it("mergeSiblings:false なら1ゲート1タイル", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID, mergeSiblings: false });
    expect(shape(tiles)).toEqual([
      "All Events[FSC-A×SSC-A]<-P1",
      "P1[CD4-A×CD8-A]<-CD4",
      "CD4[FOXP3-A×CD25-A]<-Treg",
      "P1[CD4-A×CD8-A]<-CD8",
      "P1[NK1.1-A×CD3-A]<-NK",
    ]);
    expect(new Set(tiles.map((t) => t.id)).size).toBe(5);
  });

  it("どのゲートも必ず1度だけ列挙される", () => {
    for (const merge of [true, false]) {
      const tiles = buildGatingStrategy(gates, { sampleId: SID, mergeSiblings: merge });
      const seen = tiles.flatMap((t) => t.overlays.map((o) => o.gateId));
      expect(seen.slice().sort()).toEqual(["cd4", "cd8", "nk", "p1", "treg"]);
      expect(new Set(seen).size).toBe(seen.length);
    }
  });

  it("breadth なら段ごとに並ぶ（同じ段の左右順は保つ）", () => {
    const depthFirst = buildGatingStrategy(gates, { sampleId: SID, order: "depth" });
    const breadth = buildGatingStrategy(gates, { sampleId: SID, order: "breadth" });
    expect(depthFirst.map((t) => t.depth)).toEqual([1, 2, 3, 2]);
    expect(breadth.map((t) => t.depth)).toEqual([1, 2, 2, 3]);
    expect(shape(breadth)).toEqual([
      "All Events[FSC-A×SSC-A]<-P1",
      "P1[CD4-A×CD8-A]<-CD4・CD8",
      "P1[NK1.1-A×CD3-A]<-NK",
      "CD4[FOXP3-A×CD25-A]<-Treg",
    ]);
    expect(breadth.map((t) => t.index)).toEqual([0, 1, 2, 3]);
    // 並べ替えても上流タイルの対応は壊れない
    const byId = new Map(breadth.map((t) => [t.id, t]));
    expect(byId.get(breadth[3].parentTileId!)?.overlays.map((o) => o.gateId)).toContain("cd4");
  });
});

// ---------------------------------------------------------------------------
describe("四分割（quadrant）と区間（range）", () => {
  const quad = (q: "Q1" | "Q2" | "Q3" | "Q4") =>
    gate(q.toLowerCase(), q, "p1", "quadrant", ["CD4-A", "CD8-A"], {
      quadrant: q,
      xsplit: 1000,
      ysplit: 1200,
    });
  const gates = [
    gate("p1", "P1", null, "polygon", ["FSC-A", "SSC-A"]),
    quad("Q1"),
    quad("Q2"),
    quad("Q3"),
    quad("Q4"),
    gate("live", "Live", "q2", "range", ["Live-Dead-A"], { lo: 0, hi: 500 }),
  ];

  it("4象限は1タイルにまとまる", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    const q = tiles[1];
    expect(q.gateId).toBe("p1");
    expect([q.x, q.y]).toEqual(["CD4-A", "CD8-A"]);
    expect(q.overlays).toHaveLength(4);
    expect(q.overlays.map((o) => o.quadrant)).toEqual(["Q1", "Q2", "Q3", "Q4"]);
    expect(q.title).toBe("Q1・Q2・Q3・Q4 (P1 の中)");
  });

  it("mergeSiblings:false でも4象限だけはまとまったまま", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID, mergeSiblings: false });
    expect(tiles.filter((t) => t.overlays.some((o) => o.quadrant))).toHaveLength(1);
  });

  it("象限の下流は象限を母集団として描く", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    const live = tiles.find((t) => t.overlays.some((o) => o.gateId === "live"))!;
    expect(live.gateId).toBe("q2");
    expect(live.populationName).toBe("Q2");
    expect(live.title).toBe("Live (Q2 の中)");
  });

  it("区間ゲートは1次元ヒストグラムになる", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    const live = tiles.find((t) => t.overlays.some((o) => o.gateId === "live"))!;
    expect(live.kind).toBe("hist1d");
    expect(live.x).toBe("Live-Dead-A");
    expect(live.y).toBeNull();
  });

  it("チャネルが2本ある区間ゲートでも1次元として扱う", () => {
    const tiles = buildGatingStrategy(
      [gate("r", "R", null, "range", ["CD45-A", "SSC-A"], { lo: 1, hi: 2 })],
      { sampleId: SID },
    );
    expect(tiles[0].kind).toBe("hist1d");
    expect(tiles[0].y).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("ルートのみ / 空の木", () => {
  it("空の木はタイル0枚", () => {
    expect(buildGatingStrategy([], { sampleId: SID })).toEqual([]);
    expect(buildGatingStrategy([], { sampleId: SID, mode: "leaves" })).toEqual([]);
  });

  it("空の木 + includeRoot はルート母集団1枚だけ", () => {
    const tiles = buildGatingStrategy([], { sampleId: SID, includeRoot: true });
    expect(tiles).toHaveLength(1);
    expect(tiles[0].role).toBe("root");
    expect(tiles[0].gateId).toBeNull();
    expect([tiles[0].x, tiles[0].y]).toEqual(["FSC-A", "SSC-A"]);
    expect(tiles[0].title).toBe("All Events");
    expect(tiles[0].parentTileId).toBeNull();
  });

  it("rootAxes と rootName を指定できる", () => {
    const tiles = buildGatingStrategy([], {
      sampleId: SID,
      includeRoot: true,
      rootAxes: ["FSC-H", null],
      rootName: "全イベント",
    });
    expect(tiles[0].kind).toBe("hist1d");
    expect(tiles[0].x).toBe("FSC-H");
    expect(tiles[0].title).toBe("全イベント");
  });

  it("ルート直下のゲート1つだけなら1枚（+includeRoot で2枚）", () => {
    const only = [gate("p1", "P1", null, "polygon", ["FSC-A", "SSC-A"])];
    expect(buildGatingStrategy(only, { sampleId: SID })).toHaveLength(1);
    const withRoot = buildGatingStrategy(only, { sampleId: SID, includeRoot: true });
    expect(withRoot.map((t) => t.role)).toEqual(["root", "strategy"]);
  });
});

// ---------------------------------------------------------------------------
describe("leaves モード（末端母集団だけを並べる）", () => {
  const gates = [
    gate("p1", "P1", null, "polygon", ["FSC-A", "SSC-A"]),
    gate("p2", "P2", "p1", "rect", ["SSC-W", "SSC-H"]),
    gate("cd4", "CD4", "p2", "rect", ["CD4-A", "CD8-A"]),
    gate("cd8", "CD8", "p2", "rect", ["CD4-A", "CD8-A"]),
    gate("treg", "Treg", "cd4", "polygon", ["FOXP3-A", "CD25-A"]),
  ];

  it("子を持たない母集団だけが残る", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID, mode: "leaves" });
    expect(tiles.map((t) => t.gateId)).toEqual(["treg", "cd8"]);
    expect(tiles.every((t) => t.role === "leaf")).toBe(true);
    expect(tiles.every((t) => t.overlays.length === 0)).toBe(true);
  });

  it("末端は自分自身を母集団として、自分の定義軸で描く", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID, mode: "leaves" });
    expect(shape(tiles)).toEqual([
      "Treg[FOXP3-A×CD25-A]<--",
      "CD8[CD4-A×CD8-A]<--",
    ]);
    expect(tiles.map((t) => t.title)).toEqual(["Treg (CD4 の中)", "CD8 (P2 の中)"]);
    expect(tiles[0].path).toEqual(["All Events", "P1", "P2", "CD4", "Treg"]);
    expect(tiles.map((t) => t.depth)).toEqual([4, 3]);
  });

  it("breadth なら浅い末端が先に来る", () => {
    const tiles = buildGatingStrategy(gates, {
      sampleId: SID,
      order: "breadth",
      mode: "leaves",
    });
    expect(tiles.map((t) => t.gateId)).toEqual(["cd8", "treg"]);
  });
});

// ---------------------------------------------------------------------------
describe("壊れた木・特殊なゲートでも落ちない", () => {
  it("親 id が木に無いゲートはルート直下として扱う", () => {
    const tiles = buildGatingStrategy(
      [gate("x", "X", "ghost", "rect", ["FSC-A", "SSC-A"])],
      { sampleId: SID },
    );
    expect(tiles).toHaveLength(1);
    expect(tiles[0].gateId).toBeNull();
    expect(tiles[0].populationName).toBe("All Events");
  });

  it("循環（a→b→a）でも無限ループせず、輪を1本切って全ゲートを出す", () => {
    const gates = [
      gate("a", "A", "b", "rect", ["FSC-A", "SSC-A"]),
      gate("b", "B", "a", "rect", ["SSC-W", "SSC-H"]),
    ];
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    expect(tiles).toHaveLength(2);
    expect(tiles[0].gateId).toBeNull(); // 輪を切った側がルート直下に上がる
    const seen = tiles.flatMap((t) => t.overlays.map((o) => o.gateId));
    expect(seen.slice().sort()).toEqual(["a", "b"]);
  });

  it("id 重複は最初の1つだけ採る", () => {
    const gates = [
      gate("p1", "P1", null, "rect", ["FSC-A", "SSC-A"]),
      gate("p1", "P1-dup", null, "rect", ["FSC-A", "SSC-A"]),
    ];
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    expect(tiles).toHaveLength(1);
    expect(tiles[0].overlays.map((o) => o.name)).toEqual(["P1"]);
  });

  it("軸を持たない boolean ゲートはタイルを作らないが、下流は残る", () => {
    const gates = [
      gate("p1", "P1", null, "polygon", ["FSC-A", "SSC-A"]),
      gate("bool", "P1 かつ非死細胞", "p1", "boolean", [], {
        op: "and",
        operands: ["p1", "live"],
      }),
      gate("cd4", "CD4", "bool", "rect", ["CD4-A", "CD8-A"]),
    ];
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    expect(shape(tiles)).toEqual([
      "All Events[FSC-A×SSC-A]<-P1",
      "P1 かつ非死細胞[CD4-A×CD8-A]<-CD4",
    ]);
    expect(tiles[1].gateId).toBe("bool");
    expect(tiles[1].depth).toBe(3);
  });

  it("applies_to が別サンプル限定のゲートは子孫ごと外れる", () => {
    const gates = [
      gate("p1", "P1", null, "polygon", ["FSC-A", "SSC-A"], { applies_to: "all" }),
      gate("only", "OnlyOther", "p1", "rect", ["CD4-A", "CD8-A"], {
        applies_to: ["Tube_999"],
      }),
      gate("kid", "Kid", "only", "rect", ["CD3-A", "CD19-A"]),
      gate("mine", "Mine", "p1", "rect", ["CD3-A", "CD19-A"], { applies_to: [SID] }),
    ];
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    const names = tiles.flatMap((t) => t.overlays.map((o) => o.name));
    expect(names).toEqual(["P1", "Mine"]);
    // フィルタを切れば全部出る
    const all = buildGatingStrategy(gates, { sampleId: SID, applySampleFilter: false });
    expect(all.flatMap((t) => t.overlays.map((o) => o.name)).sort()).toEqual([
      "Kid",
      "Mine",
      "OnlyOther",
      "P1",
    ]);
  });
});

// ---------------------------------------------------------------------------
describe("典型的な散乱ゲーティングの木（__fixtures__/gateTree.json）", () => {
  interface RawGate {
    id: string;
    name: string;
    type: string;
    parent_population: string;
    x_param: string;
    y_param: string;
    vertices: number[][];
  }
  const raw = experimentGates as unknown as {
    gate_hierarchy: Record<string, string[]>;
    gates: RawGate[];
  };

  const TYPE_MAP: Record<string, GateType> = {
    polygon: "polygon",
    rectangle: "rect",
    rect: "rect",
    ellipse: "ellipse",
    quadrant: "quadrant",
    range: "range",
  };

  // core/bdexp.py の to_workspace_gates と同じ変換（親は名前で解決、ルートは null）
  const byName = new Map(raw.gates.map((g) => [g.name, g]));
  const gates: GateNode[] = raw.gates.map((g) =>
    gate(
      g.id,
      g.name,
      byName.get(g.parent_population)?.id ?? null,
      TYPE_MAP[g.type.toLowerCase()] ?? "polygon",
      [g.x_param, g.y_param].filter(Boolean),
      { vertices: g.vertices, imported_from: `.Experiment:${g.id}` },
    ),
  );

  it("読み込んだ木は All Events → P1 → P2", () => {
    expect(raw.gate_hierarchy).toEqual({ "All Events": ["P1"], P1: ["P2"] });
    expect(gates.map((g) => g.name)).toEqual(["P1", "P2"]);
    expect(gates[0].parent).toBeNull();
    expect(gates[1].parent).toBe(gates[0].id);
  });

  it("FSC-A×SSC-A に P1 → P1 を SSC-W×SSC-H で描いて P2 を重ねる", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    expect(shape(tiles)).toEqual([
      "All Events[FSC-A×SSC-A]<-P1",
      "P1[SSC-W×SSC-H]<-P2",
    ]);
    expect(tiles.map((t) => t.title)).toEqual(["P1 (All Events の中)", "P2 (P1 の中)"]);
    expect(tiles[0].gateId).toBeNull();
    expect(tiles[1].gateId).toBe(gates[0].id);
    expect(tiles[1].parentTileId).toBe(tiles[0].id);
    // 頂点は analysis space のまま持ち回る（描画側がそのまま使える）
    expect(tiles[0].overlays[0].gate.vertices).toHaveLength(6);
    expect(tiles[1].overlays[0].gate.type).toBe("rect");
  });

  it("末端母集団は P2 だけ", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID, mode: "leaves" });
    expect(tiles).toHaveLength(1);
    expect(tiles[0].gateId).toBe(gates[1].id);
    expect(tiles[0].title).toBe("P2 (P1 の中)");
    expect([tiles[0].x, tiles[0].y]).toEqual(["SSC-W", "SSC-H"]);
  });

  it("描く母集団は親（タイルの gateId）で、重ねるのは自分", () => {
    // ★リクエストの組み立ては store/layout.ts が持つ。ここは
    //   「gateId = 親、overlays = 自分」だけを固定する。
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    expect(tiles[1].gateId).toBe(gates[0].id);
    expect(tiles[1].x).toBe("SSC-W");
    expect(tiles[1].y).toBe("SSC-H");
    expect(tiles[1].overlays.map((o) => o.gateId)).toEqual([gates[1].id]);
  });
});

// ---------------------------------------------------------------------------
describe("便利関数", () => {
  const gates = [
    gate("p1", "P1", null, "polygon", ["FSC-A", "SSC-A"]),
    gate("p2", "P2", "p1", "rect", ["SSC-W", "SSC-H"]),
    gate("a", "A", "p2", "rect", ["CD4-A", "CD8-A"]),
    gate("b", "B", "p2", "polygon", ["CD3-A", "CD19-A"]),
    gate("c", "C", "p2", "range", ["CD45-A"], { lo: 0, hi: 10 }),
  ];

  it("formatTileTitle", () => {
    expect(formatTileTitle("P2", "P1")).toBe("P2 (P1 の中)");
    expect(formatTileTitle("All Events", null)).toBe("All Events");
  });

  it("枝分かれは軸ごとに1枚（区間ゲートは hist1d）", () => {
    const tiles = buildGatingStrategy(gates, { sampleId: SID });
    expect(tiles).toHaveLength(5); // P1 / P2 / A / B / C（軸が違うので3枝は3枚）
    const hist = tiles.find((t) => t.kind === "hist1d")!;
    expect(hist.overlays.map((o) => o.name)).toEqual(["C"]);
    expect(hist.x).toBe("CD45-A");
    expect(hist.y).toBeNull();
    expect(hist.gateId).toBe("p2");
  });
});
