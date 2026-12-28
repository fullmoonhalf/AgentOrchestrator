import React from "react";
import type { AssetRef, Mission, Product, State } from "../domain/model.ts";
import {
  activeFilters, filterAt, inspectInputFilter, matchesFilter, refKey,
  type FilterRef, type FilterRevision, type InputFilter,
} from "../domain/filters.ts";
import { productRows, RowLabel } from "./ProductFilters.tsx";

export type Selection = Pick<Mission, "inputs" | "inputFilter">;
const filterKey = (f: FilterRef) => f.filterId + ":" + f.revision;

export function switchFilter(selection: Selection, next?: FilterRevision, headRevision = next?.revision): Selection {
  const same = next && selection.inputFilter && filterKey(next) === filterKey(selection.inputFilter);
  const previous = new Set(selection.inputFilter?.refs.map(refKey));
  return {
    inputs: same ? selection.inputs : selection.inputs.filter(r => !previous.has(refKey(r))),
    inputFilter: next && {
      filterId: next.filterId, revision: next.revision,
      ...(headRevision !== next.revision && { reviewedHeadRevision: headRevision }),
      refs: same ? selection.inputFilter!.refs : [],
    },
  };
}

export function selectRefs(selection: Selection, refs: AssetRef[], add: boolean, filtered: boolean): Selection {
  const { inputs, inputFilter } = selection;
  const selected = new Set(inputs.map(refKey));
  const added = add ? refs.filter(r => !selected.has(refKey(r))) : [];
  const removed = new Set(add ? [] : refs.map(refKey));
  const keep = (r: AssetRef) => !removed.has(refKey(r));
  return {
    inputs: [...inputs.filter(keep), ...added],
    inputFilter: inputFilter && {
      ...inputFilter, refs: [...inputFilter.refs.filter(keep), ...(filtered ? added : [])],
    },
  };
}

export function checkedSelection(state: State, product: Product, selection: Selection) {
  const pin = selection.inputFilter;
  return pin ? inspectInputFilter(state.productFilters, product.id, pin)
    : { source: undefined, head: undefined, stale: false };
}

export function InputFilterSummary({ state, productId, pin }: {
  state: State; productId: string; pin: InputFilter;
}) {
  const source = filterAt(state.productFilters, productId, pin);
  return <details className="input-source">
    <summary>入力フィルタ · {source?.definition.name ?? pin.filterId} · 定義 Rev.{pin.revision} · {pin.refs.length} 件</summary>
    <small>出力フィルタ ID {pin.filterId}</small>
    {pin.reviewedHeadRevision && <small>選択時に確認した現行版 · Rev.{pin.reviewedHeadRevision}</small>}
    {source ? <pre>{JSON.stringify(source.definition, null, 2)}</pre> : <small>該当する定義版が見つかりません。</small>}
  </details>;
}

