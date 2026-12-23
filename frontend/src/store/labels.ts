/**
 * チャネルの「ターゲット名」（抗体が見ている分子の名前）。
 *
 * ★なぜ要るか: このパネルの FCS は **$PnS が $PnN と同じ値**（"Alexa 488-A" 等）で、
 *   抗体のターゲット名がどこにも入っていない。軸が "APC-A" のままだと図が読めないので、
 *   ユーザが "CD4" のように自分で付けられるようにする。
 *
 * ★色素名（$PnN = 検出器名）は FCS 由来の一次キーなので **変更しない**。
 *   ゲート・補正行列・統計は全部 $PnN で紐づいている（store/session.ts の
 *   コメント参照）。ここで持つのは「見せ方」だけ。
 *
 * ★2層で持つ:
 *   - global    … 全サンプル共通（既定のスコープ）
 *   - perSample … サンプル個別。**global より優先**。
 *   PerCP-Cy5.5-A がチューブによって CD45 だったり CD11b だったりするので、
 *   共通だけでは足りない。
 *
 * ★引き当ての順番は **サーバと同じ**にすること:
 *     perSample → global → $PnS（$PnN と違うときだけ）→ $PnN
 *   サーバ（core/store.py の channel_label）はこの順で解決していて、
 *   サーバが焼くもの（統計 CSV の見出し・ページ書き出しの軸ラベル）は全部それで
 *   出る。フロントが $PnS を飛ばすと、**同じ図なのに画面は "APC-A"、書き出しは
 *   "CD4"** という食い違いになる（この装置は $PnS = $PnN なので影響が無いが、
 *   他機種の FCS を読むと出る）。
 *
 * ★名前は**書類のもの**。別の実験を開いたときに、前の実験の名前を勝手に付けない
 *   （同じ色素でも抗体は違うので、軸の名前が静かに間違う）。最後に使った名前は
 *   この端末に覚えておき、同じパネルを開いたときに「使うか」を選べるようにする
 *   （{@link lastLabelsFor}）。
 * ★サーバとの出し入れは load()/save() の2本だけ。
 */
import { useCallback } from "react";
import { create } from "zustand";
import api from "../api/client.ts";
import { useSessionStore } from "./session.ts";
import type { ChannelLabelsPutRequest } from "../api/types.ts";
import {
  DEFAULT_AXIS_LABEL_MODE,
  formatAxisLabel,
} from "../render/axis.ts";
import type { AxisLabelMode } from "../render/axis.ts";

export type { AxisLabelMode };
export { AXIS_LABEL_MODES, DEFAULT_AXIS_LABEL_MODE, formatAxisLabel } from "../render/axis.ts";

/** 編集スコープ。既定は「全サンプル共通」。 */
export type LabelScope = "global" | "sample";

/**
 * 入力補助の候補（datalist）。
 * ★**決め打ちで自動入力しない**。あくまで打鍵を減らすためのサジェスト。
 *   同じ色素でも、チューブごとに標的が違うことがある。
 */
export const SUGGESTED_TARGETS: string[] = [
  "CD3",
  "CD45",
  "CD11b",
  "CD4",
  "CD8",
  "CD19",
  "CD326",
  "CD34",
  "CD24",
  "CD90",
  "Sca-1",
  "Ter119",
  "MHCII",
  "Lineage",
  "Live/Dead",
];

const STORAGE_KEY = "facs.channelLabels.v1";
const SAVE_DEBOUNCE_MS = 600;

/** この端末に覚えておくもの: 名前の出し方と、最後に使った共通の名前。 */
interface Persisted {
  global: Record<string, string>;
  mode: AxisLabelMode;
}

function isMode(v: unknown): v is AxisLabelMode {
  return v === "target" || v === "target_dye" || v === "dye";
}

/** 文字列だけを残す（サーバ/localStorage からの入力を信用しない）。 */
function cleanFlat(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== "object") return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "string" && val.trim()) out[k] = val.trim();
  }
  return out;
}

function cleanNested(v: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  if (!v || typeof v !== "object") return out;
  for (const [sid, m] of Object.entries(v as Record<string, unknown>)) {
    const inner = cleanFlat(m);
    if (Object.keys(inner).length) out[sid] = inner;
  }
  return out;
}

