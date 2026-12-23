/** ファイルやフォルダを画面に落として開く。 */
import { useEffect, useState } from "react";
import { openDropped, useDocumentStore } from "../store/document.ts";
import Icon from "./Icon.tsx";

/** 画面の中で行を引いて動かしているときは、ファイルではない。 */
const withFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");

export default function DropZone() {
  const [over, setOver] = useState(false);
  const free = useDocumentStore((s) => s.phase === "ready" && !s.busy && !s.dialog);

  useEffect(() => {
    const onOver = (e: DragEvent) => {
      if (!withFiles(e)) return;
      // 止めないと、ブラウザがそのファイルを開いて画面が消える
      e.preventDefault();
      e.dataTransfer!.dropEffect = free ? "copy" : "none";
      setOver(free);
    };
    const onLeave = (e: DragEvent) => {
      if (!e.relatedTarget) setOver(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!withFiles(e)) return;
      e.preventDefault();
      setOver(false);
      if (free) void openDropped(e.dataTransfer!);
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [free]);

  return over ? (
    <div className="dropzone">
      <Icon name="open" size={28} />
      開く
    </div>
  ) : null;
}
