/** UMAP・FlowSOM に使うサンプルとチャネルの、はじめの選び方。 */
import type { ChannelMeta, SampleMeta } from "../api/types.ts";
import { guessDetector, isUnstained } from "./controls.ts";

/** 1回に計算できる細胞の数（backend/api/analysis.py の FEWEST・MOST）。 */
export const FEWEST_CELLS = 50;
export const MOST_CELLS = 200_000;
/** 分けられるクラスタの数の上限（同じく MOST_CLUSTERS）。 */
export const MOST_CLUSTERS = 40;

/** 仲間（同じグループのサンプル）のうち、対照と、二重に書き出したものを除く。 */
export function firstSamples(mates: readonly SampleMeta[], active: SampleMeta): string[] {
  const stained = mates.filter((s) => !s.duplicate_of && !isUnstained(s) && !guessDetector(s));
  return stained.includes(active) ? stained.map((s) => s.sample_id) : [active.sample_id];
}

/** 標的の名前が付いている蛍光。付いていなければ、蛍光の全部。 */
export function firstChannels(channels: readonly ChannelMeta[], hasTarget: (channel: string) => boolean): string[] {
  const fluor = channels.filter((c) => c.is_fluor && c.main !== false).map((c) => c.name);
  const named = fluor.filter(hasTarget);
  return named.length > 1 ? named : fluor;
}
