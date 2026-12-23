/**
 * 書類（ワークシート1つ分の作業）を開く・戻す・保存する手順。
 *
 * - 中身の正本はサーバ。画面だけが持つ状態は store/persist.ts が預ける。
 * - サーバは変更のたびに自動保存する。だから、別の書類を開くときも新規にするときも
 *   確認は出さず、代わりに「前の作業に戻る」を出す。
 * - サーバが起動し直したら、自動保存から同じ状態に戻す。
 * - 画面を2枚開いても混ざらない。もう片方が変えたら、こちらは読み直す。
 */
import { create } from "zustand";
import api, { onDocMutation, onStale, setSessionId, toAPIError } from "../api/client.ts";
import type {
  BDImportResponse,
  RestoreResponse,
  SampleMeta,
  ScanFile,
  SessionStatus,
  StartInfo,
  WorkspaceLoadResponse,
} from "../api/types.ts";
import { filesIn, onlyWanted, takeDropped } from "../lib/dropped.ts";
import { OPEN_EXTS, host } from "../lib/host.ts";
import { useCompDragMode, useCompStore } from "./comp.ts";
import { resetCompWork } from "./compWork.ts";
import { loadDerived } from "./derived.ts";
import { useDisplayStore } from "./display.ts";
import { withDefaultSpecs } from "../lib/scales.ts";
import { forgetGateCounts } from "./gateCounts.ts";
import { forgetPlots } from "./plotCache.ts";
import { useGateStore } from "./gates.ts";
import { useHistoryStore } from "./history.ts";
import { cellCache } from "./images.ts";
import { lastLabelsFor, useLabelStore } from "./labels.ts";
import { useLayoutStore } from "./layout.ts";
import { baseOf, dirOf } from "./pathPicker.ts";
import {
  UI_STATS,
  UI_VIEW,
  armPersist,
  collectSections,
  disarmPersist,
  flushPersist,
  persistArmed,
  setPersistListener,
} from "./persist.ts";
import { displayName, useSessionStore } from "./session.ts";
import { readStatsDoc, useStatsTable } from "./statsTable.ts";
import { forgetStats } from "./statsValues.ts";
import { useUIStore } from "./ui.ts";
import { syncPlotToSelectedTile } from "./view.ts";
import { formatFileSize, normalizeWsPath } from "./workspaceSave.ts";
import {
  obj,
  str,
  clearClient,
  adoptDisplays,
  adoptImages,
  adoptLayout,
  buildFirst,
  adoptView,
} from "./adopt.ts";


/** starting = まだサーバの返事が無い / offline = つながらない / ready = 使える。 */
export type Phase = "starting" | "offline" | "ready";

export interface Busy {
  label: string;
  done?: number;
  total?: number;
  /** 途中でやめられるとき。 */
  cancel?: () => void;
  /** 書類そのものを入れ替えている。終わるまで作業画面を触らせない。 */
  blocking?: boolean;
}

interface DocumentState {
  phase: Phase;
  busy: Busy | null;
  /** 書類を入れ替えている最中（半端な状態を描かない）。 */
  swapping: boolean;
  /**
   * 書類が入れ替わるたびに増える番号。画面はこれを key にして作り直す。
   * ★別の実験でもサンプルの名前は同じことがある（Tube_001）。作り直さないと、
   *   前の実験のプロットが同じ名前のまま残る。
   */
  epoch: number;
  status: SessionStatus | null;
  /** 開始画面の材料。 */
  start: StartInfo | null;
  dialog: "open" | "save" | null;
  /** 「開く」が最初に見せるフォルダ（null = 前回の場所）。 */
  openAt: string | null;
  setDialog: (d: "open" | "save" | null) => void;
}

export const useDocumentStore = create<DocumentState>()((set) => ({
  phase: "starting",
  busy: null,
  swapping: false,
  epoch: 0,
  status: null,
  start: null,
  dialog: null,
  openAt: null,
  setDialog: (dialog) => set({ dialog }),
}));

const doc = () => useDocumentStore.getState();
const patch = (p: Partial<DocumentState>) => useDocumentStore.setState(p);
const ui = () => useUIStore.getState();

