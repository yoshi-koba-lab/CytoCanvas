/**
 * 書類を開く・戻す・保存する手順（store/document.ts と store/persist.ts）。
 *
 * ★作業が消えないこと、が一番大事な約束。再読込・サーバの再起動・別の書類を開く・
 *   新規、のどれでも、画面に組んだものが残るか戻せることを確かめる。
 * ★手順はモジュールの中に状態を持つので、テストごとに読み込み直す。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Gate, Layout } from "../api/types.ts";
import { FakeServer, sample } from "../test/fakeServer.ts";

let srv: FakeServer;
const realFetch = globalThis.fetch;

beforeEach(() => {
  srv = new FakeServer();
  (globalThis as { fetch: unknown }).fetch = srv.fetch;
  vi.resetModules();
});
afterEach(async () => {
  // 開いた画面を閉じる。閉じ忘れると、遅れて送る分が次のテストのサーバに届く
  for (const close of pages.splice(0)) await close();
  srv.closePages();
  (globalThis as { fetch: unknown }).fetch = realFetch;
  vi.useRealTimers();
});

const pages: (() => Promise<void>)[] = [];

/** 画面を開いた（＝ページを読み込んだ）のと同じ。 */
async function openPage() {
  vi.resetModules();
  const [doc, persist, layout, session, display, gates, ui, view, labels, history] =
    await Promise.all([
      import("./document.ts"),
      import("./persist.ts"),
      import("./layout.ts"),
      import("./session.ts"),
      import("./display.ts"),
      import("./gates.ts"),
      import("./ui.ts"),
      import("./view.ts"),
      import("./labels.ts"),
      import("./history.ts"),
    ]);
  pages.push(persist.disarmPersist);
  await doc.boot();
  await persist.flushPersist();
  return {
    ...doc,
    flush: persist.flushPersist,
    layout: () => layout.useLayoutStore.getState(),
    session: () => session.useSessionStore.getState(),
    display: () => display.useDisplayStore.getState(),
    gates: () => gates.useGateStore.getState(),
    ui: () => ui.useUIStore.getState(),
    view: () => view.useViewStore.getState(),
    labels: () => labels.useLabelStore.getState(),
    history: () => history.useHistoryStore.getState(),
    state: () => doc.useDocumentStore.getState(),
  };
}
type Page = Awaited<ReturnType<typeof openPage>>;

const P1 = {
  id: "g1",
  name: "P1",
  type: "rect",
  parent: null,
  channels: ["FSC-A", "SSC-A"],
  xmin: 0,
  xmax: 1,
  ymin: 0,
  ymax: 1,
} as unknown as Gate;

/** タイルは、母集団の名前で見分ける。 */
const layoutOf = (...pops: string[]): Layout =>
  ({
    id: "L1",
    name: "ワークシート1",
    cols: 1,
    tile_w: 420,
    auto_arrange: true,
    tiles: pops.map((gate_id, i) => ({ id: `t${i}`, x: "FSC-A", y: "SSC-A", kind: "density", gate_id })),
  }) as unknown as Layout;

const pops = (p: Page) => p.layout().tiles.map((t) => t.gateId);
const messages = (p: Page) => p.ui().messages.map((m) => m.text);
const files = (...ids: string[]) => {
  for (const id of ids) srv.files.set(`/data/exp/${id}.fcs`, sample(id));
};

