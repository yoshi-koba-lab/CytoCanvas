/**
 * 画面だけが持つ状態（配置・表示変換・軸・見た目）を、変わるたびにサーバへ預ける。
 *
 * ゲートと補正はサーバが持っているが、これらは画面にしかない。預けておけば、
 * 再読込・クラッシュ・別の書類を開く・保存のどれでも失われない
 * （サーバ側は api/autosaver.py が自動保存する）。
 *
 * - 送るのは変わった項目だけ（PUT /api/session/client。ui はキーごと）。
 * - 送れなかった分は覚えておいて、つながったら送り直す。
 * - 動くのは {@link armPersist} の後だけ。書類を開いている途中の中途半端な
 *   状態を送らないため。
 */
import api, { APIError } from "../api/client.ts";
import type {
  ClientStateRequest,
  DisplaySpec,
  ImageChannelDisplay,
  Layout,
  SessionStatus,
} from "../api/types.ts";
import { extrasToSpec } from "../lib/extras.ts";
import { useDisplayStore } from "./display.ts";
import type { PlotSettings } from "./display.ts";
import { useImagesStore } from "./images.ts";
import { currentLayout, useLayoutStore } from "./layout.ts";
import { useSessionStore } from "./session.ts";
import { statsDoc, useStatsTable } from "./statsTable.ts";
import { useUIStore } from "./ui.ts";
import { currentSingle, useViewStore } from "./view.ts";

/** ui のキー。★サーバの core/autosave.py（VOLATILE_UI）と合わせること。 */
export const UI_AXIS = "axis_range_mode";
export const UI_STYLE = "plot_style";
export const UI_IMAGES = "images";
export const UI_VIEW = "view";
/** 統計の表（store/statsTable.ts）。 */
export const UI_STATS = "stats_table";
/** 装置ごとに変えた軸（store/display.ts の ownSpecs）。 */
export const UI_OWN_AXES = "axes_by_instrument";

/** plot のうち「見た目」だけ（どの母集団・軸を見ているかは view に入る）。 */
export const STYLE_KEYS = [
  "colormap",
  "colormapReverse",
  "background",
  "backgroundLocked",
  "showOutliers",
  "histBins",
  "histSmooth",
  "style",
  "relief",
  "terrain",
  "terrainReverse",
] as const satisfies readonly (keyof PlotSettings)[];

/** ワークシートに書ける表示変換（core/wscheck.py の DISPLAY_TYPES）。 */
const DOC_DISPLAY_TYPES = new Set(["linear", "log", "asinh", "logicle"]);

const DEBOUNCE_MS = 700;
const RETRY_MS = 3000;
/** keepalive で送れる本文の上限（ブラウザの制限は 64KB）。 */
const KEEPALIVE_MAX = 60_000;

export interface ClientSections {
  layout: Layout;
  displays: Record<string, DisplaySpec>;
  ranges: Record<string, [number, number]>;
  ui: Record<string, unknown>;
}

/** 既定から変えた画像の見せ方だけ（変えていないものは FCS の設定に従う）。 */
function changedImageDisplays(): Record<string, ImageChannelDisplay[]> {
  const im = useImagesStore.getState();
  const out: Record<string, ImageChannelDisplay[]> = {};
  for (const [sid, list] of Object.entries(im.display)) {
    const base = im.status[sid]?.display;
    // まだ画像を探していないサンプルは、読み込んだ値をそのまま持ち越す
    if (!base || JSON.stringify(list) !== JSON.stringify(base)) {
      if (list.length) out[sid] = list;
    }
  }
  return out;
}

function docSpecs(specs: Record<string, DisplaySpec>): Record<string, DisplaySpec> {
  return Object.fromEntries(
    Object.entries(specs).filter(([, sp]) => sp && DOC_DISPLAY_TYPES.has(sp.type)),
  );
}

/** いまの画面の状態を、送る形にまとめる。 */
export function collectSections(): ClientSections {
  const d = useDisplayStore.getState();
  const im = useImagesStore.getState();
  const v = useViewStore.getState();
  const displays = docSpecs(d.specs);
  const style: Record<string, unknown> = {};
  for (const k of STYLE_KEYS) style[k] = d.plot[k];
  const images = changedImageDisplays();
  const single = currentSingle();
  return {
    layout: currentLayout(),
    displays,
    ranges: d.fixedRanges,
    ui: {
      [UI_AXIS]: { x: d.plot.xRangeMode, y: d.plot.yRangeMode },
      [UI_STYLE]: style,
      [UI_IMAGES]: Object.keys(images).length ? { display: images } : null,
      [UI_STATS]: statsDoc(),
      [UI_OWN_AXES]: Object.keys(d.ownSpecs).length
        ? Object.fromEntries(Object.entries(d.ownSpecs).map(([k, t]) => [k, docSpecs(t)]))
        : null,
      [UI_VIEW]: {
        sample: useSessionStore.getState().activeSampleId,
        center: v.center,
        tile: useLayoutStore.getState().selectedId,
        panes: v.panes,
        tab: useUIStore.getState().panelTab,
        single: { ...single, extras: extrasToSpec(single.extras) },
        images: {
          view: im.view,
          thumb: im.thumb,
          sortBy: im.sortBy,
          descending: im.descending,
          seed: im.seed,
          population: im.population,
          hover: im.hover,
        },
      },
    },
  };
}

/** 最後に届いた内容（項目ごとの JSON）。 */
type Sent = Record<string, string>;