/** 書類の名前（拡張子なし）。まだ保存していなければ null。 */
export function documentName(st: SessionStatus | null): string | null {
  if (!st?.workspace_path) return null;
  return baseOf(st.workspace_path).replace(/\.(facsws|fcsws\.json|json)$/i, "");
}

/** 開く・保存などの最中か（重ねて始めない）。 */
const busyNow = () => doc().busy !== null;

/** 長い処理を1つだけ走らせる。失敗は通知に出して false を返す。 */
export async function exclusive(
  label: string,
  context: string,
  run: (progress: (done: number, total: number) => void) => Promise<unknown>,
  opts: { blocking?: boolean } = {},
): Promise<boolean> {
  if (busyNow()) return false;
  const busy = { label, blocking: opts.blocking };
  patch({ busy });
  try {
    await run((done, total) => patch({ busy: { ...busy, done, total } }));
    return true;
  } catch (e) {
    ui().pushError(e, context);
    return false;
  } finally {
    patch({ busy: null });
    void refreshStatus();
  }
}

/** 開く・保存するなどの最中なら、終わるまで待つ（ダイアログが出ていれば、閉じるまで）。 */
function idle(): Promise<void> {
  const free = () => !busyNow() && doc().phase === "ready" && doc().dialog === null;
  if (free()) return Promise.resolve();
  return new Promise((done) => {
    const off = useDocumentStore.subscribe(() => {
      if (!free()) return;
      off();
      done();
    });
  });
}

// ---------------------------------------------------------------------------
// 起動・接続
// ---------------------------------------------------------------------------
const POLL_MS = 5000;
const RETRY_MS = 1200;
let bootPromise: Promise<void> | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let recovering = false;
/** いま映している中身に含まれている、ほかの画面の変更（SessionStatus.foreign_rev）。 */
let seenForeign = 0;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** アプリの起動時に1度だけ。サーバが立ち上がるまで待って、いまの書類を映す。 */
export function boot(): Promise<void> {
  bootPromise ??= (async () => {
    setPersistListener((st) => void applyStatus(st));
    onDocMutation(() => pollSoon(250));
    onStale(() => pollSoon(0));
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") pollSoon(0);
      });
      // 並べて置いた別の窓から戻ってきたとき（隠れてはいないので上では拾えない）
      window.addEventListener("focus", () => pollSoon(0));
    }
    let before = Promise.resolve();
    host?.onOpen((paths) => {
      before = before.then(idle).then(() => openPaths(paths));
    });
    const t0 = Date.now();
    for (;;) {
      try {
        const st = await api.session.status();
        ui().setBackendOnline(true);
        await hydrate({ baseline: !st.unsaved });
        break;
      } catch (e) {
        const err = toAPIError(e);
        if (!err.isBackendDown) {
          ui().pushError(e, "前の状態を読み込めませんでした");
          break;
        }
        ui().setBackendOnline(false);
        // アプリの起動直後はサーバの準備を待つだけのことが多い。すぐには「つながらない」と言わない
        if (Date.now() - t0 > 4000) patch({ phase: "offline" });
        await sleep(RETRY_MS);
      }
    }
    patch({ phase: "ready" });
    if (!useSessionStore.getState().samples.length) await loadStart();
    pollSoon(POLL_MS);
  })();
  return bootPromise;
}

/** 開始画面の材料を取り直す。 */
export async function loadStart(): Promise<void> {
  try {
    patch({ start: await api.session.start() });
  } catch {
    patch({ start: { autosaves: [], worksheets: [], folders: [] } });
  }
}

function pollSoon(ms: number): void {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void poll();
  }, ms);
  (pollTimer as unknown as { unref?: () => void }).unref?.();
}

async function poll(): Promise<void> {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  if (busyNow() || recovering || doc().phase === "starting") {
    pollSoon(POLL_MS);
    return;
  }
  await refreshStatus();
  // 変えた直後は、サーバがまだ見比べていない（未保存かどうかが決まっていない）
  pollSoon(ui().backendOnline === false || doc().status?.pending ? RETRY_MS : POLL_MS);
}

