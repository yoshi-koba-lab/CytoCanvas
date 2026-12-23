/** 左: どのサンプルを、どの色の単染色として使うか。 */
import type { SampleMeta } from "../../api/types.ts";
import { UNSTAINED, detectorsOf, tubeName } from "../../lib/controls.ts";
import type { Role } from "../../lib/controls.ts";
import { patchWork, useCompWork, workOf } from "../../store/compWork.ts";
import type { EstParams, Measurement } from "../../store/compWork.ts";
import Icon from "../Icon.tsx";
import type { ChannelNames } from "./names.ts";

export interface CompControlsProps {
  scope: string | null;
  samples: SampleMeta[];
  roles: Record<string, Role>;
  run: Measurement | null;
  names: ChannelNames;
}

/** その対照で漏れ込みを測れた検出器の数と、測れなかった理由。 */
function yieldOf(
  run: Measurement | null,
  sampleId: string,
): { text: string; bad: boolean; title: string } | null {
  const c = run?.perControl.find((x) => x.sample_id === sampleId);
  if (!c) return null;
  const all = Object.values(c.accepted ?? {});
  const n = all.filter(Boolean).length;
  const text = `${n}/${all.length}`;
  if (c.usable !== false) {
    return n
      ? { text, bad: false, title: "漏れ込みを測れた検出器の数" }
      : { text, bad: true, title: "自家蛍光の差と見分けられる漏れ込みがありません" };
  }
  return {
    text,
    bad: true,
    title:
      c.brightness_ratio != null
        ? `暗くて漏れ込みを測れません（染まっていない細胞の ${c.brightness_ratio.toFixed(1)} 倍）`
        : "陽性の細胞が少なくて、漏れ込みを測れません",
  };
}

function pick(scope: string | null, sampleId: string, role: Role, roles: Record<string, Role>) {
  const picked = { ...workOf(useCompWork.getState(), scope).picked, [sampleId]: role };
  // 未染色は1本だけ
  if (role === UNSTAINED) {
    for (const [sid, r] of Object.entries(roles)) {
      if (sid !== sampleId && r === UNSTAINED) picked[sid] = "";
    }
  }
  patchWork(scope, { picked });
}

export default function CompControls({ scope, samples, roles, run, names }: CompControlsProps) {
  const used = Object.values(roles).filter((r) => r && r !== UNSTAINED).length;
  return (
    <aside className="cc">
      <header className="cside-head">
        <span>単染色</span>
        <span className="cside-n">{used}</span>
      </header>
      <ul className="cc-list">
        {samples.map((s) => {
          const role = roles[s.sample_id] ?? "";
          const got = role && role !== UNSTAINED ? yieldOf(run, s.sample_id) : null;
          return (
            <li key={s.sample_id} className={role ? "on" : undefined}>
              <span className="cc-name truncate" title={s.path}>
                {tubeName(s)}
              </span>
              {got && (
                <span className={`cc-got${got.bad ? " bad" : ""}`} title={got.title}>
                  {got.bad && <Icon name="warning" size={12} />}
                  {got.text}
                </span>
              )}
              <select
                aria-label={`${tubeName(s)} の役割`}
                value={role}
                onChange={(e) => pick(scope, s.sample_id, e.target.value, roles)}
              >
                <option value="">使わない</option>
                <option value={UNSTAINED}>未染色</option>
                {detectorsOf(s).map((c) => (
                  <option key={c.name} value={c.name}>
                    {names.full(c.name, s.sample_id)}
                  </option>
                ))}
              </select>
            </li>
          );
        })}
      </ul>
      <Settings />
    </aside>
  );
}

function Settings() {
  const p = useCompWork((s) => s.params);
  const set = useCompWork((s) => s.setParams);
  const number = (text: string): number | null => {
    const v = Number(text);
    return text.trim() && Number.isFinite(v) && v >= 0 ? v : null;
  };
  return (
    <details className="cc-set">
      <summary>測り方</summary>
      <div className="cc-fields">
        <label htmlFor="cc-method">陰性との比べ方</label>
        <select
          id="cc-method"
          value={p.method}
          onChange={(e) => set({ method: e.target.value as EstParams["method"] })}
        >
          <option value="af_matched">自家蛍光をそろえる</option>
          <option value="classical">そのまま引く</option>
        </select>
        <label htmlFor="cc-row">傾き</label>
        <select
          id="cc-row"
          value={p.row_estimator}
          onChange={(e) => set({ row_estimator: e.target.value as EstParams["row_estimator"] })}
        >
          <option value="regress">回帰</option>
          <option value="median_shift">中央値の差</option>
        </select>
        <label htmlFor="cc-rest">測れないマス</label>
        <select
          id="cc-rest"
          value={p.merge_with}
          onChange={(e) => set({ merge_with: e.target.value as EstParams["merge_with"] })}
        >
          <option value="file_spillover">ファイルの値</option>
          <option value="none">0</option>
        </select>
        <label htmlFor="cc-snr">S/N の下限</label>
        <input
          id="cc-snr"
          type="number"
          min={0}
          step={0.5}
          defaultValue={p.snr_min ?? ""}
          placeholder="自動"
          onBlur={(e) => set({ snr_min: number(e.target.value) })}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
        <label htmlFor="cc-bright">明るさの下限（未染色比）</label>
        <input
          id="cc-bright"
          type="number"
          min={0}
          step={1}
          defaultValue={p.brightness_min}
          onBlur={(e) => set({ brightness_min: number(e.target.value) ?? p.brightness_min })}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
      </div>
    </details>
  );
}