function readLocal(): Partial<Persisted> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const j = JSON.parse(raw) as Partial<Persisted>;
    return {
      global: cleanFlat(j.global),
      mode: isMode(j.mode) ? j.mode : undefined,
    };
  } catch {
    return {};
  }
}

function writeLocal(p: Persisted): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(p));
  } catch {
    /* 保存できなくても画面は動く */
  }
}

interface LabelState {
  /** $PnN -> ターゲット名（全サンプル共通）。 */
  global: Record<string, string>;
  /** sample_id -> ($PnN -> ターゲット名)。global を上書きする。 */
  perSample: Record<string, Record<string, string>>;
  /** 表示名の出し方。既定は "ターゲット（色素）"。 */
  mode: AxisLabelMode;
  /** ChannelPanel の編集スコープ。既定は「全サンプル共通」。 */
  scope: LabelScope;
  /** サーバに反映できているか。null = まだ試していない / false = ローカルのみ。 */
  serverSynced: boolean | null;
  saving: boolean;

  /** 引き当て。perSample が勝つ。未設定なら null。 */
  targetFor: (channel: string | null, sampleId?: string | null) => string | null;
  /** 指定スコープに入っている生の値（編集欄に出す値）。 */
  rawTarget: (channel: string, scope: LabelScope, sampleId: string | null) => string;
  /** 軸・ドロップダウン・列見出しに出す1行。未設定なら色素名。 */
  labelFor: (channel: string | null, sampleId?: string | null) => string;

  /** 空文字を渡すと削除（＝ global / 色素名にフォールバック）。 */
  setTarget: (
    channel: string,
    target: string,
    scope: LabelScope,
    sampleId: string | null,
  ) => void;
  setMode: (mode: AxisLabelMode) => void;
  setScope: (scope: LabelScope) => void;
  /** そのサンプルの個別設定を全部消す（共通に戻す）。 */
  clearSample: (sampleId: string) => void;
  /** 共通の名前をまとめて入れる（{@link lastLabelsFor} の結果など）。 */
  applyGlobal: (names: Record<string, string>) => void;

