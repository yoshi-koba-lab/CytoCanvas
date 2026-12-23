/**
 * 統合 Undo/Redo（store/history.ts）。
 *
 * ★ここが壊れると「最後にやったこと」が黙って戻らなくなる／二重に戻る。
 *   検証すること:
 *     1. 深さ5（超えたら古いものから捨てる）
 *     2. 種類混在（server / layout）でも「最後にやったこと」の順で戻る
 *     3. input / textarea / select / contenteditable に入力中はショートカットを無視
 *     4. メモリ: 履歴にイベントデータが入らない（数KBで収まる）
 *     5. バックエンド未実装（404）でも落ちず、サーバ操作の段を積まない
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HISTORY_LIMIT,
  HISTORY_LOG_LIMIT,
  capPerKind,
  isTypingTarget,
  labelOfMutation,
  redoEntry,
  shortcutAction,
  undoEntry,
  useHistoryStore,
} from "./history.ts";
import type { HistoryEntry } from "./history.ts";
import { useLayoutStore } from "./layout.ts";
import { DEFAULT_TILE_W, emptyTile } from "../layout/tiles.ts";
import { useGateStore } from "./gates.ts";
import { useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";

// ---------------------------------------------------------------------------
// fetch のスタブ。/api/history/* とドキュメント取り直し（GET）だけ答える。
// ★実バックエンドには触らない（8777 を使わない）。
// ---------------------------------------------------------------------------
interface Call {
  method: string;
  url: string;
}

let calls: Call[] = [];
/** パスごとの応答。null を入れると 404 を返す。 */
let routes: Record<string, unknown | null> = {};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function installFetch(): void {
  const stub = vi.fn(async (input: unknown, init?: { method?: string }) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url });
    const key = url.replace(/^https?:\/\/[^/]+/, "");
    for (const [path, body] of Object.entries(routes)) {
      if (key.startsWith(path)) {
        if (body === null) return jsonResponse({ detail: "not found" }, 404);
        return jsonResponse(body);
      }
    }
    return jsonResponse({ detail: `unrouted ${key}` }, 404);
  });
  (globalThis as { fetch: unknown }).fetch = stub;
}

/** サーバ側履歴が「有る」構成。 */
function serverOk(): void {
  routes = {
    "/api/history/undo": { ok: true, label: "サーバ側", approx_bytes: 512 },
    "/api/history/redo": { ok: true, label: "サーバ側", approx_bytes: 512 },
    "/api/history": { can_undo: true, can_redo: false, approx_bytes: 512 },
    "/api/gates": { gates: [], order: [] },
    "/api/comp": { channels: [], matrix: [], source: "none", comp_key: "raw", qc: {} },
    "/api/channels/labels": { global: {}, per_sample: {} },
  };
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  installFetch();
  serverOk();
  // ストアを初期化（テスト間で履歴を引きずらない）
  useHistoryStore.setState({
    past: [],
    future: [],
    serverSupported: true,
    busy: false,
  });
  useLayoutStore.setState({
    tiles: [],
    tileSize: DEFAULT_TILE_W,
    autoArrange: true,
    selectedId: null,
    past: [],
    future: [],
  });
  useUIStore.setState({ messages: [] });
});

