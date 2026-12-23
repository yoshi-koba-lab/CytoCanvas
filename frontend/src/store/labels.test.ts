/**
 * チャネルのターゲット名（store/labels.ts）と、その書式（render/axis.ts）。
 *
 * ★このパネルの FCS は $PnS が $PnN と同値なので、ターゲット名が無いチャネルは
 *   必ず色素名にフォールバックしないと軸が "—" になって読めなくなる。そこを固める。
 * ★PerCP-Cy5.5 が CD45 / CD11b でチューブごとに変わるので、
 *   perSample が global に勝つことも固める。
 * ★サーバ同期（PUT /api/channels/labels）の2点も固める:
 *   - flush() … ワークスペース保存の直前にデバウンスを吐き出す
 *   - 送る前に「いま開いているサンプルに実在する $PnN」だけに絞る
 *     （絞らないとサーバが 400 UNKNOWN_CHANNEL で PUT 全体を弾く）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatAxisLabel } from "../render/axis.ts";
import { lastLabelsFor, useLabelStore } from "./labels.ts";
import { useSessionStore } from "./session.ts";
import type { ChannelLabelsPutRequest } from "../api/types.ts";

const putLabels = vi.fn(async () => ({ global: {}, per_sample: {} }));
const getLabels = vi.fn(async () => ({
  global: {} as Record<string, string>,
  per_sample: {} as Record<string, Record<string, string>>,
}));

vi.mock("../api/client.ts", () => ({
  default: {
    channels: {
      labels: (...a: unknown[]) =>
        (getLabels as unknown as (...x: unknown[]) => Promise<unknown>)(...a),
      putLabels: (...a: unknown[]) =>
        (putLabels as unknown as (...x: unknown[]) => Promise<unknown>)(...a),
    },
  },
}));

const S1 = "Tube_001";
const S2 = "Tube_002";

/** samples[] を最小限だけ差し替える（絞り込みが見ているのは channels[].name だけ）。 */
function setSamples(spec: Record<string, string[]>): void {
  useSessionStore.setState({
    samples: Object.entries(spec).map(([sample_id, chs]) => ({
      sample_id,
      channels: chs.map((name, index) => ({ name, index })),
    })) as never,
  });
}

function lastPut(): ChannelLabelsPutRequest {
  const call = putLabels.mock.calls.at(-1) as unknown[] | undefined;
  if (!call) throw new Error("PUT /api/channels/labels が呼ばれていない");
  return call[0] as ChannelLabelsPutRequest;
}

function reset(): void {
  useLabelStore.setState({
    global: {},
    perSample: {},
    mode: "target_dye",
    scope: "global",
    serverSynced: null,
    saving: false,
  });
}

describe("formatAxisLabel", () => {
  it("ターゲット未設定なら、どのモードでも色素名にフォールバックする", () => {
    for (const m of ["target", "target_dye", "dye"] as const) {
      expect(formatAxisLabel("APC-A", null, m)).toBe("APC-A");
      expect(formatAxisLabel("FSC-A", "", m)).toBe("FSC-A");
      expect(formatAxisLabel("SSC-A", "   ", m)).toBe("SSC-A");
    }
  });

  it("3つのモードを出し分ける", () => {
    expect(formatAxisLabel("APC-A", "CD4", "target")).toBe("CD4");
    expect(formatAxisLabel("APC-A", "CD4", "target_dye")).toBe("CD4 (APC-A)");
    expect(formatAxisLabel("APC-A", "CD4", "dye")).toBe("APC-A");
  });

  it("既定は「ターゲット（色素）」", () => {
    expect(formatAxisLabel("PE-Cy7-A", "CD8")).toBe("CD8 (PE-Cy7-A)");
  });

  it("前後の空白は落とす", () => {
    expect(formatAxisLabel("APC-Cy7-A", "  CD3 ", "target_dye")).toBe("CD3 (APC-Cy7-A)");
  });

  it("色素名と同じターゲット名なら括弧を重ねない", () => {
    expect(formatAxisLabel("Time", "Time", "target_dye")).toBe("Time");
  });
});

