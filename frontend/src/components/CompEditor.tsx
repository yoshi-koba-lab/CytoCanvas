/**
 * 補正ロジックの本体（`useCompWorkspace`）+ 右サイドバー用の**要約**表示。
 *
 * ★2026-07 の変更: 12×12 の編集 UI は **全幅の専用画面 `CompView.tsx`** に移した。
 *   339px のサイドバーに 12×12 を押し込むと行列が画面外に切れて実質使えなかった。
 *   ロジック（$SPILLOVER 読込 / 単染色から再計算 / 適用 / 残差 / 候補の列挙 / QC）は
 *   **書き換えずに** このファイルの `useCompWorkspace` に集約し、CompView が使う。
 *   このファイルの default export は「現在の補正状態・残差・警告件数・全幅画面を開く
 *   ボタン」だけを出す要約パネル。
 *
 * 設計の要点（設計書の裁定をそのまま UI にしている）:
 *  - 向きは **行 = 送り出す色素の主検出器 / 列 = 受ける検出器**、対角 1.0、
 *    補正は `TRUE = OBS @ inv(S)`（§1.5）。画面に常時書く。
 *  - ★**非対角 >1 を異常として弾かない**（§2-A）。PerCP-Cy5.5→BV711 = 2.86 は
 *    実測された正当な値。1超を赤字にすると正しい行列を捨てることになる。
 *  - ★**エントリ単位**で上書きする。行単位の置換は禁止（§8.2 C17）。
 *    file の APC 行は BV711=0.2646 / BV786=0.1349 を持つが単染色では測れない。
 *    行ごと置換するとファイルが記録していた実在のスピルオーバーが消える。
 *  - ★同じエントリに複数の説があるので**全部並べて実験者に選ばせる**（§2-E）。
 *    A488→PE は 0.574（af_matched+SNR）と 0.611（素の回帰）の2説がある。
 *    対照ごとの実測値・SNR・ゲート安定性まで出して、採用を1クリックにする。
 *  - ★採否は cond ではなく **残差（residual_rms / residual_max）** で判定する（§8.2 C16）。
 *    cond が最良だった S_hybrid は残差ではファイル行列より悪く、棄却されている。
 *  - 適用すると comp_key が変わりマスクが破棄されるので、件数の再計算を促す。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import api from "../api/client.ts";
import Icon from "./Icon.tsx";
import { useCompStore } from "../store/comp.ts";
import { useGateStore } from "../store/gates.ts";
import { useSessionStore } from "../store/session.ts";
import { useUIStore } from "../store/ui.ts";
import type {
  CompEstimateResponse,
  CompQC,
  CompResidualsResponse,
  CompSource,
  PerControlReport,
  Provenance,
  SampleMeta,
} from "../api/types.ts";

export interface CompEditorProps {
  /** 全幅の補正画面を開く（App が中央ペインを "comp" に切り替える）。 */
  onOpenFull?: () => void;
}

// ---------------------------------------------------------------------------
// tube 名 → 単染色の主検出器の推定（QCPanel からも使う）。
// ★CD3 APC-Fire750 の主検出器は APC-Cy7-A。分離スコアで決まっており
//   APC-R700 ではない（§1.3）。名前の見た目で決めてはいけない。
// ---------------------------------------------------------------------------
const DYE_ALIASES: [string, string][] = [
  ["apcfire750", "APC-Cy7-A"],
  ["apcfire700", "APC-R700-A"],
  ["apcr700", "APC-R700-A"],
  ["apccy7", "APC-Cy7-A"],
  ["apch7", "APC-Cy7-A"],
  ["percpcy55", "PerCP-Cy5.5-A"],
  ["percpcy5", "PerCP-Cy5.5-A"],
  ["percp", "PerCP-Cy5.5-A"],
  ["alexa488", "Alexa 488-A"],
  ["af488", "Alexa 488-A"],
  ["a488", "Alexa 488-A"],
  ["fitc", "Alexa 488-A"],
  ["pecy7", "PE-Cy7-A"],
  ["bv786", "BV786-A"],
  ["bv711", "BV711-A"],
  ["bv605", "BV605-A"],
  ["bv510", "V500-C-A"],
  ["v500c", "V500-C-A"],
  ["v500", "V500-C-A"],
  ["bv421", "V450-A"],
  ["v450", "V450-A"],
  ["apc", "APC-A"],
  ["pe", "PE-A"],
];

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function sampleLabel(s: SampleMeta): string {
  return s.tube_name ?? s.path.split("/").pop() ?? s.sample_id;
}

export function isUnstainedName(s: SampleMeta): boolean {
  const n = norm(sampleLabel(s));
  return (
    n.includes("unstain") ||
    n.includes("nostain") ||
    n === "us" ||
    n === "blank" ||
    /^tube0*1$/.test(n)
  );
}

/** tube 名から主検出器を当てる。当たらなければ null（UI で手動指定する）。 */
export function guessPrimaryChannel(s: SampleMeta): string | null {
  const n = norm(sampleLabel(s));
  const fluor = new Set(s.channels.filter((c) => c.is_fluor).map((c) => c.name));
  const hits = DYE_ALIASES.filter(([alias]) => n.includes(alias));
  hits.sort((a, b) => b[0].length - a[0].length);
  for (const [, ch] of hits) if (fluor.has(ch)) return ch;
  return null;
}

