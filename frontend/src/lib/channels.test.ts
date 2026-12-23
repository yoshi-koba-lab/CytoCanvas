import { describe, expect, it } from "vitest";
import type { ChannelMeta, SampleMeta } from "../api/types.ts";
import { baseSpecOf, useDisplayStore } from "../store/display.ts";
import { resolveDisplayRange } from "./ranges.ts";
import { specOfType, withDefaultSpecs } from "./scales.ts";
import { useSessionStore } from "../store/session.ts";
import { channelSections, isTimeChannel, plotAxesOf, poolAxes } from "./channels.ts";

type Axis = { type: "linear" | "log"; T: number; M?: number };
const sample = (axes: Record<string, Axis>, extra: Record<string, unknown> = {}): SampleMeta =>
  ({ channels: Object.entries(axes).map(([name, axis]) => ({ name, axis, pnr: axis.T })), ...extra }) as unknown as SampleMeta;

describe("既定の軸", () => {
  it("全サンプルが収まる1つの軸にまとめる（backend/core/axes.py の pool と同じ）", () => {
    const out = poolAxes([
      sample({ "FL1-A": { type: "log", T: 1e5, M: 4.5 }, TIME: { type: "linear", T: 45 } }),
      sample({ "FL1-A": { type: "log", T: 1e6, M: 4.5 }, TIME: { type: "linear", T: 300 } }),
    ]);
    expect(out).toEqual({ "FL1-A": { type: "log", T: 1e6, M: 5.5 }, TIME: { type: "linear", T: 300 } });
  });

  it("後から足したサンプルも収まるように、既定のままの軸だけを広げる", () => {
    const a = sample({ "FL1-A": { type: "log", T: 1e5, M: 4.5 }, "FL2-A": { type: "log", T: 1e5, M: 4.5 } });
    const b = sample({ "FL1-A": { type: "log", T: 1e6, M: 4.5 }, "FL2-A": { type: "log", T: 1e6, M: 4.5 } });
    const first = withDefaultSpecs({}, [a]);
    const mine = { ...first, "FL2-A": { type: "linear" as const, T: 1e5 } }; // 使う人が変えた
    const next = withDefaultSpecs(mine, [b], [a]);
    expect(next["FL1-A"]).toEqual({ type: "log", T: 1e6, M: 5.5 });
    expect(next["FL2-A"]).toBe(mine["FL2-A"]);
  });

  it("対数・biexponential に切り替えても、その装置の桁数を保つ", () => {
    const base = { type: "log" as const, T: 4294967296, M: 6 };
    expect(specOfType("logicle", { type: "linear", T: base.T }, base)).toMatchObject({ T: base.T, M: 6 });
    expect(specOfType("log", null, null)).toMatchObject({ M: 4.5 });
  });

  it("時間の軸はサンプルごとに測る。決めた範囲があればそれを使う", () => {
    const spec = { type: "linear" as const, T: 300 };
    expect(isTimeChannel("Time") && isTimeChannel("TIME2") && isTimeChannel("HDR-T")).toBe(true);
    expect(isTimeChannel("Timeless-A")).toBe(false);
    expect(resolveDisplayRange("fixed", "Time", spec, {})).toBeNull();
    expect(resolveDisplayRange("fixed", "Time", spec, { Time: [0, 0.5] })).toEqual([0, 0.5]);
    expect(resolveDisplayRange("fixed", "FSC-A", spec, {})).toEqual([-0.02, 1.02]);
  });
});