describe("useLabelStore", () => {
  beforeEach(() => {
    // 打鍵ごとの PUT（デバウンス）をテスト中に走らせない
    vi.useFakeTimers();
    reset();
  });

  it("色素名を一次キーにして global にターゲット名を持つ", () => {
    const s = useLabelStore.getState();
    s.setTarget("APC-A", "CD4", "global", S1);
    expect(useLabelStore.getState().targetFor("APC-A", S1)).toBe("CD4");
    // 共通なので別サンプルでも同じ
    expect(useLabelStore.getState().targetFor("APC-A", S2)).toBe("CD4");
    expect(useLabelStore.getState().labelFor("APC-A", S2)).toBe("CD4 (APC-A)");
  });

  it("perSample が global に勝つ（PerCP-Cy5.5 = CD45 / CD11b）", () => {
    const s = useLabelStore.getState();
    s.setTarget("PerCP-Cy5.5-A", "CD45", "global", null);
    s.setTarget("PerCP-Cy5.5-A", "CD11b", "sample", S2);
    const g = useLabelStore.getState();
    expect(g.targetFor("PerCP-Cy5.5-A", S1)).toBe("CD45");
    expect(g.targetFor("PerCP-Cy5.5-A", S2)).toBe("CD11b");
    expect(g.labelFor("PerCP-Cy5.5-A", S2)).toBe("CD11b (PerCP-Cy5.5-A)");
  });

  it("空文字で消える。個別を消すと共通に戻る", () => {
    const s = useLabelStore.getState();
    s.setTarget("PerCP-Cy5.5-A", "CD45", "global", null);
    s.setTarget("PerCP-Cy5.5-A", "CD11b", "sample", S2);
    useLabelStore.getState().setTarget("PerCP-Cy5.5-A", "", "sample", S2);
    expect(useLabelStore.getState().targetFor("PerCP-Cy5.5-A", S2)).toBe("CD45");
    useLabelStore.getState().setTarget("PerCP-Cy5.5-A", "", "global", null);
    expect(useLabelStore.getState().targetFor("PerCP-Cy5.5-A", S2)).toBe(null);
    // 未設定なら色素名（$PnN）に戻る
    expect(useLabelStore.getState().labelFor("PerCP-Cy5.5-A", S2)).toBe("PerCP-Cy5.5-A");
  });

  it("clearSample はそのサンプルの個別設定だけを消す", () => {
    const s = useLabelStore.getState();
    s.setTarget("APC-A", "CD4", "global", null);
    s.setTarget("APC-A", "CD8", "sample", S1);
    s.setTarget("APC-A", "CD3", "sample", S2);
    useLabelStore.getState().clearSample(S1);
    const g = useLabelStore.getState();
    expect(g.targetFor("APC-A", S1)).toBe("CD4");
    expect(g.targetFor("APC-A", S2)).toBe("CD3");
  });

  it("サンプル未選択で「このサンプルだけ」に入れても消えず共通に落ちる", () => {
    useLabelStore.getState().setTarget("APC-A", "CD4", "sample", null);
    expect(useLabelStore.getState().global["APC-A"]).toBe("CD4");
  });

  it("rawTarget は編集中のスコープの値だけを返す（継承を混ぜない）", () => {
    const s = useLabelStore.getState();
    s.setTarget("APC-A", "CD4", "global", null);
    const g = useLabelStore.getState();
    expect(g.rawTarget("APC-A", "global", S1)).toBe("CD4");
    expect(g.rawTarget("APC-A", "sample", S1)).toBe("");
  });

  it("表示モードを変えると labelFor の出力が変わる", () => {
    const s = useLabelStore.getState();
    s.setTarget("APC-A", "CD4", "global", null);
    useLabelStore.getState().setMode("target");
    expect(useLabelStore.getState().labelFor("APC-A", S1)).toBe("CD4");
    useLabelStore.getState().setMode("dye");
    expect(useLabelStore.getState().labelFor("APC-A", S1)).toBe("APC-A");
  });

  it("チャネル未指定は空文字（軸が未選択のとき）", () => {
    expect(useLabelStore.getState().labelFor(null, S1)).toBe("");
    expect(useLabelStore.getState().targetFor(null, S1)).toBe(null);
  });
});

