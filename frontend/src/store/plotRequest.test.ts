import { describe, expect, it } from "vitest";
import type { Gate, GridRequest, SampleMeta } from "../api/types.ts";
import { fallbackDisplayRange } from "../lib/ranges.ts";
import { emptyTile } from "../layout/tiles.ts";
import { NO_EXTRAS, toggleLayer } from "../lib/extras.ts";
import type { FitModel } from "../lib/fit.ts";
import {
  ALL_SAMPLES, axisSetup, drawnOf, gridDetail, overlayOf, planPlot, tileProblem, tileRequest,
} from "./plotRequest.ts";
import type { PlotEnv } from "./plotRequest.ts";

const env: PlotEnv = {
  // 装置によって軸の種類が違う場合: s2 だけ log
  specOf: (_channel, sample) => (sample === "s2" ? { type: "log", T: 1000, M: 3 } : { type: "linear", T: 1000 }),
  fixedRanges: { "PE-A": [0.1, 0.9] },
  histBins: 200,
  compKey: "m1",
  style: "standard",
};
const tile = emptyTile({ xChannel: "FSC-A", yChannel: "PE-A", gateId: "g1" });

describe("tileRequest", () => {
  it("サンプルごとの軸・共通の範囲・母集団・補正を載せる", () => {
    const r = tileRequest(tile, "s2", env);
    expect(r).toMatchObject({
      kind: "grid",
      req: {
        sample_id: "s2",
        gate_id: "g1",
        comp_key: "m1",
        x: { channel: "FSC-A", display: { type: "log" }, range_space: "display" },
        y: { channel: "PE-A", range: [0.1, 0.9] },
        rank: true,
      },
    });
  });

  it("自動のときは範囲を決めない（サーバがデータから決める）", () => {
    const r = tileRequest({ ...tile, yRangeMode: "auto" }, "s1", env);
    expect(r?.kind === "grid" && r.req.y.range).toBeNull();
  });

  it("ヒストグラムは縦の軸が要らない", () => {
    expect(tileRequest({ ...tile, mode: "hist", yChannel: null }, "s1", env)).toMatchObject({
      kind: "hist",
      req: { channel: "FSC-A", bins: 200 },
    });
  });

  it("軸やサンプルが決まっていなければ頼まない", () => {
    expect(tileRequest({ ...tile, yChannel: null }, "s1", env)).toBeNull();
    expect(tileRequest({ ...tile, xChannel: null, mode: "hist" }, "s1", env)).toBeNull();
    expect(tileRequest(tile, null, env)).toBeNull();
  });
});

describe("当てはめ", () => {
  const samples = ["s1", "s2"].map((id) =>
    ({ sample_id: id, tube_name: id, channels: [{ name: "FSC-A" }] })) as unknown as SampleMeta[];
  const g = (hi: number) => ({ id: "g1", name: "g1", type: "range", parent: null, channels: ["FSC-A"], lo: 0, hi }) as unknown as Gate;
  const gatesOf = (own: number) => (sid: string | null) => new Map([["g1", g(sid === "s2" ? own : 1)]]);
  const hist = (fit: FitModel | null) => ({ ...tile, mode: "hist" as const, extras: { ...NO_EXTRAS, fit } });
  const like: FitModel = { kind: "cycle", at: null, like: "s2" };
  const plan = (fit: FitModel | null, own = 1) => planPlot(hist(fit), "s1", env, samples, gatesOf(own), false);

  it("ヒストグラムのときだけ頼む。決めた位置があれば、サンプルは使わない", () => {
    expect(plan(like).job!.base).toMatchObject({ kind: "hist", req: { model: { kind: "cycle", like: "s2" } } });
    expect(plan({ ...like, at: 500 }).job!.base.req).toHaveProperty("model", { kind: "cycle", at: 500 });
    expect(overlayOf({ ...hist(like), mode: "density" }, "s1", env, samples, gatesOf(1)).fit).toBeNull();
    expect(plan(null).job!.base.req).not.toHaveProperty("model");
  });

  it("位置を決めるサンプルのゲートの形が変わったら、取り直す", () => {
    expect(plan(like, 2).key).not.toBe(plan(like, 1).key);
    const auto = { ...like, like: null };
    expect(plan(auto, 2).key).toBe(plan(auto, 1).key);
  });
});

