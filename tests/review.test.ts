import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionTarget, type Mission, type State } from "../src/domain/model.ts";
import { Engine } from "../src/server/engine.ts";
import { CodexHarness, DemoHarness, type Harness, type ReviewRequest } from "../src/server/harness.ts";
import { makeApi } from "../src/server/api.ts";
import { Store, TargetConflict } from "../src/server/store.ts";
import { accepted, fingerprint } from "../src/updater/state.ts";

function fixture(t: TestContext, harness: Harness) {
  const store = new Store(":memory:");
  const engine = new Engine(store, { demo: new DemoHarness(), codex: harness });
  const app = makeApi(store, engine, async () => "", () => ({}));
  t.after(async () => {
    await engine.drain();
    await app.close();
    store.close();
  });
  const base = {
    projectId: store.createProject("Review", "").id,
    agentId: store.createAgent("Author", "Explain evidence", "codex").id,
    title: "Review", objective: "Inspect", currentState: "old", desiredState: "new",
    workflow: "Check tests", inputs: [], intent: "requested" as const,
  };
  const { id } = store.createMission(base);
  const target = () => decisionTarget(store.get<Mission>("mission", id), store.snapshot())!;
  const post = (action: string, payload: object) =>
    app.inject({ method: "POST", url: "/api/missions/" + id + "/" + action, payload });
  const ask = (question: string, previousTurnId: string | null = null) =>
    post("questions", { target: target(), question, previousTurnId });
  const settle = async () => {
    await engine.drain();
    engine.draining = false;
    const res = await app.inject({ method: "GET", url: "/api/state" });
    return (res.json() as State).reviewTurns.at(-1)!;
  };
  const complete = (report: string) => store.success(store.start(store.queued()!), report);
  return { app, store, base, id, engine, target, post, ask, settle, complete };
}

function domain({ missions, tasks, executions, assets, artifacts, products, memories }: State) {
  return { missions, tasks, executions, assets, artifacts, products, memories };
}

test("questions pin the report and agent, carry prior Q&A only within that target, and archive both revisions", async t => {
  const requests: ReviewRequest[] = [];
  const { store, base, id, target, post, ask, settle, complete } = fixture(t, {
    run: async () => assert.fail("must never run a Task"),
    answer: async r => { requests.push(r); return "Evidence " + requests.length; },
  });
  const first = complete("first report");
  const old = target();
  const before = domain(store.snapshot());
  const response = await ask("Explain");
  assert.equal(response.statusCode, 202);
  const turn = await settle();
  assert.equal(turn.status, "completed");
  assert.equal(turn.answer, "Evidence 1");
  assert.equal(turn.agentId, base.agentId);
  assert.deepEqual(turn.target, old);
  assert.equal((await ask("Explain")).statusCode, 409);
  assert.equal((await ask("What tests?", turn.id)).statusCode, 202);
  const followUp = await settle();
  assert.deepEqual(requests[1]!.history, [turn]);
  assert.equal(requests[1]!.agent.id, base.agentId);
  assert.equal(requests[1]!.mission.workflow, base.workflow);
  assert.equal(requests[1]!.mission.objective, base.objective);
  assert.deepEqual(requests[1]!.report, store.asset(first));
  assert.deepEqual(domain(store.snapshot()), before);

  assert.equal((await post("revise", { target: old, instruction: "Change" })).statusCode, 200);
  const second = complete("second report");
  const current = target();
  assert.equal((await post("questions", { target: old, question: "stale", previousTurnId: followUp.id })).statusCode, 409);
  assert.equal((await ask("wrong history", followUp.id)).statusCode, 409);
  assert.equal((await ask("Explain again")).statusCode, 202);
  const next = await settle();
  assert.deepEqual(requests[2]!.report, store.asset(second));
  assert.equal(requests[2]!.task.objective, "Change");
  assert.deepEqual(requests[2]!.history, []);
  const artifact = store.finalize(id, "accepted", "lesson", current);
  assert.deepEqual(artifact.decisionTarget?.output, second);
  const ref = artifact.refs.find(r => r.assetId === "review-" + id)!;
  assert.equal(store.asset(ref).kind, "log");
  assert.deepEqual(JSON.parse(store.asset(ref).content), [turn, followUp, next]);
  assert.equal(store.asset(first).content, "first report");
  assert.equal(store.asset(second).content, "second report");
  assert.ok(store.productRefs(base.projectId).some(r => r.assetId === ref.assetId));
  const closed = store.snapshot();
  assert.equal((await post("questions", { target: current, question: "closed", previousTurnId: next.id })).statusCode, 409);
  assert.deepEqual(store.snapshot(), closed);
});

