/**
 * 統合 Undo/Redo。
 *
 * 履歴が2本ある（サーバ側のドキュメント履歴 / レイアウトのクライアント履歴）のを、
 * **ユーザには1つの「戻す」に見せる**ための操作ログ。
 *
 *   record("server", "ゲート追加 P3")   ← サーバ操作が成功した直後（api/client.ts が通知）
 *   record("layout", "タイル追加")       ← レイアウト操作時（store/layout.ts が通知）
 *
 *   undo() … ログの**末尾**を見て、kind に応じて
 *              server → POST /api/history/undo（＋ドキュメントの取り直し）
 *              layout → useLayoutStore.undo()
 *            を呼ぶ。redo() はその逆（future の先頭）。
 *   ⇒ 「最後にやったこと」が種類を問わず1回で戻る。
 *
 * ★メモリ方針（ユーザの要望）:
 *   - ログの1段は **{kind, label, at, seq} だけ**。文字列と数値しか持たない。
 *   - **イベントデータ（EventStore の float 配列。1データセットで 6.8MB、
 *     大きい FCS なら数百MB）への参照を絶対に入れない**。参照を持つと GC されず
 *     メモリが解放されない。プロットのビットマップ・GridResponse も同様に持たない。
 *   - レイアウトのスナップショットは store/layout.ts 側が
 *     {tiles, tileSize, autoArrange} を必要フィールドだけ deep copy して持つ
 *     （snapshotTile）。合計でも数KB。
 *   - 深さは **種類ごとに** HISTORY_LIMIT（= layout.ts の MAX_HISTORY = 5）。
 *     **上限を変えるのは store/layout.ts の MAX_HISTORY 1箇所**。
 *
 * ★深さを「種類ごと」に数える理由（混ぜて5段にしない）:
 *   実体の履歴は2本あって、**どちらも独立に5段持っている**
 *   （サーバ: core/history.py の MAX_HISTORY / レイアウト: layout.ts の past）。
 *   ログだけを混ぜて5段で切ると、サーバ操作2回のあとタイル操作を4回した時点で
 *   **サーバがまだ戻せる段がログから消える**。ログから消えた段は押しようが無い
 *   （ボタンはログの末尾で決まる）ので、GET /api/history が can_undo:true と
 *   言っているのに一生辿り着けない段ができる。ログの容量は実体の合計以上で
 *   なければならない。上限は 5×2 = 10段（= HISTORY_LOG_LIMIT。1段が数十バイト
 *   なので、混ぜて5段だった頃と比べても増えるのは 1KB 未満）。
 *
 * ★サーバ側の契約（backend/api/history.py）:
 *   - GET  /api/history        … can_undo / can_redo / past[] / future[] / limit / approx_bytes
 *   - POST /api/history/undo   … 戻せるものが無ければ **400 NOTHING_TO_UNDO**
 *   - POST /api/history/redo   … 同 NOTHING_TO_REDO
 *   400 は「エラー」ではなく「ログとサーバの段がずれた」なので、赤帯を出さずに
 *   ログだけ揃える（isNothingToApply）。
 *
 * ★undo/redo の応答は **適用後の past[] / future[] を丸ごと含む**
 *   （HistoryApplyResponse は HistoryResponse を継承している）。これが
 *   サーバ側の段の唯一の正なので、往復のたびにログのサーバ段をこれで
 *   組み直す（reconcileLog）。以前は「適用中に来た record() を無視する」
 *   という抑制窓で辻褄を合わせていたが、抑制されるのは取り直しの GET では
 *   なく（GET はそもそも record しない）、**その隙に完了した本物の操作**
 *   だった（例: ターゲット名の 600ms デバウンス PUT）。サーバの履歴には
 *   積まれてクライアントのログには積まれない ＝ 以後ずっと1段ずれる。
 *
 * ★バックエンドの /api/history がまだ無い場合:
 *   probeServer() が 404/405 を見て serverSupported=false にし、以後
 *   kind="server" の段は**積まない**（＝戻せない段をユーザに見せない）。
 *   レイアウトの「戻す/進む」だけがそのまま使える。
 */
