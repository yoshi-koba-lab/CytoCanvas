/**
 * 細胞画像（BD FACSDiscover S8 / A8 の CellView）の状態。
 *
 * - サンプルごとの出所の状態（/api/images/{sample_id}）
 * - チャネルごとの見せ方（色・black / white・ガンマ・平滑化・有効）
 *   ★初期値は FCS の BD_IMAGEWALL_SETTINGS（FACSChorus が自分の画像ウォールで
 *     使った設定）。無ければ既定の色。ユーザが変えたらサンプルごとに覚える。
 * - 一覧の並べ方・大きさ・母集団、プロット上のホバー（選んだ細胞は store/picked.ts）
 *
 * 画素そのものはストアに置かない（大きい）。{@link cellCache} がイベント単位で持つ。
 */
import { create } from "zustand";
import api from "../api/client.ts";
import type { ImageChannelDisplay, ImagesStatus } from "../api/types.ts";
import { decodeCellImage } from "../render/cellImage.ts";
import type { CellPlanes } from "../render/cellImage.ts";

/** 一覧で見せるもの: 合成 or 1チャネル（slot）。 */
export type ImageView = "composite" | number;

/** 母集団: "follow" = 単一プロットのゲートに追従 / "" = 全イベント / それ以外はゲート id。 */
export type ImagePopulation = "follow" | string;

interface ImagesState {
  status: Record<string, ImagesStatus | undefined>;
  loading: Record<string, boolean>;
  errors: Record<string, string | null>;
  display: Record<string, ImageChannelDisplay[]>;
  view: ImageView;
  /** サムネイルの高さ（CSS px）。 */
  thumb: number;
  sortBy: string;
  descending: boolean;
  seed: number;
  population: ImagePopulation;
  /** 単一プロットでカーソル下の細胞を出す。 */
  hover: boolean;

  load: (sampleId: string, rescan?: boolean) => Promise<ImagesStatus | null>;
  attach: (sampleId: string, path: string) => Promise<ImagesStatus>;
  detach: (sampleId: string) => Promise<void>;
  setChannel: (sampleId: string, slot: number, patch: Partial<ImageChannelDisplay>) => void;
  resetChannels: (sampleId: string) => void;
  setView: (v: ImageView) => void;
  setThumb: (h: number) => void;
  setSort: (by: string, descending?: boolean) => void;
  reshuffle: () => void;
  setPopulation: (p: ImagePopulation) => void;
  setHover: (on: boolean) => void;
}

/** 進行中の status 取得（同じサンプルを二重に探さない。初回は数秒かかることがある）。 */
const inflight = new Map<string, Promise<ImagesStatus | null>>();

export const useImagesStore = create<ImagesState>()((set, get) => ({
  status: {},
  loading: {},
  errors: {},
  display: {},
  view: "composite",
  thumb: 72,
  sortBy: "event",
  descending: false,
  seed: 1,
  population: "follow",
  hover: true,

  load: (sampleId, rescan = false) => {
    if (!rescan) {
      const known = get().status[sampleId];
      if (known) return Promise.resolve(known);
      const running = inflight.get(sampleId);
      if (running) return running;
    }
    set((s) => ({
      loading: { ...s.loading, [sampleId]: true },
      errors: { ...s.errors, [sampleId]: null },
    }));
    const p = api.images
      .status(sampleId, rescan)
      .then((st) => {
        if (rescan) cellCache.dropSample(sampleId);
        set((s) => ({
          status: { ...s.status, [sampleId]: st },
          loading: { ...s.loading, [sampleId]: false },
          // ★ユーザが既に変えた見せ方は、チャネルが同じなら残す
          display: {
            ...s.display,
            [sampleId]: mergeDisplay(s.display[sampleId], st.display ?? []),
          },
        }));
        return st;
      })
      .catch((e: unknown) => {
        set((s) => ({
          loading: { ...s.loading, [sampleId]: false },
          errors: { ...s.errors, [sampleId]: e instanceof Error ? e.message : String(e) },
        }));
        return null;
      })
      .finally(() => inflight.delete(sampleId));
    inflight.set(sampleId, p);
    return p;
  },

  attach: async (sampleId, path) => {
    const st = await api.images.attach(sampleId, { path });
    cellCache.dropSample(sampleId);
    set((s) => ({
      status: { ...s.status, [sampleId]: st },
      display: { ...s.display, [sampleId]: st.display ?? [] },
      errors: { ...s.errors, [sampleId]: null },
    }));
    return st;
  },

  detach: async (sampleId) => {
    await api.images.detach(sampleId);
    cellCache.dropSample(sampleId);
    set((s) => {
      const status = { ...s.status };
      delete status[sampleId];
      return { status };
    });
    await get().load(sampleId, true);
  },

  setChannel: (sampleId, slot, patch) =>
    set((s) => ({
      display: {
        ...s.display,
        [sampleId]: (s.display[sampleId] ?? []).map((d) =>
          d.slot === slot ? { ...d, ...patch } : d,
        ),
      },
    })),

  resetChannels: (sampleId) =>
    set((s) => ({
      display: { ...s.display, [sampleId]: [...(s.status[sampleId]?.display ?? [])] },
    })),

  setView: (v) => set({ view: v }),
  setThumb: (h) => set({ thumb: Math.max(32, Math.min(200, Math.round(h))) }),
  setSort: (by, descending) =>
    set((s) => ({ sortBy: by, descending: descending ?? s.descending })),
  reshuffle: () => set((s) => ({ seed: s.seed + 1 })),
  setPopulation: (p) => set({ population: p }),
  setHover: (on) => set({ hover: on }),
}));

