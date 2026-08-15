/**
 * 補正行列（§5.5）。このアプリの中心。
 *
 * ★comp_key が変わると analysis space が変わる = ゲートは正当に動く（§3.1）。
 *   ゲート側は引いた時点の comp_key を持っているので、ここが変わったら
 *   GateTree が警告を出せるように comp_key を state に置く。
 * ★行列の採否は cond ではなく **残差** で判定する（§8.2 C16）。
 */
import { create } from "zustand";
import api, { APIError } from "../api/client.ts";
import type {
  CompEstimateRequest,
  CompEstimateResponse,
  CompQC,
  CompResidualsRequest,
  CompResidualsResponse,
  CompSource,
  Provenance,
} from "../api/types.ts";
import { useGateStore } from "./gates.ts";
import { useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";

interface CompState {
  channels: string[];
  matrix: number[][];
  provenance: Provenance[][] | null;
  source: CompSource;
  notes: string;
  compKey: string | null;
  qc: CompQC | null;
  estimate: CompEstimateResponse | null;
  residuals: CompResidualsResponse | null;
  busy: boolean;

  load: () => Promise<void>;
  setEntry: (i: number, j: number, v: number) => void;
  setMatrix: (channels: string[], matrix: number[][], source: CompSource) => void;
  setNotes: (s: string) => void;
  apply: () => Promise<string | null>;
  validate: () => Promise<CompQC | null>;
  runEstimate: (req: CompEstimateRequest) => Promise<CompEstimateResponse | null>;
  runResiduals: (req: CompResidualsRequest) => Promise<CompResidualsResponse | null>;
  /** 無補正に戻す（comp_key='raw'）。 */
  clear: () => Promise<void>;
}

export const useCompStore = create<CompState>()((set, get) => ({
  channels: [],
  matrix: [],
  provenance: null,
  source: "none",
  notes: "",
  compKey: null,
  qc: null,
  estimate: null,
  residuals: null,
  busy: false,

  load: async () => {
    try {
      const res = await api.comp.get();
      set({
        channels: res.channels ?? [],
        matrix: res.matrix ?? [],
        provenance: res.provenance ?? null,
        source: res.source ?? "none",
        notes: res.notes ?? "",
        compKey: res.comp_key ?? null,
        qc: res.qc ?? null,
      });
    } catch (e) {
      const err = useUIStore.getState().pushError(e, "補正行列の取得");
      if (err.kind === "network") set({ compKey: null });
    }
  },

  setEntry: (i, j, v) =>
    set((s) => {
      const m = s.matrix.map((row) => row.slice());
      if (m[i] && j < m[i].length) m[i][j] = v;
      return { matrix: m, source: "manual" };
    }),

  setMatrix: (channels, matrix, source) => set({ channels, matrix, source }),
  setNotes: (notes) => set({ notes }),

  apply: async () => {
    const { channels, matrix, source, notes } = get();
    if (!channels.length || !matrix.length) {
      useUIStore.getState().push("warning", "適用する行列がありません。");
      return null;
    }
    set({ busy: true });
    try {
      const res = await api.comp.put({ channels, matrix, source, notes });
      set({ compKey: res.comp_key, qc: res.qc });
      const ui = useUIStore.getState();
      ui.push(
        "info",
        `補正を適用しました（comp_key=${res.comp_key.slice(0, 8)}、マスク破棄 ${res.invalidated_masks} 件）`,
      );
      for (const w of res.qc?.warnings ?? []) {
        ui.push("warning", `補正QC ${w.code} ${w.ch ?? ""} ${w.detail ?? ""}`);
      }
      return res.comp_key;
    } catch (e) {
      useUIStore.getState().pushError(e, "補正行列の適用");
      return null;
    } finally {
      set({ busy: false });
    }
  },

  validate: async () => {
    const { channels, matrix } = get();
    try {
      const qc = await api.comp.validate({ channels, matrix });
      set({ qc });
      return qc;
    } catch (e) {
      useUIStore.getState().pushError(e, "補正行列の検証");
      return null;
    }
  },

  runEstimate: async (req) => {
    set({ busy: true });
    try {
      const res = await api.comp.estimate(req);
      set({
        estimate: res,
        channels: res.channels,
        matrix: res.matrix,
        provenance: res.provenance,
        qc: res.qc,
        source: req.merge_with === "none" ? "measured" : "merged",
      });
      return res;
    } catch (e) {
      useUIStore.getState().pushError(e, "単染色からの再計算");
      return null;
    } finally {
      set({ busy: false });
    }
  },

  runResiduals: async (req) => {
    try {
      const res = await api.comp.residuals(req);
      set({ residuals: res });
      return res;
    } catch (e) {
      useUIStore.getState().pushError(e, "残差スピルオーバーの計算");
      return null;
    }
  },

  clear: async () => {
    set({ busy: true });
    try {
      const res = await api.comp.put({
        channels: get().channels,
        matrix: null, // ★null = 無補正（comp_key='raw'）
        source: "none",
        notes: "",
      });
      set({ compKey: res.comp_key, qc: res.qc, source: "none" });
    } catch (e) {
      useUIStore.getState().pushError(e, "無補正への切り替え");
    } finally {
      set({ busy: false });
    }
  },
}));

// ---------------------------------------------------------------------------
// ★ドラッグ補正モード（プロットの上で直接シアーして係数を合わせる）
//
// ゲート作図と**排他**にする。ON の間はプロット上のドラッグが補正操作になり、
// GateLayer は入力を一切拾わない（GateLayer.tsx の window capture が
// このストアを見て降りる）。どちらのモードかはツールパレットに出す。
// ---------------------------------------------------------------------------
interface CompDragModeState {
  enabled: boolean;
  setEnabled: (v: boolean) => void;
  toggle: () => void;
}

export const useCompDragMode = create<CompDragModeState>()((set) => ({
  enabled: false,
  setEnabled: (enabled) => set({ enabled }),
  toggle: () => set((s) => ({ enabled: !s.enabled })),
}));

/** 補正メモに書くドラッグ調整の行の頭（同じ行を積み増さないための目印）。 */
export const DRAG_NOTE_PREFIX = "ドラッグ補正:";

/**
 * 出所が引き継げないときの既定。
 *
 * ★非対角は **"default"**（＝実験者が決めていない）にする。"manual" にすると
 *   無補正から作った 12×12 の 0 が 131 個ぜんぶ「手入力」になり、
 *   **本当に手で合わせた1個が埋もれる**（要件6が死ぬ）。
 */
function defaultProvenance(n: number, source: CompSource): Provenance[][] {
  const off: Provenance =
    source === "file_spillover" ? "file" : source === "measured" ? "measured" : "default";
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => (i === j ? "self" : off)),
  );
}

