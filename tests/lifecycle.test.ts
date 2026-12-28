import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/server/store.ts";
import { Engine } from "../src/server/engine.ts";
import { DemoHarness, CodexHarness } from "../src/server/harness.ts";
import { makeApi } from "../src/server/api.ts";
import { decisionTarget, type Mission, type Task, type Execution } from "../src/domain/model.ts";

test("mission lifecycle, fixed revision, memory, recovery, save/load", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orch-"));
  let store = new Store(join(dir, "state.sqlite"));
  try {
    const demo = new DemoHarness();
    const engine = new Engine(store, { demo, codex: demo });
    const p = store.createProject("Test", ""),
      a = store.createAgent("Reviewer", "Review", "demo");
    const base = {
      projectId: p.id,
      agentId: a.id,
      title: "First",
      objective: "Inspect",
      currentState: "old",
      desiredState: "new",
      workflow: "review",
      intent: "pending" as const,
      inputs: [],
    };
    const target = (id: string) =>
      decisionTarget(store.get<Mission>("mission", id), store.snapshot())!;
    const m = store.createMission(base);
    engine.tick();
    assert.equal(store.get<Mission>("mission", m.id).status, "queued");
    store.setIntent(m.id, "requested", target(m.id));
    engine.tick();
    await engine.drain();
    engine.draining = false;
    assert.equal(store.get<Mission>("mission", m.id).status, "review");
    store.revise(m.id, "Fix details", target(m.id));
    engine.tick();
    await engine.drain();
    engine.draining = false;
    const tasks = store.all<Task>("task").filter((t) => t.missionId === m.id);
    assert.equal(tasks.length, 2);
    assert.equal(tasks[1]!.dependsOn, tasks[0]!.id);
    assert.equal(tasks[0]!.output!.revision, 1);
    assert.equal(tasks[1]!.output!.revision, 2);
    assert.equal(tasks[0]!.output!.assetId, tasks[1]!.output!.assetId);
    const reviewed = target(m.id);
    const art = store.finalize(m.id, "accepted", "Keep fixed inputs.", reviewed);
    assert.deepEqual(art.decisionTarget?.output, tasks[1]!.output);
    assert.equal(art.refs.length, 4);
    assert.equal(store.asset(art.refs[2]!).kind, "log");
    assert.throws(() => store.finalize(m.id, "accepted", "", reviewed));
    const next = store.createMission({
      ...base,
      title: "Next",
      inputs: [tasks[0]!.output!],
      intent: "requested",
    });
    engine.tick();
    await engine.drain();
    engine.draining = false;
    const t = store.all<Task>("task").find((t) => t.missionId === next.id)!;
    assert.match(store.asset(t.output!).content, /Rev\.1/);
    assert.match(store.asset(t.output!).content, /Keep fixed inputs/);
    const interrupt = store.createMission({
      ...base,
      title: "Interrupt",
      intent: "requested",
    });
    engine.tick();
    engine.interrupt(interrupt.id, target(interrupt.id));
    await engine.drain();
    engine.draining = false;
    assert.equal(store.get<Mission>("mission", interrupt.id).status, "blocked");
    store.retry(interrupt.id, target(interrupt.id));
    const pending = store.queued()!;
    assert.equal(pending.missionId, interrupt.id);
    const interrupted = store.start(pending);
    store.close();
    store = new Store(join(dir, "state.sqlite"));
    store.recover();
    assert.equal(
      store.get<Execution>("execution", interrupted.id).status,
      "interrupted",
    );
    assert.equal(store.get<Mission>("mission", interrupt.id).status, "blocked");
    const path = await store.save(join(dir, "saves"));
    const loaded = new Store(path);
    try {
      assert.equal(loaded.get<Mission>("mission", m.id).artifactId, art.id);
      assert.equal(loaded.asset(tasks[0]!.output!).revision, 1);
    } finally {
      loaded.close();
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("API and fake Codex adapter (no real model or external calls)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orch-cli-"));
  const store = new Store(join(dir, "db.sqlite"));
  const demo = new DemoHarness();
  const executable = join(dir, "fake-codex");
  await writeFile(
    executable,
    `#!/usr/bin/env node
const fs=require('fs');const args=process.argv.slice(2);let s='';process.stdin.on('data',v=>s+=v);process.stdin.on('end',()=>{if(!args.includes('read-only')||!s.includes('Inspect source'))process.exit(2);fs.writeFileSync(args[args.indexOf('-o')+1],'# Mock report');console.error('secret-stderr');console.log(JSON.stringify({type:'turn.completed',token:'secret-event'}));});
`,
    { mode: 0o755 },
  );
  const engine = new Engine(store, {
    demo,
    codex: new CodexHarness({
      enabled: true,
      write: false,
      workspace: dir,
      outputDir: join(dir, "output"),
      executable,
      timeoutMs: 5000,
    }),
  });
  const app = makeApi(
    store,
    engine,
    () => store.save(join(dir, "saves")),
    () => ({}),
  );
  try {
    const p = store.createProject("Dev", ""),
      a = store.createAgent("Dev", "Read only", "codex");
    const r = await app.inject({
      method: "POST",
      url: "/api/missions",
      payload: {
        projectId: p.id,
        agentId: a.id,
        title: "Audit",
        objective: "Inspect source",
        intent: "requested",
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    const m = r.json() as Mission;
    engine.tick();
    await engine.drain();
    assert.equal(store.get<Mission>("mission", m.id).status, "review");
    const t = store.all<Task>("task")[0]!;
    assert.equal(store.asset(t.output!).content, "# Mock report");
    assert.ok(store.events(m.id).some((e) => e.type === "codex.event" && e.message === "turn.completed"));
    assert.doesNotMatch(JSON.stringify(store.events(m.id)), /secret-stderr|secret-event/);
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/projects",
          payload: { name: "Unsafe" },
        })
      ).statusCode,
      503,
    );
    assert.equal(
      (
        await app.inject({
          method: "GET",
          url: "/api/state",
          headers: { host: "evil.test" },
        })
      ).statusCode,
      403,
    );
  } finally {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("v1 records reopen without backfilling historical decisions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orch-v1-"));
  const path = join(dir, "v1.sqlite");
  let store = new Store(path);
  try {
    const project = store.createProject("Compatibility", "");
    const base = {
      projectId: project.id,
      agentId: store.createAgent("Test", "", "demo").id,
      title: "Legacy",
      objective: "Check",
      currentState: "",
      desiredState: "",
      workflow: "",
      intent: "requested" as const,
      inputs: [],
    };
    const old = store.createMission(base);
    const first = store.success(store.start(store.queued()!), "historical");
    // Seed the pre-versioning JSON shape, including a plain-text decision event.
    store.event("mission.accepted", "keep", old.id);
    const log = store.addAsset("Log", "log", JSON.stringify(store.events(old.id)));
    const memo = store.addAsset("Memory", "memory", "keep");
    const createdAt = old.createdAt;
    store.put("memory", "memory-1", {
      id: "memory-1", missionId: old.id, projectId: project.id,
      agentId: base.agentId, ref: memo, createdAt,
    });
    store.put("artifact", "legacy", {
      id: "legacy", missionId: old.id, refs: [first, log, memo],
      outcome: "accepted", createdAt,
    });
    store.put("product", project.productId, {
      id: project.productId, projectId: project.id, name: project.name,
      artifactIds: ["legacy"],
    });
    store.put("mission", old.id, {
      ...old, status: "completed", artifactId: "legacy", outcome: "accepted", version: undefined,
    });
    const pendingReview = store.createMission({ ...base, inputs: [first] });
    const output = store.success(store.start(store.queued()!), "unreviewed");
    store.put("mission", pendingReview.id, {
      ...pendingReview, status: "review", version: undefined,
    });
    const before = store.snapshot();
    const historicalRows = () => store.db.prepare(
      "SELECT * FROM records WHERE kind IN ('artifact','asset','memory') ORDER BY rowid",
    ).all();
    const history = historicalRows();
    const events = store.events(old.id);
    store.close();
    store = new Store(path);
    store.recover();
    assert.deepEqual(store.snapshot(), before);
    const m = store.get<Mission>("mission", pendingReview.id);
    const target = decisionTarget(m, store.snapshot())!;
    assert.equal(target.version, 0);
    const artifact = store.finalize(m.id, "accepted", "", target);
    assert.deepEqual(artifact.decisionTarget?.output, output);
    assert.equal(store.get<Mission>("mission", m.id).version, 1);
    assert.deepEqual(historicalRows().slice(0, history.length), history);
    assert.deepEqual(store.events(old.id), events);
    assert.deepEqual(store.snapshot().products[0]!.artifactIds, ["legacy", artifact.id]);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
