/**
 * 場所ピッカー。パスを手で打たずに選ぶための欄。
 *
 * - both … フォルダでもファイルでも選べる
 * - save … 場所を選んで、ファイル名を打つ（一覧でいま見ているフォルダに保存する）
 *
 * 手打ち（USB のパスを貼る）は「パスを入力」に残してある。
 * ★一覧は浮かせず**その場で開く**。スクロールする入れ物（ダイアログ）の中でも
 *   切れないようにするため。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useFsBrowse } from "../lib/useFsBrowse.ts";
import {
  baseOf,
  dirOf,
  isAbsolutePath,
  joinPath,
  looksLikeFile,
  shortPath,
  startDirFor,
  stripTrailingSlash,
} from "../store/pathPicker.ts";
import { Crumbs, EntryRow, PlaceList } from "./FsList.tsx";
import Icon from "./Icon.tsx";
import type { IconName } from "./Icon.tsx";

export interface PathPickerProps {
  /** いまの値。save なら「場所 + ファイル名」の完全パス（決まるまでは空）。 */
  value: string;
  onChange: (path: string) => void;
  mode: "both" | "save";
  /** 一覧に出すファイルの拡張子（小文字・ドット付き）。 */
  exts?: string[];
  disabled?: boolean;
  placeholder?: string;
  namePlaceholder?: string;
  /** 選び終わったとき（Enter 相当）。 */
  onCommit?: () => void;
}

