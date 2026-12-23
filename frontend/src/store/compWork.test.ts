import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SampleMeta } from "../api/types.ts";
import { chosenKey, isCompensated, keysInUse, useCompStore } from "./comp.ts";
import {
  adoptMeasurement,
  aligned,
  applyMatrix,
  discardDraft,
  isDirty,
  measure,
  measuredPairs,
  resetCompWork,
  setCell,
  shownMatrix,
  startFromZero,
  takeFileMatrix,
  useCompWork,
  workOf,
} from "./compWork.ts";
import type { Measurement } from "./compWork.ts";
import { useGateStore } from "./gates.ts";
import { useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";

type Call = { method: string; url: string; body: Record<string, unknown> };
let calls: Call[] = [];
let routes: Record<string, (body: Record<string, unknown>) => { status?: number; json: unknown }> = {};

const CH = ["A", "B", "C"];
const M = [
  [1, 0.2, 0],
  [0.1, 1, 0.3],
  [0, 0, 1],
];

beforeEach(() => {
  calls = [];
  routes = {};
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = String(url);
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method, url: path, body });
    const r = routes[`${method} ${path.split("?")[0]}`]?.(body) ?? { status: 404, json: {} };
    return new Response(JSON.stringify(r.json), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  });
  resetCompWork();
  useUIStore.setState({ messages: [] });
  useGateStore.setState({ gates: [], counts: {} });
  useSessionStore.setState({ samples: [], activeSampleId: null });
  useCompStore.setState({
    scope: null,
    channels: CH,
    matrix: M,
    provenance: null,
    source: "file_spillover",
    notes: "",
    qc: null,
    roles: {},
    compKey: "k1",
    commonKey: "k1",
    groups: [],
    applied: { s1: "k1", s2: "raw" },
    busy: false,
  });
});
afterEach(() => vi.unstubAllGlobals());

const shown = () => shownMatrix(useCompStore.getState(), workOf(useCompWork.getState(), useCompStore.getState().scope));
const dirty = () => isDirty(useCompStore.getState(), workOf(useCompWork.getState(), useCompStore.getState().scope));
const file = (names: string[], matrix: number[][]) =>
  ({ sample_id: "s1", path: "/d/PE.fcs", tube_name: null, channels: [], spillover: { names, matrix } }) as unknown as SampleMeta;

describe("未適用の編集", () => {
  it("1マス直すと、そのマスの出所だけが手入力になる。適用中の行列は変わらない", () => {
    setCell(0, 1, 0.25);
    expect(dirty()).toBe(true);
    const m = shown();
    expect(m.matrix[0]).toEqual([1, 0.25, 0]);
    expect(m.matrix[1]).toEqual(M[1]);
    expect(m.prov[0]).toEqual(["self", "manual", "file"]);
    expect(useCompStore.getState().matrix).toBe(M);
  });

  it("対角は動かせない", () => {
    setCell(1, 1, 0.5);
    expect(dirty()).toBe(false);
  });

  it("捨てると適用中の行列に戻る", () => {
    setCell(0, 1, 0.25);
    discardDraft();
    expect(dirty()).toBe(false);
    expect(shown().matrix).toEqual(M);
  });

  it("元の行列がほかで替わったら、古い編集は出さない", () => {
    setCell(0, 1, 0.25);
    useCompStore.setState({ commonKey: "k2", compKey: "k2", matrix: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] });
    expect(dirty()).toBe(false);
    expect(shown().matrix[0]).toEqual([1, 0, 0]);
  });

  it("グループごとに別々に持つ", () => {
    setCell(0, 1, 0.25);
    useCompStore.setState({
      scope: "g1",
      groups: [{ id: "g1", name: "G", samples: ["s2"], own_comp: true, comp_key: "k9", panel: null }],
    });
    expect(dirty()).toBe(false);
    setCell(1, 0, 0.9);
    useCompStore.setState({ scope: null });
    expect(shown().matrix[0]![1]).toBe(0.25);
    expect(shown().matrix[1]![0]).toBe(0.1);
  });

  it("ファイルの行列・0 からの入力でも、まだ適用はしない", () => {
    takeFileMatrix(file(["X", "Y"], [[1, 0.4], [0, 1]]));
    expect(shown()).toMatchObject({ channels: ["X", "Y"], source: "file_spillover" });
    startFromZero({ channels: [{ name: "P", is_fluor: true, main: true }, { name: "P-H", is_fluor: true, main: false }] } as unknown as SampleMeta);
    expect(shown()).toMatchObject({ channels: ["P"], matrix: [[1]], source: "manual" });
    expect(calls).toHaveLength(0);
  });
});