export function guessControls(samples: SampleMeta[]): {
  controls: { sample_id: string; primary_channel: string }[];
  unstained: string | null;
} {
  const live = samples.filter((s) => !s.duplicate_of);
  const unstained = live.find(isUnstainedName)?.sample_id ?? null;
  const controls: { sample_id: string; primary_channel: string }[] = [];
  for (const s of live) {
    if (s.sample_id === unstained) continue;
    const ch = guessPrimaryChannel(s);
    if (ch) controls.push({ sample_id: s.sample_id, primary_channel: ch });
  }
  return { controls, unstained };
}

// ---------------------------------------------------------------------------
// 出所（provenance）の見せ方
//
// ★色そのものをここに書かない。CSS クラスだけを返し、実際の色は
//   styles/comp.css が `--prov` としてトークンから決める。以前はここに
//   生の 16 進数（#e7eff8 など）が並んでいたので、暗いテーマにすると
//   セルが白く光って行列が読めなかった。
// ★色分けは装飾ではなく機能。論文の方法欄で「どのセルを誰が決めたか」を
//   問われるので、出所は必ず残して見分けられるようにする。
// ---------------------------------------------------------------------------
export interface ProvMeta {
  /** styles/comp.css が `--prov` を定義しているクラス名。 */
  cls: string;
  /** 凡例・tooltip に出す正式な呼び名。 */
  label: string;
  /** セル内の候補チップに載せる 1〜2 文字。 */
  tag: string;
}

export const PROV_META: Record<Provenance, ProvMeta> = {
  self: { cls: "comp-prov-self", label: "対角（1.0 固定）", tag: "自" },
  file: { cls: "comp-prov-file", label: "ファイル $SPILLOVER", tag: "F" },
  measured: { cls: "comp-prov-measured", label: "単染色の実測", tag: "実" },
  // ★プロット上のドラッグ補正（CompDragLayer.tsx）で合わせたセルもここに入る。
  manual: { cls: "comp-prov-manual", label: "手入力（ドラッグ調整を含む）", tag: "手" },
  // ★実験者が決めていないセル。無補正から行列を作ると非対角は全部 0 の既定値に
  //   なるので、これを「手入力」にすると本当に手で決めたセルが埋もれる。
  default: { cls: "comp-prov-default", label: "既定（0）・出所の記録なし", tag: "—" },
};

/** 凡例に並べる順（実験者が知りたい順。構造的な self は最後）。 */
export const PROV_ORDER: Provenance[] = ["file", "measured", "manual", "default", "self"];

/** 未知の出所（古いワークスペース）でも落ちないように包む。 */
export function provMeta(p: string | null | undefined): ProvMeta {
  return PROV_META[(p ?? "default") as Provenance] ?? PROV_META.default;
}

/**
 * 残差の採否の目安（§8.2-C16）。★cond ではなく**残差**で決める。
 * 画面の複数箇所（全幅画面の診断・サイドバー要約）で同じ線を使うので定数にする。
 */
export const RESID_RMS_OK = 0.15;
export const RESID_MAX_OK = 0.35;

/** 指標を .badge / .dot の状態語彙へ落とす（生の色を持ち回らない）。 */
export type Level = "ok" | "warn" | "err" | "none";

/**
 * 目安を超えたかを状態語に直す。
 * ★`over` を引数にしているのは、RMS 超過は**採否に直結（err）**だが
 *   max 超過は「1ペアだけ悪い」こともあるので warn に留める、という
 *   もとの判定をそのまま保つため。勝手に揃えると採否の意味が変わる。
 */
export function residLevel(
  v: number | null | undefined,
  limit: number,
  over: Level = "err",
): Level {
  if (v == null || !Number.isFinite(v)) return "none";
  return v < limit ? "ok" : over;
}

export function num(v: number | null | undefined, d = 4): string {
  return v == null || !Number.isFinite(v) ? "—" : v.toFixed(d);
}

export function cellText(v: number): string {
  if (!Number.isFinite(v)) return "—";
  if (v === 0) return "0";
  if (Math.abs(v) < 0.0005) return v.toExponential(0);
  return v.toFixed(3);
}

/** names 順の行列を target 順に並べ替える（無い名前は null）。 */
function reorder(
  names: string[],
  m: number[][],
  target: string[],
): (number | null)[][] {
  const idx = target.map((t) => names.indexOf(t));
  return target.map((_, a) =>
    target.map((__, b) => {
      const i = idx[a];
      const j = idx[b];
      return i >= 0 && j >= 0 && m[i] && m[i][j] != null ? m[i][j] : null;
    }),
  );
}

/** 行列が完全一致するか（推定結果をそのまま適用したかの判定に使う）。 */
function sameMatrix(a: number[][] | undefined, b: number[][] | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].length !== b[i].length) return false;
    for (let j = 0; j < a[i].length; j++) if (a[i][j] !== b[i][j]) return false;
  }
  return true;
}

