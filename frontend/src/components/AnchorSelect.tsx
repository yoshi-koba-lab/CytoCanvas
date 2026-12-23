/** 当てはめの、基準の山（G1、0 世代）の位置の決め方を選ぶ欄。 */
import { FITS } from "../lib/fit.ts";
import type { FitAnchor, FitKind } from "../lib/fit.ts";
import { formatDataValue } from "../lib/ranges.ts";
import { samplesInOrder } from "../store/sampleGroups.ts";
import { displayName } from "../store/session.ts";

export default function AnchorSelect({ kind, anchor, onChange }: {
  kind: FitKind;
  anchor: FitAnchor;
  onChange: (anchor: FitAnchor) => void;
}) {
  const { at, like } = anchor;
  const samples = samplesInOrder();
  return (
    <select
      aria-label={FITS[kind].anchor}
      value={at !== null ? "at" : (like ?? "")}
      onChange={(e) => onChange({ at: null, like: e.target.value || null })}
    >
      <option value="">自動</option>
      {at !== null && <option value="at">{formatDataValue(at)}</option>}
      {samples.map((s) => <option key={s.sample_id} value={s.sample_id}>{displayName(s)}</option>)}
      {at === null && like && !samples.some((s) => s.sample_id === like) && <option value={like}>（閉じたサンプル）</option>}
    </select>
  );
}
