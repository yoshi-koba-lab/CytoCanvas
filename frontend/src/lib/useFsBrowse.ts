/**
 * フォルダをたどる（GET /api/fs/roots と /api/fs/list）。
 * 開くダイアログ（OpenDialog）と場所ピッカー（PathPicker）が同じ手順を使う。
 */
import { useCallback, useRef, useState } from "react";
import api, { toAPIError } from "../api/client.ts";
import type { FsEntry, FsRoot } from "../api/types.ts";
import { stripTrailingSlash } from "../store/pathPicker.ts";

export interface FsBrowse {
  /** 出発点（最近使った場所・ボリューム・よく使う場所）。 */
  roots: FsRoot[];
  /** いま見ているフォルダ。空文字 = まだ選んでいない。 */
  dir: string;
  entries: FsEntry[];
  /** 件数が多くて途中までしか出ていない。 */
  truncated: boolean;
  busy: boolean;
  error: string | null;
  /** フォルダの中へ。読めなければ false（理由は error）。 */
  go: (path: string) => Promise<boolean>;
  loadRoots: () => Promise<void>;
  /** 出発点の一覧に戻る。 */
  leave: () => void;
  setError: (text: string | null) => void;
}

export function useFsBrowse(exts?: string[]): FsBrowse {
  const [roots, setRoots] = useState<FsRoot[]>([]);
  const [dir, setDir] = useState("");
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const extsRef = useRef(exts);
  extsRef.current = exts;
  /** 最後に頼んだものだけを画面に出す。 */
  const latest = useRef(0);

  const go = useCallback(async (path: string) => {
    const target = stripTrailingSlash(path);
    if (!target) return false;
    const n = ++latest.current;
    setBusy(true);
    setError(null);
    try {
      const res = await api.fs.list(target, extsRef.current);
      if (n !== latest.current) return true;
      setEntries(res.entries ?? []);
      setDir(res.path ?? target);
      setTruncated(res.truncated === true);
      return true;
    } catch (e) {
      if (n === latest.current) setError(toAPIError(e).userMessage);
      return false;
    } finally {
      if (n === latest.current) setBusy(false);
    }
  }, []);

  const loadRoots = useCallback(async () => {
    try {
      setRoots((await api.fs.roots()).roots ?? []);
    } catch (e) {
      setRoots([]);
      setError(toAPIError(e).userMessage);
    }
  }, []);

  const leave = useCallback(() => {
    latest.current += 1;
    setBusy(false);
    setDir("");
    setEntries([]);
    setTruncated(false);
    setError(null);
  }, []);

  return { roots, dir, entries, truncated, busy, error, go, loadRoots, leave, setError };
}
