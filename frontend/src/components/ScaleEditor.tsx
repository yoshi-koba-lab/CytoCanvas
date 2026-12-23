/**
 * 軸の変換（種類・上限・桁数・0 付近の幅）を、値の分布を見ながら変える小窓。
 * 軸の隣の種類のセレクトの「詳細…」と、チャネル一覧の種類の札から開く。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import api from "../api/client.ts";
import type { DisplaySpec } from "../api/types.ts";
import { axesDiffer, axisDefaults, isDefaultAxis, isTimeChannel, specKey } from "../lib/channels.ts";
import { LatestRequest } from "../lib/latest.ts";
import { ticksForDisplayRange } from "../render/axis.ts";
import type { AxisSpec } from "../render/axis.ts";
import { resetAxes, setAxisSpec, setAxisType } from "../store/axes.ts";
import { useCompStore } from "../store/comp.ts";
import { useSpecOf } from "../store/display.ts";
import { fallbackDisplayRange, formatDataValue } from "../lib/ranges.ts";
import { SCALE_LABEL_SHORT, SCALE_TYPES } from "../lib/scales.ts";
import { useChannelLabeler } from "../store/labels.ts";
import { useSessionStore } from "../store/session.ts";
import { usePopover } from "./usePopover.ts";

const W = 288;
const H = 78;
const TICKS_H = 15;
const BINS = 144;
/** つまみを動かしている間、軸へ反映するまで待つ時間（全部のプロットが描き直るため）。 */
const SETTLE_MS = 140;

type Key = "T" | "M" | "W" | "A" | "cofactor";

interface Field {
  key: Key;
  label: string;
  title: string;
  value: number;
  min: number;
  max: number;
  /** つまみの刻み。0 ならつまみを出さない（桁の広い値）。 */
  step: number;
}

function fieldsOf(spec: DisplaySpec): Field[] {
  const top: Field = {
    key: "T", label: "上限", title: "軸の上端の値（T）", value: spec.T, min: 1e-6, max: 1e15, step: 0,
  };
  if (spec.type === "log") {
    return [top, { key: "M", label: "桁数", title: "上限から何桁下まで描くか（M）", value: spec.M, min: 1, max: 9, step: 0.5 }];
  }
  if (spec.type === "asinh") {
    return [
      top,
      { key: "cofactor", label: "0 付近の幅", title: "この値より小さいところが線形になる（cofactor）", value: spec.cofactor, min: 1e-3, max: spec.T, step: 0 },
    ];
  }
  if (spec.type === "logicle" || spec.type === "hyperlog") {
    const { M, A, W: w } = spec;
    return [
      top,
      { key: "W", label: "0 付近の幅", title: "線形にする桁数（W）", value: w, min: 0, max: M / 2, step: 0.05 },
      { key: "A", label: "負の桁数", title: "負の側に足す桁数（A）", value: A, min: 0, max: Math.max(0, M - 2 * w), step: 0.1 },
      { key: "M", label: "正の桁数", title: "全体の桁数（M）", value: M, min: 2, max: 9, step: 0.5 },
    ];
  }
  return [top];
}

/** 値を変えた変換。logicle は W・A に M で決まる限度があるので、超えた分は縮める。 */
function withField(spec: DisplaySpec, key: Key, value: number): DisplaySpec {
  const next = { ...spec, [key]: value } as DisplaySpec;
  if (next.type === "logicle" || next.type === "hyperlog") {
    next.W = Math.min(next.W, next.M / 2);
    next.A = Math.min(next.A, Math.max(0, next.M - 2 * next.W));
  }
  return next;
}

/** 数字の欄。Enter か、欄を出たときに決まる。数でなければ元に戻る。 */
function NumberBox({ f, onSet }: { f: Field; onSet: (v: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  const commit = () => {
    if (text === null) return;
    const v = Number(text);
    setText(null);
    if (text.trim() && Number.isFinite(v)) onSet(Math.min(f.max, Math.max(f.min, v)));
  };
  return (
    <input
      type="text"
      inputMode="decimal"
      aria-label={f.label}
      value={text ?? (f.step ? String(Number(f.value.toFixed(3))) : formatDataValue(f.value))}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape" && text !== null) {
          e.stopPropagation();
          setText(null);
        }
      }}
    />
  );
}

export interface ScaleEditorProps {
  channel: string;
  sampleId: string;
  /** 分布を描く集団。省くと全イベント。 */
  gateId?: string | null;
  at: { x: number; y: number };
  onClose: () => void;
  /** 押しても閉じない要素（開いたボタン）。 */
  keep?: string;
}

