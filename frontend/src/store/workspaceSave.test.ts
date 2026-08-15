/**
 * ワークシート保存ダイアログの計算部分（store/workspaceSave.ts）。
 *
 * ★ここが壊れると、ユーザは「埋め込みあり / なし」をサイズで選べなくなる。
 *   固定すること:
 *     - 拡張子の補完（.fcsws.json）で元の入力を壊さない
 *     - サーバのキー名が違っても見積りを拾える（拾えないときは null で「—」）
 *     - サーバに見積りが無くても **概算で必ず数字を出す**
 *     - 埋め込みありは必ず「なし」より大きい（選択の意味が逆転しない）
 */
import { describe, expect, it } from "vitest";
import {
  WS_BUNDLE_SUFFIX,
  WS_SUFFIX,
  estimateLine,
  estimateLocally,
  formatFileSize,
  normalizeWsPath,
  pickEstimate,
} from "./workspaceSave.ts";

describe("normalizeWsPath", () => {
  it("拡張子が無ければ、埋め込みなし = .fcsws.json", () => {
    expect(normalizeWsPath("~/Desktop/exp002", false)).toBe(
      "~/Desktop/exp002" + WS_SUFFIX,
    );
    expect(normalizeWsPath("~/Desktop/exp002")).toBe("~/Desktop/exp002" + WS_SUFFIX);
  });

  it("拡張子が無ければ、埋め込みあり = .facsws（サーバの BUNDLE_EXT）", () => {
    // ★ここを .json のままにすると、サーバが勝手に .facsws へ付け替えて
    //   「ファイル名を変えた」という警告が毎回出る。
    expect(normalizeWsPath("~/Desktop/exp002", true)).toBe(
      "~/Desktop/exp002" + WS_BUNDLE_SUFFIX,
    );
  });

  it("ユーザが書いた拡張子は尊重する（二重に足さない）", () => {
    expect(normalizeWsPath("/tmp/a.fcsws.json", true)).toBe("/tmp/a.fcsws.json");
    expect(normalizeWsPath("/tmp/a.JSON", true)).toBe("/tmp/a.JSON");
    expect(normalizeWsPath("/tmp/a.facsws", false)).toBe("/tmp/a.facsws");
  });

  it("前後の空白は落とす。空文字は空文字のまま", () => {
    expect(normalizeWsPath("  /tmp/a.json  ")).toBe("/tmp/a.json");
    expect(normalizeWsPath("   ")).toBe("");
    expect(normalizeWsPath("")).toBe("");
  });
});

describe("formatFileSize", () => {
  it("B / KB / MB / GB まで出す（埋め込みは GB になりうる）", () => {
    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(2048)).toBe("2.0 KB");
    expect(formatFileSize(5 * 1024 ** 2)).toBe("5.0 MB");
    expect(formatFileSize(3 * 1024 ** 3)).toBe("3.00 GB");
  });

  it("不明（null / NaN / 負）は「—」", () => {
    expect(formatFileSize(null)).toBe("—");
    expect(formatFileSize(undefined)).toBe("—");
    expect(formatFileSize(Number.NaN)).toBe("—");
    expect(formatFileSize(-1)).toBe("—");
  });
});

