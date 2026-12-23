/**
 * サンプルの一覧。グループごとに畳め、⌘ / ⇧ で何本も選んでまとめて動かせる。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { SampleGroup, SampleMeta } from "../api/types.ts";
import { runCommand } from "../store/commands.ts";
import { isCompensated, useCompStore } from "../store/comp.ts";
import {
  dissolveGroup, makeGroup, moveToGroup, renameGroup, sampleSections,
} from "../store/sampleGroups.ts";
import { compensationOf, displayName, useSessionStore } from "../store/session.ts";
import Icon from "./Icon.tsx";
import { SAMPLES_TYPE } from "./plot/sampleDrop.ts";
import { PopMenu } from "./Menu.tsx";
import type { MenuEntry } from "./Menu.tsx";

/** 検索欄を出す本数。 */
const FIND_FROM = 9;

/** 同じ装置の全サンプルに共通の注意（装置の設定など）。1本ずつ印を付けても見分けに役立たない。 */
function sharedWarnings(samples: readonly SampleMeta[]): Map<string, Set<string>> {
  const by = new Map<string, SampleMeta[]>();
  for (const s of samples) {
    const k = s.cytometer ?? "";
    by.set(k, [...(by.get(k) ?? []), s]);
  }
  return new Map(
    [...by].map(([k, [first, ...rest]]) => [
      k,
      new Set(rest.length ? first!.warnings.filter((w) => rest.every((s) => s.warnings.includes(w))) : []),
    ]),
  );
}

const closeSamples = async (ids: readonly string[]) => {
  const { samples, close } = useSessionStore.getState();
  // 残らないなら、作業ごと閉じる（自動保存は残る）
  if (ids.length >= samples.length) return runCommand("new");
  for (const id of ids) await close(id);
};

type Popup =
  | { what: "samples"; x: number; y: number; ids: string[] }
  | { what: "group"; x: number; y: number; group: SampleGroup };

