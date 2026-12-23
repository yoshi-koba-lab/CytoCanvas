/** 見出しの「ファイル」メニューと、いま開いている書類の名前。 */
import { useEffect } from "react";
import { host } from "../lib/host.ts";
import { runCommand } from "../store/commands.ts";
import {
  documentName,
  loadStart,
  openWorksheet,
  useDocumentStore,
} from "../store/document.ts";
import { currentPopulationName } from "../store/exports.ts";
import { baseOf } from "../store/pathPicker.ts";
import { useSessionStore } from "../store/session.ts";
import Icon from "./Icon.tsx";
import Menu from "./Menu.tsx";
import type { MenuEntry } from "./Menu.tsx";

const MAC = typeof navigator !== "undefined" && /mac/i.test(navigator.platform ?? "");
const key = (k: string, shift = false) =>
  MAC ? `${shift ? "⇧" : ""}⌘${k}` : `Ctrl+${shift ? "Shift+" : ""}${k}`;

export default function FileMenu() {
  const status = useDocumentStore((s) => s.status);
  const start = useDocumentStore((s) => s.start);
  const hasSamples = useSessionStore((s) => s.samples.length > 0);
  const name = documentName(status) ?? "名称未設定";
  const path = status?.workspace_path ?? null;
  const unsaved = hasSamples && status?.unsaved === true;

  useEffect(() => {
    host?.setDocument({ name: hasSamples ? name : "CytoCanvas", path, open: hasSamples, unsaved });
    document.title = hasSamples ? `${unsaved ? "• " : ""}${name} — CytoCanvas` : "CytoCanvas";
  }, [hasSamples, name, path, unsaved]);

  const items = (): MenuEntry[] => {
    const recent = (start?.worksheets ?? [])
      .filter((w) => w.exists && w.path !== path)
      .slice(0, 5)
      .map((w) => ({
        label: baseOf(w.path),
        icon: "worksheet" as const,
        title: w.path,
        run: () => void openWorksheet(w.path),
      }));
    const pop = currentPopulationName();
    return [
      { label: "新規", icon: "add", disabled: !hasSamples, run: () => runCommand("new") },
      { label: "開く…", icon: "open", note: key("O"), run: () => runCommand("open") },
      ...(recent.length ? [{ heading: "最近のワークシート" }, ...recent] : []),
      "sep",
      {
        label: "保存",
        icon: "save",
        note: key("S"),
        disabled: !hasSamples,
        run: () => runCommand("save"),
      },
      {
        label: "別名で保存…",
        note: key("S", true),
        disabled: !hasSamples,
        run: () => runCommand("save-as"),
      },
      "sep",
      { heading: `書き出し（${pop}）` },
      {
        label: "イベントを CSV で",
        icon: "channels",
        disabled: !hasSamples,
        run: () => runCommand("export-csv"),
      },
      {
        label: "イベントを FCS で",
        icon: "file",
        disabled: !hasSamples,
        run: () => runCommand("export-fcs"),
      },
    ];
  };

  return (
    <div className="filemenu">
      <Menu className="ghost" items={items} onOpen={() => void loadStart()}>
        ファイル
        <Icon name="chevron-down" size={12} />
      </Menu>
      {hasSamples && (
        <span className={path ? "fm-name truncate" : "fm-name truncate none"} title={path ?? undefined}>
          {name}
        </span>
      )}
      {unsaved && <span className="dot fm-dirty" title="ワークシートに保存していない変更があります" />}
    </div>
  );
}
