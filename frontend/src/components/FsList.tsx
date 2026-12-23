/**
 * フォルダ一覧の部品（場所・パンくず・1行）。
 * 開くダイアログ（OpenDialog）と場所ピッカー（PathPicker）で共用する。
 */
import type { MouseEvent } from "react";
import type { FsEntry, FsRoot } from "../api/types.ts";
import {
  ROOT_GROUPS,
  crumbs,
  groupOf,
  mtimeText,
  sizeText,
  stripTrailingSlash,
} from "../store/pathPicker.ts";
import Icon from "./Icon.tsx";
import type { IconName } from "./Icon.tsx";

function placeIcon(kind: string): IconName {
  if (kind === "recent") return "clock";
  if (kind === "volume") return "drive";
  return "folder";
}

function entryIcon(e: FsEntry): IconName {
  if (e.kind === "parent") return "arrow-up";
  if (e.kind === "dir") return "folder";
  if (/\.(facsws|json)$/i.test(e.name)) return "worksheet";
  if (/\.experiment$/i.test(e.name)) return "gate";
  return "file";
}

/** 出発点。いま見ている場所には印を付ける。 */
export function PlaceList(props: {
  roots: FsRoot[];
  current: string;
  onPick: (path: string) => void;
}) {
  const cur = stripTrailingSlash(props.current);
  return (
    <>
      {ROOT_GROUPS.map((g) => {
        const items = props.roots.filter((r) => groupOf(r.kind) === g.label);
        if (!items.length) return null;
        return (
          <div key={g.label}>
            <div className="pp-group">{g.label}</div>
            {items.map((r) => (
              <button
                key={`${r.kind}:${r.path}`}
                type="button"
                className="pp-item"
                disabled={!r.available}
                data-sel={cur && stripTrailingSlash(r.path) === cur ? "true" : undefined}
                title={r.path}
                onClick={() => props.onPick(r.path)}
              >
                <span className="pp-ico">
                  <Icon name={placeIcon(r.kind)} size={13} />
                </span>
                <span className="pp-nm truncate">{r.label}</span>
                {/* 押せない理由を行の中に出す（外した USB か、消えた場所か） */}
                {!r.available && <span className="badge warn">見つかりません</span>}
              </button>
            ))}
          </div>
        );
      })}
    </>
  );
}

export function Crumbs({ dir, onGo }: { dir: string; onGo: (path: string) => void }) {
  return (
    <div className="pp-crumbs">
      {crumbs(dir).map((c) => (
        <button
          key={c.path}
          type="button"
          className="pp-crumb"
          title={c.path}
          onClick={() => onGo(c.path)}
        >
          {c.label}
        </button>
      ))}
    </div>
  );
}

export function EntryRow(props: {
  entry: FsEntry;
  selected: boolean;
  onClick: (e: MouseEvent) => void;
  onDoubleClick?: () => void;
}) {
  const e = props.entry;
  return (
    <button
      type="button"
      className="pp-item"
      data-sel={props.selected ? "true" : undefined}
      aria-pressed={e.kind === "file" ? props.selected : undefined}
      title={e.kind === "parent" ? "上のフォルダへ" : e.path}
      onClick={props.onClick}
      onDoubleClick={props.onDoubleClick}
    >
      <span className="pp-ico">
        <Icon name={entryIcon(e)} size={13} />
      </span>
      <span className="pp-nm truncate">{e.kind === "parent" ? ".." : e.name}</span>
      {e.kind === "file" && (
        <>
          {e.online_only && (
            <span className="pp-cloud" title="中身はまだクラウドにあります（開くときに取り寄せます）">
              <Icon name="cloud" size={13} />
            </span>
          )}
          <span className="pp-size">{sizeText(e.size)}</span>
          <span className="pp-date">{mtimeText(e.mtime)}</span>
        </>
      )}
    </button>
  );
}