export interface CompDragCommit {
  /** 行列のチャネル順（/api/comp/drag-source が返した、comp_key と一致するもの）。 */
  channels: string[];
  /** 起点の行列（同上）。comp_key='raw' のときは単位行列が来る。 */
  baseMatrix: number[][];
  /** 送り出す色素の行 / 受ける検出器の列。 */
  row: number;
  col: number;
  /** 確定した S[row][col]。 */
  value: number;
  /** ドラッグ前の値（メモに残す）。 */
  before: number;
}

/**
 * ★ドラッグで決めた1エントリを **出所「手入力」** として適用する（§5.5 PUT /api/comp）。
 *
 * - 他のエントリと provenance は触らない（行単位の置換は禁止。§8.2-C17）。
 * - `source` は `manual`。行列エディタ（CompView）はセルの出所を色で分けているので、
 *   ドラッグで合わせたセルが後から**論文で問われても**判別できる。
 * - PUT は backend の `_apply_matrix` が履歴に1段積むので **Undo で戻せる**。
 * - comp_key が変わる = analysis space が変わる（§3.1）ので、ゲートを数え直す。
 */
export async function applyCompDragEntry(
  c: CompDragCommit,
): Promise<string | null> {
  const st = useCompStore.getState();
  const ui = useUIStore.getState();
  const n = c.channels.length;
  if (!n || c.row < 0 || c.col < 0 || c.row >= n || c.col >= n) {
    ui.push("warning", "ドラッグ補正の対象エントリが決まりません。");
    return null;
  }

  const matrix = c.baseMatrix.map((r) => [...r]);
  matrix[c.row][c.col] = c.value;

  // 既存の provenance は **チャネル順が一致するときだけ**引き継ぐ。
  const keep =
    st.provenance &&
    st.provenance.length === n &&
    st.channels.length === n &&
    st.channels.every((v, i) => v === c.channels[i]);
  const prov: Provenance[][] = keep
    ? st.provenance!.map((r) => [...r])
    : defaultProvenance(n, keep ? st.source : "manual");
  prov[c.row][c.col] = "manual";

  const from = c.channels[c.row];
  const to = c.channels[c.col];
  /**
   * ★捨てるのは **同じ (送り出す色素 → 受ける検出器) の組** の行だけ。
   *   以前は DRAG_NOTE_PREFIX で始まる行を全部捨てていたので、A→B を合わせた
   *   あとに C→D を合わせると **A→B を動かした記録が消えた**。行列と
   *   provenance には両方残るのに、「なぜそのセルを手で動かしたか」の1行だけが
   *   落ちる ＝ 論文で問われる情報がここだけ欠ける。
   * ★目印に `=` まで入れるのは、名前が前方一致するチャネル（"PE-A" と "PE-A2"）
   *   の行を巻き添えで消さないため。
   */
  const marker = `${DRAG_NOTE_PREFIX} ${from} → ${to} =`;
  const line =
    `${marker} ${c.value.toFixed(4)}` +
    `（前 ${c.before.toFixed(4)}／プロット上のドラッグ・出所=手入力）`;
  const notes = [
    ...st.notes.split("\n").filter((l) => l.trim() && !l.startsWith(marker)),
    line,
  ].join("\n");
  /** 手で決めたセルの総数（1回ぶんではなく、いま行列が抱えている数）。 */
  const nManual = prov.reduce(
    (a, row) => a + row.filter((p) => p === "manual").length,
    0,
  );

  useCompStore.setState({ busy: true });
  try {
    const res = await api.comp.put({
      channels: c.channels,
      matrix,
      source: "manual",
      notes,
      provenance: prov,
      // ★残差は行列を手で動かした時点で古くなる。持ち越さない（§8.2-C16）。
      qc: null,
      // ★この行列は st を土台に1マスだけ変えたもの。土台が古ければ
      //   適用してはいけない（前の補正が黙って巻き戻る）。サーバが 409 で弾く。
      expected_comp_key: st.compKey,
    });
    useCompStore.setState({
      channels: [...c.channels],
      matrix,
      provenance: prov,
      source: "manual",
      notes,
      compKey: res.comp_key,
      qc: res.qc,
      residuals: null,
    });
    ui.push(
      "info",
      // ★「いま何をしたか」を先に、「行列が抱えている手入力の総数」を後に出す。
      //   ドラッグは何組でも積み重なるので、1組しか無いように読めてはいけない。
      `${from} → ${to} を ${c.value.toFixed(4)} に更新しました` +
        `（出所=手入力、comp_key=${res.comp_key.slice(0, 8)}、マスク破棄 ${
          res.invalidated_masks
        } 件` +
        (nManual > 1 ? `／手入力のセルは計 ${nManual} 個` : "") +
        `）。残差は「残差を測る」で測り直してください。`,
    );
    for (const w of res.qc?.warnings ?? []) {
      ui.push("warning", `補正QC ${w.code} ${w.ch ?? ""} ${w.detail ?? ""}`);
    }
    const gs = useGateStore.getState();
    if (gs.gates.length) {
      void gs.recompute(
        useSessionStore.getState().samples.map((s) => s.sample_id),
        res.comp_key,
      );
    }
    return res.comp_key;
  } catch (e) {
    // ★409 = 土台にした行列が古い（この要求を通すと前の補正が巻き戻る）。
    //   サーバが弾いてくれたので、何が起きたかを日本語で出して読み直す。
    if (e instanceof APIError && e.status === 409) {
      ui.push(
        "warning",
        `${from} → ${to} の補正は適用しませんでした。` +
          "この操作の途中で補正行列が別の場所から変わったため、" +
          "そのまま適用すると直前の補正が巻き戻ります。最新の状態を読み直したので、もう一度ドラッグしてください。",
      );
      await useCompStore.getState().load();
    } else {
      ui.pushError(e, "ドラッグ補正の適用");
    }
    return null;
  } finally {
    useCompStore.setState({ busy: false });
  }
}
