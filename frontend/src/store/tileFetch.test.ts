/** まとめ取り（store/tileFetch.ts）: 並びと、1枚だけの失敗。 */
import { afterEach, describe, expect, it } from "vitest";
import type { GridRequest, HistogramRequest, PlateRequest } from "../api/types.ts";
import { fetchPlots, fetchTiles } from "./tileFetch.ts";
import type { TileRequest } from "./tileFetch.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const grid = (sample_id: string): TileRequest => ({ kind: "grid", req: { sample_id } as GridRequest });
const hist = (sample_id: string): TileRequest => ({ kind: "hist", req: { sample_id } as HistogramRequest });

function serve(fn: (path: string, body: Record<string, unknown>) => unknown): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    calls.push(url);
    return new Response(JSON.stringify(fn(url, JSON.parse(init.body))), { status: 200 });
  }) as unknown as typeof fetch;
  return calls;
}

describe("fetchPlots", () => {
  it("当てはめは、土台にだけ頼む", async () => {
    const asked: Record<string, unknown>[] = [];
    serve((_path, body) => {
      asked.push(body);
      return { bins: 1, range: [0, 1], counts: [3], ...(body.model ? { fit: { kind: "cycle", problem: "山が見つかりません" } } : {}) };
    });
    const base = { kind: "hist", req: { sample_id: "a", model: { kind: "cycle" } } } as unknown as TileRequest;
    const [d] = await fetchPlots([{ base, layers: [{ id: "b|", sampleId: "b", gateId: null }] }]);
    expect(asked.map((q) => [q.sample_id, q.model])).toEqual([["a", { kind: "cycle" }], ["b", undefined]]);
    expect(d!.hist!.fit).toMatchObject({ problem: "山が見つかりません" });
    expect(d!.layers![0]!.hist!.fit).toBeUndefined();
  });
});

describe("fetchTiles", () => {
  it("2次元は1回にまとめ、結果は頼んだ順に返す", async () => {
    const calls = serve((path, body) =>
      path.endsWith("/grids")
        ? { results: (body.items as { sample_id: string }[]).map((x) => ({ ok: true, bins: 1, id: x.sample_id })) }
        : { id: body.sample_id },
    );
    const out = await fetchTiles([grid("a"), hist("b"), grid("c")]);
    expect(calls.sort()).toEqual(["/api/plot/grids", "/api/plot/histogram"]);
    expect(out.map((r) => (r.ok ? [r.kind, (r.res as unknown as { id: string }).id] : null))).toEqual([
      ["grid", "a"], ["hist", "b"], ["grid", "c"],
    ]);
  });

  it("枚数が多ければ分けて頼む（並びは同じ）", async () => {
    const calls = serve((_path, body) => ({
      results: (body.items as { sample_id: string }[]).map((x) => ({ ok: true, id: x.sample_id })),
    }));
    const ids = Array.from({ length: 70 }, (_, i) => `s${i}`);
    const out = await fetchTiles(ids.map(grid));
    expect(calls).toHaveLength(3);
    expect(out.map((r) => (r.ok ? (r.res as unknown as { id: string }).id : null))).toEqual(ids);
  });

  it("1枚の失敗は、その1枚だけの理由になる", async () => {
    serve(() => ({
      results: [{ ok: false, error: { code: "UNKNOWN_CHANNEL", message: "チャネルが無い" } }, { ok: true, bins: 1 }],
    }));
    const [a, b] = await fetchTiles([grid("a"), grid("b")]);
    expect(a.ok ? null : a.error.userMessage).toBe("チャネルが無い");
    expect(b.ok).toBe(true);
  });

  it("つながらなければ、全部の札に出す。中断は中断として投げる", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const out = await fetchTiles([grid("a"), hist("b")]);
    expect(out.map((r) => (r.ok ? "" : r.error.kind))).toEqual(["network", "network"]);
    globalThis.fetch = (async () => {
      throw new DOMException("x", "AbortError");
    }) as unknown as typeof fetch;
    await expect(fetchTiles([grid("a")])).rejects.toMatchObject({ kind: "aborted" });
  });
});

