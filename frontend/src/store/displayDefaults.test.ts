/**
 * 既定の表示変換（FSC/SSC/BSC/Time = リニア、その他 = Log）と、
 * その副作用を数字で出すための「軸外」実測。
 *
 * ★ここが壊れると、ユーザが指定した規則そのものが崩れる:
 *     - 読み込み直後の自動提案が名前の規則どおりになること
 *     - 「表示変換を自動提案」も同じ規則であること（= suggestAll 1本）
 *     - サーバが logicle を提案してきても **クライアントの規則が勝つ**こと
 * ★軸外の実測はもっと大事: log は 0 以下を軸下端にクリップして描くので、
 *   log の軸でヒストグラムを取ると軸外が 0 件に化ける。**リニアの物差し**で
 *   測っていることを固定する（ここを間違えると「軸外 0 件」と嘘を表示する）。
 *
 * ★api/client.ts はモックする（このテストは node 環境で fetch を持たない）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const suggest = vi.fn();
const histogram = vi.fn();

vi.mock("../api/client.ts", () => ({
  default: {
    transform: { suggest: (...a: unknown[]) => suggest(...a) },
    plot: { histogram: (...a: unknown[]) => histogram(...a) },
  },
}));

import {
  DEFAULT_T,
  axisWindowData,
  defaultDisplayType,
  defaultSpecFor,
  formatOffscale,
  isLinearChannelName,
  offscaleKey,
  specKey,
  useDisplayStore,
} from "./display.ts";
import type { DisplaySpec, HistogramRequest } from "../api/types.ts";

/** log の軸下端（データ値）。T/10^4.5 = 262144/31622.8 = 8.2895… */
const LOG_FLOOR = DEFAULT_T / 10 ** 4.5;

function reset(): void {
  useDisplayStore.setState({
    specs: {},
    suggestions: {},
    fixedRanges: {},
    offscale: {},
    offscaleBusy: {},
    suggesting: false,
  });
  suggest.mockReset();
  histogram.mockReset();
}

beforeEach(reset);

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

  it("第2引数（is_fluor）は結果を変えない（名前だけで決まる）", () => {
    expect(defaultSpecFor("FSC-A", true)).toEqual(defaultSpecFor("FSC-A", false));
    expect(defaultSpecFor("APC-A", false)).toEqual(defaultSpecFor("APC-A", true));
  });
});

// ---------------------------------------------------------------------------
describe("suggestAll（読み込み直後の自動提案・「表示変換を自動提案」）", () => {
  /** 実データでサーバが返す形（蛍光は logicle を提案してくる）。 */
  function serverSuggestion() {
    return {
      "FSC-A": { type: "linear", T: 262144, pct_negative: 0 },
      "SSC-W": { type: "linear", T: 262144, pct_negative: 0.05 },
      "Time": { type: "linear", T: 262144, pct_negative: 0 },
      "Alexa 488-A": {
        type: "logicle", T: 262144, W: 0.4249, M: 4.5, A: 0,
        estimated_W: 0.4249, pct_negative: 10.86, pct_offscale: 0.25,
      },
      "APC-A": {
        type: "logicle", T: 262144, W: 0.3546, M: 4.5, A: 0,
        estimated_W: 0.3546, pct_negative: 18.1, pct_offscale: 0.72,
      },
      _meta: { sample_id: "Tube_001", comp_key: null, applied: false },
    };
  }

  it("サーバが logicle を返してもクライアントの規則が勝つ", async () => {
    suggest.mockResolvedValue(serverSuggestion());
    await useDisplayStore.getState().suggestAll("Tube_001", null);
    const { specs } = useDisplayStore.getState();
    expect(specs["FSC-A"].type).toBe("linear");
    expect(specs["SSC-W"].type).toBe("linear");
    expect(specs["Time"].type).toBe("linear");
    expect(specs["Alexa 488-A"]).toEqual({ type: "log", T: 262144, M: 4.5 });
    expect(specs["APC-A"]).toEqual({ type: "log", T: 262144, M: 4.5 });
  });

  it('レスポンスの "_meta" をチャネルとして拾わない', async () => {
    suggest.mockResolvedValue(serverSuggestion());
    await useDisplayStore.getState().suggestAll("Tube_001", null);
    const s = useDisplayStore.getState();
    expect(s.specs._meta).toBeUndefined();
    expect(s.suggestions._meta).toBeUndefined();
  });

  it("診断値（負値の割合・推定 W）は捨てずに残す", async () => {
    suggest.mockResolvedValue(serverSuggestion());
    await useDisplayStore.getState().suggestAll("Tube_001", null);
    const sug = useDisplayStore.getState().suggestions["APC-A"];
    expect(sug.pct_negative).toBe(18.1);
    expect(sug.estimated_W).toBe(0.3546);
  });

  it("loadDiagnostics は診断値だけ入れて spec を触らない（ワークシート読込の直後）", async () => {
    // ユーザが保存した表示変換（biexponential）を再現
    const SAVED: DisplaySpec = { type: "logicle", T: DEFAULT_T, W: 0.4, M: 4.5, A: 0 };
    useDisplayStore.setState({ specs: { "APC-A": SAVED } });
    suggest.mockResolvedValue(serverSuggestion());

    await useDisplayStore.getState().loadDiagnostics("Tube_001", null);
    const s = useDisplayStore.getState();
    // ★ここで log に戻したら、保存した設定を勝手に上書きしたことになる
    expect(s.specs["APC-A"]).toEqual(SAVED);
    expect(s.specs["FSC-A"]).toBeUndefined();
    expect(s.suggestions["APC-A"].pct_negative).toBe(18.1);
    expect(s.suggestions._meta).toBeUndefined();
  });

  it("loadDiagnostics はサーバが落ちても何も壊さない", async () => {
    suggest.mockRejectedValue(new Error("network"));
    await useDisplayStore.getState().loadDiagnostics("Tube_001", null);
    expect(Object.keys(useDisplayStore.getState().suggestions)).toHaveLength(0);
  });

  it("チャネルごとの $PnR（T）はサーバの値を使う", async () => {
    suggest.mockResolvedValue({
      "APC-A": { type: "logicle", T: 1024, W: 0.5, M: 4.5, A: 0 },
    });
    await useDisplayStore.getState().suggestAll("Tube_001", null);
    expect(useDisplayStore.getState().specs["APC-A"]).toEqual({
      type: "log", T: 1024, M: 4.5,
    });
  });
});