describe("起動", () => {
  it("何も開いていなければ、開始画面の材料を取る", async () => {
    srv.autosaves.set("a1", {
      doc: { ...structuredClone(srv.doc), samples: [sample("s1")] },
      path: null,
      unsaved: true,
    });
    const p = await openPage();
    expect(p.state().phase).toBe("ready");
    expect(p.session().samples).toHaveLength(0);
    expect(p.state().start?.autosaves).toHaveLength(1);
    // 何も無い画面の状態は送らない（前回の続きを空で潰さない）
    expect(srv.calls("PUT /api/session/client")).toHaveLength(0);
  });

  it("★開いている書類があれば、画面をそのまま映す。映しただけでは「未保存」にならない", async () => {
    srv.doc = {
      ...srv.doc,
      samples: [sample("s1"), sample("s2")],
      gates: [P1],
      layout: layoutOf("図1", "図2"),
      displays: { "APC-A": { type: "logicle", T: 262144, W: 0.7, M: 4.5, A: 0 } },
      ranges: { "FSC-A": [0.1, 0.8] },
      ui: { view: { sample: "s2", center: "layout", tile: "t1", tab: "gates" } },
    };
    const p = await openPage();
    expect(pops(p)).toEqual(["図1", "図2"]);
    expect(p.layout().selectedId).toBe("t1");
    expect(p.session().activeSampleId).toBe("s2");
    expect(p.gates().gates.map((g) => g.id)).toEqual(["g1"]);
    expect(p.display().specs["APC-A"]).toMatchObject({ type: "logicle", W: 0.7 });
    // 保存に無いチャネルには既定が入る（散乱光はリニア）
    expect(p.display().specs["FSC-A"].type).toBe("linear");
    expect(p.display().fixedRanges).toEqual({ "FSC-A": [0.1, 0.8] });
    expect(p.ui().panelTab).toBe("gates");
    expect(srv.unsaved).toBe(false);
  });

  it("並びの無い書類は、選んでいるサンプルのグループで使うゲートだけで組む", async () => {
    const group = (id: string, ...samples: string[]) =>
      ({ id, name: id, samples, own_comp: false, comp_key: null, panel: null });
    srv.doc = {
      ...srv.doc,
      samples: [sample("s1"), sample("s2")],
      groups: [group("a", "s1"), group("b", "s2")],
      gates: [
        { ...P1, only_group: "a" },
        { ...P1, id: "g2", channels: ["APC-A", "SSC-A"], only_group: "b" },
      ],
      ui: { view: { sample: "s2" } },
    };
    const p = await openPage();
    expect(p.layout().tiles.map((t) => [t.xChannel, t.overlayGateIds])).toEqual([["APC-A", ["g2"]]]);
  });

  it("サーバの準備が遅れても、つながったら映す", async () => {
    srv.doc.samples = [sample("s1")];
    srv.doc.layout = layoutOf("図1");
    srv.down = true;
    setTimeout(() => {
      srv.down = false;
    }, 300);
    const p = await openPage();
    expect(pops(p)).toEqual(["図1"]);
    expect(messages(p)).toEqual([]);           // 待っている間に赤い通知を出さない
  });
});

describe("開く", () => {
  it("フォルダを開くと、1本ずつ開いて最初の図を組む", async () => {
    files("s1", "s2", "s3");
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    await p.flush();
    expect(p.session().samples.map((s) => s.sample_id)).toEqual(["s1", "s2", "s3"]);
    expect(p.session().activeSampleId).toBe("s1");
    expect(p.layout().tiles.length).toBeGreaterThan(0);
    expect(p.layout().autoBuilt).toBe(true);
    expect(srv.calls("POST /api/session/open")).toHaveLength(3);
    // 開いただけなら「未保存」ではない
    expect(srv.unsaved).toBe(false);
    expect(p.state().busy).toBeNull();
  });

  it("読めないものがあっても、残りは開く。まとめて1件で知らせる", async () => {
    files("s1", "s3");
    const bad = "/data/exp/s2.fcs";
    const p = await openPage();
    const real = srv.fetch;
    (globalThis as { fetch: unknown }).fetch = async (u: unknown, i?: { method?: string; body?: string }) => {
      if (String(u).endsWith("/api/session/scan")) {
        return new Response(
          JSON.stringify({
            files: ["s1", "s2", "s3"].map((n) => ({ path: `/data/exp/${n}.fcs`, name: `${n}.fcs`, size: 1 })),
          }),
        );
      }
      return real(u, i);
    };
    await p.openPaths(["/data/exp"]);
    expect(p.session().samples.map((s) => s.sample_id)).toEqual(["s1", "s3"]);
    const err = p.ui().messages.filter((m) => m.kind === "error");
    expect(err).toHaveLength(1);
    expect(err[0].detail).toContain(bad.split("/").pop());
  });

  it("FCS は、いまの書類に足す（組んだ図も選んでいるサンプルも動かさない）", async () => {
    srv.doc.samples = [sample("s1")];
    srv.doc.layout = layoutOf("図1");
    files("s9");
    const p = await openPage();
    await p.openPaths(["/data/exp/s9.fcs"]);
    expect(p.session().samples.map((s) => s.sample_id)).toEqual(["s1", "s9"]);
    expect(p.session().activeSampleId).toBe("s1");
    expect(pops(p)).toEqual(["図1"]);
  });

  it("途中でやめられる。開いた分は残る", async () => {
    files("s1", "s2", "s3");
    const p = await openPage();
    const stop = p.useDocumentStore.subscribe((s) => {
      if (s.busy?.done === 1) s.busy.cancel?.();
    });
    await p.openPaths(["/data/exp"]);
    stop();
    expect(p.session().samples.map((s) => s.sample_id)).toEqual(["s1", "s2"]);
  });

  it("全部のファイルに付く注意は、1件にまとめる", async () => {
    files("s1", "s2");
    for (const m of srv.files.values()) m.warnings = ["装置の設定"];
    srv.files.get("/data/exp/s2.fcs")!.warnings.push("件数が違う");
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    expect(p.ui().messages.map((m) => [m.text, m.detail])).toEqual([
      ["s2: 件数が違う", null],
      ["装置の設定（2 サンプル）", null],
    ]);
  });

  it("何も見つからなければ理由を出す", async () => {
    const p = await openPage();
    await p.openPaths(["/data/none"]);
    expect(p.ui().messages[0].kind).toBe("error");
    expect(p.session().samples).toHaveLength(0);
  });
});

