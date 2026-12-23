/**
 * 右パネルの「チャネル」。1行に1チャネル: 検出器名・ターゲット名・軸の種類・軸の外の割合。
 *
 * ★検出器名（$PnN）は FCS の一次キーなので変えられない。軸や表に出す名前は
 *   ターゲット名（store/labels.ts）を付けて変える。
 * ★S8 / A8 は 400 列以上ある。ふだん使わない列は畳み、軸の外の割合は見えている行だけ数える。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { AnalysisRecord, ChannelMeta, DisplaySpec } from "../api/types.ts";
import { textWidth } from "../layout/painter.ts";
import { axisDefaults, channelSections, isDefaultAxis } from "../lib/channels.ts";
import { ROOT_LABEL } from "../lib/gates.ts";
import { analysisName, removeAnalysis } from "../store/analysis.ts";
import { resetAxes } from "../store/axes.ts";
import { useDerivedStore } from "../store/derived.ts";
import { useCompStore } from "../store/comp.ts";
import { offscaleKey, useDisplayStore, useSpecOf } from "../store/display.ts";
import { SCALE_LABEL, SCALE_LABEL_SHORT } from "../lib/scales.ts";
import type { AxisKey, OffscaleInfo } from "../store/display.ts";
import { AXIS_LABEL_MODES, SUGGESTED_TARGETS, useLabelStore } from "../store/labels.ts";
import type { LabelScope } from "../store/labels.ts";
import { useSessionStore } from "../store/session.ts";
import { showChannel } from "../store/view.ts";
import Icon from "./Icon.tsx";
import Menu from "./Menu.tsx";
import type { MenuEntry } from "./Menu.tsx";
import ScaleEditor from "./ScaleEditor.tsx";

const SUGGEST_LIST_ID = "facs-target-suggest";
/** これ未満は出さない（%）。 */
const OFF_SHOWN = 1;

