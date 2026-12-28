import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tsImport } from "tsx/esm/api";
import { activeFilters, matchesFilter, type FilterDefinition, type FilterRef } from "../src/domain/filters.ts";
import { decisionTarget, type Mission } from "../src/domain/model.ts";
import { Store } from "../src/server/store.ts";
import { makeApi } from "../src/server/api.ts";
import { Engine } from "../src/server/engine.ts";
import { DemoHarness } from "../src/server/harness.ts";

const definition: FilterDefinition = {
  name: "Reports", description: "All revisions", conditions: { kind: "report" }, include: [], exclude: [],
};
const pin = ({ filterId, revision }: FilterRef) => ({ filterId, revision });

function fixture(store: Store) {
  const project = store.createProject("One", "");
  const base = {
    projectId: project.id, agentId: store.createAgent("Author", "", "demo").id,
    title: "Design", currentState: "", desiredState: "", workflow: "", objective: "Write",
    inputs: [], intent: "requested" as const,
  };
  function finish(fields = base, outcome: "accepted" | "rejected" = "accepted") {
    const m = store.createMission(fields);
    const target = () => decisionTarget(store.get<Mission>("mission", m.id), store.snapshot())!;
    const first = store.success(store.start(store.queued()!), "first");
    store.revise(m.id, "Revise", target());
    const second = store.success(store.start(store.queued()!), "second");
    const artifact = store.finalize(m.id, outcome, "feedback", target());
    return { first, second, artifact, log: artifact.refs[2]! };
  }
  return { base, productId: project.productId, finish, ...finish() };
}

function setup(t: TestContext) {
  const store = new Store(":memory:");
  const demo = new DemoHarness();
  const app = makeApi(store, new Engine(store, { demo, codex: demo }), async () => "", () => ({}));
  t.after(async () => { await app.close(); store.close(); });
  const data = fixture(store);
  const post = (path: string, payload: object) => app.inject({ method: "POST", url: "/api/" + path, payload });
  const filter = (body: object, product = data.productId) => post("products/" + product + "/filters", body);
  const issue = (body: object) => post("missions", { ...data.base, intent: "pending", ...body });
  return { ...data, store, filter, issue };
}

test("preview combines conditions, fixed overrides and exact decision outputs", async t => {
  const { store, base, first, second, artifact, log, finish } = setup(t);
  const rejected = finish({ ...base, agentId: store.createAgent("Other", "", "demo").id }, "rejected");
  const { productRows } = await tsImport("../src/web/ProductFilters.tsx", import.meta.url) as typeof import("../src/web/ProductFilters.tsx");
  const state = store.snapshot();
  const rows = productRows(state, state.products[0]!);
  const preview = (options: Partial<FilterDefinition>) => rows.filter(matchesFilter({ ...definition, ...options })).map(row => row.ref);
  assert.deepEqual(preview({ conditions: { outcome: "accepted", kind: "report", nameContains: "DESIGN" } }), [first, second]);
  assert.deepEqual(preview({ conditions: { missionId: artifact.missionId, decisionOutputOnly: true } }), [second]);
  assert.deepEqual(preview({ conditions: { agentId: base.agentId, kind: "log" } }), [log]);
  assert.deepEqual(preview({ conditions: { outcome: "rejected", kind: "memory" } }), []);
  assert.deepEqual(preview({ conditions: { nameContains: "no match" } }), []);
  assert.deepEqual(preview({ conditions: null, include: [first, second] }), [first, second]);
  assert.deepEqual(preview({ include: [log], exclude: [second] }), [first, log, rejected.first, rejected.second]);
  const legacy = { ...rows[1]!, artifact: { ...artifact, decisionTarget: undefined } };
  assert.equal(matchesFilter({ ...definition, conditions: { decisionOutputOnly: true } })(legacy), false);
});