export default function ScaleEditor({ channel, sampleId, gateId = null, at, onClose, keep }: ScaleEditorProps) {
  const { ref, pos } = usePopover(at, onClose, keep);
  const samples = useSessionStore((s) => s.samples);
  const compKey = useCompStore((s) => s.compKey);
  const labelOf = useChannelLabeler(sampleId);
  const saved = useSpecOf()(channel, sampleId);
  /** つまみを動かしている間の値。落ち着いたら軸へ渡す。 */
  const [draft, setDraft] = useState<DisplaySpec | null>(null);
  const spec = draft ?? saved;
  const key = specKey(spec);

  const pending = useRef<{ timer: number; run: () => void } | null>(null);
  const put = (next: DisplaySpec) => {
    if (pending.current) window.clearTimeout(pending.current.timer);
    setDraft(next);
    const run = () => {
      pending.current = null;
      setAxisSpec(channel, next, sampleId);
      setDraft(null);
    };
    pending.current = { timer: window.setTimeout(run, SETTLE_MS), run };
  };
  // 閉じる直前に動かした分も反映する
  useEffect(
    () => () => {
      if (!pending.current) return;
      window.clearTimeout(pending.current.timer);
      pending.current.run();
    },
    [],
  );

  const [hist, setHist] = useState<{ counts: number[]; range: [number, number]; spec: DisplaySpec } | null>(null);
  const latest = useRef(new LatestRequest());
  useEffect(() => () => latest.current.dispose(), []);
  useEffect(() => {
    const run = latest.current.run();
    api.plot
      .histogram(
        {
          sample_id: sampleId,
          channel,
          display: spec,
          range: isTimeChannel(channel) ? null : fallbackDisplayRange(spec),
          range_space: "display",
          gate_id: gateId,
          bins: BINS,
          comp_key: compKey,
        },
        { signal: run.signal },
      )
      .then((r) => run.commit(() => setHist({ counts: r.counts, range: r.range, spec })))
      .catch(() => {
        /* 分布が描けなくても、軸は変えられる */
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, channel, sampleId, gateId, compKey]);

  const curve = useMemo(() => {
    if (!hist?.counts.length) return null;
    const c = hist.counts;
    // 軸の外のイベントは1つのビンに積み上がる（下と上の2か所）。高さは3番目に高いビンで決める
    const top = Math.max(1, [...c].sort((a, b) => b - a)[2] ?? 0);
    const x = (i: number) => ((i / c.length) * W).toFixed(1);
    const y = (v: number) => (H - (Math.min(v, top) / top) * (H - 4)).toFixed(1);
    const line = c.map((v, i) => `L${x(i)} ${y(v)}L${x(i + 1)} ${y(v)}`).join("");
    const [lo, hi] = hist.range;
    const ticks = ticksForDisplayRange(hist.spec as AxisSpec, lo, hi, W)
      .map((t) => ({ label: t.label, x: ((t.pos - lo) / (hi - lo)) * W }))
      .filter((t) => t.x >= 0 && t.x <= W);
    return { d: `M0 ${H}${line}L${W} ${H}Z`, ticks };
  }, [hist]);

  const d = axisDefaults(samples);
  const only = axesDiffer(d, channel) ? d.of[sampleId] : null;

  return createPortal(
    <div
      className="menu scale-ed"
      ref={ref}
      role="dialog"
      aria-label={`${labelOf(channel)} の軸`}
      style={pos}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="scale-ed-head">
        <span className="truncate">{labelOf(channel)}</span>
        {only && <span className="note truncate">{only} のサンプル</span>}
      </div>
      <svg className="scale-ed-plot" width={W} height={H + TICKS_H} aria-hidden="true">
        {curve && <path d={curve.d} />}
        <line x1={0} x2={W} y1={H + 0.5} y2={H + 0.5} />
        {curve?.ticks.map((t) => (
          <g key={t.label + t.x} transform={`translate(${t.x.toFixed(1)} ${H})`}>
            <line y2={3} />
            <text y={13} textAnchor={t.x < 10 ? "start" : t.x > W - 10 ? "end" : "middle"}>
              {t.label}
            </text>
          </g>
        ))}
      </svg>
      <div className="btn-group" role="group" aria-label="軸の種類">
        {SCALE_TYPES.map((t) => (
          <button
            key={t}
            type="button"
            className="sm"
            autoFocus={t === spec.type}
            aria-pressed={t === spec.type}
            onClick={() => {
              if (pending.current) window.clearTimeout(pending.current.timer);
              pending.current = null;
              setDraft(null);
              void setAxisType(channel, t, sampleId, compKey);
            }}
          >
            {SCALE_LABEL_SHORT[t]}
          </button>
        ))}
      </div>
      {fieldsOf(spec).map((f) => (
        <label key={f.key} className="scale-ed-row" title={f.title}>
          <span>{f.label}</span>
          {f.step ? (
            <input
              type="range"
              min={f.min}
              max={f.max}
              step={f.step}
              value={f.value}
              onChange={(e) => put(withField(spec, f.key, Number(e.target.value)))}
            />
          ) : (
            <i />
          )}
          <NumberBox f={f} onSet={(v) => put(withField(spec, f.key, v))} />
        </label>
      ))}
      <div className="scale-ed-foot">
        <button
          type="button"
          className="sm ghost"
          disabled={isDefaultAxis(d, channel, spec)}
          onClick={() => {
            if (pending.current) window.clearTimeout(pending.current.timer);
            pending.current = null;
            setDraft(null);
            resetAxes([channel], sampleId);
          }}
        >
          既定に戻す
        </button>
      </div>
    </div>,
    document.body,
  );
}