  /** サーバ（＝いまの書類）の名前に合わせる。書類に無ければ「無い」が正しい。 */
  load: () => Promise<void>;
  /** 画面 → サーバ。 */
  save: () => Promise<void>;
  /**
   * 溜まっているデバウンスを今すぐ吐き出す。
   * ★ワークスペース保存の直前に必ず呼ぶこと。打鍵から 600ms 以内に
   *   「保存」を押すと、まだサーバに届いていない名前が JSON に載らない。
   */
  flush: () => Promise<void>;
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

export const useLabelStore = create<LabelState>()((set, get) => ({
  global: {},
  perSample: {},
  mode: readLocal().mode ?? DEFAULT_AXIS_LABEL_MODE,
  scope: "global",
  serverSynced: null,
  saving: false,

  targetFor: (channel, sampleId) => {
    if (!channel) return null;
    const s = get();
    const per = sampleId ? s.perSample[sampleId]?.[channel] : undefined;
    if (per && per.trim()) return per;
    const g = s.global[channel];
    if (g && g.trim()) return g;
    // ★ここで打ち切らない。サーバは $PnS まで見る（冒頭のコメント）。
    return stainTarget(channel, sampleId ?? null);
  },

  rawTarget: (channel, scope, sampleId) => {
    const s = get();
    if (scope === "sample") {
      return (sampleId ? s.perSample[sampleId]?.[channel] : "") ?? "";
    }
    return s.global[channel] ?? "";
  },

  labelFor: (channel, sampleId) => {
    if (!channel) return "";
    const s = get();
    return formatAxisLabel(channel, s.targetFor(channel, sampleId), s.mode);
  },

  setTarget: (channel, target, scope, sampleId) => {
    const v = target.trim();
    set((s) => {
      if (scope === "sample") {
        // サンプル未選択なら共通に落とす（黙って消えるより良い）
        if (!sampleId) {
          const g = { ...s.global };
          if (v) g[channel] = v;
          else delete g[channel];
          return { global: g };
        }
        const cur = { ...(s.perSample[sampleId] ?? {}) };
        if (v) cur[channel] = v;
        else delete cur[channel];
        const per = { ...s.perSample };
        if (Object.keys(cur).length) per[sampleId] = cur;
        else delete per[sampleId];
        return { perSample: per };
      }
      const g = { ...s.global };
      if (v) g[channel] = v;
      else delete g[channel];
      return { global: g };
    });
    scheduleSave(get);
  },

  setMode: (mode) => {
    set({ mode });
    scheduleSave(get);
  },

  setScope: (scope) => set({ scope }),

  clearSample: (sampleId) => {
    set((s) => {
      const per = { ...s.perSample };
      delete per[sampleId];
      return { perSample: per };
    });
    scheduleSave(get);
  },

  applyGlobal: (names) => {
    set((s) => ({ global: { ...s.global, ...cleanFlat(names) } }));
    scheduleSave(get);
  },

  load: async () => {
    let res;
    try {
      res = await api.channels.labels({ timeoutMs: 8000 });
    } catch {
      set({ serverSynced: false });
      return;
    }
    set({
      global: cleanFlat(res.global),
      perSample: cleanNested(res.per_sample),
      serverSynced: true,
    });
    persist(get);
  },

  save: async () => {
    const s = get();
    // ★replace:true が要る。サーバの既定は部分更新なので、消したターゲット名が
    //   （キーごと落ちるため）サーバ側に残ってしまう。全量を持っているのは UI 側。
    // ★★送る前に「いま読み込んでいるサンプルに実在する $PnN」だけに絞る。
    //   サンプルを閉じると、もう無いチャネルの名前が残る。サーバは知らない
    //   チャネルを 400 UNKNOWN_CHANNEL で弾くので、絞らないと **PUT 全体が
    //   落ちて以後どの名前も届かなくなる**。
    const body: ChannelLabelsPutRequest = {
      global: pruneFlat(s.global),
      per_sample: prunePerSample(s.perSample),
      replace: true,
    };
    persist(get);
    set({ saving: true });
    try {
      await api.channels.putLabels(body, { timeoutMs: 8000 });
      set({ serverSynced: true });
    } catch {
      set({ serverSynced: false });
    } finally {
      set({ saving: false });
    }
  },

  flush: async () => {
    // ★溜まっていなければ送らない（送ると、何も変えていないのに履歴が1段増える）
    if (!saveTimer && get().serverSynced !== false) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    await get().save();
  },
}));

/**
 * $PnS 由来の既定ターゲット名（サーバの `_default_target` と同じ規則）。
 *
 * ★$PnS が $PnN と同じ文字列なら「名前が無い」のと同じなので null にする
 *   （この装置（BD FACSLyric / FACSuite）はそう書くので、実データでは常に null）。
 * ★サンプルを指定されたらそのファイルの $PnS だけを見る（サーバと同じ）。
 *   指定が無い呼び方（軸ラベル・ドロップダウン）はアクティブなサンプル →
 *   そのチャネルを持つ最初のサンプル、の順に見る。
 * ★GET /api/channels/labels の `resolved` は**使わない**。あれはサーバ側の
 *   引き当て結果（$PnS 由来を含む）なので、取り込むと save({replace:true}) が
 *   それを「ユーザが付けた名前」としてサーバに書き戻してしまう。
 *   ここは session ストアが既に持っている channels[].stain を読むだけにする。
 */
function stainTarget(channel: string, sampleId: string | null): string | null {
  const { samples, activeSampleId } = useSessionStore.getState();
  if (!samples.length) return null;
  const of = (sid: string | null) => {
    if (!sid) return undefined;
    return samples.find((s) => s.sample_id === sid)?.channels?.find((c) => c.name === channel);
  };
  const meta = sampleId
    ? of(sampleId)
    : (of(activeSampleId) ??
      samples.map((s) => s.channels?.find((c) => c.name === channel)).find((c) => !!c));
  const stain = typeof meta?.stain === "string" ? meta.stain.trim() : "";
  return stain && stain !== channel ? stain : null;
}

/**
 * いま読み込んでいるサンプルに実在する $PnN の集合。
 * 1本も開いていなければ null（＝絞らない。サーバ側も素通しする）。
 */
function knownChannels(): Set<string> | null {
  const samples = useSessionStore.getState().samples;
  if (!samples.length) return null;
  const out = new Set<string>();
  for (const s of samples) for (const c of s.channels) out.add(c.name);
  return out.size ? out : null;
}

function pruneFlat(m: Record<string, string>): Record<string, string> {
  const known = knownChannels();
  if (!known) return m;
  const out: Record<string, string> = {};
  for (const [ch, t] of Object.entries(m)) if (known.has(ch)) out[ch] = t;
  return out;
}

function prunePerSample(
  m: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> {
  const known = knownChannels();
  if (!known) return m;
  const out: Record<string, Record<string, string>> = {};
  for (const [sid, inner] of Object.entries(m)) {
    const kept: Record<string, string> = {};
    for (const [ch, t] of Object.entries(inner)) if (known.has(ch)) kept[ch] = t;
    // 空になったサンプルは送らない。save() は replace:true なので、
    // リクエストに無いサンプルの個別設定はサーバ側で消える（同じ結果）。
    if (Object.keys(kept).length) out[sid] = kept;
  }
  return out;
}

function persist(get: () => LabelState): void {
  const s = get();
  // ★名前の無い書類を開いても、最後に使った名前は消さない
  const global = Object.keys(s.global).length ? s.global : (readLocal().global ?? {});
  writeLocal({ global, mode: s.mode });
}

/**
 * 最後に使った共通の名前のうち、`channels` に当てはまるもの。
 * ★その名前を付けたチャネルが**全部**そろっているときだけ返す（同じパネルとみなす）。
 */
export function lastLabelsFor(channels: Iterable<string>): Record<string, string> | null {
  const names = readLocal().global ?? {};
  const keys = Object.keys(names);
  if (!keys.length) return null;
  const have = new Set(channels);
  return keys.every((k) => have.has(k)) ? names : null;
}

/** 打鍵ごとに PUT を投げない。localStorage は即時、サーバは少し待ってから。 */
function scheduleSave(get: () => LabelState): void {
  persist(get);
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void get().save();
  }, SAVE_DEBOUNCE_MS);
}

