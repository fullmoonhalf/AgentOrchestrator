import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Store, TargetConflict } from "../src/server/store.ts";
import { Engine } from "../src/server/engine.ts";
import { DemoHarness } from "../src/server/harness.ts";
import { makeApi } from "../src/server/api.ts";
import { decisionTarget, sameTarget, type Intent, type Mission } from "../src/domain/model.ts";

function setup(t: TestContext, intent: Intent = "requested") {
  const store = new Store(":memory:");
  const demo = new DemoHarness();
  const engine = new Engine(store, { demo, codex: demo });
  const app = makeApi(store, engine, async () => "", () => ({}));
  t.after(async () => {
    await app.close();
    store.close();
  });
  const { id } = store.createMission({
    projectId: store.createProject("Test", "").id,
    agentId: store.createAgent("Test", "", "demo").id,
    title: "Review",
    objective: "Check",
    currentState: "",
    desiredState: "",
    workflow: "",
    inputs: [],
    intent,
  });
  const target = () =>
    decisionTarget(store.get<Mission>("mission", id), store.snapshot())!;
  const post = (action: string, payload: object) =>
    app.inject({ method: "POST", url: "/api/missions/" + id + "/" + action, payload });
  const start = () => store.start(store.queued()!);
  return { store, engine, id, start, post, target };
}

for (const action of ["accepted", "rejected", "cancelled", "revise"]) {
  test("Rev.1 cannot act on Rev.2: " + action, async (t) => {
    const { store, post, start, target } = setup(t);
    store.success(start(), "first");
    const old = target();
    assert.equal((await post("revise", { target: old, instruction: "fix" })).statusCode, 200);
    store.success(start(), "second");
    const before = store.snapshot();
    const res = action === "revise"
      ? await post("revise", { target: old, instruction: "again" })
      : await post("finalize", { target: old, outcome: action, feedback: "stale" });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(store.snapshot(), before);
  });
}

test("a replayed retry cannot enqueue the next failed execution", async (t) => {
  const { store, post, start, target } = setup(t);
  store.fail(start(), "failed");
  const request = { target: target() };
  const results = await Promise.all([post("retry", request), post("retry", request)]);
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
  store.fail(start(), "failed");
  const before = store.snapshot();
  assert.equal((await post("retry", request)).statusCode, 409);
  const mixed = { ...target(), executionId: request.target.executionId };
  assert.equal((await post("retry", { target: mixed })).statusCode, 409);
  assert.equal((await post("finalize", { ...request, outcome: "cancelled" })).statusCode, 409);
  assert.equal(store.queued(), undefined);
  assert.deepEqual(store.snapshot(), before);
  const retries = before.events.filter((e) => e.type === "mission.retry");
  assert.equal(retries.length, 1);
  assert.equal(retries[0]!.executionId, request.target.executionId);
});

test("queued cancellation cannot survive an intent round trip", async (t) => {
  const { store, post, target } = setup(t, "pending");
  const old = target();
  for (const intent of ["deferred", "pending"]) {
    assert.equal((await post("intent", { target: target(), intent })).statusCode, 200);
    assert.equal(store.queued(), undefined);
  }
  assert.equal((await post("finalize", { target: old, outcome: "cancelled" })).statusCode, 409);
  assert.equal((await post("intent", { target: old, intent: "requested" })).statusCode, 409);
  assert.equal(store.queued(), undefined);
});

test("only the exact reviewed output can be accepted and audited", async (t) => {
  const { store, id, post, start, target } = setup(t);
  const first = store.success(start(), "first");
  const initial = target();
  store.revise(id, "fix", initial);
  const second = store.success(start(), "second");
  const current = target();
  assert.equal(sameTarget(initial, current), false);
  assert.equal(sameTarget(current, target()), true);
  const before = store.snapshot();
  for (const change of [
    { output: first },
    { output: { ...second, assetId: "another" } },
    { output: null },
    { taskId: initial.taskId },
    { executionId: initial.executionId },
    { status: "queued" as const },
    { version: initial.version },
  ]) {
    const mixed = { ...current, ...change };
    assert.equal(sameTarget(current, mixed), false);
    assert.throws(() => store.finalize(id, "accepted", "", mixed), TargetConflict);
    const res = await post("finalize", { target: mixed, outcome: "accepted" });
    assert.equal(res.statusCode, 409);
  }
  assert.deepEqual(store.snapshot(), before);
  const request = { target: current, outcome: "accepted", feedback: "lesson" };
  const result = await post("finalize", request);
  assert.equal(result.statusCode, 200);
  assert.equal((await post("finalize", request)).statusCode, 409);
  const { artifacts, memories, assets } = store.snapshot();
  assert.equal(artifacts.length, 1);
  assert.equal(memories.length, 1);
  assert.deepEqual(artifacts[0]!.decisionTarget, current);
  assert.deepEqual(artifacts[0]!.decisionTarget?.output, second);
  assert.deepEqual(artifacts[0]!.refs.slice(0, 2), [first, second]);
  const log = JSON.parse(assets.find((a) => a.kind === "log")!.content);
  assert.deepEqual(JSON.parse(log.at(-1).message), { target: current, feedback: "lesson" });
  assert.equal(log.at(-1).executionId, current.executionId);
  const revision = store.events(id).find((e) => e.type === "mission.revision_requested")!;
  assert.deepEqual(JSON.parse(revision.message), { target: initial, instruction: "fix" });
});

test("missing or malformed targets never default to the current state", async (t) => {
  const { store, post, start, target } = setup(t);
  store.success(start(), "review");
  const before = store.snapshot();
  for (const op of ["finalize", "revise", "retry", "intent", "interrupt"]) {
    const res = await post(op, { outcome: "accepted", instruction: "fix", intent: "requested" });
    assert.equal(res.statusCode, 400);
  }
  const res = await post("finalize", {
    outcome: "accepted", target: { ...target(), output: { assetId: "a", revision: 0 } },
  });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(store.snapshot(), before);
});

for (const intent of ["pending", "deferred"] as const) {
  test(intent + " cannot run even with a previously queued task", async (t) => {
    const { store, engine, post, target } = setup(t);
    const candidate = store.queued()!;
    assert.equal((await post("intent", { intent, target: target() })).statusCode, 200);
    engine.tick();
    assert.throws(() => store.start(candidate), TargetConflict);
    assert.equal(store.snapshot().executions.length, 0);
    const res = await post("finalize", { outcome: "cancelled", target: target() });
    assert.equal(res.statusCode, 200);
    assert.equal(store.snapshot().tasks[0]!.status, "cancelled");
  });
}

test("a stale interrupt or completion cannot change the next attempt", async (t) => {
  const { store, engine, post, target, start } = setup(t);
  const old = start();
  const stale = target();
  store.fail(old, "unknown", "interrupted");
  assert.equal((await post("retry", { target: target() })).statusCode, 200);
  engine.tick();
  const active = target();
  assert.equal((await post("interrupt", { target: stale })).statusCode, 409);
  assert.throws(() => store.success(old, "late report"), TargetConflict);
  assert.throws(() => store.fail(old, "late failure"), TargetConflict);
  assert.deepEqual(target(), active);
  assert.equal((await post("interrupt", { target: active })).statusCode, 200);
  await engine.drain();
  const state = store.snapshot();
  assert.deepEqual(state.executions.map((e) => e.status), ["interrupted", "cancelled"]);
  assert.equal(state.assets.length, 0);
  assert.equal(store.queued(), undefined);
});