export default function SampleList() {
  const samples = useSessionStore((s) => s.samples);
  const activeId = useSessionStore((s) => s.activeSampleId);
  const setActive = useSessionStore((s) => s.setActiveSample);
  const comp = useCompStore();
  const { groups } = comp;

  const [find, setFind] = useState("");
  /** 何本も選んだとき。1本だけなら空。 */
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [popup, setPopup] = useState<Popup | null>(null);
  const [dragged, setDragged] = useState<string[] | null>(null);
  /** 落とす先のグループ。"" はグループなし。 */
  const [over, setOver] = useState<string | null>(null);
  const list = useRef<HTMLDivElement | null>(null);

  const words = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const sections = sampleSections(samples, groups).map((s) => ({
    ...s,
    key: s.group?.id ?? "",
    samples: words.length
      ? s.samples.filter((x) => words.every((w) => `${displayName(x)} ${x.path}`.toLowerCase().includes(w)))
      : s.samples,
  })).filter((s) => !words.length || s.samples.length);
  const isOpen = (key: string) => words.length > 0 || !folded.has(key);
  const visible = sections.flatMap((s) => (isOpen(s.key) ? s.samples.map((x) => x.sample_id) : []));

  const shared = useMemo(() => sharedWarnings(samples), [samples]);
  const anyComp = samples.some((s) => isCompensated(comp, s.sample_id));

  useEffect(() => {
    list.current?.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  }, [activeId]);
  // 閉じたサンプルは、選択から外す
  useEffect(() => {
    const ids = new Set(samples.map((s) => s.sample_id));
    setPicked((p) => ([...p].every((id) => ids.has(id)) ? p : new Set([...p].filter((id) => ids.has(id)))));
  }, [samples]);

  /** `from` から `to` までを選ぶ。 */
  const range = (from: string, to: string) => {
    const [a, b] = [visible.indexOf(from), visible.indexOf(to)];
    return a < 0 || b < 0 ? [to] : visible.slice(Math.min(a, b), Math.max(a, b) + 1);
  };
  const click = (id: string, e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
    const start = anchor.current ?? activeId ?? id;
    if (e.shiftKey) {
      setPicked(new Set(range(start, id)));
    } else if (e.metaKey || e.ctrlKey) {
      const next = new Set(picked.size ? picked : activeId ? [activeId] : []);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      setPicked(next.size > 1 ? next : new Set());
      anchor.current = id;
      return;
    } else {
      setPicked(new Set());
      anchor.current = id;
    }
    setActive(id);
  };
  const chosen = (id: string) => (picked.has(id) ? visible.filter((x) => picked.has(x)) : [id]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget || e.altKey) return;
    const i = visible.indexOf(activeId ?? "");
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: visible.length - 1 }[e.key];
    if (to !== undefined) {
      const id = visible[Math.max(0, Math.min(visible.length - 1, to))];
      if (id) click(id, { metaKey: false, ctrlKey: false, shiftKey: e.shiftKey });
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      setPicked(new Set(visible));
    } else if (e.key === "Escape" && picked.size) {
      setPicked(new Set());
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const group = async (ids: string[]) => {
    const id = await makeGroup(ids);
    setPicked(new Set());
    if (id) setRenaming(id);
  };
  const drop = (key: string) => {
    if (dragged) void moveToGroup(dragged, key || null);
    setDragged(null);
    setOver(null);
  };

  const menu = (p: Popup): MenuEntry[] => {
    if (p.what === "group") {
      return [
        { label: "名前を変える", icon: "pencil", run: () => setRenaming(p.group.id) },
        { label: "グループを解く", run: () => void dissolveGroup(p.group.id) },
      ];
    }
    const { ids } = p;
    const inGroup = groups.filter((g) => ids.some((id) => g.samples.includes(id)));
    const many = ids.length > 1 ? `（${ids.length}本）` : "";
    return [
      { label: `新しいグループにする${many}`, icon: "add", run: () => void group(ids) },
      ...groups.filter((g) => !ids.every((id) => g.samples.includes(id))).map((g) => ({
        label: `「${g.name}」に入れる`, run: () => void moveToGroup(ids, g.id),
      })),
      ...(inGroup.length ? [{ label: "グループから外す", run: () => void moveToGroup(ids, null) }] : []),
      "sep",
      { label: `閉じる${many}`, icon: "close", run: () => void closeSamples(ids) },
    ];
  };

  return (
    <div className="samplelist">
      {samples.length >= FIND_FROM && (
        <div className="sl-find">
          <Icon name="search" size={13} />
          <input
            type="text"
            value={find}
            placeholder="検索"
            aria-label="サンプルを検索"
            spellCheck={false}
            onChange={(e) => setFind(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || !find) return;
              e.stopPropagation();
              setFind("");
            }}
          />
          {find && (
            <button type="button" className="icon xs ghost" aria-label="検索をやめる" onClick={() => setFind("")}>
              <Icon name="close" size={11} />
            </button>
          )}
        </div>
      )}
      <div
        ref={list}
        className="samples"
        role="listbox"
        aria-label="サンプル"
        aria-multiselectable="true"
        tabIndex={0}
        onKeyDown={onKey}
      >
        {sections.map((sec) => (
          <div
            key={sec.key}
            className={over === sec.key ? "sl-sec drop" : "sl-sec"}
            role="group"
            aria-label={sec.group?.name ?? "グループなし"}
            onDragOver={(e) => {
              if (!dragged) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              setOver(sec.key);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null);
            }}
            onDrop={(e) => {
              if (!dragged) return;
              e.preventDefault();
              drop(sec.key);
            }}
          >
            {groups.length > 0 && (
              <GroupHead
                group={sec.group}
                count={sec.samples.length}
                open={isOpen(sec.key)}
                renaming={!!sec.group && renaming === sec.group.id}
                onToggle={() => setFolded((f) => {
                  const next = new Set(f);
                  if (!next.delete(sec.key)) next.add(sec.key);
                  return next;
                })}
                onRename={(on) => setRenaming(on ? sec.group!.id : null)}
                onMenu={(at) => sec.group && setPopup({ what: "group", group: sec.group, ...at })}
              />
            )}
            {isOpen(sec.key) && sec.samples.map((s) => {
              const id = s.sample_id;
              const own = s.warnings.filter((w) => !shared.get(s.cytometer ?? "")?.has(w));
              // ほかのサンプルには掛かっているのに、これだけ掛かっていない
              if (anyComp && !isCompensated(comp, id) && compensationOf(s)?.state !== "compensated") {
                own.push("補正が掛かっていません");
              }
              return (
                <div
                  key={id}
                  className={`sl-row${id === activeId ? " sel" : ""}${picked.has(id) ? " picked" : ""}`}
                  role="option"
                  aria-selected={id === activeId || picked.has(id)}
                  title={s.path}
                  draggable
                  onDragStart={(e) => {
                    setDragged(chosen(id));
                    e.dataTransfer.effectAllowed = "copyMove"; // 図へ落とせば重ね描き、グループへ落とせば移動
                    e.dataTransfer.setData(SAMPLES_TYPE, JSON.stringify(chosen(id)));
                    e.dataTransfer.setData("text/plain", displayName(s));
                  }}
                  onDragEnd={() => {
                    setDragged(null);
                    setOver(null);
                  }}
                  onClick={(e) => click(id, e)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    const ids = chosen(id);
                    if (ids.length === 1) click(id, { metaKey: false, ctrlKey: false, shiftKey: false });
                    setPopup({ what: "samples", ids, x: e.clientX, y: e.clientY });
                  }}
                >
                  <span className="sl-name truncate">{displayName(s)}</span>
                  {own.length > 0 && (
                    <span className="sl-warn" role="img" aria-label="注意" title={own.join("\n")}>
                      <Icon name="warning" size={12} />
                    </span>
                  )}
                  {s.duplicate_of && (
                    <span className="badge err" title={`${s.duplicate_of} と中身が同じ`}>重複</span>
                  )}
                  <span className="sl-n">{s.n_events.toLocaleString()}</span>
                  <button
                    type="button"
                    className="icon xs ghost sl-x"
                    title="このサンプルを閉じる"
                    aria-label={`${displayName(s)} を閉じる`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void closeSamples([id]);
                    }}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {picked.size > 1 && (
        <div className="sl-picked">
          {picked.size} 本
          <span className="spacer" />
          <button type="button" className="sm" onClick={() => void group(visible.filter((x) => picked.has(x)))}>
            グループにする
          </button>
          <button type="button" className="icon sm ghost" aria-label="選択をやめる" onClick={() => setPicked(new Set())}>
            <Icon name="close" size={12} />
          </button>
        </div>
      )}
      {popup && (
        <PopMenu
          at={popup} items={menu(popup)} keep=".sl-more" onClose={() => setPopup(null)}
          ariaLabel={popup.what === "group" ? popup.group.name : "サンプル"}
        />
      )}
    </div>
  );
}

interface GroupHeadProps {
  group: SampleGroup | null;
  count: number;
  open: boolean;
  renaming: boolean;
  onToggle: () => void;
  onRename: (on: boolean) => void;
  onMenu: (at: { x: number; y: number }) => void;
}

function GroupHead({ group, count, open, renaming, onToggle, onRename, onMenu }: GroupHeadProps) {
  const [name, setName] = useState("");
  useEffect(() => setName(group?.name ?? ""), [group, renaming]);
  if (group && renaming) {
    const save = () => {
      void renameGroup(group.id, name);
      onRename(false);
    };
    return (
      <div className="sl-group">
        <input
          autoFocus
          type="text"
          value={name}
          aria-label="グループの名前"
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setName(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") save();
            if (e.key === "Escape") onRename(false);
          }}
        />
      </div>
    );
  }
  return (
    <div
      className="sl-group"
      onClick={onToggle}
      onDoubleClick={() => group && onRename(true)}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <Icon name="chevron-right" size={11} className={open ? "sl-fold open" : "sl-fold"} />
      <span className="truncate">{group?.name ?? "グループなし"}</span>
      {group?.own_comp && <span title="このグループだけの補正"><Icon name="comp" size={12} /></span>}
      <span className="sl-n">{count}</span>
      {group && (
        <button
          type="button"
          className="icon xs ghost sl-more"
          aria-label={`${group.name} のメニュー`}
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            onMenu({ x: r.left, y: r.bottom + 4 });
          }}
        >
          <Icon name="more" size={12} />
        </button>
      )}
    </div>
  );
}
