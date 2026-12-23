/**
 * 作業画面。左=サンプル / 中央=ワークシート・単一プロット・補正・画像 / 右=パネル。
 *
 * ★書類が入れ替わるたびに作り直す（App が key={epoch} を付ける）。
 */
import { useEffect, useState } from "react";
import { runCommand } from "../store/commands.ts";
import { useDisplayStore } from "../store/display.ts";
import { useDocumentStore } from "../store/document.ts";
import { useGateStore } from "../store/gates.ts";
import { mayHaveImages, useImagesStore } from "../store/images.ts";
import { useSessionStore } from "../store/session.ts";
import { useUIStore } from "../store/ui.ts";
import type { PanelTab } from "../store/ui.ts";
import { showPopulation, useViewStore } from "../store/view.ts";
import ChannelPanel from "./ChannelPanel.tsx";
import CompView from "./comp/CompView.tsx";
import GateTree from "./gates/GateTree.tsx";
import Icon from "./Icon.tsx";
import ImageGallery from "./images/ImageGallery.tsx";
import Pane, { usePane } from "./Pane.tsx";
import SinglePlot from "./plot/SinglePlot.tsx";
import SampleList from "./SampleList.tsx";
import StatsView from "./stats/StatsView.tsx";
import Worksheet from "./worksheet/Worksheet.tsx";

const TABS: { id: PanelTab; label: string }[] = [
  { id: "channels", label: "チャネル" },
  { id: "gates", label: "ゲート" },
  // 画像のあるサンプル（S8 / A8 の CellView）のときだけ出す
  { id: "images", label: "画像" },
];

/** 右のパネルに出すタブ。画像の無いサンプルでは「画像」を並べない。 */
function useImagesFor(sampleId: string | null): { has: boolean; tab: boolean; known: boolean } {
  const status = useImagesStore((s) => (sampleId ? s.status[sampleId] : undefined));
  const load = useImagesStore((s) => s.load);
  const sample = useSessionStore((s) => s.samples.find((x) => x.sample_id === sampleId) ?? null);
  // ★サンプルを選んだら FCS の隣を探す（無ければフォルダを1回見るだけ）
  useEffect(() => {
    if (sampleId) void load(sampleId);
  }, [sampleId, load]);
  const has = status?.available === true;
  return {
    has,
    tab: has || mayHaveImages(sample) || (status?.candidates.length ?? 0) > 0,
    known: status !== undefined,
  };
}

function RightPanel({ images }: { images: { has: boolean; tab: boolean; known: boolean } }) {
  const chosen = useUIStore((s) => s.panelTab);
  const setTab = useUIStore((s) => s.setPanelTab);
  const activeSampleId = useSessionStore((s) => s.activeSampleId);
  const center = useViewStore((s) => s.center);
  const show = useViewStore((s) => s.show);
  // 画像を中央に大きく出している間は、右には出さない
  const tabs = TABS.filter((t) => t.id !== "images" || (images.tab && center !== "images"));
  const tab = tabs.some((t) => t.id === chosen) ? chosen : "gates";
  // ★画像の無いサンプルに切り替えたら、画像のタブから降りる（分かってから）
  useEffect(() => {
    if (chosen === "images" && images.known && !images.tab) setTab("channels");
  }, [chosen, images.known, images.tab, setTab]);

  return (
    <>
      <div className="tabs" role="tablist" aria-label="右パネル">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={tab === t.id ? "tab sel on" : "tab"}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="tabbody" role="tabpanel" aria-label={TABS.find((t) => t.id === tab)?.label}>
        {tab === "channels" && <ChannelPanel />}
        {tab === "gates" && (
          <GateTree
            sampleId={activeSampleId}
            onSelect={(id) => {
              useGateStore.getState().select(id);
              // ★ワークシートでは木のクリックは**選択だけ**。表示中の母集団はタイルが
              //   持っている。ここで plot.gateId を書くと、見えているのは P1 のまま
              //   新しく引くゲートの親だけ P3 になる。
              if (center !== "layout") useDisplayStore.getState().setPlot({ gateId: id });
            }}
            onShow={showPopulation}
          />
        )}
        {tab === "images" && (
          <ImageGallery
            variant="panel"
            onExpand={() => show("images")}
          />
        )}
      </div>
    </>
  );
}

export default function Workspace() {
  const center = useViewStore((s) => s.center);
  const back = useViewStore((s) => s.back);
  const show = useViewStore((s) => s.show);
  const blocked = useDocumentStore((s) => s.busy?.blocking === true);
  const count = useSessionStore((s) => s.samples.length);
  const activeSampleId = useSessionStore((s) => s.activeSampleId);
  const images = useImagesFor(activeSampleId);
  /**
   * ワークシートは一度開いたら隠すだけで外さない（戻るたびに全タイルを描き直さない）。
   */
  const [layoutMounted, setLayoutMounted] = useState(center === "layout");
  useEffect(() => {
    if (center === "layout") setLayoutMounted(true);
  }, [center]);
  useEffect(() => {
    if (center === "images" && images.known && !images.has) show("layout");
  }, [center, images.known, images.has, show]);

  // ★補正と統計は、画面の幅をいっぱいに使う
  const wide = center === "comp" || center === "stats";
  const left = usePane("left");
  const right = usePane("right");
  const columns = wide ? "minmax(0, 1fr)" : `${left.track} minmax(340px, 1fr) ${right.track}`;

  return (
    <div
      className={left.dragging || right.dragging ? "main resizing" : "main"}
      inert={blocked}
      style={{ gridTemplateColumns: columns }}
    >
      {!wide && (
        <Pane
          pane={left}
          name="サンプル"
          count={count}
          actions={
            <button
              type="button"
              className="icon sm ghost"
              aria-label="サンプルを追加"
              title="サンプルを追加"
              onClick={() => runCommand("open")}
            >
              <Icon name="add" size={13} />
            </button>
          }
        >
          <SampleList />
        </Pane>
      )}
      <section className="center">
        {center === "single" && <SinglePlot />}
        {center === "comp" && <CompView onClose={() => show(back)} />}
        {center === "stats" && <StatsView />}
        {center === "images" && <ImageGallery variant="full" />}
        {(layoutMounted || center === "layout") && (
          <div className="center-pane" hidden={center !== "layout"}>
            <Worksheet shown={center === "layout"} />
          </div>
        )}
      </section>
      {!wide && (
        <Pane pane={right} name="パネル">
          <RightPanel images={images} />
        </Pane>
      )}
    </div>
  );
}