describe("変えたものが残る", () => {
  it("★タイル・軸・配色を変えて再読込しても、そのまま戻る", async () => {
    files("s1");
    const a = await openPage();
    await a.openPaths(["/data/exp"]);
    a.layout().addTile({ gateId: "足した図", xChannel: "APC-A", yChannel: "SSC-A" });
    a.display().setSpec("APC-A", { type: "logicle", T: 262144, W: 1, M: 4.5, A: 0 });
    a.display().setPlot({ colormap: "viridis" });
    await a.flush();
    expect(srv.unsaved).toBe(true);
    const before = a.layout().tiles;

    const b = await openPage();                       // 再読込
    expect(b.layout().tiles).toEqual(before);
    expect(b.layout().autoBuilt).toBe(false);
    expect(b.display().specs["APC-A"]).toMatchObject({ type: "logicle", W: 1 });
    expect(b.display().plot.colormap).toBe("viridis");
    // 再読込しただけで「保存済み」に化けない
    expect(srv.unsaved).toBe(true);
  });

  it("変わった項目だけを送る", async () => {
    files("s1");
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    await p.flush();
    srv.log = [];
    p.layout().setTileSize(333);
    await p.flush();
    const [body] = srv.calls("PUT /api/session/client");
    expect(Object.keys(body)).toEqual(["layout"]);
    srv.log = [];
    await p.flush();
    expect(srv.log).toHaveLength(0);                  // 変わっていなければ送らない
  });

  it("つながらない間の変更は、つながったら送り直す", async () => {
    files("s1");
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    await p.flush();
    srv.down = true;
    p.layout().setTileSize(333);
    expect(await p.flush()).toBe(false);
    await p.refreshStatus();
    expect(p.ui().backendOnline).toBe(false);
    srv.down = false;
    await p.refreshStatus();
    await p.flush();
    expect(srv.doc.layout?.tile_w).toBe(333);
    expect(p.ui().backendOnline).toBe(true);
  });
});