test("filter edits, deletion and new artifacts never retarget issued inputs or stale requests", async t => {
  const { filter, issue, first, second, log, store, finish, productId } = setup(t);
  const create = await filter({ action: "create", definition });
  assert.equal(create.statusCode, 200);
  const target = pin(create.json());
  const copy = (await filter({ action: "create", definition: { ...definition, name: "Copy" } })).json();
  assert.notEqual(copy.filterId, target.filterId);
  const request = { inputs: [second, first, log], inputFilter: { ...target, refs: [first, second] } };
  const issued = (await issue(request)).json();
  assert.deepEqual(issued.inputFilter, request.inputFilter);
  assert.equal(store.queued(), undefined);
  const edit = { action: "edit", target, definition: { ...definition, name: "One", exclude: [first] } };
  const edited = (await filter(edit)).json();
  assert.equal(edited.revision, 2);
  const before = store.snapshot();
  assert.equal((await filter(edit)).statusCode, 409);
  assert.equal((await filter({ action: "delete", target })).statusCode, 409);
  assert.equal((await issue(request)).statusCode, 409);
  assert.deepEqual(store.snapshot(), before);
  const revised = { ...pin(edited), refs: [second] };
  assert.equal((await issue({ inputs: [second], inputFilter: revised })).statusCode, 200);
  assert.equal((await filter({ action: "delete", target: pin(edited) })).statusCode, 200);
  assert.equal((await issue({ inputs: [second], inputFilter: revised })).statusCode, 409);
  finish();
  const history = store.snapshot().productFilters;
  assert.deepEqual(activeFilters(history, productId), [copy]);
  assert.deepEqual(history[0], create.json());
  assert.deepEqual(history.filter(f => f.filterId === target.filterId).map(f => [f.revision, f.deleted]),
    [[1, false], [2, false], [3, true]]);
  assert.deepEqual(store.get("mission", issued.id), issued);
  assert.deepEqual(issued.inputs, request.inputs);
});

test("manual overrides persist, constrain filter provenance and remain visible in history after deletion", async t => {
  const { filter, issue, first, second, log, store } = setup(t);
  const custom = { ...definition, include: [log], exclude: [first] };
  const created = await filter({ action: "create", definition: custom });
  assert.equal(created.statusCode, 200);
  const target = pin(created.json());
  const inputs = [first, second, log];
  const invalid = await issue({ inputs, inputFilter: { ...target, refs: inputs } });
  assert.equal(invalid.statusCode, 400);
  const valid = await issue({ inputs, inputFilter: { ...target, refs: [second, log] } });
  assert.equal(valid.statusCode, 200);
  assert.deepEqual(valid.json().inputs, inputs);
  const { ProductFilters } = await tsImport("../src/web/ProductFilters.tsx", import.meta.url) as typeof import("../src/web/ProductFilters.tsx");
  const html = () => {
    const state = store.snapshot();
    return renderToStaticMarkup(createElement(ProductFilters, {
      state, product: state.products[0]!, disabled: false, action: async () => {},
    }));
  };
  assert.match(html(), /複製/);
  assert.equal((await filter({ action: "delete", target })).statusCode, 200);
  const deleted = html();
  assert.doesNotMatch(deleted, /複製/);
  assert.ok(deleted.includes(target.filterId));
  assert.ok(deleted.includes(log.assetId));
  assert.deepEqual(store.snapshot().productFilters[0]?.definition, custom);
});

