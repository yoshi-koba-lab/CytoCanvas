/**
 * 場所ピッカー。パスの**手打ちをやめてプルダウンで選ぶ**ための共通部品。
 *
 * ★ユーザ要望（2026-08-01）:
 *   「ファイルの読み込み、保存に関して、Location は入力式ではなくプルダウン式で
 *     選べるようにしてくれますか？」
 *
 * 使うところは3箇所（全部これに置き換える）:
 *   - 左パネルの読み込み（SampleList）        … mode="both"（フォルダ or .fcs）
 *   - ワークシートの保存先（SaveDialog）      … mode="save"（場所＋ファイル名）
 *   - ワークシートの読込（ProjectBar）        … mode="file"
 *
 * 仕様
 *   - 開くと「最近使った場所 / ボリューム / よく使う場所」が並ぶ（GET /api/fs/roots）。
 *     ボリュームは実際にマウントされているものだけ出る。
 *   - 選ぶと中身が出て、フォルダをクリックして潜れる。`..` で戻れる。
 *     いまの場所はパンくずで出す。
 *   - **手打ちも残す**: 「パスを直接入力」。USB のパスを貼る運用を壊さない。
 *     既定はピッカー。
 *   - USB が外れているなど場所が消えていたら、日本語のメッセージを出して
 *     出発点の一覧に戻る（他を選べる）。
 *
 * ★展開はドロップダウンを浮かせずに**その場で開く**（インライン）。
 *   保存ダイアログ（スクロールするのは `.modal-body`）の中でも切れないため。
 *   ツールバーの中だけは styles/dialogs.css §3 が絶対配置に切り替える。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import api, { APIError } from "../api/client.ts";
import type { FsEntry, FsRoot } from "../api/types.ts";
import Icon from "./Icon.tsx";
import type { IconName } from "./Icon.tsx";
import {
  ROOT_GROUPS,
  baseOf,
  crumbs,
  dirOf,
  groupOf,
  joinPath,
  looksLikeFile,
  mtimeText,
  shortPath,
  sizeText,
  startDirFor,
  stripTrailingSlash,
} from "../store/pathPicker.ts";

export type PickerMode = "file" | "dir" | "both" | "save";

export interface PathPickerProps {
  /** いまの値。mode="save" なら「場所 + ファイル名」の完全パス。 */
  value: string;
  onChange: (path: string) => void;
  /**
   * file … ファイルだけ選べる / dir … フォルダだけ /
   * both … どちらでも / save … 場所を選んでファイル名を打つ
   */
  mode: PickerMode;
  /** 一覧に出すファイルの拡張子（小文字・ドット付き）。 */
  exts?: string[];
  disabled?: boolean;
  /** 未選択のときにボタンに出す文言。 */
  placeholder?: string;
  /** mode="save" のファイル名欄のプレースホルダ。 */
  namePlaceholder?: string;
  /** 選び終わったとき（Enter 相当）に親が走らせたい処理。 */
  onCommit?: () => void;
  /** テスト用の識別子（CDP から掴む）。 */
  testId?: string;
}

/**
 * そのパスをサーバが**そのまま**解釈できるか（= 相対パスでないか）。
 *
 * ★バックエンドは `os.path.abspath(os.path.expanduser(path))` で解決する。
 *   `abspath` の基準は **バックエンドのカレントディレクトリ**（run.sh が
 *   backend/ へ cd している）なので、`exp002.facsws` のような相対パスは
 *   ユーザが選んだフォルダではなく `backend/` の下に黙って書かれてしまう。
 * ★`~` はサーバ側で展開されるので絶対パス扱い（ProjectBar の案内文も
 *   `~/Desktop/...` を例に出している）。
 */
export function isAbsolutePath(path: string): boolean {
  const p = String(path ?? "").trim();
  return p.startsWith("/") || p === "~" || p.startsWith("~/");
}

/**
 * 出発点の種類ごとのアイコン。
 *
 * ★絵文字（🕘 💾 📁）は使わない。OS とフォントで字面も色も変わるうえ、
 *   線画アイコンの列に絵文字が1つ混ざると、そこだけ別のアプリに見える。
 * ☆Icon.tsx に時計（履歴）とドライブの字が無いので、円弧の矢印（＝履歴）と
 *   ディスク（＝ボリューム）で代用している。専用の字が入ったら差し替える。
 */
function rootIcon(kind: string): IconName {
  if (kind === "recent") return "clock";
  if (kind === "volume") return "drive";
  return "folder";
}