/** すぐに聞き直す（アプリの殻が処理部分を立て直したとき）。 */
export const reconnect = () => pollSoon(0);

/** サーバの状態を聞き直す。つながらなければ false。 */
export async function refreshStatus(): Promise<boolean> {
  try {
    const st = await api.session.status();
    const wasOffline = ui().backendOnline === false;
    if (wasOffline) ui().setBackendOnline(true);
    await applyStatus(st);
    // つながっていない間に変えた分を送り直す
    if (wasOffline) void flushPersist();
    return true;
  } catch (e) {
    if (toAPIError(e).isBackendDown) ui().setBackendOnline(false);
    return false;
  }
}

async function applyStatus(st: SessionStatus): Promise<void> {
  const prev = doc().status;
  if (busyNow() || recovering || !prev || doc().phase !== "ready") {
    patch({ status: st });
    return;
  }
  const mine = useSessionStore.getState().samples.length;
  const same = prev.boot_id === st.boot_id && st.foreign_rev === seenForeign;
  if (same) setSessionId(st.session_id);
  patch({ status: st });
  if (prev.boot_id !== st.boot_id) {
    if (mine > 0 && st.n_samples === 0) await recover(prev.session_id);
    else if (mine > 0 || st.n_samples > 0) await adopt();
    return;
  }
  // 別の画面が中身を変えた・書類を入れ替えた
  const other =
    prev.session_id !== null && st.session_id !== null && prev.session_id !== st.session_id;
  if (!same || other || (mine === 0 && st.n_samples > 0)) await adopt(mine > 0 && !other);
}

/** サーバの書類に合わせ直す。`keepView` = 同じ書類なので、見ている場所は動かさない。 */
async function adopt(keepView = false): Promise<void> {
  recovering = true;
  try {
    const st = await api.session.status();
    await hydrate({ baseline: !st.unsaved, keepView });
    if (!useSessionStore.getState().samples.length) await loadStart();
  } catch (e) {
    ui().pushError(e, "書類を読み込み直せませんでした");
  } finally {
    recovering = false;
  }
}

/** サーバが起動し直した。自動保存から戻し、画面側の新しい状態は残す。 */
async function recover(sessionId: string | null): Promise<void> {
  recovering = true;
  patch({ busy: { label: "直前の状態に戻しています", blocking: true } });
  try {
    if (!sessionId) throw new Error("自動保存がまだありませんでした。");
    await api.session.restore(sessionId);
    await hydrate({ baseline: false, keepClient: true });
    ui().push("info", "処理部分が起動し直したので、直前の状態に戻しました。");
  } catch (e) {
    ui().pushError(e, "直前の状態に戻せませんでした");
    try {
      await hydrate({ baseline: false });
      await loadStart();
    } catch {
      /* 次の確認でやり直す */
    }
  } finally {
    recovering = false;
    patch({ busy: null });
  }
}

// ---------------------------------------------------------------------------
// サーバの書類 → 画面
// ---------------------------------------------------------------------------
interface HydrateOptions {
  /** 開き終えた時点を「保存済み」とするか。 */
  baseline: boolean;
  /** 配置・軸・見た目は画面の方が新しい（サーバだけが入れ替わった）。 */
  keepClient?: boolean;
  /** 見ている場所（サンプル・画面の切り替え・選んだタイル）はそのままにする。 */
  keepView?: boolean;
}

async function hydrate(o: HydrateOptions): Promise<void> {
  await disarmPersist();
  patch({ swapping: true });
  try {
    await adoptState(o);
  } finally {
    patch({ swapping: false, epoch: doc().epoch + 1 });
  }
}

