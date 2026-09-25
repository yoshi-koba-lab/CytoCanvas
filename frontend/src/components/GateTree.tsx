/**
 * ゲート階層ツリー（%parent / %total 付き）。
 *
 * ★comp_key の不整合警告（§3.1）:
 *   補正行列を変えると analysis space が変わるのでゲートは **正当に動く**。
 *   動くこと自体はバグではないが実験者が気づく必要があるので、
 *   `compKeyMismatches()`（蛍光軸を含むゲートだけを拾う）で印を出す。
 *   scatter だけのゲート（P1 = FSC-A×SSC-A、P2 = SSC-W×SSC-H）は対象外。
 *
 * ★`applies_to` がそのサンプルを含まないゲートは counts に現れない。
 *   0% ではなく「未適用」として灰色で出す。
 *
 * 作図ツールの選択は GateLayer.tsx の `useGateEditStore` を共有する
 * （プロット上のパレットとここのボタンは同じ状態を指す）。
 *
 * ★見た目は styles/panels.css（.gtree / .gt-*）。以前はこのファイルの中の
 *   テンプレート文字列を <style> で注入していたが、それだと
 *   (1) `.row` / `.tag` のような汎用名がアプリ全体に漏れ、
 *   (2) テーマ変数を通らない生の色が混ざる（明るいテーマで破綻する）。
 *   スタイルシートに置くこと自体が不変条件。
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
  TOOL_ICON,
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
import Icon from "./Icon.tsx";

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

/**
 * 深さぶんの縦ガイド。★padding を掛け算するだけでは親子が読み取れない。
 * ★深さ 0（ルート）でも空の箱を置く。箱の後ろの gap が全行で同じになり、
 *   ガイドの線が親のツイスティの中心を通る（panels.css の .gt-rail::before）。
 */