export default function PathPicker(props: PathPickerProps) {
  const { value, onChange, mode, exts, disabled = false, onCommit } = props;
  const placeholder = props.placeholder ?? "場所を選ぶ";
  const isSave = mode === "save";
  /** save は「場所」と「名前」を別に持つ（値はつないで親へ返す）。 */
  const [saveDir, setSaveDir] = useState(() => (isSave ? dirOf(value) : ""));
  const [saveName, setSaveName] = useState(() => (isSave ? baseOf(value) : ""));
  const [open, setOpen] = useState(false);
  const [manual, setManual] = useState<string | null>(null);
  const fs = useFsBrowse(exts);
  const box = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isSave) return;
    // ★空の値で場所まで消さない。名前を消しただけでも値は空になる
    if (!value.trim()) {
      setSaveName("");
      return;
    }
    setSaveDir(dirOf(value));
    setSaveName(baseOf(value));
  }, [isSave, value]);

  const emitSave = useCallback(
    (dir: string, name: string) => {
      const p = joinPath(dir, name);
      // ★相対パスは渡さない（サーバの作業フォルダの下に書かれてしまう）
      onChange(isAbsolutePath(p) ? p : "");
    },
    [onChange],
  );

  const close = useCallback(() => {
    setOpen(false);
    setManual(null);
  }, []);

  const openPicker = async () => {
    if (disabled) return;
    setOpen(true);
    setManual(null);
    fs.leave();
    void fs.loadRoots();
    const start = isSave ? saveDir : startDirFor(value);
    if (start && !(await fs.go(start))) fs.leave();
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close();
    };
    const onDown = (e: MouseEvent) => {
      if (e.target instanceof Node && !box.current?.contains(e.target)) close();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open, close]);

  // save は、一覧で開いたフォルダがそのまま保存先になる（OS のダイアログと同じ）
  const nameRef = useRef(saveName);
  nameRef.current = saveName;
  const browsing = isSave && open ? fs.dir : "";
  useEffect(() => {
    if (!browsing) return;
    setSaveDir(browsing);
    emitSave(browsing, nameRef.current);
  }, [browsing, emitSave]);

  const pickFile = (p: string) => {
    if (isSave) {
      // 上書きする相手を選んだだけ。書くのは親の「保存」
      setSaveDir(dirOf(p));
      setSaveName(baseOf(p));
      emitSave(dirOf(p), baseOf(p));
      close();
      return;
    }
    onChange(p);
    close();
    onCommit?.();
  };

  const pickDir = (p: string) => {
    if (isSave) {
      setSaveDir(p);
      emitSave(p, saveName);
      close();
      return;
    }
    onChange(p);
    close();
    onCommit?.();
  };

  const applyManual = () => {
    const p = stripTrailingSlash(manual ?? "");
    if (!p) return;
    if (!isAbsolutePath(p)) {
      fs.setError("/ か ~/ で始まるパスを入力してください。");
      return;
    }
    if (isSave && looksLikeFile(p)) pickFile(p);
    else pickDir(p);
  };

  const shown = isSave ? saveDir : value;
  const icon: IconName = isSave || !shown || !looksLikeFile(shown) ? "folder" : "file";
  const selected = stripTrailingSlash(isSave ? value : shown);

  return (
    <div className="pathpicker" ref={box}>
      <div className="pp-row">
        <button
          type="button"
          className="pp-field"
          disabled={disabled}
          aria-expanded={open}
          title={shown || placeholder}
          onClick={() => (open ? close() : void openPicker())}
        >
          <Icon name={icon} size={13} />
          {shown ? (
            /* ★パスは内側の span ごしに左を削る（.truncate-left の作法） */
            <span className="pp-val truncate-left">
              <span>{shortPath(shown)}</span>
            </span>
          ) : (
            <span className="pp-val pp-empty truncate">{placeholder}</span>
          )}
          <span className={open ? "pp-caret on" : "pp-caret"}>
            <Icon name="chevron-down" size={13} />
          </span>
        </button>
        {isSave && (
          <input
            type="text"
            className="pp-name"
            value={saveName}
            spellCheck={false}
            disabled={disabled}
            placeholder={props.namePlaceholder ?? "ファイル名"}
            aria-label="ファイル名"
            onChange={(e) => {
              setSaveName(e.target.value);
              emitSave(saveDir, e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
              e.preventDefault();
              onCommit?.();
            }}
          />
        )}
      </div>

      {open && (
        <div className="pp-pop">
          <div className="pp-head">
            <button
              type="button"
              className={!fs.dir && manual === null ? "pp-mini sm on" : "pp-mini sm"}
              onClick={() => {
                setManual(null);
                fs.leave();
                void fs.loadRoots();
              }}
            >
              場所
            </button>
            {fs.dir ? <Crumbs dir={fs.dir} onGo={(p) => void fs.go(p)} /> : <span className="pp-crumbs" />}
            <button
              type="button"
              className={manual !== null ? "pp-mini sm on" : "pp-mini sm"}
              aria-pressed={manual !== null}
              onClick={() => setManual((v) => (v === null ? value || fs.dir : null))}
            >
              パスを入力
            </button>
          </div>

          {fs.error && (
            <div className="pp-err">
              <Icon name="warning" size={13} />
              <span>{fs.error}</span>
            </div>
          )}

          {manual !== null ? (
            <div className="pp-manual">
              <input
                type="text"
                value={manual}
                spellCheck={false}
                autoFocus
                aria-label="パス"
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setManual(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  applyManual();
                }}
              />
              <button type="button" className="primary" onClick={applyManual}>
                使う
              </button>
            </div>
          ) : !fs.dir ? (
            <div className="pp-list">
              {fs.busy && !fs.roots.length ? (
                <div className="pp-empty-msg">
                  <span className="spinner" />
                </div>
              ) : (
                <PlaceList
                  roots={fs.roots}
                  current={isSave ? saveDir : value}
                  onPick={(p) => void fs.go(p)}
                />
              )}
            </div>
          ) : (
            <div className="pp-list" aria-busy={fs.busy}>
              {fs.entries.map((e) => (
                <EntryRow
                  key={e.path + e.kind}
                  entry={e}
                  selected={e.kind === "file" && !!selected && e.path === selected}
                  onClick={() => (e.kind === "file" ? pickFile(e.path) : void fs.go(e.path))}
                />
              ))}
              {fs.truncated && (
                <div className="pp-empty-msg">件数が多いので {fs.entries.length} 件まで出しています。</div>
              )}
            </div>
          )}

          {!isSave && manual === null && fs.dir && (
            <div className="pp-foot">
              <button type="button" className="primary" onClick={() => pickDir(fs.dir)}>
                このフォルダを使う
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