test("only an exact review target can ask, with no client overrides", async t => {
  const { store, target, post, ask } = fixture(t, new DemoHarness());
  assert.equal((await ask("queued")).statusCode, 409);
  const execution = store.start(store.queued()!);
  assert.equal((await ask("running")).statusCode, 409);
  store.fail(execution, "fixture");
  assert.equal((await ask("blocked")).statusCode, 409);
  store.retry(execution.missionId, target());
  store.success(store.start(store.queued()!), "ready");
  const request = { question: "why", previousTurnId: null, target: target() };
  const before = store.snapshot();
  for (const change of [{ question: " " }, { question: "q".repeat(8001) }, { target: undefined },
      { previousTurnId: undefined }, { write: true }, { agentId: "another" }, { history: [] }])
    assert.equal((await post("questions", { ...request, ...change })).statusCode, 400);
  for (const change of [{ version: 0 }, { taskId: "x" }, { executionId: execution.id },
      { output: null }, { output: { ...request.target.output, revision: 2 } }])
    assert.equal((await post("questions", { ...request, target: { ...request.target, ...change } })).statusCode, 409);
  assert.deepEqual(store.snapshot(), before);
});

test("one worker, explicit cancellation, stale interrupts and shutdown drain keep decision and output intact", async t => {
  let finish!: (answer: string) => void;
  const pending = new Promise<string>(resolve => { finish = resolve; });
  const { store, base, id, engine, target, ask, post, settle, complete } = fixture(t, {
    run: async () => assert.fail("worker is busy"), answer: () => pending,
  });
  complete("unchanged");
  store.createMission(base);
  const before = domain(store.snapshot());
  const res = await ask("wait");
  const turnId = res.json().id;
  assert.equal(store.snapshot().reviewTurns[0]!.status, "running");
  engine.tick();
  assert.equal((await ask("duplicate", turnId)).statusCode, 409);
  for (const outcome of ["accepted", "rejected", "cancelled"])
    assert.equal((await post("finalize", { target: target(), outcome })).statusCode, 409);
  assert.equal((await post("revise", { target: target(), instruction: "no" })).statusCode, 409);
  assert.equal((await post("interrupt", { target: target() })).statusCode, 409);
  assert.equal((await post("questions/interrupt", { target: target(), turnId: "other" })).statusCode, 409);
  assert.equal((await post("questions/interrupt", { target: { ...target(), version: 0 }, turnId })).statusCode, 409);
  let stopped = false;
  const drained = engine.drain().then(() => { stopped = true; });
  assert.equal((await ask("late")).statusCode, 503);
  const cancel = () => post("questions/interrupt", { target: target(), turnId });
  assert.equal((await cancel()).statusCode, 200);
  assert.equal((await cancel()).statusCode, 409);
  assert.equal(stopped, false);
  finish("ignore late answer");
  await drained;
  const turn = await settle();
  assert.equal(turn.status, "cancelled");
  assert.equal(turn.answer, null);
  assert.deepEqual(domain(store.snapshot()), before);
  assert.throws(() => store.endReview(turn.id, { status: "completed", answer: "late" }), TargetConflict);
  const artifact = store.finalize(id, "rejected", "", target());
  assert.ok(artifact.refs.some(r => r.assetId === "review-" + id));
});

test("failure and empty response need explicit resubmission, never fall back to Task permissions", async t => {
  let calls = 0;
  const { store, engine, id, ask, settle, target, complete } = fixture(t, {
    run: async () => assert.fail("no task fallback"),
    answer: async () => {
      if (++calls === 1) throw new Error("unavailable");
      return calls === 2 ? "" : "OK";
    },
  });
  complete("saved");
  const before = domain(store.snapshot());
  await ask("question");
  const failed = await settle();
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "unavailable");
  engine.tick();
  assert.equal(calls, 1);
  await ask("question", failed.id);
  const empty = await settle();
  assert.equal(empty.status, "failed");
  await ask("question", empty.id);
  assert.equal((await settle()).answer, "OK");
  assert.deepEqual(domain(store.snapshot()), before);
  store.revise(id, "later", target());
  const artifact = store.finalize(id, "cancelled", "", target());
  assert.ok(artifact.refs.some(r => r.assetId === "review-" + id));
});