describe("サーバ同期", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    putLabels.mockClear();
    reset();
    setSamples({ [S1]: ["FSC-A", "APC-A", "PerCP-Cy5.5-A"], [S2]: ["APC-A"] });
  });

  it("打鍵ごとには送らない（デバウンス）", () => {
    useLabelStore.getState().setTarget("APC-A", "CD1", "global", null);
    useLabelStore.getState().setTarget("APC-A", "CD4", "global", null);
    expect(putLabels).not.toHaveBeenCalled();
  });

  it("flush() は溜まっているデバウンスを今すぐ送る（★保存の直前に要る）", async () => {
    useLabelStore.getState().setTarget("APC-A", "CD4", "global", null);
    expect(putLabels).not.toHaveBeenCalled();
    await useLabelStore.getState().flush();
    expect(putLabels).toHaveBeenCalledTimes(1);
    expect(lastPut().global).toEqual({ "APC-A": "CD4" });
    // タイマーは解除済み。後から二重に飛ばない
    vi.runAllTimers();
    expect(putLabels).toHaveBeenCalledTimes(1);
  });

  it("削除を伝えるため replace:true で全量を送る", async () => {
    useLabelStore.getState().setTarget("APC-A", "CD4", "global", null);
    await useLabelStore.getState().flush();
    expect(lastPut().replace).toBe(true);
  });

  it("★読み込み済みサンプルに無い色素名は送らない（PUT 全体が 400 になるのを防ぐ）", async () => {
    const s = useLabelStore.getState();
    s.setTarget("APC-A", "CD4", "global", null);
    // 別パネルの FCS で付けた名前が localStorage に残っている状況
    s.setTarget("BV421-A", "CD11b", "global", null);
    s.setTarget("PerCP-Cy5.5-A", "CD11b", "sample", S1);
    s.setTarget("BV421-A", "Ly6G", "sample", S1);
    await useLabelStore.getState().flush();
    expect(lastPut().global).toEqual({ "APC-A": "CD4" });
    expect(lastPut().per_sample).toEqual({ [S1]: { "PerCP-Cy5.5-A": "CD11b" } });
    // ★ローカルには残す（元のパネルを開き直せば復活する）
    expect(useLabelStore.getState().global["BV421-A"]).toBe("CD11b");
  });

  it("★溜まっていなければ flush() は送らない（何もしていないのに履歴が増えない）", async () => {
    useLabelStore.setState({ serverSynced: true });
    await useLabelStore.getState().flush();
    expect(putLabels).not.toHaveBeenCalled();
    // 前に送れなかった分は、溜まっていなくても送り直す
    useLabelStore.setState({ serverSynced: false });
    await useLabelStore.getState().flush();
    expect(putLabels).toHaveBeenCalledTimes(1);
  });

  it("1本も開いていないときは絞らない（サーバ側も素通しする）", async () => {
    setSamples({});
    useLabelStore.getState().setTarget("BV421-A", "CD11b", "global", null);
    await useLabelStore.getState().flush();
    expect(lastPut().global).toEqual({ "BV421-A": "CD11b" });
  });

  it("送信に失敗しても状態は消えず serverSynced=false になるだけ", async () => {
    putLabels.mockRejectedValueOnce(new Error("HTTP 400") as never);
    useLabelStore.getState().setTarget("APC-A", "CD4", "global", null);
    await useLabelStore.getState().flush();
    expect(useLabelStore.getState().serverSynced).toBe(false);
    expect(useLabelStore.getState().global["APC-A"]).toBe("CD4");
  });
});

describe("load()", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    putLabels.mockClear();
    getLabels.mockClear();
    reset();
    setSamples({ [S1]: ["APC-A", "PerCP-Cy5.5-A"] });
  });

  it("サーバに名前があればそれで置き換える", async () => {
    useLabelStore.setState({ global: { "APC-A": "WRONG" } });
    getLabels.mockResolvedValueOnce({
      global: { "APC-A": "CD4" },
      per_sample: { [S1]: { "PerCP-Cy5.5-A": "CD11b" } },
    });
    await useLabelStore.getState().load();
    expect(useLabelStore.getState().global).toEqual({ "APC-A": "CD4" });
    expect(useLabelStore.getState().targetFor("PerCP-Cy5.5-A", S1)).toBe("CD11b");
  });

  it("★サーバが空なら画面も空にする（名前は書類のもの。前の実験の名前を付けない）", async () => {
    useLabelStore.setState({ global: { "APC-A": "CD4" } });
    getLabels.mockResolvedValueOnce({ global: {}, per_sample: {} });
    await useLabelStore.getState().load();
    expect(useLabelStore.getState().global).toEqual({});
    expect(putLabels).not.toHaveBeenCalled();
  });

  it("サーバに繋がらなければ、いま画面にある名前のまま", async () => {
    useLabelStore.setState({ global: { "APC-A": "CD4" } });
    getLabels.mockRejectedValueOnce(new Error("network") as never);
    await useLabelStore.getState().load();
    expect(useLabelStore.getState().global).toEqual({ "APC-A": "CD4" });
    expect(useLabelStore.getState().serverSynced).toBe(false);
  });
});