function eye(n: number): number[][] {
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => (i === j ? 1 : 0)),
  );
}

function defaultProv(n: number, source: CompSource): Provenance[][] {
  const off: Provenance =
    source === "file_spillover" ? "file" : source === "measured" ? "measured" : "manual";
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => (i === j ? "self" : off)),
  );
}

export function Section(props: { title: string; open?: boolean; children: ReactNode }) {
  return (
    <details className="comp-card" open={props.open ?? true}>
      <summary>{props.title}</summary>
      <div className="comp-card-body">{props.children}</div>
    </details>
  );
}

// ---------------------------------------------------------------------------
export interface EstParams {
  method: "af_matched" | "classical";
  row_estimator: "regress" | "median_shift";
  snr_min: number;
  brightness_min: number;
  merge_with: "file_spillover" | "none";
  base_sample_id: string | null;
}

export interface EstimateRun {
  id: number;
  label: string;
  channels: string[];
  measured: number[][];
  merged: number[][];
  provenance: Provenance[][];
  perControl: PerControlReport[];
  qc: CompQC | null;
  params: EstParams;
}

export interface Work {
  channels: string[];
  matrix: number[][];
  prov: Provenance[][];
  source: CompSource;
  notes: string;
}

/** 選択セルに出す候補（§2-E: 同じエントリに複数の説がある）。 */
export interface Candidate {
  key: string;
  source: string;
  value: number | null;
  prov: Provenance;
  note?: string;
}

const EMPTY_WORK: Work = {
  channels: [],
  matrix: [],
  prov: [],
  source: "none",
  notes: "",
};

let runSeq = 1;

/**
 * 画面（サイドバー ⇄ 全幅）を切り替えるとコンポーネントは unmount されるが、
 * 再計算の履歴・対照の割り当て・**未適用の編集**は作業の途中経過なので保持する。
 */
const cache: {
  runs: EstimateRun[];
  assign: Record<string, string> | null;
  unstained: string | null;
  params: EstParams | null;
  work: Work | null;
  dirty: boolean;
  /** 最後にストアから取り込んだ matrix の参照（再マウントでの取りこぼし防止）。 */
  syncRef: number[][] | null;
} = {
  runs: [],
  assign: null,
  unstained: null,
  params: null,
  work: null,
  dirty: false,
  syncRef: null,
};

// 「未適用の編集あり」をサイドバー側にも伝えるための最小の購読機構。
const dirtyListeners = new Set<() => void>();
function emitDirty(): void {
  for (const l of dirtyListeners) l();
}

/** 未適用の編集があるか（サイドバーの要約が購読する）。 */
export function useCompDirty(): boolean {
  return useSyncExternalStore(
    (cb) => {
      dirtyListeners.add(cb);
      return () => dirtyListeners.delete(cb);
    },
    () => cache.dirty,
    () => false,
  );
}

export interface UseCompWorkspaceOptions {
  /** 単染色・未染色の割り当てに使うサンプル一覧の絞り込み（null なら全部）。 */
  sampleIds?: string[] | null;
  /** 行列を適用した直後に呼ばれる（ゲート再計算のトリガ）。 */
  onApplied?: (compKey: string) => void;
}

export interface CompWorkspace {
  samples: SampleMeta[];
  visibleSamples: SampleMeta[];
  spillSamples: SampleMeta[];
  work: Work;
  n: number;
  dirty: boolean;
  busy: string | null;
  compKey: string | null;
  runs: EstimateRun[];
  /** 土台に選んだファイルの $SPILLOVER（work.channels の並び）。 */
  fileMatrix: (number | null)[][] | null;
  baseSample: SampleMeta | null;
  assign: Record<string, string>;
  unstained: string | null;
  params: EstParams;
  sel: { i: number; j: number } | null;
  edit: { i: number; j: number; text: string } | null;
  candidates: Candidate[];
  measuredPairs: [string, string][];
  qc:
    | (CompQC & {
        metrics?: { cond_2?: number; det?: number; noise_gain?: Record<string, number> };
      })
    | null;
  cond2: number | null;
  det: number | null;
  noiseGain: Record<string, number>;
  noiseWorst: [string, number] | null;
  residRms: number | null;
  residMax: number | null;
  residNote: string;
  measuredResid: CompResidualsResponse | null;

  setSel: (s: { i: number; j: number } | null) => void;
  setEdit: (e: { i: number; j: number; text: string } | null) => void;
  setAssign: (f: (p: Record<string, string>) => Record<string, string>) => void;
  setUnstained: (v: string | null) => void;
  setParams: (f: (p: EstParams) => EstParams) => void;
  setEntry: (i: number, j: number, v: number, prov?: Provenance) => void;
  adoptWhole: (
    src: (number | null)[][],
    prov: Provenance,
    source: CompSource,
    note: string,
  ) => void;
  setNotes: (s: string) => void;
  loadFile: (sid: string) => void;
  runEstimate: () => Promise<void>;
  applyMatrix: () => Promise<void>;
  clearComp: () => Promise<void>;
  runResiduals: () => Promise<void>;
}

