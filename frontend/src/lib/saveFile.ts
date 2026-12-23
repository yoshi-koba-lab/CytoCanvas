/** 作ったファイルを渡す。ブラウザは自分の決まりで保存し、Mac アプリは保存先を尋ねる。 */
import { host } from "./host.ts";

type Outcome = { name: string | null; failed: boolean };

/** 保存先を選んでいる途中のもの（渡した URL ごと）。 */
const waiting = new Map<string, (outcome: Outcome) => void>();
host?.onExported((url, name, failed) => waiting.get(url)?.({ name, failed }));

/**
 * 保存して、付いた名前を返す。取り消したら null。
 * ブラウザは結果を教えないので、すぐに `name` を返す。
 */
export async function saveFile(blob: Blob, name: string): Promise<string | null> {
  const url = URL.createObjectURL(blob);
  try {
    const outcome = host && new Promise<Outcome>((done) => waiting.set(url, done));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (!outcome) return name;
    const { name: saved, failed } = await outcome;
    if (failed) throw new Error("保存先に書き込めませんでした。空き容量と、書き込みの許可を確かめてください。");
    return saved;
  } finally {
    waiting.delete(url);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