describe("前に使った名前", () => {
  const box = new Map<string, string>();
  beforeEach(() => {
    vi.useFakeTimers();
    box.clear();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => box.get(k) ?? null,
      setItem: (k: string, v: string) => void box.set(k, v),
    };
    putLabels.mockClear();
    reset();
    setSamples({ [S1]: ["FSC-A", "APC-A", "PE-A"] });
  });
  afterEach(() => {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  const nameThem = () => {
    useLabelStore.getState().setTarget("APC-A", "CD4", "global", null);
    useLabelStore.getState().setTarget("PE-A", "CD3", "global", null);
  };

  it("名前を付けたチャネルが全部あるパネルにだけ使える", () => {
    nameThem();
    const want = { "APC-A": "CD4", "PE-A": "CD3" };
    expect(lastLabelsFor(["PE-A", "APC-A", "BV421-A"])).toEqual(want);
    expect(lastLabelsFor(["APC-A", "BV421-A"])).toBeNull();
  });

  it("★名前の無い書類を開いても忘れない", async () => {
    nameThem();
    getLabels.mockResolvedValueOnce({ global: {}, per_sample: {} });
    await useLabelStore.getState().load();
    expect(useLabelStore.getState().global).toEqual({});
    expect(lastLabelsFor(["APC-A", "PE-A"])).toEqual({ "APC-A": "CD4", "PE-A": "CD3" });
  });

  it("使うと決めたら、書類の名前として送る", async () => {
    nameThem();
    const names = lastLabelsFor(["APC-A", "PE-A"])!;
    reset();
    useLabelStore.getState().applyGlobal(names);
    expect(useLabelStore.getState().labelFor("PE-A", S1)).toBe("CD3 (PE-A)");
    await useLabelStore.getState().flush();
    expect(lastPut().global).toEqual(names);
  });

  it("1つも付けたことが無ければ null", () => {
    expect(lastLabelsFor(["APC-A"])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// $PnS フォールバック（★サーバと同じ引き当て順にする）
//
//   サーバ（core/store.py channel_label）は sample → global → $PnS → $PnN。
//   フロントが $PnS を飛ばすと、画面は "Alexa 488-A"・同じ図の書き出しは
//   "CD19" になって食い違う（統計 CSV の見出しもサーバ側で焼かれる）。
//   ★この装置（BD FACSLyric）は $PnS = $PnN なので実データでは効かない。
//     他機種の FCS を読んだときのための道。
// ---------------------------------------------------------------------------
describe("$PnS フォールバック", () => {
  const withStain = (spec: Record<string, [string, string | null][]>) => {
    useSessionStore.setState({
      samples: Object.entries(spec).map(([sample_id, chs]) => ({
        sample_id,
        channels: chs.map(([name, stain], index) => ({ name, stain, index })),
      })) as never,
      activeSampleId: Object.keys(spec)[0] ?? null,
    } as never);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    reset();
    withStain({
      [S1]: [
        ["Alexa 488-A", "CD19"],   // 他機種: $PnS に抗体名が入っている
        ["APC-A", "APC-A"],         // この装置: $PnS == $PnN（= 名前が無い）
        ["PE-A", null],             // $PnS 自体が無い
      ],
      [S2]: [["Alexa 488-A", "CD3"]],
    });
  });

  it("ターゲット未設定なら $PnS を使う（$PnN と同じ値・空は使わない）", () => {
    const s = useLabelStore.getState();
    expect(s.targetFor("Alexa 488-A", S1)).toBe("CD19");
    expect(s.targetFor("APC-A", S1)).toBe(null);
    expect(s.targetFor("PE-A", S1)).toBe(null);
    expect(s.labelFor("Alexa 488-A", S1)).toBe("CD19 (Alexa 488-A)");
    expect(s.labelFor("APC-A", S1)).toBe("APC-A");
  });

  it("ユーザが付けた名前（global / perSample）の方が強い", () => {
    useLabelStore.getState().setTarget("Alexa 488-A", "CD90", "global", null);
    expect(useLabelStore.getState().targetFor("Alexa 488-A", S1)).toBe("CD90");
    useLabelStore.getState().setTarget("Alexa 488-A", "CD11b", "sample", S1);
    expect(useLabelStore.getState().targetFor("Alexa 488-A", S1)).toBe("CD11b");
    expect(useLabelStore.getState().targetFor("Alexa 488-A", S2)).toBe("CD90");
  });

  it("サンプルを指定したらそのファイルの $PnS を見る", () => {
    const s = useLabelStore.getState();
    expect(s.targetFor("Alexa 488-A", S2)).toBe("CD3");
    // 指定が無ければアクティブなサンプル
    expect(s.targetFor("Alexa 488-A")).toBe("CD19");
    // 知らないサンプルを指定したら引き当てない（サーバも空を返す）
    expect(s.targetFor("Alexa 488-A", "居ない")).toBe(null);
  });

  it("編集欄（rawTarget）には $PnS を出さない（保存済みの値と混ぜない）", () => {
    // ★ここに出すと、ユーザが触っていない値が replace:true でサーバへ書き戻る
    const s = useLabelStore.getState();
    expect(s.rawTarget("Alexa 488-A", "global", S1)).toBe("");
    expect(s.rawTarget("Alexa 488-A", "sample", S1)).toBe("");
  });

  it("1本も開いていなければ何も起きない", () => {
    useSessionStore.setState({ samples: [], activeSampleId: null } as never);
    expect(useLabelStore.getState().targetFor("Alexa 488-A", S1)).toBe(null);
  });
});
