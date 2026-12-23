/** 画像の見せ方の調整（チャネルごとの色・黒・白・ガンマ・平滑化）。 */
import type { ImageChannelDisplay, ImagesStatus } from "../../api/types.ts";
import { useImagesStore } from "../../store/images.ts";
import Icon from "../Icon.tsx";

/** チャネルごとの色・black / white・ガンマ・平滑化。 */
export function ChannelTuning({
  sampleId,
  status,
  displays,
}: {
  sampleId: string;
  status: ImagesStatus;
  displays: ImageChannelDisplay[];
}) {
  const setChannel = useImagesStore((s) => s.setChannel);
  const resetChannels = useImagesStore((s) => s.resetChannels);
  return (
    <div className="imgs-tune">
      {displays.map((d) => (
        <div key={d.slot} className={"imgs-tune-row" + (d.enabled ? "" : " off")}>
          <label className="chk" title="合成に入れる">
            <input
              type="checkbox"
              checked={d.enabled}
              onChange={(e) => setChannel(sampleId, d.slot, { enabled: e.target.checked })}
            />
            <span className="imgs-tune-name">{d.name}</span>
          </label>
          <input
            type="color"
            value={d.color}
            aria-label={`${d.name} の色`}
            onChange={(e) => setChannel(sampleId, d.slot, { color: e.target.value })}
          />
          <label className="imgs-tune-slider" title="黒点（全幅に対する割合）">
            <span className="eyebrow">黒</span>
            <input
              type="range"
              min={0}
              max={0.95}
              step={0.01}
              value={d.black}
              onChange={(e) => {
                const black = Number(e.target.value);
                setChannel(sampleId, d.slot, { black, white: Math.max(d.white, black + 0.05) });
              }}
            />
          </label>
          <label className="imgs-tune-slider" title="白点（全幅に対する割合）">
            <span className="eyebrow">白</span>
            <input
              type="range"
              min={0.05}
              max={1}
              step={0.01}
              value={d.white}
              onChange={(e) => {
                const white = Number(e.target.value);
                setChannel(sampleId, d.slot, { white, black: Math.min(d.black, white - 0.05) });
              }}
            />
          </label>
          <label className="imgs-tune-num" title="ガンマ（1 で直線。大きいほど暗い部分が持ち上がる）">
            <span className="eyebrow">γ</span>
            <input
              type="number"
              min={0.2}
              max={5}
              step={0.1}
              value={d.gamma}
              onChange={(e) => setChannel(sampleId, d.slot, { gamma: Math.max(0.1, Number(e.target.value) || 1) })}
            />
          </label>
          <label className="imgs-tune-num" title="平滑化（1 = なし）">
            <span className="eyebrow">平滑</span>
            <select
              value={d.smoothing}
              onChange={(e) => setChannel(sampleId, d.slot, { smoothing: Number(e.target.value) })}
            >
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n === 1 ? "なし" : n - 1}
                </option>
              ))}
            </select>
          </label>
        </div>
      ))}
      <div className="panel-actions">
        <span className="hint">
          {status.display_source === "fcs"
            ? "初期値は FCS に記録された FACSChorus の画像ウォールの設定"
            : "FCS に画像ウォールの設定が無いので既定の色"}
        </span>
        <button type="button" className="ghost sm" onClick={() => resetChannels(sampleId)}>
          <Icon name="reset" size={12} />
          初期値に戻す
        </button>
      </div>
    </div>
  );
}