describe("サーバが起動し直した", () => {
  it("★自動保存から戻し、画面側の新しい変更は残す", async () => {
    files("s1");
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    p.layout().addTile({ gateId: "保存された図" });
    await p.flush();
    await p.refreshStatus();
    srv.restart();
    p.layout().addTile({ gateId: "まだ送っていない図" });  // 落ちている間の操作
    await p.refreshStatus();
    await p.flush();
    expect(p.session().samples.map((s) => s.sample_id)).toEqual(["s1"]);
    expect(pops(p)).toContain("まだ送っていない図");
    expect(srv.doc.samples).toHaveLength(1);
    expect(srv.doc.layout?.tiles?.map((t) => t.gate_id)).toContain("まだ送っていない図");
    expect(messages(p).join()).toContain("直前の状態に戻しました");
    expect(p.state().busy).toBeNull();
  });

  it("戻せないときは、開始画面に戻って理由を出す", async () => {
    files("s1");
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    await p.flush();
    await p.refreshStatus();
    srv.restart();
    srv.autosaves.clear();
    await p.refreshStatus();
    expect(p.session().samples).toHaveLength(0);
    expect(p.ui().messages[0].kind).toBe("error");
  });
});

describe("別の書類に替える", () => {
  const other = () => ({
    ...structuredClone(new FakeServer().doc),
    samples: [sample("s1", ["FSC-A", "SSC-A", "PE-A"])],  // 前と同じ名前のサンプル
    layout: layoutOf("別の図"),
  });

  it("★ワークシートを開いても、前の作業に戻れる", async () => {
    files("s1");
    srv.worksheets.set("/ws/b.facsws", other());
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    p.layout().addTile({ gateId: "前の図" });
    const epoch = p.state().epoch;
    await p.openPaths(["/ws/b.facsws"]);
    expect(pops(p)).toEqual(["別の図"]);
    // 同じ名前のサンプルでも、画面は作り直す
    expect(p.state().epoch).toBeGreaterThan(epoch);
    expect(p.session().samples[0].channels.map((c) => c.name)).toContain("PE-A");
    expect(p.display().specs["APC-A"]).toBeUndefined();

    const back = p.ui().messages.find((m) => m.action);
    expect(back?.action?.label).toBe("前の作業に戻る");
    back?.action?.run();
    await vi.waitFor(() => expect(pops(p)).toContain("前の図"));
  });

  it("手を入れていない書類からの切り替えでは、何も言わない", async () => {
    srv.doc.samples = [sample("s1")];
    srv.doc.layout = layoutOf("図1");
    srv.worksheets.set("/ws/b.facsws", other());
    const p = await openPage();
    await p.openWorksheet("/ws/b.facsws");
    expect(messages(p)).toEqual([]);
  });

  it("★開いた直後から操作を続けても、「ここまでは保存済み」は先に届く", async () => {
    srv.worksheets.set("/ws/b.facsws", other());
    const p = await openPage();
    await p.openWorksheet("/ws/b.facsws");
    for (let i = 0; i < 4; i++) {
      p.layout().setTileSize(300 + i);
      await new Promise((r) => setTimeout(r, 20));
    }
    const saved = srv.calls("PUT /api/session/client").filter((b) => b.baseline);
    expect(saved.map((b) => (b.layout as Layout).tile_w)).toEqual([420]);   // 開いた時点のまま
    await p.flush();
    expect(srv.doc.layout?.tile_w).toBe(303);
    expect(srv.unsaved).toBe(true);
  });

  it("★開けなかったら、いまの書類を使い続けられる（以後の変更も預かる）", async () => {
    files("s1");
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    p.layout().addTile({ gateId: "前の図" });
    await p.openPaths(["/ws/無い.facsws"]);
    expect(p.ui().messages[0].kind).toBe("error");
    expect(pops(p)).toContain("前の図");
    p.layout().setTileSize(345);
    await p.flush();
    expect(srv.doc.layout?.tile_w).toBe(345);
  });

  it("新規にすると開始画面になり、前の作業は「前回の続き」に出る", async () => {
    files("s1");
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    p.layout().addTile({ gateId: "前の図" });
    await p.newDocument();
    expect(p.session().samples).toHaveLength(0);
    expect(p.layout().tiles).toHaveLength(0);
    expect(p.state().start?.autosaves.some((a) => a.unsaved && a.n_samples === 1)).toBe(true);
    expect(messages(p)).toEqual([]);
  });

  it("★新規の後に開いた FCS に、前の書類の軸や名前が付かない", async () => {
    files("s1");
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    p.display().setSpec("APC-A", { type: "logicle", T: 262144, W: 1, M: 4.5, A: 0 });
    p.labels().setTarget("APC-A", "CD4", "global", null);
    await p.labels().flush();
    await p.newDocument();
    await p.openPaths(["/data/exp"]);
    expect(p.display().specs["APC-A"].type).toBe("log");
    expect(p.labels().labelFor("APC-A", "s1")).toBe("APC-A");
  });
});

