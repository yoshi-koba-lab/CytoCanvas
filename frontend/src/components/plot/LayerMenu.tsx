/** 図に重ねるもの（ほかのサンプル・ほかの集団）と、点の色、当てはめ、ヒートマップのチャネルを選ぶ小窓。 */
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { findLayer, paintLayer } from "../../lib/extras.ts";
import type { HistScale, Layer, PlotExtras } from "../../lib/extras.ts";
import { FITS, FIT_KINDS } from "../../lib/fit.ts";
import { GATE_COLORS, ROOT_LABEL, gateColorOf, gateRows } from "../../lib/gates.ts";
import type { ChannelMeta } from "../../api/types.ts";
import { hasPlane } from "../../store/display.ts";
import type { PlotMode } from "../../store/display.ts";
import { dnaAxis, fitToTable } from "../../store/fit.ts";
import { gateApplies } from "../../store/gates.ts";
import { useGateMaps, useGatesFor } from "../../store/gateScope.ts";
import { useChannelLabeler } from "../../store/labels.ts";
import { toggleLayer } from "../../store/layers.ts";
import type { Tile } from "../../layout/tiles.ts";
import { tileProblem } from "../../store/plotRequest.ts";
import { samplesInOrder } from "../../store/sampleGroups.ts";
import { displayName, useSessionStore } from "../../store/session.ts";
import AnchorSelect from "../AnchorSelect.tsx";
import Icon from "../Icon.tsx";
import { useMenuKeys } from "../Menu.tsx";
import { usePopover } from "../usePopover.ts";

export interface LayerMenuProps {
  at: { x: number; y: number };
  /** 重ねる先の図。 */
  tile: Tile;
  /** その図が描いているサンプル。 */
  sampleId: string | null;
  /** ヒートマップの、いまの列。 */
  columns: readonly string[];
  onChange: (extras: PlotExtras) => void;
  onClose: () => void;
}

/** これより多ければ、名前で絞り込めるようにする。 */
const MANY = 10;

const SCALES: { id: HistScale; label: string }[] = [
  { id: "max", label: "山の高さ" },
  { id: "area", label: "割合" },
  { id: "count", label: "細胞数" },
];

type Which = Omit<Layer, "color">;

/** この小窓を出すボタンの名前。 */
export const layersLabel = (mode: PlotMode): string => (mode === "heat" ? "チャネルを選ぶ" : "重ねる");

