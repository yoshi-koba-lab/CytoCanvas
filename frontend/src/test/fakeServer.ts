/**
 * 画面側の手順（store/document.ts・store/persist.ts）を試すための、小さな偽サーバ。
 * fetch を差し替えて、書類の出し入れだけをメモリの中で本物と同じ形で返す。
 */
import type { Gate, Layout, SampleGroup, SampleMeta, SessionStatus } from "../api/types.ts";

export interface FakeDoc {
  samples: SampleMeta[];
  gates: Gate[];
  groups?: SampleGroup[];
  layout: Layout | null;
  displays: Record<string, unknown>;
  ranges: Record<string, [number, number]>;
  ui: Record<string, unknown>;
  labels: Record<string, string>;
}

const emptyDoc = (): FakeDoc => ({
  samples: [],
  gates: [],
  layout: null,
  displays: {},
  ranges: {},
  ui: {},
  labels: {},
});

export function sample(id: string, channels = ["FSC-A", "SSC-A", "APC-A"]): SampleMeta {
  return {
    sample_id: id,
    tube_name: id,
    path: `/data/exp/${id}.fcs`,
    n_events: 100,
    duplicate_of: null,
    warnings: [],
    channels: channels.map((name, index) => ({
      name,
      index,
      pnr: 262144,
      is_fluor: !/^(FSC|SSC)/.test(name),
    })),
  } as unknown as SampleMeta;
}

interface Saved {
  doc: FakeDoc;
  path: string | null;
  unsaved: boolean;
}

export class FakeServer {
  /**
   * 閉じた画面の印（X-Page）。閉じた後もタイマーで要求が来るので、どのサーバも答えない。
   * ★答えると、前のテストの画面が次のテストの書類を開き、書き換えてしまう（遅い機械で起きる）。
   */
  private static closed = new Set<string>();
  private pages = new Set<string>();
  boot = "boot-1";
  session: string | null = null;
  doc = emptyDoc();
  path: string | null = null;
  embed: boolean | null = null;
  unsaved = false;
  /** 自動保存。 */
  autosaves = new Map<string, Saved>();
  /** ワークシートのファイル。 */
  worksheets = new Map<string, FakeDoc>();
  /** 開ける FCS（パス → 中身）。 */
  files = new Map<string, SampleMeta>();
  /** 応答しない。 */
  down = false;
  /** 受けた要求（"POST /api/…"）と、その本文。 */
  log: { call: string; body: Record<string, unknown> }[] = [];
  private seq = 0;
  private rev = 0;
  private edits = new Map<string, number>();
  private page = "";

  /** このサーバに繋いだ画面を、すべて閉じる（テストの終わり）。 */
  closePages(): void {
    for (const page of this.pages) FakeServer.closed.add(page);
  }

  calls(prefix: string): Record<string, unknown>[] {
    return this.log.filter((x) => x.call.startsWith(prefix)).map((x) => x.body);
  }

  /** サーバが落ちて起動し直した（手元の書類は消え、自動保存だけが残る）。 */
  restart(): void {
    this.keep();
    this.boot = `boot-${++this.seq}x`;
    this.rev = 0;
    this.edits.clear();
    this.session = null;
    this.doc = emptyDoc();
    this.path = null;
    this.unsaved = false;
  }

  keep(): void {
    if (!this.doc.samples.length) return;
    this.session ??= `auto-${++this.seq}`;
    this.autosaves.set(this.session, {
      doc: structuredClone(this.doc),
      path: this.path,
      unsaved: this.unsaved,
    });
  }

  private swap(next: Saved, session: string | null): void {
    this.keep();
    this.session = session;
    this.doc = structuredClone(next.doc);
    this.path = next.path;
    this.unsaved = next.unsaved;
  }

  status(): SessionStatus {
    if (this.doc.samples.length) this.keep();
    return {
      boot_id: this.boot,
      session_id: this.session,
      n_samples: this.doc.samples.length,
      unsaved: this.unsaved,
      autosaved_at: null,
      autosave_error: null,
      pending: false,
      name: "",
      workspace_path: this.path,
      workspace_exists: this.path !== null,
      workspace_embed: this.embed,
      foreign_rev: Math.max(0, ...[...this.edits].filter(([p]) => p !== this.page).map(([, n]) => n)),
    };
  }

  fetch = async (
    input: unknown,
    init?: { method?: string; body?: string; headers?: Record<string, string> },
  ): Promise<Response> => {
    const page = init?.headers?.["X-Page"] ?? "";
    if (FakeServer.closed.has(page)) return new Promise<Response>(() => {});
    if (page) this.pages.add(page);
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    this.log.push({ call: `${method} ${url}`, body });
    if (this.down) throw new TypeError("Failed to fetch");
    this.page = page;
    const seen = init?.headers?.["X-Session"];
    const before = this.content();
    const out =
      method !== "GET" && seen && this.session && seen !== this.session
        ? this.error(409, "STALE_PAGE", "別の画面で書類が替わったので、いまの書類を読み直します。")
        : this.route(method, url.split("?")[0], body);
    if (this.page && this.content() !== before) this.edits.set(this.page, ++this.rev);
    const [status, data] = Array.isArray(out) ? (out as [number, unknown]) : [200, out];
    return new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };

  /** 書類として残る中身（見ている場所は含めない）。 */
  private content(): string {
    return JSON.stringify({ ...this.doc, ui: { ...this.doc.ui, view: null } });
  }

  private error(status: number, code: string, message: string): [number, unknown] {
    return [status, { error: { code, message } }];
  }

  private route(method: string, path: string, body: Record<string, unknown>): unknown {
    const d = this.doc;
    switch (`${method} ${path}`) {
      case "GET /api/session/status":
        return this.status();
      case "GET /api/session/state":
        return {
          name: "",
          workspace_path: this.path,
          samples: d.samples.map((s) => s.sample_id),
          gates: d.gates,
          displays: d.displays,
          ranges: d.ranges,
          layouts: d.layout ? [d.layout] : [],
          active_layout: d.layout?.id ?? null,
          ui: d.ui,
          compensation: null,
          comp_key: "raw",
          groups: d.groups ?? [],
          memory: {},
          status: this.status(),
        };
      case "GET /api/session/samples":
        return { samples: d.samples, comp_key: "raw" };
      case "GET /api/session/start":
        return {
          autosaves: [...this.autosaves].map(([id, s]) => ({
            id,
            saved_at: 0,
            workspace_path: s.path,
            unsaved: s.unsaved,
            name: "",
            n_samples: s.doc.samples.length,
            n_gates: s.doc.gates.length,
            n_tiles: s.doc.layout?.tiles?.length ?? 0,
            compensated: false,
            folders: [],
            samples: [],
          })),
          worksheets: [],
          folders: [],
        };
      case "PUT /api/session/client": {
        if (body.layout) d.layout = body.layout as Layout;
        if (body.displays) d.displays = body.displays as FakeDoc["displays"];
        if (body.ranges) d.ranges = body.ranges as FakeDoc["ranges"];
        const ui = (body.ui ?? {}) as Record<string, unknown>;
        for (const [k, v] of Object.entries(ui)) {
          if (v === null) delete d.ui[k];
          else d.ui[k] = v;
        }
        const content = body.layout || body.displays || body.ranges || Object.keys(ui).some((k) => k !== "view");
        if (body.baseline) this.unsaved = false;
        else if (content) this.unsaved = true;
        return this.status();
      }
      case "POST /api/session/scan": {
        const want = body.paths as string[];
        const files = [...this.files.keys()]
          .filter((f) => want.some((w) => f === w || f.startsWith(`${w}/`)))
          .map((p) => ({ path: p, name: p.split("/").pop(), size: 1, online_only: false }));
        return files.length ? { files } : this.error(400, "NO_FCS_FOUND", "FCS が見つからない");
      }
      case "POST /api/session/open": {
        const p = (body.paths as string[])[0];
        const meta = this.files.get(p);
        if (!meta) return this.error(400, "FCS_PARSE_ERROR", "読めない");
        d.samples = [...d.samples.filter((s) => s.sample_id !== meta.sample_id), meta];
        this.unsaved = true;
        return { samples: [meta], opened: [meta.sample_id], skipped: [], warnings: [] };
      }
      case "POST /api/session/reset":
        this.swap({ doc: emptyDoc(), path: null, unsaved: false }, null);
        return { ok: true };
      case "POST /api/workspace/load": {
        const ws = this.worksheets.get(String(body.path));
        if (!ws) return this.error(404, "FILE_NOT_FOUND", "ファイルが無い");
        this.swap({ doc: ws, path: String(body.path), unsaved: false }, null);
        return { doc: {}, resolve: [], missing: [], warnings: [] };
      }
      case "POST /api/workspace/save":
        this.path = String(body.path);
        this.embed = body.embed_fcs === true;
        this.unsaved = false;
        this.worksheets.set(this.path, structuredClone(d));
        return { ok: true, path: this.path, bytes: 1000, embedded: this.embed, skipped: [], warnings: [] };
      case "GET /api/gates":
        return { gates: d.gates };
      case "POST /api/gates/recompute":
        return { counts: {}, warnings: [] };
      case "GET /api/analysis":
        return { job: null, records: [] };
      case "GET /api/comp":
        return { channels: [], matrix: [], source: "none", comp_key: "raw" };
      case "GET /api/channels/labels":
        return { global: d.labels, per_sample: {} };
      case "PUT /api/channels/labels":
        d.labels = body.global as Record<string, string>;
        this.unsaved = true;
        return { global: d.labels, per_sample: {} };
      case "GET /api/history":
        return { past: [], future: [], bytes: 0 };
    }
    const restore = /^\/api\/session\/autosaves\/([^/]+)\/restore$/.exec(path);
    if (method === "POST" && restore) {
      const id = restore[1];
      const hit = this.autosaves.get(id);
      if (!hit) return this.error(404, "AUTOSAVE_NOT_FOUND", "自動保存が無い");
      this.swap(hit, id);
      return { ok: true, missing: [], warnings: [], opened: [], status: this.status() };
    }
    return this.error(404, "NOT_ROUTED", `${method} ${path}`);
  }
}