describe("gridDetail", () => {
  it("色が要るのは密度図だけ", () => {
    expect((["density", "dot", "contour"] as const).map((m) => gridDetail(m, false).rank)).toEqual([true, false, false]);
  });

  it("大きく映すときは倍細かく、ぼかしの幅（軸に対する割合）は同じ", () => {
    const [a, b] = [gridDetail("density", false), gridDetail("density", true)];
    expect(b.bins).toBe(2 * a.bins);
    expect(b.sigma! / b.bins).toBeCloseTo(a.sigma! / a.bins, 12);
  });
});

describe("tileProblem", () => {
  const sample = { sample_id: "s1", channels: [{ name: "FSC-A" }, { name: "PE-A" }] } as SampleMeta;
  const gates = new Map([["g1", { id: "g1" } as Gate]]);

  it("描けるなら null、描けないなら理由", () => {
    expect(tileProblem(tile, sample, gates)).toBeNull();
    expect(tileProblem(tile, null, gates)).toMatch("閉じています");
    expect(tileProblem(tile, sample, new Map())).toMatch("ゲートは削除");
    expect(tileProblem({ ...tile, yChannel: "APC-A" }, sample, gates)).toMatch("APC-A はありません");
  });

  it("上のゲートか、演算の相手が当てられないときも、その理由", () => {
    const g = (id: string, more: Partial<Gate>) => [id, { id, name: id, type: "range", ...more } as Gate] as const;
    const map = new Map([
      g("top", { channels: ["APC-A"] }), g("g1", { parent: "top", channels: ["FSC-A"] }),
      g("other", { applies_to: ["s9"] }), g("not", { type: "boolean", operands: ["!other"] }),
    ]);
    expect(tileProblem(tile, sample, map)).toBe("「top」の軸（APC-A）がありません");
    expect(tileProblem({ ...tile, gateId: "not" }, sample, map)).toBe("「other」は、このサンプルには使いません");
  });

  it("ヒストグラムで使わない縦の軸は、無くてもよい", () => {
    expect(tileProblem({ ...tile, mode: "hist", yChannel: "APC-A" }, sample, gates)).toBeNull();
  });
});

describe("axisSetup", () => {
  it("タイルの範囲 → チャネルで共通の範囲 → 全範囲、の順に使う", () => {
    expect(axisSetup({ ...tile, yRange: [0.3, 0.6] }, "y", "s1", env).range).toEqual([0.3, 0.6]);
    expect(axisSetup(tile, "y", "s1", env).range).toEqual([0.1, 0.9]);
    expect(axisSetup(tile, "x", "s1", env).range).toEqual(fallbackDisplayRange({ type: "linear", T: 1000 }));
  });

  it("自動にしていても、固定に戻したときの範囲を持っている", () => {
    expect(axisSetup({ ...tile, yRangeMode: "auto" }, "y", "s1", env)).toMatchObject({ mode: "auto", range: [0.1, 0.9] });
  });

  it("軸の種類はサンプルのもの", () => {
    expect(axisSetup(tile, "x", "s2", env).spec.type).toBe("log");
  });
});