function indent(depth: number): ReactNode {
  return (
    <span className="gt-indent">
      {Array.from({ length: depth }, (_, i) => (
        <span key={i} className="gt-rail" />
      ))}
    </span>
  );
}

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
      "gt-row",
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
        // ★深い段では名前が省略記号で切れる（Q1〜Q4 が「Q1 CD1…」に揃う）。
        //   ツールチップの1行目に必ず全名を出す。
        title={`${g.name}\n${g.type} / ${(g.channels ?? []).join(" × ") || DASH}`}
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
        {indent(depth)}
        <span
          className={`gt-twist${kids.length && !isCollapsed ? " open" : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            if (kids.length) toggleCollapse(g.id);
          }}
        >
          {kids.length > 0 && <Icon name="chevron-right" size={11} />}
        </span>
        {/* ★色はゲートの同一性（プロットの輪郭と対応）。色そのものはゲートの
            データなので、トークンではなく gateColorOf が返す値を使う。 */}
        <span
          className="gt-swatch"
          style={{ background: gateColorOf(g, gates) }}
        />
        <span className="gt-name" onDoubleClick={() => startRename(g)}>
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
        {g.type === "boolean" && (
          <span className="badge accent">{(g.op ?? "and").toUpperCase()}</span>
        )}
        {/* ★不整合は「点 + ツールチップ」。行ごとに「補正前」と書くと、
            19行の木では文字だけで幅が尽きて件数が押し出される。 */}
        {warn && (
          <span
            className="dot warn"
            title={`このゲートは comp_key=${(g.comp_key ?? "").slice(0, 8)} のときに引かれています（現在 ${(compKey ?? "").slice(0, 8)}）。補正行列が変わると analysis space が変わるためゲートは正当に動きます。引き直すか、元の行列に戻してください。`}
          />
        )}
        {na ? (
          <span className="badge" title="このサンプルには適用されていません">
            未適用
          </span>
        ) : (
          <>
            <span className="gt-n">{c ? c.n.toLocaleString() : DASH}</span>
            <span className="gt-pct" title="%parent">
              {pct(c?.pct_parent)}
            </span>
            <span className="gt-pct total" title="%total">
              {pct(c?.pct_total)}
            </span>
          </>
        )}
        {/* ★ホバーでだけ出す。常設すると 340px では件数か %parent が
            押し出される。重なるのは %total だけ（走り読みで見るのは件数と
            %parent なので、そちらは隠さない）。 */}
        <span className="gt-actions">
          {onShow && (
            <button
              className="icon sm ghost"
              aria-label="この母集団を表示"
              title="この母集団を表示"
              onClick={(e) => {
                e.stopPropagation();
                onShow(g.id);
              }}
            >
              <Icon name="eye" size={12} />
            </button>
          )}
          <button
            className="icon sm ghost gt-del"
            aria-label="削除"
            title="削除（子ゲートも一緒に消えます）"
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              void doDelete(g);
            }}
          >
            <Icon name="trash" size={12} />
          </button>
        </span>
      </div>,
    ];

    if (!isCollapsed) {
      for (const k of kids) rows.push(...renderRow(k, depth + 1));
    }
    return rows;
  };

  const selected = gates.find((g) => g.id === selectedGateId) ?? null;
  const geomGates = gates.filter((g) => g.type !== "boolean");
  const shownName = plotGateId
    ? (gates.find((g) => g.id === plotGateId)?.name ?? plotGateId)
    : "全イベント";

  return (
    <div className="gtree">
      <div className="panel-actions">
        <div className="pnl-title">
          <Icon name="gate" size={14} className="faint" />
          <span className="eyebrow">ゲート</span>
          <span className="badge">{gates.length}</span>
        </div>
        <span className="pnl-spacer" />
        {busy && <span className="spinner" aria-label="計算中" />}
        <button
          className="icon sm ghost"
          aria-label="件数を再計算"
          title="全サンプルの件数と %parent を取り直す"
          onClick={() => void refreshGateCounts()}
          disabled={busy || !gates.length}
        >
          <Icon name="reset" size={13} />
        </button>
      </div>

      {/* ------------------------------------------------------- 作図ツール */}
      <div className="pnl-sec">
        <div className="gt-tools">
          {(Object.keys(TOOL_LABELS) as GateTool[]).map((t) => (
            <button
              key={t}
              className="sm"
              aria-pressed={tool === t}
              onClick={() => setTool(t)}
              title={`${TOOL_LABELS[t]}ゲートを描く`}
            >
              {/* ★プロット上の道具パレット（GateLayer）と **同じ絵** を出す。
                  同じ道具が場所によって違う見た目だと、別の道具に見える。 */}
              <Icon name={TOOL_ICON[t]} size={14} />
              {TOOL_LABELS[t]}
            </button>
          ))}
        </div>
        <div className="hint">
          新しいゲートの親は、いま表示している母集団{" "}
          <span className="badge accent">{shownName}</span> になります。
        </div>
        <div className="pnl-row sub">
          <label className="chk">
            <input
              type="checkbox"
              checked={showAll}
              onChange={(e) => setShowAll(e.target.checked)}
            />
            全ゲートを描く
          </label>
        </div>
      </div>

      {/* ------------------------------------------- comp_key 不一致の警告 */}
      {mismatched.length > 0 && (
        <div className="pnl-card warn">
          <Icon name="warning" size={14} className="pnl-card-icon" />
          <div className="pnl-card-body">
            <strong>
              {mismatched.length} 個のゲートが補正前の設定で引かれています
            </strong>
            位置を確認して引き直すか、元の行列に戻してください。
            <details>
              <summary>
                <Icon name="chevron-right" size={11} />
                対象のゲートと理由
              </summary>
              <div>
                {mismatched.map((g) => g.name).join(" / ")}
                <br />
                補正行列を変えると analysis space
                が変わるため、これらのゲートは正当に動きます（§3.1）。
              </div>
            </details>
          </div>
        </div>
      )}

      {/* --------------------------------------------------------- ツリー */}
      <div className="gt-rows">
        <div
          className={[
            "gt-row",
            plotGateId === null ? "shown" : "",
            selectedGateId === null ? "sel" : "",
            dropId === "__root__" ? "drop" : "",
          ]
            .filter(Boolean)
            .join(" ")}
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
          {indent(0)}
          <span className="gt-twist" />
          {/* ルートは FCS そのもの。ゲート色を持たないので面の色で置く。 */}
          <span
            className="gt-swatch"
            style={{ background: "var(--text-3)" }}
          />
          <span className="gt-name">全イベント</span>
          <span className="gt-n">
            {rootCount !== null ? rootCount.toLocaleString() : DASH}
          </span>
          <span className="gt-pct">100.00%</span>
          <span className="gt-pct total">100.00%</span>
        </div>
        {(childrenMap.get("__root__") ?? []).map((g) => renderRow(g, 1))}
        {!gates.length && (
          <div className="placeholder">
            <Icon name="gate" size={28} />
            <span>
              ゲートがありません。上のツールでプロット上に描くか、
              「.Experiment 取込」から P1 / P2 を読み込んでください。
            </span>
          </div>
        )}
      </div>

      {/* ------------------------------------------------- ブール演算ゲート */}
      <div className="pnl-sec tight">
        <button
          className="sm ghost"
          aria-pressed={boolOpen}
          onClick={() => setBoolOpen((v) => !v)}
          disabled={geomGates.length < 1}
        >
          <Icon
            name="chevron-right"
            size={11}
            className={`gt-caret${boolOpen ? " open" : ""}`}
          />
          ブール演算ゲート
        </button>
        {boolOpen && (
          <div className="gt-boolbody">
            <div className="pnl-row">
              {(["and", "or", "not"] as const).map((op) => (
                <button
                  key={op}
                  className="sm"
                  aria-pressed={boolOp === op}
                  onClick={() => setBoolOp(op)}
                >
                  {op.toUpperCase()}
                </button>
              ))}
              <span className="pnl-spacer" />
              <button
                className="sm primary"
                onClick={() => void makeBoolean()}
                disabled={busy || !boolPicked.size}
              >
                <Icon name="add" size={12} />
                作成
              </button>
            </div>
            <div className="gt-boolpick">
              {gates.map((g) => (
                <label key={g.id} className="gt-boolrow chk">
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
                  <span>{g.name}</span>
                  <button
                    className="sm"
                    aria-pressed={boolNeg.has(g.id)}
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
                    NOT
                  </button>
                </label>
              ))}
            </div>
            <div className="hint">
              AND / OR は2つ以上、NOT は1つ選びます。親は選んだゲートの共通の親になります。
            </div>
          </div>
        )}
      </div>

      {/* ----------------------------------------------------- 選択中の詳細 */}
      {selected && (
        <div className="gt-detail">
          <div className="gt-detail-row">
            <span className="eyebrow">名前</span>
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
          <div className="gt-detail-row">
            <span className="eyebrow">種別</span>
            <span className="muted mono truncate">
              {selected.type}
              {selected.channels?.length ? ` / ${selected.channels.join(" × ")}` : ""}
              {selected.type === "boolean" && selected.operands
                ? ` / ${selected.operands.join(` ${(selected.op ?? "and").toUpperCase()} `)}`
                : ""}
            </span>
          </div>
          <div className="gt-detail-row">
            <span className="eyebrow">色</span>
            <div className="gt-swatches">
              {GATE_COLORS.map((col) => (
                <button
                  key={col}
                  // ★選択は aria-pressed で示す（枠を太らせると色そのものが
                  //   縮んで、どの色を選んだのか分かりにくくなる）。
                  aria-pressed={gateColorOf(selected, gates) === col}
                  style={{ background: col }}
                  title={col}
                  onClick={() => void commitGate({ ...selected, color: col }, false)}
                />
              ))}
            </div>
          </div>
          <div className="gt-detail-row">
            <span className="eyebrow">親</span>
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
          <div className="gt-detail-row">
            {/* ★「表示」は選択とは別の操作（onShow）。木のクリックで表示が
                動くと、ワークシートでは画面に出ている母集団と「新しいゲートの
                親」がずれる（GateLayer は display ストアの plot.gateId を親にする）。 */}
            <button
              className="sm primary"
              disabled={!onShow}
              title="ワークシートでは、選択中のタイルにこの母集団を表示します"
              onClick={() => onShow?.(selected.id)}
            >
              <Icon name="eye" size={12} />
              この母集団を表示
            </button>
            <span className="pnl-spacer" />
            <button
              className="sm danger"
              onClick={() => void doDelete(selected)}
              disabled={busy}
            >
              <Icon name="trash" size={12} />
              削除
            </button>
          </div>
          {mismatchedIds.has(selected.id) && (
            <div className="gt-detail-row">
              <span className="dot warn" />
              <span className="gt-warnline mono truncate">
                引いたとき {(selected.comp_key ?? "").slice(0, 8)} / 現在{" "}
                {(compKey ?? "").slice(0, 8)}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
