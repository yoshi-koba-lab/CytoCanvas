/**
 * ゲート階層ツリー（%parent / %total 付き）。
 *
 * ★comp_key の不整合警告（§3.1）:
 *   補正行列を変えると analysis space が変わるのでゲートは **正当に動く**。
 *   動くこと自体はバグではないが実験者が気づく必要があるので、
 *   `compKeyMismatches()`（蛍光軸を含むゲートだけを拾う）でバッジを出す。
 *   scatter だけのゲート（P1 = FSC-A×SSC-A、P2 = SSC-W×SSC-H）は対象外。
 *
 * ★`applies_to` がそのサンプルを含まないゲートは counts に現れない。
 *   0% ではなく「未適用」として灰色で出す。
 *
 * 作図ツールの選択は GateLayer.tsx の `useGateEditStore` を共有する
 * （プロット上のパレットとここのボタンは同じ状態を指す）。
 */
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { Gate, GateCounts } from "../api/types.ts";
import { compKeyMismatches, deleteCascadeOf, useGateStore } from "../store/gates.ts";
import { useCompStore } from "../store/comp.ts";
import { useDisplayStore } from "../store/display.ts";
import { useSessionStore, fluorNames } from "../store/session.ts";
import { useUIStore } from "../store/ui.ts";
import {
  GATE_COLORS,
  TOOL_LABELS,
  commitGate,
  createGate,
  descendantsOf,
  gateColorOf,
  nextGateId,
  nextGateName,
  quadrantGroupIds,
  refreshGateCounts,
  refreshGateCountsIfStale,
  removeGate,
  useGateEditStore,
} from "./GateLayer.tsx";
import type { GateTool } from "./GateLayer.tsx";
// ★「有限なら数字・無ければ —」は lib/format.ts が唯一の定義。ここで作り直さない。
import { DASH, pct } from "../lib/format.ts";

export interface GateTreeProps {
  /** 統計を表示する対象サンプル。null なら件数を出さず木だけ描く。 */
  sampleId: string | null;
  /**
   * ゲートを**選んだ**（木の行をクリックした）。
   * ★これは選択であって「表示の切り替え」ではない。ワークシートでは
   *   表示中の母集団はタイルが持っているので、ここで表示を動かしてはいけない
   *   （行の太字 = 表示中 / 帯 = 選択中 と、この木自身が2つを描き分けている）。
   */
  onSelect?: (gateId: string | null) => void;
  /**
   * その母集団を**表示**する（「この母集団を表示」ボタン・表示中のゲートを
   * 消したときの後始末）。★呼び先がどこに出すかを決める（単一プロットなら
   * display ストア、ワークシートなら選択中のタイル）。無ければボタンは出さない。
   */
  onShow?: (gateId: string | null) => void;
}