describe("重ねるもの", () => {
  const channels = ["FSC-A", "PE-A", "APC-A"].map((name) => ({ name }));
  const samples = [
    { sample_id: "s1", tube_name: "染色", channels }, { sample_id: "s2", tube_name: "FMO", channels },
    { sample_id: "s3", tube_name: "別の装置", channels: [{ name: "FSC-A" }] },
  ] as unknown as SampleMeta[];
  const tree = [
    { id: "g1", name: "細胞", parent: null, type: "rect", channels: ["FSC-A", "PE-A"], color: "#112233" },
    { id: "g2", name: "陽性", parent: "g1", type: "range", channels: ["PE-A"], color: "#445566" },
  ] as unknown as Gate[];
  const gatesOf = () => new Map(tree.map((g) => [g.id, g]));
  const withLayers = (...which: { sampleId: string | null; gateId?: string | null }[]) =>
    ({ ...tile, extras: which.reduce((x, w) => toggleLayer(x, w, () => "#445566"), NO_EXTRAS) });
  const view = (t: typeof tile, sid = "s1") => overlayOf(t, sid, env, samples, gatesOf);

  it("サンプルだけ違えばサンプルの名前、集団だけ違えば集団の名前", () => {
    const a = view(withLayers({ sampleId: "s2" }));
    expect([a.name, ...a.layers.map((l) => l.name)]).toEqual(["染色", "FMO"]);
    expect(a.layers[0]).toMatchObject({ sampleId: "s2", gateId: "g1", problem: null });
    const b = view(withLayers({ sampleId: null, gateId: "g2" }));
    expect([b.name, ...b.layers.map((l) => l.name)]).toEqual(["細胞", "陽性"]);
    expect(b.layers[0]!.color).toBe("#445566"); // ゲートの色
    const c = view(withLayers({ sampleId: "s2" }, { sampleId: null, gateId: "g2" }));
    expect([c.name, ...c.layers.map((l) => l.name)]).toEqual(["染色 · 細胞", "FMO · 細胞", "染色 · 陽性"]);
  });

  it("土台と同じもの・閉じたサンプル・消したゲートは、無いものとして扱う", () => {
    const t = withLayers({ sampleId: "s2" }, { sampleId: "gone" }, { sampleId: null, gateId: "gone" });
    expect(view(t).layers.map((l) => l.sampleId)).toEqual(["s2"]);
    expect(view(t, "s2").layers).toEqual([]); // 選んだサンプルが FMO に替わった
  });

  it("列の無いサンプルは、理由を持ったまま凡例に残り、データは頼まない", () => {
    const t = withLayers({ sampleId: "s3" }, { sampleId: "s2" });
    expect(view(t).layers[0]!.problem).toMatch("PE-A");
    expect(planPlot(t, "s1", env, samples, gatesOf, false).job!.layers.map((l) => l.sampleId)).toEqual(["s2"]);
  });

  it("色や名前を変えても、取り直さない。集団の形が変われば取り直す", () => {
    const t = withLayers({ sampleId: null, gateId: "g2" });
    const key = (gates = gatesOf) => planPlot(t, "s1", env, samples, gates, false).key;
    const changed = (patch: object) => () => new Map(tree.map((g) => [g.id, { ...g, ...patch } as Gate]));
    expect(key(changed({ color: "#000000", name: "x" }))).toBe(key());
    expect(key(changed({ lo: 5 }))).not.toBe(key());
  });

  it("点の色にするチャネルは、そのチャネルの決まった範囲で頼む。無いサンプルでは密度のまま", () => {
    const t = { ...tile, extras: { ...NO_EXTRAS, zChannel: "APC-A" } };
    const job = planPlot(t, "s1", env, samples, gatesOf, false).job!;
    expect(job.base).toMatchObject({ req: { z: { channel: "APC-A", range_space: "display" }, rank: true, bins: 512 } });
    expect(view({ ...t, xChannel: "FSC-A", yChannel: "FSC-A" }, "s3").z).toBeNull();
    expect(view({ ...t, mode: "contour" }).z).toBeNull();
  });

  describe("密度プロットの描き方", () => {
    const drawn = (style: PlotEnv["style"]) => ({ ...env, style });
    const plan = (style: PlotEnv["style"], t = tile, gates = gatesOf) => planPlot(t, "s1", drawn(style), samples, gates, false);
    const req = (...a: Parameters<typeof plan>) => plan(...a).job!.base.req as GridRequest;

    it("スタンダードは、これまでと同じことを頼む。立体の図は、色の代わりに高さを頼む", () => {
      expect(req("standard")).toMatchObject({ bins: 256, rank: true });
      expect(req("standard")).not.toHaveProperty("relief");
      for (const style of ["contour", "model", "bead"] as const) {
        expect(req(style)).toMatchObject({ bins: 512, rank: false, relief: true, sample_id: "s1", gate_id: "g1", comp_key: "m1" });
      }
      expect(plan("contour").key).toBe(plan("model").key); // 同じデータで描ける
    });

    it("粒だけ、中のゲートごとに分けてもらう。途中にあるだけの集団は、色を抑える", () => {
      expect(req("contour")).not.toHaveProperty("kinds");
      expect(req("bead").kinds).toEqual(["g2"]);
      const top = { ...tile, gateId: null };
      expect(req("bead", top).kinds).toEqual(["g1", "g2"]); // 奥のものほど後（後のものが優先）
      expect(overlayOf(top, "s1", drawn("bead"), samples, gatesOf).kinds).toEqual([
        { id: "g1", color: "#112233", main: false }, { id: "g2", color: "#445566", main: true },
      ]);
    });

    it("粒の色を替えても取り直さない。中のゲートの形が変われば、粒だけ取り直す", () => {
      const changed = (patch: object) => () => new Map(tree.map((g) => [g.id, g.id === "g2" ? { ...g, ...patch } as Gate : g]));
      expect(plan("bead", tile, changed({ color: "#000000", name: "x" })).key).toBe(plan("bead").key);
      expect(plan("bead", tile, changed({ lo: 5 })).key).not.toBe(plan("bead").key);
      expect(plan("contour", tile, changed({ lo: 5 })).key).toBe(plan("contour").key);
    });

    it("密度のほかの種別・重ね描き・チャネルの値で色を付けた図は、スタンダードのまま", () => {
      for (const t of [
        { ...tile, mode: "dot" as const }, { ...tile, mode: "contour" as const },
        withLayers({ sampleId: "s2" }), { ...tile, extras: { ...NO_EXTRAS, zChannel: "APC-A" } },
      ]) {
        expect(overlayOf(t, "s1", drawn("bead"), samples, gatesOf)).toMatchObject({ relief: null, kinds: [] });
        expect(plan("bead", t).key).toBe(plan("standard", t).key);
      }
    });
  });

  describe("ヒートマップ", () => {
    const heat = (extras = {}, gateId: string | null = "g1") =>
      ({ ...tile, gateId, mode: "heat" as const, xChannel: null, yChannel: null, extras: { ...NO_EXTRAS, ...extras } });

    it("行は、すぐ下の集団。列は、蛍光の全部か、選んだもの。軸のチャネルは要らない", () => {
      const o = view(heat());
      expect(o.heat!.rows).toEqual([{ id: "g2", name: "陽性", color: "#445566" }]);
      expect(o.heat!.columns.map((c) => c.channel)).toEqual([]); // この試験のチャネルには、種類が無い
      const plan = planPlot(heat({ columns: ["APC-A", "PE-A", "無い"] }), "s1", env, samples, gatesOf, false);
      expect(plan.problem).toBeNull();
      expect(plan.job!.base).toMatchObject({
        kind: "heat",
        req: {
          sample_id: "s1", gate_id: "g1", comp_key: "m1", rows: ["g2"],
          channels: [{ channel: "APC-A", range_space: "display" }, { channel: "PE-A", range: [0.1, 0.9] }],
        },
      });
    });

    it("中にゲートが無ければ理由を言い、列が無ければ頼まない", () => {
      const plan = (t: typeof tile) => planPlot(t, "s1", env, samples, gatesOf, false);
      expect(plan(heat({ columns: ["PE-A"] }, "g2")).problem).toMatch("ゲートがありません");
      expect(plan(heat({ columns: [] }))).toMatchObject({ problem: null, job: null });
    });

    it("行の集団の形が変わったら、取り直す。色と名前なら、そのまま", () => {
      const key = (gates = gatesOf) => planPlot(heat({ columns: ["PE-A"] }), "s1", env, samples, gates, false).key;
      const changed = (patch: object) => () =>
        new Map(tree.map((g) => [g.id, g.id === "g2" ? { ...g, ...patch } as Gate : g]));
      expect(key(changed({ color: "#000000", name: "x" }))).toBe(key());
      expect(key(changed({ lo: 5 }))).not.toBe(key());
    });

    it("ほかの集団やサンプルは、重ねない", () => {
      expect(view({ ...withLayers({ sampleId: "s2" }), mode: "heat" }).layers).toEqual([]);
    });
  });

  describe("サンプルをまとめて描く", () => {
    const all = [...samples, { sample_id: "s4", duplicate_of: "s1", channels }] as unknown as SampleMeta[];
    const pooled = (extras = NO_EXTRAS) => ({ ...tile, extras: { ...extras, pool: true } });
    const plan = (t: typeof tile, sid = "s1") => planPlot(t, sid, env, all, gatesOf, false);

    it("描けるサンプルの全部。二重に書き出したものは1つに数え、軸の無いものは入れない", () => {
      expect(drawnOf(pooled(), "s2", all, gatesOf)).toEqual({ sampleId: "s1", pool: ["s1", "s2"] });
      expect(plan(pooled()).job!.base.req).toMatchObject({ sample_id: "s1", pool: ["s1", "s2"], gate_id: "g1" });
      expect(plan(pooled(), "s2").key).toBe(plan(pooled(), "s1").key); // どれを選んでいても同じ絵
    });

    it("描けるサンプルが1つも無ければ、選んでいるサンプルについて理由を言う", () => {
      const t = { ...pooled(), yChannel: "無い" };
      expect(drawnOf(t, "s2", all, gatesOf)).toEqual({ sampleId: "s2", pool: null });
      expect(plan(t, "s2").problem).toMatch("無い はありません");
    });

    it("別の集団はまとめたまま重ね、サンプルを重ねれば、その1つだけ", () => {
      const color = () => "#445566";
      const x = toggleLayer(toggleLayer(NO_EXTRAS, { sampleId: null, gateId: "g2" }, color), { sampleId: "s2" }, color);
      const o = overlayOf(pooled(x), "s1", env, all, gatesOf);
      expect(o.layers.map((l) => [l.id, l.pool])).toEqual([["*|g2", ["s1", "s2"]], ["s2|g1", null]]);
      expect([o.name, ...o.layers.map((l) => l.name)]).toEqual([
        `${ALL_SAMPLES} · 細胞`, `${ALL_SAMPLES} · 陽性`, "FMO · 細胞",
      ]);
    });

    it("クラスタの番号の色は、クラスタごとのゲートの色", () => {
      const named = { name: "FlowSOM", feature: "cluster", top: 3 };
      const both = all.slice(0, 2).map((s) => ({ ...s, channels: [...s.channels, named] })) as SampleMeta[];
      const one = (k: number, more = {}) => ({
        id: `c${k}`, name: `C${k}`, type: "range", channels: ["FlowSOM"], lo: k - 0.5, hi: k + 0.5, color: `#00000${k}`, ...more,
      });
      const map = () => new Map([one(1), one(2, { name: "T細胞" })].map((g) => [g.id, g as unknown as Gate]));
      const t = { ...pooled({ ...NO_EXTRAS, zChannel: "FlowSOM" }), gateId: null };
      expect(overlayOf(t, "s1", env, both, map).z).toEqual({
        channel: "FlowSOM", spec: { type: "linear", T: 3 }, range: [0, 1],
        clusters: new Map([[1, { name: "C1", color: "#000001" }], [2, { name: "T細胞", color: "#000002" }]]),
      });
    });
  });
});
