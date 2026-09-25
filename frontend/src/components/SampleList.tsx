/**
 * 左パネル: ファイル一覧。
 *
 * ★ファイル数 ≠ サンプル数（§1.3）。`duplicate_of` が立っている行には
 *   「重複」バッジを出し、統計の母数から外す必要があることを示す。
 * ★見出し（「ファイル」）と件数は App.tsx のペイン開閉ハンドルが持っている。
 *   ここで別の見出しを立てると、22px のレールに畳んだときに二重になる。
 * ★`.samples li` / `.samples li.empty` / `.samples li .name` /
 *   `.loadbox button` は採寸スクリプト（.run/）が掴む選択子。
 *   見た目を変えても、この骨組みとクラス名は動かさない。
 */
import { useState } from "react";
import PathPicker from "./PathPicker.tsx";
import Icon from "./Icon.tsx";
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
          <button className="primary" onClick={() => void load()} disabled={loading}>
            {loading ? <span className="spinner" /> : <Icon name="folder" size={13} />}
            {loading ? "読み込み中…" : "読み込む"}
          </button>
        </div>
        <div className="hint">フォルダまたは .fcs を選ぶ（元ファイルは読むだけ）</div>
      </div>

      <ul className="samples">
        {samples.map((s) => {
          const sel = s.sample_id === activeSampleId;
          return (
            <li
              key={s.sample_id}
              className={sel ? "sel" : ""}
              /* ★行そのものを操作対象にする。キーボードでも選べるようにしておく
                 （中の「破棄」ボタンは stopPropagation で行選択と分ける）。 */
              tabIndex={0}
              aria-current={sel ? "true" : undefined}
              onClick={() => void select(s.sample_id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  void select(s.sample_id);
                }
              }}
            >
              <div className="row1">
                <span className="name" title={displayName(s)}>
                  {displayName(s)}
                </span>
                {/* ★警告は点で示す。件数は残す（1件と5件で対応が変わる）。
                    ⚠ の絵文字はフォント依存で大きさが揃わないので使わない。
                    6px の点だけだとマウスで tooltip に当てられないため、
                    バッジに包んで当たり判定を広げる。 */}
                {s.warnings.length > 0 && (
                  <span className="badge warn" title={s.warnings.join("\n")}>
                    <span className="dot warn" />
                    {s.warnings.length}
                  </span>
                )}
                {s.duplicate_of && (
                  <span className="badge err" title={`${s.duplicate_of} とデータ完全一致`}>
                    重複
                  </span>
                )}
                <button
                  className="x"
                  title="破棄"
                  aria-label={`${displayName(s)} を破棄`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void close(s.sample_id);
                  }}
                >
                  <Icon name="close" size={11} />
                </button>
              </div>
              <div className="row2">
                <span className="badge" title="イベント数">
                  <span className="mono">{s.n_events.toLocaleString()}</span> events
                </span>
                <span className="badge" title="チャネル数">
                  <span className="mono">{s.channels.length}</span> ch
                </span>
                {s.spillover && (
                  <span className="badge accent" title="FCS に $SPILLOVER が入っている">
                    $SPILLOVER
                  </span>
                )}
              </div>
              <div className="row3" title={s.path}>
                {s.path}
              </div>
            </li>
          );
        })}
        {!samples.length && !loading && (
          <li className="empty">まだ読み込んでいません</li>
        )}
      </ul>
    </div>
  );
}