describe("装置の違うサンプルを一緒に開いたとき", () => {
  const LOW: Axis = { type: "linear", T: 262144 };
  const HIGH: Axis = { type: "linear", T: 8e6 };
  const FL: Axis = { type: "log", T: 1e6, M: 4.5 };
  const make = (id: string, cytometer: string, fsc: Axis) =>
    sample({ "FSC-A": fsc, "FL1-A": FL }, { sample_id: id, cytometer });
  const [a, b, c] = [make("a", "甲", LOW), make("b", "甲", LOW), make("c", "乙", HIGH)];
  const store = () => useDisplayStore.getState();
  const spec = (id: string, ch = "FSC-A") => store().specFor(ch, id);

  const open = (...groups: SampleMeta[][]) => {
    store().replaceSpecs({}, {});
    useSessionStore.setState({ samples: [] });
    for (const g of groups) {
      const before = useSessionStore.getState().samples;
      store().addSampleAxes(g, before);
      useSessionStore.setState({ samples: [...before, ...g] });
    }
  };

  it("既定の軸は装置ごと（大きい方に引きずられて潰れない）", () => {
    open([a, b], [c]);
    expect(spec("a")).toEqual(LOW);
    expect(spec("b")).toEqual(LOW);
    expect(spec("c")).toEqual(HIGH);
    expect(baseSpecOf("FSC-A", "a")).toEqual(LOW);
  });

  it("変えた軸は同じ装置のサンプルにだけ効く。軸が同じ列なら全部に効く", () => {
    open([a, b, c]);
    const log = { type: "log" as const, T: 262144, M: 4.5 };
    store().setSpec("FSC-A", log, "a");
    expect(spec("b")).toEqual(log);
    expect(spec("c")).toEqual(HIGH);
    const biex = { type: "logicle" as const, T: 1e6, W: 0.5, M: 4.5, A: 0 };
    store().setSpec("FL1-A", biex, "a");
    expect(spec("c", "FL1-A")).toEqual(biex);
  });

  it("別の装置のサンプルを後から足しても、変えてあった軸は元の装置に残る", () => {
    open([a, b]);
    const mine = { type: "linear" as const, T: 1e5 };
    store().setSpec("FSC-A", mine, "a");
    const before = useSessionStore.getState().samples;
    store().addSampleAxes([c], before);
    useSessionStore.setState({ samples: [...before, c] });
    expect(spec("a")).toEqual(mine);
    expect(spec("c")).toEqual(HIGH);
  });

  it("1つの装置だけだったときの既定が保存されていても、装置ごとの既定で描く", () => {
    useSessionStore.setState({ samples: [a, b, c] });
    store().replaceSpecs({ "FSC-A": { type: "linear", T: 262144 } }, {});
    expect(spec("a")).toEqual(LOW);
    expect(spec("c")).toEqual(HIGH);
  });
});

describe("列のまとまり", () => {
  const ch = (name: string, role: string, extra: Record<string, unknown> = {}) =>
    ({ name, role, ...extra }) as unknown as ChannelMeta;

  it("よく使う列を先に、検出器ごとの細かい列は畳んで後ろに", () => {
    const got = channelSections([
      ch("Time", "time"),
      ch("FSC-A", "fsc", { main: true }),
      ch("FSC-W", "fsc", { main: false, feature: "width" }),
      ch("FSC-T", "fsc", { main: false, feature: "peak_time" }),
      ch("PE-A", "fluor", { main: true }),
      ch("PE-H", "fluor", { main: false, feature: "height" }),
      ch("UV1 (375)-A", "detector"),
      ch("Size (FSC)", "image"),
      ch("Sorted", "other"),
    ]);
    expect(got.map((s) => [s.key, s.channels.map((c) => c.name).join(), s.folded])).toEqual([
      ["scatter", "FSC-A,FSC-W", false],
      ["fluor", "PE-A", false],
      ["image", "Size (FSC)", false],
      ["time", "Time", false],
      ["more", "FSC-T,PE-H", true],
      ["detector", "UV1 (375)-A", true],
      ["other", "Sorted", true],
    ]);
    const many = Array.from({ length: 20 }, (_, i) => ch(`f${i}`, "image"));
    expect(channelSections(many)[0]!.folded).toBe(true);
  });

  it("役割の書かれていない古い応答でも、旗から決める", () => {
    const got = channelSections([
      { name: "FSC-A", is_scatter: true },
      { name: "PE-A", is_fluor: true },
      { name: "Time", is_time: true },
    ] as unknown as ChannelMeta[]);
    expect(got.map((s) => s.key)).toEqual(["scatter", "fluor", "time"]);
  });
});

describe("最初に出す列", () => {
  it("散乱の2軸はサーバの答えを使い、無ければ先頭の2列", () => {
    const s = sample({ TIME: { type: "linear", T: 1 }, "FSC-Height": { type: "linear", T: 1 }, "SSC-Height": { type: "linear", T: 1 } });
    expect(plotAxesOf({ ...s, plot_axes: ["FSC-Height", "SSC-Height"] })).toEqual(["FSC-Height", "SSC-Height"]);
    expect(plotAxesOf(s)).toEqual(["TIME", "FSC-Height"]);
    expect(plotAxesOf(null)).toEqual([null, null]);
  });
});
