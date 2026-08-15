/**
 * セッション（読み込み済みサンプル）。§5.1
 *
 * ★サンプル数 ≠ ファイル数（§1.3）。`duplicate_of` が立っている行は
 *   二重エクスポート（Tube_001 / Tube_001_001）なので、既定で解析から外す。
 */
import { create } from "zustand";
import api from "../api/client.ts";
import type {
  CompensationState,
  MemoryReport,
  SampleMeta,
} from "../api/types.ts";
import { useUIStore } from "./ui.ts";

/** 既定の読み込み先（実データの置き場。読み取り専用で扱う）。 */
export const DEFAULT_DATA_DIR = "/Volumes/DATA/experiment_001";

interface SessionState {
  samples: SampleMeta[];
  activeSampleId: string | null;
  compensationState: CompensationState | null;
  memory: MemoryReport | null;
  loading: boolean;
  lastPath: string;

  setLastPath: (p: string) => void;
  setActiveSample: (id: string | null) => void;
  refresh: () => Promise<void>;
  open: (paths: string[], recursive?: boolean) => Promise<void>;
  close: (sampleId: string) => Promise<void>;
  loadMemory: () => Promise<void>;
}

export const useSessionStore = create<SessionState>()((set) => ({
  samples: [],
  activeSampleId: null,
  compensationState: null,
  memory: null,
  loading: false,
  lastPath: DEFAULT_DATA_DIR,

  setLastPath: (p) => set({ lastPath: p }),
  setActiveSample: (id) => set({ activeSampleId: id }),

  refresh: async () => {
    set({ loading: true });
    try {
      const res = await api.session.samples();
      const ui = useUIStore.getState();
      ui.setBackendOnline(true);
      set((s) => ({
        samples: res.samples ?? [],
        compensationState: res.compensation_state ?? s.compensationState,
        activeSampleId:
          s.activeSampleId && res.samples?.some((x) => x.sample_id === s.activeSampleId)
            ? s.activeSampleId
            : (res.samples?.[0]?.sample_id ?? null),
      }));
    } catch (e) {
      useUIStore.getState().pushError(e, "サンプル一覧の取得");
    } finally {
      set({ loading: false });
    }
  },

  open: async (paths, recursive = true) => {
    set({ loading: true });
    const ui = useUIStore.getState();
    try {
      const res = await api.session.open({ paths, recursive });
      ui.setBackendOnline(true);
      const opened = res.samples ?? [];
      set((s) => {
        const byId = new Map(s.samples.map((x) => [x.sample_id, x]));
        for (const x of opened) byId.set(x.sample_id, x);
        const merged = [...byId.values()];
        return {
          samples: merged,
          compensationState: res.compensation_state ?? s.compensationState,
          activeSampleId: s.activeSampleId ?? merged[0]?.sample_id ?? null,
        };
      });
      const dups = opened.filter((x) => x.duplicate_of);
      if (dups.length) {
        ui.push(
          "warning",
          `${dups.length} 件が既存サンプルとデータ完全一致（二重エクスポート）。統計の母数から外してください。`,
          dups.map((d) => `${d.sample_id} = ${d.duplicate_of}`).join(", "),
        );
      }
      const warned = opened.flatMap((x) => x.warnings.map((w) => `${x.tube_name ?? x.sample_id}: ${w}`));
      if (warned.length) ui.push("warning", `読み込み時の警告 ${warned.length} 件`, warned.join("\n"));
      void useSessionStore.getState().loadMemory(); // 常駐メモリ表示を更新
      if (res.compensation_state?.state === "raw") {
        ui.push(
          "info",
          "データは未補正です（量子化格子テスト）。補正行列を設定してください。",
          res.compensation_state.evidence,
        );
      }
    } catch (e) {
      ui.pushError(e, "FCS の読み込み");
    } finally {
      set({ loading: false });
    }
  },

  close: async (sampleId) => {
    try {
      await api.session.close(sampleId);
    } catch (e) {
      useUIStore.getState().pushError(e, "サンプルの破棄");
      return;
    }
    set((s) => {
      const samples = s.samples.filter((x) => x.sample_id !== sampleId);
      return {
        samples,
        activeSampleId:
          s.activeSampleId === sampleId ? (samples[0]?.sample_id ?? null) : s.activeSampleId,
      };
    });
  },

  loadMemory: async () => {
    try {
      const m = await api.session.memory();
      useUIStore.getState().setBackendOnline(true);
      set({ memory: m });
    } catch {
      /* メモリ表示は落ちても無視（バックエンド未起動時に毎回エラーを積まない） */
    }
  },
}));

// ---------------------------------------------------------------------------
// 派生セレクタ（コンポーネントから使う小さな関数）
//
// ★コンポーネントは「アクティブなサンプル」を各自 samples.find(...) で出している
//   （購読して再描画したいのでフックの中で書く必要がある）。getState() を読むだけの
//   activeSample() / sampleById() は再描画のきっかけにならず誰も使っていなかったので
//   置いていない。
// ---------------------------------------------------------------------------

/** 蛍光チャネル名（$SPILLOVER のラベルが正。§4.1 classify_channels）。 */
export function fluorNames(sample: SampleMeta | null): string[] {
  return (sample?.channels ?? []).filter((c) => c.is_fluor).map((c) => c.name);
}

export function displayName(s: SampleMeta): string {
  return s.tube_name ?? s.path.split("/").pop() ?? s.sample_id;
}