import { useMemo } from "react";
import { create } from "zustand";
import api, {
  APIError,
  isNothingToApply,
  setDocMutationListener,
} from "../api/client.ts";
import type { DocMutation } from "../api/client.ts";
import type { GateCounts, HistoryActionResponse } from "../api/types.ts";
import {
  MAX_HISTORY,
  setLayoutOpListener,
  useLayoutStore,
} from "./layout.ts";
import type { LayoutSnapshot } from "./layout.ts";
import { useGateStore } from "./gates.ts";
import { useCompStore } from "./comp.ts";
import { useLabelStore } from "./labels.ts";
import { useUIStore } from "./ui.ts";

/**
 * 履歴の深さ（**種類ごと**）。★layout.ts の MAX_HISTORY が唯一の定義
 * （変更はそこ1箇所）。
 */
export const HISTORY_LIMIT = MAX_HISTORY;

export type HistoryKind = "server" | "layout";

/** ログに載る種類（server / layout）。深さの数え方はこの単位。 */
const HISTORY_KINDS: HistoryKind[] = ["server", "layout"];

/**
 * ログ全体の上限（= 種類の数 × HISTORY_LIMIT）。
 * ★画面の「履歴 n/上限」に出す分母はこちら。HISTORY_LIMIT を分母にすると
 *   種類を混ぜて操作したときに「7/5」のような表示になる。
 */
export const HISTORY_LOG_LIMIT = HISTORY_LIMIT * HISTORY_KINDS.length;

/** ログの1段。★文字列と数値だけ（イベントデータへの参照を持たない）。 */
export interface HistoryEntry {
  seq: number;
  kind: HistoryKind;
  /** 「ゲート追加 P3」のような日本語1行。tooltip にそのまま出す。 */
  label: string;
  at: number;
}

// ---------------------------------------------------------------------------
// メモリ量の見積り
// ---------------------------------------------------------------------------

/** JS オブジェクト1個ぶんの実装オーバーヘッド（控えめな見積り）。 */
const OBJ_OVERHEAD = 64;

function jsonBytes(v: unknown): number {
  let s: string;
  try {
    s = JSON.stringify(v) ?? "";
  } catch {
    return 0;
  }
  if (typeof TextEncoder !== "undefined") {
    try {
      return new TextEncoder().encode(s).length;
    } catch {
      /* fallthrough */
    }
  }
  return s.length;
}

/**
 * 履歴がいま抱えているおよそのバイト数。
 * ★「イベントデータを持っていない」ことをユーザに見せるための数字なので、
 *   ログの段 + レイアウトのスナップショット + サーバ側の申告値だけを足す。
 */
export function approxHistoryBytes(
  entries: HistoryEntry[],
  snapshots: LayoutSnapshot[],
  serverBytes = 0,
): number {
  let n = 0;
  for (const e of entries) n += jsonBytes(e) + OBJ_OVERHEAD;
  for (const s of snapshots) {
    n += jsonBytes(s) + OBJ_OVERHEAD * (1 + (s.tiles?.length ?? 0));
  }
  return n + Math.max(0, serverBytes);
}

