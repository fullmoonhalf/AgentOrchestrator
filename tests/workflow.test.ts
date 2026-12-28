import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { currentStep, defineWorkflow, operations, research, software, type WorkflowAction } from "../src/domain/workflow.ts";
import { decisionTarget, type Mission, type ReleaseStatus, type Workspace } from "../src/domain/model.ts";
import { Store, TargetConflict } from "../src/server/store.ts";
import { Engine } from "../src/server/engine.ts";
import { makeApi } from "../src/server/api.ts";
import { accepted, workflowEvidence } from "../src/updater/state.ts";

const base = "a".repeat(40), commit = "b".repeat(40);
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workflow-"));
  const path = join(root, "state.sqlite");
  const runtime: ReleaseStatus = { commit: base, managed: true, workflowApply: true, updates: [] };
  const store = new Store(path, () => runtime);
  const input = {
    projectId: store.createProject("Test", "").id, agentId: store.createAgent("Mock", "", "codex").id,
    title: "Workflow", objective: "Test", currentState: "", desiredState: "", workflow: "",
    intent: "requested" as const, inputs: [],
  };
  const mission = (id: string) => store.get<Mission>("mission", id);
  const target = (id: string) => decisionTarget(mission(id), store.snapshot())!;
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { input, store, runtime, mission, target };
}

test("definition validates DAG, actor, condition, action and mandatory development chain", () => {
  const [first, second] = [research[0]!, research[1]!];
  for (const steps of [[], [first, first], [second], [{ ...first, dependsOn: [second.id] }, second],
      [{ ...first, required: false }], [first, { ...second, actor: "System" as const }],
      [first, { ...second, condition: operations.check[1] }], software])
    assert.throws(() => defineWorkflow(steps, false));
  assert.deepEqual(defineWorkflow([second, first], false).steps.map(s => s.id), [first.id, second.id]);
  assert.throws(() => defineWorkflow(software.map(s => ({ ...s, required: false })), true));
  assert.throws(() => defineWorkflow(software.filter(s => s.action !== "accept"), true));
});

test("research runs serially, gates optional and human work, records decisions and pins one Artifact after restart", async t => {
  const { input, store, mission, target } = fixture(t);
  const calls: string[] = [];
  const harness = { async run() { return "Mock report " + calls.push("called"); } };
  const engine = new Engine(store, { demo: harness, codex: harness });
  const app = makeApi(store, engine, async () => "", () => ({}));
  t.after(() => app.close());
  const post = (url: string, payload: object) => app.inject({ method: "POST", url: "/api/missions" + url, payload });
  for (const extra of [{ status: "completed" }, { action: "shell" }, { command: "arbitrary" }])
    assert.equal((await post("", { ...input, steps: [{ ...research[0], ...extra }] })).statusCode, 400);
  const created = await post("", { ...input, steps: research, intent: "deferred" });
  assert.equal(created.statusCode, 200, created.body);
  const { id } = created.json();
  engine.tick();
  assert.equal(store.queued(), undefined);
  store.setIntent(id, "requested", target(id));
  for (const step of research.slice(0, 3)) {
    assert.equal(store.queued()?.stepId, step.id);
    engine.tick();
    await engine.drain();
    engine.draining = false;
  }
  assert.equal(calls.length, 3);
  assert.equal(store.queued(), undefined);
  const pinned = target(id);
  assert.equal(pinned.output?.revision, 3);
  assert.throws(() => store.finalize(id, "accepted", "", pinned), TargetConflict);
  assert.throws(() => store.finalize(id, "rejected", "", pinned), TargetConflict);
  const body = { target: pinned, action: "confirm", stepId: "review", feedback: "Checked" };
  const path = "/" + id + "/workflow";
  assert.equal((await post(path, { ...body, action: "skip" })).statusCode, 409);
  const { turn } = store.startReview(id, pinned, "Evidence?", null);
  assert.equal((await post(path, body)).statusCode, 409);
  store.endReview(turn.id, { status: "completed", answer: "Mock" });
  assert.equal((await post(path, body)).statusCode, 200);
  assert.equal((await post(path, body)).statusCode, 409);
  assert.equal(mission(id).artifactId, null);
  assert.throws(() => store.finalize(id, "accepted", "", pinned), TargetConflict);
  const backup = new Store(await store.save(join(store.path, "..", "save")));
  try {
    backup.recover();
    const final = target(id);
    const a = backup.finalize(id, "accepted", "lesson", final);
    assert.throws(() => backup.finalize(id, "accepted", "", final));
    assert.equal(backup.snapshot().artifacts.length, 1);
    assert.equal(backup.snapshot().memories.length, 1);
    assert.deepEqual(accepted(backup.path, a.id).target.output, pinned.output);
    assert.deepEqual(backup.snapshot().executions.at(-1)?.target, pinned);
    assert.match(backup.asset(a.refs[3]!).content, /Checked/);
  } finally { backup.close(); }
});