// ---------------------------------------------------------------------------
describe("軸の窓（軸外を測る範囲）", () => {
  it("log の窓は [T/10^M, T]。★8.29 未満は 0 より大きくても軸外", () => {
    const [lo, hi] = axisWindowData({ type: "log", T: DEFAULT_T, M: 4.5 });
    expect(lo).toBeCloseTo(LOG_FLOOR, 6);
    expect(lo).toBeCloseTo(8.2895, 3);
    expect(hi).toBeCloseTo(DEFAULT_T, 6);
  });

  it("linear の窓は [0, T]（負値だけが外）", () => {
    const [lo, hi] = axisWindowData({ type: "linear", T: DEFAULT_T });
    expect(lo).toBeCloseTo(0, 9);
    expect(hi).toBeCloseTo(DEFAULT_T, 6);
  });

  it("biexponential の窓は負まで伸びる（log より広い = 軸外が減る）", () => {
    const [lo] = axisWindowData({ type: "logicle", T: DEFAULT_T, W: 0.5, M: 4.5, A: 0 });
    expect(lo).toBeLessThan(0);
  });
});

// ---------------------------------------------------------------------------
describe("軸外の実測（measureOffscale）", () => {
  const LOG: DisplaySpec = { type: "log", T: DEFAULT_T, M: 4.5 };

  function setLogSpec(ch = "Alexa 488-A"): void {
    useDisplayStore.setState({ specs: { [ch]: LOG } });
  }

  it("リニアの物差しで測る（log の軸で測ると 0 以下がクリップされて 0 件に化ける）", async () => {
    setLogSpec();
    histogram.mockResolvedValue({ counts: [1], n_events: 10000, n_in_range: 8380 });
    await useDisplayStore.getState().measureOffscale("Tube_001", null, ["Alexa 488-A"]);

    const req = histogram.mock.calls[0][0] as HistogramRequest;
    expect(req.display.type).toBe("linear");
    expect(req.range_space).toBe("analysis");
    expect(req.range?.[0]).toBeCloseTo(LOG_FLOOR, 6);
    expect(req.range?.[1]).toBeCloseTo(DEFAULT_T, 6);
    expect(req.gate_id).toBeNull(); // ★ゲートに関係なく全イベントで測る
  });

  it("軸外 = 全イベント - レンジ内。実測 16.2% を再現する", async () => {
    setLogSpec();
    histogram.mockResolvedValue({ counts: [1], n_events: 10000, n_in_range: 8380 });
    await useDisplayStore.getState().measureOffscale("Tube_001", null, ["Alexa 488-A"]);

    const info = useDisplayStore.getState().offscale[
      offscaleKey("Tube_001", null, "Alexa 488-A", LOG)
    ];
    expect(info.nTotal).toBe(10000);
    expect(info.nOff).toBe(1620);
    expect(info.pct).toBeCloseTo(16.2, 6);
    expect(formatOffscale(info)).toBe("1,620 件（16.2%）");
  });

  it("同じチャネル・同じ spec は測り直さない（1chにつき1回）", async () => {
    setLogSpec();
    histogram.mockResolvedValue({ counts: [1], n_events: 10000, n_in_range: 8380 });
    const st = () => useDisplayStore.getState();
    await st().measureOffscale("Tube_001", null, ["Alexa 488-A"]);
    await st().measureOffscale("Tube_001", null, ["Alexa 488-A", "Alexa 488-A"]);
    expect(histogram).toHaveBeenCalledTimes(1);
  });

  it("同時に2回呼ばれても1回しか投げない（StrictMode の二重 effect）", async () => {
    setLogSpec();
    histogram.mockResolvedValue({ counts: [1], n_events: 10000, n_in_range: 8380 });
    const st = useDisplayStore.getState();
    // ★await を挟まずに並べる = effect が2回走った瞬間と同じ形
    await Promise.all([
      st.measureOffscale("Tube_001", null, ["Alexa 488-A"]),
      st.measureOffscale("Tube_001", null, ["Alexa 488-A"]),
    ]);
    expect(histogram).toHaveBeenCalledTimes(1);
  });

  it("表示変換を変えたら測り直す（biexponential は軸外が減る）", async () => {
    setLogSpec();
    histogram.mockResolvedValue({ counts: [1], n_events: 10000, n_in_range: 8380 });
    await useDisplayStore.getState().measureOffscale("Tube_001", null, ["Alexa 488-A"]);

    const BIEXP: DisplaySpec = { type: "logicle", T: DEFAULT_T, W: 0.42, M: 4.5, A: 0 };
    useDisplayStore.getState().setSpec("Alexa 488-A", BIEXP);
    histogram.mockResolvedValue({ counts: [1], n_events: 10000, n_in_range: 9975 });
    await useDisplayStore.getState().measureOffscale("Tube_001", null, ["Alexa 488-A"]);

    expect(histogram).toHaveBeenCalledTimes(2);
    const info = useDisplayStore.getState().offscale[
      offscaleKey("Tube_001", null, "Alexa 488-A", BIEXP)
    ];
    expect(info.nOff).toBe(25);
    expect(info.pct).toBeCloseTo(0.25, 6);
  });

  it("サンプル・補正が変われば別のキーになる", () => {
    const a = offscaleKey("Tube_001", null, "APC-A", LOG);
    expect(a).not.toBe(offscaleKey("Tube_002", null, "APC-A", LOG));
    expect(a).not.toBe(offscaleKey("Tube_001", "abc123", "APC-A", LOG));
    expect(a).toBe(offscaleKey("Tube_001", null, "APC-A", { ...LOG }));
  });

  it("サーバが落ちても赤帯を出さず「—」のままにする", async () => {
    setLogSpec();
    histogram.mockRejectedValue(new Error("network"));
    await useDisplayStore.getState().measureOffscale("Tube_001", null, ["Alexa 488-A"]);
    const s = useDisplayStore.getState();
    expect(Object.keys(s.offscale)).toHaveLength(0);
    expect(Object.keys(s.offscaleBusy)).toHaveLength(0); // 掴んだままにしない
    expect(formatOffscale(undefined)).toBe("—");
  });

  it("n_in_range を返さないバックエンドでは何も出さない（0 件と嘘をつかない）", async () => {
    setLogSpec();
    histogram.mockResolvedValue({ counts: [1, 2, 3], n_events: 6 });
    await useDisplayStore.getState().measureOffscale("Tube_001", null, ["Alexa 488-A"]);
    expect(Object.keys(useDisplayStore.getState().offscale)).toHaveLength(0);
  });

  it("specKey は spec の中身が変われば変わる", () => {
    expect(specKey(LOG)).toBe(specKey({ type: "log", T: DEFAULT_T, M: 4.5 }));
    expect(specKey(LOG)).not.toBe(specKey({ type: "log", T: DEFAULT_T, M: 4 }));
    expect(specKey(LOG)).not.toBe(specKey({ type: "linear", T: DEFAULT_T }));
  });
});
