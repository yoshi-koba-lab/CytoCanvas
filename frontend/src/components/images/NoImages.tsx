/** 画像の出所の説明と、画像が見つからないときに場所を決める欄。 */
import { useState } from "react";
import type { ImagesStatus } from "../../api/types.ts";
import { useImagesStore } from "../../store/images.ts";
import { useUIStore } from "../../store/ui.ts";
import Icon from "../Icon.tsx";
import PathPicker from "../PathPicker.tsx";

const KIND_LABEL: Record<string, string> = {
  "tiff-folder": "抽出 TIFF",
  "tiff-zip": "抽出 TIFF（zip）",
  cvw: "CVW（近似）",
};

/** 出所の種類・近似の断り・FCS との突き合わせ・問題点。 */
export function SourceNotes({ status }: { status: ImagesStatus }) {
  const wp = status.waveform_present;
  return (
    <div className="imgs-notes">
      <span className="imgs-src" title={status.path}>
        <Icon name="cells" size={12} />
        {KIND_LABEL[status.kind ?? ""] ?? status.kind} ・ {(status.n_images ?? 0).toLocaleString()} 枚
        {status.display_source === "fcs" ? " ・ 表示は FACSChorus の設定" : ""}
      </span>
      {status.approximate && (
        <div className="imgs-note warn">
          <Icon name="warning" size={12} />
          CVW を直接読んだ近似の画像です（BD の Image Extractor の画像とは一致しません）。
          図にするときは抽出 TIFF を使ってください。
        </div>
      )}
      {wp && (wp.only_flag > 0 || wp.only_image > 0) && (
        <div className="imgs-note warn">
          <Icon name="warning" size={12} />
          FCS の WaveformPresent と画像が合いません（印だけ {wp.only_flag.toLocaleString()} 件 /
          画像だけ {wp.only_image.toLocaleString()} 件）。番号の対応がずれている可能性があります。
        </div>
      )}
      {(status.problems ?? []).map((p) => (
        <div key={p} className="imgs-note">
          <Icon name="info" size={12} />
          {p}
        </div>
      ))}
    </div>
  );
}

/** 画像が見つからないとき: どこに何を置けばよいか・手で指定・探し直す。 */
export function NoImages({
  sampleId,
  status,
  error,
}: {
  sampleId: string;
  status: ImagesStatus | null;
  error: string | null;
}) {
  const attach = useImagesStore((s) => s.attach);
  const load = useImagesStore((s) => s.load);
  const pushError = useUIStore((s) => s.pushError);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const failed = (status?.candidates ?? []).filter((c) => c.error);

  const doAttach = async () => {
    if (!path.trim()) return;
    setBusy(true);
    try {
      await attach(sampleId, path.trim());
    } catch (e) {
      pushError(e, "画像の出所の指定");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="imgs imgs-empty">
      <p className="hint">
        このサンプルには細胞の画像が見つかりません。BD FACSDiscover S8 / A8 の画像は FCS とは別のファイルです。
        FCS と同じ場所に次のどれかを置くと自動で見つけます。
      </p>
      <ul className="imgs-howto">
        <li>
          <b>抽出 TIFF のフォルダ</b>（<code>&lt;FCS名&gt;_images_…</code>）— BD CellView Image Extractor が書くもの
        </li>
        <li>
          その <b>zip</b>（展開しなくてよい）
        </li>
        <li>
          <b>.cvw</b>（FACSChorus の波形ファイル。近似の表示になる）
        </li>
      </ul>
      <p className="hint">
        ★Image Extractor は変換後に .cvw を削除します（読み取り専用にしておけば残ります）。先にバックアップを。
      </p>
      {(error || failed.length > 0) && (
        <div className="imgs-note err">
          {error && <div>{error}</div>}
          {failed.map((c) => (
            <div key={c.path} title={c.path}>
              {KIND_LABEL[c.kind] ?? c.kind}: {c.error}
            </div>
          ))}
        </div>
      )}
      <div className="imgs-attach">
        <PathPicker
          mode="both"
          exts={[".zip", ".cvw"]}
          value={path}
          onChange={setPath}
          placeholder="画像のフォルダ・zip・.cvw を選ぶ"
          onCommit={() => void doAttach()}
        />
        <div className="panel-actions">
          <button type="button" className="primary sm" disabled={!path.trim() || busy} onClick={() => void doAttach()}>
            {busy ? <span className="spinner" /> : <Icon name="cells" size={12} />}
            この画像を使う
          </button>
          <button type="button" className="ghost sm" disabled={busy} onClick={() => void load(sampleId, true)}>
            <Icon name="reset" size={12} />
            探し直す
          </button>
        </div>
      </div>
    </div>
  );
}