const CSS = `
.gtree { padding: 6px 0 14px; font-size: 12px; }
.gtree .sec { padding: 6px 10px; border-bottom: 1px solid var(--line); }
.gtree .sec.tight { padding: 4px 10px; }
.gtree .toolrow { display: flex; flex-wrap: wrap; gap: 3px; align-items: center; }
.gtree .toolbtn { padding: 2px 7px; font-size: 11.5px; }
.gtree .toolbtn.sel { background: var(--accent); color: #fff; border-color: var(--accent); }
.gtree .warnbox {
  margin: 6px 10px; padding: 5px 7px; font-size: 11px; line-height: 1.5;
  background: #fff9ee; border: 1px solid #ecc98a; border-radius: 4px; color: var(--warn);
}
.gtree .rows { }
.gtree .row {
  display: flex; align-items: center; gap: 5px;
  padding: 3px 8px 3px 4px; border-bottom: 1px solid #f1f3f5;
  cursor: pointer; white-space: nowrap;
}
.gtree .row:hover { background: #f2f6fa; }
.gtree .row.sel { background: #e6eef6; box-shadow: inset 3px 0 0 var(--accent); }
.gtree .row.shown { font-weight: 600; }
.gtree .row.na { color: #9aa0a6; }
.gtree .row.drop { background: #dff0e0; box-shadow: inset 0 -2px 0 #1e7a3c; }
.gtree .tw { width: 12px; text-align: center; color: var(--muted); flex: none; font-size: 9px; }
.gtree .sw { width: 9px; height: 9px; border-radius: 2px; flex: none; border: 1px solid rgba(0,0,0,.2); }
.gtree .nm { flex: 1; overflow: hidden; text-overflow: ellipsis; }
.gtree .nm input { width: 100%; font: inherit; }
.gtree .num { font-variant-numeric: tabular-nums; color: #333; flex: none; }
.gtree .pct { font-variant-numeric: tabular-nums; color: var(--muted); flex: none; width: 54px; text-align: right; }
.gtree .tag {
  font-size: 9.5px; padding: 0 4px; border-radius: 7px; border: 1px solid var(--line);
  color: var(--muted); flex: none;
}
.gtree .tag.warn { background: #fff4e0; border-color: #ecc98a; color: var(--warn); }
.gtree .tag.bool { background: #eef2f6; border-color: #c3d0dc; color: var(--accent); }
.gtree .detail { padding: 8px 10px; border-top: 1px solid var(--line); background: #fafbfc; }
.gtree .detail .r { display: flex; align-items: center; gap: 6px; margin-bottom: 5px; }
.gtree .detail label { color: var(--muted); width: 46px; flex: none; }
.gtree .detail input[type="text"] { flex: 1; }
.gtree .swatches { display: flex; gap: 3px; }
.gtree .swatches button { width: 15px; height: 15px; padding: 0; border-radius: 3px; }
.gtree .boolpick { max-height: 132px; overflow: auto; border: 1px solid var(--line); border-radius: 4px; padding: 3px 5px; }
.gtree .boolpick label { display: flex; align-items: center; gap: 5px; padding: 1px 0; }
.gtree .muted { color: var(--muted); font-size: 11px; }
`;