/**
 * 補正の作業状態（編集中の行列・対照の割り当て・推定履歴・診断）。
 *
 * ★ここが補正機能の本体。UI（サイドバー要約 / 全幅画面）はこのフックを使うだけで、
 *   ロジックを各画面に散らさない。
 */
export function useCompWorkspace(opts: UseCompWorkspaceOptions = {}): CompWorkspace {
  const { sampleIds, onApplied } = opts;
  const samples = useSessionStore((s) => s.samples);
  const push = useUIStore((s) => s.push);
  const pushError = useUIStore((s) => s.pushError);

  const storeChannels = useCompStore((s) => s.channels);
  const storeMatrix = useCompStore((s) => s.matrix);
  const storeProv = useCompStore((s) => s.provenance);
  const storeSource = useCompStore((s) => s.source);
  const storeNotes = useCompStore((s) => s.notes);
  const compKey = useCompStore((s) => s.compKey);
  const storeQc = useCompStore((s) => s.qc);
  const residuals = useCompStore((s) => s.residuals);

  const [work, setWorkState] = useState<Work>(cache.work ?? EMPTY_WORK);
  const setWork = useCallback((f: Work | ((w: Work) => Work)) => {
    setWorkState((prev) => {
      const next = typeof f === "function" ? (f as (w: Work) => Work)(prev) : f;
      cache.work = next;
      return next;
    });
  }, []);
  const [dirty, setDirtyState] = useState(cache.dirty);
  const setDirty = useCallback((v: boolean) => {
    if (cache.dirty !== v) {
      cache.dirty = v;
      emitDirty();
    }
    setDirtyState(v);
  }, []);
  const [sel, setSel] = useState<{ i: number; j: number } | null>(null);
  const [edit, setEdit] = useState<{ i: number; j: number; text: string } | null>(null);
  const [runs, setRunsState] = useState<EstimateRun[]>(cache.runs);
  const setRuns = useCallback((f: (prev: EstimateRun[]) => EstimateRun[]) => {
    setRunsState((prev) => {
      const next = f(prev);
      cache.runs = next;
      return next;
    });
  }, []);
  const [busy, setBusy] = useState<string | null>(null);

  const visibleSamples = useMemo(
    () => (sampleIds ? samples.filter((s) => sampleIds.includes(s.sample_id)) : samples),
    [samples, sampleIds],
  );
  const spillSamples = useMemo(
    () => samples.filter((s) => s.spillover && s.spillover.names.length),
    [samples],
  );

  const guessed = useMemo(() => guessControls(visibleSamples), [visibleSamples]);
  const [assign, setAssignState] = useState<Record<string, string>>(cache.assign ?? {});
  const [unstained, setUnstainedState] = useState<string | null>(cache.unstained);
  const [params, setParamsState] = useState<EstParams>(
    cache.params ?? {
      method: "af_matched",
      row_estimator: "regress",
      snr_min: 5,
      brightness_min: 10,
      merge_with: "file_spillover",
      base_sample_id: null,
    },
  );
  const setAssign = useCallback((f: (p: Record<string, string>) => Record<string, string>) => {
    setAssignState((prev) => {
      const next = f(prev);
      cache.assign = next;
      return next;
    });
  }, []);
  const setUnstained = useCallback((v: string | null) => {
    cache.unstained = v;
    setUnstainedState(v);
  }, []);
  const setParams = useCallback((f: (p: EstParams) => EstParams) => {
    setParamsState((prev) => {
      const next = f(prev);
      cache.params = next;
      return next;
    });
  }, []);

  // 初回だけ tube 名から対照を推定して埋める（以後はユーザの選択を尊重する）。
  useEffect(() => {
    setAssign((prev) => {
      if (Object.keys(prev).length) return prev;
      const next: Record<string, string> = {};
      for (const c of guessed.controls) next[c.sample_id] = c.primary_channel;
      return next;
    });
    if (cache.unstained == null) setUnstained(guessed.unstained);
    setParams((p) =>
      p.base_sample_id ? p : { ...p, base_sample_id: spillSamples[0]?.sample_id ?? null },
    );
  }, [guessed, spillSamples, setAssign, setUnstained, setParams]);

  // サーバ側の行列（GET /api/comp・estimate・apply の結果）を編集用に取り込む。
  // ★未適用の編集があるうちにストアが変わっていないなら、編集を捨てない
  //   （画面をまたいでも作業が消えないようにする）。
  useEffect(() => {
    if (cache.dirty && cache.work && cache.syncRef === storeMatrix) return;
    cache.syncRef = storeMatrix;
    const n = storeChannels.length;
    if (!n || !storeMatrix.length) {
      setWork((w) => (w.channels.length ? EMPTY_WORK : w));
      setDirty(false);
      return;
    }
    setWork({
      channels: [...storeChannels],
      matrix: storeMatrix.map((r) => [...r]),
      prov:
        storeProv && storeProv.length === n
          ? storeProv.map((r) => [...r])
          : defaultProv(n, storeSource),
      source: storeSource,
      notes: storeNotes,
    });
    setDirty(false);
  }, [storeChannels, storeMatrix, storeProv, storeSource, storeNotes, setWork, setDirty]);

  const n = work.channels.length;

  // --- 候補（ファイル値） ---------------------------------------------------
  const baseSample = useMemo(
    () => samples.find((s) => s.sample_id === params.base_sample_id) ?? null,
    [samples, params.base_sample_id],
  );
  const fileMatrix = useMemo(() => {
    if (!baseSample?.spillover || !n) return null;
    return reorder(baseSample.spillover.names, baseSample.spillover.matrix, work.channels);
  }, [baseSample, work.channels, n]);

  // --- 行列の書き換え -------------------------------------------------------
  const setEntry = useCallback(
    (i: number, j: number, v: number, prov: Provenance = "manual") => {
      if (i === j) return; // 対角は 1.0 固定（BAD_DIAGONAL を作らない）
      setWork((w) => {
        if (!w.matrix[i] || w.matrix[i][j] === undefined) return w;
        const m = w.matrix.map((r) => [...r]);
        const p = w.prov.map((r) => [...r]);
        m[i][j] = v;
        p[i][j] = prov;
        return { ...w, matrix: m, prov: p, source: "manual" };
      });
      // 編集中のセルに候補を採用したとき、古い入力テキストが残って
      // blur で書き戻されるのを防ぐ。
      setEdit(null);
      setDirty(true);
    },
    [setWork, setDirty],
  );

  const adoptWhole = useCallback(
    (src: (number | null)[][], prov: Provenance, source: CompSource, note: string) => {
      setWork((w) => {
        if (!w.channels.length) return w;
        const m = w.matrix.map((r) => [...r]);
        const p = w.prov.map((r) => [...r]);
        for (let i = 0; i < m.length; i++) {
          for (let j = 0; j < m[i].length; j++) {
            if (i === j) {
              m[i][j] = 1;
              p[i][j] = "self";
              continue;
            }
            const v = src[i]?.[j];
            if (v == null || !Number.isFinite(v)) continue;
            m[i][j] = v;
            p[i][j] = prov;
          }
        }
        return { ...w, matrix: m, prov: p, source, notes: note || w.notes };
      });
      setDirty(true);
    },
    [setWork, setDirty],
  );

  const setNotes = useCallback(
    (s: string) => {
      setWork((w) => ({ ...w, notes: s }));
      setDirty(true);
    },
    [setWork, setDirty],
  );

  // --- ファイルの $SPILLOVER を読み込む -------------------------------------
  const loadFile = useCallback(
    (sid: string) => {
      const s = samples.find((x) => x.sample_id === sid);
      if (!s?.spillover) {
        push("warning", "このサンプルは $SPILLOVER を持っていません。");
        return;
      }
      const names = [...s.spillover.names];
      const m = s.spillover.matrix.map((r) => [...r]);
      setWork({
        channels: names,
        matrix: m,
        prov: defaultProv(names.length, "file_spillover"),
        source: "file_spillover",
        notes: `${sampleLabel(s)} の $SPILLOVER をそのまま読み込み`,
      });
      setDirty(true);
      setSel(null);
      push(
        "info",
        `${sampleLabel(s)} の $SPILLOVER を読み込みました（${names.length}ch）。まだ適用していません。`,
      );
    },
    [samples, push, setWork, setDirty],
  );

  // --- 単染色から再計算 -----------------------------------------------------
  const controlList = useMemo(
    () =>
      Object.entries(assign)
        .filter(([, ch]) => !!ch)
        .map(([sample_id, primary_channel]) => ({ sample_id, primary_channel })),
    [assign],
  );

  const runEstimate = useCallback(async () => {
    if (!controlList.length) {
      push("warning", "単染色の対照が1本も割り当てられていません。");
      return;
    }
    setBusy("estimate");
    try {
      const res = (await api.comp.estimate({
        controls: controlList,
        unstained_sample_id: unstained,
        method: params.method,
        row_estimator: params.row_estimator,
        snr_min: params.snr_min,
        brightness_min: params.brightness_min,
        merge_with: params.merge_with,
        base_sample_id: params.base_sample_id,
        apply: false,
      })) as CompEstimateResponse & { measured?: number[][] };

      const label = `${params.method}/${params.row_estimator} SNR≥${params.snr_min}`;
      const run: EstimateRun = {
        id: runSeq++,
        label,
        channels: [...res.channels],
        measured: (res.measured ?? eye(res.channels.length)).map((r) => [...r]),
        merged: res.matrix.map((r) => [...r]),
        provenance: res.provenance.map((r) => [...r]),
        perControl: res.per_control ?? [],
        qc: res.qc ?? null,
        params: { ...params },
      };
      setRuns((prev) => [run, ...prev].slice(0, 4));

      // 再計算の結果（マージ済み＝推奨値）を編集中の行列として載せる。
      setWork({
        channels: [...res.channels],
        matrix: res.matrix.map((r) => [...r]),
        prov: res.provenance.map((r) => [...r]),
        source: params.merge_with === "none" ? "measured" : "merged",
        notes: `${label}｜実測で上書きしたエントリ ${
          res.provenance.flat().filter((p) => p === "measured").length
        } 個｜残差 RMS ${num(res.qc?.residual_rms)} / max ${num(res.qc?.residual_max)}`,
      });
      setDirty(true);
      const nUnusable = (res.per_control ?? []).filter((c) => c.usable === false).length;
      push(
        "info",
        `単染色から再計算しました（${label}）。残差 RMS ${num(res.qc?.residual_rms)} / max ${num(
          res.qc?.residual_max,
        )}${nUnusable ? `、輝度不足で不採用の対照 ${nUnusable} 本` : ""}。まだ適用していません。`,
      );
    } catch (e) {
      pushError(e, "単染色からの再計算");
    } finally {
      setBusy(null);
    }
  }, [controlList, unstained, params, push, pushError, setRuns, setWork, setDirty]);

  // --- 適用（PUT /api/comp） ------------------------------------------------
  const applyMatrix = useCallback(async () => {
    if (!n) {
      push("warning", "適用する行列がありません。");
      return;
    }
    setBusy("apply");
    try {
      // ★推定結果をそのまま適用するときは残差もワークスペースに残す（§8.2-C16）。
      // 手で編集していたら残差は古くなるので付けない。
      const run = cache.runs[0];
      const qcForSave =
        run &&
        sameMatrix(run.merged, work.matrix) &&
        run.channels.join("\u0000") === work.channels.join("\u0000")
          ? run.qc // ok/errors/warnings/cond_2/det/noise_gain/residual_* を含む
          : null;
      const res = await api.comp.put({
        channels: work.channels,
        matrix: work.matrix,
        source: work.source === "none" ? "manual" : work.source,
        notes: work.notes,
        provenance: work.prov,
        qc: qcForSave,
      });
      useCompStore.setState({
        channels: [...work.channels],
        matrix: work.matrix.map((r) => [...r]),
        provenance: work.prov.map((r) => [...r]),
        source: work.source === "none" ? "manual" : work.source,
        notes: work.notes,
        compKey: res.comp_key,
        qc: res.qc,
      });
      setDirty(false);
      push(
        "info",
        `補正を適用しました（comp_key=${res.comp_key.slice(0, 8)}、マスク破棄 ${
          res.invalidated_masks
        } 件）。ゲートの件数を再計算します。`,
      );
      for (const w of res.qc?.warnings ?? []) {
        push("warning", `補正QC ${w.code} ${w.ch ?? ""} ${w.detail ?? ""}`);
      }
      // comp_key が変わると analysis space が変わる ＝ 件数が変わる（§3.1）。
      const gs = useGateStore.getState();
      if (gs.gates.length) {
        void gs.recompute(
          samples.map((s) => s.sample_id),
          res.comp_key,
        );
      }
      onApplied?.(res.comp_key);
    } catch (e) {
      pushError(e, "補正行列の適用");
    } finally {
      setBusy(null);
    }
  }, [n, work, push, pushError, onApplied, samples, setDirty]);

  const clearComp = useCallback(async () => {
    setBusy("clear");
    try {
      await useCompStore.getState().clear();
      push("info", "無補正（comp_key=raw）に戻しました。");
      const gs = useGateStore.getState();
      if (gs.gates.length) {
        void gs.recompute(
          samples.map((s) => s.sample_id),
          "raw",
        );
      }
    } finally {
      setBusy(null);
    }
  }, [push, samples]);

  // --- 残差（★採否の判定はこれ） -------------------------------------------
  /**
   * 残差を測るエントリ（chan_pairs）。★実測で裏づけたエントリだけを渡す。
   * 全ペアを測ると自家蛍光が支配的なペア（暗い APC 対照 → V500-C は生の傾き 25）が
   * 混ざり、行列間の比較にならない（§8.2-C8）。
   * ファイル行列を測るときは実測エントリが無いので、直近の推定が特定した
   * 「実測で裏づけたエントリ」をそのまま使う（同じ物差しで比べるため）。
   */
  const measuredPairs = useMemo(() => {
    const out: [string, string][] = [];
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (i !== j && work.prov[i]?.[j] === "measured") {
          out.push([work.channels[i], work.channels[j]]);
        }
      }
    }
    if (out.length) return out;
    const r = runs[0];
    if (!r) return out;
    for (let i = 0; i < r.channels.length; i++) {
      for (let j = 0; j < r.channels.length; j++) {
        if (i !== j && r.provenance[i]?.[j] === "measured") {
          out.push([r.channels[i], r.channels[j]]);
        }
      }
    }
    return out;
  }, [n, work, runs]);

  const runResiduals = useCallback(async () => {
    if (!controlList.length) {
      push("warning", "残差の測定には単染色の対照が要ります。");
      return;
    }
    setBusy("resid");
    try {
      await useCompStore.getState().runResiduals({
        comp_key: compKey,
        controls: controlList,
        chan_pairs: measuredPairs.length ? measuredPairs : null,
        include_raw_reference: true,
      });
    } finally {
      setBusy(null);
    }
  }, [controlList, compKey, measuredPairs, push]);

  // --- 選択セルの候補一覧 ---------------------------------------------------
  const candidates = useMemo<Candidate[]>(() => {
    if (!sel || sel.i === sel.j) return [];
    const { i, j } = sel;
    const from = work.channels[i];
    const to = work.channels[j];
    const out: Candidate[] = [];
    const fv = fileMatrix?.[i]?.[j];
    out.push({
      key: "file",
      source: `ファイル $SPILLOVER（${baseSample ? sampleLabel(baseSample) : "—"}）`,
      value: fv ?? null,
      prov: "file",
      note: fv === 0 ? "0 = このファイルは漏れ込み無しと記録している" : undefined,
    });
    for (const r of runs) {
      const ri = r.channels.indexOf(from);
      const rj = r.channels.indexOf(to);
      if (ri < 0 || rj < 0) continue;
      const mv = r.measured[ri]?.[rj];
      if (mv != null && Number.isFinite(mv) && !(ri === rj)) {
        out.push({
          key: `meas${r.id}`,
          source: `実測（${r.label}）`,
          value: mv,
          prov: "measured",
          note: mv === 0 ? "この対照では採用条件を満たさず未測定" : undefined,
        });
      }
      const gv = r.merged[ri]?.[rj];
      if (gv != null && Number.isFinite(gv)) {
        out.push({
          key: `merge${r.id}`,
          source: `推奨＝マージ後（${r.label}）`,
          value: gv,
          prov: (r.provenance[ri]?.[rj] ?? "manual") as Provenance,
        });
      }
      // 対照ごとの生の測定値（★同じエントリに複数の説が出るのはここ。§2-E）
      for (const pc of r.perControl) {
        if (pc.primary_channel !== from) continue;
        const v = pc.row?.[to];
        if (v == null || !Number.isFinite(v)) continue;
        const snr = pc.snr?.[to];
        const acc = pc.accepted?.[to];
        const cv = pc.gate_stability?.[to]?.cv;
        out.push({
          key: `pc${r.id}:${pc.sample_id}`,
          source: `対照 ${sampleTube(samples, pc.sample_id)}（${r.label}）`,
          value: v,
          prov: "measured",
          note: [
            snr != null ? `SNR ${snr.toFixed(1)}` : null,
            cv != null ? `ゲートCV ${cv.toFixed(3)}` : null,
            acc == null ? null : acc ? "採用条件を満たす" : "採用条件を満たさない",
            pc.usable === false ? `輝度不足（未染色比 ${num(pc.brightness_ratio, 1)}）` : null,
          ]
            .filter(Boolean)
            .join(" / "),
        });
      }
    }
    return out;
  }, [sel, work.channels, fileMatrix, baseSample, runs, samples]);

  // --- 表示用のメトリクス ---------------------------------------------------
  // ★GET /api/comp は validate_matrix の生の形（cond_2 等が metrics の下）を返し、
  //   estimate は平らな形を返す。どちらでも読めるようにする。
  const qc = storeQc as
    | (CompQC & {
        metrics?: { cond_2?: number; det?: number; noise_gain?: Record<string, number> };
      })
    | null;
  const cond2 = qc?.cond_2 ?? qc?.metrics?.cond_2 ?? runs[0]?.qc?.cond_2 ?? null;
  const det = qc?.det ?? qc?.metrics?.det ?? runs[0]?.qc?.det ?? null;
  const noiseGain = useMemo(
    () => qc?.noise_gain_per_ch ?? qc?.metrics?.noise_gain ?? {},
    [qc],
  );
  const noiseWorst = useMemo(() => {
    const e = Object.entries(noiseGain).sort((a, b) => b[1] - a[1]);
    return e.length ? (e[0] as [string, number]) : null;
  }, [noiseGain]);

  // ★残差は「いま編集している行列」に対応するものだけを出す。
  //   別の行列を読み込んだ直後に前回の残差が残ると、採否の判断を誤らせる。
  const runForWork =
    runs[0] &&
    sameMatrix(runs[0].merged, work.matrix) &&
    runs[0].channels.join(" ") === work.channels.join(" ")
      ? runs[0]
      : null;
  const measuredResid =
    residuals && (residuals as { comp_key?: string }).comp_key === compKey ? residuals : null;
  const residRms = measuredResid?.rms_comp ?? runForWork?.qc?.residual_rms ?? null;
  const residMax = measuredResid?.max_comp ?? runForWork?.qc?.residual_max ?? null;
  const residNote = measuredResid
    ? "適用中の行列で実測"
    : runForWork
      ? "推定時の値（適用後に「残差を測る」で確認）"
      : "未測定（「残差を測る」で確認）";

  return {
    samples,
    visibleSamples,
    spillSamples,
    work,
    n,
    dirty,
    busy,
    compKey,
    runs,
    fileMatrix,
    baseSample,
    assign,
    unstained,
    params,
    sel,
    edit,
    candidates,
    measuredPairs,
    qc,
    cond2,
    det,
    noiseGain,
    noiseWorst,
    residRms,
    residMax,
    residNote,
    measuredResid,
    setSel,
    setEdit,
    setAssign,
    setUnstained,
    setParams,
    setEntry,
    adoptWhole,
    setNotes,
    loadFile,
    runEstimate,
    applyMatrix,
    clearComp,
    runResiduals,
  };
}

