/**
 * ページ書き出しに焼く文字（layout/pageExport.ts）の単体テスト（`npx vitest run`）。
 *
 * ★守りたいのは「PNG/SVG（ブラウザ）と PDF（サーバ）で本文が同じ」こと。
 *   対になるサーバ実装は backend/api/export_page.py の
 *   _tile_headings（統計行）と _draw_tile（ゲート名）。
 *
 *   実際にズレていた:
 *     - 統計行がクライアントだけ "81.4% of parent" と **literal の parent**。
 *       サーバは親ゲートの実名を引いて "81.4% of Cells"。
 *     - ゲート輪郭の名前がクライアントだけ "Live"。サーバは "Live 81.4%"。
 *   文字が違うと本文が違うだけでなく、文字幅が変わってラベルの衝突回避
 *   （下にずらす回数）まで変わる = 図そのものが変わる。
 *
 * 書式は shared/axis-ticks.json / shared/page-layout.json の annotations 1本から出す。
 */
import { describe, expect, it } from "vitest";
import { gateLabelsOf, parentLabelOf, statsLines } from "./pageExport.ts";
import type { PageContext } from "./pageExport.ts";
import { emptyTile } from "../store/layout.ts";
import type { Tile } from "../store/layout.ts";
import type { Gate, GateCounts } from "../api/types.ts";
import type { PlotData } from "../components/PlotView.tsx";
import RENDER_SPEC from "../render/spec.ts";

const SID = "Tube_001";

function gate(id: string, name: string, parent: string | null): Gate {
  return {
    id,
    parent,
    name,
    type: "polygon",
    channels: ["FSC-A", "SSC-A"],
    vertices: [
      [0, 0],
      [1, 0],
      [1, 1],
    ],
  };
}

const GATES: Gate[] = [
  gate("cells", "Cells", null),
  gate("live", "Live", "cells"),
  gate("cd4", "CD4", "live"),
  gate("orphan", "Orphan", "ghost"), // 親 id が木に無い
];

function counts(map: Record<string, number>): Record<string, Record<string, GateCounts>> {
  const out: Record<string, GateCounts> = {};
  for (const [id, pct] of Object.entries(map)) {
    out[id] = { n: 1000, pct_parent: pct, pct_total: pct };
  }
  return { [SID]: out };
}

function ctxOf(patch: Partial<PageContext> = {}): PageContext {
  return {
    tiles: [],
    data: {},
    gates: GATES,
    samples: [],
    counts: counts({ cells: 92.3, live: 81.4, cd4: 55.55, orphan: 12.0 }),
    activeSampleId: SID,
    specs: {},
    columns: 2,
    colormap: "flowjo",
    showOutliers: true,
    bins: "auto",
    sigma: 1.2,
    compKey: null,
    ...patch,
  };
}

function tileOf(gateId: string | null): Tile {
  return emptyTile({ gateId, xChannel: "FSC-A", yChannel: "SSC-A" });
}

// ---------------------------------------------------------------------------
describe("「◯% of ここ」の母集団名（サーバの解決順そのまま）", () => {
  it("親ゲートが引けるならその名前", () => {
    expect(parentLabelOf(GATES, "live")).toBe("Cells");
    expect(parentLabelOf(GATES, "cd4")).toBe("Live");
  });

  it("親が無い（ルート直下）なら all", () => {
    expect(parentLabelOf(GATES, "cells")).toBe("all");
    expect(parentLabelOf(GATES, null)).toBe("all");
  });

  it("親 id が木に無いときだけ literal の parent", () => {
    expect(parentLabelOf(GATES, "orphan")).toBe("parent");
  });

  it("語は shared/axis-ticks.json / shared/page-layout.json 由来", () => {
    expect(RENDER_SPEC.annotations.parent_root_name).toBe("all");
    expect(RENDER_SPEC.annotations.parent_unknown_name).toBe("parent");
    expect(RENDER_SPEC.annotations.pct_decimals).toBe(1);
  });
});

// ---------------------------------------------------------------------------
describe("統計行", () => {
  it("親の実名が入る（'of parent' 決め打ちではない）", () => {
    const lines = statsLines(ctxOf(), tileOf("live"), undefined);
    expect(lines).toEqual(["81.4% of Cells"]);
  });

  it("小数1桁に丸める（JS の toFixed(1) と Python の :.1f は同じ double を見るので一致）", () => {
    expect(statsLines(ctxOf(), tileOf("cd4"), undefined)).toEqual([
      "55.5% of Live",
    ]);
  });

  it("ルート直下のゲートは 'of all'", () => {
    expect(statsLines(ctxOf(), tileOf("cells"), undefined)).toEqual([
      "92.3% of all",
    ]);
  });

  it("イベント数の行が先に来る", () => {
    const d = { grid: { nEvents: 3149 } } as unknown as PlotData;
    expect(statsLines(ctxOf(), tileOf("live"), d)).toEqual([
      "n = 3,149",
      "81.4% of Cells",
    ]);
  });

  it("件数が無ければ % の行は出さない", () => {
    const ctx = ctxOf({ counts: {} });
    expect(statsLines(ctx, tileOf("live"), undefined)).toEqual([]);
  });

  it("全イベント（gateId=null）のタイルには % を出さない", () => {
    expect(statsLines(ctxOf(), tileOf(null), undefined)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe("ゲート輪郭の名前", () => {
  it("件数が取れていれば % を付ける（サーバの \"Live 81.4%\" と同じ）", () => {
    const labels = gateLabelsOf(ctxOf(), tileOf("cells"), [GATES[1], GATES[2]]);
    expect(labels).toEqual({ live: "Live 81.4%", cd4: "CD4 55.5%" });
  });

  it("件数が無ければ名前だけ", () => {
    const labels = gateLabelsOf(ctxOf({ counts: {} }), tileOf("cells"), [GATES[1]]);
    expect(labels).toEqual({ live: "Live" });
  });

  it("名前が空なら id に落ちる（サーバの name or id）", () => {
    const nameless: Gate = { ...gate("x", "", "cells") };
    const ctx = ctxOf({ gates: [...GATES, nameless], counts: {} });
    expect(gateLabelsOf(ctx, tileOf("cells"), [nameless])).toEqual({ x: "x" });
  });
});
