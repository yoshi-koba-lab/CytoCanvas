/**
 * ページ書き出しの版面（layout/exportPage.ts）の単体テスト（`npx vitest run`）。
 *
 * ★守りたいのは「同じ図が経路によって違う形にならない」こと。
 *   画面（PlotView）・ブラウザ書き出し（ここ）・サーバ書き出し
 *   （backend/api/export_page.py の _draw_tile）の3つが同じ版面規則を使う。
 *
 *   実際にズレていた: ここだけプロットを余白いっぱいの長方形にしていて、
 *   320x300 タイル・副題ありで 254x225（横に 13% 伸びる）。画面とサーバは
 *   225x225 の正方形。しかも tile_height の既定が 300 で、サーバが
 *   「プロットが正方形になる高さ」として導出した 316 を上書きしていた。
 *   PNG/SVG は PDF が使えないときの自動フォールバックでもあるので、
 *   同じワークシートが2つの形で出ていた。
 *
 * 描画そのもの（canvas / SVG）は DOM が要るのでここでは触らない。
 * computePageLayout は純関数なので Node で回せる。
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TILE_HEIGHT,
  DEFAULT_TILE_WIDTH,
  PAD_BOTTOM,
  PAD_LEFT,
  PAD_RIGHT,
  PAD_TOP,
  SUBTITLE_H,
  computePageLayout,
  quadrantCrossOwners,
} from "./exportPage.ts";
import type { PageOptions } from "./exportPage.ts";
import type { Gate } from "../api/types.ts";
import RENDER_SPEC from "../render/spec.ts";

const WITH_SUB = [{ subtitle: "Tube_001" }, { subtitle: "Tube_002" }];
const NO_SUB = [{}, {}];

function plotOf(tiles: { subtitle?: string }[], options: PageOptions) {
  return computePageLayout(tiles, options).tiles[0].plot;
}

// ---------------------------------------------------------------------------
describe("版面の出所は shared/axis-ticks.json / shared/page-layout.json", () => {
  it("余白・文字サイズを JSON から取っている（ハードコードに戻さない）", () => {
    const p = RENDER_SPEC.page_layout;
    expect([PAD_LEFT, PAD_RIGHT, PAD_TOP, PAD_BOTTOM, SUBTITLE_H]).toEqual([
      p.pad_left, p.pad_right, p.pad_top, p.pad_bottom, p.subtitle_h,
    ]);
  });

  it("プロットを正方形にする規則が立っている", () => {
    expect(RENDER_SPEC.page_layout.plot_square).toBe(true);
  });

  it("既定のタイル寸法はサーバと同じ 320x316", () => {
    expect(DEFAULT_TILE_WIDTH).toBe(320);
    expect(DEFAULT_TILE_HEIGHT).toBe(316);
    // ★316 は「副題なしでプロットが正方形になり、余白が出ない高さ」。
    //   片方だけ書き換えられないように導出そのものを固定する。
    expect(DEFAULT_TILE_HEIGHT).toBe(
      DEFAULT_TILE_WIDTH - PAD_LEFT - PAD_RIGHT + PAD_TOP + PAD_BOTTOM,
    );
  });
});

// ---------------------------------------------------------------------------
describe("プロットは常に正方形（画面・サーバと同じ）", () => {
  const sizes: [number, number][] = [
    [320, 316], // 既定
    [320, 300], // 旧クライアント既定（横に伸びていた組み合わせ）
    [400, 400],
    [240, 520], // 縦に余る
    [520, 240], // 横に余る
  ];

  it("どのタイル寸法・倍率でも w === h", () => {
    for (const [tileWidth, tileHeight] of sizes) {
      for (const scale of [1, 2, 4]) {
        for (const tiles of [NO_SUB, WITH_SUB]) {
          const plot = plotOf(tiles, { cols: 2, scale, tileWidth, tileHeight });
          expect(`${tileWidth}x${tileHeight}@${scale}: ${plot.w}x${plot.h}`).toBe(
            `${tileWidth}x${tileHeight}@${scale}: ${plot.w}x${plot.w}`,
          );
        }
      }
    }
  });

  it("余った側は中央に寄る（左右の余りが等しい）", () => {
    const S = 2;
    const opts: PageOptions = { cols: 2, scale: S, tileWidth: 320, tileHeight: 300 };
    const lay = computePageLayout(WITH_SUB, opts);
    const box = lay.tiles[0].box;
    const plot = lay.tiles[0].plot;
    const left = plot.x - box.x - PAD_LEFT * S;
    const right = box.x + box.w - PAD_RIGHT * S - (plot.x + plot.w);
    expect(left).toBeCloseTo(right, 6);
    expect(left).toBeGreaterThan(0); // 320x300 では横が余る
  });

  it("320x316・副題なしなら 254x254 で余りゼロ（サーバの導出どおり）", () => {
    const plot = plotOf(NO_SUB, { cols: 2, scale: 1 });
    expect([plot.w, plot.h]).toEqual([254, 254]);
    expect(plot.x - PAD_LEFT).toBe(20); // margin ぶんだけ（余り 0）
  });

  it("副題があると 241x241（上余白が SUBTITLE_H ぶん増える）", () => {
    const plot = plotOf(WITH_SUB, { cols: 2, scale: 1 });
    expect([plot.w, plot.h]).toEqual([241, 241]);
  });

  it("旧既定 320x300・副題ありは 225x225（254x225 の長方形ではない）", () => {
    const plot = plotOf(WITH_SUB, { cols: 2, scale: 1, tileWidth: 320, tileHeight: 300 });
    expect([plot.w, plot.h]).toEqual([225, 225]);
  });

  it("ページ全体の寸法はタイル外形から決まる（プロットの正方形化で動かない）", () => {
    const lay = computePageLayout(WITH_SUB, { cols: 2, scale: 1 });
    // margin*2 + cols*tw + (cols-1)*gap = 20*2 + 2*320 + 16
    expect(lay.width).toBe(696);
  });
});

// ---------------------------------------------------------------------------
describe("四分割の十字はグループで1回だけ", () => {
  type QuadGate = Gate & { quadrant_group?: string };
  const quad = (id: string, group?: string): QuadGate => ({
    id,
    parent: null,
    name: id,
    type: "quadrant",
    channels: ["CD4-A", "CD8-A"],
    xsplit: 100,
    ysplit: 100,
    quadrant: "Q1",
    quadrant_group: group,
  });

  it("同じ quadrant_group の4枚は先頭だけが担当", () => {
    const gates = ["q1", "q2", "q3", "q4"].map((id) => quad(id, "g1"));
    expect([...quadrantCrossOwners(gates)]).toEqual(["q1"]);
  });

  it("先頭が欠けても残りの先頭が担当（特定の象限に依存しない）", () => {
    const gates = [quad("q2", "g1"), quad("q3", "g1")];
    expect([...quadrantCrossOwners(gates)]).toEqual(["q2"]);
  });

  it("グループ印の無い旧ゲートは1枚ずつ自分の十字を引く", () => {
    const gates = [quad("a"), quad("b")];
    expect([...quadrantCrossOwners(gates)].sort()).toEqual(["a", "b"]);
  });

  it("グループが2つあれば十字も2つ", () => {
    const gates = [
      quad("q1", "g1"), quad("q2", "g1"),
      quad("r1", "g2"), quad("r2", "g2"),
    ];
    expect([...quadrantCrossOwners(gates)].sort()).toEqual(["q1", "r1"]);
  });

  it("四分割以外は担当に入らない", () => {
    const rect: Gate = {
      id: "p1",
      parent: null,
      name: "P1",
      type: "rect",
      channels: ["CD4-A", "CD8-A"],
    };
    expect(quadrantCrossOwners([rect, quad("q1", "g1")]).has("p1")).toBe(false);
  });
});