// ---------------------------------------------------------------------------
// React の外から使う版（描画・エクスポート・ゲート名の既定値）
//
// ★アプリ全体でこの2本だけを使う。表示名の組み立てを他所に散らさない。
// ---------------------------------------------------------------------------

/** 軸・ドロップダウン・列見出しの表示名。未設定なら色素名（$PnN）。 */
export function channelLabel(
  channel: string | null | undefined,
  sampleId?: string | null,
): string {
  if (!channel) return "";
  return useLabelStore.getState().labelFor(channel, sampleId ?? null);
}

/** ターゲット名が付いているか（付いていなければ null）。 */
export function channelTarget(
  channel: string | null | undefined,
  sampleId?: string | null,
): string | null {
  if (!channel) return null;
  return useLabelStore.getState().targetFor(channel, sampleId ?? null);
}

/**
 * React 用。**ラベルを編集したら軸もドロップダウンも即座に描き直る**ように、
 * ストアを購読したうえで表示名を返す関数を渡す。
 * （`channelLabel()` は getState を読むだけなので再描画のきっかけにならない）
 */
export function useChannelLabeler(
  sampleId?: string | null,
): (channel: string | null | undefined, overrideSampleId?: string | null) => string {
  const mode = useLabelStore((s) => s.mode);
  const global = useLabelStore((s) => s.global);
  const perSample = useLabelStore((s) => s.perSample);
  // ★$PnS フォールバックの材料。購読しておかないと、サンプルを開いた直後の
  //   軸ラベルが古いまま（再描画のきっかけが無い）。
  const samples = useSessionStore((s) => s.samples);
  const sid = sampleId ?? null;
  return useCallback(
    (channel, overrideSampleId) => {
      if (!channel) return "";
      // タイルごとにサンプルが違うレイアウト画面では、第2引数で切り替える。
      const s = overrideSampleId !== undefined ? overrideSampleId : sid;
      const per = s ? perSample[s]?.[channel] : undefined;
      const t =
        per && per.trim()
          ? per
          : global[channel]?.trim() || stainTarget(channel, s ?? null);
      return formatAxisLabel(channel, t, mode);
    },
    // samples は stainTarget が getState() で読む（依存に置いて再生成させる）
    [mode, global, perSample, sid, samples],
  );
}