async function adoptState(o: HydrateOptions): Promise<void> {
  const [state, list] = await Promise.all([api.session.state(), api.session.samples()]);
  seenForeign = state.status.foreign_rev ?? 0;
  setSessionId(state.status.session_id);
  const view = obj(o.keepView ? collectSections().ui[UI_VIEW] : state.ui?.[UI_VIEW]);
  if (!o.keepClient) {
    clearClient();
    useHistoryStore.getState().reset();
  }
  forgetGateCounts();
  forgetPlots();
  forgetStats();
  useStatsTable.setState({ ...readStatsDoc(state.ui?.[UI_STATS]), picked: [], sort: null });
  cellCache.clear();
  useCompDragMode.getState().setEnabled(false);
  resetCompWork();
  const samples = list.samples ?? [];

  const keepActive = o.keepClient ? useSessionStore.getState().activeSampleId : null;
  useSessionStore.getState().setSamples(samples, keepActive ?? str(view.sample));
  useGateStore.setState({ gates: state.gates ?? [], counts: {}, selectedGateId: null });
  await Promise.all([
    useCompStore.getState().load(null),
    useLabelStore.getState().load(),
    useHistoryStore.getState().probeServer(),
    loadDerived(),
  ]);
  if (!o.keepClient) {
    adoptDisplays(state, samples);
    adoptImages(state);
    adoptLayout(state, samples);
    adoptView(view, samples, state);
  }
  patch({ status: state.status });
  if (samples.length) armPersist({ baseline: o.baseline });
}

// ---------------------------------------------------------------------------
// 開く
// ---------------------------------------------------------------------------
const isWorksheet = (p: string) => /\.(facsws|json)$/i.test(p);
const isExperiment = (p: string) => /\.experiment$/i.test(p);

/** いまの書類の、まだ届いていない変更を送り切る。 */
async function settle(): Promise<void> {
  await sendAll();
}

export async function sendAll(): Promise<boolean> {
  await useLabelStore.getState().flush();
  return flushPersist();
}

/** 「開く」を出す（Mac アプリでは OS のダイアログ）。`at` から、無ければ最後に使ったフォルダから始める。 */
export async function showOpen(at: string | null = null): Promise<void> {
  if (busyNow()) return;
  if (!host) {
    patch({ dialog: "open", openAt: at });
    return;
  }
  if (!at) await loadStart();                 // 最後に使った場所は、開いたり保存したりするたびに変わる
  const paths = await host.openPaths({
    at: at ?? doc().start?.folders.find((f) => f.exists)?.path ?? null,
    extensions: OPEN_EXTS,
    folders: true,
    multiple: true,
  });
  if (paths.length) await openPaths(paths);
}

/** 「別名で保存」。 */
export async function showSaveAs(): Promise<void> {
  if (busyNow() || !useSessionStore.getState().samples.length) return;
  // 最初に出す場所を決めるのに使う（別の場所に保存した後かもしれないので取り直す）
  await loadStart();
  patch({ dialog: "save" });
}

/**
 * 選んだもの（フォルダ・FCS・ワークシート・.Experiment）を種類ごとに開く。
 * FCS はいまの書類に足し、ワークシートは入れ替える。
 */
export async function openPaths(paths: string[], recursive = true): Promise<void> {
  const list = paths.map((p) => p.trim()).filter(Boolean);
  const worksheet = list.find(isWorksheet);
  if (worksheet && !(await openWorksheet(worksheet))) return;
  const rest = list.filter((p) => !isWorksheet(p) && !isExperiment(p));
  if (rest.length) await openSamples(rest, recursive);
  for (const p of list.filter(isExperiment)) await importExperiment(p);
}

/** 画面に落とされたものを開く。 */
export async function openDropped(data: DataTransfer): Promise<void> {
  const { files, entries } = takeDropped(data);
  if (host) return openPaths(files.map(host.pathForFile));
  const paths: string[] = [];
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const ok = await exclusive("ファイルを読み込んでいます", "開けませんでした", async () => {
    const list = entries.length ? await filesIn(entries) : onlyWanted(files);
    if (!list.length) throw new Error("FCS・ワークシート・.Experiment がありません。");
    for (const [i, f] of list.entries()) {
      patch({ busy: { label: f.name, done: i, total: list.length, cancel } });
      paths.push((await api.session.upload(f, { signal: stop.signal, timeoutMs: 600_000 })).path);
    }
  });
  if (ok) await openPaths(paths);
}