test("v1 records survive structured work, explicit optional skip, multi-parent check, interruption and revision", t => {
  const { input, store, mission, target } = fixture(t);
  const old = store.createMission(input);
  store.success(store.start(store.queued()!), "legacy");
  store.finalize(old.id, "accepted", "old memory", target(old.id));
  const previous = store.snapshot();
  const { id } = store.createMission({ ...input, steps: [
    research[0]!, { ...research[1]!, required: false },
    { ...research[2]!, dependsOn: ["research", "analysis"], action: "check", actor: "System", condition: operations.check[1] },
    research[3]!,
  ] });
  store.start(store.queued()!);
  store.recover();
  assert.equal(currentStep(mission(id))?.status, "interrupted");
  assert.equal(store.queued(), undefined);
  store.retry(id, target(id));
  store.success(store.start(store.queued()!), "report");
  assert.equal(store.queued(), undefined);
  assert.throws(() => store.workflowAction(id, { target: target(id), action: "run", stepId: "report" }));
  store.workflowAction(id, { target: target(id), action: "skip", stepId: "analysis" });
  store.workflowAction(id, { target: target(id), action: "run", stepId: "report" });
  assert.equal(mission(id).flow?.steps[1]?.status, "skipped");
  const oldReview = target(id);
  store.workflowAction(id, { target: oldReview, stepId: "review", action: "confirm" });
  store.revise(id, "new version", target(id));
  store.success(store.start(store.queued()!), "changed");
  assert.equal(currentStep(mission(id))?.id, "analysis");
  assert.throws(() => store.workflowAction(id, { target: oldReview, stepId: "review", action: "confirm" }));
  store.workflowAction(id, { target: target(id), action: "run", stepId: "analysis" });
  assert.equal(store.queued()?.stepId, "analysis");
  assert.ok(store.events(id).some(e => e.type === "workflow.skip"));
  assert.deepEqual(previous.artifacts, store.snapshot().artifacts);
  assert.deepEqual(previous.memories, store.snapshot().memories);
  assert.deepEqual(previous.assets, store.snapshot().assets.slice(0, previous.assets.length));
  assert.deepEqual(previous.missions[0], mission(old.id));
});

function development(t: TestContext) {
  const f = fixture(t);
  const { input, store, mission, target, runtime } = f;
  const { id } = store.createMission({ ...input, steps: software, development: { base, repository: "fixture" } });
  function run(report: string) {
    const e = store.start(store.queued()!);
    const w: Workspace = { missionId: id, executionId: e.id, repository: "fixture", cwd: "", branch: "",
      base, parent: mission(id).flow!.result?.commit ?? base };
    store.reserveWorkspace(e, w);
    try { store.success(e, report, commit); }
    catch (error) { store.fail(e, String(error)); }
  }
  run("Mock implementation");
  run("missing pass marker");
  assert.equal(mission(id).status, "blocked");
  assert.equal(store.queued(), undefined);
  store.retry(id, target(id));
  run("Mock verification\nVERIFIED");
  const act = (action: WorkflowAction["action"]) => store.workflowAction(id, { stepId: currentStep(mission(id))!.id,
    action, target: target(id), commit, from: runtime.commit, previousId: runtime.updates.at(-1)?.id ?? null });
  act("confirm");
  return { ...f, act, id };
}