test("explicit historical revision is matched exactly and requires renewed review on every edit", async t => {
  const { store, productId, issue, first, second, log, finish, base } = setup(t);
  const v1 = store.changeFilter(productId, { action: "create", definition });
  const v2 = store.changeFilter(productId, { action: "edit", target: pin(v1),
    definition: { ...definition, name: "Logs", conditions: { kind: "log" } } });
  const old = { ...pin(v1), reviewedHeadRevision: v2.revision, refs: [first, second] };
  const request = { inputs: [first, second, log], inputFilter: old };
  const other = store.createProject("Other", "");
  const foreign = finish({ ...base, projectId: other.id });
  const before = store.snapshot();
  for (const patch of [
    { revision: 99 }, { reviewedHeadRevision: 1 }, { reviewedHeadRevision: 3 },
  ]) assert.equal((await issue({ ...request, inputFilter: { ...old, ...patch } })).statusCode, 409);
  for (const patch of [
    { revision: "latest" }, { reviewedHeadRevision: "latest" }, { reviewedHeadRevision: 0 }, { refs: [log] },
  ]) assert.equal((await issue({ ...request, inputFilter: { ...old, ...patch } })).statusCode, 400);
  assert.equal((await issue({ projectId: other.id, inputs: [foreign.first],
    inputFilter: { ...old, refs: [foreign.first] } })).statusCode, 409);
  assert.deepEqual(store.snapshot(), before);
  const response = await issue(request);
  assert.equal(response.statusCode, 200);
  const issued = response.json();
  assert.deepEqual(issued.inputFilter, old);
  const v3 = store.changeFilter(productId, { action: "edit", target: pin(v2), definition });
  assert.equal((await issue(request)).statusCode, 409);
  const deleted = store.changeFilter(productId, { action: "delete", target: pin(v3) });
  assert.equal((await issue({ ...request, inputFilter: { ...old, reviewedHeadRevision: deleted.revision } })).statusCode, 409);
  finish();
  assert.deepEqual(store.get("mission", issued.id), issued);
  assert.equal(store.queued(), undefined);
  const { InputFilterSummary } = await tsImport("../src/web/InputPicker.tsx", import.meta.url) as typeof import("../src/web/InputPicker.tsx");
  const html = renderToStaticMarkup(createElement(InputFilterSummary, { state: store.snapshot(), productId, pin: old }));
  assert.match(html, /Reports · 定義 Rev.1 · 2 件/);
  assert.match(html, /確認した現行版 · Rev.2/);
  assert.doesNotMatch(html, /Logs/);
});

test("freezing an output preview saves exact overrides and prevents growth from new artifacts", async t => {
  const { store, productId, first, second, log, finish } = setup(t);
  const { productRows, freezeResults } = await tsImport("../src/web/ProductFilters.tsx", import.meta.url) as typeof import("../src/web/ProductFilters.tsx");
  const rows = () => {
    const state = store.snapshot();
    return productRows(state, state.products[0]!);
  };
  const draft = { ...definition, include: [log], exclude: [first] };
  const frozen = freezeResults(draft, rows().filter(matchesFilter(draft)));
  assert.deepEqual(frozen, { ...definition, conditions: null, include: [second, log], exclude: [] });
  store.changeFilter(productId, { action: "create", definition: frozen });
  finish();
  assert.equal(rows().filter(matchesFilter(draft)).length, 4);
  assert.deepEqual(rows().filter(matchesFilter(store.snapshot().productFilters[0]!.definition)).map(r => r.ref), [second, log]);
});

test("API rejects invalid, ambiguous, duplicate and cross-product selections atomically", async t => {
  const { filter, issue, first, second, log, store, base, finish } = setup(t);
  const other = store.createProject("Other", "");
  const foreign = finish({ ...base, projectId: other.id });
  const saved = (await filter({ action: "create", definition })).json();
  const target = pin(saved);
  const before = store.snapshot();
  for (const invalid of [
    { include: [first, first] }, { include: [first], exclude: [first] }, { include: [foreign.first] },
    { exclude: [foreign.log] }, { name: "   " }, { conditions: { agentId: "unknown" } },
    { conditions: { missionId: foreign.artifact.missionId } }, { conditions: { kind: "other" } },
    { include: [{ assetId: first.assetId }] }, { exclude: [{ ...first, revision: "latest" }] },
  ]) assert.equal((await filter({ action: "create", definition: { ...definition, ...invalid } })).statusCode, 400);
  assert.equal((await filter({ action: "delete", target }, other.productId)).statusCode, 409);
  for (const invalid of [
    { inputs: [second, second] }, { inputs: [foreign.first] }, { inputs: [{ ...first, revision: 3 }] },
    { inputs: [{ assetId: first.assetId }] }, { inputFilter: { filterId: target.filterId, refs: [] } },
    { inputs: [log], inputFilter: { ...target, refs: [log] } },
    { inputs: [first], inputFilter: { ...target, refs: [second] } },
    { inputs: [first], inputFilter: { ...target, refs: [first, first] } },
  ]) assert.equal((await issue(invalid)).statusCode, 400);
  assert.equal((await issue({ projectId: other.id, inputs: [foreign.first],
    inputFilter: { ...target, refs: [foreign.first] } })).statusCode, 409);
  assert.deepEqual(store.snapshot(), before);
  assert.equal((await issue({ inputs: [log] })).statusCode, 200);
});

