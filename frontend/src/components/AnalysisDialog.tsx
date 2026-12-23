/** UMAP・FlowSOM を計算する細胞と、使うチャネルを選ぶ。 */
import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { FEWEST_CELLS, MOST_CELLS, MOST_CLUSTERS, firstChannels, firstSamples } from "../lib/analysis.ts";
import { channelSections } from "../lib/channels.ts";
import { ROOT_LABEL, gateRows } from "../lib/gates.ts";
import { endAsking, resumeAnalysis, startAnalysis, useAnalysisStore } from "../store/analysis.ts";
import { groupOf, useCompStore } from "../store/comp.ts";
import { useDocumentStore } from "../store/document.ts";
import { useGateMaps } from "../store/gateScope.ts";
import { useGateStore } from "../store/gates.ts";
import { channelLabel, channelTarget } from "../store/labels.ts";
import { emptyTile } from "../layout/tiles.ts";
import { tileProblem } from "../store/plotRequest.ts";
import { sampleSections } from "../store/sampleGroups.ts";
import { displayName, useSessionStore } from "../store/session.ts";
import Icon from "./Icon.tsx";

const USABLE = new Set(["scatter", "fluor", "image"]);

/** 前に選んだもの。条件を変えて計算し直すときに、選び直さずに済む。 */
let last: {
  samples: string[]; channels: string[]; perSample: string; umap: boolean; flowsom: boolean; clusters: string;
} | null = null;

export default function AnalysisDialog() {
  const asking = useAnalysisStore((s) => s.asking);
  const active = useSessionStore((s) => s.samples.find((q) => q.sample_id === s.activeSampleId));
  const epoch = useDocumentStore((s) => s.epoch);
  useEffect(() => void resumeAnalysis(), [epoch]);
  return asking && active ? <Dialog gateId={asking.gateId} activeId={active.sample_id} /> : null;
}

