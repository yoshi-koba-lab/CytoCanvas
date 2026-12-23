/** 途中経過と、つながらない間の知らせ。版面を動かさないよう、下に浮かせて出す。 */
import { cancelAnalysis, useAnalysisStore } from "../store/analysis.ts";
import { useDocumentStore } from "../store/document.ts";
import type { Busy } from "../store/document.ts";
import { useSessionStore } from "../store/session.ts";
import { useUIStore } from "../store/ui.ts";

export default function BusyPill() {
  const busy = useDocumentStore((s) => s.busy);
  const phase = useDocumentStore((s) => s.phase);
  const hasSamples = useSessionStore((s) => s.samples.length > 0);
  const offline = useUIStore((s) => s.backendOnline === false);
  const analysis = useAnalysisStore((s) => s.progress);

  if (offline && (phase === "offline" || hasSamples)) {
    return (
      <div className="busypills">
        <div className="busypill warn" role="status">
          <span className="spinner" />
          処理部分につながりません。つなぎ直しています…
        </div>
      </div>
    );
  }
  return (
    <div className="busypills">
      {analysis !== null && (
        <Pill label="UMAP・FlowSOM を計算しています" at={analysis} note={`${Math.floor(100 * analysis)}%`} cancel={() => void cancelAnalysis()} />
      )}
      {busy && <Work busy={busy} />}
    </div>
  );
}

function Work({ busy: { label, done, total, cancel } }: { busy: Busy }) {
  const counted = done !== undefined && total !== undefined && total > 1;
  return (
    <Pill
      label={label}
      {...(counted ? { at: done / total, note: `${done + 1}/${total}` } : {})}
      cancel={total === undefined || counted ? cancel : undefined}
    />
  );
}

interface PillProps {
  label: string;
  /** 進み具合（0〜1）と、その書き方。 */
  at?: number;
  note?: string;
  cancel?: () => void;
}

function Pill({ label, at, note, cancel }: PillProps) {
  return (
    <div className="busypill" role="status">
      <span className="spinner" />
      <span className="bp-label truncate">{label}</span>
      {at !== undefined && (
        <>
          <progress max={1} value={at} />
          <span className="mono">{note}</span>
        </>
      )}
      {cancel && (
        <button type="button" className="sm" onClick={cancel}>
          中止
        </button>
      )}
    </div>
  );
}