export default function GateTree({ sampleId, onSelect, onShow }: GateTreeProps) {
  const gates = useGateStore((s) => s.gates);
  const counts = useGateStore((s) => s.counts);
  const busy = useGateStore((s) => s.busy);
  const selectedGateId = useGateStore((s) => s.selectedGateId);
  const selectGate = useGateStore((s) => s.select);
  const compKey = useCompStore((s) => s.compKey);
  const samples = useSessionStore((s) => s.samples);
  const plotGateId = useDisplayStore((s) => s.plot.gateId);
  const push = useUIStore((s) => s.push);

  const tool = useGateEditStore((s) => s.tool);
  const setTool = useGateEditStore((s) => s.setTool);
  const showAll = useGateEditStore((s) => s.showAll);
  const setShowAll = useGateEditStore((s) => s.setShowAll);

  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropId, setDropId] = useState<string | "__root__" | null>(null);
  const [boolOpen, setBoolOpen] = useState(false);
  const [boolOp, setBoolOp] = useState<"and" | "or" | "not">("and");
  const [boolPicked, setBoolPicked] = useState<Set<string>>(new Set());
  const [boolNeg, setBoolNeg] = useState<Set<string>>(new Set());

  const sample = samples.find((s) => s.sample_id === sampleId) ?? null;
  const fluor = useMemo(() => new Set(fluorNames(sample)), [sample]);

  const mismatched = useMemo(
    () => compKeyMismatches(gates, compKey, fluor),
    [gates, compKey, fluor],
  );
  const mismatchedIds = useMemo(
    () => new Set(mismatched.map((g) => g.id)),
    [mismatched],
  );

  const countsHere: Record<string, GateCounts> = sampleId
    ? (counts[sampleId] ?? {})
    : {};

  // ゲート木ができた／サンプルや補正が変わったら件数を取り直す。
  // ★補正行列を変えると analysis space が変わるのでゲートは正当に動く（§3.1）。
  //   実体は GateLayer 側のモジュールガード付きヘルパ（二重取得しない）。
  useEffect(() => {
    refreshGateCountsIfStale();
  }, [gates, samples, compKey]);

  const childrenMap = useMemo(() => {
    const m = new Map<string, Gate[]>();
    for (const g of gates) {
      const p = g.parent ?? "__root__";
      const arr = m.get(p);
      if (arr) arr.push(g);
      else m.set(p, [g]);
    }
    return m;
  }, [gates]);

  const appliesHere = (g: Gate): boolean => {
    const a = g.applies_to;
    if (!a || a === "all") return true;
    if (Array.isArray(a)) return sampleId ? a.includes(sampleId) : false;
    return a === sampleId;
  };

  const pick = (id: string | null) => {
    selectGate(id);
    onSelect?.(id);
  };

  const startRename = (g: Gate) => {
    setRenaming(g.id);
    setDraftName(g.name);
  };

  const finishRename = async () => {
    const id = renaming;
    setRenaming(null);
    if (!id) return;
    const g = gates.find((x) => x.id === id);
    const name = draftName.trim();
    if (!g || !name || name === g.name) return;
    // 名前だけの変更なので comp_key は刻み直さない（警告を消してはいけない）
    await commitGate({ ...g, name }, false);
  };

  const reparent = async (childId: string, newParent: string | null) => {
    const g = gates.find((x) => x.id === childId);
    if (!g) return;
    if ((g.parent ?? null) === newParent) return;
    if (newParent && (newParent === childId || descendantsOf(gates, childId).has(newParent))) {
      push("warning", "自分の子孫を親にはできません。");
      return;
    }
    await commitGate({ ...g, parent: newParent }, false);
  };

  const doDelete = async (g: Gate) => {
    // ★四分割ゲートは **十字ごと（4枚まとめて）** 消える（GateLayer の removeGate）。
    //   確認文にもそう出す。「1 枚削除します」と聞いて 4 枚消えるのは嘘になるし、
    //   3枚だけ残った十字は「排他かつ網羅」という意味を失う。
    //   文言は GateLayer 側の Delete キーの確認と揃えてある。
    // ★数えるのは **deleteCascadeOf**（親子だけでなく boolean ゲートの
    //   operand 参照もたどる）。descendantsOf は親子しか見ないので、
    //   B = NOT P のような依存を数え落として「1枚」と言いながら2枚消える。
    //   （親の付け替えの循環チェックは親子だけで正しいので、あちらは変えない。）
    const group = quadrantGroupIds(gates, g.id);
    const doomed = new Set<string>();
    for (const id of group) for (const k of deleteCascadeOf(gates, id)) doomed.add(k);
    for (const id of group) doomed.delete(id); // 仲間は「子」ではない
    const kids = doomed.size;
    const what =
      group.length > 1
        ? `四分割ゲート「${g.name}」を含む十字の ${group.length} 枚`
        : `ゲート「${g.name}」`;
    const msg = kids
      ? `${what}と子ゲート ${kids} 個を削除します。よろしいですか？`
      : `${what}を削除します。よろしいですか？`;
    if (!window.confirm(msg)) return;
    // ★消える母集団を表示していたら全イベントに戻す。十字の仲間と子孫も
    //   一緒に消えるので、g.id だけを見ると「消えたゲートを表示したまま」になる。
    if (plotGateId && (group.includes(plotGateId) || doomed.has(plotGateId))) {
      onShow?.(null);
    }
    await removeGate(g.id);
  };

  const makeBoolean = async () => {
    const ops = gates.filter((g) => boolPicked.has(g.id));
    if (boolOp === "not" && ops.length !== 1) {
      push("warning", "NOT は1つのゲートを選んでください。");
      return;
    }
    if (boolOp !== "not" && ops.length < 2) {
      push("warning", `${boolOp.toUpperCase()} は2つ以上のゲートを選んでください。`);
      return;
    }
    // 親は operand が共通の親を持つならそれ、違えばルート
    const parents = new Set(ops.map((g) => g.parent ?? "__root__"));
    const parent = parents.size === 1 ? (ops[0].parent ?? null) : null;
    const operands = ops.map((g) => (boolNeg.has(g.id) ? `!${g.id}` : g.id));
    const sym = boolOp === "and" ? " AND " : boolOp === "or" ? " OR " : "NOT ";
    const label =
      boolOp === "not"
        ? `NOT ${ops[0].name}`
        : ops.map((g) => (boolNeg.has(g.id) ? `NOT ${g.name}` : g.name)).join(sym);
    const gate: Gate = {
      id: nextGateId(gates),
      name: label.length > 40 ? `${nextGateName(gates, "B")}` : label,
      parent,
      type: "boolean",
      channels: [],
      op: boolOp,
      operands,
      applies_to: "all",
      space: "analysis",
      color: GATE_COLORS[gates.length % GATE_COLORS.length],
    };
    await createGate(gate);
    setBoolOpen(false);
    setBoolPicked(new Set());
    setBoolNeg(new Set());
  };

  const toggleCollapse = (id: string) =>
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const rootCount = sample?.n_events ?? null;

  const renderRow = (g: Gate, depth: number): ReactNode[] => {
    const kids = childrenMap.get(g.id) ?? [];
    const isCollapsed = collapsed.has(g.id);
    const c = countsHere[g.id];
    const na = !appliesHere(g);
    const warn = mismatchedIds.has(g.id);
    const cls = [
      "row",
      g.id === selectedGateId ? "sel" : "",
      g.id === plotGateId ? "shown" : "",
      na ? "na" : "",
      dropId === g.id ? "drop" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const rows: ReactNode[] = [
      <div
        key={g.id}
        className={cls}
        style={{ paddingLeft: 4 + depth * 13 }}
        title={
          warn
            ? `このゲートは comp_key=${(g.comp_key ?? "").slice(0, 8)} のときに引かれています（現在 ${(compKey ?? "").slice(0, 8)}）。補正行列が変わると analysis space が変わるためゲートは正当に動きます。引き直すか、元の行列に戻してください。`
            : `${g.type} / ${(g.channels ?? []).join(" × ") || DASH}`
        }
        draggable={renaming !== g.id}
        onDragStart={(e) => {
          setDragId(g.id);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", g.id);
        }}
        onDragEnd={() => {
          setDragId(null);
          setDropId(null);
        }}
        onDragOver={(e) => {
          if (!dragId || dragId === g.id) return;
          if (descendantsOf(gates, dragId).has(g.id)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setDropId(g.id);
        }}
        onDragLeave={() => setDropId((d) => (d === g.id ? null : d))}
        onDrop={(e) => {
          e.preventDefault();
          const id = dragId ?? e.dataTransfer.getData("text/plain");
          setDropId(null);
          setDragId(null);
          if (id) void reparent(id, g.id);
        }}
        onClick={() => pick(g.id)}
      >
        <span
          className="tw"
          onClick={(e) => {
            e.stopPropagation();
            if (kids.length) toggleCollapse(g.id);
          }}
        >
          {kids.length ? (isCollapsed ? "▶" : "▼") : ""}
        </span>
        <span className="sw" style={{ background: gateColorOf(g, gates) }} />
        <span className="nm" onDoubleClick={() => startRename(g)}>
          {renaming === g.id ? (
            <input
              autoFocus
              type="text"
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onBlur={() => void finishRename()}
              onKeyDown={(e) => {
                if (e.key === "Enter") void finishRename();
                if (e.key === "Escape") setRenaming(null);
                e.stopPropagation();
              }}
            />
          ) : (
            g.name
          )}
        </span>
        {g.type === "boolean" && <span className="tag bool">{(g.op ?? "and").toUpperCase()}</span>}
        {warn && <span className="tag warn">補正前</span>}
        {na ? (
          <span className="tag">未適用</span>
        ) : (
          <>
            <span className="num">{c ? c.n.toLocaleString() : DASH}</span>
            <span className="pct">{pct(c?.pct_parent)}</span>
            <span className="pct" title="%total">
              {pct(c?.pct_total)}
            </span>
          </>
        )}
      </div>,
    ];

    if (!isCollapsed) {
      for (const k of kids) rows.push(...renderRow(k, depth + 1));
    }
    return rows;
  };

  const selected = gates.find((g) => g.id === selectedGateId) ?? null;
  const geomGates = gates.filter((g) => g.type !== "boolean");

  return (
    <div className="gtree">
      <style>{CSS}</style>

      {/* ------------------------------------------------------- 作図ツール */}
      <div className="sec">
        <div className="toolrow">
          {(Object.keys(TOOL_LABELS) as GateTool[]).map((t) => (
            <button
              key={t}
              className={`toolbtn ${tool === t ? "sel" : ""}`}
              onClick={() => setTool(t)}
              title={`${TOOL_LABELS[t]}ゲートを描く`}
            >
              {TOOL_LABELS[t]}
            </button>
          ))}
        </div>
        <div className="hint" style={{ marginTop: 4 }}>
          新しいゲートの親は「いま表示している母集団」
          {plotGateId
            ? `（${gates.find((g) => g.id === plotGateId)?.name ?? plotGateId}）`
            : "（全イベント）"}
          になります。
        </div>
        <div className="toolrow" style={{ marginTop: 5 }}>
          <label className="chk">
            <input
              type="checkbox"
              checked={showAll}
              onChange={(e) => setShowAll(e.target.checked)}
            />
            全ゲートを描く
          </label>
          <span style={{ flex: 1 }} />
          <button onClick={() => void refreshGateCounts()} disabled={busy || !gates.length}>
            再計算
          </button>
        </div>
      </div>

      {/* ------------------------------------------- comp_key 不一致の警告 */}
      {mismatched.length > 0 && (
        <div className="warnbox">
          ⚠ {mismatched.length} 個のゲートは<b>補正前の設定で引かれています</b>。
          補正行列を変えると analysis space が変わるため、これらのゲートは正当に動きます（§3.1）。
          位置を確認して引き直すか、元の行列に戻してください。
          <div style={{ marginTop: 3 }}>
            {mismatched.map((g) => g.name).join(" / ")}
          </div>
        </div>
      )}

      {/* --------------------------------------------------------- ツリー */}
      <div className="rows">
        <div
          className={`row ${plotGateId === null ? "shown" : ""} ${
            selectedGateId === null ? "sel" : ""
          } ${dropId === "__root__" ? "drop" : ""}`}
          onClick={() => pick(null)}
          onDragOver={(e) => {
            if (!dragId) return;
            e.preventDefault();
            setDropId("__root__");
          }}
          onDragLeave={() => setDropId((d) => (d === "__root__" ? null : d))}
          onDrop={(e) => {
            e.preventDefault();
            const id = dragId ?? e.dataTransfer.getData("text/plain");
            setDropId(null);
            setDragId(null);
            if (id) void reparent(id, null);
          }}
          title="全イベント（ルート）。ここにドロップすると親を外します。"
        >
          <span className="tw" />
          <span className="sw" style={{ background: "#9aa0a6" }} />
          <span className="nm">全イベント</span>
          <span className="num">{rootCount !== null ? rootCount.toLocaleString() : DASH}</span>
          <span className="pct">100.00%</span>
          <span className="pct">100.00%</span>
        </div>
        {(childrenMap.get("__root__") ?? []).map((g) => renderRow(g, 1))}
        {!gates.length && (
          <div className="placeholder">
            ゲートがありません。上のツールでプロット上に描くか、
            「.Experiment 取込」から P1 / P2 を読み込んでください。
          </div>
        )}
      </div>

      {/* ------------------------------------------------- ブール演算ゲート */}
      <div className="sec tight" style={{ borderTop: "1px solid var(--line)" }}>
        <button onClick={() => setBoolOpen((v) => !v)} disabled={geomGates.length < 1}>
          {boolOpen ? "▼" : "▶"} ブール演算ゲート
        </button>
        {boolOpen && (
          <div style={{ marginTop: 6 }}>
            <div className="toolrow" style={{ marginBottom: 5 }}>
              {(["and", "or", "not"] as const).map((op) => (
                <button
                  key={op}
                  className={`toolbtn ${boolOp === op ? "sel" : ""}`}
                  onClick={() => setBoolOp(op)}
                >
                  {op.toUpperCase()}
                </button>
              ))}
              <span style={{ flex: 1 }} />
              <button onClick={() => void makeBoolean()} disabled={busy || !boolPicked.size}>
                作成
              </button>
            </div>
            <div className="boolpick">
              {gates.map((g) => (
                <label key={g.id}>
                  <input
                    type="checkbox"
                    checked={boolPicked.has(g.id)}
                    onChange={(e) =>
                      setBoolPicked((s) => {
                        const n = new Set(s);
                        if (e.target.checked) n.add(g.id);
                        else n.delete(g.id);
                        return n;
                      })
                    }
                  />
                  <span style={{ flex: 1 }}>{g.name}</span>
                  <button
                    className="linklike"
                    title="この項を否定する（!g5）"
                    onClick={(e) => {
                      e.preventDefault();
                      setBoolNeg((s) => {
                        const n = new Set(s);
                        if (n.has(g.id)) n.delete(g.id);
                        else n.add(g.id);
                        return n;
                      });
                    }}
                  >
                    {boolNeg.has(g.id) ? "NOT" : "—"}
                  </button>
                </label>
              ))}
            </div>
            <div className="muted" style={{ marginTop: 4 }}>
              AND / OR は2つ以上、NOT は1つ選びます。親は選んだゲートの共通の親になります。
            </div>
          </div>
        )}
      </div>

      {/* ----------------------------------------------------- 選択中の詳細 */}
      {selected && (
        <div className="detail">
          <div className="r">
            <label>名前</label>
            <input
              type="text"
              value={renaming === selected.id ? draftName : selected.name}
              onChange={(e) => {
                setRenaming(selected.id);
                setDraftName(e.target.value);
              }}
              onBlur={() => void finishRename()}
              onKeyDown={(e) => {
                if (e.key === "Enter") void finishRename();
              }}
            />
          </div>
          <div className="r">
            <label>種別</label>
            <span className="muted">
              {selected.type}
              {selected.channels?.length ? ` / ${selected.channels.join(" × ")}` : ""}
              {selected.type === "boolean" && selected.operands
                ? ` / ${selected.operands.join(` ${(selected.op ?? "and").toUpperCase()} `)}`
                : ""}
            </span>
          </div>
          <div className="r">
            <label>色</label>
            <div className="swatches">
              {GATE_COLORS.map((col) => (
                <button
                  key={col}
                  style={{
                    background: col,
                    border:
                      gateColorOf(selected, gates) === col
                        ? "2px solid #1c1f22"
                        : "1px solid rgba(0,0,0,.2)",
                  }}
                  title={col}
                  onClick={() => void commitGate({ ...selected, color: col }, false)}
                />
              ))}
            </div>
          </div>
          <div className="r">
            <label>親</label>
            <select
              value={selected.parent ?? ""}
              onChange={(e) => void reparent(selected.id, e.target.value || null)}
            >
              <option value="">（全イベント）</option>
              {gates
                .filter(
                  (g) => g.id !== selected.id && !descendantsOf(gates, selected.id).has(g.id),
                )
                .map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
            </select>
          </div>
          <div className="r">
            {/* ★「表示」は選択とは別の操作（onShow）。木のクリックで表示が
                動くと、ワークシートでは画面に出ている母集団と「新しいゲートの
                親」がずれる（GateLayer は display ストアの plot.gateId を親にする）。 */}
            <button
              disabled={!onShow}
              title="ワークシートでは、選択中のタイルにこの母集団を表示します"
              onClick={() => onShow?.(selected.id)}
            >
              この母集団を表示
            </button>
            <span style={{ flex: 1 }} />
            <button onClick={() => void doDelete(selected)} disabled={busy}>
              削除
            </button>
          </div>
          {mismatchedIds.has(selected.id) && (
            <div className="muted" style={{ color: "var(--warn)" }}>
              引いたとき: {(selected.comp_key ?? "").slice(0, 8)} / 現在:{" "}
              {(compKey ?? "").slice(0, 8)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