describe("fetchPlots", () => {
  const layer = (sampleId: string, gateId: string | null = null) => ({ id: `${sampleId}|${gateId ?? ""}`, sampleId, gateId });

  it("重ねるものは、土台で決まった範囲で、サンプルと集団だけを替えて取る", async () => {
    const asked: Record<string, unknown>[] = [];
    serve((_path, body) => {
      asked.push(body);
      return { bins: 2, range: [0.1, 0.7], counts: [body.sample_id === "a" ? 5 : 9, 1] };
    });
    const base: TileRequest = { kind: "hist", req: { sample_id: "a", gate_id: "g", channel: "PE-A", bins: 2 } as HistogramRequest };
    const [d] = await fetchPlots([{ base, layers: [layer("b", "g"), layer("a")] }]);
    expect(asked.map((r) => [r.sample_id, r.gate_id, r.range])).toEqual([
      ["a", "g", undefined], ["b", "g", [0.1, 0.7]], ["a", null, [0.1, 0.7]],
    ]);
    expect(d!.hist!.counts).toEqual([5, 1]);
    expect(d!.layers!.map((l) => [l.id, l.hist!.counts[0]])).toEqual([["b|g", 9], ["a|", 5]]);
  });

  it("プレートは、細胞の番号をウェルごとに分ける。重ねるものは頼まない", async () => {
    const calls = serve(() => ({
      rows: 1, cols: 3, counts: [2, 0, 1], sorted: [2, 1, 1], values: [0.2, null, 0.5], events: [4, 9, 7], range: [0, 1], off: [0, 3],
    }));
    const base: TileRequest = { kind: "plate", req: { sample_id: "a", gate_id: null, channel: "PE-A" } as PlateRequest };
    const [d] = await fetchPlots([{ base, layers: [layer("b")] }]);
    expect(calls).toEqual(["/api/plot/plate"]);
    expect(d).toMatchObject({ grid: null, hist: null, err: null, layers: [] });
    expect(d!.plate).toMatchObject({ events: [[4, 9], [], [7]], sorted: [2, 1, 1], above: [3, 0] });
  });

  it("2次元は、色を頼まずに件数だけ。土台が取れなければ重ねるものも頼まない", async () => {
    // 件数 [3] を、サーバと同じ形（uint16 を zlib で縮めて base64）にしたもの
    const zip = new Blob([new Uint16Array([3])]).stream().pipeThrough(new CompressionStream("deflate"));
    const packed = btoa(String.fromCharCode(...new Uint8Array(await new Response(zip).arrayBuffer())));
    const asked: Record<string, unknown>[][] = [];
    serve((_path, body) => {
      const items = body.items as Record<string, unknown>[];
      asked.push(items);
      return { results: items.map((x) => (x.sample_id === "bad"
        ? { ok: false, error: { code: "X", message: "だめ" } }
        : { ok: true, bins: 1, x_range: [0, 1], y_range: [0, 0.5], n_events: 3, grid: packed, rank: null })) };
    });
    const req = { rank: true, z: { channel: "SSC-A" }, x: { channel: "A" }, y: { channel: "B" } };
    const job = (sample_id: string) => ({
      base: { kind: "grid", req: { ...req, sample_id } } as unknown as TileRequest, layers: [layer("other")],
    });
    const out = await fetchPlots([job("bad"), job("a")]);
    expect(asked[1]).toEqual([{
      rank: false, sample_id: "other", gate_id: null, x: { channel: "A", range: [0, 1] }, y: { channel: "B", range: [0, 0.5] },
    }]);
    expect(out[0]).toMatchObject({ err: "だめ", grid: null });
    expect(out[1]).toMatchObject({ err: null, colored: "SSC-A", layers: [{ id: "other|" }] });
    expect([...out[1]!.layers![0]!.grid!.counts]).toEqual([3]);
  });
});