function flatten(s: ClientSections): Record<string, unknown> {
  const out: Record<string, unknown> = {
    layout: s.layout,
    displays: s.displays,
    ranges: s.ranges,
  };
  for (const [k, v] of Object.entries(s.ui)) out[`ui.${k}`] = v;
  return out;
}

/** 届いた内容との差だけを組む。変わっていなければ null。 */
export function diffSections(
  cur: ClientSections,
  sent: Sent,
): { body: ClientStateRequest; keys: Sent } | null {
  const body: Record<string, unknown> = {};
  const ui: Record<string, unknown> = {};
  const keys: Sent = {};
  for (const [k, v] of Object.entries(flatten(cur))) {
    const text = JSON.stringify(v ?? null);
    if (sent[k] === text) continue;
    keys[k] = text;
    if (k.startsWith("ui.")) ui[k.slice(3)] = v;
    else body[k] = v;
  }
  if (!Object.keys(keys).length) return null;
  if (Object.keys(ui).length) body.ui = ui;
  return { body: body as ClientStateRequest, keys };
}

let armed = false;
let sent: Sent = {};
/**
 * 「ここまでは保存済み」とする時点の内容（届いたら null に戻す）。
 * ★内容ごと取っておく。届くまでの間に変えた分まで「保存済み」にしないため。
 */
let baseline: ClientSections | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let inflight: Promise<boolean> | null = null;
let installed = false;
let onStatus: ((s: SessionStatus) => void) | null = null;

/** 送った返事（サーバの状態）を受け取る（store/document.ts）。 */
export function setPersistListener(fn: ((s: SessionStatus) => void) | null): void {
  onStatus = fn;
}

/** 書類を開き終えた。ここから先の変更を預ける。 */
export function armPersist(opts: { baseline: boolean }): void {
  install();
  armed = true;
  sent = {};
  if (timer) clearTimeout(timer);
  timer = null;
  baseline = opts.baseline ? collectSections() : null;
  schedule(0);
}

/**
 * 書類を入れ替える間は止める。まだ送っていない分は {@link flushPersist} を先に。
 * ★送っている最中の分が届くまで待つ。入れ替えた後の書類に、前の配置が書かれるのを防ぐ。
 */
export async function disarmPersist(): Promise<void> {
  armed = false;
  baseline = null;
  if (timer) clearTimeout(timer);
  timer = null;
  await inflight;
}

export function persistArmed(): boolean {
  return armed;
}

function schedule(ms: number): void {
  if (!armed) return;
  // ★「ここまでは保存済み」は、操作が続いていても先に送る。遅れると、その間の操作まで保存済みになる
  if (timer && baseline) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void flushPersist();
  }, ms);
  (timer as unknown as { unref?: () => void }).unref?.();
}

async function send(keepalive: boolean): Promise<boolean> {
  // 閉じる直前は1回しか送れないので、最新の内容だけを送る
  const base = keepalive ? null : baseline;
  const diff = diffSections(base ?? collectSections(), sent);
  if (!diff && !base) return true;
  const body: ClientStateRequest = { ...(diff?.body ?? {}) };
  if (base) body.baseline = true;
  const small = keepalive && JSON.stringify(body).length < KEEPALIVE_MAX;
  try {
    const st = await api.session.putClient(body, small ? { keepalive: true } : undefined);
    sent = { ...sent, ...(diff?.keys ?? {}) };
    onStatus?.(st);
  } catch (e) {
    const err = e instanceof APIError ? e : null;
    if (err?.isStale) return false;        // 別の画面が書類を替えた。読み直しに任せる
    if (err?.kind === "http" && !err.isBackendDown) {
      // 中身が受け付けられない。同じものを送り続けても通らないので、次に変わるまで待つ
      sent = { ...sent, ...(diff?.keys ?? {}) };
      if (baseline === base) baseline = null;
      useUIStore.getState().push("warning", "画面の設定を保存できませんでした。", err.detail);
      return false;
    }
    schedule(RETRY_MS);
    return false;
  }
  if (!base) return true;
  if (baseline === base) baseline = null;
  return armed ? send(false) : true;      // その時点より後の変更
}

/** 溜まっている分をいま送る（保存・別の書類を開く前）。届いたら true。 */
export async function flushPersist(opts: { keepalive?: boolean } = {}): Promise<boolean> {
  if (timer) clearTimeout(timer);
  timer = null;
  if (opts.keepalive) return armed ? send(true) : true;   // 閉じる直前は待てない
  while (inflight) await inflight;
  if (!armed) return true;
  const mine = send(false).finally(() => {
    if (inflight === mine) inflight = null;
  });
  inflight = mine;
  return mine;
}

function install(): void {
  if (installed) return;
  installed = true;
  const changed = () => schedule(DEBOUNCE_MS);
  useLayoutStore.subscribe(changed);
  useDisplayStore.subscribe(changed);
  useImagesStore.subscribe(changed);
  useViewStore.subscribe(changed);
  useStatsTable.subscribe(changed);
  useSessionStore.subscribe((s, p) => {
    if (s.activeSampleId !== p.activeSampleId) changed();
  });
  useUIStore.subscribe((s, p) => {
    if (s.panelTab !== p.panelTab) changed();
  });
  if (typeof window !== "undefined") {
    // ★閉じる・再読込の直前に、まだ送っていない分を送り切る
    window.addEventListener("pagehide", () => void flushPersist({ keepalive: true }));
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") void flushPersist({ keepalive: true });
    });
  }
}