/** 新しい書類として見せる準備（最初の1本が開いた時点で呼ぶ）。 */
function startFresh(samples: SampleMeta[]): void {
  useDisplayStore.getState().replaceSpecs(withDefaultSpecs({}, samples), {});
  useSessionStore.getState().setSamples(samples);
  if (!useLayoutStore.getState().tiles.length) {
    buildFirst(useGateStore.getState().gates, useCompStore.getState().groups);
  }
  syncPlotToSelectedTile();
  armPersist({ baseline: true });
}

/** 開いた分を一覧に出す。 */
function showOpened(opened: SampleMeta[], fresh: boolean): void {
  if (!opened.length) return;
  if (fresh && !useSessionStore.getState().samples.length) {
    startFresh(opened);
    return;
  }
  useDisplayStore.getState().addSampleAxes(opened, useSessionStore.getState().samples);
  useSessionStore.getState().addSamples(opened);
}

/** まだ誰も手を入れていない書類か（開いただけなら「未保存」にしない）。 */
function untouched(): boolean {
  const labels = useLabelStore.getState();
  return (
    useLayoutStore.getState().autoBuilt &&
    !useHistoryStore.getState().past.length &&
    !useGateStore.getState().gates.length &&
    !Object.keys(labels.global).length &&
    !Object.keys(labels.perSample).length
  );
}

async function openFiles(files: ScanFile[]): Promise<void> {
  const fresh = !useSessionStore.getState().samples.length;
  const failed: string[] = [];
  const dup: string[] = [];
  /** 注意の本文 → 当てはまるサンプル。装置の設定に由来するものは全部のファイルに付く。 */
  const warned = new Map<string, string[]>();
  let ready: SampleMeta[] = [];
  let shown = 0;
  let stop = false;
  const cancel = () => {
    stop = true;
  };
  for (const [i, f] of files.entries()) {
    if (stop) break;
    patch({ busy: { label: f.name, done: i, total: files.length, cancel } });
    try {
      const res = await api.session.open(
        { paths: [f.path], recursive: false, remember: false },
        { timeoutMs: 600_000 },
      );
      useCompStore.getState().takeGroups(res);
      for (const s of res.samples ?? []) {
        ready.push(s);
        if (s.duplicate_of) dup.push(`${displayName(s)} = ${s.duplicate_of}`);
        for (const w of s.warnings ?? []) {
          warned.set(w, [...(warned.get(w) ?? []), displayName(s)]);
        }
      }
    } catch (e) {
      const err = toAPIError(e);
      if (err.kind === "network") throw e;
      failed.push(`${f.name}: ${err.userMessage}`);
    }
    // 最初の1本はすぐ見せる。以後は1秒に1回まとめて出す（1本ごとに全体を描き直さない）
    if (ready.length && (shown === 0 || performance.now() - shown > 1000)) {
      showOpened(ready, fresh);
      ready = [];
      shown = performance.now();
    }
  }
  showOpened(ready, fresh);
  if (fresh && useSessionStore.getState().samples.length) {
    if (untouched()) armPersist({ baseline: true });
    offerLastLabels();
  }
  if (failed.length) {
    ui().push("error", `${failed.length} 件のファイルを開けませんでした。`, failed.join("\n"));
  }
  if (dup.length) {
    ui().push("warning", `${dup.length} 件は、開いているサンプルと中身が同じです。`, dup.join("\n"));
  }
  for (const [text, names] of warned) {
    ui().push(
      "warning",
      names.length === 1 ? `${names[0]}: ${text}` : `${text}（${names.length} サンプル）`,
      names.length === 1 || names.length === files.length ? null : names.join("\n"),
    );
  }
}

/** 同じパネルを前に使っていれば、そのときの名前を使えるようにする。 */
function offerLastLabels(): void {
  const labels = useLabelStore.getState();
  if (Object.keys(labels.global).length || Object.keys(labels.perSample).length) return;
  const samples = useSessionStore.getState().samples;
  const names = lastLabelsFor(samples.flatMap((s) => s.channels.map((c) => c.name)));
  if (!names) return;
  const list = Object.values(names);
  ui().push(
    "info",
    `前回のチャネル名（${list.slice(0, 3).join("・")}${list.length > 3 ? " ほか" : ""}）を使えます。`,
    Object.entries(names).map(([ch, n]) => `${ch} = ${n}`).join("\n"),
    { label: "使う", run: () => useLabelStore.getState().applyGlobal(names) },
  );
}

