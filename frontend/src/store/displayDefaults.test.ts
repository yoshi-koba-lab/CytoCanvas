/**
 * 既定の表示変換（散乱・時間 = リニア、その他 = Log）と、軸の外に出たイベントの数。
 * ★api/client.ts はモックする（このテストは node 環境で fetch を持たない）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const offAxis = vi.fn();

vi.mock("../api/client.ts", () => ({
  default: { transform: { offAxis: (...a: unknown[]) => offAxis(...a) } },
}));

import { offscaleKey, useDisplayStore } from "./display.ts";
import {
  DEFAULT_T,
  defaultDisplayType,
  defaultSpecFor,
  isLinearChannelName,
  withDefaultSpecs,
} from "../lib/scales.ts";
import type { DisplaySpec, OffAxisRequest } from "../api/types.ts";

function reset(): void {
  useDisplayStore.setState({ specs: {}, fixedRanges: {}, offscale: {}, offscaleBusy: {} });
  offAxis.mockReset();
}

beforeEach(reset);

// ---------------------------------------------------------------------------
describe("withDefaultSpecs（足りないチャネルの既定）", () => {
  const samples = [
    { channels: [{ name: "FSC-A", pnr: 262144 }, { name: "APC-A", pnr: 262144 }] },
    { channels: [{ name: "FL1-A", pnr: 4194304 }, { name: "PE-A", pnr: 0 }, { name: "V450-A" }] },
  ];

  it("全サンプルのチャネルに入れる。上端はそのチャネルの $PnR", () => {
    const out = withDefaultSpecs({}, samples);
    expect(Object.keys(out)).toEqual(["FSC-A", "APC-A", "FL1-A", "PE-A", "V450-A"]);
    expect(out["FSC-A"]).toMatchObject({ type: "linear", T: 262144 });
    expect(out["FL1-A"]).toMatchObject({ type: "log", T: 4194304 });
    // $PnR が無い・0 のときは既定の上端
    expect(out["PE-A"].T).toBe(DEFAULT_T);
    expect(out["V450-A"].T).toBe(DEFAULT_T);
  });

  it("★保存されていた設定は上書きしない。元の表も書き換えない", () => {
    const saved: Record<string, DisplaySpec> = {
      "APC-A": { type: "logicle", T: 262144, W: 0.7, M: 4.5, A: 0 },
    };
    const out = withDefaultSpecs(saved, samples);
    expect(out["APC-A"]).toBe(saved["APC-A"]);
    expect(Object.keys(saved)).toEqual(["APC-A"]);
  });

  it("replaceSpecs は前の書類の軸を残さない。壊れた範囲は捨てる", () => {
    useDisplayStore.setState({
      specs: { "旧-A": { type: "log", T: 1, M: 4.5 } as DisplaySpec },
      fixedRanges: { "旧-A": [0, 1] },
    });
    useDisplayStore.getState().replaceSpecs(withDefaultSpecs({}, samples), {
      "APC-A": [0.2, 0.9],
      "PE-A": [0.9, 0.2],
      "FL1-A": [Number.NaN, 1],
    });
    const s = useDisplayStore.getState();
    expect(s.specs["旧-A"]).toBeUndefined();
    expect(s.fixedRanges).toEqual({ "APC-A": [0.2, 0.9] });
  });
});

// ---------------------------------------------------------------------------
describe("既定の表示変換の規則", () => {
  it("FSC / SSC / BSC で始まる名前はリニア（大小文字を問わない）", () => {
    for (const n of [
      "FSC-A", "FSC-W", "FSC-H", "SSC-A", "SSC-W", "SSC-H",
      "BSC-A", "BSC-H", "fsc-a", "ssc-w", "bsc-h", "FSC",
    ]) {
      expect(isLinearChannelName(n), n).toBe(true);
      expect(defaultDisplayType(n), n).toBe("linear");
    }
  });

  it("Time もリニア", () => {
    expect(defaultDisplayType("Time")).toBe("linear");
    expect(defaultDisplayType("TIME")).toBe("linear");
    expect(defaultDisplayType("time")).toBe("linear");
  });

  it("それ以外（蛍光）は Log", () => {
    for (const n of [
      "Alexa 488-A", "APC-A", "PE-A", "V450-A", "V500-C-A",
      "PerCP-Cy5.5-A", "BV786-A", "PE-Cy7-A",
    ]) {
      expect(defaultDisplayType(n), n).toBe("log");
    }
  });

  it("「FSC を含む」だけの名前は Log（前方一致で判定する）", () => {
    // 蛍光色素名に SSC/FSC が**含まれる**ことはあり得るので、部分一致にしない
    expect(defaultDisplayType("PE-FSC-A")).toBe("log");
    expect(defaultDisplayType("my-SSC")).toBe("log");
  });

  it("defaultSpecFor は log なら M=4.5、linear なら T だけ", () => {
    expect(defaultSpecFor("APC-A")).toEqual({ type: "log", T: DEFAULT_T, M: 4.5 });
    expect(defaultSpecFor("FSC-A")).toEqual({ type: "linear", T: DEFAULT_T });
    // T はチャネルの $PnR を渡せる
    expect(defaultSpecFor("APC-A", undefined, 1024)).toEqual({
      type: "log", T: 1024, M: 4.5,
    });
  });

  it("S8 / A8 の透過光・画像の有無・形の特徴量はリニア、強度の特徴量は Log", () => {
    for (const n of [
      "LightLoss (Imaging)-A", "LightLoss (Violet)-H", "WaveformPresent",
      "Eccentricity (SSC (Imaging))", "Size (FSC)", "Radial Moment (LightLoss)",
      "Long Axis Moment (FSC)", "Center of Mass (X) (SSC (Imaging))", "Delta CoM (FSC/eGFP)",
      "Diffusivity (FSC)", "Correlation (eGFP/mCherry)",
    ]) {
      expect(defaultDisplayType(n), n).toBe("linear");
    }
    for (const n of ["Max Intensity (FSC)", "Total Intensity (SSC (Imaging))", "Sizeable-A"]) {
      expect(defaultDisplayType(n), n).toBe("log");
    }
  });

  it("第2引数（is_fluor）は結果を変えない（名前だけで決まる）", () => {
    expect(defaultSpecFor("FSC-A", true)).toEqual(defaultSpecFor("FSC-A", false));
    expect(defaultSpecFor("APC-A", false)).toEqual(defaultSpecFor("APC-A", true));
  });
});

// ---------------------------------------------------------------------------
describe("軸の外のイベントを数える（measureOffscale）", () => {
  const LOG: DisplaySpec = { type: "log", T: DEFAULT_T, M: 4.5 };
  const st = () => useDisplayStore.getState();
  const infoOf = (ch: string, spec: DisplaySpec = LOG) => st().offscale[offscaleKey("S1", null, ch, spec)];
  const answer = (off: [number, number]) => async (req: OffAxisRequest) => ({
    n: 10000,
    off: Object.fromEntries(Object.keys(req.displays).map((ch) => [ch, off])),
  });

  beforeEach(() => {
    useDisplayStore.setState({ specs: { "APC-A": LOG, "PE-A": LOG } });
    offAxis.mockImplementation(answer([1620, 3]));
  });

  it("いまの軸で、まとめて1回で数える", async () => {
    await st().measureOffscale("S1", null, ["APC-A", "PE-A"]);
    expect(offAxis).toHaveBeenCalledTimes(1);
    expect(offAxis.mock.calls[0][0]).toMatchObject({
      sample_id: "S1",
      displays: { "APC-A": LOG, "PE-A": LOG },
    });
    expect(infoOf("APC-A")).toEqual({ n: 10000, below: 1620, above: 3 });
    expect(infoOf("PE-A")).toEqual({ n: 10000, below: 1620, above: 3 });
  });

  it("数えたものは数え直さない。同時に2回呼ばれても1回しか頼まない", async () => {
    await Promise.all([
      st().measureOffscale("S1", null, ["APC-A"]),
      st().measureOffscale("S1", null, ["APC-A"]),
    ]);
    await st().measureOffscale("S1", null, ["APC-A"]);
    expect(offAxis).toHaveBeenCalledTimes(1);
    await st().measureOffscale("S1", null, ["APC-A", "PE-A"]);
    expect(Object.keys(offAxis.mock.calls[1][0].displays)).toEqual(["PE-A"]);
  });

  it("列が多いときは分けて頼む（描画の要求を待たせない）", async () => {
    const many = Array.from({ length: 30 }, (_, i) => `UV${i}-A`);
    await st().measureOffscale("S1", null, many);
    expect(offAxis.mock.calls.length).toBeGreaterThan(1);
    expect(offAxis.mock.calls.flatMap((c) => Object.keys(c[0].displays))).toEqual(many);
  });

  it("軸を変えたら数え直す", async () => {
    await st().measureOffscale("S1", null, ["APC-A"]);
    const wide: DisplaySpec = { type: "logicle", T: DEFAULT_T, W: 0.42, M: 4.5, A: 0 };
    st().setSpec("APC-A", wide);
    offAxis.mockImplementation(answer([25, 0]));
    await st().measureOffscale("S1", null, ["APC-A"]);
    expect(infoOf("APC-A", wide)).toEqual({ n: 10000, below: 25, above: 0 });
  });

  it("失敗しても、数えている印を残さない", async () => {
    offAxis.mockRejectedValue(new Error("network"));
    await st().measureOffscale("S1", null, ["APC-A"]);
    expect(st().offscale).toEqual({});
    expect(st().offscaleBusy).toEqual({});
  });

  it("サンプル・補正・軸のどれが違っても別に数える", () => {
    const a = offscaleKey("S1", null, "APC-A", LOG);
    expect(a).not.toBe(offscaleKey("S2", null, "APC-A", LOG));
    expect(a).not.toBe(offscaleKey("S1", "abc123", "APC-A", LOG));
    expect(a).not.toBe(offscaleKey("S1", null, "APC-A", { ...LOG, M: 4 }));
    expect(a).toBe(offscaleKey("S1", null, "APC-A", { ...LOG }));
  });
});
