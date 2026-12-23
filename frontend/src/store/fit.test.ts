/** 細胞周期・分裂回数の図を開くことと、統計の表に加えること（store/fit.ts）。 */
import { beforeEach, describe, expect, it } from "vitest";
import type { SampleMeta } from "../api/types.ts";
import { useDisplayStore } from "./display.ts";
import { fitToTable, openFit } from "./fit.ts";
import { useGateStore } from "./gates.ts";
import { useLayoutStore } from "./layout.ts";
import { emptyTile } from "../layout/tiles.ts";
import { useSessionStore } from "./session.ts";
import { EMPTY_STATS, useStatsTable } from "./statsTable.ts";
import { useViewStore } from "./view.ts";

const fluor = (name: string) => ({ name, is_fluor: true, axis: { type: "log", T: 262144, M: 4.5 } });
const sample = {
  sample_id: "s1", tube_name: "Mix", cytometer: "X",
  channels: [{ name: "FSC-A", axis: { type: "linear", T: 262144 } }, fluor("PE-A"), fluor("PI-A"), fluor("CFSE-A")],
} as unknown as SampleMeta;
const tiles = () => useLayoutStore.getState().tiles;
const typeOf = (channel: string) => useDisplayStore.getState().specFor(channel, "s1").type;

beforeEach(() => {
  useSessionStore.setState({ samples: [sample], activeSampleId: "s1" });
  useDisplayStore.setState({ specs: {}, ownSpecs: {}, fixedRanges: {} });
  useGateStore.setState({ gates: [] });
  useViewStore.setState({ center: "layout" });
  useStatsTable.setState({ ...EMPTY_STATS });
  useLayoutStore.getState().replaceTiles([emptyTile({ xChannel: "PE-A", yChannel: "FSC-A" })]);
  useLayoutStore.getState().select(tiles()[0]!.id);
});

describe("openFit", () => {
  it("隣に、色素のチャネルのヒストグラムを開く。DNA 量は線形の軸にする", () => {
    openFit("cycle", "g", "s1");
    expect(tiles()[1]).toMatchObject({
      gateId: "g", xChannel: "PI-A", mode: "hist", sampleId: null, extras: { fit: { kind: "cycle", at: null, like: null } },
    });
    expect([typeOf("PI-A"), typeOf("PE-A")]).toEqual(["linear", "log"]);
    openFit("cfse", "g", "s1");
    expect(tiles().find((t) => t.extras.fit?.kind === "cfse")).toMatchObject({ xChannel: "CFSE-A" });
    expect(typeOf("CFSE-A")).toBe("log");
  });

  it("軸を自分で決めてあれば、変えない", () => {
    useDisplayStore.setState({ specs: { "PI-A": { type: "logicle", T: 262144, W: 0.7, M: 4.5, A: 0 } } });
    openFit("cycle", null, "s1");
    expect(typeOf("PI-A")).toBe("logicle");
  });

  it("名前で分からなければ、いまの横軸。単一プロットでは、その図を切り替える", () => {
    const plain = { ...sample, channels: sample.channels.filter((c) => !/PI|CFSE/.test(c.name)) };
    useSessionStore.setState({ samples: [plain] });
    useViewStore.setState({ center: "single" });
    openFit("cfse", "g", "s1");
    expect(tiles()).toHaveLength(1);
    expect(useDisplayStore.getState().plot).toMatchObject({ gateId: "g", xChannel: "PE-A", mode: "hist", extras: { fit: { kind: "cfse" } } });
  });
});

describe("位置と軸", () => {
  it("手で決めた位置は、横軸のチャネルを替えたら忘れる（縦軸や、同じチャネルなら残す）", () => {
    openFit("cycle", null, "s1");
    const { id, extras } = tiles()[1]!;
    const put = useLayoutStore.getState().updateTile;
    const at = () => tiles()[1]!.extras.fit!.at;
    put(id, { extras: { ...extras, fit: { kind: "cycle", at: 500, like: null } } });
    put(id, { yChannel: "PE-A" });
    put(id, { xChannel: "PI-A" });
    expect(at()).toBe(500);
    put(id, { xChannel: "PE-A" });
    expect(at()).toBeNull();
  });
});

describe("fitToTable", () => {
  it("おもな値を列に足す。もう一度押しても増えない", () => {
    const t = emptyTile({ xChannel: "PI-A", mode: "hist" });
    t.extras = { ...t.extras, fit: { kind: "cycle", at: null, like: "s1" } };
    const list = () => useStatsTable.getState().columns!;
    fitToTable(t);
    expect(list().map((c) => c.stat)).toEqual(["n", "cycle.g1", "cycle.s", "cycle.g2m"]);
    expect(list()[1]).toMatchObject({ gateId: null, channel: "PI-A", ref: { at: null, like: "s1" } });
    fitToTable(t);
    expect(list()).toHaveLength(4);
  });
});
