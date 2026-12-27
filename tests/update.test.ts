import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decisionTarget, type Mission } from "../src/domain/model.ts";
import { Store } from "../src/server/store.ts";
import { Engine } from "../src/server/engine.ts";
import { makeApi } from "../src/server/api.ts";
import { accepted, fingerprint, readState } from "../src/updater/state.ts";
import { verifyCommit } from "../src/updater/release.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "orch-state-"));
  const path = join(dir, "state.sqlite");
  const store = new Store(path);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const input = {
    projectId: store.createProject("Dev", "").id,
    agentId: store.createAgent("Demo", "", "demo").id,
    title: "Change", objective: "Check", currentState: "", desiredState: "",
    workflow: "", intent: "requested" as const, inputs: [],
  };
  return { dir, store, path, input };
}

test("update requires accepted decision with exact revision, never guesses from legacy refs", t => {
  const { store, path, input } = fixture(t);
  for (const outcome of ["rejected", "accepted"] as const) {
    const { id } = store.createMission(input);
    const target = () => decisionTarget(store.get<Mission>("mission", id), store.snapshot())!;
    store.success(store.start(store.queued()!), "old");
    store.revise(id, "fix", target());
    const output = store.success(store.start(store.queued()!), "new");
    const a = store.finalize(id, outcome, "lesson", target());
    if (outcome === "rejected") assert.throws(() => accepted(path, a.id));
    else {
      const before = store.snapshot();
      assert.deepEqual(accepted(path, a.id).target.output, output);
      assert.equal(output.revision, 2);
      assert.deepEqual(store.snapshot(), before);
      // Simulate the serialized historical format in a fixture.
      store.db.prepare("UPDATE records SET data=json_remove(data,'$.decisionTarget') WHERE kind='artifact' AND id=?").run(a.id);
      assert.throws(() => accepted(path, a.id), /accepted Artifact/);
    }
  }
});

test("managed boot rejects missing and unknown schemas without resetting their version", t => {
  const { dir, store, path } = fixture(t);
  assert.throws(() => readState(join(dir, "absent.sqlite"), fingerprint));
  store.db.exec("PRAGMA user_version=2");
  assert.throws(() => readState(path, fingerprint), /existing v1/);
  assert.throws(() => new Store(path), /Unsupported database version/);
  assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, 2);
});

test("shutdown waits for the current execution, freezes writes and preserves queued work", async t => {
  const { store, dir, input } = fixture(t);
  const first = store.createMission(input);
  const second = store.createMission(input);
  let finish!: (report: string) => void;
  const done = new Promise<string>(resolve => { finish = resolve; });
  const harness = { run: () => done };
  const engine = new Engine(store, { demo: harness, codex: harness });
  const app = makeApi(store, engine, async () => "", () => ({}));
  t.after(() => app.close());
  engine.tick();
  const draining = engine.drain();
  assert.equal((await app.inject({ method: "POST", url: "/api/projects", payload: { name: "Late" } })).statusCode, 503);
  assert.equal(store.get<Mission>("mission", first.id).status, "running");
  finish("finished");
  await draining;
  engine.tick();
  assert.equal(store.get<Mission>("mission", first.id).status, "review");
  assert.equal(store.queued()?.missionId, second.id);
  const save = await store.save(join(dir, "saves"));
  const digest = readState(save, fingerprint);
  assert.equal(digest, fingerprint(store.db));
  for (let i = 0; i < 210; ++i) store.event("test", "test");
  const full = fingerprint(store.db);
  const recent = store.events();
  store.event("test", "new");
  assert.notEqual(full, fingerprint(store.db));
  const copy = new DatabaseSync(save);
  try {
    assert.equal(fingerprint(copy), digest);
    assert.equal(recent.length, 200);
  } finally { copy.close(); }
});

test("mutable Git references, tags by name, abbreviations and options are rejected", () => {
  for (const ref of ["HEAD", "latest", "main", "v1", "bcf3277", "--help", "a".repeat(40) + "^"])
    assert.throws(() => verifyCommit(".", ref), /full lowercase SHA/);
});