test("v1 backup and restart keep replies and interrupt unfinished turns without rewriting historical records", async t => {
  const dir = mkdtempSync(join(tmpdir(), "review-v1-"));
  const store = new Store(join(dir, "original.sqlite"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = {
    projectId: store.createProject("Old", "").id, agentId: store.createAgent("Demo", "", "demo").id,
    title: "Test", objective: "Check", currentState: "", desiredState: "", workflow: "",
    intent: "requested" as const, inputs: [],
  };
  const legacy = store.createMission(base);
  store.success(store.start(store.queued()!), "old");
  store.finalize(legacy.id, "accepted", "", decisionTarget(store.get<Mission>("mission", legacy.id), store.snapshot())!);
  const { id } = store.createMission(base);
  store.success(store.start(store.queued()!), "under review");
  const mission = store.get<Mission>("mission", id);
  delete mission.version;
  store.put("mission", id, mission);
  const target = decisionTarget(mission, store.snapshot())!;
  const before = domain(store.snapshot());
  const one = store.startReview(id, target, "first", null);
  store.endReview(one.turn.id, { status: "completed", answer: "saved" });
  store.startReview(id, target, "pending", one.turn.id);
  const backup = await store.save(join(dir, "saves"));
  const reopened = new Store(backup);
  try {
    assert.equal(fingerprint(reopened.db), fingerprint(store.db));
    reopened.recover();
    const after = reopened.snapshot();
    assert.deepEqual(domain(after), before);
    assert.deepEqual(after.reviewTurns.map(r => r.status), ["completed", "interrupted"]);
    assert.equal(after.reviewTurns[0]!.answer, "saved");
    reopened.recover();
    assert.deepEqual(reopened.snapshot(), after);
    const next = reopened.startReview(id, target, "continue", after.reviewTurns[1]!.id);
    assert.deepEqual(next.history, after.reviewTurns);
    reopened.endReview(next.turn.id, { status: "completed", answer: "done" });
    const artifact = reopened.finalize(id, "accepted", "", target);
    assert.deepEqual(accepted(backup, artifact.id).target, target);
    assert.deepEqual(reopened.snapshot().artifacts[0], before.artifacts[0]);
    assert.deepEqual(reopened.snapshot().assets.slice(0, before.assets.length), before.assets);
  } finally { reopened.close(); }
});

test("mock CLI gets the complete fixed report and only a read-only temporary workspace even when Task writes are enabled", async t => {
  const previousWrite = process.env.ORCH_CODEX_WRITE;
  process.env.ORCH_CODEX_WRITE = "1";
  t.after(() => {
    if (previousWrite === undefined) delete process.env.ORCH_CODEX_WRITE;
    else process.env.ORCH_CODEX_WRITE = previousWrite;
  });
  const dir = mkdtempSync(join(tmpdir(), "review-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, "fake-codex");
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const input = fs.readFileSync(0, "utf8").split("\\n");
const data = JSON.parse(input.at(-1));
fs.writeFileSync(args[args.indexOf("-o")+1], JSON.stringify({
  args, cwd: process.cwd(), data, write: process.env.ORCH_CODEX_WRITE
}));
`, { mode: 0o755 });
  const codex = new CodexHarness({
    enabled: true, write: true, workspace: dir, outputDir: join(dir, "output"), executable, timeoutMs: 5000,
  });
  const { ask, settle, complete, store, base } = fixture(t, codex);
  const ref = complete("x".repeat(18000) + " verification detail");
  store.addAsset("Unrelated", "report", "do not include", ref.assetId);
  await ask("Explain");
  const first = await settle();
  assert.equal(first.status, "completed", first.error ?? "");
  const { args, cwd, data, write } = JSON.parse(first.answer!);
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.equal(args[args.indexOf("--web-search") + 1], "disabled");
  for (const flag of ['approval_policy="never"', "--ignore-user-config", "--ephemeral",
      "--no-subagents", "--no-read-memories", "mcp_servers={}"])
    assert.ok(args.includes(flag), flag);
  for (const feature of ["shell_tool", "unified_exec", "apps", "plugins", "hooks", "memories",
      "computer_use", "browser_use", "image_generation", "goals", "view_image", "multi_agent_v2"])
    assert.equal(args[args.indexOf(feature) - 1], "--disable", feature);
  assert.ok(!args.includes("workspace-write"));
  assert.equal(write, undefined);
  assert.notEqual(cwd, dir);
  assert.equal(existsSync(cwd), false);
  assert.equal(existsSync(codex.options.outputDir), false);
  assert.deepEqual(data.report, store.asset(ref));
  assert.equal(data.mission.workflow, base.workflow);
  assert.equal(data.agent.id, base.agentId);
  assert.equal(data.question, "Explain");
  assert.deepEqual(data.history, []);
  await ask("details?", first.id);
  const second = await settle();
  assert.deepEqual(JSON.parse(second.answer!).data.history, [
    { question: "Explain", answer: first.answer, status: "completed" },
  ]);
});

test("a Task-only adapter fails closed, with no side effect or automatic retry", async t => {
  let calls = 0;
  const { store, ask, settle, complete, engine } = fixture(t, {
    run: async () => { calls++; return "wrong path"; },
  });
  complete("report");
  const before = domain(store.snapshot());
  await ask("change the report");
  const failed = await settle();
  assert.equal(failed.status, "failed");
  assert.match(failed.error!, /読み取り専用/);
  engine.tick();
  assert.equal(calls, 0);
  assert.deepEqual(domain(store.snapshot()), before);
  assert.deepEqual(store.snapshot().reviewTurns, [failed]);
});