afterEach(() => {
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

const h = () => useHistoryStore.getState();
const labels = () => h().past.map((e) => e.label);
const kinds = () => h().past.map((e) => e.kind);

// ---------------------------------------------------------------------------
// 1. 深さ
// ---------------------------------------------------------------------------
describe("履歴の深さ", () => {
  it("上限は5", () => {
    expect(HISTORY_LIMIT).toBe(5);
  });

  it("5段を超えたら古いものから捨てる", () => {
    for (let i = 1; i <= 8; i += 1) h().record("layout", `操作${i}`);
    expect(h().past).toHaveLength(HISTORY_LIMIT);
    expect(labels()).toEqual(["操作4", "操作5", "操作6", "操作7", "操作8"]);
    expect(undoEntry(h())?.label).toBe("操作8");
  });

  it("レイアウト側のスナップショットも5段で打ち切る", () => {
    const add = useLayoutStore.getState().addTile;
    for (let i = 0; i < 9; i += 1) add({ gateId: `t${i}` });
    expect(useLayoutStore.getState().past.length).toBeLessThanOrEqual(HISTORY_LIMIT);
    expect(useHistoryStore.getState().past).toHaveLength(HISTORY_LIMIT);
  });

  it("新しい操作をしたら「進む」は消える", async () => {
    h().record("layout", "A");
    useLayoutStore.getState().addTile(); // 実体もないと undo できない
    await h().undo();
    expect(h().future.length).toBeGreaterThan(0);
    h().record("layout", "B");
    expect(h().future).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 2. 種類混在の順序
// ---------------------------------------------------------------------------
describe("種類混在（server / layout）", () => {
  it("レイアウト操作は store/layout.ts から自動で1段積まれる", () => {
    useLayoutStore.getState().addTile();
    useLayoutStore.getState().setTileSize(400);
    expect(kinds()).toEqual(["layout", "layout"]);
    expect(labels()).toEqual(["タイル追加", "タイルの大きさ 400px"]);
  });

  it("最後にやったことが種類を問わず1回で戻る（layout → server → layout）", async () => {
    // layout: タイル1枚
    useLayoutStore.getState().addTile({ gateId: "T1" });
    // server: ゲート追加（api/client.ts 経由の通知の代わりに直接積む）
    h().record("server", "ゲート追加 P3");
    // layout: タイルの大きさ
    useLayoutStore.getState().setTileSize(500);
    expect(kinds()).toEqual(["layout", "server", "layout"]);

    // 1回目 = タイルの大きさ（layout）。サーバは呼ばれない。
    await h().undo();
    expect(useLayoutStore.getState().tileSize).toBe(DEFAULT_TILE_W);
    expect(calls.filter((c) => c.url.includes("/api/history/undo"))).toHaveLength(0);

    // 2回目 = ゲート追加（server）。POST /api/history/undo が飛ぶ。
    await h().undo();
    expect(calls.filter((c) => c.url.includes("/api/history/undo"))).toHaveLength(1);
    // ドキュメントだけ取り直す（イベントデータの再取得はしない）
    expect(calls.some((c) => c.method === "GET" && c.url.includes("/api/gates"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/api/plot/"))).toBe(false);

    // 3回目 = タイル追加（layout）
    await h().undo();
    expect(useLayoutStore.getState().tiles).toHaveLength(0);

    expect(h().past).toHaveLength(0);
    expect(h().future.map((e) => e.kind)).toEqual(["layout", "server", "layout"]);
    expect(undoEntry(h())).toBeNull();
  });

  it("ひとまとまりにした段は、1回で一緒に戻り、一緒にやり直す", async () => {
    h().record("server", "UMAP");
    useLayoutStore.getState().addTile({ gateId: "T1" });
    h().join("UMAP");
    useLayoutStore.getState().setTileSize(500);
    const [undos, redos] = ["undo", "redo"].map((k) => () => calls.filter((c) => c.url.endsWith(`/history/${k}`)).length);

    await h().undo(); // タイルの大きさだけ
    expect([undos!(), labels()]).toEqual([0, ["UMAP", "UMAP"]]);
    await h().undo();
    expect([undos!(), h().past.length, useLayoutStore.getState().tiles.length]).toEqual([1, 0, 0]);
    await h().redo();
    expect([redos!(), h().past.length, useLayoutStore.getState().tiles.length]).toEqual([1, 2, 1]);
    expect(useLayoutStore.getState().tileSize).toBe(DEFAULT_TILE_W);
  });

  it("進む（redo）は逆順に同じ種類へ配る", async () => {
    useLayoutStore.getState().addTile({ gateId: "T1" });
    h().record("server", "補正行列の変更");
    await h().undo(); // server
    await h().undo(); // layout
    expect(useLayoutStore.getState().tiles).toHaveLength(0);

    await h().redo(); // layout をやり直す
    expect(useLayoutStore.getState().tiles).toHaveLength(1);
    expect(redoEntry(h())?.kind).toBe("server");

    await h().redo(); // server をやり直す
    expect(calls.filter((c) => c.url.includes("/api/history/redo"))).toHaveLength(1);
    expect(h().future).toHaveLength(0);
    expect(kinds()).toEqual(["layout", "server"]);
  });

  it("戻す/進むの最中の取り直しは新しい操作として積まない", async () => {
    h().record("server", "ゲート削除 P2");
    await h().undo();
    // 取り直し（GET /api/gates など）でログが増えていないこと
    expect(h().past).toHaveLength(0);
    expect(h().future).toHaveLength(1);
  });

  it("⌘Z 連打（await しない連続呼び出し）でも取りこぼさず1段ずつ処理する", async () => {
    useLayoutStore.getState().addTile({ gateId: "T1" });
    h().record("server", "ゲート追加 P3");
    useLayoutStore.getState().setTileSize(600);
    expect(h().past).toHaveLength(3);

    // 3回まとめて呼ぶ（サーバ往復の途中に次が割り込む状況）
    const p1 = h().undo();
    const p2 = h().undo();
    const p3 = h().undo();
    await Promise.all([p1, p2, p3]);

    expect(h().past).toHaveLength(0);
    expect(h().future).toHaveLength(3);
    expect(calls.filter((c) => c.url.includes("/api/history/undo"))).toHaveLength(1);
    expect(useLayoutStore.getState().tileSize).toBe(DEFAULT_TILE_W);
    expect(useLayoutStore.getState().tiles).toHaveLength(0);
  });

  it("戻せる段が無ければ何もしない（サーバも呼ばない）", async () => {
    await h().undo();
    await h().redo();
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 3. ショートカット
// ---------------------------------------------------------------------------
describe("ショートカット", () => {
  it("⌘Z / Ctrl+Z は戻す、⇧⌘Z / Ctrl+Shift+Z は進む", () => {
    expect(shortcutAction({ key: "z", metaKey: true })).toBe("undo");
    expect(shortcutAction({ key: "z", ctrlKey: true })).toBe("undo");
    expect(shortcutAction({ key: "Z", metaKey: true, shiftKey: true })).toBe("redo");
    expect(shortcutAction({ key: "z", ctrlKey: true, shiftKey: true })).toBe("redo");
  });

  it("修飾キー無し・Alt 併用・他のキーは無視", () => {
    expect(shortcutAction({ key: "z" })).toBeNull();
    expect(shortcutAction({ key: "z", metaKey: true, altKey: true })).toBeNull();
    expect(shortcutAction({ key: "y", ctrlKey: true })).toBeNull();
    // ★ゲート作図中の Esc / Delete を奪わない
    expect(shortcutAction({ key: "Escape" })).toBeNull();
    expect(shortcutAction({ key: "Delete" })).toBeNull();
    expect(shortcutAction({ key: "Backspace", metaKey: true })).toBeNull();
    expect(shortcutAction(null)).toBeNull();
    expect(shortcutAction({})).toBeNull();
  });

  it("input / textarea / select / contenteditable に入力中は発火しない", () => {
    for (const tagName of ["INPUT", "input", "TEXTAREA", "SELECT"]) {
      expect(shortcutAction({ key: "z", metaKey: true, target: { tagName } })).toBeNull();
      expect(
        shortcutAction({ key: "z", metaKey: true, shiftKey: true, target: { tagName } }),
      ).toBeNull();
    }
    expect(
      shortcutAction({
        key: "z",
        metaKey: true,
        target: { tagName: "DIV", isContentEditable: true },
      }),
    ).toBeNull();
  });

  it("入力欄以外なら発火する", () => {
    expect(
      shortcutAction({ key: "z", metaKey: true, target: { tagName: "DIV" } }),
    ).toBe("undo");
    expect(
      shortcutAction({
        key: "z",
        metaKey: true,
        target: { tagName: "BUTTON", isContentEditable: false },
      }),
    ).toBe("undo");
  });

  it("IME 変換中・既に処理済みのイベントは無視", () => {
    expect(shortcutAction({ key: "z", metaKey: true, isComposing: true })).toBeNull();
    expect(shortcutAction({ key: "z", metaKey: true, defaultPrevented: true })).toBeNull();
  });

  it("isTypingTarget は壊れた入力でも落ちない", () => {
    expect(isTypingTarget(null)).toBe(false);
    expect(isTypingTarget(undefined)).toBe(false);
    expect(isTypingTarget("INPUT")).toBe(false);
    expect(isTypingTarget({})).toBe(false);
    expect(isTypingTarget({ tagName: 42 })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. メモリ
// ---------------------------------------------------------------------------
describe("メモリ", () => {
  it("5段ぶん積んでも数KBで収まる（イベントデータを持たない）", () => {
    for (let i = 0; i < 8; i += 1) {
      useLayoutStore.getState().addTile({ gateId: `タイル${i}`, xChannel: "FSC-A", yChannel: "SSC-A" });
    }
    const l = useLayoutStore.getState();
    const bytes = JSON.stringify([
      useHistoryStore.getState().past, useHistoryStore.getState().future, l.past, l.future,
    ]).length;
    expect(bytes).toBeGreaterThan(0);
    // 6.8MB のイベントデータが混ざっていれば軽く超える値
    expect(bytes).toBeLessThan(64 * 1024);
  });

  it("ログの1段は文字列と数値だけ（配列・オブジェクトを抱えない）", () => {
    h().record("server", "ゲート追加 P3");
    const e = h().past[0] as unknown as Record<string, unknown>;
    expect(Object.keys(e).sort()).toEqual(["at", "kind", "label", "seq"]);
    for (const v of Object.values(e)) {
      expect(["string", "number"]).toContain(typeof v);
    }
  });

  it("レイアウトのスナップショットはタイルの必要フィールドだけを写す", () => {
    // ★イベント配列のような余計なフィールドを持つタイルを入れても、
    //   履歴側には写らない（参照を持たない = GC される）。
    const dirty = {
      ...emptyTile({ gateId: "x" }),
      events: new Float32Array(1024),
    } as unknown as ReturnType<typeof emptyTile>;
    useLayoutStore.setState({ tiles: [dirty] });
    useLayoutStore.getState().setTileSize(260);
    const snap = useLayoutStore.getState().past.at(-1);
    expect(snap).toBeTruthy();
    expect(Object.keys(snap!.tiles[0])).not.toContain("events");
  });
});

// ---------------------------------------------------------------------------
// 5. バックエンド未実装 / 失敗
// ---------------------------------------------------------------------------
describe("起動時の探り（probeServer）", () => {
  it("リロード後もサーバに積まれている段を引き継ぐ", async () => {
    useHistoryStore.setState({ past: [], future: [] });
    routes = {
      ...routes,
      "/api/history": {
        can_undo: true,
        can_redo: true,
        past: ["ゲート追加: P1", "補正を適用: 手入力"],
        future: ["ターゲット名: APC-A"],
        limit: 5,
        approx_bytes: 2048,
      },
    };
    expect(await h().probeServer()).toBe(true);
    expect(labels()).toEqual(["ゲート追加: P1", "補正を適用: 手入力"]);
    expect(kinds()).toEqual(["server", "server"]);
    expect(redoEntry(h())?.label).toBe("ターゲット名: APC-A");
  });

  it("すでにログを持っているときは上書きしない（再接続で消さない）", async () => {
    useLayoutStore.getState().addTile();
    routes = {
      ...routes,
      "/api/history": { past: ["ゲート追加: P1"], future: [], approx_bytes: 10 },
    };
    await h().probeServer();
    expect(kinds()).toEqual(["layout"]);
  });

  it("past/future が壊れていても落ちない", async () => {
    useHistoryStore.setState({ past: [], future: [] });
    routes = {
      ...routes,
      "/api/history": { past: [1, null, "ゲート追加: P1"], future: "x", approx_bytes: "y" },
    };
    expect(await h().probeServer()).toBe(true);
    expect(labels()).toEqual(["ゲート追加: P1"]);
    expect(h().future).toHaveLength(0);
  });
});

describe("サーバ側履歴が無いとき", () => {
  it("probeServer が 404 を見たら未対応にして、サーバ操作の段を積まない", async () => {
    routes = { ...routes, "/api/history": null };
    const ok = await h().probeServer();
    expect(ok).toBe(false);
    expect(h().serverSupported).toBe(false);

    h().record("server", "ゲート追加 P3");
    expect(h().past).toHaveLength(0);
    expect(undoEntry(h())).toBeNull(); // = ボタンは disabled

    // レイアウトの履歴はそのまま使える
    useLayoutStore.getState().addTile();
    expect(kinds()).toEqual(["layout"]);
    await h().undo();
    expect(useLayoutStore.getState().tiles).toHaveLength(0);
  });

  it("undo で 404 が返ったら未対応に切り替えてサーバの段を捨てる（落ちない）", async () => {
    h().record("server", "ゲート追加 P3");
    h().record("layout", "タイル追加");
    routes = { ...routes, "/api/history/undo": null };

    await h().undo(); // layout（成功）
    await h().undo(); // server → 404
    expect(h().serverSupported).toBe(false);
    expect(h().past).toHaveLength(0);
    expect(h().future.every((e) => e.kind !== "server")).toBe(true);
    expect(h().busy).toBe(false);
    // 画面に案内が出る（白画面にしない）
    expect(useUIStore.getState().messages.some((m) => m.kind === "warning")).toBe(true);
  });

  it("400 NOTHING_TO_UNDO はエラー扱いしない（ログだけ揃える）", async () => {
    // ★実サーバ（backend/api/history.py）はこの形で返す。
    (globalThis as { fetch: unknown }).fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/api/history/undo")) {
        return jsonResponse(
          { error: { code: "NOTHING_TO_UNDO", message: "これ以上戻せない。" } },
          400,
        );
      }
      return jsonResponse({ gates: [], order: [] });
    });
    h().record("server", "ゲート追加 P3");
    await h().undo();
    expect(h().past).toHaveLength(0);
    expect(h().serverSupported).not.toBe(false); // 未対応ではない
    const msgs = useUIStore.getState().messages;
    expect(msgs.some((m) => m.kind === "error")).toBe(false);
    expect(msgs.some((m) => m.kind === "info")).toBe(true);
  });

  it("サーバが履歴を捨てたら（サンプルを開いた）ログも空にする", async () => {
    h().record("server", "ゲート追加 P3");
    useLayoutStore.getState().addTile();
    expect(h().past).toHaveLength(2);

    routes = {
      ...routes,
      "/api/session/open": { samples: [], opened: ["s1"], skipped: [], warnings: [] },
    };
    const { default: apiClient } = await import("../api/client.ts");
    await apiClient.session.open({ paths: ["/dev/null"] } as never);

    expect(h().past).toHaveLength(0);
    expect(h().future).toHaveLength(0);
    // レイアウト側のスナップショットも残さない（戻せないのにメモリを使わない）
    expect(useLayoutStore.getState().past).toHaveLength(0);
  });

  it("サーバが ok:false（戻せる段が無い）ならログだけ捨てる", async () => {
    routes = { ...routes, "/api/history/undo": { ok: false } };
    h().record("server", "ゲート追加 P3");
    await h().undo();
    expect(h().past).toHaveLength(0);
    expect(h().future).toHaveLength(0); // やり直せない
    expect(h().serverSupported).not.toBe(false); // 未対応ではない
  });

  it("500 は履歴を消さずにエラーだけ出す（もう一度押せる）", async () => {
    routes = { ...routes, "/api/history/undo": undefined };
    (globalThis as { fetch: unknown }).fetch = vi.fn(async () =>
      jsonResponse({ detail: "boom" }, 500),
    );
    h().record("server", "ゲート追加 P3");
    await h().undo();
    expect(h().past).toHaveLength(1);
    expect(h().serverSupported).not.toBe(false);
    expect(useUIStore.getState().messages.some((m) => m.kind === "error")).toBe(true);
    expect(h().busy).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ラベル
// ---------------------------------------------------------------------------
describe("ラベル", () => {
  it("api/client.ts の通知を日本語1行にする", () => {
    expect(labelOfMutation({ kind: "gate-add", path: "/api/gates", name: "P3" })).toBe(
      "ゲート追加 P3",
    );
    expect(labelOfMutation({ kind: "gate-edit", path: "/api/gates", name: "P1" })).toBe(
      "ゲート変更 P1",
    );
    expect(labelOfMutation({ kind: "comp", path: "/api/comp", name: "補正を解除（A）" })).toBe(
      "補正を解除（A）",
    );
    expect(labelOfMutation({ kind: "comp", path: "/api/comp" })).toBe("補正行列の変更");
    expect(labelOfMutation({ kind: "labels", path: "/api/channels/labels" })).toBe(
      "ターゲット名の変更",
    );
  });

  it("操作した側が決めた言葉は、そのまま出す", () => {
    expect(labelOfMutation({
      kind: "gate-remove", path: "/api/gates", name: "P1", label: "ゲートを削除 P1",
    })).toBe("ゲートを削除 P1");
  });

  it("名前が分からないゲート削除でも id で表示できる", () => {
    const s = labelOfMutation({
      kind: "gate-remove",
      path: "/api/gates",
      id: "abcdef1234567890",
    });
    expect(s.startsWith("ゲート削除 ")).toBe(true);
    expect(s).toContain("abcdef12");
  });
});

// ---------------------------------------------------------------------------
// 自動処理は履歴に積まない（★深さ5を画面遷移で潰さない）
// ---------------------------------------------------------------------------
describe("自動処理（record:false）", () => {
  it("replaceTiles({record:false}) は履歴に積まない", () => {
    useLayoutStore.getState().replaceTiles([emptyTile({ gateId: "auto" })], { record: false });
    expect(useLayoutStore.getState().tiles).toHaveLength(1);
    expect(useLayoutStore.getState().past).toHaveLength(0);
    expect(h().past).toHaveLength(0);
  });

  it("setTileSize({record:false}) も積まない（大きさは変わる）", () => {
    useLayoutStore.getState().setTileSize(400, { record: false });
    expect(useLayoutStore.getState().tileSize).toBe(400);
    expect(h().past).toHaveLength(0);
  });

  it("ユーザ操作（既定）は今までどおり1段積む", () => {
    useLayoutStore.getState().replaceTiles([emptyTile({ gateId: "手動" })]);
    expect(h().past).toHaveLength(1);
    expect(undoEntry(h())?.label).toContain("ワークシート再構成");
    useLayoutStore.getState().setTileSize(260);
    expect(h().past).toHaveLength(2);
    expect(undoEntry(h())?.label).toContain("タイルの大きさ");
  });
});

// ---------------------------------------------------------------------------
// undo/redo のあとのゲート件数（★古い件数を表示に残さない）
// ---------------------------------------------------------------------------
describe("undo 後のゲート件数", () => {
  const counts = () => useGateStore.getState().counts;

  beforeEach(() => {
    useGateStore.setState({
      gates: [],
      counts: { s1: { g1: { n: 10 }, g2: { n: 20 } } } as never,
    });
  });

  it("サーバが返した件数で置き換わる（recount:'changed'）", async () => {
    routes = {
      ...routes,
      "/api/gates": { gates: [{ id: "g1", name: "P1", type: "rect" }], order: ["g1"] },
      "/api/history/undo": {
        ok: true,
        label: "ゲート変更: P1",
        recount: "changed",
        changed_gates: ["g1"],
        counts: { s1: { g1: { n: 4583, pct_parent: 45.83, pct_total: 45.83 } } },
        approx_bytes: 700,
      },
    };
    h().record("server", "ゲート変更 P1");
    await h().undo();
    expect(counts().s1.g1.n).toBe(4583);
    // ★消えたゲート（g2）の古い件数は残さない
    expect(counts().s1.g2).toBeUndefined();
  });

  it("補正が変わったとき（recount:'deferred'）は手元の件数を捨てて、数え直す", async () => {
    useSessionStore.setState({ samples: [{ sample_id: "s1", channels: [] }] as never });
    routes = {
      "/api/gates/recompute": { counts: { s1: { g1: { n: 7 } } } },
      ...routes,
      "/api/gates": { gates: [{ id: "g1", name: "P1", type: "rect" }], order: ["g1"] },
      "/api/history/undo": {
        ok: true,
        label: "補正を解除",
        recount: "deferred",
        comp_changed: true,
        counts: {},
        approx_bytes: 700,
      },
    };
    h().record("server", "補正行列の変更");
    await h().undo();
    await vi.waitFor(() => expect(counts()).toEqual({ s1: { g1: { n: 7 } } }));
    useSessionStore.setState({ samples: [] });
  });
});

// ---------------------------------------------------------------------------
// 6. 深さの数え方（★種類ごと）
//
//   実体の履歴は2本あって、どちらも独立に5段持っている。ログを混ぜて5段で
//   切ると「サーバはまだ戻せるのにログから消えた段」ができ、ボタンからは
//   永久に辿り着けない（GET /api/history は can_undo:true と言い続ける）。
// ---------------------------------------------------------------------------
describe("深さは種類ごとに数える", () => {
  const mk = (kind: "server" | "layout", label: string, seq: number): HistoryEntry => ({
    seq,
    kind,
    label,
    at: seq,
  });

  it("capPerKind は種類ごとに5段まで残す（past は古い方から捨てる）", () => {
    const list = [
      ...Array.from({ length: 7 }, (_, i) => mk("server", `S${i}`, i)),
      ...Array.from({ length: 7 }, (_, i) => mk("layout", `L${i}`, 100 + i)),
    ];
    const kept = capPerKind(list, "past");
    expect(kept.filter((e) => e.kind === "server").map((e) => e.label)).toEqual([
      "S2", "S3", "S4", "S5", "S6",
    ]);
    expect(kept.filter((e) => e.kind === "layout").map((e) => e.label)).toEqual([
      "L2", "L3", "L4", "L5", "L6",
    ]);
    // 並び（＝やった順）は保つ
    expect(kept.map((e) => e.seq)).toEqual([...kept].sort((a, b) => a.seq - b.seq).map((e) => e.seq));
  });

  it("future は遠い方（末尾）から捨てる", () => {
    const list = Array.from({ length: 7 }, (_, i) => mk("server", `S${i}`, i));
    expect(capPerKind(list, "future").map((e) => e.label)).toEqual([
      "S0", "S1", "S2", "S3", "S4",
    ]);
  });

  it("★サーバ操作2回 + タイル操作4回でも、サーバの段がログから消えない", () => {
    h().record("server", "ゲート追加 P1");
    h().record("server", "ゲート追加 P2");
    for (let i = 0; i < 4; i += 1) useLayoutStore.getState().addTile({ gateId: `t${i}` });
    // 混ぜて5段で切っていた頃は "ゲート追加 P1" が押し出されて戻せなくなった
    expect(labels()).toEqual([
      "ゲート追加 P1",
      "ゲート追加 P2",
      "タイル追加",
      "タイル追加",
      "タイル追加",
      "タイル追加",
    ]);
    expect(h().past.length).toBeLessThanOrEqual(HISTORY_LOG_LIMIT);
  });
});

// ---------------------------------------------------------------------------
// 7. 往復の最中に完了した操作を落とさない（★サーバの past/future が正）
//
//   ChannelPanel のターゲット名は打鍵から 600ms 後に PUT される。名前を打って
//   すぐ ⌘Z を押すと、その PUT は **undo の往復の最中に**完了する。
//   以前は「適用中の record は無視」だったので、サーバの履歴にだけ段が積まれ、
//   以後ずっと1段ずれた（tooltip が別の操作の名前を出し、redo が 400 になる）。
// ---------------------------------------------------------------------------
describe("サーバの申告でログを揃える", () => {
  /** サーバ側の履歴を持つ最小の偽バックエンド。 */
  let spast: string[] = [];
  let sfuture: string[] = [];
  /** ドキュメント取り直し（GET /api/gates）の最中に1度だけ走る割り込み。 */
  let duringResync: (() => void) | null = null;

  beforeEach(() => {
    spast = [];
    sfuture = [];
    duringResync = null;
    (globalThis as { fetch: unknown }).fetch = vi.fn(
      async (input: unknown, init?: { method?: string }) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        calls.push({ method, url });
        if (url.includes("/api/history/undo")) {
          const label = spast.pop();
          if (label === undefined) {
            return jsonResponse(
              { error: { code: "NOTHING_TO_UNDO", message: "これ以上戻せない。" } },
              400,
            );
          }
          sfuture.unshift(label);
          // ★応答は「この時点の」past/future。これより後に起きたことは載らない。
          return jsonResponse({
            ok: true,
            label,
            past: [...spast],
            future: [...sfuture],
            approx_bytes: 512,
          });
        }
        if (url.includes("/api/history/redo")) {
          const label = sfuture.shift();
          if (label === undefined) {
            return jsonResponse(
              { error: { code: "NOTHING_TO_REDO", message: "これ以上やり直せない。" } },
              400,
            );
          }
          spast.push(label);
          return jsonResponse({
            ok: true,
            label,
            past: [...spast],
            future: [...sfuture],
            approx_bytes: 512,
          });
        }
        if (url.includes("/api/gates")) {
          const fn = duringResync;
          duringResync = null;
          fn?.();
          return jsonResponse({ gates: [], order: [] });
        }
        if (url.includes("/api/comp")) {
          return jsonResponse({ channels: [], matrix: [], source: "none", comp_key: "raw", qc: {} });
        }
        if (url.includes("/api/channels/labels")) {
          return jsonResponse({ global: {}, per_sample: {} });
        }
        return jsonResponse({ detail: `unrouted ${url}` }, 404);
      },
    );
  });

  it("サーバ側の段のラベルは応答の past/future で置き換わる", async () => {
    spast = ["ゲート追加: P1", "補正を適用: 実測"];
    h().record("server", "ゲート追加 P1");
    h().record("server", "補正行列の変更");
    await h().undo();
    // past はサーバに残っている1段だけ、future は戻した1段だけ
    expect(labels()).toEqual(["ゲート追加: P1"]);
    expect(h().future.map((e) => e.label)).toEqual(["補正を適用: 実測"]);
    expect(h().future.map((e) => e.kind)).toEqual(["server"]);
  });

  it("種類混在でも並びが崩れない（layout が server の間に残る）", async () => {
    spast = ["ゲート追加: P1", "補正を適用: 実測"];
    h().record("server", "ゲート追加 P1");
    useLayoutStore.getState().addTile({ gateId: "T1" });
    h().record("server", "補正行列の変更");
    await h().undo();                       // 末尾のサーバ段を戻す
    expect(kinds()).toEqual(["server", "layout"]);
    expect(labels()).toEqual(["ゲート追加: P1", "タイル追加"]);
    // 次の ⌘Z はタイル追加（サーバは呼ばれない）
    await h().undo();
    expect(useLayoutStore.getState().tiles).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes("/api/history/undo"))).toHaveLength(1);
  });

  it("★往復の最中に完了した操作を落とさない（ターゲット名の 600ms PUT）", async () => {
    spast = ["ゲート追加: P1"];
    h().record("server", "ゲート追加 P1");
    // 取り直しの最中に、打ちかけていたターゲット名の PUT が完了する
    duringResync = () => {
      spast.push("ターゲット名: APC-A");     // サーバ側にも積まれる
      sfuture.length = 0;                    // サーバは record で redo を捨てる
      h().record("server", "ターゲット名の変更");
    };
    await h().undo();

    // ログにも残っている（＝サーバと段数が一致する）
    expect(labels()).toEqual(["ターゲット名の変更"]);
    expect(h().past).toHaveLength(spast.length);
    // 新しい操作が入ったので「進む」は消える（サーバも future を捨てている）
    expect(h().future).toHaveLength(0);

    // ここで ⇧⌘Z を押してもサーバを呼ばない（＝400 NOTHING_TO_REDO が出ない）
    const before = calls.length;
    await h().redo();
    expect(calls).toHaveLength(before);
    expect(useUIStore.getState().messages).toHaveLength(0);
  });

  it("redo は戻した段をログの正しい位置へ戻す", async () => {
    spast = ["ゲート追加: P1"];
    h().record("server", "ゲート追加 P1");
    useLayoutStore.getState().addTile({ gateId: "T1" });
    await h().undo();                        // layout
    await h().undo();                        // server
    expect(h().past).toHaveLength(0);
    await h().redo();                        // server
    expect(labels()).toEqual(["ゲート追加: P1"]);
    await h().redo();                        // layout
    expect(kinds()).toEqual(["server", "layout"]);
    expect(h().future).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 8. 実体の無い段は捨てる（★左右に往復するゾンビを作らない）
// ---------------------------------------------------------------------------
describe("スナップショットの無いレイアウト段", () => {
  it("反対側へ送らずログから捨て、同じ ⌘Z で次の段を適用する", async () => {
    useLayoutStore.getState().addTile({ gateId: "T1" });
    h().record("layout", "実体の無い段");
    // ワークスペース読込などでレイアウト側だけ捨てられた状況を作る
    useLayoutStore.setState({ past: [], future: [] });
    useLayoutStore.getState().addTile({ gateId: "T2" }); // 実体1段ぶんだけ戻せる

    expect(h().past.map((e) => e.label)).toEqual([
      "タイル追加",
      "実体の無い段",
      "タイル追加",
    ]);
    await h().undo();                        // 末尾（実体あり）
    expect(useLayoutStore.getState().tiles).toHaveLength(1);

    await h().undo();                        // ゾンビ → 捨てて次を見る（実体なし）
    expect(h().past.some((e) => e.label === "実体の無い段")).toBe(false);
    expect(h().future.some((e) => e.label === "実体の無い段")).toBe(false);
    expect(h().past).toHaveLength(0);        // 残りも実体が無いので捨てられる
  });
});