/** FCS（フォルダでもよい）を、いまの書類に足す。 */
export async function openSamples(paths: string[], recursive = true): Promise<boolean> {
  return exclusive("ファイルを探しています", "開けませんでした", async () => {
    const stop = new AbortController();
    patch({ busy: { label: "ファイルを探しています", cancel: () => stop.abort() } });
    const { files } = await api.session.scan(
      { paths, recursive },
      { timeoutMs: 120_000, signal: stop.signal },
    );
    await openFiles(files);
  });
}

/** `.Experiment`（BD FACSuite）のゲートを取り込む。 */
export async function importExperiment(path: string): Promise<boolean> {
  return exclusive("ゲートを取り込んでいます", "取り込めませんでした", async () => {
    if (!useSessionStore.getState().samples.length) {
      // 実験ファイルだけを選んだ。同じフォルダにある FCS を先に開く
      const near = await api.session
        .scan({ paths: [dirOf(path)], recursive: false })
        .then((r) => r.files, () => [] as ScanFile[]);
      if (near.length) await openFiles(near);
    }
    patch({ busy: { label: "ゲートを取り込んでいます" } });
    const empty = !useSessionStore.getState().samples.length;
    const res = (await api.bdimport.experiment({
      path,
      import_gates: true,
      import_spillover: true,
      import_fcs: empty,
      // ★同梱の行列は適用しない。残差を見てから補正の画面で決める（欠陥1）
      apply_spillover: false,
    })) as BDImportResponse & { gate_ids?: string[] };
    if (empty) {
      const list = await api.session.samples();
      showOpened(list.samples ?? [], true);
    }
    const lay = useLayoutStore.getState();
    const rebuild = lay.autoBuilt;
    await useGateStore.getState().load();
    if (rebuild) buildFirst(useGateStore.getState().gates, useCompStore.getState().groups);
    const tubes = res.tubes ?? [];
    const matched = tubes.filter((t) => t.matched_sample_id).length;
    ui().push(
      "info",
      `ゲート ${(res.gate_ids ?? res.gates ?? []).length} 個を取り込みました` +
        (tubes.length ? `（チューブ ${matched}/${tubes.length} 本が一致）` : ""),
      (res.warnings ?? []).join("\n") || null,
    );
  });
}

/** 前の作業を失っていないことを示し、戻れるようにする。 */
function offerReturn(prev: SessionStatus): void {
  const id = prev.session_id;
  if (!id || !prev.unsaved || !prev.n_samples) return;
  ui().push("info", "前の作業は自動保存してあります。", null, {
    label: "前の作業に戻る",
    run: () => void restoreAutosave(id),
  });
}

/** 書類を入れ替える共通の手順。失敗したら、いまの書類をそのまま使い続ける。 */
async function replaceDocument(
  label: string,
  context: string,
  swap: () => Promise<{ baseline: boolean }>,
): Promise<boolean> {
  const run = async () => {
    await settle();
    const prev = await api.session.status();
    const armed = persistArmed();
    await disarmPersist();
    try {
      const { baseline } = await swap();
      await hydrate({ baseline });
    } catch (e) {
      const now = await api.session.status().catch(() => null);
      if (now && now.session_id !== prev.session_id) await hydrate({ baseline: false });
      else if (armed) armPersist({ baseline: false });
      throw e;
    }
    // 何も無い画面にしたときは、開始画面の「前回の続き」に出ている
    if (useSessionStore.getState().samples.length) offerReturn(prev);
  };
  return exclusive(label, context, run, { blocking: true });
}

/** ワークシートを開く（いまの書類と入れ替える）。 */
export async function openWorksheet(path: string): Promise<boolean> {
  let res: WorkspaceLoadResponse | null = null;
  const ok = await replaceDocument(
    "ワークシートを開いています",
    "ワークシートを開けませんでした",
    async () => {
      res = await api.workspace.load({ path, apply: true, open_missing: true });
      return { baseline: true };
    },
  );
  if (ok && res) reportOpened(res);
  return ok;
}