describe("測る", () => {
  const answer = {
    channels: CH,
    matrix: [[1, 0.5, 0.05], [0.1, 1, 0.3], [0, 0, 1]],
    measured: [[1, 0.5, 0], [0, 1, 0], [0, 0, 1]],
    provenance: [["self", "measured", "file"], ["file", "self", "file"], ["file", "file", "self"]],
    qc: { ok: true, errors: [], warnings: [] },
    per_control: [],
  };

  it("同じ割り当てと設定なら、測り直さない", async () => {
    routes["POST /api/comp/estimate"] = () => ({ json: answer });
    const roles = { s1: "A", s0: "unstained", s9: "" };
    const a = await measure(null, roles, "s1");
    const b = await measure(null, { ...roles }, "s1");
    expect(b).toBe(a);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({
      controls: [{ sample_id: "s1", primary_channel: "A" }],
      unstained_sample_id: "s0",
      apply: false,
      group: null,
    });
    expect(measuredPairs(a)).toEqual([["A", "B"]]);
  });

  it("対照が無ければ測らない", async () => {
    expect(await measure(null, { s1: "" }, null)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("測った値を使って適用すると、測った残差と対照も書類に渡す", async () => {
    routes["POST /api/comp/estimate"] = () => ({ json: answer });
    routes["PUT /api/comp"] = () => ({
      json: { comp_key: "k2", common_key: "k2", qc: null, invalidated_masks: 0, applied: { s1: "k2", s2: "raw" }, not_applied: [] },
    });
    const roles = { s1: "A" };
    adoptMeasurement((await measure(null, roles, null)) as Measurement);
    expect(shown().source).toBe("merged");
    expect(await applyMatrix(roles)).toBe(true);
    const put = calls.find((c) => c.method === "PUT")!.body;
    expect(put).toMatchObject({
      expected_comp_key: "k1",
      roles,
      group: null,
      qc: answer.qc,
    });
    expect(dirty()).toBe(false);
    expect(shown().matrix).toEqual(answer.matrix);
    expect(useCompStore.getState().compKey).toBe("k2");
  });
});

describe("適用", () => {
  it("掛からなかったサンプルがあれば知らせる", async () => {
    useSessionStore.setState({ samples: [{ ...file([], []), sample_id: "s2" }] });
    routes["PUT /api/comp"] = () => ({
      json: { comp_key: "k2", common_key: "k2", qc: null, invalidated_masks: 0, not_applied: ["s2"] },
    });
    setCell(0, 1, 0.25);
    expect(await applyMatrix({})).toBe(true);
    const last = useUIStore.getState().messages.at(-1)!;
    expect(last.kind).toBe("warning");
    expect(last.detail).toBe("PE");
  });

  it("その間に補正が変わっていたら適用せず、編集は残す", async () => {
    routes["PUT /api/comp"] = () => ({ status: 409, json: { error: { code: "COMP_KEY_CONFLICT", message: "x" } } });
    routes["GET /api/comp"] = () => ({
      json: { channels: CH, matrix: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], source: "manual", comp_key: "k7", common_key: "k7" },
    });
    setCell(0, 1, 0.25);
    expect(await applyMatrix({})).toBe(false);
    expect(useCompStore.getState().compKey).toBe("k7");
    expect(dirty()).toBe(true);
    expect(shown().matrix[0]![1]).toBe(0.25);
    // もう一度押せば、いまの補正を置き換える
    routes["PUT /api/comp"] = () => ({ json: { comp_key: "k8", common_key: "k8", qc: null, invalidated_masks: 0 } });
    expect(await applyMatrix({})).toBe(true);
    expect(calls.at(-1)!.body.expected_comp_key).toBe("k7");
  });
});

describe("読み込み", () => {
  it("後から頼んだ方が残る（先の応答が遅れて届いても上書きしない）", async () => {
    let release = () => {};
    const slow = new Promise<void>((r) => (release = r));
    vi.stubGlobal("fetch", async (url: string) => {
      const g = new URL(String(url), "http://x").searchParams.get("group");
      if (g === "g1") await slow;
      return new Response(
        JSON.stringify({ channels: [g ?? "共通"], matrix: [[1]], source: "manual", comp_key: "k", common_key: "k" }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const first = useCompStore.getState().load("g1");
    await useCompStore.getState().load(null);
    release();
    await first;
    expect(useCompStore.getState()).toMatchObject({ scope: null, channels: ["共通"] });
  });

  it("グループが無くなっていたら、共通の行列を出す", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      String(url).includes("group=")
        ? new Response(JSON.stringify({ error: { code: "GROUP_NOT_FOUND", message: "x" } }), { status: 404 })
        : new Response(JSON.stringify({ channels: ["A"], matrix: [[1]], source: "manual", comp_key: "k", common_key: "k" }), {
            headers: { "content-type": "application/json" },
          }),
    );
    await useCompStore.getState().load("gone");
    expect(useCompStore.getState()).toMatchObject({ scope: null, channels: ["A"] });
    expect(useUIStore.getState().messages).toHaveLength(0);
  });
});

describe("サンプルから見た補正", () => {
  it("掛かっているか・どの行列か・使われている鍵の全部", () => {
    useCompStore.setState({
      groups: [
        { id: "g1", name: "G", samples: ["s2"], own_comp: true, comp_key: "k9", panel: null },
        { id: "g2", name: "H", samples: ["s3"], own_comp: false, comp_key: null, panel: null },
      ],
      applied: { s1: "k1", s2: "k9", s3: "raw" },
    });
    const s = useCompStore.getState();
    expect(isCompensated(s, "s1")).toBe(true);
    expect(isCompensated(s, "s3")).toBe(false);
    expect(chosenKey(s, "s2")).toBe("k9");
    expect(chosenKey(s, "s3")).toBe("k1");
    expect([...keysInUse(s)].sort()).toEqual(["k1", "k9"]);
  });
});

it("並びの違う行列を読み替える（無いマスは null）", () => {
  expect(aligned([[1, 0.4], [0.2, 1]], ["X", "Y"], ["Y", "Z", "X"])).toEqual([
    [1, null, 0.2],
    [null, null, null],
    [0.4, null, 1],
  ]);
});