function Dialog({ gateId: asked, activeId }: { gateId: string | null; activeId: string }) {
  const samples = useSessionStore((s) => s.samples);
  const groups = useCompStore((s) => s.groups);
  const gates = useGateStore((s) => s.gates);
  const counts = useGateStore((s) => s.counts);
  const gatesOf = useGateMaps();
  const active = samples.find((s) => s.sample_id === activeId)!;

  const [gateId, setGateId] = useState(asked);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => {
    if (last?.samples.includes(activeId)) return new Set(last.samples);
    const mine = groupOf(groups, activeId);
    return new Set(firstSamples(samples.filter((s) => groupOf(groups, s.sample_id) === mine), active));
  });
  const [channels, setChannels] = useState<ReadonlySet<string>>(() => {
    const names = new Set(active.channels.map((c) => c.name));
    return new Set(last?.channels.every((c) => names.has(c))
      ? last.channels
      : firstChannels(active.channels, (c) => !!channelTarget(c, activeId)));
  });
  const [perSample, setPerSample] = useState(last?.perSample ?? "5000");
  const [umap, setUmap] = useState(last?.umap ?? true);
  const [flowsom, setFlowsom] = useState(last?.flowsom ?? true);
  const [clusters, setClusters] = useState(last?.clusters ?? "");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") endAsking();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const most = Math.max(0, Math.floor(Number(perSample)) || 0);
  const sampleRows = useMemo(() => {
    const tile = emptyTile({ gateId });
    return sampleSections(samples, groups).map(({ group, samples: all }) => ({
      title: group?.name ?? null,
      rows: all.map((s) => {
        const names = new Set(s.channels.map((c) => c.name));
        const lost = [...channels].filter((c) => !names.has(c));
        const n = gateId ? counts[s.sample_id]?.[gateId]?.n ?? 0 : s.n_events;
        return {
          id: s.sample_id, name: displayName(s), n,
          note: n > most ? `${most.toLocaleString()} / ${n.toLocaleString()}` : n.toLocaleString(),
          problem: lost.length
            ? `このサンプルに ${lost.join("・")} はありません`
            : tileProblem(tile, s, gatesOf(s.sample_id)),
        };
      }),
    }));
  }, [samples, groups, gateId, channels, counts, gatesOf, most]);
  const channelRows = useMemo(
    () => channelSections(active.channels).filter((s) => USABLE.has(s.key)).map((s) => ({
      title: s.title,
      rows: s.channels.map((c) => ({
        id: c.name, name: channelLabel(c.name, activeId), note: "", problem: null,
      })),
    })),
    [active, activeId],
  );

  const used = sampleRows.flatMap((s) => s.rows).filter((r) => !r.problem && picked.has(r.id));
  const cells = used.reduce((n, r) => n + Math.min(r.n, most), 0);
  const k = clusters.trim() ? Number(clusters) : null;
  const badK = k !== null && !(Number.isInteger(k) && k >= 2 && k <= MOST_CLUSTERS);
  const problem =
    cells > MOST_CELLS ? `一度に計算できるのは ${MOST_CELLS.toLocaleString()} 個までです`
    : flowsom && badK ? `クラスタの数は 2〜${MOST_CLUSTERS} です`
    : null;
  const ready = !problem && cells >= FEWEST_CELLS && channels.size > 1 && (umap || flowsom);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    last = { samples: [...picked], channels: [...channels], perSample, umap, flowsom, clusters };
    endAsking();
    void startAnalysis({
      sample_ids: used.map((r) => r.id),
      gate_id: gateId,
      channels: active.channels.map((c) => c.name).filter((c) => channels.has(c)),
      per_sample: most,
      umap,
      clusters: flowsom ? k : 0,
      comp_key: useCompStore.getState().compKey,
    });
  };

  return (
    <div
      className="modal-back"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) endAsking();
      }}
    >
      <form className="modal card an" role="dialog" aria-modal="true" aria-label="UMAP・FlowSOM" onSubmit={submit}>
        <div className="modal-head">
          <Icon name="cells" size={16} />
          <h3>UMAP・FlowSOM</h3>
          <button type="button" className="icon ghost" aria-label="閉じる" onClick={endAsking}>
            <Icon name="close" />
          </button>
        </div>

        <div className="modal-body">
          <label className="an-pick">
            <span>集団</span>
            <select value={gateId ?? ""} autoFocus onChange={(e) => setGateId(e.target.value || null)}>
              <option value="">{ROOT_LABEL}</option>
              {gateRows(gates).map(({ gate, depth }) => (
                <option key={gate.id} value={gate.id}>{"\u3000".repeat(depth + 1) + gate.name}</option>
              ))}
            </select>
          </label>
          <div className="an-lists">
            <CheckList title="サンプル" sections={sampleRows} picked={picked} onChange={setPicked} />
            <CheckList title="チャネル" sections={channelRows} picked={channels} onChange={setChannels} />
          </div>
          <div className="an-opts">
            <label>
              1サンプルあたりの細胞
              <input
                type="number" min={10} max={MOST_CELLS} step={1} value={perSample}
                onChange={(e) => setPerSample(e.target.value)}
              />
            </label>
            <label className="an-check">
              <input type="checkbox" checked={umap} onChange={(e) => setUmap(e.target.checked)} />
              UMAP
            </label>
            <label className="an-check">
              <input type="checkbox" checked={flowsom} onChange={(e) => setFlowsom(e.target.checked)} />
              FlowSOM
            </label>
            <label>
              クラスタの数
              <input
                type="number" min={2} max={MOST_CLUSTERS} step={1} value={clusters} placeholder="自動"
                disabled={!flowsom} onChange={(e) => setClusters(e.target.value)}
              />
            </label>
          </div>
        </div>

        <div className="modal-foot">
          <span className={problem ? "an-total warn" : "an-total"}>
            {problem ?? `計 ${cells.toLocaleString()} 個`}
          </span>
          <button type="button" onClick={endAsking}>取消</button>
          <button type="submit" className="primary" disabled={!ready}>計算する</button>
        </div>
      </form>
    </div>
  );
}

interface Section {
  title: string | null;
  rows: { id: string; name: string; note: string; /** 選べない理由。 */ problem: string | null }[];
}

function CheckList({ title, sections, picked, onChange }: {
  title: string; sections: Section[]; picked: ReadonlySet<string>; onChange: (next: ReadonlySet<string>) => void;
}) {
  const able = sections.flatMap((s) => s.rows).filter((r) => !r.problem);
  const on = able.filter((r) => picked.has(r.id)).length;
  const put = (ids: string[], add: boolean) => {
    const next = new Set(picked);
    for (const id of ids) {
      if (add) next.add(id);
      else next.delete(id);
    }
    onChange(next);
  };
  return (
    <div className="an-list" role="group" aria-label={title}>
      <label className="an-row an-head">
        <input
          type="checkbox"
          checked={on > 0}
          ref={(el) => {
            if (el) el.indeterminate = on > 0 && on < able.length;
          }}
          onChange={() => put(able.map((r) => r.id), on < able.length)}
        />
        <span className="truncate">{title}</span>
        <span className="n">{on}/{able.length}</span>
      </label>
      <div className="an-rows">
        {sections.map((s) => s.rows.length > 0 && (
          <div key={s.title ?? ""}>
            {s.title && sections.length > 1 && <div className="an-sec">{s.title}</div>}
            {s.rows.map((r) => (
              <label key={r.id} className={r.problem ? "an-row off" : "an-row"} title={r.problem ?? undefined}>
                <input
                  type="checkbox"
                  disabled={!!r.problem}
                  checked={!r.problem && picked.has(r.id)}
                  onChange={(e) => put([r.id], e.target.checked)}
                />
                <span className="truncate">{r.name}</span>
                {!r.problem && r.note && <span className="n">{r.note}</span>}
              </label>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