/** 一覧1行のアイコン。 */
function entryIcon(kind: FsEntry["kind"]): IconName {
  if (kind === "parent") return "arrow-up";
  return kind === "dir" ? "folder" : "file";
}

/** エラーの日本語1行。サーバの `CODE: 本文` は本文だけにする。 */
function errText(e: unknown): string {
  if (e instanceof APIError) {
    const d = e.detail;
    if (d) return d.replace(/^[A-Z0-9_]+:\s*/, "");
    return e.userMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

export default function PathPicker(props: PathPickerProps) {
  const {
    value,
    onChange,
    mode,
    exts,
    disabled = false,
    placeholder = "場所を選ぶ",
    namePlaceholder = "ファイル名",
    onCommit,
    testId,
  } = props;

  const isSave = mode === "save";
  /** 保存モードは「場所」と「名前」を別に持つ（値は連結して親へ返す）。 */
  const [saveDir, setSaveDir] = useState(() => (isSave ? dirOf(value) : ""));
  const [saveName, setSaveName] = useState(() => (isSave ? baseOf(value) : ""));

  const [open, setOpen] = useState(false);
  const [dir, setDir] = useState("");
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [roots, setRoots] = useState<FsRoot[]>([]);
  /** roots = 出発点の一覧 / list = ディレクトリの中身 */
  const [view, setView] = useState<"roots" | "list">("roots");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /**
   * 失敗ではない断り書き（いまは「件数が多いので途中まで」だけ）。
   *
   * ★err と混ぜない。一覧は**読めている**のに赤い帯が出ると、USB が外れた
   *   のか権限が無いのか分からなくなる（文言は同じでも色が意味を変える）。
   */
  const [notice, setNotice] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  const [manualText, setManualText] = useState("");
  const boxRef = useRef<HTMLDivElement | null>(null);

  // 親から値が変わったら保存モードの分解をやり直す（ダイアログの開き直し等）
  useEffect(() => {
    if (!isSave) return;
    // ★**空の値から場所を消さない**。joinPath(dir, "") は仕様として "" を返す
    //   （`~/Desktop/.fcsws.json` を作らせないため）ので、名前欄を消すと値が
    //   "" になる。それをそのまま分解し直すと dirOf("") = "" で
    //   **選んだフォルダまで消える**（名前を打ち直すと相対パスが出て、
    //   サーバの CWD＝backend/ に保存されていた）。
    //   「名前がまだ無い」と「場所がまだ無い」は別の状態として扱う。
    if (!value.trim()) {
      setSaveName("");
      return;
    }
    setSaveDir(dirOf(value));
    setSaveName(baseOf(value));
  }, [isSave, value]);

  const emitSave = useCallback(
    (d: string, n: string) => {
      const p = joinPath(d, n);
      // ★相対パスは親へ渡さない（＝「まだ決まっていない」= 空文字）。
      //   サーバは abspath をバックエンドの CWD に対して解くので、場所を
      //   選ばずに名前だけ打った "N" を通すと backend/N.facsws に書かれる。
      //   名前が空のときも joinPath が "" を返す（拡張子だけのファイルを作らない）。
      onChange(isAbsolutePath(p) ? p : "");
    },
    [onChange],
  );

  /** ディレクトリの中身を取りに行く。失敗したら出発点に戻して理由を出す。 */
  const go = useCallback(
    async (target: string) => {
      const p = stripTrailingSlash(target);
      if (!p) return;
      setBusy(true);
      setErr(null);
      setNotice(null);
      try {
        const res = await api.fs.list(p, exts);
        setEntries(res.entries ?? []);
        setDir(res.path ?? p);
        setView("list");
        if (res.truncated) {
          setNotice(`件数が多いので途中まで表示しています（${(res.entries ?? []).length} 件）。`);
        }
      } catch (e) {
        // USB が外れた・権限が無い など。他を選べるように出発点へ戻す。
        setErr(errText(e));
        setEntries([]);
        setView("roots");
      } finally {
        setBusy(false);
      }
    },
    [exts],
  );

  const loadRoots = useCallback(async () => {
    try {
      const res = await api.fs.roots();
      setRoots(res.roots ?? []);
    } catch (e) {
      setErr(errText(e));
      setRoots([]);
    }
  }, []);

  const openPicker = () => {
    if (disabled) return;
    setOpen(true);
    setManual(false);
    setErr(null);
    setNotice(null);
    void loadRoots();
    const start = isSave ? saveDir : startDirFor(value);
    if (start) void go(start);
    else setView("roots");
  };

  const close = () => {
    setOpen(false);
    setManual(false);
  };

  // Esc で閉じる / ピッカーの外をクリックしたら閉じる
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    const onDown = (e: MouseEvent) => {
      const el = boxRef.current;
      if (el && e.target instanceof Node && !el.contains(e.target)) close();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  /** ファイルを選んだ。 */
  const pickFile = (p: string) => {
    if (isSave) {
      // 上書き保存: 場所と名前の両方を入れる
      const d = dirOf(p);
      const n = baseOf(p);
      setSaveDir(d);
      setSaveName(n);
      emitSave(d, n);
      close();
      // ★保存では既存ファイルを選んでも**まだ書かない**（上書きの確認は
      //   ダイアログの「保存」ボタンで行う）。
      return;
    }
    onChange(p);
    close();
    onCommit?.();
  };

  /** いまのフォルダを選んだ。 */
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
    const p = stripTrailingSlash(manualText);
    if (!p) return;
    // ★相対パスは受けない。サーバは abspath を**バックエンドの CWD**に対して
    //   解決するので、`experiment_001` と打つと backend/experiment_001 を指してしまう
    //   （読込なら「見つからない」で済むが、保存は黙って別の場所に書かれる）。
    if (!isAbsolutePath(p)) {
      setErr("フルパスで入力してください（/ か ~/ で始まるパス）。");
      return;
    }
    if (isSave) {
      // ★保存モードの手打ちは2通りある。拡張子が付いていれば「完全パス」、
      //   付いていなければ「場所（フォルダ）だけ」。フォルダを貼ったのに
      //   最後の階層がファイル名に化ける、を防ぐ。
      if (looksLikeFile(p)) {
        const d = dirOf(p);
        const n = baseOf(p);
        setSaveDir(d);
        setSaveName(n);
        emitSave(d, n);
      } else {
        setSaveDir(p);
        emitSave(p, saveName);
      }
    } else {
      onChange(p);
    }
    close();
    if (!isSave) onCommit?.();
  };

  const shownValue = isSave ? saveDir : value;
  const canPickDir = mode === "dir" || mode === "both" || isSave;
  const canPickFile = mode === "file" || mode === "both" || isSave;

  const visible = entries.filter((e) =>
    e.kind === "file" ? canPickFile : true,
  );

  /** ボタンの字。保存モードで出しているのは**場所**なので常にフォルダ。 */
  const fieldIcon: IconName =
    isSave || !shownValue || !looksLikeFile(shownValue) ? "folder" : "file";

  /**
   * いま選ばれている行か。★開き直したときに「どれだったか」が分かるように
   *   印を出すだけ。クリックの意味は変えない。
   */
  const selPath = stripTrailingSlash(isSave ? saveDir : value);
  const isSel = (p: string) => !!selPath && stripTrailingSlash(p) === selPath;

  return (
    <div className="pathpicker" ref={boxRef} data-testid={testId}>
      <div className="pp-row">
        <button
          type="button"
          className="pp-field"
          disabled={disabled}
          title={shownValue || placeholder}
          onClick={() => (open ? close() : openPicker())}
          data-testid={testId ? `${testId}-open` : undefined}
        >
          <Icon name={fieldIcon} size={13} />
          {shownValue ? (
            /* ★パスは**内側の span ごしに**左を削る（.truncate-left の作法）。
               素のテキストに掛けると先頭の / が末尾に回って嘘のパスに見える。 */
            <span className="pp-val truncate-left">
              <span>{shortPath(shownValue)}</span>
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
            placeholder={namePlaceholder}
            aria-label="ファイル名"
            data-testid={testId ? `${testId}-name` : undefined}
            onChange={(e) => {
              setSaveName(e.target.value);
              emitSave(saveDir, e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                onCommit?.();
              }
            }}
          />
        )}
      </div>

      {open && (
        <div className="pp-pop" data-testid={testId ? `${testId}-pop` : undefined}>
          <div className="pp-head">
            <button
              type="button"
              className={view === "roots" && !manual ? "pp-mini sm on" : "pp-mini sm"}
              onClick={() => {
                setView("roots");
                setErr(null);
                setNotice(null);
                void loadRoots();
              }}
              title="出発点の一覧に戻る"
            >
              場所
            </button>
            <div className="pp-crumbs">
              {view === "list" && dir
                ? crumbs(dir).map((c) => (
                    <button
                      key={c.path}
                      type="button"
                      className="pp-crumb"
                      title={c.path}
                      onClick={() => void go(c.path)}
                    >
                      {c.label}
                    </button>
                  ))
                : null}
            </div>
            <button
              type="button"
              className={manual ? "pp-mini sm on" : "pp-mini sm"}
              aria-pressed={manual}
              onClick={() => {
                setManual((v) => !v);
                setManualText(value || dir);
              }}
              title="USB のパスを直接貼りたいとき"
            >
              パスを直接入力
            </button>
          </div>

          {err && (
            <div className="pp-err">
              <Icon name="warning" size={13} />
              <span>{err}</span>
            </div>
          )}
          {notice && (
            <div className="pp-note">
              <Icon name="warning" size={13} />
              <span>{notice}</span>
            </div>
          )}

          {manual ? (
            /* ★手打ちは「別のモードに入った」と見せる（面の色で切る）。
               既定の操作ではないが、USB のパスを貼る運用を壊さないために残す。 */
            <div className="pp-manual">
              <span className="eyebrow">パスを直接入力</span>
              <div className="pp-manual-row">
                <input
                  type="text"
                  value={manualText}
                  spellCheck={false}
                  autoFocus
                  placeholder="/Volumes/DATA/experiment_001"
                  data-testid={testId ? `${testId}-manual` : undefined}
                  onChange={(e) => setManualText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      applyManual();
                    }
                  }}
                />
                <button type="button" className="primary" onClick={applyManual}>
                  使う
                </button>
              </div>
              <span className="pp-manual-hint">
                <code>/</code> か <code>~/</code> で始まるフルパス。相対パスは受け付けません。
              </span>
            </div>
          ) : view === "roots" ? (
            <div className="pp-list">
              {ROOT_GROUPS.map((g) => {
                const items = roots.filter((r) => groupOf(r.kind) === g.label);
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
                        data-sel={isSel(r.path) ? "true" : undefined}
                        title={
                          r.available ? r.path : `${r.path}（見つかりません）`
                        }
                        onClick={() => void go(r.path)}
                      >
                        <span className="pp-ico">
                          <Icon name={rootIcon(r.kind)} size={13} />
                        </span>
                        <span className="pp-nm truncate">{r.label}</span>
                        <span className="pp-sub truncate">{r.path}</span>
                        {/* ★押せない理由を**行の中に**出す。一覧から消したり
                            opacity で潰したりすると、USB を挿し忘れたのか
                            そもそも無い場所なのか分からない。 */}
                        {!r.available && (
                          <span className="badge warn">見つかりません</span>
                        )}
                      </button>
                    ))}
                  </div>
                );
              })}
              {!roots.length && (
                <div className="pp-empty-msg">場所を取得できませんでした。</div>
              )}
            </div>
          ) : (
            <div className="pp-list">
              {busy && (
                <div className="pp-empty-msg">
                  <span className="spinner" />
                  読み込み中…
                </div>
              )}
              {!busy && !visible.length && (
                <div className="pp-empty-msg">ここには選べるものがありません。</div>
              )}
              {visible.map((e) => (
                <button
                  key={e.path + e.kind}
                  type="button"
                  className="pp-item"
                  data-sel={e.kind !== "parent" && isSel(e.path) ? "true" : undefined}
                  title={e.path}
                  onClick={() =>
                    e.kind === "file" ? pickFile(e.path) : void go(e.path)
                  }
                >
                  <span className="pp-ico">
                    <Icon name={entryIcon(e.kind)} size={13} />
                  </span>
                  <span className="pp-nm truncate">
                    {e.kind === "parent" ? ".. （上へ）" : e.name}
                  </span>
                  <span className="pp-sub truncate">
                    {e.kind === "file"
                      ? `${sizeText(e.size)}${e.mtime ? ` / ${mtimeText(e.mtime)}` : ""}`
                      : ""}
                  </span>
                </button>
              ))}
            </div>
          )}

          {!manual && canPickDir && view === "list" && dir && (
            <div className="pp-foot">
              {/* いまいるフォルダ。★内側の span ごしに左を削る（.truncate-left）。 */}
              <span className="pp-foot-path truncate-left" title={dir}>
                <span>{shortPath(dir, 44)}</span>
              </span>
              <button
                type="button"
                className="primary"
                data-testid={testId ? `${testId}-usedir` : undefined}
                onClick={() => pickDir(dir)}
              >
                このフォルダを使う
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