export default function ChannelPanel() {
  const samples = useSessionStore((s) => s.samples);
  const sid = useSessionStore((s) => s.activeSampleId);
  const sample = samples.find((s) => s.sample_id === sid) ?? null;
  const compKey = useCompStore((s) => s.compKey);
  const specOf = useSpecOf();
  const offscale = useDisplayStore((s) => s.offscale);
  const measureOffscale = useDisplayStore((s) => s.measureOffscale);

  const mode = useLabelStore((s) => s.mode);
  const scope = useLabelStore((s) => s.scope);
  const common = useLabelStore((s) => s.global);
  const own = useLabelStore((s) => (sid ? s.perSample[sid] : undefined));

  const [q, setQ] = useState("");
  /** 開け閉めを変えたまとまり。 */
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<{ channel: string; at: { x: number; y: number } } | null>(null);
  useEffect(() => setEditing(null), [sid]);

  const channels = sample?.channels;
  const sections = useMemo(() => channelSections(channels ?? []), [channels]);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const nameOf = (c: ChannelMeta) => own?.[c.name] || common[c.name] || c.stain || "";
  const shown = sections
    .map((s) => {
      const open = words.length > 0 || (folds[s.key] ?? !s.folded);
      const rows = words.length
        ? s.channels.filter((c) => {
            const text = `${c.name} ${nameOf(c)}`.toLowerCase();
            return words.every((w) => text.includes(w));
          })
        : s.channels;
      return { ...s, open, rows };
    })
    .filter((s) => s.rows.length > 0);

  const visible = shown.flatMap((s) => (s.open ? s.rows.map((c) => c.name) : []));
  const visibleKey = visible.join("\n");
  useEffect(() => {
    if (sid && visibleKey) void measureOffscale(sid, compKey, visibleKey.split("\n"));
  }, [sid, compKey, visibleKey, specOf, measureOffscale]);

  const editScale = useCallback((channel: string, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    setEditing((cur) =>
      cur?.channel === channel ? null : { channel, at: { x: r.right - 304, y: r.bottom + 4 } },
    );
  }, []);
  const closeScale = useCallback(() => setEditing(null), []);

  if (!sample || !sid) return <div className="chpanel" />;

  const defaults = axisDefaults(samples);
  const settings = (): MenuEntry[] => {
    const { setMode, setScope, clearSample } = useLabelStore.getState();
    const pick = (label: string, on: boolean, run: () => void): MenuEntry => ({
      label, icon: on ? "check" : undefined, run,
    });
    const n = Object.keys(own ?? {}).length;
    return [
      { heading: "軸や表に出す名前" },
      ...AXIS_LABEL_MODES.map((m) => pick(m.label, m.id === mode, () => setMode(m.id))),
      { heading: "ターゲット名を付ける先" },
      pick("すべてのサンプル", scope === "global", () => setScope("global")),
      pick("このサンプルだけ", scope === "sample", () => setScope("sample")),
      "sep",
      {
        label: "このサンプルだけの名前を消す",
        note: n ? String(n) : undefined,
        disabled: !n,
        run: () => clearSample(sid),
      },
      { label: "すべての軸を既定に戻す", run: () => resetAxes() },
    ];
  };

  // 検出器の列はいちばん長い名前に合わせ、残りをターゲット名に使う（画面の字は、図の字より少し広い）
  const longest = Math.max(3, ...visible.map((n) => textWidth(n, 20) / 20)) * 1.12;
  return (
    <div className="chpanel" style={{ "--ch-det": `calc(${longest.toFixed(2)} * var(--fs-sm))` } as CSSProperties}>
      <div className="ch-bar">
        <label className="ch-find">
          <Icon name="search" size={12} />
          <input
            type="text"
            value={q}
            placeholder="検索"
            aria-label="チャネルを検索"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setQ("");
            }}
          />
        </label>
        <Menu className="icon sm ghost" ariaLabel="名前と軸の設定" title="名前と軸の設定" align="right" items={settings}>
          <Icon name="tune" size={14} />
        </Menu>
      </div>
      <div className="ch-row ch-head">
        <span>検出器</span>
        <span>{scope === "sample" ? "ターゲット（このサンプル）" : "ターゲット"}</span>
        <span>軸</span>
        <span className="r" title="いまの軸の外にあるイベントの割合">
          軸外
        </span>
      </div>

      <datalist id={SUGGEST_LIST_ID}>
        {SUGGESTED_TARGETS.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>

      {shown.map((s) => (
        <section key={s.key}>
          <button
            type="button"
            className="ch-sec"
            aria-expanded={s.open}
            disabled={words.length > 0}
            onClick={() => setFolds((f) => ({ ...f, [s.key]: !s.open }))}
          >
            <Icon name={s.open ? "chevron-down" : "chevron-right"} size={11} />
            {s.title}
            <span className="n">{s.rows.length}</span>
          </button>
          {s.key === "derived" && s.open && <Runs />}
          {s.open &&
            s.rows.map((c) => {
              const spec = specOf(c.name, sid);
              return (
                <Row
                  key={c.name}
                  channel={c.name}
                  stain={c.stain && c.stain !== c.name ? c.stain : ""}
                  sampleId={sid}
                  scope={scope}
                  common={common[c.name] ?? ""}
                  own={own?.[c.name] ?? ""}
                  spec={spec}
                  changed={!isDefaultAxis(defaults, c.name, spec)}
                  editing={editing?.channel === c.name}
                  off={offscale[offscaleKey(sid, compKey, c.name, spec)]}
                  onScale={editScale}
                />
              );
            })}
        </section>
      ))}
      {words.length > 0 && !shown.length && <div className="ch-none">該当なし</div>}

      {editing && (
        <ScaleEditor
          key={editing.channel}
          channel={editing.channel}
          sampleId={sid}
          at={editing.at}
          onClose={closeScale}
          keep=".ch-scale"
        />
      )}
    </div>
  );
}

/** 済んだ計算。何をどう計算したかは、乗せると出る。 */
function Runs() {
  const records = useDerivedStore((s) => s.records);
  const labelOf = useLabelStore((s) => s.labelFor);
  const about = ({ created, params: p }: AnalysisRecord) => [
    `集団: ${p.gate ?? ROOT_LABEL}`,
    `チャネル: ${p.channels.map((c) => labelOf(c, null)).join("、")}`,
    `細胞: ${p.cells.toLocaleString()} 個（1サンプルあたり ${p.per_sample.toLocaleString()} 個まで）`,
    p.umap && `UMAP: 近傍 ${p.umap.neighbors}・最小距離 ${p.umap.min_dist}`,
    p.flowsom && `FlowSOM: ${p.flowsom.grid}×${p.flowsom.grid}・クラスタ ${p.flowsom.clusters}${p.flowsom.auto ? "（自動）" : ""}`,
    new Date(created).toLocaleString("ja-JP"),
  ].filter(Boolean).join("\n");
  return records.map((r) => (
    <div key={r.id} className="ch-run" title={about(r)}>
      <Icon name="info" size={12} />
      <span className="truncate">{r.params.gate ?? ROOT_LABEL}・{r.params.cells.toLocaleString()} 個</span>
      <button
        type="button" className="icon xs ghost" aria-label={`${analysisName(r)} を削除`} title="この計算を削除"
        onClick={() => void removeAnalysis(r)}
      >
        <Icon name="trash" size={12} />
      </button>
    </div>
  ));
}

