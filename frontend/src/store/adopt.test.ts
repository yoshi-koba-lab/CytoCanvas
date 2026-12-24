/** 保存した書類の、図の見せ方を読む。 */
import { beforeEach, describe, expect, it } from "vitest";
import type { SessionStateResponse } from "../api/types.ts";
import { adoptDisplays } from "./adopt.ts";
import { DEFAULT_PLOT, styleOf, useDisplayStore } from "./display.ts";

const open = (plot_style: Record<string, unknown> | undefined) => {
  adoptDisplays({ displays: {}, ranges: {}, ui: { plot_style } } as unknown as SessionStateResponse, []);
  return useDisplayStore.getState().plot;
};
beforeEach(() => useDisplayStore.setState({ plot: { ...DEFAULT_PLOT } }));

describe("密度プロットの描き方", () => {
  it("何も選んでいなければ、スタンダード。これまでの書類も同じ", () => {
    expect(DEFAULT_PLOT.style).toBe("standard");
    expect(open(undefined).style).toBe("standard");
    expect(open({ colormap: "viridis", background: "dark" })).toMatchObject({ style: "standard", colormap: "viridis" });
  });

  it("選んだ描き方・立てるか・地形の色を、そのまま開く", () => {
    for (const style of ["contour", "model", "bead"] as const) {
      expect(open({ style, relief: false, terrain: "viridis", terrainReverse: true }))
        .toMatchObject({ style, relief: false, terrain: "viridis", terrainReverse: true });
    }
    expect(open({ terrain: "terrain" }).terrain).toBe("terrain");
  });

  it("知らない値は、既定に戻す（新しい版で保存した書類を開いたとき）", () => {
    expect(open({ style: "水彩", terrain: "知らない色", relief: "yes" }))
      .toMatchObject({ style: "standard", terrain: "flowjo", relief: DEFAULT_PLOT.relief });
  });

  it("立体を描けない環境では、選んだものを覚えたまま、スタンダードで描く", () => {
    const plot = open({ style: "bead" }); // このテストには画面が無い
    expect(plot.style).toBe("bead");
    expect(styleOf(plot)).toBe("standard");
  });
});