// ---------------------------------------------------------------------------
// サイドバー用の**要約**（339px に 12×12 は入らない。編集は全幅画面で行う）
// ---------------------------------------------------------------------------
export default function CompEditor({ onOpenFull }: CompEditorProps = {}) {
  const samples = useSessionStore((s) => s.samples);
  const compKey = useCompStore((s) => s.compKey);
  const source = useCompStore((s) => s.source);
  const channels = useCompStore((s) => s.channels);
  const matrix = useCompStore((s) => s.matrix);
  const storeQc = useCompStore((s) => s.qc);
  const residuals = useCompStore((s) => s.residuals);
  const compensationState = useSessionStore((s) => s.compensationState);
  const dirty = useCompDirty();

  const qc = storeQc as
    | (CompQC & { metrics?: { cond_2?: number } })
    | null;
  const nErr = qc?.errors?.length ?? 0;
  const nWarn = qc?.warnings?.length ?? 0;
  const applied = !!compKey && compKey !== "raw";
  const resid =
    residuals && (residuals as { comp_key?: string }).comp_key === compKey ? residuals : null;
  const residRms = resid?.rms_comp ?? qc?.residual_rms ?? null;
  const residMax = resid?.max_comp ?? qc?.residual_max ?? null;

  if (!samples.length) {
    return (
      <div className="comp-empty">
        <Icon name="comp" size={22} />
        <div className="t">補正行列がまだありません</div>
        <div className="d">
          サンプルを読み込むと、ファイルの $SPILLOVER
          読み込み・単染色からの再計算・エントリ単位の採用ができます。
        </div>
      </div>
    );
  }

  const rmsLevel = residLevel(residRms, RESID_RMS_OK);
  const maxLevel = residLevel(residMax, RESID_MAX_OK, "warn");

  return (
    <div className="comp-sum">
      <div className="comp-sum-act">
        <button
          className="primary"
          onClick={() => onOpenFull?.()}
          disabled={!onOpenFull}
          title="12×12 の行列・対照の割り当て・診断・補正前後の比較を全幅で開く"
        >
          <Icon name="comp" />
          補正画面を開く
        </button>
        {dirty && (
          <span className="badge warn" title="PUT /api/comp をまだ叩いていない">
            <span className="dot warn" />
            未適用
          </span>
        )}
      </div>

      {/* 状態は「文章」ではなく状態オブジェクトで出す（点＋バッジ＋語）。 */}
      <div className={"comp-sum-state" + (applied ? " on" : "")}>
        <span className={"dot " + (applied ? "ok" : "")} />
        <span className="k">{applied ? "補正を適用中" : "無補正（raw）"}</span>
        {applied && <span className="badge mono">{compKey!.slice(0, 8)}</span>}
      </div>

      <div className="comp-metrics">
        <div className="comp-metric">
          <span className="k">出所</span>
          <span className="v">
            {source === "none" ? "—" : source}
            {channels.length ? (
              <span className="lim">
                {matrix.length}×{channels.length}
              </span>
            ) : null}
          </span>
        </div>
        <div className={"comp-metric is-" + rmsLevel}>
          <span className="k">残差 RMS</span>
          <span className="v">
            {num(residRms, 3)}
            <span className="lim">&lt; {RESID_RMS_OK}</span>
          </span>
        </div>
        <div className={"comp-metric is-" + maxLevel}>
          <span className="k">残差 max</span>
          <span className="v">
            {num(residMax, 3)}
            <span className="lim">&lt; {RESID_MAX_OK}</span>
          </span>
        </div>
      </div>

      {/* QC の件数。0 件でも「0」を見せる（出ていないのか測っていないのかを分ける）。 */}
      <div className="comp-chiprow">
        <span className={"badge" + (nErr ? " err" : "")}>
          {nErr ? <span className="dot err" /> : null}
          エラー {nErr}
        </span>
        <span className={"badge" + (nWarn ? " warn" : "")}>
          {nWarn ? <span className="dot warn" /> : null}
          警告 {nWarn}
        </span>
      </div>

      {/* ★二重補正は結果を静かに壊すので、ここだけは常に目立たせる。 */}
      {compensationState && compensationState.state !== "raw" && (
        <div className="hint comp-flag warn">
          データ判定:{" "}
          <b>
            {compensationState.state === "compensated"
              ? "補正済みの FCS（二重補正に注意）"
              : "不明"}
          </b>
        </div>
      )}

      <div className="hint">
        ★採否は cond ではなく<b>残差</b>で判定する（§8.2-C16）。目安 RMS &lt;{" "}
        {RESID_RMS_OK} / max &lt; {RESID_MAX_OK}。行列の編集・単染色からの再計算・
        補正前後の比較は<b>全幅の補正画面</b>で行う。
      </div>
    </div>
  );
}

export function sampleTube(samples: SampleMeta[], sid: string | undefined): string {
  if (!sid) return "—";
  const s = samples.find((x) => x.sample_id === sid);
  return s ? sampleLabel(s) : sid;
}
