/** 細胞1個の画像の詳細：拡大・チャネルごと・特徴量の値。 */
import { useEffect, useMemo, useState } from "react";
import api from "../../api/client.ts";
import type { ImageChannelDisplay, ImagesStatus } from "../../api/types.ts";
import type { CellPlanes } from "../../render/cellImage.ts";
import { plotAxesOf } from "../../lib/channels.ts";
import { isAbort } from "../../lib/latest.ts";
import { useCompStore } from "../../store/comp.ts";
import { cellCache } from "../../store/images.ts";
import { useChannelLabeler } from "../../store/labels.ts";
import { clearPicked, gatePicked } from "../../store/picked.ts";
import { useSessionStore } from "../../store/session.ts";
import { useUIStore } from "../../store/ui.ts";
import CellImageView from "./CellImageView.tsx";
import Icon from "../Icon.tsx";

/** 特徴量の値の表示（0〜1 の比も 10^5 の強度も読める桁で）。 */
export function fmtValue(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1000) return Math.round(v).toLocaleString();
  if (a === 0) return "0";
  return v.toPrecision(3);
}

/** 選んだ細胞: 大きい合成・チャネルごと・特徴量の値。 */
export function CellDetail({
  sampleId,
  event,
  count,
  status,
  displays,
  features,
}: {
  sampleId: string;
  event: number;
  /** 選んでいる細胞の数。 */
  count: number;
  status: ImagesStatus;
  displays: ImageChannelDisplay[];
  features: string[];
}) {
  const compKey = useCompStore((s) => s.compKey);
  const labelOf = useChannelLabeler(sampleId);
  const pushError = useUIStore((s) => s.pushError);
  const [cell, setCell] = useState<CellPlanes | null>(null);
  const [values, setValues] = useState<Record<string, number | null>>({});
  const sample = useSessionStore((s) => s.samples.find((x) => x.sample_id === sampleId) ?? null);
  const shown = useMemo(() => {
    const base = plotAxesOf(sample).filter((c): c is string => !!c);
    return [...new Set([...base, ...features])].slice(0, 24);
  }, [features, sample]);

  useEffect(() => {
    let alive = true;
    cellCache
      .get(sampleId, status.path ?? "", [event])
      .then((m) => {
        if (alive) setCell(m.get(event) ?? null);
      })
      .catch((e: unknown) => {
        if (alive && !isAbort(e)) pushError(e, "細胞画像の読み込み");
      });
    return () => {
      alive = false;
    };
  }, [sampleId, status.path, event, pushError]);

  useEffect(() => {
    const ctrl = new AbortController();
    const want = shown.filter((c) => c);
    api.images
      .pixels(
        { sample_id: sampleId, events: [event], slots: [], comp_key: compKey, value_channels: want },
        { signal: ctrl.signal },
      )
      .then((res) => {
        const out: Record<string, number | null> = {};
        for (const c of want) out[c] = res.values[c]?.[0] ?? null;
        setValues(out);
      })
      .catch(() => setValues({}));
    return () => ctrl.abort();
  }, [sampleId, event, compKey, shown]);

  return (
    <div className="imgs-detail">
      <div className="imgs-detail-head">
        <span className="eyebrow">イベント</span>
        <span className="mono">{event}</span>
        <span className="spacer" />
        <button type="button" className="sm" onClick={() => void gatePicked()}>
          {count.toLocaleString()} 個を集団にする
        </button>
        <button type="button" className="icon ghost sm" aria-label="選ぶのをやめる" onClick={clearPicked}>
          <Icon name="close" size={12} />
        </button>
      </div>
      {cell ? (
        <>
          <CellImageView cell={cell} displays={displays} scale={status.scale} view="composite" height={150} />
          <div className="imgs-detail-ch">
            {displays.map((d) => (
              <figure key={d.slot} className={d.enabled ? "" : "off"}>
                <CellImageView cell={cell} displays={displays} scale={status.scale} view={d.slot} height={60} />
                <figcaption title={d.name}>{d.name.replace(/\s*\(?\bimaging\b\)?\s*/i, " ").trim() || d.name}</figcaption>
              </figure>
            ))}
          </div>
        </>
      ) : (
        <div className="placeholder">
          <span className="spinner" aria-hidden="true" />
        </div>
      )}
      <table className="imgs-values">
        <tbody>
          {shown
            .filter((c) => c in values)
            .map((c) => (
              <tr key={c}>
                <th title={c}>{labelOf(c)}</th>
                <td className="mono">{fmtValue(values[c])}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}
