/**
 * 軸の変換（種類・上限・桁数・0 付近の幅）を変える操作。画面からはここを通す。
 *
 * ★表示範囲は display space（軸の 0〜1）で持っているので、変換が変わると同じ数字でも
 *   別の範囲になる。指定してあった範囲は、**データの値が変わらないように**置き直す。
 *   「戻す」で戻ってくる配置の中の範囲も同じ。
 */
import api from "../api/client.ts";
import type { DisplaySpec } from "../api/types.ts";
import { axisDefaults, isDefaultAxis, specKey } from "../lib/channels.ts";
import { buildAxisTransform } from "../render/axis.ts";
import type { AxisSpec } from "../render/axis.ts";
import { baseSpecOf, pickSpec, useDisplayStore } from "./display.ts";
import { fallbackDisplayRange } from "../lib/ranges.ts";
import { specOfType } from "../lib/scales.ts";
import { useLayoutStore } from "./layout.ts";
import { useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";

/**
 * 変換が変わったときの、同じデータの範囲。軸の端まで広げてあった側は、新しい軸の端にする
 * （Log から biexponential に変えたら、負の側も見えるように）。
 */
export function convertRange(
  from: DisplaySpec,
  to: DisplaySpec,
  range: readonly [number, number],
): [number, number] | null {
  const [a0, a1] = fallbackDisplayRange(from);
  const [b0, b1] = fallbackDisplayRange(to);
  const f = buildAxisTransform(from as AxisSpec);
  const t = buildAxisTransform(to as AxisSpec);
  const move = (v: number) => t.transform(f.inverse(v));
  const lo = range[0] <= a0 + 1e-6 ? b0 : move(range[0]);
  const hi = range[1] >= a1 - 1e-6 ? b1 : move(range[1]);
  // 対数の軸に無いところ（0 以下）だけの範囲は、描くものが無い
  if (to.type === "log" && hi <= 0) return null;
  return Number.isFinite(lo) && Number.isFinite(hi) && lo < hi ? [lo, hi] : null;
}

/** 変換を変える処理を挟んで、指定してあった範囲を置き直す。 */
function changing(channels: readonly string[], change: () => void): void {
  const { samples, activeSampleId } = useSessionStore.getState();
  const before = useDisplayStore.getState();
  change();
  const after = useDisplayStore.getState();
  for (const ch of channels) {
    const moved = (sampleId: string | null, r: [number, number]) => {
      const sid = sampleId ?? activeSampleId;
      const from = pickSpec(before, samples, ch, sid);
      const to = pickSpec(after, samples, ch, sid);
      return specKey(from) === specKey(to) ? r : convertRange(from, to, r);
    };
    const fixed = before.fixedRanges[ch];
    if (fixed) {
      const r = moved(null, fixed);
      if (r) useDisplayStore.setState((s) => ({ fixedRanges: { ...s.fixedRanges, [ch]: r } }));
    }
    useLayoutStore.getState().mapRanges(ch, moved);
  }
}

/** 変換を変える。`sampleId` は、どのサンプルを見て変えたか（装置で軸が違う列はその装置だけ変わる）。 */
export function setAxisSpec(channel: string, spec: DisplaySpec, sampleId?: string | null): void {
  changing([channel], () => useDisplayStore.getState().setSpec(channel, spec, sampleId));
}

/** 既定の軸に戻す（省くと全部の列）。`sampleId` を渡すと、装置で軸が違う列はその装置の分だけ。 */
export function resetAxes(channels?: readonly string[], sampleId?: string): void {
  const d = axisDefaults(useSessionStore.getState().samples);
  const { specs, ownSpecs } = useDisplayStore.getState();
  const touched = (channels ?? Object.keys(d.all)).filter(
    (ch) =>
      d.all[ch] &&
      ((specs[ch] && !isDefaultAxis(d, ch, specs[ch])) || Object.values(ownSpecs).some((t) => t[ch])),
  );
  if (touched.length) changing(touched, () => useDisplayStore.getState().resetSpecs(touched, sampleId));
}

/** 軸を共有するサンプル（同じ装置で、その列を持つもの）。 */
function sharing(channel: string, sampleId: string): string[] {
  const samples = useSessionStore.getState().samples;
  const { of } = axisDefaults(samples);
  return samples
    .filter((s) => of[s.sample_id] === of[sampleId] && s.channels.some((c) => c.name === channel))
    .map((s) => s.sample_id);
}

/** 軸の種類を変える。0 の近くを線形にする変換は、幅を負の値の広がりに合わせる。 */
export async function setAxisType(
  channel: string,
  type: DisplaySpec["type"],
  sampleId: string,
  compKey: string | null,
): Promise<void> {
  const cur = useDisplayStore.getState().specFor(channel, sampleId);
  if (cur.type === type) return;
  const base = baseSpecOf(channel, sampleId);
  let spec = base?.type === type && base.T === cur.T ? base : specOfType(type, cur, base);
  if (type === "logicle" || type === "asinh") {
    try {
      const M = base?.type === "log" ? Math.max(4.5, base.M) : 4.5;
      const res = await api.transform.fit({
        channels: [channel],
        sample_ids: sharing(channel, sampleId),
        comp_key: compKey,
        type,
        T: cur.T,
        M,
      });
      spec = res[channel] ?? spec;
    } catch {
      /* 幅が決められなくても、種類は変える */
    }
    // 待っている間に別の軸へ変えていたら、そちらを残す
    if (specKey(useDisplayStore.getState().specFor(channel, sampleId)) !== specKey(cur)) return;
  }
  setAxisSpec(channel, spec, sampleId);
}

/** 軸の外に出たイベントが収まるように上端を伸ばす。 */
export async function fitAxis(
  channel: string,
  sampleId: string,
  gateId: string | null,
  compKey: string | null,
): Promise<void> {
  try {
    const res = await api.transform.fit({
      channels: [channel],
      sample_ids: sharing(channel, sampleId),
      gate_id: gateId,
      comp_key: compKey,
    });
    const found = res[channel];
    const cur = useDisplayStore.getState().specFor(channel, sampleId);
    if (!found || !(found.T > cur.T)) return;
    setAxisSpec(channel, found.type === cur.type ? found : { ...cur, T: found.T }, sampleId);
  } catch (e) {
    useUIStore.getState().pushError(e, "軸の範囲");
  }
}
