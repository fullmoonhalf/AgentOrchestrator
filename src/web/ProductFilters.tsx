import React, { useState } from "react";
import { Copy, Plus, Trash2 } from "lucide-react";
import type { AssetRef, Product, State } from "../domain/model.ts";
import {
  activeFilters, isDecisionOutput, matchesFilter, refKey,
  type FilterChange, type FilterConditions, type FilterDefinition,
  type FilterRef, type FilterRevision, type ProductRow,
} from "../domain/filters.ts";

const outcomes = { accepted: "採用", rejected: "不採用", cancelled: "取り消し" };
const kinds = { report: "報告", log: "ログ", memory: "学習メモ" };
const blank: FilterDefinition = { name: "", description: "", conditions: {}, include: [], exclude: [] };

export function productRows(state: State, product: Product) {
  const assets = new Map(state.assets.map(asset => [refKey(asset), asset]));
  const missions = new Map(state.missions.map(m => [m.id, m]));
  const artifacts = new Map(state.artifacts.map(a => [a.id, a]));
  const rows = new Map<string, ProductRow>();
  for (const id of product.artifactIds) {
    const artifact = artifacts.get(id);
    const mission = artifact && missions.get(artifact.missionId);
    if (!artifact || !mission) continue;
    for (const ref of artifact.refs) {
      const asset = assets.get(refKey(ref));
      if (asset) rows.set(refKey(ref), { ref, artifact, mission, asset });
    }
  }
  return [...rows.values()];
}

export function RowLabel({ row }: { row: ProductRow }) {
  const { ref, asset, artifact, mission } = row;
  return <span className="revision-label" title={refKey(ref)}>
    <b>{asset.name} · Rev.{ref.revision}</b>
    <small>{kinds[asset.kind]} ({asset.kind}) · {mission.title} ({mission.id.slice(0, 8)})</small>
    <small>Artifact {outcomes[artifact.outcome as keyof typeof outcomes] ?? artifact.outcome}
      {isDecisionOutput(row) && " · 判断対象の報告"}</small>
  </span>;
}

