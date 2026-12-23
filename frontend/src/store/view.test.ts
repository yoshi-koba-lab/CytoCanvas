/** ゲートの中を開く（store/view.ts）。 */
import { beforeEach, describe, expect, it } from "vitest";
import type { Gate } from "../api/types.ts";
import { useDisplayStore } from "./display.ts";
import { useGateStore } from "./gates.ts";
import { useLayoutStore } from "./layout.ts";
import { emptyTile } from "../layout/tiles.ts";
import { openPopulation, useViewStore } from "./view.ts";

const gate = (id: string, parent: string | null, channels: string[]) =>
  ({ id, name: id, type: "rect", parent, channels }) as unknown as Gate;
const tiles = () => useLayoutStore.getState().tiles;
const selected = () => tiles().find((t) => t.id === useLayoutStore.getState().selectedId);

beforeEach(() => {
  useGateStore.setState({ gates: [
    gate("cells", null, ["FSC-A", "SSC-A"]),
    gate("pos", "cells", ["APC-A", "PE-A"]),
    gate("hi", "pos", ["FITC-A"]),
  ] });
  useViewStore.setState({ center: "layout", reveal: null });
  useLayoutStore.getState().replaceTiles([
    emptyTile({ xChannel: "FSC-A", yChannel: "SSC-A", sampleId: "s2", mode: "dot" }),
    emptyTile({ xChannel: "Time", yChannel: "SSC-A" }),
  ]);
  useLayoutStore.getState().select(tiles()[0]!.id);
});

describe("openPopulation", () => {
  it("隣に、中のゲートの軸で開く。サンプルと種類は元のタイルから", () => {
    openPopulation("cells", null);
    expect(tiles()).toHaveLength(3);
    expect(tiles()[1]).toMatchObject({
      gateId: "cells", xChannel: "APC-A", yChannel: "PE-A", sampleId: "s2", mode: "dot",
    });
    expect(selected()).toBe(tiles()[1]);
    expect(useViewStore.getState().reveal).toBe(tiles()[1]!.id);
  });

  it("もう開いてあれば、そこへ移るだけ。種類を選んだときは新しく作る", () => {
    openPopulation("cells", null);
    const made = tiles()[1]!.id;
    useLayoutStore.getState().select(tiles()[0]!.id);
    openPopulation("cells", null);
    expect(tiles()).toHaveLength(3);
    expect(selected()!.id).toBe(made);
    openPopulation("cells", "hist");
    expect(tiles()).toHaveLength(4);
    expect(selected()).toMatchObject({ gateId: "cells", mode: "hist" });
  });

  it("中にゲートが無ければ、元の軸のまま。1軸のゲートなら、もう片方は残す", () => {
    openPopulation("hi", null);
    expect(selected()).toMatchObject({ gateId: "hi", xChannel: "FSC-A", yChannel: "SSC-A" });
    useLayoutStore.getState().select(tiles()[0]!.id);
    openPopulation("pos", null);
    expect(selected()).toMatchObject({ gateId: "pos", xChannel: "FITC-A", yChannel: "SSC-A" });
  });

  it("ヒートマップから、中にゲートの無い集団を開いたら、細胞を描く", () => {
    const heat = tiles()[0]!.id;
    useLayoutStore.getState().updateTile(heat, { mode: "heat" });
    openPopulation("hi", null);
    expect(selected()).toMatchObject({ gateId: "hi", mode: "density", xChannel: "FSC-A" });
    useLayoutStore.getState().select(heat);
    openPopulation("cells", null);
    expect(selected()).toMatchObject({ gateId: "cells", mode: "heat" });
  });

  it("ワークシート以外では、その画面の母集団を切り替える", () => {
    useViewStore.setState({ center: "single" });
    openPopulation("cells", null);
    expect(tiles()).toHaveLength(2);
    expect(useDisplayStore.getState().plot).toMatchObject({ gateId: "cells", xChannel: "APC-A", yChannel: "PE-A" });
  });
});