/** 「1.4KB」のような短い表示。topbar に出す。 */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0B";
  if (n < 1024) return `${Math.round(n)}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}

// ---------------------------------------------------------------------------
// キーボードショートカット（⌘Z / ⇧⌘Z, Ctrl+Z / Ctrl+Shift+Z）
//
// ★入力中（input / textarea / select / contenteditable）は発火させない。
//   GateLayer.tsx の isTypingTarget と同じ判定。
// ★DOM に依存しない純関数にしてあるのは単体テスト（node 環境）のため。
// ---------------------------------------------------------------------------
export interface KeyLike {
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  target?: unknown;
  defaultPrevented?: boolean;
  /** IME 変換中（KeyboardEvent.isComposing）。 */
  isComposing?: boolean;
}

/** 文字入力中の要素か（ここでショートカットを奪うと入力が壊れる）。 */
export function isTypingTarget(t: unknown): boolean {
  if (!t || typeof t !== "object") return false;
  const el = t as { tagName?: unknown; isContentEditable?: unknown };
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return el.isContentEditable === true;
}

/**
 * キーイベント → 実行すべき操作。該当しなければ null。
 * ★z 以外のキー（ゲート作図中の Esc / Delete など）には一切触らない。
 */
export function shortcutAction(e: KeyLike | null | undefined): "undo" | "redo" | null {
  if (!e) return null;
  if (e.defaultPrevented === true) return null;
  if (e.isComposing === true) return null;
  if (typeof e.key !== "string" || e.key.toLowerCase() !== "z") return null;
  // ⌘（Mac）または Ctrl（Windows/Linux）。Alt 併用は別のショートカット。
  if (!(e.metaKey === true || e.ctrlKey === true)) return null;
  if (e.altKey === true) return null;
  if (isTypingTarget(e.target)) return null;
  return e.shiftKey === true ? "redo" : "undo";
}

// ---------------------------------------------------------------------------
// ラベル（api/client.ts の通知 → 日本語1行）
// ---------------------------------------------------------------------------
function gateLabel(m: DocMutation): string {
  const name = typeof m.name === "string" ? m.name.trim() : "";
  if (name) return name;
  const id = m.id ?? "";
  if (!id) return "";
  const g = useGateStore.getState().gates.find((x) => x.id === id);
  return g?.name || id.slice(0, 8);
}

export function labelOfMutation(m: DocMutation): string {
  switch (m.kind) {
    case "gate-add":
      return `ゲート追加 ${gateLabel(m)}`.trim();
    case "gate-edit":
      return `ゲート変更 ${gateLabel(m)}`.trim();
    case "gate-remove":
      return `ゲート削除 ${gateLabel(m)}`.trim();
    case "comp": {
      const n = typeof m.name === "string" ? m.name.trim() : "";
      return n ? `補正行列の変更（${n}）` : "補正行列の変更";
    }
    case "labels":
      return "ターゲット名の変更";
    default:
      return "変更";
  }
}

// ---------------------------------------------------------------------------
// ストア
// ---------------------------------------------------------------------------
export interface HistoryState {
  /** 古い→新しい。**末尾が「最後にやったこと」**。 */
  past: HistoryEntry[];
  /** 新しい→古い。**先頭が「次にやり直すこと」**。 */
  future: HistoryEntry[];
  /** サーバ側履歴が使えるか。null = 未確認。 */
  serverSupported: boolean | null;
  /** サーバ側履歴が申告してきたバイト数（表示用）。 */
  serverBytes: number;
  /**
   * サーバ側 undo/redo の往復中。ボタンを無効化して待っていることを見せる用。
   * ★取りこぼし防止は busy ではなく enqueue()（直列化キュー）が担う。
   */
  busy: boolean;

  record: (kind: HistoryKind, label: string) => void;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  /** GET /api/history でサーバ側履歴の有無を確かめる。 */
  probeServer: () => Promise<boolean>;
  setServerSupported: (v: boolean | null) => void;
  /** ログを空にする（ワークスペース読込・セッション初期化のあと）。 */
  reset: () => void;
}

let seq = 1;

/**
 * 種類ごとに HISTORY_LIMIT 段で打ち切る。
 *
 * ★「次に適用される側」から数えて残す。past は末尾が次の undo なので末尾から、
 *   future は先頭が次の redo なので先頭から。捨てるのは遠い方（＝実体側の
 *   履歴でも先に捨てられる方）。
 * ★混ぜて数えないこと。混ぜるとサーバがまだ戻せる段をログが隠す
 *   （このファイル冒頭の「深さを種類ごとに数える理由」）。
 */
export function capPerKind(
  list: HistoryEntry[],
  side: "past" | "future",
): HistoryEntry[] {
  const seen: Record<HistoryKind, number> = { server: 0, layout: 0 };
  const keep = new Set<HistoryEntry>();
  const order = side === "past" ? [...list].reverse() : list;
  for (const e of order) {
    if (seen[e.kind] >= HISTORY_LIMIT) continue;
    seen[e.kind] += 1;
    keep.add(e);
  }
  return list.filter((e) => keep.has(e));
}

/** 文字列だけを残す（サーバ実装の揺れ・欠落で落ちない）。 */
function strLabels(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/**
 * ログの片側（past または future）のサーバ段を、サーバの申告で置き換える。
 *
 * @param entries 積んだ順（**先頭がスタックの底 = 一番遠い段**）。
 *   past はそのまま、future は反転して渡す（future は先頭が「次に redo」= 頂）。
 * @param labels  サーバ側の段のラベル（同じ並び）
 *
 * ★**底を軸に**そろえる。undo は頂を取り、redo は頂に積み、record も頂に積む
 *   ので、底から数えた位置だけが往復で動かない。頂からそろえると、undo のたびに
 *   ラベルが1つずつずれて別の操作の名前を出す。
 * ★レイアウト段は「自分より底側にサーバ段が何段あったか」を保って挟み直す。
 *   これで種類混在の**順序**が壊れない（⌘Z は最後にやったことから戻る）。
 * ★サーバの方が段数が多い（クライアントのログが取りこぼしていた）ときは、
 *   増える段が底側なのか頂側なのかは分からないので頂に足す。深さを種類ごとに
 *   数えるようになった今、この状態は起動直後の種まきくらいでしか起きない。
 */
function mergeSide(
  entries: HistoryEntry[],
  labels: string[],
  mk: (label: string) => HistoryEntry,
): HistoryEntry[] {
  const srv = entries.filter((e) => e.kind === "server");
  const n = labels.length;
  const aligned = labels.map((label, k) =>
    // 既存の段は seq / at を保つ（同じ操作なら同じ1段として扱う）。
    srv[k] ? { ...srv[k], label } : mk(label),
  );
  const holes: HistoryEntry[][] = Array.from({ length: n + 1 }, () => []);
  let before = 0;
  for (const e of entries) {
    if (e.kind === "server") {
      before += 1;
      continue;
    }
    holes[Math.min(n, before)].push(e);
  }
  const out: HistoryEntry[] = [];
  for (let i = 0; i <= n; i += 1) {
    out.push(...holes[i]);
    if (i < n) out.push(aligned[i]);
  }
  return out;
}

/**
 * サーバの past/future を正としてログを組み直す（★取りこぼしの本丸）。
 *
 * @param since この seq 以降の段は「往復の**最中に**起きた本物の操作」。
 *   応答の past/future はサーバが応答を作った時点のもの（＝それより古い）なので、
 *   ここを上書きしてはいけない。上書きすると、まさに直そうとしている
 *   「隙に完了した操作が黙って消える」を再現してしまう。
 */
export function reconcileLog(
  log: { past: HistoryEntry[]; future: HistoryEntry[] },
  server: { past: string[]; future: string[] },
  since: number,
  mk: (label: string) => HistoryEntry,
): { past: HistoryEntry[]; future: HistoryEntry[] } {
  const fresh = log.past.filter((e) => e.seq >= since);
  const base = log.past.filter((e) => e.seq < since);
  const past = [...mergeSide(base, server.past, mk), ...fresh];
  // ★往復中に新しい操作が入っていたら「進む」は消える。サーバも同じことを
  //   している（core/history.py の record() が _future.clear()）ので、
  //   応答に載っている future はもう存在しない段の写し。
  const future = fresh.length
    ? []
    : mergeSide([...log.future].reverse(), [...server.future].reverse(), mk).reverse();
  return { past: capPerKind(past, "past"), future: capPerKind(future, "future") };
}

/**
 * undo/redo の直列化キュー。
 * ★サーバ往復（POST /api/history/undo → ドキュメント取り直し）の途中に
 *   次の1段を走らせない。⌘Z を連打しても1段ずつ順に処理される。
 */
let chain: Promise<void> = Promise.resolve();

function enqueue(fn: () => Promise<void>): Promise<void> {
  // 前の1段が失敗しても列は止めない（第2引数にも fn を渡す）。
  chain = chain.then(fn, fn);
  return chain;
}

function isUnsupported(e: unknown): boolean {
  if (!(e instanceof APIError)) return false;
  return e.kind === "http" && (e.status === 404 || e.status === 405 || e.status === 501);
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * undo/redo のあとのゲート件数の取り扱い。
 *
 * ★サーバは戻した結果の件数を `counts` で返してくる（backend/api/history.py）。
 *   これを使えば「古い件数が表示に残る」のを **追加の通信もメモリも無しで**防げる。
 * ★`recount:"deferred"` は「補正が変わってマスクを全部捨てた」の合図。
 *   ここで全サンプルを数え直すと補正済み配列（1本 6.8MB〜数百MB）を全部抱えるので、
 *   **手元の件数を捨てる**だけにする（GateTree は「—」を出す）。実際の数え直しは
 *   compKey の変化で走る /api/stats・/api/plot に任せる。
 */
function applyCounts(res: HistoryActionResponse | null | undefined): void {
  const gs = useGateStore.getState();
  const alive = new Set(gs.gates.map((g) => g.id));
  const deferred = res?.recount === "deferred" || res?.comp_changed === true;
  const counts = (res?.counts ?? {}) as Record<string, Record<string, GateCounts>>;

  useGateStore.setState((s) => {
    if (deferred) return { counts: {} }; // ★古い件数を残さない（嘘の数字を出さない）
    const next: Record<string, Record<string, GateCounts>> = {};
    for (const [sid, per] of Object.entries(s.counts)) {
      const kept: Record<string, GateCounts> = {};
      for (const [gid, c] of Object.entries(per ?? {})) {
        if (alive.has(gid)) kept[gid] = c; // 消えたゲートの件数は捨てる
      }
      next[sid] = kept;
    }
    for (const [sid, per] of Object.entries(counts)) {
      next[sid] = { ...(next[sid] ?? {}) };
      for (const [gid, c] of Object.entries(per ?? {})) {
        if (alive.has(gid)) next[sid][gid] = c;
      }
    }
    return { counts: next };
  });
}

/**
 * サーバ側の undo/redo が済んだあと、ドキュメント状態を取り直す。
 * ★取り直すのは「ドキュメント」だけ（ゲート木 / 補正行列 / ターゲット名）。
 *   イベントデータは触らない = 再読込は起きない。
 * ★`changed` が来ていればその範囲だけ、無ければ3つとも取り直す。
 */
async function resyncDocument(changed: string[] | null | undefined): Promise<void> {
  const list = Array.isArray(changed) ? changed.filter((s) => typeof s === "string") : [];
  const want = (k: string) => !list.length || list.includes(k);
  if (want("gates")) {
    try {
      await useGateStore.getState().load();
    } catch {
      /* 取り直しに失敗しても画面は生かす（ui.ts 側で通知済み） */
    }
  }
  if (want("comp")) {
    try {
      await useCompStore.getState().load();
    } catch {
      /* 同上 */
    }
  }
  if (want("labels")) {
    try {
      // ★serverWins: true。サーバが「消した」名前をローカルから押し戻さない。
      await useLabelStore.getState().load({ serverWins: true });
    } catch {
      /* 同上（/api/channels/labels は未実装でも動く） */
    }
  }
}

export const useHistoryStore = create<HistoryState>()((set, get) => {
  /**
   * サーバ側履歴が無いと分かったときの後始末。
   * `notify=false` は起動時の探り（GET /api/history）用。まだ誰も「戻す」を
   * 押していないので、起動しただけで警告帯を出さない。
   */
  const markUnsupported = (notify = true) => {
    // ★案内は「使える→使えない」に落ちた1回だけ（毎回押すたびに赤帯を増やさない）。
    const first = get().serverSupported !== false;
    set((s) => ({
      serverSupported: false,
      serverBytes: 0,
      // 戻せない段をログに残さない（押しても何も起きないボタンを作らない）。
      past: s.past.filter((e) => e.kind !== "server"),
      future: s.future.filter((e) => e.kind !== "server"),
    }));
    if (first && notify) {
      useUIStore
        .getState()
        .push(
          "warning",
          "このバックエンドはゲート・補正の Undo/Redo に未対応です（ワークシートの戻す/進むだけ使えます）。",
        );
    }
  };

  /** サーバ応答の付随情報（バイト数など）を取り込む。 */
  const absorb = (res: { approx_bytes?: number } | null | undefined) => {
    const b = num(res?.approx_bytes);
    if (b != null) set({ serverBytes: b });
  };

  /**
   * 適用できなかった段をログから外すだけ（反対側には積まない）。
   * サーバの段とクライアントのログがずれたときの復旧。
   */
  const dropOnly = (dir: "undo" | "redo") =>
    set((st) =>
      dir === "undo" ? { past: st.past.slice(0, -1) } : { future: st.future.slice(1) },
    );

  /** ログの1段を反対側へ移す（実体側の適用が済んだあと）。 */
  const shift = (entry: HistoryEntry, dir: "undo" | "redo") =>
    set((st) =>
      dir === "undo"
        ? {
            past: st.past.slice(0, -1),
            future: capPerKind([entry, ...st.future], "future"),
          }
        : {
            future: st.future.slice(1),
            past: capPerKind([...st.past, entry], "past"),
          },
    );

  /** サーバの申告でログを組み直す。申告が無い応答なら false（従来の shift に任せる）。 */
  const reconcile = (
    res: HistoryActionResponse | null | undefined,
    since: number,
  ): boolean => {
    if (!res || !Array.isArray(res.past) || !Array.isArray(res.future)) return false;
    const server = { past: strLabels(res.past), future: strLabels(res.future) };
    const mk = (label: string): HistoryEntry => ({
      seq: seq++,
      kind: "server",
      label,
      at: Date.now(),
    });
    set((st) => reconcileLog(st, server, since, mk));
    return true;
  };

  /** サーバ側（ゲート / 補正行列 / ターゲット名）の1段。 */
  const applyServer = async (
    entry: HistoryEntry,
    dir: "undo" | "redo",
  ): Promise<void> => {
    set({ busy: true });
    // ★この往復の**最中に** record() された段は seq >= since になる。
    //   応答の past/future より新しいので、組み直しでも消さない。
    const since = seq;
    try {
      const res = dir === "undo" ? await api.history.undo() : await api.history.redo();
      if (res && res.ok === false) {
        // 成功応答で ok:false（サーバ実装によってはこの形）。ログだけ揃える。
        dropOnly(dir);
        useUIStore
          .getState()
          .push(
            "info",
            `サーバ側に${dir === "undo" ? "戻せる" : "やり直せる"}操作がありません。`,
          );
        return;
      }
      set({ serverSupported: true });
      absorb(res);
      await resyncDocument(res?.changed);
      // ★ゲート木を取り直した**後**に件数を合わせる（消えたゲートの件数を捨てる
      //   判定に、取り直した gates を使うため）。
      applyCounts(res);
      // ★ログの組み直しは**最後**。取り直しの最中に完了した操作（例: ターゲット名の
      //   デバウンス PUT）はここまでに record() 済みで、since で守られる。
      if (!reconcile(res, since)) shift(entry, dir);
    } catch (e) {
      if (isUnsupported(e)) {
        markUnsupported();
        return;
      }
      if (isNothingToApply(e)) {
        // ★400 NOTHING_TO_UNDO / NOTHING_TO_REDO（backend/api/history.py）。
        //   エラーではなく「クライアントのログとサーバの段がずれている」だけ。
        //   赤帯を出さずに、押しても動かない段をログから外す。
        dropOnly(dir);
        useUIStore
          .getState()
          .push(
            "info",
            `サーバ側に${dir === "undo" ? "戻せる" : "やり直せる"}操作がありません（履歴を揃えました）。`,
          );
        return;
      }
      useUIStore.getState().pushError(e, dir === "undo" ? "戻す" : "やり直す");
    } finally {
      set({ busy: false });
    }
  };

  /**
   * 1段ぶん適用する。dir="undo" ならログ末尾、"redo" なら future の先頭。
   * ★呼び出しは enqueue() で直列化されているので、ここでは常に最新の状態を
   *   読めばよい（⌘Z 連打でも1段ずつ順に処理され、取りこぼさない）。
   * ★実体の無い段（下記）を捨てたときだけ次の段へ進む。1回の ⌘Z で
   *   2つの**本物の**操作が戻ることはない。
   */
  const apply = async (dir: "undo" | "redo"): Promise<void> => {
    // 捨てられる段はログの長さぶんしか無い。無限ループにしないための上限。
    for (let guard = 0; guard <= HISTORY_LOG_LIMIT; guard += 1) {
      const s = get();
      const entry = dir === "undo" ? s.past[s.past.length - 1] : s.future[0];
      if (!entry) return;

      if (entry.kind === "server") {
        await applyServer(entry, dir);
        return;
      }

      const l = useLayoutStore.getState();
      if (dir === "undo" ? l.past.length === 0 : l.future.length === 0) {
        // ★対応するスナップショットが無い段（ワークスペース読込・セッション
        //   初期化でレイアウト側だけ捨てられた）。反対側へ**送ってはいけない**。
        //   送ると押すたびに左右へ往復するだけのゾンビになり、キー入力を1回ずつ
        //   食い、深さの1枠を永久に占有する。ログから捨てて次の段を見る。
        dropOnly(dir);
        continue;
      }
      if (dir === "undo") l.undo();
      else l.redo();
      shift(entry, dir);
      return;
    }
  };

  return {
    past: [],
    future: [],
    serverSupported: null,
    serverBytes: 0,
    busy: false,

    record: (kind, label) => {
      // ★「適用中は無視する」抑制窓は**置かない**。undo の後始末（resyncDocument）は
      //   GET しか投げないので、そもそも record は起きない。一方この窓は、往復の
      //   隙に完了した**本物の**操作（ターゲット名の 600ms デバウンス PUT など）を
      //   握り潰していた。サーバの段とログが1段ずれ、以後 tooltip が別の操作の
      //   名前を出し、redo が 400 になる。ずれの解消は applyServer 側の
      //   reconcileLog（サーバの申告が正）が担う。
      // サーバ側履歴が無いと分かっている間は、戻せない段を積まない。
      if (kind === "server" && get().serverSupported === false) return;
      const entry: HistoryEntry = {
        seq: seq++,
        kind,
        label: label || (kind === "layout" ? "ワークシート変更" : "変更"),
        at: Date.now(),
      };
      set((s) => ({
        // ★古いものから捨てる（深さは**種類ごとに** HISTORY_LIMIT）。
        past: capPerKind([...s.past, entry], "past"),
        // 新しい操作をしたら「進む」は消える（分岐は持たない）。
        future: [],
      }));
    },

    // ★直列化する。⌘Z 連打や「戻す」の二度押しでも、サーバ往復の途中に
    //   次の1段が割り込まない（＝取りこぼさないし、同時に2段戻らない）。
    undo: () => enqueue(() => apply("undo")),
    redo: () => enqueue(() => apply("redo")),

    probeServer: async () => {
      try {
        const res = await api.history.state();
        set({ serverSupported: true });
        absorb(res);
        // ★リロード後もサーバ側に積まれている段は戻せる（ブラウザを更新したら
        //   Undo が消える、を避ける）。ログが空のときだけ、サーバのラベルで
        //   種まきする（レイアウトの段を持っているときは触らない）。
        // ★ログが空でないときに割り込ませないのは、**種類混在の順序を推測できない**
        //   から。以前はここが唯一のずれ直しだったが、いまは (a) 深さを種類ごとに
        //   数えるのでログがサーバの段を押し出さない、(b) undo/redo のたびに
        //   応答の past/future で組み直す、の2つでずれ自体が起きない。
        const st = get();
        if (!st.past.length && !st.future.length) {
          const past = strLabels(res?.past).slice(-HISTORY_LIMIT);
          const future = strLabels(res?.future).slice(0, HISTORY_LIMIT);
          if (past.length || future.length) {
            const mk = (label: string): HistoryEntry => ({
              seq: seq++,
              kind: "server",
              label,
              at: Date.now(),
            });
            set({ past: past.map(mk), future: future.map(mk) });
          }
        }
        return true;
      } catch (e) {
        if (isUnsupported(e)) {
          // 起動時の探り。ここでは黙って「未対応」に倒すだけ
          // （ユーザが「戻す」を押したときに初めて案内する）。
          markUnsupported(false);
          return false;
        }
        // 未接続・タイムアウトは「未確認」のまま（後で繋がったら使える）。
        return false;
      }
    },

    setServerSupported: (v) => {
      if (v === false) markUnsupported();
      else set({ serverSupported: v });
    },

    reset: () => {
      set({ past: [], future: [], serverBytes: 0 });
      // ★レイアウト側のスナップショットも捨てる。ログから辿れない段を
      //   抱えたままにすると、戻せないのにメモリだけ使う。
      useLayoutStore.setState({ past: [], future: [] });
    },
  };
});

// ---------------------------------------------------------------------------
// セレクタ / フック
// ---------------------------------------------------------------------------
/** 次に「戻す」で消える操作。無ければ null。 */
export function undoEntry(s: HistoryState): HistoryEntry | null {
  return s.past.length ? s.past[s.past.length - 1] : null;
}

/** 次に「進む」でやり直す操作。無ければ null。 */
export function redoEntry(s: HistoryState): HistoryEntry | null {
  return s.future.length ? s.future[0] : null;
}

/**
 * 履歴がいま抱えているおよそのバイト数（ログ + レイアウトのスナップショット
 * + サーバ側の申告値）。★イベントデータは一切含まれない。
 */
export function useHistoryBytes(): number {
  const past = useHistoryStore((s) => s.past);
  const future = useHistoryStore((s) => s.future);
  const serverBytes = useHistoryStore((s) => s.serverBytes);
  const layoutPast = useLayoutStore((s) => s.past);
  const layoutFuture = useLayoutStore((s) => s.future);
  return useMemo(
    () =>
      approxHistoryBytes(
        [...past, ...future],
        [...layoutPast, ...layoutFuture],
        serverBytes,
      ),
    [past, future, layoutPast, layoutFuture, serverBytes],
  );
}

// ---------------------------------------------------------------------------
// 結線（★このモジュールを import した時点で有効になる）
//
// 依存の向きは history.ts -> {layout.ts, api/client.ts} の一方向だけ。
// 向こう側はリスナを1つ持つだけで、履歴のことを知らない。
// ---------------------------------------------------------------------------
setLayoutOpListener((label) => {
  useHistoryStore.getState().record("layout", label);
});

setDocMutationListener((m) => {
  if (m.kind === "reset") {
    // サーバが履歴を捨てた（新しいサンプルを開いた・初期化した）。
    useHistoryStore.getState().reset();
    return;
  }
  useHistoryStore.getState().record("server", labelOfMutation(m));
});
