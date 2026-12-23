/**
 * セッション（読み込み済みサンプル）。
 *
 * ★サンプル数 ≠ ファイル数。`duplicate_of` が立っている行は
 *   二重エクスポート（Tube_001 / Tube_001_001）なので、既定で解析から外す。
 * ★開く・戻す・閉じるの手順は store/document.ts が持つ。ここは一覧だけ。
 */
import { create } from "zustand";
import api from "../api/client.ts";
import type { CompensationState, SampleMeta } from "../api/types.ts";
import { useCompStore } from "./comp.ts";
import { useGateStore } from "./gates.ts";
import { useUIStore } from "./ui.ts";

interface SessionState {
  samples: SampleMeta[];
  activeSampleId: string | null;

  setActiveSample: (id: string | null) => void;
  /** 一覧を丸ごと差し替える。`active` が居なければ先頭を選ぶ。 */
  setSamples: (samples: SampleMeta[], active?: string | null) => void;
  /** 開いたものを足す（同じ id は置き換え）。選択は変えない。 */
  addSamples: (opened: SampleMeta[]) => void;
  close: (sampleId: string) => Promise<void>;
}

const pickActive = (samples: SampleMeta[], id: string | null | undefined): string | null =>
  id && samples.some((s) => s.sample_id === id) ? id : (samples[0]?.sample_id ?? null);

export const useSessionStore = create<SessionState>()((set) => ({
  samples: [],
  activeSampleId: null,

  setActiveSample: (id) => set({ activeSampleId: id }),

  setSamples: (samples, active) =>
    set((s) => ({
      samples,
      activeSampleId: pickActive(samples, active === undefined ? s.activeSampleId : active),
    })),

  addSamples: (opened) =>
    set((s) => {
      const byId = new Map(s.samples.map((x) => [x.sample_id, x]));
      for (const x of opened) byId.set(x.sample_id, x);
      const samples = [...byId.values()];
      return { samples, activeSampleId: pickActive(samples, s.activeSampleId) };
    }),

  close: async (sampleId) => {
    try {
      useCompStore.getState().takeGroups(await api.session.close(sampleId));
    } catch (e) {
      useUIStore.getState().pushError(e, "サンプルを閉じられませんでした");
      return;
    }
    set((s) => {
      const i = s.samples.findIndex((x) => x.sample_id === sampleId);
      const samples = s.samples.filter((x) => x.sample_id !== sampleId);
      // 選んでいたものを閉じたら、同じ位置の隣へ移る
      const next = samples[Math.min(Math.max(i, 0), samples.length - 1)]?.sample_id ?? null;
      return {
        samples,
        activeSampleId: s.activeSampleId === sampleId ? next : s.activeSampleId,
      };
    });
    // 閉じたサンプルだけの形や、そこから選んだ細胞の集団は、サーバの側で無くなっている
    await useGateStore.getState().load();
  },
}));

// ---------------------------------------------------------------------------
// 派生（コンポーネントから使う小さな関数）
//
// ★コンポーネントは「アクティブなサンプル」を各自 samples.find(...) で出している
//   （購読して再描画したいのでフックの中で書く必要がある）。
// ---------------------------------------------------------------------------

/** 蛍光チャネル名（$SPILLOVER のラベルが正。classify_channels）。 */
export function fluorNames(sample: SampleMeta | null): string[] {
  return (sample?.channels ?? []).filter((c) => c.is_fluor).map((c) => c.name);
}

export function displayName(s: SampleMeta): string {
  return s.tube_name ?? s.path.split("/").pop() ?? s.sample_id;
}

/** そのサンプルのデータが補正済みかどうか（判定できていなければ null）。 */
export function compensationOf(sample: SampleMeta | null | undefined): CompensationState | null {
  return sample?.compensation_state ?? null;
}