describe("保存", () => {
  it("場所が決まっていなければ聞く", async () => {
    files("s1");
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    await p.save();
    expect(p.state().dialog).toBe("save");
    expect(srv.calls("POST /api/workspace/save")).toHaveLength(0);
  });

  it("★2回目からは、同じ場所に同じ入れ方で上書きする。直前の変更も入る", async () => {
    files("s1");
    const p = await openPage();
    await p.openPaths(["/data/exp"]);
    expect(await p.saveTo("/ws/a", false)).toBe(true);
    expect(p.state().status?.workspace_path).toBe("/ws/a.fcsws.json");
    expect(p.state().dialog).toBeNull();
    p.layout().addTile({ gateId: "保存の直前" });        // まだ送っていない
    await p.save();
    const [, body] = srv.calls("POST /api/workspace/save");
    expect(body).toMatchObject({ path: "/ws/a.fcsws.json", embed_fcs: false });
    expect(srv.worksheets.get("/ws/a.fcsws.json")?.layout?.tiles?.map((t) => t.gate_id)).toContain(
      "保存の直前",
    );
    await p.refreshStatus();
    expect(p.state().status?.unsaved).toBe(false);
  });
});

describe("画面を2枚開いた", () => {
  async function two() {
    files("s1", "s2");
    const a = await openPage();
    await a.openPaths(["/data/exp"]);
    await a.flush();
    const b = await openPage();
    return { a, b };
  }

  it("★片方で変えたら、もう片方は読み直してから使う（古い配置で上書きしない）", async () => {
    const { a, b } = await two();
    b.layout().addTile({ xChannel: "APC-A", yChannel: "SSC-A", mode: "density" });
    await b.flush();
    expect(srv.doc.layout?.tiles).toHaveLength(2);
    a.session().setActiveSample("s2");
    await a.refreshStatus();                       // 窓を切り替えて戻った
    expect(a.layout().tiles).toHaveLength(2);
    expect(a.session().activeSampleId).toBe("s2"); // 見ている場所は動かさない
    a.layout().addTile({ xChannel: "APC-A", yChannel: "FSC-A", mode: "density" });
    await a.flush();
    expect(srv.doc.layout?.tiles).toHaveLength(3);
  });

  it("もう1枚開いただけでは、読み直さない", async () => {
    const { a, b } = await two();
    const epoch = a.state().epoch;
    b.session().setActiveSample("s2");
    await b.flush();
    await a.refreshStatus();
    expect(a.state().epoch).toBe(epoch);
    expect(a.session().activeSampleId).toBe("s1");
  });

  it("★片方で別の書類を開いた後、もう片方の変更は混ざらない", async () => {
    const { a, b } = await two();
    srv.worksheets.set("/data/ws/w.facsws", {
      ...structuredClone(srv.doc),
      samples: [sample("s9")],
      layout: layoutOf("保存した図"),
    });
    await b.openWorksheet("/data/ws/w.facsws");
    await b.refreshStatus();
    a.layout().addTile({ xChannel: "APC-A", yChannel: "SSC-A", mode: "density" });
    expect(await a.flush()).toBe(false);           // 断られる
    expect(srv.doc.layout?.tiles?.map((t) => t.gate_id)).toEqual(["保存した図"]);
    await a.refreshStatus();
    expect(pops(a)).toEqual(["保存した図"]);
    expect(a.session().samples.map((s) => s.sample_id)).toEqual(["s9"]);
    expect(messages(a)).toEqual([]);
  });

  it("片方で全部閉じたら、もう片方も開始画面になる", async () => {
    const { a, b } = await two();
    await b.newDocument();
    await a.refreshStatus();
    expect(a.session().samples).toHaveLength(0);
    expect(a.state().start?.autosaves).toHaveLength(1);
  });
});
