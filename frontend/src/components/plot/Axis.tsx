/**
 * 1本の軸の操作：最大値のバー、チャネルの名前、最小・最大、軸の種類、固定。
 *
 * 名前はいつも軸の中央。ほかの操作は、触れたとき（選択中のプロットではいつも）その両脇に出る。
 * 並びは縦も横も同じで、縦軸は行ごと 90° 回す。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChannelMeta } from "../../api/types.ts";
import { textWidth } from "../../layout/painter.ts";
import { fitAxis, setAxisType } from "../../store/axes.ts";
import { useCompStore } from "../../store/comp.ts";
import { displayRangeToData, editedDataRange, formatDataValue } from "../../lib/ranges.ts";
import { SCALE_LABEL, SCALE_LABEL_SHORT, SCALE_TYPES } from "../../lib/scales.ts";
import type { AxisKey } from "../../store/display.ts";
import type { RangeEdit, RangeMode } from "../../lib/ranges.ts";
import type { AxisSetup } from "../../store/plotRequest.ts";
import { useUIStore } from "../../store/ui.ts";
import ChannelPicker from "../ChannelPicker.tsx";
import { PopMenu } from "../Menu.tsx";
import ScaleEditor from "../ScaleEditor.tsx";
import AxisBar from "./AxisBar.tsx";
import type { Frame } from "./frame.ts";
import { shortNumber } from "./frame.ts";

export interface AxisChange {
  channel?: string;
  mode?: RangeMode;
  /** null は全範囲。 */
  range?: [number, number] | null;
}

export interface AxisProps {
  axis: AxisKey;
  /** ヒストグラムの縦軸（件数）では null。 */
  setup: AxisSetup | null;
  /** 値の軸でないとき（ヒストグラムの縦軸）の名前。 */
  name?: string;
  /** 描く面の一辺。 */
  side: number;
  frame: Frame;
  /** いま見えている範囲。 */
  shown: [number, number];
  live: [number, number] | null;
  sampleId: string | null;
  gateId: string | null;
  channels: readonly ChannelMeta[];
  labelOf: (name: string | null) => string;
  onLive: (range: [number, number] | null) => void;
  onChange: (change: AxisChange) => void;
}

type Open = { what: "channel" | "scale" | "detail"; x: number; y: number };

export default function Axis(p: AxisProps) {
  const { axis, setup, side, frame, sampleId } = p;
  const upright = axis === "y";
  const [open, setOpen] = useState<Open | null>(null);
  const close = useRef(() => setOpen(null)).current;
  const compKey = useCompStore((s) => s.compKey);
  const what = upright ? "縦軸" : "横軸";

  const channel = setup?.channel ?? null;
  const name = setup ? p.labelOf(channel) || "チャネルを選ぶ" : p.name;
  const editable = !!setup && !!channel;
  const under = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return upright ? { x: r.right + 4, y: r.top } : { x: r.left, y: r.bottom + 4 };
  };
  const toggle = (kind: Open["what"], at: { x: number; y: number }) =>
    setOpen((o) => (o?.what === kind ? null : { what: kind, ...at }));

  const length = side + 12;
  const middle = frame.rowEdge + frame.row / 2;
  // 両脇の幅は styles/plot.css の --ends。名前が読めなくなるなら、種類と固定、次に数を引っ込める
  const rem = (frame.row * 16) / 18;
  const readable = Math.min(textWidth(name ?? "", 0.75 * rem) + 0.75 * rem, 4.5 * rem);
  const wide = readable + 11.5 * rem <= length;
  const tight = readable + 7 * rem > length;
  const row: React.CSSProperties = {
    width: length,
    height: frame.row,
    left: upright ? middle - length / 2 : -6,
    ...(upright ? { top: (side - frame.row) / 2 } : { bottom: frame.rowEdge }),
  };

  return (
    <div
      className={`axis ${axis}${p.live || open ? " open" : ""}`}
      onContextMenu={(e) => {
        e.preventDefault();
        if (editable && sampleId) setOpen({ what: "scale", x: e.clientX, y: e.clientY });
      }}
    >
      {editable && (
        <div
          className="axis-bar-slot"
          style={upright
            ? { right: frame.barY, width: frame.bar, top: 0, bottom: 0 }
            : { top: frame.barX, height: frame.bar, left: 0, right: 0 }}
        >
          <AxisBar
            axis={axis}
            spec={setup.spec}
            range={p.shown}
            live={p.live}
            length={side}
            knob={Math.round(frame.bar * 1.8)}
            label={`${what}の最大値`}
            onLive={p.onLive}
            onChange={(range) => p.onChange({ range })}
          />
        </div>
      )}

      <div className={`axis-row${wide ? "" : " slim"}${tight ? " tight" : ""}`} style={row}>
        {editable && (
          <AxisEnds
            key={channel}
            setup={setup}
            shown={p.shown}
            live={p.live}
            wide={wide}
            what={what}
            onChange={p.onChange}
            onType={(e) => toggle("scale", under(e))}
          />
        )}
        <button
          type="button"
          className={setup && !channel ? "axis-name none" : "axis-name"}
          data-chan-pick={axis}
          disabled={!setup || !p.channels.length}
          title={setup ? name : undefined}
          onClick={(e) => toggle("channel", { x: e.clientX, y: e.clientY })}
        >
          {name}
        </button>
      </div>

      {open?.what === "channel" && (
        <ChannelPicker
          title={`${what}のチャネル`}
          at={open}
          channels={p.channels}
          current={channel}
          labelOf={p.labelOf}
          onPick={(ch) => {
            close();
            if (ch !== channel) p.onChange({ channel: ch });
          }}
          onClose={close}
        />
      )}
      {open?.what === "scale" && editable && sampleId && (
        <PopMenu
          at={open}
          ariaLabel={`${what}の種類`}
          keep=".axis-type"
          onClose={close}
          items={[
            ...SCALE_TYPES.map((t) => ({
              label: SCALE_LABEL[t] ?? t,
              icon: t === setup.spec.type ? ("check" as const) : undefined,
              run: () => void setAxisType(channel, t, sampleId, compKey),
            })),
            "sep",
            {
              label: "全範囲",
              run: () => {
                p.onChange({ range: null });
                void fitAxis(channel, sampleId, p.gateId, compKey);
              },
            },
            { label: "詳細…", run: () => setOpen({ ...open, what: "detail" }) },
          ]}
        />
      )}
      {open?.what === "detail" && editable && sampleId && (
        <ScaleEditor channel={channel} sampleId={sampleId} gateId={p.gateId} at={open} onClose={close} />
      )}
    </div>
  );
}