test("independent workflow evidence rejects substitutions, failure needs fresh authorization, rollback invalidates acceptance", t => {
  const { act, id, store, target, runtime, mission } = development(t);
  act("skip");
  assert.throws(() => act("confirm"));
  act("approve");
  assert.throws(() => store.finalize(id, "accepted", "", target(id)));
  const request = act("apply")!;
  if (!("operationId" in request)) assert.fail();
  const evidence = workflowEvidence(store.path, request, "fixture");
  assert.throws(() => accepted(store.path, evidence.approval.id));
  for (const change of [{ operationId: "other" }, { approvalId: "other" }, { output: { ...request.output, revision: 1 } },
    { commit: base }, { executionId: "other" }, { from: commit }, { previousId: "unseen" }])
    assert.throws(() => workflowEvidence(store.path, { ...request, ...change }, "fixture"));
  assert.throws(() => store.revise(id, "while applying", target(id)));
  assert.throws(() => store.finalize(id, "cancelled", "", target(id)));
  runtime.updates.push({ id: request.operationId, at: "", phase: "failed" });
  store.reconcileUpdates();
  assert.equal(currentStep(mission(id))?.status, "failed");
  assert.throws(() => act("apply"));
  act("retry");
  assert.equal(currentStep(mission(id))?.action, "approve");
  act("approve");
  const second = act("apply")!;
  if (!("operationId" in second)) assert.fail();
  assert.notEqual(second.approvalId, request.approvalId);
  assert.throws(() => workflowEvidence(store.path, request, "fixture"));
  runtime.commit = commit;
  runtime.current = second;
  runtime.updates.push({ id: second.operationId, phase: "succeeded", action: "apply", from: base, at: "", commit, missionId: id });
  store.recover();
  assert.equal(currentStep(mission(id))?.action, "accept");
  assert.throws(() => store.finalize(id, "accepted", "", target(id)));
  act("confirm");
  runtime.commit = base;
  assert.throws(() => store.finalize(id, "accepted", "", target(id)));
  store.revise(id, "fix after rollback", target(id));
  assert.equal(mission(id).flow!.approval, undefined);
  assert.equal(store.queued()?.stepId, "implement");
  assert.equal(store.snapshot().artifacts.length, 0);
});

test("preview and unacknowledged apply recover as interrupted and cannot silently replay", t => {
  const { store, id, act, mission } = development(t);
  act("start");
  store.recover();
  assert.equal(currentStep(mission(id))?.status, "interrupted");
  assert.throws(() => act("confirm"));
  act("skip");
  act("approve");
  act("apply");
  store.recover();
  assert.equal(currentStep(mission(id))?.status, "interrupted");
  assert.throws(() => act("apply"));
  assert.equal(store.queued(), undefined);
});

test("review criteria require a note, the current step is visible, and generic controls omit deployment", async t => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { tsImport } = await import("tsx/esm/api");
  const { WorkflowProgress, StepActions } = await tsImport("../src/web/Workflow.tsx", import.meta.url);
  const { store, runtime, mission, target, input } = fixture(t);
  const { id } = store.createMission({ ...input, steps: [research[0]!,
    { ...research[3]!, dependsOn: ["research"], requireNote: true }] });
  store.success(store.start(store.queued()!), "mock");
  const progress = renderToStaticMarkup(createElement(WorkflowProgress, { mission: mission(id) }));
  assert.match(progress, /判断メモ必須/);
  assert.match(progress, /判断待ち/);
  const ui = renderToStaticMarkup(createElement(StepActions, { mission: mission(id), runtime, feedback: "" }));
  assert.match(ui, /確認して次へ/);
  assert.doesNotMatch(ui, /反映|プレビュー/);
  const action = { target: target(id), stepId: "review", action: "confirm" as const };
  assert.throws(() => store.workflowAction(id, action));
  store.workflowAction(id, { ...action, feedback: "justification" });
  assert.equal(store.snapshot().executions.at(-1)?.note, "justification");
});

test("failed optional Agent task can be explicitly skipped; result remains the pinned earlier report", t => {
  const { store, input, target, mission } = fixture(t);
  const { id } = store.createMission({ ...input, steps: [research[0]!, { ...research[1]!, required: false }] });
  const output = store.success(store.start(store.queued()!), "report");
  store.workflowAction(id, { target: target(id), stepId: "analysis", action: "run" });
  store.fail(store.start(store.queued()!), "failure");
  const failed = target(id);
  store.workflowAction(id, { target: failed, stepId: "analysis", action: "skip" });
  assert.equal(currentStep(mission(id)), undefined);
  assert.throws(() => store.retry(id, failed));
  assert.deepEqual(store.finalize(id, "accepted", "", target(id)).decisionTarget?.output, output);
});

test("preview cannot be confirmed or skipped while its process is stopping", t => {
  const { store, act, id, mission } = development(t);
  act("start");
  const attempt = currentStep(mission(id))!.executionId!;
  store.previewResult(id, attempt, { ready: { url: "fixture", cwd: "fixture", dataDir: "fixture" } });
  act("stop");
  assert.equal(currentStep(mission(id))?.status, "running");
  assert.throws(() => act("confirm"));
  assert.throws(() => act("skip"));
  assert.throws(() => store.previewResult(id, "stale", { stopped: true }));
  store.previewResult(id, attempt, { stopped: true });
  act("confirm");
  assert.equal(currentStep(mission(id))?.action, "approve");
});
