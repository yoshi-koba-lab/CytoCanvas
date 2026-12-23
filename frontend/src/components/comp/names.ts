/** 補正の画面で使う、チャネルの短い呼び名。 */
import { useMemo } from "react";
import type { SampleMeta } from "../../api/types.ts";
import { useLabelStore } from "../../store/labels.ts";

export interface ChannelNames {
  /** 付けた名前があればそれ、無ければ検出器の名前。 */
  short: (ch: string, sampleId?: string | null) => string;
  /** 両方（"CD3 · APC"）。 */
  full: (ch: string, sampleId?: string | null) => string;
}

export function useChannelNames(sample: SampleMeta | null): ChannelNames {
  const targetFor = useLabelStore((s) => s.targetFor);
  // 名前を直したら描き直す
  const global = useLabelStore((s) => s.global);
  const perSample = useLabelStore((s) => s.perSample);
  return useMemo(() => {
    void global;
    void perSample;
    const base = new Map<string, string>();
    const seen = new Map<string, number>();
    for (const c of sample?.channels ?? []) {
      if (!c.is_fluor || c.main === false) continue;
      const b = c.base || c.name.replace(/-A$/, "");
      base.set(c.name, b);
      seen.set(b, (seen.get(b) ?? 0) + 1);
    }
    const det = (ch: string) => {
      const b = base.get(ch);
      return b && seen.get(b) === 1 ? b : ch.replace(/-A$/, "");
    };
    return {
      short: (ch, sid) => targetFor(ch, sid ?? null) ?? det(ch),
      full: (ch, sid) => {
        const t = targetFor(ch, sid ?? null);
        return t ? `${t} · ${det(ch)}` : det(ch);
      },
    };
  }, [sample, targetFor, global, perSample]);
}
