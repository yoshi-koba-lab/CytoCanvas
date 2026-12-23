/**
 * アプリの骨組み。何も開いていなければ開始画面、開いていれば作業画面。
 * 開く・戻す・保存する手順は store/document.ts にある。
 */
import { useEffect } from "react";
import AnalysisDialog from "./components/AnalysisDialog.tsx";
import BusyPill from "./components/BusyPill.tsx";
import DropZone from "./components/DropZone.tsx";
import MessageBar from "./components/MessageBar.tsx";
import OpenDialog from "./components/OpenDialog.tsx";
import SaveDialog from "./components/SaveDialog.tsx";
import StartScreen from "./components/StartScreen.tsx";
import TopBar from "./components/TopBar.tsx";
import Workspace from "./components/Workspace.tsx";
import { installCommands } from "./store/commands.ts";
import { boot, useDocumentStore } from "./store/document.ts";
import { useSessionStore } from "./store/session.ts";

export default function App() {
  const phase = useDocumentStore((s) => s.phase);
  const epoch = useDocumentStore((s) => s.epoch);
  const swapping = useDocumentStore((s) => s.swapping);
  const hasSamples = useSessionStore((s) => s.samples.length > 0);

  useEffect(() => {
    void boot();
    return installCommands();
  }, []);

  return (
    <div className="app">
      <TopBar />
      {swapping || phase !== "ready" ? (
        <main className="start" aria-busy="true" />
      ) : hasSamples ? (
        <Workspace key={epoch} />
      ) : (
        <StartScreen />
      )}
      <BusyPill />
      <DropZone />
      <OpenDialog />
      <SaveDialog />
      <AnalysisDialog />
      <MessageBar />
    </div>
  );
}