interface EndsProps {
  setup: AxisSetup;
  shown: [number, number];
  live: [number, number] | null;
  wide: boolean;
  what: string;
  onChange: (change: AxisChange) => void;
  onType: (e: React.MouseEvent) => void;
}

/** 名前の両脇。左（下）が軸の種類と最小、右（上）が最大と固定。 */
function AxisEnds({ setup, shown, live, wide, what, onChange, onType }: EndsProps) {
  const { spec, mode } = setup;
  const data = displayRangeToData(spec, live ?? shown);
  const [draft, setDraft] = useState<RangeEdit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [focus, setFocus] = useState<"min" | "max" | null>(null);
  const box = useRef<HTMLInputElement | null>(null);

  // 書きかけは、軸のほうが変わったら捨てる
  const key = JSON.stringify([spec, mode, shown]);
  useEffect(() => {
    setDraft(null);
    setError(null);
  }, [key]);
  // 入ったら、詰めていない値に替わる。その全体を選んでおく
  useLayoutEffect(() => {
    if (focus) box.current?.select();
  }, [focus]);

  const commit = (tell: boolean) => {
    if (!draft) return;
    const r = editedDataRange(spec, shown, draft);
    if (!r.ok || !r.range) {
      const why = r.reason ?? "読めない値です。";
      setError(why);
      if (tell) useUIStore.getState().push("warning", why);
      return;
    }
    setDraft(null);
    setError(null);
    onChange({ range: r.range });
  };
  const field = (which: "min" | "max") => {
    const v = data[which === "min" ? 0 : 1];
    const exact = formatDataValue(v);
    return (
      <input
        ref={focus === which ? box : undefined}
        type="text"
        inputMode="decimal"
        className={error ? "axis-num bad" : "axis-num"}
        aria-label={`${what}の${which === "min" ? "最小" : "最大"}`}
        title={error ?? exact}
        value={draft?.[which] ?? (focus === which ? exact : shortNumber(v, exact))}
        onMouseDown={(e) => {
          if (focus === which) return;
          e.preventDefault();
          e.currentTarget.focus();
        }}
        onFocus={() => setFocus(which)}
        onBlur={() => {
          setFocus(null);
          commit(false);
        }}
        onChange={(e) => {
          setError(null);
          setDraft({ ...draft, [which]: e.target.value });
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") commit(true);
          if (e.key !== "Escape") return;
          e.stopPropagation();
          setDraft(null);
          setError(null);
        }}
      />
    );
  };

  return (
    <>
      <span className="axis-end">
        {wide && (
          <button type="button" className="axis-type" title="軸の種類" onClick={onType}>
            {SCALE_LABEL_SHORT[spec.type] ?? spec.type}
          </button>
        )}
        {field("min")}
      </span>
      <span className="axis-end high">
        {field("max")}
        {wide && (
          <button
            type="button"
            className="axis-fix"
            aria-pressed={mode === "fixed"}
            title={mode === "fixed" ? "範囲を固定しています" : "データに合わせて動きます"}
            onClick={() => onChange({ mode: mode === "fixed" ? "auto" : "fixed" })}
          >
            固
          </button>
        )}
      </span>
    </>
  );
}
