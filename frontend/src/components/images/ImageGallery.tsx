/**
 * 細胞画像の一覧（イメージウォール）・選んだ細胞の詳細・表示の調整。
 *
 * variant="panel" … 右パネルの「画像」タブ。プロットを見ながら母集団を切り替える。
 * variant="full"  … 中央の「画像」ビュー。全幅で大量に見る（詳細は右に出す）。
 *
 * ★母集団の既定は「プロットに追従」（単一プロット / 選択中のタイルの母集団。
 *   どちらも display ストアの plot.gateId に入っている）。
 * ★画素はページ単位でまとめて取る（store/images.ts の cellCache）。
 * ★CVW の直読みは近似。画面に必ずそう出す（論文の図に使わせない）。
 */
import { useEffect, useMemo, useState } from "react";
import api from "../../api/client.ts";
import type { ImagesEventsResponse } from "../../api/types.ts";
import { IMAGE_FEATURE_RE } from "../../render/cellImage.ts";
import { exportCellWallPng } from "../../render/cellWallExport.ts";
import type { CellPlanes } from "../../render/cellImage.ts";
import { populationKey } from "../../lib/gates.ts";
import { LatestRequest, isAbort } from "../../lib/latest.ts";
import { useCompStore } from "../../store/comp.ts";
import { useDisplayStore } from "../../store/display.ts";
import { deliver, safe, sampleStem } from "../../store/exports.ts";
import { useGateStore } from "../../store/gates.ts";
import { useGateMaps } from "../../store/gateScope.ts";
import { cellCache, useImagesStore } from "../../store/images.ts";
import type { ImageView } from "../../store/images.ts";
import { useChannelLabeler } from "../../store/labels.ts";
import { pick, usePickedOf } from "../../store/picked.ts";
import { displayName, useSessionStore } from "../../store/session.ts";
import { useUIStore } from "../../store/ui.ts";
import CellImageView from "./CellImageView.tsx";
import Icon from "../Icon.tsx";
import { fmtValue, CellDetail } from "./CellDetail.tsx";
import { ChannelTuning } from "./ChannelTuning.tsx";
import { SourceNotes, NoImages } from "./NoImages.tsx";




const NO_CELLS: Map<number, CellPlanes> = new Map();

/** 送らずに見える枚数。壁の広さと、1枚の大きさから決める。 */
function useFit(thumb: number, drawn: boolean): { fit: number; wall: (el: HTMLElement | null) => void } {
  const [el, wall] = useState<HTMLElement | null>(null);
  const [fit, setFit] = useState(60);
  useEffect(() => {
    if (!el) return;
    const measure = () => {
      const cell = el.querySelector<HTMLElement>(".imgs-cell");
      const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
      const cols = Math.floor((el.clientWidth - gap) / ((cell?.offsetWidth ?? thumb * 0.4) + gap));
      const rows = Math.floor((el.clientHeight - gap) / ((cell?.offsetHeight ?? thumb + 16) + gap));
      setFit(Math.min(400, Math.max(12, cols * rows)));
    };
    measure();
    let timer = 0;
    const seen = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(measure, 150);
    });
    seen.observe(el);
    return () => {
      clearTimeout(timer);
      seen.disconnect();
    };
  }, [el, thumb, drawn]);
  return { fit, wall };
}