interface RowProps {
  channel: string;
  /** FCS に書かれている名前（$PnS）。 */
  stain: string;
  sampleId: string;
  scope: LabelScope;
  common: string;
  own: string;
  spec: DisplaySpec;
  /** 既定の軸から変えてあるか。 */
  changed: boolean;
  editing: boolean;
  off: OffscaleInfo | undefined;
  onScale: (channel: string, el: HTMLElement) => void;
}

const percent = (n: number, of: number) => (of ? (100 * n) / of : 0);
const shownPercent = (p: number) => (p < 9.95 ? p.toFixed(1) : p.toFixed(0));

const Row = memo(function Row(p: RowProps) {
  const [draft, setDraft] = useState<string | null>(null);
  /** Esc で欄を出たときは、書いた分を捨てる。 */
  const drop = useRef(false);
  const value = p.scope === "sample" ? p.own : p.common;
  // 「すべてのサンプル」を編集中に、このサンプルだけの名前が勝っている
  const hidden = p.scope === "global" && p.own;

  const commit = () => {
    if (draft !== null && !drop.current) {
      useLabelStore.getState().setTarget(p.channel, draft, p.scope, p.sampleId);
    }
    drop.current = false;
    setDraft(null);
  };

  // 長い名前は途中を略す（"-A" と "-H" のような、違いの出る末尾は残す）
  const cut = p.channel.length - (/(-[A-Z]|\([^()]{1,6}\))$/.exec(p.channel)?.[0].length ?? 0);

  const below = p.off ? percent(p.off.below, p.off.n) : 0;
  const above = p.off ? percent(p.off.above, p.off.n) : 0;
  const out = below + above;
  const axis = (a: AxisKey) => (
    <button
      type="button"
      className="ch-to"
      tabIndex={-1}
      title={`${a.toUpperCase()} 軸に出す`}
      onClick={() => showChannel(a, p.channel)}
    >
      {a.toUpperCase()}
    </button>
  );

  return (
    <div className="ch-row">
      <span className="ch-det" title={p.channel}>
        <span className="truncate">{p.channel.slice(0, cut)}</span>
        {p.channel.slice(cut)}
      </span>
      <input
        type="text"
        className={hidden ? "hid" : undefined}
        list={SUGGEST_LIST_ID}
        value={draft ?? value}
        placeholder={(p.scope === "sample" && p.common) || p.stain}
        aria-label={`${p.channel} のターゲット名`}
        title={hidden ? `このサンプルでは「${p.own}」` : value || p.common || p.stain || undefined}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") drop.current = true;
          if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
        }}
      />
      <button
        type="button"
        className={`ch-scale${p.changed ? " changed" : ""}`}
        aria-expanded={p.editing}
        title={`${SCALE_LABEL[p.spec.type] ?? p.spec.type}（上限 ${p.spec.T.toLocaleString()}）`}
        onClick={(e) => p.onScale(p.channel, e.currentTarget)}
      >
        {SCALE_LABEL_SHORT[p.spec.type] ?? p.spec.type}
      </button>
      <span className="ch-end">
        {out >= OFF_SHOWN && p.off && (
          <span
            className={`ch-off${above >= OFF_SHOWN ? " over" : ""}`}
            title={`${p.off.n.toLocaleString()} 件のうち、下に ${p.off.below.toLocaleString()} 件・上に ${p.off.above.toLocaleString()} 件`}
          >
            {shownPercent(out)}%
          </span>
        )}
        <span className="ch-tos">
          {axis("x")}
          {axis("y")}
        </span>
      </span>
    </div>
  );
});