export default function LayerMenu(p: LayerMenuProps) {
  const { tile, sampleId, onChange } = p;
  const { gateId, mode, extras } = tile;
  const samples = useSessionStore((s) => s.samples);
  const gates = useGatesFor(sampleId);
  const gatesOf = useGateMaps();
  const labelOf = useChannelLabeler(sampleId);
  const { ref, pos } = usePopover(p.at, p.onClose, "[data-layer-pick]");
  useMenuKeys(ref, true, p.onClose);
  const [find, setFind] = useState("");
  const [painting, setPainting] = useState<string | null>(null);

  const { pool } = extras;
  const others = useMemo(
    () => samplesInOrder().filter((s) => pool || s.sample_id !== sampleId),
    // samplesInOrder は、いまの一覧とグループから作る
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [samples, sampleId, pool],
  );
  const word = find.trim().toLowerCase();
  const populations = gateRows(gates.filter((g) => gateApplies(g, sampleId)));
  const sample = samples.find((s) => s.sample_id === sampleId);

  const row = (which: Which, name: string, depth: number, own: string | null, problem: string | null = null) => {
    const key = JSON.stringify(which);
    const layer = findLayer(extras, which);
    const color = layer?.color ?? own;
    return (
      <div key={key} className="layer-row" style={{ paddingLeft: `${depth * 0.75}rem` }}>
        <label className={problem ? "menu-item look-check off" : "menu-item look-check"} title={problem ?? undefined}>
          <input
            type="checkbox" checked={!!layer} disabled={!!problem && !layer}
            onChange={() => onChange(toggleLayer(extras, which))}
          />
          <span className="menu-label truncate">{name}</span>
        </label>
        {layer && (
          <button
            type="button" className="layer-color" style={{ background: color ?? undefined }}
            aria-label={`${name} の色`} aria-expanded={painting === key}
            onClick={() => setPainting((v) => (v === key ? null : key))}
          />
        )}
        {layer && painting === key && (
          <div className="gate-menu-colors">
            {GATE_COLORS.map((c) => (
              <button
                key={c} type="button" style={{ background: c }} aria-pressed={c === color} aria-label={`色 ${c}`}
                onClick={() => {
                  onChange(paintLayer(extras, which, c));
                  setPainting(null);
                }}
              />
            ))}
          </div>
        )}
      </div>
    );
  };

  const plane = hasPlane(mode);
  const listed = others.filter((s) => displayName(s).toLowerCase().includes(word));
  return createPortal(
    <div ref={ref} className="menu pop layers" role="dialog" aria-label={layersLabel(mode)} style={pos}>
      {samples.length > 1 && (
        <label className="menu-item look-check">
          <input type="checkbox" checked={pool} onChange={(e) => onChange({ ...extras, pool: e.target.checked })} />
          <span className="menu-label">すべてのサンプルをまとめる</span>
        </label>
      )}
      {mode === "heat" && sample && (
        <Columns
          channels={sample.channels} chosen={p.columns} each={extras.columnScale} labelOf={labelOf}
          onChange={(columns) => onChange({ ...extras, columns })}
          onEach={(columnScale) => onChange({ ...extras, columnScale })}
        />
      )}
      {plane && others.length > 0 && (
        <>
          <div className="menu-head">サンプルを重ねる</div>
          {others.length > MANY && (
            <input
              type="search" value={find} placeholder="名前で絞り込む" aria-label="サンプルを絞り込む"
              onChange={(e) => setFind(e.target.value)}
            />
          )}
          <div className="layer-list">
            {listed.map((s) => row(
              { sampleId: s.sample_id }, displayName(s), 0, null, tileProblem(tile, s, gatesOf(s.sample_id))))}
          </div>
        </>
      )}
      {plane && populations.length > 0 && (
        <>
          <div className="menu-head">集団を重ねる</div>
          <div className="layer-list">
            {gateId && row({ sampleId: null, gateId: null }, ROOT_LABEL, 0, GATE_COLORS[1]!)}
            {populations.filter(({ gate }) => gate.id !== gateId).map(({ gate, depth }) =>
              row({ sampleId: null, gateId: gate.id }, gate.name, depth, gateColorOf(gate, gates)))}
          </div>
        </>
      )}
      {mode === "hist" && (
        <>
          <div className="menu-sep" />
          <div className="look-row">
            そろえる
            <span className="btn-group">
              {SCALES.map((s) => (
                <button
                  key={s.id} type="button" className="sm" aria-pressed={extras.histScale === s.id}
                  onClick={() => onChange({ ...extras, histScale: s.id })}
                >
                  {s.label}
                </button>
              ))}
            </span>
          </div>
          <label className="menu-item look-check">
            <input
              type="checkbox" checked={extras.histStack}
              onChange={(e) => onChange({ ...extras, histStack: e.target.checked })}
            />
            <span className="menu-label">段に分ける</span>
          </label>
          <div className="menu-sep" />
          <label className="look-row">
            当てはめ
            <select
              value={extras.fit?.kind ?? ""}
              onChange={(e) => {
                const kind = FIT_KINDS.find((k) => k === e.target.value);
                if (kind === "cycle") dnaAxis(tile.xChannel, sampleId);
                onChange({ ...extras, fit: kind ? { kind, at: null, like: null } : null });
              }}
            >
              <option value="">なし</option>
              {FIT_KINDS.map((k) => <option key={k} value={k}>{FITS[k].label}</option>)}
            </select>
          </label>
          {extras.fit && (
            <>
              <label className="look-row">
                {FITS[extras.fit.kind].anchor}
                <AnchorSelect
                  kind={extras.fit.kind} anchor={extras.fit}
                  onChange={(anchor) => onChange({ ...extras, fit: { ...extras.fit!, ...anchor } })}
                />
              </label>
              <button
                type="button" className="menu-item"
                onClick={() => {
                  p.onClose();
                  fitToTable(tile);
                }}
              >
                <Icon name="stats" size={14} />
                <span className="menu-label">統計の表に加える</span>
              </button>
            </>
          )}
        </>
      )}
      {(mode === "density" || mode === "dot") && sample && (
        <>
          <div className="menu-sep" />
          <label className="look-row">
            点の色
            <select value={extras.zChannel ?? ""} onChange={(e) => onChange({ ...extras, zChannel: e.target.value || null })}>
              <option value="">{mode === "density" ? "密度" : "1色"}</option>
              {sample.channels.map((c) => <option key={c.name} value={c.name}>{labelOf(c.name)}</option>)}
            </select>
          </label>
        </>
      )}
    </div>,
    document.body,
  );
}

/** ヒートマップの列にするチャネル。 */
function Columns({ channels, chosen, each, labelOf, onChange, onEach }: {
  channels: readonly ChannelMeta[];
  chosen: readonly string[];
  each: boolean;
  labelOf: (channel: string) => string;
  onChange: (columns: string[]) => void;
  onEach: (each: boolean) => void;
}) {
  const [find, setFind] = useState("");
  const on = new Set(chosen);
  // 高さや幅などの細かいチャネルは、使っているときだけ並べる
  const all = channels.filter((c) => on.has(c.name) || (c.main !== false && !c.is_time && c.role !== "derived"));
  const put = (names: ReadonlySet<string>) => onChange(all.filter((c) => names.has(c.name)).map((c) => c.name));
  const word = find.trim().toLowerCase();
  return (
    <>
      <div className="menu-sep" />
      <label className="menu-item look-check">
        <input type="checkbox" checked={each} onChange={(e) => onEach(e.target.checked)} />
        <span className="menu-label">列ごとに色を広げる</span>
      </label>
      <div className="menu-head">
        チャネル
        <button type="button" className="sm ghost" onClick={() => put(new Set(on.size ? [] : all.map((c) => c.name)))}>
          {on.size ? "すべて外す" : "すべて選ぶ"}
        </button>
      </div>
      {all.length > 2 * MANY && (
        <input
          type="search" value={find} placeholder="名前で絞り込む" aria-label="チャネルを絞り込む"
          onChange={(e) => setFind(e.target.value)}
        />
      )}
      <div className="layer-list tall">
        {all.filter((c) => labelOf(c.name).toLowerCase().includes(word)).map((c) => (
          <label key={c.name} className="menu-item look-check">
            <input
              type="checkbox" checked={on.has(c.name)}
              onChange={() => {
                if (!on.delete(c.name)) on.add(c.name);
                put(on);
              }}
            />
            <span className="menu-label truncate">{labelOf(c.name)}</span>
          </label>
        ))}
      </div>
    </>
  );
}
