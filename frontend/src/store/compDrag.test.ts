/**
 * ドラッグ補正の確定処理（store/comp.ts の `applyCompDragEntry`）とモード切替。
 *
 * ★確かめること（要件6が本体）
 *   - 触るのは **1エントリだけ**。他のセルも他の provenance も動かさない
 *   - そのセルの出所が **manual（手入力）** になる ＝ 後から判別できる
 *     （論文で「この係数は手で合わせた」と書けること）
 *   - 適用は PUT /api/comp を1回。ドラッグ中に叩かないのは UI 側の責務なので
 *     ここでは「確定で1回だけ行く」ことを固定する
 *   - 残差は行列を手で動かした時点で古いので落とす
 *   - メモは同じ行を積み増さない
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DRAG_NOTE_PREFIX,
  applyCompDragEntry,
  useCompDragMode,
  useCompStore,
} from "./comp.ts";
import { useGateStore } from "./gates.ts";
import { useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";

interface Call {
  method: string;
  url: string;
  body: unknown;
}

let calls: Call[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  (globalThis as { fetch: unknown }).fetch = vi.fn(
    async (input: unknown, init?: { method?: string; body?: string }) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({
        method,
        url,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      if (url.includes("/api/comp") && method === "PUT") {
        return jsonResponse({
          comp_key: "newkey123456",
          qc: { ok: true, errors: [], warnings: [] },
          invalidated_masks: 3,
          warnings: [],
        });
      }
      return jsonResponse({ detail: `unrouted ${url}` }, 404);
    },
  );
  useUIStore.setState({ messages: [] });
  useGateStore.setState({ gates: [], counts: {}, selectedGateId: null, busy: false });
  useSessionStore.setState({ samples: [] });
  useCompDragMode.setState({ enabled: false });
});

afterEach(() => {
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

const CH = ["A488", "PE", "PerCP", "BV711"];

function eye(n: number): number[][] {
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => (i === j ? 1 : 0)),
  );
}

function seedApplied(): void {
  const matrix = [
    [1, 0.5741, 0.0664, 0.0102],
    [0.0212, 1, 0.2413, 0.1876],
    [0.0009, 0.0331, 1, 2.8612],
    [0.0004, 0.0027, 0.0885, 1],
  ];
  useCompStore.setState({
    channels: [...CH],
    matrix: matrix.map((r) => [...r]),
    provenance: [
      ["self", "measured", "measured", "file"],
      ["file", "self", "measured", "file"],
      ["file", "file", "self", "measured"],
      ["file", "file", "file", "self"],
    ],
    source: "merged",
    notes: "単染色から再計算",
    compKey: "oldkey",
    qc: null,
    scope: null,
    groups: [],
    busy: false,
  });
}

describe("useCompDragMode", () => {
  it("トグルできる（ゲート作図との排他はこのフラグ1つで決まる）", () => {
    expect(useCompDragMode.getState().enabled).toBe(false);
    useCompDragMode.getState().toggle();
    expect(useCompDragMode.getState().enabled).toBe(true);
    useCompDragMode.getState().setEnabled(false);
    expect(useCompDragMode.getState().enabled).toBe(false);
  });
});

describe("applyCompDragEntry", () => {
  it("★1エントリだけ書き換え、そのセルの出所を manual にする", async () => {
    seedApplied();
    const base = useCompStore.getState().matrix.map((r) => [...r]);
    const key = await applyCompDragEntry({
      channels: [...CH],
      baseMatrix: base,
      row: 2, // PerCP が送り出す
      col: 3, // BV711 が受ける
      value: 2.42,
      before: 2.8612,
    });
    expect(key).toBe("newkey123456");

    // PUT は1回だけ（★ドラッグ中は1回も行かない、離して1回）
    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(1);
    const body = puts[0].body as {
      channels: string[];
      matrix: number[][];
      source: string;
      provenance: string[][];
      notes: string;
      qc: unknown;
    };

    expect(body.channels).toEqual(CH);
    expect(body.source).toBe("manual");
    expect(body.matrix[2][3]).toBe(2.42);
    // 他のセルは1つも動いていない
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        if (i === 2 && j === 3) continue;
        expect(body.matrix[i][j]).toBe(base[i][j]);
      }
    }
    // 出所は当該セルだけ manual。他は元のまま（行ごと置換しない）
    expect(body.provenance[2][3]).toBe("manual");
    expect(body.provenance[2][2]).toBe("self");
    expect(body.provenance[0][1]).toBe("measured");
    expect(body.provenance[3][0]).toBe("file");
    // 残差は持ち越さない
    expect(body.qc).toBeNull();
  });

  it("読み込んである行列も、適用したものに揃う", async () => {
    seedApplied();
    await applyCompDragEntry({
      channels: [...CH],
      baseMatrix: useCompStore.getState().matrix.map((r) => [...r]),
      row: 0,
      col: 1,
      value: 0.61,
      before: 0.5741,
    });
    const s = useCompStore.getState();
    expect(s.compKey).toBe("newkey123456");
    expect(s.source).toBe("manual");
    expect(s.matrix[0][1]).toBe(0.61);
    expect(s.provenance?.[0][1]).toBe("manual");
    expect(s.busy).toBe(false);
  });

  it("メモに1行だけ足し、同じ行を積み増さない", async () => {
    seedApplied();
    const call = (v: number) =>
      applyCompDragEntry({
        channels: [...CH],
        baseMatrix: useCompStore.getState().matrix.map((r) => [...r]),
        row: 2,
        col: 3,
        value: v,
        before: useCompStore.getState().matrix[2][3],
      });
    await call(2.4);
    await call(2.5);
    const notes = useCompStore.getState().notes.split("\n");
    expect(notes[0]).toBe("単染色から再計算");
    expect(notes.filter((l) => l.startsWith(DRAG_NOTE_PREFIX))).toHaveLength(1);
    expect(notes[notes.length - 1]).toContain("PerCP → BV711 = 2.5000");
    expect(notes[notes.length - 1]).toContain("手入力");
  });

  it("★別の組を合わせても、前の組のメモは消えない（手で動かした記録は残す）", async () => {
    seedApplied();
    const drag = (row: number, col: number, value: number) =>
      applyCompDragEntry({
        channels: [...CH],
        baseMatrix: useCompStore.getState().matrix.map((r) => [...r]),
        row,
        col,
        value,
        before: useCompStore.getState().matrix[row][col],
      });
    await drag(2, 3, 2.42);   // PerCP → BV711
    await drag(0, 1, 0.61);   // A488 → PE（別の組）
    const notes = useCompStore.getState().notes.split("\n");
    // ★行列と provenance は両方とも残るのに、以前はメモだけ後勝ちで消えていた
    expect(notes.filter((l) => l.startsWith(DRAG_NOTE_PREFIX))).toHaveLength(2);
    expect(notes.some((l) => l.includes("PerCP → BV711 = 2.4200"))).toBe(true);
    expect(notes.some((l) => l.includes("A488 → PE = 0.6100"))).toBe(true);
    expect(notes[0]).toBe("単染色から再計算");
    const s = useCompStore.getState();
    expect(s.provenance?.[2][3]).toBe("manual");
    expect(s.provenance?.[0][1]).toBe("manual");
    // 同じ組をもう一度動かしたときだけ、その組の行が置き換わる（増えない）
    await drag(2, 3, 2.5);
    const after = useCompStore.getState().notes.split("\n");
    expect(after.filter((l) => l.startsWith(DRAG_NOTE_PREFIX))).toHaveLength(2);
    expect(after.some((l) => l.includes("PerCP → BV711 = 2.5000"))).toBe(true);
    expect(after.some((l) => l.includes("A488 → PE = 0.6100"))).toBe(true);
  });

  it("★無補正から始めても『手入力』は本当に触った1個だけ（他は既定）", async () => {
    useCompStore.setState({
      channels: [],
      matrix: [],
      provenance: null,
      source: "none",
      notes: "",
      compKey: "raw",
      scope: null,
      groups: [],
    });
    await applyCompDragEntry({
      channels: [...CH],
      baseMatrix: eye(4),
      row: 2,
      col: 3,
      value: 2.86,
      before: 0,
    });
    const body = calls.find((c) => c.method === "PUT")!.body as {
      matrix: number[][];
      provenance: string[][];
    };
    expect(body.matrix[2][3]).toBe(2.86);
    expect(body.matrix[0][0]).toBe(1);
    expect(body.matrix[0][1]).toBe(0);
    expect(body.provenance[2][3]).toBe("manual");
    expect(body.provenance[1][1]).toBe("self");
    // ★ここが要件6の肝: 触っていない 0 を manual にしない（埋もれる）
    expect(body.provenance[0][1]).toBe("default");
    const manual = body.provenance.flat().filter((v) => v === "manual");
    expect(manual).toHaveLength(1);
  });

  it("出所の記録が無くても、ファイルの行列から始めたなら、ほかのマスは「ファイル」", async () => {
    useCompStore.setState({
      channels: [...CH],
      matrix: eye(4),
      provenance: null,
      source: "file_spillover",
      notes: "",
      compKey: "k",
      scope: null,
      groups: [],
    });
    await applyCompDragEntry({ channels: [...CH], baseMatrix: eye(4), row: 0, col: 1, value: 0.3, before: 0 });
    const body = calls.find((c) => c.method === "PUT")!.body as { provenance: string[][] };
    expect(body.provenance[0]).toEqual(["self", "manual", "file", "file"]);
  });

  it("チャネル順が違う provenance は引き継がない（ずれた出所を書かない）", async () => {
    seedApplied();
    useCompStore.setState({ channels: ["PE", "A488", "PerCP", "BV711"] });
    await applyCompDragEntry({
      channels: [...CH],
      baseMatrix: eye(4),
      row: 1,
      col: 0,
      value: 0.02,
      before: 0,
    });
    const body = calls.find((c) => c.method === "PUT")!.body as {
      provenance: string[][];
    };
    expect(body.provenance[1][0]).toBe("manual");
    // 引き継がない = 対角 self / 非対角 default（出所の記録なし）
    expect(body.provenance[0][0]).toBe("self");
    expect(body.provenance[0][1]).toBe("default");
  });

  it("行/列が範囲外なら何も送らない", async () => {
    seedApplied();
    const key = await applyCompDragEntry({
      channels: [...CH],
      baseMatrix: eye(4),
      row: 9,
      col: 0,
      value: 1,
      before: 0,
    });
    expect(key).toBeNull();
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });
});