/** 新しい既定に、ユーザが変えた値（同じ slot・同じ名前のもの）を重ねる。 */
export function mergeDisplay(
  prev: readonly ImageChannelDisplay[] | undefined,
  next: readonly ImageChannelDisplay[],
): ImageChannelDisplay[] {
  if (!prev?.length) return [...next];
  return next.map((d) => {
    const old = prev.find((p) => p.slot === d.slot && p.name === d.name);
    return old ? { ...d, ...old } : d;
  });
}

/** 画像のある可能性があるか（S8 / A8 の FCS か、画像の列があるか）。タブを出すかの判断用。 */
export function mayHaveImages(sample: {
  keywords?: Record<string, string>;
  channels?: { name: string }[];
} | null | undefined): boolean {
  if (!sample) return false;
  if (sample.channels?.some((c) => c.name === "WaveformPresent")) return true;
  const cyt = sample.keywords?.["$CYT"] ?? "";
  return /discover/i.test(cyt);
}

// ---------------------------------------------------------------------------
// 復号済みの細胞（イベント単位）
// ---------------------------------------------------------------------------
const CACHE_MAX = 600;

/**
 * イベント単位の画素のキャッシュ。★取りに行くのはまとめて（1回 60 件まで）。
 * 一覧の1ページ分を1回の往復で済ませる。
 */
class CellCache {
  private map = new Map<string, Promise<CellPlanes | null>>();

  private key(sampleId: string, path: string, event: number) {
    return `${sampleId}\u0000${path}\u0000${event}`;
  }

  peek(sampleId: string, path: string, event: number): Promise<CellPlanes | null> | undefined {
    return this.map.get(this.key(sampleId, path, event));
  }

  /**
   * `events` の細胞を返す（無いものだけサーバへ取りに行く）。
   * ★取りに行った要求は**途中で止めない**（AbortSignal を渡さない）。ここは複数の画面で
   *   共有するキャッシュで、ページを素早く送ったときに前の要求を止めると、同じ細胞を
   *   待っている次の画面まで「中止」で空になる。古い結果を画面に出さないのは呼び出し側
   *   （lib/latest.ts の commit）の役目。
   */
  async get(
    sampleId: string,
    path: string,
    events: readonly number[],
  ): Promise<Map<number, CellPlanes>> {
    const want = events.filter((e) => !this.map.has(this.key(sampleId, path, e)));
    for (let i = 0; i < want.length; i += 60) {
      const chunk = want.slice(i, i + 60);
      const req = api.images
        .pixels({ sample_id: sampleId, events: chunk })
        .then(async (res) => {
          const out = new Map<number, CellPlanes>();
          for (const p of res.images) out.set(p.event, await decodeCellImage(p));
          return out;
        });
      for (const e of chunk) {
        const k = this.key(sampleId, path, e);
        this.map.set(
          k,
          req.then((m) => m.get(e) ?? null).catch((err) => {
            this.map.delete(k);             // ★失敗は覚えない（次に開いたときに取り直す）
            throw err;
          }),
        );
      }
    }
    this.trim();
    const out = new Map<number, CellPlanes>();
    await Promise.all(
      events.map(async (e) => {
        const c = await this.map.get(this.key(sampleId, path, e));
        if (c) out.set(e, c);
      }),
    );
    return out;
  }

  clear() {
    this.map.clear();
  }

  dropSample(sampleId: string) {
    for (const k of [...this.map.keys()]) if (k.startsWith(`${sampleId}\u0000`)) this.map.delete(k);
  }

  private trim() {
    while (this.map.size > CACHE_MAX) {
      const first = this.map.keys().next().value;
      if (first === undefined) break;
      this.map.delete(first);
    }
  }
}

export const cellCache = new CellCache();