export function InputPicker({ state, product, selection, change }: {
  state: State; product: Product; selection: Selection; change: (selection: Selection) => void;
}) {
  const { inputs, inputFilter } = selection;
  const { source, head, stale } = checkedSelection(state, product, selection);
  const current = !stale && source;
  const filters = activeFilters(state.productFilters, product.id);
  const heads = new Map(filters.map(f => [f.filterId, f.revision]));
  const historical = state.productFilters.filter(f => f.productId === product.id && !f.deleted &&
    heads.has(f.filterId) && heads.get(f.filterId) !== f.revision).reverse();
  const option = (f: FilterRevision) => <option key={filterKey(f)} value={filterKey(f)}>
    {f.definition.name} · Rev.{f.revision} ({f.filterId.slice(0, 8)})
    {heads.get(f.filterId) !== f.revision && " · 現行 Rev." + heads.get(f.filterId)}
  </option>;
  const rows = productRows(state, product);
  const selected = new Set(inputs.map(refKey));
  const picked = new Set(inputFilter?.refs.map(refKey));
  const candidates = current ? rows.filter(matchesFilter(current.definition)) : rows;
  const results = new Set(candidates.map(row => refKey(row.ref)));
  const other = rows.filter(row => !results.has(refKey(row.ref)));
  function choices(list: typeof rows, filtered: boolean) {
    return <div className="revision-list">
      {list.map(row => {
        const key = refKey(row.ref);
        return <label className="checkbox-row" key={key}>
          <input type="checkbox" checked={selected.has(key)}
            onChange={e => change(selectRefs(selection, [row.ref], e.target.checked, filtered))}/>
          <RowLabel row={row}/>
        </label>;
      })}
    </div>;
  }
  return <section className="filters">
    <label>Inputs · {product.name} ／ 出力フィルタと定義版
      <select value={inputFilter ? filterKey(inputFilter) : ""} onChange={e => {
        const key = e.target.value;
        if (!key) return change(switchFilter(selection));
        const next = [...filters, ...historical].find(f => filterKey(f) === key);
        if (next) change(switchFilter(selection, next, heads.get(next.filterId)));
      }}>
        <option value="">直接選択（全件）</option>
        {stale && inputFilter && (!source || !head || head.deleted) &&
          <option disabled value={filterKey(inputFilter)}>削除済み · Rev.{inputFilter.revision}</option>}
        {!!filters.length && <optgroup label="現行版">{filters.map(option)}</optgroup>}
        {!!historical.length && <optgroup label="過去の定義版">{historical.map(option)}</optgroup>}
      </select>
    </label>
    {inputFilter && <small>別のフィルタや定義版に切り替えると、直接選択だけが残ります。</small>}
    {stale ? <div className="filter-review" role="alert">
      {source && head && !head.deleted ? <>
        <b>出力フィルタが Rev.{head.revision} に更新されました。</b>
        <span>定義版を選び直して対象を再確認するか、下の選択済み Inputs を確認して旧版を維持してください。</span>
        <button key={head.revision} type="button" className="btn"
          onClick={() => change(switchFilter(selection, source, head.revision))}>
          定義 Rev.{source.revision} と選択済み Inputs を維持する
        </button>
      </> : "出力フィルタが削除されました。選び直して対象を再確認してください。"}
    </div> : <>
      {current && <small>{current.definition.description}</small>}
      <div className="filter-bar">
        <b>{current ? "抽出結果" : "固定 Revision"} · {candidates.length} 件</b>
        <button type="button" className="link" disabled={!candidates.length}
          onClick={() => change(selectRefs(selection, candidates.map(row => row.ref), true, !!current))}>一括選択</button>
        <button type="button" className="link" disabled={!candidates.length}
          onClick={() => change(selectRefs(selection, candidates.map(row => row.ref), false, !!current))}>一括解除</button>
      </div>
      {choices(candidates, !!current)}
      {!!other.length && <details>
        <summary>抽出結果以外から直接選択 · {other.length} 件</summary>
        {choices(other, false)}
      </details>}
    </>}
    <div className="filter-bar" aria-live="polite">
      <b>選択済み Inputs · {inputs.length} / 100 件</b>
      <button type="button" className="link" disabled={!inputs.length}
        onClick={() => change(selectRefs(selection, inputs, false, false))}>すべて解除</button>
    </div>
    {inputFilter && <InputFilterSummary state={state} productId={product.id} pin={inputFilter}/>}
    {inputs.length > 100 && <small role="alert">Inputs を 100 件以内にしてください。</small>}
    <div className="revision-list">
      {rows.filter(row => selected.has(refKey(row.ref))).map(row =>
        <div className="filter-bar" key={refKey(row.ref)}>
          <RowLabel row={row}/>
          <small>{picked.has(refKey(row.ref)) ? "定義 Rev." + inputFilter?.revision : "直接"}</small>
          <button type="button" className="link" onClick={() => change(selectRefs(selection, [row.ref], false, false))}>解除</button>
        </div>)}
    </div>
  </section>;
}
