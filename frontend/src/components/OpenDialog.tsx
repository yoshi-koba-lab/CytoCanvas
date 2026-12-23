/**
 * 「開く」のダイアログ。左に出発点、右にフォルダの中身。
 * ⌘クリック・⇧クリックで複数選べる。ダブルクリックで開く。
 *
 * Mac アプリでは OS のダイアログを使うので、これは出ない（store/document.ts）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import type { FsEntry } from "../api/types.ts";
import { FCS_EXTS, OPEN_EXTS } from "../lib/host.ts";
import { useFsBrowse } from "../lib/useFsBrowse.ts";
import { openPaths, useDocumentStore } from "../store/document.ts";
import { isAbsolutePath, looksLikeFile, matchesExt } from "../store/pathPicker.ts";
import { Crumbs, EntryRow, PlaceList } from "./FsList.tsx";
import Icon from "./Icon.tsx";

export default function OpenDialog() {
  const open = useDocumentStore((s) => s.dialog === "open");
  return open ? <Dialog /> : null;
}

function Dialog() {
  const startAt = useDocumentStore((s) => s.openAt);
  const setDialog = useDocumentStore((s) => s.setDialog);
  const fs = useFsBrowse(OPEN_EXTS);
  const { go, loadRoots, setError } = fs;
  const [picked, setPicked] = useState<string[]>([]);
  const [recursive, setRecursive] = useState(true);
  const [typing, setTyping] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const close = () => setDialog(null);

  useEffect(() => {
    void loadRoots();
  }, [loadRoots]);

  // 出発点が分かったら、前回の場所から始める
  const usable = fs.roots.filter((r) => r.available);
  const firstPlace =
    (usable.find((r) => r.kind === "recent") ?? usable.find((r) => r.kind === "home") ?? usable[0])
      ?.path ?? null;
  const begun = useRef(false);
  useEffect(() => {
    if (begun.current) return;
    const at = startAt ?? firstPlace;
    if (!at) return;
    begun.current = true;
    void go(at);
  }, [startAt, firstPlace, go]);

  useEffect(() => {
    setPicked([]);
    anchor.current = null;
    list.current?.scrollTo({ top: 0 });
  }, [fs.dir]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setDialog(null);
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const rows = [...(list.current?.querySelectorAll<HTMLButtonElement>(".pp-item") ?? [])];
      const i = rows.indexOf(document.activeElement as HTMLButtonElement);
      if (i < 0) return;
      e.preventDefault();
      rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))].focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setDialog]);

  const files = useMemo(() => fs.entries.filter((e) => e.kind === "file"), [fs.entries]);
  const nFcs = files.filter((e) => matchesExt(e.name, FCS_EXTS)).length;
  const hasFolders = fs.entries.some((e) => e.kind === "dir");

  const start = (paths: string[]) => {
    if (!paths.length) return;
    close();
    void openPaths(paths, recursive);
  };

  const pick = (entry: FsEntry, e: MouseEvent) => {
    if (entry.kind !== "file") {
      void go(entry.path);
      return;
    }
    if (e.shiftKey && anchor.current) {
      const order = files.map((f) => f.path);
      const a = order.indexOf(anchor.current);
      const b = order.indexOf(entry.path);
      if (a >= 0 && b >= 0) {
        setPicked(order.slice(Math.min(a, b), Math.max(a, b) + 1));
        return;
      }
    }
    anchor.current = entry.path;
    if (e.metaKey || e.ctrlKey) {
      setPicked((p) =>
        p.includes(entry.path) ? p.filter((x) => x !== entry.path) : [...p, entry.path],
      );
    } else {
      setPicked([entry.path]);
    }
  };

  const applyTyped = async () => {
    const p = (typing ?? "").trim();
    if (!p) return;
    if (!isAbsolutePath(p)) {
      setError("/ か ~/ で始まるパスを入力してください。");
      return;
    }
    if (looksLikeFile(p) && matchesExt(p, OPEN_EXTS)) {
      start([p]);
      return;
    }
    if (await go(p)) setTyping(null);
  };

  return (
    <div
      className="modal-back"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="modal card od" role="dialog" aria-modal="true" aria-label="ファイルを開く">
        <div className="modal-head">
          <Icon name="open" size={16} />
          <h3>ファイルを開く</h3>
          <button type="button" className="icon ghost" aria-label="閉じる" onClick={close}>
            <Icon name="close" />
          </button>
        </div>

        <div className="od-body">
          <nav className="od-places" aria-label="場所">
            <PlaceList roots={fs.roots} current={fs.dir} onPick={(p) => void go(p)} />
          </nav>
          <div className="od-main">
            <div className="pp-head">
              {typing === null ? (
                <Crumbs dir={fs.dir} onGo={(p) => void go(p)} />
              ) : (
                <input
                  type="text"
                  className="od-path"
                  value={typing}
                  spellCheck={false}
                  autoFocus
                  aria-label="パス"
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setTyping(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void applyTyped();
                    } else if (e.key === "Escape") {
                      e.stopPropagation();
                      setTyping(null);
                    }
                  }}
                />
              )}
              {fs.busy && <span className="spinner" />}
              <button
                type="button"
                className={typing === null ? "icon sm ghost" : "icon sm on"}
                aria-label="パスを入力"
                aria-pressed={typing !== null}
                title="パスを入力"
                onClick={() => setTyping((v) => (v === null ? fs.dir : null))}
              >
                <Icon name="pencil" size={12} />
              </button>
            </div>
            {fs.error && (
              <div className="pp-err">
                <Icon name="warning" size={13} />
                <span>{fs.error}</span>
              </div>
            )}
            <div className="od-list" ref={list} aria-busy={fs.busy}>
              {fs.entries.map((e) => (
                <EntryRow
                  key={e.path + e.kind}
                  entry={e}
                  selected={picked.includes(e.path)}
                  onClick={(ev) => pick(e, ev)}
                  onDoubleClick={e.kind === "file" ? () => start([e.path]) : undefined}
                />
              ))}
              {!fs.busy && !!fs.dir && !files.length && (
                <div className="pp-empty-msg">開けるファイルはありません</div>
              )}
              {fs.truncated && (
                <div className="pp-empty-msg">件数が多いので {fs.entries.length} 件まで出しています。</div>
              )}
            </div>
          </div>
        </div>

        <div className="modal-foot">
          <label className="chk od-sub">
            <input
              type="checkbox"
              checked={recursive}
              onChange={(e) => setRecursive(e.target.checked)}
            />
            サブフォルダも含める
          </label>
          <button
            type="button"
            className={picked.length ? "" : "primary"}
            disabled={!fs.dir || (!nFcs && !(recursive && hasFolders))}
            onClick={() => start([fs.dir])}
          >
            このフォルダの FCS をすべて開く
          </button>
          <button
            type="button"
            className={picked.length ? "primary" : ""}
            disabled={!picked.length}
            onClick={() => start(picked)}
          >
            {picked.length > 1 ? `${picked.length} 件を開く` : "開く"}
          </button>
        </div>
      </div>
    </div>
  );
}
