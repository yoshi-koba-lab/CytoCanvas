/** 画面に落とされたものの中身を調べる（ブラウザのとき。アプリは在り処がそのまま分かる）。 */
import { OPEN_EXTS } from "./host.ts";

const wanted = (name: string) =>
  !name.startsWith(".") && OPEN_EXTS.some((e) => name.toLowerCase().endsWith(e));

/** FCS から書き出した画像のフォルダ。何十万枚もあるので中は見ない（core/cellview.py と同じ）。 */
const isImageFolder = (name: string) => name.includes("_images_") || name.endsWith("_images");

const children = (dir: FileSystemDirectoryEntry) =>
  new Promise<FileSystemEntry[]>((resolve, reject) => {
    const reader = dir.createReader();
    const all: FileSystemEntry[] = [];
    // 1回に100件までしか返ってこない
    const more = () => reader.readEntries((part) => {
      if (!part.length) resolve(all);
      else {
        all.push(...part);
        more();
      }
    }, reject);
    more();
  });

const byName = (a: FileSystemEntry, b: FileSystemEntry) =>
  a.name.localeCompare(b.name, "ja", { numeric: true });

/** 開けるファイルを並べる。フォルダは中まで見る。 */
export async function filesIn(entries: readonly FileSystemEntry[]): Promise<File[]> {
  const out: File[] = [];
  for (const e of [...entries].sort(byName)) {
    if (e.isDirectory) {
      if (e.name.startsWith(".") || isImageFolder(e.name)) continue;
      out.push(...await filesIn(await children(e as FileSystemDirectoryEntry)));
    } else if (wanted(e.name)) {
      out.push(await new Promise<File>((ok, ng) => (e as FileSystemFileEntry).file(ok, ng)));
    }
  }
  return out;
}

/** ★イベントの処理が終わると読めなくなるので、すぐに取り出しておく。 */
export function takeDropped(data: DataTransfer): { files: File[]; entries: FileSystemEntry[] } {
  return {
    files: [...data.files],
    entries: [...data.items].flatMap((i) => {
      const e = i.kind === "file" ? i.webkitGetAsEntry() : null;
      return e ? [e] : [];
    }),
  };
}

export const onlyWanted = (files: readonly File[]) => files.filter((f) => wanted(f.name));
