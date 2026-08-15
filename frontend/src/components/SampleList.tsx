/**
 * 左パネル: ファイル一覧。
 *
 * ★ファイル数 ≠ サンプル数（§1.3）。`duplicate_of` が立っている行には
 *   「重複」バッジを出し、統計の母数から外す必要があることを示す。
 */
import { useState } from "react";
import PathPicker from "./PathPicker.tsx";
import { useSessionStore, displayName, DEFAULT_DATA_DIR } from "../store/session.ts";
import { useDisplayStore } from "../store/display.ts";
import { useCompStore } from "../store/comp.ts";

export default function SampleList() {
  const samples = useSessionStore((s) => s.samples);
  const activeSampleId = useSessionStore((s) => s.activeSampleId);
  const loading = useSessionStore((s) => s.loading);
  const lastPath = useSessionStore((s) => s.lastPath);
  const setLastPath = useSessionStore((s) => s.setLastPath);
  const open = useSessionStore((s) => s.open);
  const close = useSessionStore((s) => s.close);
  const setActive = useSessionStore((s) => s.setActiveSample);
  const suggestAll = useDisplayStore((s) => s.suggestAll);
  const compKey = useCompStore((s) => s.compKey);
  const [recursive, setRecursive] = useState(true);

  const load = async () => {
    const path = lastPath.trim();
    if (!path) return;
    await open([path], recursive);
    const id = useSessionStore.getState().activeSampleId;
    if (id) await suggestAll(id, compKey);
  };

  const select = async (id: string) => {
    setActive(id);
    if (!Object.keys(useDisplayStore.getState().specs).length) {
      await suggestAll(id, compKey);
    }
  };

  return (
    <div className="samplelist">
      <div className="panel-head">ファイル</div>

      <div className="loadbox">
        {/* ★パスは手打ちではなくピッカーで選ぶ（フォルダ or .fcs）。
            「パスを直接入力」はピッカーの中に残してある。 */}
        <PathPicker
          mode="both"
          exts={[".fcs"]}
          value={lastPath}
          onChange={setLastPath}
          placeholder={DEFAULT_DATA_DIR}
          testId="load-path"
        />
        <div className="loadrow">
          <label className="chk">
            <input
              type="checkbox"
              checked={recursive}
              onChange={(e) => setRecursive(e.target.checked)}
            />
            再帰
          </label>
          <button onClick={() => void load()} disabled={loading}>
            {loading ? "読み込み中…" : "読み込む"}
          </button>
        </div>
        <div className="hint">フォルダまたは .fcs を選ぶ（元ファイルは読むだけ）</div>
      </div>

      <ul className="samples">
        {samples.map((s) => (
          <li
            key={s.sample_id}
            className={s.sample_id === activeSampleId ? "sel" : ""}
            onClick={() => void select(s.sample_id)}
          >
            <div className="row1">
              <span className="name">{displayName(s)}</span>
              {s.duplicate_of && (
                <span className="badge dup" title={`${s.duplicate_of} とデータ完全一致`}>
                  重複
                </span>
              )}
              {s.warnings.length > 0 && (
                <span className="badge warn" title={s.warnings.join("\n")}>
                  ⚠ {s.warnings.length}
                </span>
              )}
              <button
                className="x"
                title="破棄"
                onClick={(e) => {
                  e.stopPropagation();
                  void close(s.sample_id);
                }}
              >
                ×
              </button>
            </div>
            <div className="row2">
              {s.n_events.toLocaleString()} events / {s.channels.length}ch
              {s.spillover ? " / $SPILLOVER あり" : ""}
            </div>
            <div className="row3" title={s.path}>
              {s.path}
            </div>
          </li>
        ))}
        {!samples.length && !loading && (
          <li className="empty">まだ読み込んでいません</li>
        )}
      </ul>
    </div>
  );
}