export default function ImageGallery({
  variant,
  onExpand,
}: {
  variant: "panel" | "full";
  /** 右パネルから中央の「画像」ビューへ広げる。 */
  onExpand?: () => void;
}) {
  const sampleId = useSessionStore((s) => s.activeSampleId);
  const samples = useSessionStore((s) => s.samples);
  const sample = useMemo(
    () => samples.find((s) => s.sample_id === sampleId) ?? null,
    [samples, sampleId],
  );
  const compKey = useCompStore((s) => s.compKey);
  const gates = useGateStore((s) => s.gates);
  const plotGateId = useDisplayStore((s) => s.plot.gateId);
  const pushError = useUIStore((s) => s.pushError);
  const plotBackground = useDisplayStore((s) => s.plot.background);
  const labelOf = useChannelLabeler(sampleId);

  const status = useImagesStore((s) => (sampleId ? s.status[sampleId] : undefined));
  const loading = useImagesStore((s) => (sampleId ? !!s.loading[sampleId] : false));
  const loadError = useImagesStore((s) => (sampleId ? s.errors[sampleId] : null));
  const displays = useImagesStore((s) => (sampleId ? s.display[sampleId] : undefined)) ?? [];
  const view = useImagesStore((s) => s.view);
  const thumb = useImagesStore((s) => s.thumb);
  const sortBy = useImagesStore((s) => s.sortBy);
  const descending = useImagesStore((s) => s.descending);
  const seed = useImagesStore((s) => s.seed);
  const population = useImagesStore((s) => s.population);
  const picked = usePickedOf(sampleId);
  const load = useImagesStore((s) => s.load);
  const setView = useImagesStore((s) => s.setView);
  const setThumb = useImagesStore((s) => s.setThumb);
  const setSort = useImagesStore((s) => s.setSort);
  const reshuffle = useImagesStore((s) => s.reshuffle);
  const setPopulation = useImagesStore((s) => s.setPopulation);

  /** 何枚目から並べるか。 */
  const [first, setFirst] = useState(0);
  // ★前のサンプルの結果が残っている間に、別のサンプルのものとして使わない
  //   （イベント番号はどのサンプルも 0 から始まるので、違う細胞の画像が出てしまう）。
  const [fetched, setList] = useState<ImagesEventsResponse | null>(null);
  const list = fetched?.sample_id === sampleId ? fetched : null;
  const [listErr, setListErr] = useState<string | null>(null);
  const [planes, setPlanes] = useState<{ sampleId: string; cells: Map<number, CellPlanes> } | null>(null);
  const cells = planes?.sampleId === sampleId ? planes.cells : NO_CELLS;
  const [tuning, setTuning] = useState(false);
  const { fit, wall } = useFit(thumb, cells.size > 0);
  const latestList = useMemo(() => new LatestRequest(), []);
  const latestCells = useMemo(() => new LatestRequest(), []);

  useEffect(() => {
    if (sampleId) void load(sampleId);
  }, [sampleId, load]);

  const gateId = population === "follow" ? plotGateId : population || null;
  const available = !!status?.available;
  const path = status?.path ?? "";
  const channelNames = useMemo(() => (sample?.channels ?? []).map((c) => c.name), [sample]);
  const featureChannels = useMemo(
    () => channelNames.filter((n) => IMAGE_FEATURE_RE.test(n)),
    [channelNames],
  );
  const sortIsChannel = sortBy !== "event" && sortBy !== "random";

  /** 集団の中身。ゲート（や、その親）の形を動かしたら、細胞も選び直す。 */
  const gatesOf = useGateMaps();
  const inside = useMemo(() => populationKey(gatesOf(sampleId), gateId), [gatesOf, sampleId, gateId]);

  // 条件が変わったら最初から
  useEffect(() => {
    setFirst(0);
  }, [sampleId, inside, compKey, sortBy, descending, seed]);

  // ---- 1ページぶんのイベント ------------------------------------------
  useEffect(() => {
    if (!sampleId || !available) {
      setList(null);
      return;
    }
    const run = latestList.run();
    setListErr(null);
    api.images
      .events(
        {
          sample_id: sampleId,
          gate_id: gateId,
          comp_key: compKey,
          sort_by: sortBy,
          descending,
          seed,
          offset: first,
          limit: fit,
          value_channels: sortIsChannel ? [sortBy] : [],
        },
        { signal: run.signal },
      )
      .then((res) => run.commit(() => setList(res)))
      .catch((e: unknown) => {
        if (isAbort(e)) return;
        run.commit(() => {
          setList(null);
          setListErr(e instanceof Error ? e.message : String(e));
        });
      });
  }, [sampleId, available, gateId, inside, compKey, sortBy, descending, seed, first, fit,
    sortIsChannel, latestList]);

  // ---- そのページの画素 ------------------------------------------------
  useEffect(() => {
    if (!sampleId || !list?.events.length) {
      setPlanes(null);
      return;
    }
    const run = latestCells.run();
    cellCache
      .get(sampleId, path, list.events)
      .then((m) => run.commit(() => setPlanes({ sampleId, cells: m })))
      .catch((e: unknown) => {
        if (!isAbort(e)) pushError(e, "細胞画像の読み込み");
      });
  }, [sampleId, path, list, latestCells, pushError]);

  useEffect(() => () => {
    latestList.dispose();
    latestCells.dispose();
  }, [latestList, latestCells]);

  if (!sampleId) {
    return <div className="imgs imgs-empty placeholder">サンプルを選ぶと、ここに細胞の画像が並びます。</div>;
  }
  if (!status && (loading || !loadError)) {
    return (
      <div className="imgs imgs-empty placeholder">
        <span className="spinner" aria-hidden="true" /> 画像を探しています…
      </div>
    );
  }
  if (!status || !available) {
    return <NoImages sampleId={sampleId} status={status ?? null} error={loadError ?? null} />;
  }

  /**
   * いま見えている1ページを PNG にする（表示の調整をそのまま焼く）。
   * ★余白の色はプロットの背景（白 / 黒）に合わせる（render/cellWallExport.ts）。
   */
  const saveWall = async () => {
    if (!list) return;
    const items = list.events
      .map((ev, i) => {
        const cell = cells.get(ev);
        if (!cell) return null;
        const v = sortIsChannel ? list.values[sortBy]?.[i] : undefined;
        return { event: ev, cell, note: v !== undefined ? fmtValue(v) : undefined };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (!items.length) return;
    try {
      const blob = await exportCellWallPng(items, displays, status?.scale, {
        height: thumb * 2,
        maxWidth: 1600,
        view,
        background: plotBackground,
        title:
          `${sample ? displayName(sample) : ""} — ` +
          `${gates.find((g) => g.id === gateId)?.name ?? "全イベント"}` +
          `${sortIsChannel ? ` / ${labelOf(sortBy)}${descending ? " 降順" : " 昇順"}` : ""}` +
          `${status?.approximate ? "（CVW の近似）" : ""}`,
      });
      void deliver(blob, `${safe(sample ? sampleStem(sample) : "sample")}_cells_${from}-${to}.png`);
    } catch (e) {
      pushError(e, "細胞の画像の書き出し");
    }
  };

  const total = list?.total ?? 0;
  const from = total ? first + 1 : 0;
  const to = Math.min(total, first + fit);
  const choose = (ev: number, e: React.MouseEvent) => {
    const page = list?.events ?? [];
    const from = picked ? page.indexOf(picked.last) : -1;
    if (e.shiftKey && from >= 0) {
      const to = page.indexOf(ev);
      pick(sampleId, gateId, page.slice(Math.min(from, to), Math.max(from, to) + 1), "add");
    } else {
      const alone = picked?.events.size === 1 && picked.last === ev;
      pick(sampleId, gateId, [ev], e.metaKey || e.ctrlKey || alone ? "toggle" : "only");
    }
  };

  return (
    <div className={`imgs imgs-${variant}`}>
      <div className="imgs-bar">
        <label className="imgs-field" title="この母集団の中の、画像のあるイベントだけを並べる">
          <span className="eyebrow">母集団</span>
          <select value={population} onChange={(e) => setPopulation(e.target.value)}>
            <option value="follow">
              プロットに追従（{gates.find((g) => g.id === plotGateId)?.name ?? "全イベント"}）
            </option>
            <option value="">全イベント</option>
            {gates.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </label>

        <label className="imgs-field" title="並べ替え（画像特徴量は FCS のパラメータ）">
          <span className="eyebrow">並べ替え</span>
          <select value={sortBy} onChange={(e) => setSort(e.target.value)}>
            <option value="event">イベント番号</option>
            <option value="random">ランダム</option>
            {featureChannels.length > 0 && (
              <optgroup label="画像特徴量">
                {featureChannels.map((c) => (
                  <option key={c} value={c}>
                    {labelOf(c)}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="その他のパラメータ">
              {channelNames
                .filter((c) => !featureChannels.includes(c))
                .map((c) => (
                  <option key={c} value={c}>
                    {labelOf(c)}
                  </option>
                ))}
            </optgroup>
          </select>
        </label>
        {sortBy === "random" ? (
          <button
            type="button"
            className="icon ghost sm"
            aria-label="並べ直す"
            title="別の順でもう一度並べる"
            onClick={() => reshuffle()}
          >
            <Icon name="shuffle" size={13} />
          </button>
        ) : (
          <button
            type="button"
            className="icon ghost sm"
            aria-label={descending ? "降順" : "昇順"}
            title={descending ? "降順（大きい順）。押すと昇順" : "昇順（小さい順）。押すと降順"}
            onClick={() => setSort(sortBy, !descending)}
          >
            <Icon name={descending ? "arrow-down" : "arrow-up"} size={13} />
          </button>
        )}

        <label className="imgs-field" title="合成（加算）か、1チャネルだけか">
          <span className="eyebrow">表示</span>
          <select
            value={String(view)}
            onChange={(e) =>
              setView(e.target.value === "composite" ? "composite" : (Number(e.target.value) as ImageView))
            }
          >
            <option value="composite">合成</option>
            {displays.map((d) => (
              <option key={d.slot} value={d.slot}>
                {d.name}
              </option>
            ))}
          </select>
        </label>

        <label className="imgs-field imgs-size" title="サムネイルの大きさ">
          <Icon name="image" size={13} />
          <input
            type="range"
            min={40}
            max={160}
            step={4}
            value={thumb}
            onChange={(e) => setThumb(Number(e.target.value))}
            aria-label="サムネイルの大きさ"
          />
        </label>

        <span className="spacer" />

        <div className="imgs-pager" role="group" aria-label="ページ">
          <button
            type="button"
            className="icon ghost sm"
            aria-label="前のページ"
            disabled={first <= 0}
            onClick={() => setFirst(Math.max(0, first - fit))}
          >
            <Icon name="chevron-left" size={13} />
          </button>
          <span className="mono imgs-range">
            {from.toLocaleString()}–{to.toLocaleString()} / {total.toLocaleString()}
          </span>
          <button
            type="button"
            className="icon ghost sm"
            aria-label="次のページ"
            disabled={to >= total}
            onClick={() => setFirst(first + fit)}
          >
            <Icon name="chevron-right" size={13} />
          </button>
        </div>
        <button
          type="button"
          className="icon ghost sm"
          aria-label="この一覧を PNG で保存"
          title="いま見えている一覧を PNG で保存（表示の調整をそのまま焼く）"
          disabled={!cells.size}
          onClick={() => void saveWall()}
        >
          <Icon name="export" size={13} />
        </button>
        <button
          type="button"
          className={"icon ghost sm" + (tuning ? " on" : "")}
          aria-pressed={tuning}
          aria-label="表示の調整"
          title="チャネルごとの色・明るさ"
          onClick={() => setTuning((v) => !v)}
        >
          <Icon name="tune" size={13} />
        </button>
        {variant === "panel" && onExpand && (
          <button
            type="button"
            className="icon ghost sm"
            aria-label="大きく表示"
            title="中央に大きく表示する"
            onClick={onExpand}
          >
            <Icon name="expand" size={13} />
          </button>
        )}
      </div>

      <SourceNotes status={status} />
      {tuning && <ChannelTuning sampleId={sampleId} status={status} displays={displays} />}
      {listErr && <div className="imgs-note err">{listErr}</div>}

      <div className="imgs-body">
        <div
          className="imgs-wall" ref={wall} role="listbox" aria-multiselectable aria-label="細胞の画像"
          onKeyDown={(e) => {
            if (e.key.toLowerCase() !== "a" || !(e.metaKey || e.ctrlKey) || !list) return;
            e.preventDefault();
            pick(sampleId, gateId, list.events, "add");
          }}
        >
          {list?.events.map((ev, i) => {
            const cell = cells.get(ev);
            const v = sortIsChannel ? list.values[sortBy]?.[i] : undefined;
            const on = !!picked?.events.has(ev);
            return (
              <button
                type="button"
                role="option"
                key={ev}
                className={"imgs-cell" + (on ? " sel" : "")}
                aria-selected={on}
                title={`イベント ${ev}${v !== undefined ? ` / ${labelOf(sortBy)} ${fmtValue(v)}` : ""}`}
                onClick={(e) => choose(ev, e)}
              >
                {cell ? (
                  <CellImageView
                    cell={cell}
                    displays={displays}
                    scale={status.scale}
                    view={view}
                    height={thumb}
                  />
                ) : (
                  <span className="imgs-cell-wait" style={{ height: thumb, width: Math.round(thumb * 0.55) }} />
                )}
                <span className="imgs-cell-id mono">
                  {ev}
                  {v !== undefined && <span className="imgs-cell-v"> {fmtValue(v)}</span>}
                </span>
              </button>
            );
          })}
          {list && !list.events.length && (
            <div className="placeholder">この母集団には画像のあるイベントがありません。</div>
          )}
        </div>
        {picked && (
          <CellDetail
            sampleId={sampleId}
            event={picked.last}
            count={picked.events.size}
            status={status}
            displays={displays}
            features={featureChannels}
          />
        )}
      </div>
    </div>
  );
}