describe("pickEstimate（サーバのキー名の揺れを吸収する）", () => {
  it("bytes_embedded / bytes_linked", () => {
    expect(pickEstimate({ bytes_embedded: 100, bytes_linked: 10 }, true)).toEqual({
      embedded: 100,
      linked: 10,
    });
  });

  it("embedded / linked（数値でも {bytes} でも）", () => {
    expect(pickEstimate({ embedded: 100, linked: 10 }, true)).toEqual({
      embedded: 100,
      linked: 10,
    });
    expect(
      pickEstimate({ embedded: { bytes: 100 }, linked: { bytes: 10 } }, true),
    ).toEqual({ embedded: 100, linked: 10 });
  });

  it("with_events / without_events", () => {
    expect(pickEstimate({ with_events: 7, without_events: 3 }, true)).toEqual({
      embedded: 7,
      linked: 3,
    });
  });

  it("bytes 1つしか返さない実装は、聞いた側に入れる", () => {
    expect(pickEstimate({ bytes: 42 }, true)).toEqual({ embedded: 42, linked: null });
    expect(pickEstimate({ bytes: 42 }, false)).toEqual({ embedded: null, linked: 42 });
  });

  it("読めない応答は両方 null（0 と誤解させない）", () => {
    expect(pickEstimate(null, true)).toEqual({ embedded: null, linked: null });
    expect(pickEstimate({}, true)).toEqual({ embedded: null, linked: null });
    expect(pickEstimate({ bytes_embedded: "たくさん" }, true).embedded).toBeNull();
    expect(pickEstimate({ bytes_embedded: -5 }, true).embedded).toBeNull();
  });

  // ★実測（.run/worksheet_check）: referenced_bytes=2,274 は「参照のみ ZIP」の
  //   大きさで、チェックを外して実際に書かれるプレーン JSON は 7,813 B だった。
  //   容器が違うのに ZIP の数字を出すと、桁で嘘をつくことになる。
  it("プレーン JSON で書くときの「埋め込みなし」は json_bytes を使う", () => {
    const res = { embedded_bytes: 3_126_035, referenced_bytes: 2_274, json_bytes: 7_028 };
    expect(pickEstimate(res, true, true)).toEqual({
      embedded: 3_126_035,
      linked: 7_028,
    });
    // 参照のみ ZIP（.facsws）で書くときは従来どおり referenced_bytes
    expect(pickEstimate(res, true, false)).toEqual({
      embedded: 3_126_035,
      linked: 2_274,
    });
  });

  it("json_bytes が無いサーバでは referenced_bytes に落ちる", () => {
    expect(pickEstimate({ embedded_bytes: 100, referenced_bytes: 10 }, true, true))
      .toEqual({ embedded: 100, linked: 10 });
  });
});

describe("estimateLocally（サーバに見積りが無いときの概算）", () => {
  const SAMPLES = [
    { n_events: 10_000, n_channels: 12 },
    { n_events: 250_000, n_channels: 12 },
  ];

  it("埋め込みなしは doc のサイズそのまま", () => {
    expect(estimateLocally(SAMPLES, 5_000).linked).toBe(5_000);
  });

  it("埋め込みありは「なし」より必ず大きい", () => {
    const e = estimateLocally(SAMPLES, 5_000);
    expect(e.embedded!).toBeGreaterThan(e.linked!);
  });

  it("イベント数 × チャネル数 × 4byte × base64(4/3) を足す", () => {
    const e = estimateLocally([{ n_events: 1_000, n_channels: 3 }], 0);
    expect(e.embedded).toBe(Math.round(1000 * 3 * 4 * (4 / 3)));
  });

  it("壊れた寸法（0・負・NaN）は数えない（落ちない）", () => {
    const e = estimateLocally(
      [
        { n_events: 0, n_channels: 12 },
        { n_events: -5, n_channels: 12 },
        { n_events: Number.NaN, n_channels: 12 },
        { n_events: 100, n_channels: 0 },
      ],
      1_000,
    );
    expect(e).toEqual({ embedded: 1_000, linked: 1_000 });
  });

  it("サンプルが無ければ doc のサイズだけ", () => {
    expect(estimateLocally([], 800)).toEqual({ embedded: 800, linked: 800 });
  });
});

describe("estimateLine（ダイアログの1行）", () => {
  it("必ず両方を並べる", () => {
    expect(estimateLine({ embedded: 1024, linked: 512 }, false)).toBe(
      "埋め込みあり 1.0 KB / 埋め込みなし 512 B",
    );
  });

  it("概算のときは「約」を付ける", () => {
    expect(estimateLine({ embedded: 1024, linked: 512 }, true)).toBe(
      "埋め込みあり 約 1.0 KB / 埋め込みなし 約 512 B",
    );
  });

  it("片方が不明なら「—」（「約 —」にはしない）", () => {
    expect(estimateLine({ embedded: null, linked: 512 }, true)).toBe(
      "埋め込みあり — / 埋め込みなし 約 512 B",
    );
  });
});
