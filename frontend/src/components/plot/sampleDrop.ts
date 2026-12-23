/** サンプルの一覧から図へ運ぶと、重ねて描く。 */
import { useState } from "react";
import { findLayer } from "../../lib/extras.ts";
import type { PlotExtras } from "../../lib/extras.ts";
import { toggleLayer } from "../../store/layers.ts";

/** 運んでいるサンプルの id（JSON の配列）。 */
export const SAMPLES_TYPE = "application/x-cytocanvas-samples";

export function useSampleDrop(
  sampleId: string | null, extras: PlotExtras, onChange: (extras: PlotExtras) => void, able: boolean,
) {
  const [over, setOver] = useState(false);
  const carries = (e: React.DragEvent) => able && e.dataTransfer.types.includes(SAMPLES_TYPE);
  return {
    over,
    handlers: {
      onDragOver: (e: React.DragEvent) => {
        if (!carries(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setOver(true);
      },
      onDragLeave: (e: React.DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      },
      onDrop: (e: React.DragEvent) => {
        if (!carries(e)) return;
        e.preventDefault();
        setOver(false);
        const ids = JSON.parse(e.dataTransfer.getData(SAMPLES_TYPE)) as string[];
        const next = ids
          .filter((id) => id !== sampleId && !findLayer(extras, { sampleId: id }))
          .reduce((x, id) => toggleLayer(x, { sampleId: id }), extras);
        if (next !== extras) onChange(next);
      },
    },
  };
}
