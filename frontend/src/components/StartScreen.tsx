/** 何も開いていないときの画面。開く・前回の続き・最近使ったもの。 */
import { useState } from "react";
import type { AutosaveInfo, RecentPlace } from "../api/types.ts";
import { whenText } from "../lib/format.ts";
import { runCommand } from "../store/commands.ts";
import {
  forgetAutosave,
  openWorksheet,
  restoreAutosave,
  showOpen,
  useDocumentStore,
} from "../store/document.ts";
import { baseOf, shortPath } from "../store/pathPicker.ts";
import Icon from "./Icon.tsx";
import type { IconName } from "./Icon.tsx";

/** 最初に見せる件数（残りは「ほか n 件」）。 */
const FIRST = 3;

const worksheetName = (path: string) => baseOf(path).replace(/\.(facsws|fcsws\.json|json)$/i, "");

function autosaveTitle(a: AutosaveInfo): string {
  if (a.workspace_path) return worksheetName(a.workspace_path);
  if (a.folders.length) return baseOf(a.folders[0]);
  return a.samples[0] ?? a.name;
}

function autosaveFacts(a: AutosaveInfo): string {
  const parts = [`${a.n_samples} サンプル`];
  if (a.n_gates) parts.push(`${a.n_gates} ゲート`);
  if (a.n_tiles) parts.push(`${a.n_tiles} プロット`);
  if (a.compensated) parts.push("補正あり");
  return parts.join(" · ");
}

function Row(props: {
  icon: IconName;
  title: string;
  sub: string;
  when?: string;
  tip?: string;
  missing?: boolean;
  onOpen: () => void;
  onRemove?: () => void;
}) {
  return (
    <li className="st-row">
      <button
        type="button"
        className="st-open"
        title={props.tip}
        disabled={props.missing}
        onClick={props.onOpen}
      >
        <Icon name={props.icon} size={16} />
        <span className="st-text">
          <span className="st-title truncate">{props.title}</span>
          <span className="st-sub truncate">{props.sub}</span>
        </span>
        {props.missing && <span className="badge warn">見つかりません</span>}
        {props.when && <span className="st-when">{props.when}</span>}
      </button>
      {props.onRemove && (
        <button
          type="button"
          className="icon sm ghost st-del"
          aria-label={`${props.title} の自動保存を消す`}
          title="この自動保存を消す"
          onClick={props.onRemove}
        >
          <Icon name="trash" size={13} />
        </button>
      )}
    </li>
  );
}

export default function StartScreen() {
  const start = useDocumentStore((s) => s.start);
  const [all, setAll] = useState(false);
  const unsaved = (start?.autosaves ?? []).filter((a) => a.unsaved && a.n_samples > 0);
  const shown = all ? unsaved : unsaved.slice(0, FIRST);
  const worksheets = (start?.worksheets ?? []).slice(0, 5);
  const folders = (start?.folders ?? []).slice(0, 5);

  const recent = (
    title: string,
    icon: IconName,
    items: RecentPlace[],
    label: (p: RecentPlace) => string,
    sub: (p: RecentPlace) => string,
    open: (p: RecentPlace) => void,
  ) =>
    items.length > 0 && (
      <section>
        <h2 className="eyebrow">{title}</h2>
        <ul>
          {items.map((p) => (
            <Row
              key={p.path}
              icon={icon}
              title={label(p)}
              sub={sub(p)}
              tip={p.path}
              missing={!p.exists}
              onOpen={() => open(p)}
            />
          ))}
        </ul>
      </section>
    );

  const nothing = !unsaved.length && !worksheets.length && !folders.length;

  return (
    <main className="start">
      <div className={nothing ? "st-col empty" : "st-col"}>
        <button type="button" className="primary st-main" onClick={() => runCommand("open")}>
          <Icon name="open" size={18} />
          ファイルを開く…
        </button>

        {shown.length > 0 && (
          <section>
            <h2 className="eyebrow">前回の続き</h2>
            <ul>
              {shown.map((a) => (
                <Row
                  key={a.id}
                  icon="clock"
                  title={autosaveTitle(a)}
                  sub={autosaveFacts(a)}
                  when={whenText(a.saved_at)}
                  tip={[a.workspace_path ?? a.folders.join("\n"), a.samples.join("、")]
                    .filter(Boolean)
                    .join("\n")}
                  onOpen={() => void restoreAutosave(a.id)}
                  onRemove={() => void forgetAutosave(a.id)}
                />
              ))}
            </ul>
            {!all && unsaved.length > FIRST && (
              <button type="button" className="linklike st-more" onClick={() => setAll(true)}>
                ほか {unsaved.length - FIRST} 件
              </button>
            )}
          </section>
        )}

        {recent(
          "最近のワークシート",
          "worksheet",
          worksheets,
          (p) => worksheetName(p.path),
          (p) => shortPath(p.folder ?? "", 60),
          (p) => void openWorksheet(p.path),
        )}
        {recent(
          "最近のフォルダ",
          "folder",
          folders,
          (p) => p.name,
          (p) => shortPath(p.path, 60),
          (p) => void showOpen(p.path),
        )}
      </div>
    </main>
  );
}
