/**
 * ワークシートの保存先と、FCS の中身も入れるかを決める。
 *
 * 既定は「入れる」（元の FCS が無くなっても開ける）。ファイルの大きさが桁で変わるので、
 * 両方の見積りを並べる。
 */
import { useEffect, useState } from "react";
import api from "../api/client.ts";
import type { WorkspaceEstimateResponse } from "../api/types.ts";
import { WORKSHEET_EXTS, host } from "../lib/host.ts";
import { saveTo, useDocumentStore } from "../store/document.ts";
import { baseOf, dirOf, isAbsolutePath, joinPath } from "../store/pathPicker.ts";
import { useSessionStore } from "../store/session.ts";
import {
  WS_BUNDLE_SUFFIX,
  WS_SUFFIX,
  formatFileSize,
  normalizeWsPath,
  switchWsSuffix,
} from "../store/workspaceSave.ts";
import Icon from "./Icon.tsx";
import PathPicker from "./PathPicker.tsx";

export default function SaveDialog() {
  const open = useDocumentStore((s) => s.dialog === "save");
  return open ? <Dialog /> : null;
}

/** 最初に入れておく場所と名前。名前は FCS のあるフォルダの名前にしておく。 */
function firstPath(workspacePath: string | null): string {
  if (workspacePath) return workspacePath;
  const dir = useDocumentStore.getState().start?.save_dir;
  if (!dir) return "";
  const sample = useSessionStore.getState().samples[0];
  return joinPath(dir, (sample && baseOf(dirOf(sample.path))) || "名称未設定");
}

function Dialog() {
  const status = useDocumentStore((s) => s.status);
  const busy = useDocumentStore((s) => s.busy !== null);
  const setDialog = useDocumentStore((s) => s.setDialog);
  const [embed, setEmbed] = useState(status?.workspace_embed ?? true);
  const [path, setPath] = useState(() => firstPath(status?.workspace_path ?? null));
  const [est, setEst] = useState<WorkspaceEstimateResponse | null>(null);
  const [estimating, setEstimating] = useState(true);
  const close = () => setDialog(null);

  useEffect(() => {
    let alive = true;
    void api.workspace
      .estimate()
      .then((r) => alive && setEst(r))
      .catch(() => undefined)
      .finally(() => alive && setEstimating(false));
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) setDialog(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, setDialog]);

  const target = normalizeWsPath(path, embed);
  const ready = !busy && !!target && isAbsolutePath(target);
  const missing = est?.missing ?? [];

  const submit = () => {
    if (ready) void saveTo(target, embed);
  };
  const choose = (on: boolean) => {
    setEmbed(on);
    // 入れ方を変えたら拡張子も合わせる（.facsws ⇔ .fcsws.json）
    setPath((p) => switchWsSuffix(p, on));
  };
  const pickNative = async () => {
    const p = await host?.savePath({
      defaultPath: target || `名称未設定${embed ? WS_BUNDLE_SUFFIX : WS_SUFFIX}`,
      extensions: [embed ? WS_BUNDLE_SUFFIX : WS_SUFFIX],
    });
    if (p) setPath(p);
  };

  const size = (bytes: number | undefined) =>
    estimating ? <span className="spinner" /> : formatFileSize(bytes);

  return (
    <div
      className="modal-back"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) close();
      }}
    >
      <div className="modal card" role="dialog" aria-modal="true" aria-label="ワークシートを保存">
        <div className="modal-head">
          <Icon name="save" size={16} />
          <h3>ワークシートを保存</h3>
          <button
            type="button"
            className="icon ghost"
            aria-label="閉じる"
            disabled={busy}
            onClick={close}
          >
            <Icon name="close" />
          </button>
        </div>

        <div className="modal-body">
          <div className="modal-row">
            <span className="eyebrow">保存先</span>
            {host ? (
              <button type="button" className="sv-native" onClick={() => void pickNative()}>
                <Icon name="folder" size={13} />
                <span className="truncate-left">
                  <span>{target || "場所と名前を選ぶ…"}</span>
                </span>
              </button>
            ) : (
              <PathPicker
                mode="save"
                exts={WORKSHEET_EXTS}
                value={path}
                onChange={setPath}
                disabled={busy}
                placeholder="場所を選ぶ"
                namePlaceholder="名前"
                onCommit={submit}
              />
            )}
          </div>

          {/* ★どこに書かれるかは省略せずに全部出す */}
          {!host && target && (
            <div className="sv-path">
              <Icon name="file" size={13} />
              <span className="sv-path-val">{target}</span>
            </div>
          )}

          <div className="modal-row">
            <span className="eyebrow">FCS の中身</span>
            <div className="sv-opts" role="radiogroup" aria-label="FCS の中身">
              <label className={embed ? "sv-opt on" : "sv-opt"}>
                <span className="sv-opt-head">
                  <input
                    type="radio"
                    name="ws-embed"
                    checked={embed}
                    disabled={busy}
                    onChange={() => choose(true)}
                  />
                  入れる
                </span>
                <span className="sv-opt-size">{size(est?.embedded_bytes)}</span>
                <span className="sv-opt-note">元のファイルが無くても開けます。</span>
              </label>
              <label className={embed ? "sv-opt" : "sv-opt on"}>
                <span className="sv-opt-head">
                  <input
                    type="radio"
                    name="ws-embed"
                    checked={!embed}
                    disabled={busy}
                    onChange={() => choose(false)}
                  />
                  入れない
                </span>
                <span className="sv-opt-size">{size(est?.json_bytes)}</span>
                <span className="sv-opt-note">元のファイルを動かすと開けなくなります。</span>
              </label>
            </div>
          </div>

          {embed && missing.length > 0 && (
            <div className="modal-warn">
              <Icon name="warning" size={14} />
              <span>
                元のファイルが見つからないので入れられません:{" "}
                {missing.map((m) => m.sample_id).join("、")}
              </span>
            </div>
          )}
        </div>

        <div className="modal-foot">
          <button type="button" onClick={close} disabled={busy}>
            取消
          </button>
          <button type="button" className="primary" onClick={submit} disabled={!ready}>
            保存
          </button>
        </div>
      </div>
    </div>
  );
}