function Criteria({ state, rows, value, change }: {
  state: State; rows: ProductRow[]; value: FilterConditions; change: (c: FilterConditions) => void;
}) {
  const sources = new Map(rows.map(r => [r.mission.id, r.mission]));
  return <>
    <div className="form-grid">
      <label>Artifact の採否
        <select value={value.outcome ?? ""} onChange={e => change({
          ...value, outcome: e.target.value as FilterConditions["outcome"] || undefined,
        })}>
          <option value="">すべて</option>
          {Object.entries(outcomes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
      <label>Asset 種別
        <select value={value.kind ?? ""} onChange={e => change({
          ...value, kind: e.target.value as FilterConditions["kind"] || undefined,
        })}>
          <option value="">すべて</option>
          {Object.entries(kinds).map(([id, label]) => <option key={id} value={id}>{label} ({id})</option>)}
        </select>
      </label>
      <label>生成元 Mission
        <select value={value.missionId ?? ""} onChange={e => change({ ...value, missionId: e.target.value || undefined })}>
          <option value="">すべて</option>
          {[...sources.values()].map(m => <option key={m.id} value={m.id}>{m.title} ({m.id.slice(0, 8)})</option>)}
        </select>
      </label>
      <label>生成元 Agent
        <select value={value.agentId ?? ""} onChange={e => change({ ...value, agentId: e.target.value || undefined })}>
          <option value="">すべて</option>
          {state.agents.map(a => <option key={a.id} value={a.id}>{a.name} ({a.id.slice(0, 8)})</option>)}
        </select>
      </label>
    </div>
    <label>Asset 名に含む文字列
      <input maxLength={320} value={value.nameContains ?? ""} onChange={e => change({ ...value, nameContains: e.target.value })}/>
    </label>
    <label className="checkbox-row">
      <input type="checkbox" checked={!!value.decisionOutputOnly}
        onChange={e => change({ ...value, decisionOutputOnly: e.target.checked })}/>
      判断対象の報告だけに絞る（対象の記録がない旧データを除く）
    </label>
  </>;
}

export function freezeResults(draft: FilterDefinition, matching: ProductRow[]): FilterDefinition {
  return { ...draft, conditions: null, include: matching.map(row => row.ref), exclude: [] };
}

function Preview({ rows, draft, change }: {
  rows: ProductRow[]; draft: FilterDefinition; change: (d: FilterDefinition) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const included = new Set(draft.include.map(refKey));
  const excluded = new Set(draft.exclude.map(refKey));
  const matching = rows.filter(matchesFilter(draft));
  const results = new Set(matching.map(r => refKey(r.ref)));
  function override(ref: AssetRef, mode: string) {
    const without = (refs: AssetRef[]) => refs.filter(r => refKey(r) !== refKey(ref));
    const include = without(draft.include), exclude = without(draft.exclude);
    if (mode === "include") include.push(ref);
    if (mode === "exclude") exclude.push(ref);
    change({ ...draft, include, exclude });
  }
  return <>
    <div className="filter-bar">
      <b aria-live="polite">プレビュー · {matching.length} / {rows.length} 件</b>
      <button type="button" className="btn" onClick={() => setShowAll(!showAll)}>
        {showAll ? "抽出結果のみ表示" : "全件から追加・除外を設定"}
      </button>
    </div>
    <small>手動追加 {included.size} 件 · 除外 {excluded.size} 件。手動指定を条件より優先します。</small>
    {draft.conditions && <div className="filter-bar">
      <small>条件で抽出すると、今後追加される Artifact も候補になります。</small>
      <button type="button" className="btn" onClick={() => {
        if (confirm("抽出条件と手動指定を、現在の " + matching.length + " 件の固定 Revision に置き換えますか？"))
          change(freezeResults(draft, matching));
      }}>抽出結果を固定する</button>
    </div>}
    <div className="revision-list">
      {(showAll ? rows : matching).map(row => {
        const key = refKey(row.ref);
        return <div key={key} className="filter-bar">
          <RowLabel row={row}/>
          <span className={results.has(key) ? "match" : "muted"}>{results.has(key) ? "対象" : "対象外"}</span>
          <select aria-label={row.asset.name + " Rev." + row.ref.revision + " の手動指定"}
            value={included.has(key) ? "include" : excluded.has(key) ? "exclude" : ""}
            onChange={e => override(row.ref, e.target.value)}>
            <option value="">自動</option>
            <option value="include">追加</option>
            <option value="exclude">除外</option>
          </select>
        </div>;
      })}
      {!matching.length && !showAll && <small>対象はありません。条件を変えるか、全件から追加できます。</small>}
    </div>
  </>;
}

export function ProductFilters({ state, product, disabled, action }: {
  state: State; product: Product; disabled: boolean;
  action: (path: string, body: FilterChange) => Promise<unknown>;
}) {
  const history = state.productFilters.filter(f => f.productId === product.id);
  const filters = activeFilters(history, product.id);
  const [editor, setEditor] = useState<{ draft: FilterDefinition; target?: FilterRef }>();
  const [error, setError] = useState("");
  const target = editor?.target;
  const draft = editor?.draft;
  const stale = target && !filters.some(f => f.filterId === target.filterId && f.revision === target.revision);
  const rows = draft ? productRows(state, product) : [];
  function open(filter?: FilterRevision, copy = false) {
    setError("");
    if (!filter) setEditor({ draft: blank });
    else if (copy) setEditor({ draft: { ...filter.definition, name: filter.definition.name.slice(0, 155) + " の複製" } });
    else setEditor({ draft: filter.definition, target: { filterId: filter.filterId, revision: filter.revision } });
  }
  async function submit(change: FilterChange) {
    setError("");
    if (await action("/products/" + product.id + "/filters", change)) setEditor(undefined);
    else setError("保存できませんでした。画面上部のエラーと Filter の履歴を確認してください。");
  }
  const change = (draft: FilterDefinition) => setEditor({ draft, target });
  return <section className="filters">
    <div className="filter-bar">
      <b>出力フィルタ（Product Filters）· {filters.length}</b>
      <button className="btn" disabled={disabled || !!editor} onClick={() => open()}><Plus size={14}/>新規 Filter</button>
    </div>
    {filters.map(f => <div className="filter-bar" key={f.filterId}>
      <span><b>{f.definition.name}</b> · 定義 Rev.{f.revision} · {f.filterId.slice(0, 8)}
        <small>{f.definition.description}</small></span>
      <button className="link" disabled={disabled || !!editor} onClick={() => open(f)}>編集</button>
      <button className="link" disabled={disabled || !!editor} onClick={() => open(f, true)}><Copy size={14}/>複製</button>
      <button className="btn danger" disabled={disabled || !!editor} onClick={() => {
        if (confirm("「" + f.definition.name + "」Rev." + f.revision + " を削除しますか？ 発行済みの Inputs と履歴は残ります。"))
          void submit({ action: "delete", target: { filterId: f.filterId, revision: f.revision } });
      }}><Trash2 size={14}/>削除</button>
    </div>)}
    {draft && <form className="filter-editor" onSubmit={e => {
      e.preventDefault();
      if (!disabled && !stale) void submit(target ? { action: "edit", target, definition: draft } :
        { action: "create", definition: draft });
    }}>
      <b>{target ? "出力フィルタを編集 · Rev." + target.revision + " → Rev." + (target.revision + 1) : "出力フィルタを作成 · Rev.1"}</b>
      <label>名称<input required maxLength={160} value={draft.name} onChange={e => change({ ...draft, name: e.target.value })}/></label>
      <label>説明<textarea rows={2} maxLength={4000} value={draft.description}
        onChange={e => change({ ...draft, description: e.target.value })}/></label>
      <label>抽出方法
        <select value={draft.conditions ? "conditions" : "manual"}
          onChange={e => change({ ...draft, conditions: e.target.value === "manual" ? null : {} })}>
          <option value="conditions">すべての条件に一致 ＋ 手動指定</option>
          <option value="manual">手動追加のみ（固定 Revision）</option>
        </select>
      </label>
      {draft.conditions && <Criteria state={state} rows={rows} value={draft.conditions}
        change={conditions => change({ ...draft, conditions })}/>}
      <Preview rows={rows} draft={draft} change={change}/>
      {stale && <small role="alert">定義が変更または削除されました。閉じてから再確認してください。</small>}
      <div className="actions end">
        <button type="button" className="btn" disabled={disabled} onClick={() => { setEditor(undefined); setError(""); }}>閉じる</button>
        <button className="btn primary" disabled={disabled || stale || !draft.name.trim()}>保存</button>
      </div>
    </form>}
    {error && <small role="alert">{error}</small>}
    {!!history.length && <details>
      <summary>変更履歴（削除済みを含む）</summary>
      {history.toReversed().map(f => <details key={f.filterId + ":" + f.revision}>
        <summary>{new Date(f.createdAt).toLocaleString("ja-JP")} · {f.definition.name} · Rev.{f.revision} {f.deleted && "削除"}</summary>
        <small>Filter ID {f.filterId}</small>
        <pre>{JSON.stringify(f.definition, null, 2)}</pre>
      </details>)}
    </details>}
  </section>;
}