test("v1 without filters, restart and backup restore preserve existing records, definitions and pins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-filters-"));
  const path = join(dir, "state.sqlite");
  let store = new Store(path);
  try {
    const { productId, base, first } = fixture(store);
    const original = store.snapshot();
    assert.deepEqual(original.productFilters, []);
    store.close();
    store = new Store(path);
    assert.deepEqual(store.snapshot(), original);
    const created = store.changeFilter(productId, { action: "create", definition });
    assert.deepEqual({ ...store.snapshot(), productFilters: [] }, original);
    const edited = store.changeFilter(productId, { action: "edit", target: pin(created), definition: { ...definition, exclude: [first] } });
    store.createMission({ ...base, intent: "deferred", inputs: [first],
      inputFilter: { ...pin(created), reviewedHeadRevision: edited.revision, refs: [first] } });
    store.changeFilter(productId, { action: "delete", target: pin(edited) });
    const expected = store.snapshot();
    const backup = await store.save(join(dir, "saves"));
    for (const db of [path, backup]) {
      store.close();
      store = new Store(db);
      store.recover();
      assert.deepEqual(store.snapshot(), expected);
      assert.equal(store.queued(), undefined);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("input picker keeps direct selections, handles bulk changes and requires re-selection on edit", async t => {
  const { store, productId, first, second, log } = setup(t);
  const { InputPicker, selectRefs, switchFilter } = await tsImport("../src/web/InputPicker.tsx", import.meta.url) as typeof import("../src/web/InputPicker.tsx");
  const saved = store.changeFilter(productId, { action: "create", definition });
  const direct = { inputs: [log] };
  const one = selectRefs(switchFilter(direct, saved), [first], true, true);
  const all = selectRefs(one, [first, second], true, true);
  assert.deepEqual(all.inputs, [log, first, second]);
  assert.deepEqual(all.inputFilter?.refs, [first, second]);
  assert.deepEqual(selectRefs(all, [first, second], false, true).inputs, direct.inputs);
  const html = (selection = all) => renderToStaticMarkup(createElement(InputPicker, {
    state: store.snapshot(), product: store.snapshot().products[0]!, selection, change: () => {},
  }));
  assert.match(html(), /抽出結果 · 2 件/);
  assert.match(html(), /判断対象の報告/);
  const edited = store.changeFilter(productId, { action: "edit", target: pin(saved), definition: { ...definition, exclude: [first] } });
  assert.match(html(), /選び直して/);
  assert.match(html(), /定義 Rev.1 と選択済み Inputs を維持する/);
  const confirmed = switchFilter(all, saved, edited.revision);
  assert.deepEqual(confirmed.inputs, all.inputs);
  assert.deepEqual(confirmed.inputFilter, { ...pin(saved), reviewedHeadRevision: 2, refs: [first, second] });
  assert.match(html(confirmed), /抽出結果 · 2 件/);
  assert.match(html(confirmed), /過去の定義版/);
  assert.match(html(switchFilter(all, edited)), /抽出結果 · 1 件/);
  assert.deepEqual(switchFilter(all, edited), { ...direct, inputFilter: { ...pin(edited), refs: [] } });
  store.changeFilter(productId, { action: "delete", target: pin(edited) });
  assert.match(html(confirmed), /削除されました/);
  assert.doesNotMatch(html(confirmed), /過去の定義版|維持する/);
});
