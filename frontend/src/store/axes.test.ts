/** 軸の変換を変えたとき、指定してあった範囲がデータの値で保たれること。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fit = vi.fn();
vi.mock("../api/client.ts", () => ({
  default: { transform: { fit: (...a: unknown[]) => fit(...a) } },
}));

import type { DisplaySpec, SampleMeta } from "../api/types.ts";
import { convertRange, fitAxis, resetAxes, setAxisSpec, setAxisType } from "./axes.ts";
import { useDisplayStore } from "./display.ts";
import { displayRangeToData, fallbackDisplayRange } from "../lib/ranges.ts";
import { useLayoutStore } from "./layout.ts";
import { useSessionStore } from "./session.ts";

const LOG: DisplaySpec = { type: "log", T: 262144, M: 4.5 };
const BI: DisplaySpec = { type: "logicle", T: 262144, W: 0.5, M: 4.5, A: 0 };
const LIN: DisplaySpec = { type: "linear", T: 262144 };

const sample = (id: string, cytometer: string, axis: object) =>
  ({
    sample_id: id, cytometer, n_events: 1,
    channels: [{ name: "APC-A", pnr: 262144, axis }, { name: "FSC-A", pnr: 262144, axis: LIN }],
  }) as unknown as SampleMeta;

const display = () => useDisplayStore.getState();
const tile = (id: string) => useLayoutStore.getState().tiles.find((t) => t.id === id)!;
const near = (a: readonly number[], b: readonly number[]) =>
  a.forEach((v, i) => expect(v / b[i]!).toBeCloseTo(1, 3));

beforeEach(() => {
  fit.mockReset();
  useSessionStore.setState({ samples: [sample("a", "", LOG)], activeSampleId: "a" });
  useDisplayStore.setState({ specs: { "APC-A": LOG, "FSC-A": LIN }, ownSpecs: {}, fixedRanges: {} });
  useLayoutStore.setState({ tiles: [], past: [], future: [] });
});
afterEach(() => useSessionStore.setState({ samples: [], activeSampleId: null }));

describe("範囲の置き直し", () => {
  it("途中まで狭めた範囲は、データの値が変わらない", () => {
    const zoom: [number, number] = [0.3, 0.8];
    const got = convertRange(LOG, BI, zoom)!;
    near(displayRangeToData(BI, got), displayRangeToData(LOG, zoom));
    expect(got[0]).not.toBeCloseTo(0.3, 2);
  });

  it("端まで広げてある側は、新しい軸の端になる（biexponential で負の側が見える）", () => {
    const [lo] = fallbackDisplayRange(LOG);
    const got = convertRange(LOG, BI, [lo, 0.8])!;
    expect(got[0]).toBe(fallbackDisplayRange(BI)[0]);
    near([displayRangeToData(BI, got)[1]], [displayRangeToData(LOG, [lo, 0.8])[1]]);
    expect(convertRange(LOG, LIN, fallbackDisplayRange(LOG))).toEqual(fallbackDisplayRange(LIN));
  });

  it("新しい軸では潰れる範囲は、指定をやめる", () => {
    expect(convertRange(LIN, LOG, [-0.5, -0.2])).toBeNull();
  });
});

describe("変換を変える", () => {
  it("タイルの範囲も、「戻す」で戻る配置の範囲も置き直す。ほかの列は触らない", () => {
    const st = useLayoutStore.getState();
    const id = st.addTile({ xChannel: "APC-A", yChannel: "FSC-A", xRange: [0.3, 0.8], yRange: [0.1, 0.9] });
    st.addTile({ xChannel: "FSC-A", yChannel: "APC-A", yRange: [0.3, 0.8] });
    const want = displayRangeToData(LOG, [0.3, 0.8]);
    setAxisSpec("APC-A", BI, "a");
    near(displayRangeToData(BI, tile(id).xRange!), want);
    expect(tile(id).yRange).toEqual([0.1, 0.9]);
    near(displayRangeToData(BI, useLayoutStore.getState().tiles[1]!.yRange!), want);
    useLayoutStore.getState().undo(); // 2枚目を足す前
    near(displayRangeToData(BI, tile(id).xRange!), want);
  });

  it("単一プロットの範囲も置き直す", () => {
    useDisplayStore.setState({ fixedRanges: { "APC-A": [0.3, 0.8] } });
    setAxisSpec("APC-A", BI, "a");
    near(displayRangeToData(BI, display().fixedRanges["APC-A"]!), displayRangeToData(LOG, [0.3, 0.8]));
  });

  it("別の装置のサンプルを描いているタイルは変わらない", () => {
    const other = { type: "log", T: 1e7, M: 6 };
    useSessionStore.setState({ samples: [sample("a", "X", LOG), sample("b", "Y", other)], activeSampleId: "a" });
    const st = useLayoutStore.getState();
    const mine = st.addTile({ sampleId: "a", xChannel: "APC-A", xRange: [0.3, 0.8] });
    const theirs = st.addTile({ sampleId: "b", xChannel: "APC-A", xRange: [0.3, 0.8] });
    setAxisSpec("APC-A", BI, "a");
    expect(tile(mine).xRange![0]).not.toBeCloseTo(0.3, 2);
    expect(tile(theirs).xRange).toEqual([0.3, 0.8]);
    expect(display().specFor("APC-A", "b")).toMatchObject(other);

    // 既定に戻すのも、その装置の分だけ
    setAxisSpec("APC-A", { ...BI, T: 1e7 }, "b");
    resetAxes(["APC-A"], "a");
    expect(display().specFor("APC-A", "a")).toMatchObject(LOG);
    expect(display().specFor("APC-A", "b")).toMatchObject({ type: "logicle", T: 1e7 });
    resetAxes();
    expect(display().specFor("APC-A", "b")).toMatchObject(other);
  });
});

describe("種類を変える", () => {
  it("biexponential の 0 付近の幅はデータから決める。上限と桁数はいまの軸のまま", async () => {
    fit.mockResolvedValue({ "APC-A": { ...BI, W: 0.83 } });
    await setAxisType("APC-A", "logicle", "a", "k");
    expect(fit.mock.calls[0][0]).toMatchObject({
      channels: ["APC-A"], sample_ids: ["a"], type: "logicle", T: 262144, M: 4.5, comp_key: "k",
    });
    expect(display().specs["APC-A"]).toEqual({ ...BI, W: 0.83 });
  });

  it("サーバが答えなくても、種類は変わる", async () => {
    fit.mockRejectedValue(new Error("network"));
    await setAxisType("APC-A", "logicle", "a", null);
    expect(display().specs["APC-A"]).toMatchObject({ type: "logicle", T: 262144, W: 0.5 });
  });

  it("待っている間に別の種類へ変えたら、後から選んだ方が残る", async () => {
    let answer: (v: unknown) => void = () => {};
    fit.mockReturnValue(new Promise((ok) => (answer = ok)));
    const slow = setAxisType("APC-A", "logicle", "a", null);
    await setAxisType("APC-A", "linear", "a", null);
    answer({ "APC-A": BI });
    await slow;
    expect(display().specs["APC-A"]).toMatchObject({ type: "linear" });
  });

  it("既定の種類に戻すと、既定の軸そのものになる", async () => {
    setAxisSpec("APC-A", BI, "a");
    await setAxisType("APC-A", "log", "a", null);
    expect(display().specs["APC-A"]).toEqual(LOG);
    expect(fit).not.toHaveBeenCalled();
  });
});

describe("軸の外に出たイベントに合わせる", () => {
  it("上端が伸びるときだけ変える。狭めてあった範囲はデータの値のまま", async () => {
    const id = useLayoutStore.getState().addTile({ xChannel: "APC-A", xRange: [0.3, 0.8] });
    fit.mockResolvedValue({ "APC-A": { type: "log", T: 1e6, M: 5.5 } });
    await fitAxis("APC-A", "a", "g1", null);
    expect(fit.mock.calls[0][0]).toMatchObject({ gate_id: "g1", sample_ids: ["a"] });
    const now = display().specs["APC-A"]!;
    expect(now).toMatchObject({ T: 1e6 });
    near(displayRangeToData(now, tile(id).xRange!), displayRangeToData(LOG, [0.3, 0.8]));

    fit.mockResolvedValue({ "APC-A": { type: "log", T: 1000, M: 4.5 } });
    await fitAxis("APC-A", "a", null, null);
    expect(display().specs["APC-A"]).toBe(now);
  });
});
