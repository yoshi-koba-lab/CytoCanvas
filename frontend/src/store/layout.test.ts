/**
 * レイアウトの永続化まわり（ストアのタイル <-> ワークスペース JSON の layouts[]）。
 *
 * ★ここが壊れると「保存して読み直すとレイアウトが復元される」が黙って壊れる。
 *   バックエンドの LayoutTile（backend/api/models.py）と形が一致していること。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TILE_W,
  MAX_TILE_H,
  MAX_TILE_W,
  MIN_TILE_H,
  MIN_TILE_W,
  ROOT_LABEL,
  clampTileW,
  emptyTile,
  flowOrder,
  layoutAutoArrange,
  layoutServerRef,
  layoutTileWidth,
  layoutToTiles,
  placeFreeFrames,
  pullLayoutFromServer,
  pushLayoutToServer,
  resetLayoutServerState,
  specToTile,
  tileToSpec,
  tileTitle,
  tilesFromGateTree,
  tilesToLayout,
  useLayoutStore,
} from "./layout.ts";
import type { Tile, TileFrame } from "./layout.ts";
import { axisRangeAfterDrag } from "./display.ts";
import { useHistoryStore } from "./history.ts";
import { useUIStore } from "./ui.ts";
import type { Gate, Layout, SampleMeta } from "../api/types.ts";

const P1: Gate = {
  id: "g1",
  name: "P1",
  type: "polygon",
  parent: null,
  channels: ["FSC-A", "SSC-A"],
  vertices: [
    [0, 0],
    [1, 0],
    [1, 1],
  ],
} as unknown as Gate;

const P2: Gate = {
  id: "g2",
  name: "P2",
  type: "rect",
  parent: "g1",
  channels: ["SSC-W", "SSC-H"],
  xmin: 0,
  xmax: 1,
  ymin: 0,
  ymax: 1,
} as unknown as Gate;

const SAMPLE: SampleMeta = {
  sample_id: "s1",
  tube_name: "All",
  channels: [
    { name: "FSC-A" },
    { name: "SSC-A" },
    { name: "SSC-W" },
    { name: "SSC-H" },
  ],
} as unknown as SampleMeta;

describe("tilesFromGateTree", () => {
  it("親の母集団を描いて子ゲートを重ねる（P1 → P2）", () => {
    const tiles = tilesFromGateTree([P1, P2], SAMPLE);
    expect(tiles).toHaveLength(2);

    // 1枚目: 全イベントに P1 を重ねる
    expect(tiles[0].gateId).toBeNull();
    expect([tiles[0].xChannel, tiles[0].yChannel]).toEqual(["FSC-A", "SSC-A"]);
    expect(tiles[0].overlayGateIds).toEqual(["g1"]);
    expect(tiles[0].mode).toBe("density");

    // 2枚目: P1 母集団に P2 を重ねる
    expect(tiles[1].gateId).toBe("g1");
    expect([tiles[1].xChannel, tiles[1].yChannel]).toEqual(["SSC-W", "SSC-H"]);
    expect(tiles[1].overlayGateIds).toEqual(["g2"]);
  });

  it("同じ親・同じ軸の兄弟は1枚にまとまる", () => {
    const P3 = { ...P2, id: "g3", name: "P3" } as Gate;
    const tiles = tilesFromGateTree([P1, P2, P3], SAMPLE);
    expect(tiles).toHaveLength(2);
    expect(tiles[1].overlayGateIds).toEqual(["g2", "g3"]);
    expect(tiles[1].title).toContain("P2");
    expect(tiles[1].title).toContain("P3");
  });

  it("区間ゲートはヒストグラムのタイルになる", () => {
    const R = {
      id: "r1",
      name: "R1",
      type: "range",
      parent: null,
      channels: ["FSC-A"],
      lo: 1,
      hi: 2,
    } as unknown as Gate;
    const tiles = tilesFromGateTree([R], SAMPLE);
    expect(tiles[0].mode).toBe("hist");
    expect(tiles[0].yChannel).toBeNull();
  });

  it("ゲートが1つも無ければ素の1枚（FSC-A × SSC-A）", () => {
    const tiles = tilesFromGateTree([], SAMPLE);
    expect(tiles).toHaveLength(1);
    expect(tiles[0].gateId).toBeNull();
    expect([tiles[0].xChannel, tiles[0].yChannel]).toEqual(["FSC-A", "SSC-A"]);
  });

  it("サンプル未選択でも落ちない", () => {
    expect(tilesFromGateTree([P1, P2], null)).toHaveLength(1);
  });

  it("ルート母集団の名前は日本語（全イベント）", () => {
    const tiles = tilesFromGateTree([P1], SAMPLE);
    expect(tiles[0].title).toContain(ROOT_LABEL);
  });
});

describe("ワークスペース JSON との相互変換", () => {
  const tiles: Tile[] = [
    emptyTile({
      id: "a",
      gateId: null,
      xChannel: "FSC-A",
      yChannel: "SSC-A",
      overlayGateIds: ["g1"],
      title: "全イベント → P1",
    }),
    emptyTile({
      id: "b",
      sampleId: "s2",
      gateId: "g1",
      xChannel: "SSC-W",
      yChannel: "SSC-H",
      mode: "contour",
      xRange: [0.1, 0.9],
      yRange: [0.2, 0.8],
    }),
    emptyTile({ id: "c", xChannel: "FSC-A", mode: "hist" }),
  ];

  it("往復して同じ値に戻る", () => {
    const doc = tilesToLayout(tiles, 2, "L", "L1");
    expect(doc.cols).toBe(2);
    const back = layoutToTiles(doc);
    expect(back).toEqual(tiles);
  });

  it("backend の LayoutTile と同じキー名で書き出す", () => {
    const s = tileToSpec(tiles[1]);
    expect(s).toMatchObject({
      id: "b",
      kind: "contour2d",
      sample_id: "s2",
      gate_id: "g1",
      x: "SSC-W",
      y: "SSC-H",
      overlay_gate_ids: [],
      x_range: [0.1, 0.9],
      y_range: [0.2, 0.8],
    });
  });

  it("kind は core/workspace.py の LAYOUT_TILE_KINDS に載る値だけを使う", () => {
    const known = new Set([
      "density",
      "density2d",
      "dot2d",
      "contour2d",
      "hist",
      "hist1d",
      "histogram",
    ]);
    for (const t of tiles) expect(known.has(String(tileToSpec(t).kind))).toBe(true);
  });

  it("旧形式（plots[] のみ）も読める", () => {
    const old = {
      id: "L9",
      name: "旧",
      plots: [
        { id: "p1", kind: "density2d", sample_id: "s1", gate_id: null, x: "FSC-A", y: "SSC-A" },
      ],
    };
    const back = layoutToTiles(old as never);
    expect(back).toHaveLength(1);
    expect(back[0].mode).toBe("density");
    expect(back[0].xChannel).toBe("FSC-A");
  });

  it("壊れた値でも落ちない（欠けたキー・不正なレンジ）", () => {
    const t = specToTile({ x_range: [1] as never, y_range: "x" as never });
    expect(t.xRange).toBeNull();
    expect(t.yRange).toBeNull();
    expect(t.id).toBeTruthy();
    expect(layoutToTiles(null)).toEqual([]);
    expect(layoutToTiles({ id: "L", name: "n" } as never)).toEqual([]);
  });

  it("hist のタイルは読み戻しても縦軸を持たない", () => {
    const t = specToTile({ kind: "hist1d", x: "FSC-A", y: "SSC-A" });
    expect(t.mode).toBe("hist");
    expect(t.yChannel).toBeNull();
  });
});

describe("タイルの軸レンジ（固定/自動）", () => {
  it("既定は固定（新規・自動生成のどちらも）", () => {
    expect(emptyTile().xRangeMode).toBe("fixed");
    expect(emptyTile().yRangeMode).toBe("fixed");
    const built = tilesFromGateTree([P1, P2], SAMPLE);
    for (const t of built) {
      expect(t.xRangeMode).toBe("fixed");
      expect(t.yRangeMode).toBe("fixed");
    }
  });

  it("モードもワークスペース JSON に往復する", () => {
    const t = emptyTile({ id: "z", xChannel: "FSC-A", yChannel: "SSC-A", yRangeMode: "auto" });
    const spec = tileToSpec(t);
    expect(spec.x_range_mode).toBe("fixed");
    expect(spec.y_range_mode).toBe("auto");
    expect(specToTile(spec)).toEqual(t);
  });

  it("モードが無い古いワークスペースは固定として開く", () => {
    const t = specToTile({ id: "old", x: "FSC-A", y: "SSC-A", x_range: [0.1, 0.9] });
    expect(t.xRangeMode).toBe("fixed");
    expect(t.yRangeMode).toBe("fixed");
    // ★x_range があっても「自動」ではない。固定値として読む
    expect(t.xRange).toEqual([0.1, 0.9]);
  });

  it("不正な値のモードは固定に寄せる", () => {
    const t = specToTile({ x_range_mode: "nonsense", y_range_mode: 3 } as never);
    expect(t.xRangeMode).toBe("fixed");
    expect(t.yRangeMode).toBe("fixed");
  });

  // ★軸のバー（最大値のつまみ）も、レイアウトのタイルでは setTileRange を通る。
  //   「範囲をいじる操作は必ず fixed になる」の単一ルールがタイル側でも
  //   守られていること（選択していないタイルでも掴めるので効き先が増える）。
  it("軸バーで動かした値を入れると、そのタイルのその軸が fixed になる", () => {
    const tile = emptyTile({ id: "t1", xChannel: "FSC-A", yChannel: "SSC-A" });
    useLayoutStore.setState({ tiles: [{ ...tile, xRangeMode: "auto", yRangeMode: "auto" }] });
    const st = () => useLayoutStore.getState();

    // Y を上へ（最大が大きく）→ その軸だけ fixed
    const yNext = axisRangeAfterDrag({
      spec: { type: "linear", T: 262144 },
      start: [0, 0.5],
      deltaPx: 100,
      lengthPx: 400,
    });
    st().setTileRange("t1", { yRange: yNext });
    expect(st().tiles[0].yRangeMode).toBe("fixed");
    expect(st().tiles[0].yRange).toEqual(yNext);
    expect(st().tiles[0].xRangeMode).toBe("auto"); // 触っていない軸は据え置き

    // X を右へ
    const xNext = axisRangeAfterDrag({
      spec: { type: "linear", T: 262144 },
      start: [0, 0.5],
      deltaPx: 200,
      lengthPx: 400,
    });
    st().setTileRange("t1", { xRange: xNext });
    expect(st().tiles[0].xRangeMode).toBe("fixed");
    expect(st().tiles[0].xRange).toEqual(xNext);
    expect(xNext[1]).toBeGreaterThan(0.5);
    // ★最小は動かない（バーは最大値だけを動かす）
    expect(xNext[0]).toBe(0);
  });
});

describe("自動整列 / 自由配置", () => {
  const reset = () =>
    useLayoutStore.setState({
      tiles: [],
      autoArrange: true,
      selectedId: null,
      past: [],
      future: [],
    });

  it("既定は自動整列 ON、タイルは座標を持たない", () => {
    reset();
    expect(useLayoutStore.getState().autoArrange).toBe(true);
    const t = emptyTile();
    expect([t.freeX, t.freeY, t.freeW, t.freeH]).toEqual([null, null, null, null]);
  });

  it("OFF にすると採寸した位置が入る。ON→OFF で同じ場所に戻る", () => {
    reset();
    const a = emptyTile({ id: "a" });
    const b = emptyTile({ id: "b" });
    useLayoutStore.setState({ tiles: [a, b] });
    const st = useLayoutStore.getState();

    // 1回目の OFF: 見た目のまま焼く
    st.setAutoArrange(false, {
      a: { x: 10, y: 20, w: 340, h: 420 },
      b: { x: 360, y: 20, w: 340, h: 420 },
    });
    expect(useLayoutStore.getState().autoArrange).toBe(false);
    expect(useLayoutStore.getState().tiles[0].freeX).toBe(10);

    // 動かす
    useLayoutStore.getState().setTileFrame("a", { x: 500, y: 300, w: 300, h: 380 });
    expect(useLayoutStore.getState().tiles[0].freeX).toBe(500);

    // ON に戻しても座標は捨てない
    useLayoutStore.getState().setAutoArrange(true);
    expect(useLayoutStore.getState().autoArrange).toBe(true);
    expect(useLayoutStore.getState().tiles[0].freeX).toBe(500);

    // もう一度 OFF: 採寸値では **上書きしない**（元の位置に戻る）
    useLayoutStore.getState().setAutoArrange(false, {
      a: { x: 10, y: 20, w: 340, h: 420 },
      b: { x: 360, y: 20, w: 340, h: 420 },
    });
    expect(useLayoutStore.getState().tiles[0].freeX).toBe(500);
    expect(useLayoutStore.getState().tiles[0].freeY).toBe(300);
  });

  it("最小の大きさより小さくはならない / 負の座標にはならない", () => {
    reset();
    useLayoutStore.setState({ tiles: [emptyTile({ id: "a" })] });
    useLayoutStore.getState().setTileFrame("a", { x: -50, y: -10, w: 10, h: 10 });
    const t = useLayoutStore.getState().tiles[0];
    expect([t.freeX, t.freeY]).toEqual([0, 0]);
    expect(t.freeW).toBe(MIN_TILE_W);
    expect(t.freeH).toBe(MIN_TILE_H);
  });

  it("位置と自動整列はワークスペース JSON に往復する", () => {
    const t = emptyTile({ id: "p", freeX: 12, freeY: 34, freeW: 300, freeH: 380 });
    const spec = tileToSpec(t);
    expect(spec).toMatchObject({ free_x: 12, free_y: 34, free_w: 300, free_h: 380 });
    expect(specToTile(spec)).toEqual(t);

    const doc = tilesToLayout([t], 3, "L", "L1", false);
    expect(layoutAutoArrange(doc)).toBe(false);
    expect(layoutToTiles(doc)[0].freeX).toBe(12);
  });

  it("古いワークスペース（free_* 無し）は自動整列で開く", () => {
    const t = specToTile({ id: "old", x: "FSC-A", y: "SSC-A" });
    expect([t.freeX, t.freeY, t.freeW, t.freeH]).toEqual([null, null, null, null]);
    expect(layoutAutoArrange({ id: "L", name: "n" } as never)).toBe(true);
    expect(layoutAutoArrange(null)).toBe(true);
  });

  it("壊れた座標は「未設定」として読む（Number(null)=0 に化けない）", () => {
    const t = specToTile({ free_x: null, free_y: "", free_w: "x", free_h: true } as never);
    expect([t.freeX, t.freeY, t.freeW, t.freeH]).toEqual([null, null, null, null]);
  });
});

describe("tileTitle", () => {
  it("明示タイトルが最優先、無ければ母集団名", () => {
    expect(tileTitle(emptyTile({ title: "見出し" }), [])).toBe("見出し");
    expect(tileTitle(emptyTile({ gateId: null }), [])).toBe(ROOT_LABEL);
    expect(tileTitle(emptyTile({ gateId: "g1" }), [P1])).toBe("P1");
    expect(tileTitle(emptyTile({ gateId: "zz" }), [P1])).toBe("zz");
  });
});

describe("placeFreeFrames（自由配置で座標を持たないタイルの置き場所）", () => {
  const PLACE = { w: 100, h: 100, gap: 10, cols: 3 };
  const at = (id: string, x: number, y: number, w = 100, h = 100) =>
    emptyTile({ id, freeX: x, freeY: y, freeW: w, freeH: h });
  const bare = (id: string) => emptyTile({ id });
  const hit = (a: TileFrame, b: TileFrame) =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

  it("座標を持つタイルはその位置のまま", () => {
    const f = placeFreeFrames([at("a", 33, 44, 120, 130)], PLACE);
    expect(f.a).toEqual({ x: 33, y: 44, w: 120, h: 130 });
  });

  it("座標が無ければ升目に順に置く（全部が新しいとき）", () => {
    const f = placeFreeFrames([bare("a"), bare("b"), bare("c"), bare("d")], PLACE);
    expect([f.a, f.b, f.c, f.d].map((x) => [x.x, x.y])).toEqual([
      [0, 0],
      [110, 0],
      [220, 0],
      [0, 110],
    ]);
  });

  it("★増えた1枚は既に置いてあるタイルに重ならない（掘り下げの回帰）", () => {
    // 升目の 0 番と 1 番を塞いでおく
    const tiles = [at("a", 0, 0), at("b", 110, 0), bare("new")];
    const f = placeFreeFrames(tiles, PLACE);
    expect(hit(f.new, f.a)).toBe(false);
    expect(hit(f.new, f.b)).toBe(false);
    expect([f.new.x, f.new.y]).toEqual([220, 0]);
  });

  it("動かしたタイルが升目からずれていても重ならない場所を選ぶ", () => {
    // 升目 0,1,2 のどれにもかかる位置へ動かした1枚
    const tiles = [at("moved", 50, 20, 300, 100), bare("new")];
    const f = placeFreeFrames(tiles, PLACE);
    expect(hit(f.new, f.moved)).toBe(false);
  });

  it("空いた升目が無ければ一番下の下に置く（重ねない）", () => {
    const wall = at("wall", 0, 0, 10000, 10000);
    const f = placeFreeFrames([wall, bare("new")], { ...PLACE, cols: 2 });
    expect(hit(f.new, f.wall)).toBe(false);
    expect(f.new.y).toBe(10010);
  });

  it("新しいタイル同士も重ならない", () => {
    const f = placeFreeFrames([at("a", 0, 0), bare("n1"), bare("n2")], PLACE);
    expect(hit(f.n1, f.n2)).toBe(false);
    expect(hit(f.n1, f.a)).toBe(false);
    expect(hit(f.n2, f.a)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ★共有タイルサイズ（列数セレクトの置き換え）
//
//   列数は「指定するもの」から「タイルの大きさと窓幅から決まる結果」になった。
//   ここが壊れると (a) 保存したワークシートの大きさが復元されない
//   (b) 古い保存（cols しか無い）が開けない、が黙って起きる。
// ---------------------------------------------------------------------------
describe("共有タイルサイズ", () => {
  const reset = () =>
    useLayoutStore.setState({
      tiles: [],
      tileSize: DEFAULT_TILE_W,
      autoArrange: true,
      selectedId: null,
      past: [],
      future: [],
    });

  it("下限・上限に収める（壊れた値は既定に落とす）", () => {
    expect(clampTileW(400)).toBe(400);
    expect(clampTileW(10)).toBe(MIN_TILE_W);
    expect(clampTileW(99999)).toBe(MAX_TILE_W);
    expect(clampTileW(340.4)).toBe(340);
    expect(clampTileW(Number.NaN)).toBe(DEFAULT_TILE_W);
    expect(clampTileW(null)).toBe(DEFAULT_TILE_W);
    expect(clampTileW("ひどい値")).toBe(DEFAULT_TILE_W);
  });

  it("setTileSize は丸めて1段だけ積む。同じ値なら何もしない", () => {
    reset();
    useLayoutStore.getState().setTileSize(420);
    expect(useLayoutStore.getState().tileSize).toBe(420);
    expect(useLayoutStore.getState().past).toHaveLength(1);
    // 同じ値 = 履歴を汚さない（ドラッグして元に戻したとき）
    useLayoutStore.getState().setTileSize(420);
    expect(useLayoutStore.getState().past).toHaveLength(1);
    // 上限・下限
    useLayoutStore.getState().setTileSize(100000);
    expect(useLayoutStore.getState().tileSize).toBe(MAX_TILE_W);
    useLayoutStore.getState().setTileSize(1);
    expect(useLayoutStore.getState().tileSize).toBe(MIN_TILE_W);
  });

  it("{record:false} は履歴に積まない（自動復元用）", () => {
    reset();
    useLayoutStore.getState().setTileSize(500, { record: false });
    expect(useLayoutStore.getState().tileSize).toBe(500);
    expect(useLayoutStore.getState().past).toHaveLength(0);
  });

  it("⌘Z で元の大きさに戻り、⇧⌘Z でやり直せる", () => {
    reset();
    useLayoutStore.getState().setTileSize(500);
    useLayoutStore.getState().undo();
    expect(useLayoutStore.getState().tileSize).toBe(DEFAULT_TILE_W);
    useLayoutStore.getState().redo();
    expect(useLayoutStore.getState().tileSize).toBe(500);
  });

  it("自由配置の1枚は上限も掛かる（画面外に出て掴めなくならない）", () => {
    reset();
    const t = emptyTile({ id: "a" });
    useLayoutStore.setState({ tiles: [t] });
    useLayoutStore.getState().setTileFrame("a", { x: 5, y: 6, w: 99999, h: 99999 });
    const got = useLayoutStore.getState().tiles[0];
    expect(got.freeW).toBe(MAX_TILE_W);
    expect(got.freeH).toBe(MAX_TILE_H);
    useLayoutStore.getState().setTileFrame("a", { x: 0, y: 0, w: 1, h: 1 });
    const small = useLayoutStore.getState().tiles[0];
    expect(small.freeW).toBe(MIN_TILE_W);
    expect(small.freeH).toBe(MIN_TILE_H);
  });
});

describe("layoutTileWidth（保存 -> 共有タイル幅）", () => {
  const AVAIL = { width: 1040, gap: 10 };

  it("tile_w があればそれを使う（cols は無視）", () => {
    expect(layoutTileWidth({ id: "L", name: "x", tile_w: 420, cols: 2 }, AVAIL)).toBe(420);
  });

  it("★古い保存（cols しか無い）は列数から幅を逆算する", () => {
    // 1040 = 3列 * 340 + 2 * 10（隙間を差し引いて割る）
    expect(layoutTileWidth({ id: "L", name: "x", cols: 3 }, AVAIL)).toBe(340);
    expect(layoutTileWidth({ id: "L", name: "x", cols: 2 }, AVAIL)).toBe(515);
    // ★割り切れないときは **切り捨てる**（252.5 → 252。253 にすると
    //   4*253 + 3*10 = 1042 > 1040 で 1行に収まらず 3列に化ける）。
    expect(layoutTileWidth({ id: "L", name: "x", cols: 4 }, AVAIL)).toBe(252);
  });

  it("★逆算した幅で、保存されていた列数がそのまま1行に収まる", () => {
    // grid は repeat(auto-fill, <幅>px)。1行に入る枚数は
    //   floor((版面 + gap) / (幅 + gap))。逆算値がこれと一致しないと、
    //   古いワークシートを開いた瞬間に列数が変わる（実測で 3列 → 2列）。
    for (const width of [1040, 1180, 1201, 999, 1366]) {
      const avail = { width, gap: 10 };
      for (const cols of [1, 2, 3, 4]) {
        const w = layoutTileWidth({ id: "L", name: "x", cols }, avail);
        if (w == null || w <= MIN_TILE_W) continue; // 下限に当たった分は対象外
        const fits = Math.floor((avail.width + avail.gap) / (w + avail.gap));
        expect({ width, cols, w, fits }).toEqual({ width, cols, w, fits: cols });
      }
    }
  });

  it("採寸が無い / どちらも無い / 壊れている なら null（＝既定のまま開く）", () => {
    expect(layoutTileWidth({ id: "L", name: "x", cols: 3 })).toBeNull();
    expect(layoutTileWidth({ id: "L", name: "x" }, AVAIL)).toBeNull();
    expect(layoutTileWidth(null, AVAIL)).toBeNull();
    expect(
      layoutTileWidth(
        { id: "L", name: "x", tile_w: "だめ" as unknown as number, cols: 0 },
        AVAIL,
      ),
    ).toBeNull();
  });

  it("大きすぎる cols でも下限に収まる（1列に潰れない）", () => {
    expect(layoutTileWidth({ id: "L", name: "x", cols: 40 }, AVAIL)).toBe(MIN_TILE_W);
  });
});

describe("tilesToLayout は tile_w を載せる（後方互換）", () => {
  it("cols（実測値）と tile_w の両方が入る", () => {
    const doc = tilesToLayout([emptyTile({ id: "a" })], 4, "L", "L1", true, 420);
    expect(doc.cols).toBe(4);
    expect(doc.tile_w).toBe(420);
    expect(doc.auto_arrange).toBe(true);
  });

  it("tileSize を渡さなければ既定が入る（古い呼び出しでも壊れない）", () => {
    const doc = tilesToLayout([emptyTile({ id: "a" })], 3, "L");
    expect(doc.tile_w).toBe(DEFAULT_TILE_W);
  });
});

describe("flowOrder（自由配置 -> 書き出しの並びと列数）", () => {
  const t = (id: string) => emptyTile({ id });
  const F = (x: number, y: number, w = 100, h = 100): TileFrame => ({ x, y, w, h });

  it("読み順（上の行から、行の中は左から）に並べ、列数を数える", () => {
    // 画面上は 2行 x 2列。ストアの並びはわざとバラバラ
    const tiles = [t("d"), t("b"), t("c"), t("a")];
    const frames: Record<string, TileFrame> = {
      a: F(0, 0),
      b: F(120, 0),
      c: F(0, 120),
      d: F(120, 120),
    };
    const got = flowOrder(tiles, frames);
    expect(got.tiles.map((x) => x.id)).toEqual(["a", "b", "c", "d"]);
    expect(got.cols).toBe(2);
  });

  it("行ごとに枚数が違えば「いちばん多い行」が列数", () => {
    const tiles = [t("a"), t("b"), t("c"), t("d")];
    const frames: Record<string, TileFrame> = {
      a: F(0, 0),
      b: F(120, 0),
      c: F(240, 0),
      d: F(0, 120),
    };
    expect(flowOrder(tiles, frames).cols).toBe(3);
  });

  it("背の高い1枚があっても行がひとつに潰れない", () => {
    const tiles = [t("tall"), t("a"), t("b")];
    const frames: Record<string, TileFrame> = {
      tall: F(0, 0, 100, 400),
      a: F(120, 0, 100, 100),
      b: F(120, 200, 100, 100),
    };
    const got = flowOrder(tiles, frames);
    expect(got.cols).toBe(2);
    expect(got.tiles.map((x) => x.id)).toEqual(["tall", "a", "b"]);
  });

  it("枠が分からないタイルは元の並びのまま最後に回す", () => {
    const tiles = [t("x"), t("a")];
    const got = flowOrder(tiles, { a: F(0, 0) });
    expect(got.tiles.map((y) => y.id)).toEqual(["a", "x"]);
  });

  it("枠がひとつも無ければ元の並びのまま（列数は 1..3）", () => {
    const tiles = [t("a"), t("b")];
    const got = flowOrder(tiles, {});
    expect(got.tiles.map((x) => x.id)).toEqual(["a", "b"]);
    expect(got.cols).toBe(2);
    expect(flowOrder([], {}).cols).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// ★自動整列は「自動復元」で履歴を汚さない
//
//   ワークシートの自動復元は setAutoArrange も呼ぶ。ここに {record:false} が
//   無かったせいで、画面を開いただけで「自動整列 ON」の段が統合履歴に積まれ、
//   手動の読込は1回の操作なのに2〜3段になっていた（深さ5がすぐ埋まる）。
// ---------------------------------------------------------------------------
describe("setAutoArrange の記録", () => {
  const st = () => useLayoutStore.getState();
  beforeEach(() => {
    useLayoutStore.setState({
      tiles: [emptyTile({ id: "a" })],
      autoArrange: true,
      past: [],
      future: [],
    });
    useHistoryStore.setState({ past: [], future: [] });
  });

  it("同じ値なら何もしない（履歴も統合ログも増えない）", () => {
    st().setAutoArrange(true);
    expect(st().past).toHaveLength(0);
    expect(useHistoryStore.getState().past).toHaveLength(0);
  });

  it("{record:false} は値だけ変えて履歴に積まない", () => {
    st().setAutoArrange(false, undefined, { record: false });
    expect(st().autoArrange).toBe(false);
    expect(st().past).toHaveLength(0);
    expect(useHistoryStore.getState().past).toHaveLength(0);
  });

  it("{record:false} でも採寸した枠は焼く（自由配置の復元）", () => {
    st().setAutoArrange(false, { a: { x: 10, y: 20, w: 300, h: 380 } }, { record: false });
    expect(st().tiles[0].freeX).toBe(10);
    expect(st().past).toHaveLength(0);
  });

  it("ユーザ操作（既定）は1段だけ積む", () => {
    st().setAutoArrange(false);
    expect(st().past).toHaveLength(1);
    expect(useHistoryStore.getState().past.map((e) => e.label)).toEqual(["自動整列 OFF"]);
  });
});

// ---------------------------------------------------------------------------
// ★サーバへの記憶（POST /api/layout/save）と復元（GET /api/layout/list）
//
//   ここが無いとワークシートは**どこにも保存されない**。ワークスペース JSON の
//   layouts[] は backend/api/workspace.py が **サーバ側の state.layouts** から
//   組むだけなので、押し上げていなければ「ワークスペース保存」は空か古い
//   ワークシートを書き、ブラウザを再読込した時点で並べたものが消える。
//   ★実バックエンド（8777）には触らない。fetch を差し替えて往復を見る。
// ---------------------------------------------------------------------------
describe("サーバへの記憶と復元", () => {
  let store: Layout[] = [];
  let active: string | null = null;
  /** 応答を差し替える（404 = 口が無い / 400 = 参照切れ）。 */
  let fail: { save?: number; list?: number } = {};
  let calls: string[] = [];

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const realFetch = globalThis.fetch;

  beforeEach(() => {
    store = [];
    active = null;
    fail = {};
    calls = [];
    resetLayoutServerState();
    useLayoutStore.setState({
      tiles: [],
      tileSize: DEFAULT_TILE_W,
      autoArrange: true,
      selectedId: null,
      past: [],
      future: [],
    });
    useHistoryStore.setState({ past: [], future: [] });
    useUIStore.setState({ messages: [] });
    (globalThis as { fetch: unknown }).fetch = vi.fn(
      async (input: unknown, init?: { method?: string; body?: string }) => {
        const url = String(input);
        calls.push(`${(init?.method ?? "GET").toUpperCase()} ${url}`);
        if (url.includes("/api/layout/save")) {
          if (fail.save) {
            return jsonResponse(
              { error: { code: "LAYOUT_INVALID", message: "未定義のゲート" } },
              fail.save,
            );
          }
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            layout: Layout;
            activate?: boolean;
          };
          const L = { ...body.layout, id: String(body.layout.id || `L${store.length + 1}`) };
          const i = store.findIndex((x) => x.id === L.id);
          if (i >= 0) store[i] = L;
          else store.push(L);
          if (body.activate !== false) active = L.id;
          return jsonResponse({ layouts: store, saved: L.id, active_layout: active });
        }
        if (url.includes("/api/layout/list")) {
          if (fail.list) return jsonResponse({ detail: "no" }, fail.list);
          return jsonResponse({ layouts: store, active_layout: active });
        }
        return jsonResponse({ detail: `unrouted ${url}` }, 404);
      },
    );
  });

  afterEach(() => {
    (globalThis as { fetch: unknown }).fetch = realFetch;
    useUIStore.getState().clearMessages();   // 掃除タイマーを残さない
  });

  /** 画面を1枚組む（往復で全部戻ってくることを見たいので値を散らす）。 */
  const build = () => {
    const tiles: Tile[] = [
      emptyTile({
        id: "a",
        gateId: null,
        xChannel: "FSC-A",
        yChannel: "SSC-A",
        overlayGateIds: ["g1"],
        title: "全イベント → P1",
        freeX: 12,
        freeY: 34,
        freeW: 300,
        freeH: 380,
      }),
      emptyTile({
        id: "b",
        sampleId: "s2",
        gateId: "g1",
        xChannel: "SSC-W",
        yChannel: "SSC-H",
        mode: "contour",
        xRange: [0.1, 0.9],
        yRange: [0.2, 0.8],
        yRangeMode: "auto",
        freeX: 330,
        freeY: 34,
        freeW: 300,
        freeH: 380,
      }),
      emptyTile({ id: "c", xChannel: "FSC-A", mode: "hist" }),
    ];
    useLayoutStore.setState({ tiles, tileSize: 420, autoArrange: false });
    return tiles;
  };

  it("★往復: 画面のタイル・大きさ・自動整列がそのまま戻る", async () => {
    const tiles = build();
    await pushLayoutToServer("実験002");
    expect(store).toHaveLength(1);
    expect(store[0].name).toBe("実験002");

    // 画面を壊してから復元する（読み直しで元へ戻ることを見る）
    useLayoutStore.setState({ tiles: [], tileSize: DEFAULT_TILE_W, autoArrange: true });
    expect(await pullLayoutFromServer()).toBe(true);

    const back = useLayoutStore.getState();
    expect(back.tiles).toEqual(tiles);       // サンプル・ゲート・軸・レンジ・座標
    expect(back.tileSize).toBe(420);
    expect(back.autoArrange).toBe(false);
  });

  it("push は**呼ばれた時点の**ストアを読む（掴んだスナップショットではない）", async () => {
    build();
    const later = useLayoutStore.getState();
    later.updateTile("a", { title: "あとから変えた" });
    later.setTileSize(500);
    await pushLayoutToServer("L");
    expect(store[0].tiles?.[0].title).toBe("あとから変えた");
    expect(store[0].tile_w).toBe(500);
  });

  it("2回目の保存は同じ id を上書きする（レイアウトが増えない）", async () => {
    build();
    await pushLayoutToServer("L");
    const id = layoutServerRef().id;
    expect(id).toBeTruthy();
    useLayoutStore.getState().addTile({ title: "追加" });
    await pushLayoutToServer("L");
    expect(store).toHaveLength(1);
    expect(store[0].id).toBe(id);
    expect(store[0].tiles).toHaveLength(4);
  });

  it("タイルが無いときは押し上げない（保存済みを空で潰さない）", async () => {
    build();
    await pushLayoutToServer("L");
    useLayoutStore.getState().clear();
    await pushLayoutToServer("L");
    expect(store[0].tiles).toHaveLength(3);  // 空で上書きされていない
  });

  it("口が無いバックエンド（404）でも落ちず、2回目からは叩かない", async () => {
    build();
    fail.save = 404;
    await expect(pushLayoutToServer("L")).resolves.toBeUndefined();
    const n = calls.length;
    await pushLayoutToServer("L");
    expect(calls).toHaveLength(n);           // 諦めたので通信しない
    expect(useUIStore.getState().messages).toHaveLength(0);  // 黙って諦める
  });

  it("400（参照切れ）でも投げない。警告を1件出すだけ", async () => {
    build();
    fail.save = 400;
    await expect(pushLayoutToServer("L")).resolves.toBeUndefined();
    const msgs = useUIStore.getState().messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].kind).toBe("warning");    // ★赤帯にしない（保存自体は成功する）
    expect(msgs[0].detail).toContain("LAYOUT_INVALID");
  });

  it("復元は履歴に積まない（⌘Z で復元前に戻らない）", async () => {
    build();
    await pushLayoutToServer("L");
    useLayoutStore.setState({ tiles: [], past: [], future: [], autoArrange: true });
    useHistoryStore.setState({ past: [], future: [] });
    expect(await pullLayoutFromServer()).toBe(true);
    expect(useLayoutStore.getState().past).toHaveLength(0);
    expect(useHistoryStore.getState().past).toHaveLength(0);
  });

  it("記憶が無ければ false（画面はそのまま）", async () => {
    build();
    expect(await pullLayoutFromServer()).toBe(false);
    expect(useLayoutStore.getState().tiles).toHaveLength(3);
    fail.list = 500;
    expect(await pullLayoutFromServer()).toBe(false);
  });

  it("古い保存（tile_w が無い）は cols から幅を逆算して開く", async () => {
    store = [
      {
        id: "L9",
        name: "旧",
        cols: 3,
        tiles: [{ id: "t1", kind: "density", x: "FSC-A", y: "SSC-A" }],
      } as Layout,
    ];
    active = "L9";
    useLayoutStore.setState({ tileSize: 500 });
    expect(await pullLayoutFromServer({ avail: { width: 1040, gap: 10 } })).toBe(true);
    expect(useLayoutStore.getState().tileSize).toBe(340);
    expect(useLayoutStore.getState().autoArrange).toBe(true);
  });
});