/** 開けなかったサンプルと、前と違うところを知らせる。 */
function reportOpened({ missing = [], warnings = [] }: Pick<WorkspaceLoadResponse, "missing" | "warnings">): void {
  if (missing.length) {
    ui().push(
      "error",
      `${missing.length} 件のサンプルは、元のファイルが見つからないので開けませんでした。`,
      missing.map((m) => String(m.path ?? m.sample_id)).join("\n"),
    );
  }
  if (warnings.length === 1) ui().push("warning", warnings[0]!);
  else if (warnings.length) ui().push("warning", `${warnings.length} 件の注意があります。`, warnings.join("\n"));
}

/** 自動保存した状態に戻す。 */
export async function restoreAutosave(id: string): Promise<boolean> {
  let res: RestoreResponse | null = null;
  const ok = await replaceDocument("前の作業を開いています", "前の作業を開けませんでした", async () => {
    res = await api.session.restore(id);
    return { baseline: !res.status.unsaved };
  });
  if (ok && res) reportOpened(res);
  return ok;
}

/** 自動保存を1つ消す。 */
export async function forgetAutosave(id: string): Promise<void> {
  try {
    await api.session.forget(id);
  } catch (e) {
    ui().pushError(e, "消せませんでした");
  }
  await loadStart();
}

/** 何も開いていない状態にする。 */
export async function newDocument(): Promise<boolean> {
  if (!useSessionStore.getState().samples.length) return true;
  const ok = await replaceDocument("閉じています", "閉じられませんでした", async () => {
    await api.session.reset(true);
    return { baseline: false };
  });
  await loadStart();
  return ok;
}

// ---------------------------------------------------------------------------
// 保存
// ---------------------------------------------------------------------------
/** ⌘S。前と同じ場所・同じ入れ方で上書きする。まだ保存していなければ場所を聞く。 */
export async function save(): Promise<void> {
  if (busyNow() || !useSessionStore.getState().samples.length) return;
  const st = doc().status;
  if (!st?.workspace_path) {
    await showSaveAs();
    return;
  }
  const embed = st.workspace_embed ?? /\.facsws$/i.test(st.workspace_path);
  await saveTo(st.workspace_path, embed);
}

/**
 * 窓を閉じる前の保存。保存し終わったら true。場所を決めていなければ尋ね、
 * やめたら（ダイアログを閉じたら）false。
 */
export async function saveBeforeClosing(): Promise<boolean> {
  await save();
  await idle();
  await refreshStatus();
  return doc().status?.unsaved !== true;
}

/** 場所を決めて保存する。`embed` = FCS の中身も入れる。 */
export async function saveTo(target: string, embed: boolean): Promise<boolean> {
  const path = normalizeWsPath(target, embed);
  if (!path) return false;
  return exclusive("保存しています", "保存できませんでした", async () => {
    await useLabelStore.getState().flush();
    if (!(await flushPersist())) throw new Error("画面の状態をまとめられませんでした。");
    const res = await api.workspace.save({
      path,
      name: baseOf(path).replace(/\.(facsws|fcsws\.json|json)$/i, ""),
      embed_fcs: embed,
    });
    patch({ dialog: null });
    const saved = res.path ?? path;
    const size = Number.isFinite(Number(res.bytes)) ? `（${formatFileSize(Number(res.bytes))}）` : "";
    ui().push("info", `保存しました: ${baseOf(saved)}${size}`, saved);
    const skipped = res.skipped ?? [];
    if (embed && (res.embedded !== true || skipped.length)) {
      ui().push(
        "warning",
        res.embedded !== true
          ? "FCS の中身は入っていません。元のファイルを動かすと開けなくなります。"
          : `${skipped.length} 件は FCS の中身を入れられませんでした。元のファイルを動かすと開けなくなります。`,
        skipped.map((s) => JSON.stringify(s)).join("\n") || null,
      );
    }
    for (const w of res.warnings ?? []) ui().push("warning", w);
    await refreshStatus();                 // 次の ⌘S がこの場所に書けるように
  });
}
