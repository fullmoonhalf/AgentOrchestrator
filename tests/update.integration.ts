import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { currentStep, software } from "../src/domain/workflow.ts";
import { decisionTarget, type Mission, type State } from "../src/domain/model.ts";
import { Development } from "../src/server/git.ts";
import { Store } from "../src/server/store.ts";
import { readState, fingerprint, lock } from "../src/updater/state.ts";

// Separate from tests/*.test.ts: the updater runs the full unit suite itself.
test("local managed release, rejection, preflight failure, rollback and failed-boot recovery", async t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "orch-update-")));
  const cwd = join(temp, "source");
  const dir = join(temp, "data");
  const db = join(dir, "state.sqlite");
  const repository = join(temp, "development");
  const journal = join(dir, "updates/history.jsonl");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ORCH_|GIT_)/.test(k)));
  const options = { cwd, env: { ...env, ORCH_PORT: "0", ORCH_DATA_DIR: dir }, encoding: "utf8" as const };
  for (const file of [".gitignore", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
    "index.html", "src", "tests", "tsconfig.json", "vite.config.ts"])
    cpSync(file, join(cwd, file), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], options).trim();
  const commit = (msg: string) => {
    git("add", ".");
    git("commit", "-qm", msg);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const old = commit("base");
  appendFileSync(join(cwd, "index.html"), "\n<!-- release 2 -->\n");
  // Hold just one Demo execution at a deterministic point in the test release.
  const harness = join(cwd, "src/server/harness.ts");
  const gate = join(dir, "finish-demo");
  writeFileSync(harness, readFileSync(harness, "utf8").replace(
    'r.event("harness.demo",',
    `if (r.mission.title === "Drain test") {
      const { existsSync } = await import("node:fs");
      for (let n = 0; n < 400 && !existsSync(${JSON.stringify(gate)}); n++)
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    r.event("harness.demo",`,
  ));
  const next = commit("release");
  const main = join(cwd, "src/server/main.ts");
  writeFileSync(main, readFileSync(main, "utf8").replace("digest: fingerprint(store.db)", 'digest: "wrong"'));
  const broken = commit("wrong startup fingerprint");
  writeFileSync(join(cwd, "src/invalid.ts"), 'export const invalid: number = "intentional build failure";');
  const buildFailure = commit("build error");
  writeFileSync(join(cwd, "tests/broken.test.ts"), 'throw new Error("intentionally failing test");');
  const fails = commit("failing tests");
  git("checkout", "-q", "--detach", old);
  execFileSync("pnpm", ["install", "--offline", "--frozen-lockfile"], options);
  execFileSync("pnpm", ["build"], options);
  const store = new Store(db);
  const base = {
    projectId: store.createProject("Test", "").id, agentId: store.createAgent("Demo", "", "demo").id,
    title: "Update", objective: "Verify", currentState: "", desiredState: "", workflow: "",
    intent: "requested" as const, inputs: [],
  };
  const m = store.createMission(base);
  store.success(store.start(store.queued()!), "fixture report");
  const a = store.finalize(m.id, "accepted", "memory",
    decisionTarget(store.get<Mission>("mission", m.id), store.snapshot())!);
  const productId = store.snapshot().products[0]!.id;
  const filter = store.changeFilter(productId, { action: "create", definition: {
    name: "Reports", description: "", conditions: { kind: "report" }, include: [], exclude: [],
  } });
  const report = a.decisionTarget!.output!;
  const pinned = store.createMission({ ...base, intent: "pending", inputs: [report],
    inputFilter: { filterId: filter.filterId, revision: filter.revision, refs: [report] } });
  const edited = store.changeFilter(productId, { action: "edit", target: filter,
    definition: { ...filter.definition, exclude: [report] } });
  const historical = store.createMission({ ...base, intent: "deferred", inputs: [report],
    inputFilter: { filterId: filter.filterId, revision: filter.revision, reviewedHeadRevision: edited.revision, refs: [report] } });
  const beforeUpdate = [pinned, historical].map(m => store.get<Mission>("mission", m.id));
  function assertFilters(state: State) {
    assert.deepEqual(state.productFilters, [filter, edited]);
    for (const mission of beforeUpdate)
      assert.deepEqual(state.missions.find(m => m.id === mission.id), mission);
  }
  // A real local Git pin in a separate repository, invisible to the bootstrap checkout.
  git("clone", "-q", "--local", "--no-hardlinks", "--", cwd, repository);
  const dev = new Development(repository, [cwd, dir]);
  const codeMission = store.createMission({ ...base, agentId: store.createAgent("Fixture", "", "codex").id,
    development: dev.pin(old) });
  const task = store.queued()!;
  const execution = store.start(task);
  const workspace = dev.prepare(store, codeMission, task, execution);
  appendFileSync(join(workspace.cwd, "index.html"), "\n<!-- approved web release -->\n");
  const webCommit = dev.finish(workspace);
  const output = store.success(execution, "Fixture only", webCommit);
  const artifact = store.finalize(codeMission.id, "accepted", "",
    decisionTarget(store.get<Mission>("mission", codeMission.id), store.snapshot())!);
  const request = { from: old, approval: "apply", missionId: codeMission.id, artifactId: artifact.id,
    executionId: execution.id, output, commit: webCommit };
  // Stage a second candidate with fixture reports. No CLI or model invocation.
  const flowMission = store.createMission({ ...base, agentId: codeMission.agentId,
    title: "Workflow fixture", development: dev.pin(webCommit), steps: software });
  const implement = store.queued()!;
  const impl = store.start(implement);
  const tree = dev.prepare(store, flowMission, implement, impl);
  appendFileSync(join(tree.cwd, "index.html"), "\n<!-- pinned preview fixture -->\n");
  const candidate = dev.finish(tree);
  store.success(impl, "Fixture implementation", candidate);
  const verification = store.queued()!;
  const verifying = store.start(verification);
  const verifyTree = dev.prepare(store, store.get("mission", flowMission.id), verification, verifying);
  assert.equal(dev.verified(verifyTree), candidate);
  store.success(verifying, "Fixture verification\nVERIFIED", candidate);
  const beforeSettings = fingerprint(store.db);
  store.close();

  // Exercise the same TTY confirmation as an operator. No unattended approval flag.
  function session(pin = "", startDir = cwd) {
    const bridge = "import os,pty,sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))";
    const proc = spawn("python3", ["-c", bridge, "pnpm", "managed", ...(pin ? pin.split(" ") : [])], {
      ...options, cwd: startDir,
    });
    let output = "";
    for (const pipe of [proc.stdout, proc.stderr]) pipe.on("data", b => { output += b.toString(); });
    let ended = false;
    const exit = new Promise(resolve => proc.on("close", code => { ended = true; resolve(code); }));
    const send = (line: string) => proc.stdin.write(line + "\n");
    async function until(part: string) {
      const start = Date.now();
      while (!output.includes(part)) {
        if (ended || Date.now() - start > 90000) throw new Error("Expected " + part + "\n" + output.slice(-3500));
        await delay(30);
      }
      output = output.slice(output.indexOf(part) + part.length);
    }
    const prompt = () => until("status | quit");
    async function approve(cmd: string, sha: string) {
      send(cmd + " " + sha);
      await until("Type approve " + sha);
      send("approve " + sha);
    }
    t.after(async () => {
      if (!ended) {
        send("quit");
        await exit;
      }
    });
    return { send, until, prompt, approve, exit };
  }

  const log = () => readFileSync(journal, "utf8").trim().split("\n").map(l => JSON.parse(l));
  let first = session(old);
  await first.prompt();
  const apply = "apply " + a.id;
  const originalAddress = log().at(-1).address;
  const running = async (address: string) => (await (await fetch(address + "/api/state")).json()).runtime.commit;
  assert.equal(await running(originalAddress), old);
  const config = async (address: string) => (await fetch(address + "/api/settings")).json();
  const { session: boot, revision } = await config(originalAddress);
  assert.equal(revision, 0);
  const saved = await fetch(originalAddress + "/api/settings", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ session: boot, revision, changes: {
      enabled: true, write: true, workspace: repository, timeoutMs: 765432,
    } }),
  });
  assert.equal(saved.status, 200, await saved.text());
  assert.equal((await config(originalAddress)).effective.write, false);
  const initial = readState(db, fingerprint);
  assert.notEqual(initial, beforeSettings);
  assert.throws(() => lock(join(dir, "server.lock")), /Already in use/);
  assert.throws(() => lock(join(dir, "updates/updater.lock")), /Already in use/);
  first.send(apply + " latest");
  await first.until('"phase":"failed"');
  await first.prompt();
  first.send(apply + " " + next);
  await first.until("Type approve " + next);
  first.send("approve " + old);
  await first.until('"phase":"cancelled"');
  await first.prompt();
  writeFileSync(join(cwd, "unreviewed"), "preserve");
  first.send(apply + " " + next);
  await first.until("Unreviewed files");
  await first.prompt();
  assert.equal(readFileSync(join(cwd, "unreviewed"), "utf8"), "preserve");
  rmSync(join(cwd, "unreviewed"));
  await first.approve(apply, fails);
  await first.until("Failed: pnpm test");
  await first.prompt();
  await first.approve(apply, buildFailure);
  await first.until("Failed: pnpm build");
  await first.prompt();
  assert.equal(await running(originalAddress), old);
  assert.ok(!log().some(e => e.phase === "draining"));
  await first.approve(apply, next);
  await first.until('"phase":"succeeded"');
  await first.prompt();
  assert.equal(await running(log().findLast(e => e.phase === "verified").address), next);
  const upgraded = await config(log().findLast(e => e.phase === "verified").address);
  assert.equal(upgraded.effective.write, true);
  assert.equal(upgraded.effective.workspace, repository);
  assert.equal(upgraded.effective.timeoutMs, 765432);
  assert.equal(upgraded.history.length, 1);
  assert.equal(readState(log().at(-1).backup, fingerprint), initial);
  assert.equal(log().find(e => e.phase === "approved" && e.commit === next).evidence.artifactId, a.id);
  const address = log().findLast(e => e.phase === "verified").address;
  assert.ok((await fetch(address + "/api/projects", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Created after upgrade" }) })).ok);
  assertFilters(await (await fetch(address + "/api/state")).json());
  const later = readState(db, fingerprint);
  assert.notEqual(later, initial);
  assert.ok((await fetch(address + "/api/shutdown", { method: "POST" })).ok);
  assert.equal(await first.exit, 0);
  // Simulate a power loss after approval and before a pending release was persisted.
  appendFileSync(journal, JSON.stringify({ at: new Date().toISOString(), phase: "approved",
    action: "apply", commit: fails, id: "lost-preflight" }) + "\n");
  first = session();
  await first.prompt();
  assert.equal(log().findLast(e => e.id === "lost-preflight").phase, "interrupted");
  const restarted = log().at(-1).address;
  assert.equal(await running(restarted), next);
  assert.equal((await config(restarted)).effective.timeoutMs, 765432);
  const queue = async (title: string) => {
    const res = await fetch(restarted + "/api/missions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...base, title }),
    });
    assert.ok(res.ok);
    return (await res.json()).id as string;
  };
  async function waitFor(address: string, id: string, status: string) {
    for (let n = 0; n < 150; ++n) {
      const state: State = await (await fetch(address + "/api/state")).json();
      if (state.missions.find(m => m.id === id)?.status === status) return;
      await delay(50);
    }
    assert.fail("Did not reach " + status);
  }
  const reviewed = await queue("Discussion test");
  await waitFor(restarted, reviewed, "review");
  const snapshot: State = await (await fetch(restarted + "/api/state")).json();
  const target = decisionTarget(snapshot.missions.find(m => m.id === reviewed)!, snapshot);
  const question = await fetch(restarted + "/api/missions/" + reviewed + "/questions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ target, question: "Explain this report", previousTurnId: null }),
  });
  assert.equal(question.status, 202);
  const turnId = (await question.json()).id;
  const active = await queue("Drain test");
  const queued = await queue("Next");
  await waitFor(restarted, active, "running");
  await first.approve("rollback", old);
  await first.until("Draining: waiting for current execution");
  assert.equal((await fetch(restarted + "/api/projects", {
    method: "POST", headers: { "content-type": "application/json" }, body: '{"name":"too late"}',
  })).status, 503);
  writeFileSync(gate, "done");
  await first.until('"phase":"succeeded"');
  await first.prompt();
  readState(log().at(-1).backup, saved => {
    const mission = saved.prepare("SELECT data FROM records WHERE kind='mission' AND id=?");
    assert.equal(JSON.parse(String(mission.get(active)?.data)).status, "review");
    assert.equal(JSON.parse(String(mission.get(queued)?.data)).status, "queued");
    assert.ok(saved.prepare("SELECT 1 FROM records WHERE kind='project' AND json_extract(data,'$.name')=?")
      .get("Created after upgrade"));
  });
  const rolledBack = log().findLast(e => e.phase === "verified").address;
  assert.equal(await running(rolledBack), old);
  await waitFor(rolledBack, queued, "review");
  const restored: State = await (await fetch(rolledBack + "/api/state")).json();
  assertFilters(restored);
  const turn = restored.reviewTurns.find(r => r.id === turnId);
  assert.equal(turn?.status, "completed");
  assert.deepEqual(turn.target, target);
  assert.match(turn.answer!, /デモ回答/);
  assert.equal(restored.missions.find(m => m.id === reviewed)?.status, "review");
  const beforeFailure = readState(db, fingerprint);
  await first.approve(apply, broken);
  await first.until("Restored database or listen address mismatch");
  await first.exit;
  assert.equal(readState(db, fingerprint), beforeFailure);
  lock(join(dir, "server.lock"))();
  const second = session();
  await second.until("Type recover " + old);
  second.send("recover " + old);
  await second.until('"phase":"recovered"');
  await second.prompt();
  assert.equal(await running(log().findLast(e => e.phase === "verified").address), old);
  const recovered = log().findLast(e => e.phase === "verified").address;
  const previousId = log().findLast(e => e.phase === "recovered").id;
  const beforeWeb = await (await fetch(recovered + "/api/state")).json();
  const web = (body: object) => fetch(recovered + "/api/updates/apply", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ previousId, ...body }),
  });
  assert.equal((await web({ ...request, commit: next })).status, 400);
  assert.equal((await web({ ...request, artifactId: a.id })).status, 400);
  assert.equal((await web({ ...request, previousId: "stale" })).status, 400);
  const acceptedWeb = await web(request);
  assert.equal(acceptedWeb.status, 202, await acceptedWeb.text());
  assert.ok(!(await web(request)).ok);
  await second.until('"phase":"succeeded"');
  const updated = log().findLast(e => e.phase === "verified").address;
  const { runtime } = await (await fetch(updated + "/api/state")).json();
  assert.equal(runtime.commit, webCommit);
  assert.notEqual(beforeWeb.runtime.buildId, runtime.buildId);
  assert.equal(await (await fetch(updated + "/build-id.txt")).text(), runtime.buildId);
  assert.equal(runtime.current.artifactId, artifact.id);
  assert.equal(runtime.current.output.revision, output.revision);
  assert.equal(runtime.updates.at(-1).phase, "succeeded");
  assert.ok(runtime.updates.some((e: { phase: string }) => e.phase === "recovered"));
  assert.ok(runtime.updates.some((e: { action: string }) => e.action === "rollback"));
  assert.equal(log().at(-1).via, "web");
  second.send("quit");
  assert.equal(await second.exit, 0);
  assert.equal(readState(db, fingerprint), beforeFailure);
  assert.deepEqual(log().filter(e => e.phase === "succeeded").map(e => e.commit), [next, old, webCommit]);
  const installation = () => JSON.parse(readFileSync(join(dir, "updates/current.json"), "utf8"));
  const beforeAdoption = installation();
  const newSource = beforeAdoption.current.cwd;
  const priorHistory = log();
  // Neither the original directory nor the previous SHA can authorize adoption.
  for (const [path, pin] of [[cwd, webCommit], [newSource, old]] as const) {
    const rejected = session("adopt-updater " + pin, path);
    await rejected.until("Restart from original checkout without arguments");
    assert.equal(await rejected.exit, 1);
    assert.deepEqual(installation(), beforeAdoption);
    assert.deepEqual(log(), priorHistory);
  }
  const adopted = session("adopt-updater " + webCommit, newSource);
  await adopted.prompt();
  assert.equal(await running(log().at(-1).address), webCommit);
  adopted.send("quit");
  assert.equal(await adopted.exit, 0);
  assert.deepEqual(installation(), { ...beforeAdoption, source: beforeAdoption.current });
  assert.deepEqual(log().slice(0, priorHistory.length), priorHistory);
  assert.equal(log()[priorHistory.length].phase, "updater-adopted");
  assert.equal(readState(db, fingerprint), beforeFailure);
  const restartedUpdater = session("", newSource);
  await restartedUpdater.prompt();
  const afterRestart = await (await fetch(log().at(-1).address + "/api/state")).json();
  assert.equal(afterRestart.runtime.managed, true);
  assert.equal(afterRestart.runtime.commit, webCommit);
  assert.equal(afterRestart.runtime.current.artifactId, artifact.id);
  // The new authority is distinct from the finalized Artifact path above.
  let currentAddress = log().at(-1).address;
  const workflowState = async () => {
    const state = await (await fetch(currentAddress + "/api/state")).json();
    const mission = state.missions.find((m: Mission) => m.id === flowMission.id) as Mission;
    return { mission, target: decisionTarget(mission, state), step: currentStep(mission), state };
  };
  async function operate(action: string, status = 200) {
    const { step, target, state } = await workflowState();
    const body = action === "finalize" ? { target, outcome: "accepted" } : {
      stepId: step!.id, target, action, commit: candidate, from: state.runtime.commit,
      previousId: state.runtime.updates.at(-1)?.id ?? null,
    };
    const response = await fetch(currentAddress + "/api/missions/" + flowMission.id +
      (action === "finalize" ? "/finalize" : "/workflow"), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(action === "stop" ? 15000 : 130000),
      });
    const result = await response.json();
    assert.equal(response.status, status, action + " " + JSON.stringify(result));
    return result;
  }
  await operate("confirm");
  const preview = await operate("start");
  assert.notEqual(preview.url, currentAddress);
  assert.notEqual(preview.dataDir, dir);
  assert.match(await (await fetch(preview.url)).text(), /pinned preview fixture/);
  const isolated = await (await fetch(preview.url + "/api/state")).json();
  assert.equal(isolated.runtime.commit, candidate);
  assert.equal(isolated.runtime.preview, true);
  assert.equal(isolated.executions.length, 0);
  assert.equal(isolated.memories.length, 0);
  assert.equal((await fetch(preview.url + "/api/shutdown", { method: "POST" })).status, 403);
  await operate("confirm", 409);
  await operate("stop");
  await assert.rejects(fetch(preview.url));
  await operate("confirm");
  await operate("approve");
  await operate("finalize", 409);
  const { operationId } = await operate("apply", 202);
  await restartedUpdater.until('"phase":"succeeded"');
  currentAddress = log().findLast(e => e.phase === "verified").address;
  for (let n = 0; n < 100 && (await workflowState()).step?.action === "apply"; n++) await delay(50);
  const resumed = await workflowState();
  assert.equal((await config(currentAddress)).effective.timeoutMs, 765432);
  assertFilters(resumed.state);
  assert.equal(resumed.step?.action, "accept");
  assert.equal(resumed.mission.artifactId, null);
  assert.equal(resumed.state.runtime.current.operationId, operationId);
  assert.equal(resumed.state.runtime.current.commit, candidate);
  assert.equal(resumed.state.runtime.current.artifactId, undefined);
  await operate("finalize", 409);
  await operate("confirm");
  const finalized = await operate("finalize");
  assert.equal(finalized.git.commit, candidate);
  assert.equal(finalized.decisionTarget.executionId, verifying.id);
  assert.equal((await workflowState()).state.artifacts.length, 3);
  restartedUpdater.send("quit");
  assert.equal(await restartedUpdater.exit, 0);
  assert.notEqual(readState(db, fingerprint), beforeFailure);
  console.log("Workflow preview, managed switch and acceptance", { candidate, operationId });
  console.log("Fixture commits", { old, next, broken, fails, buildFailure, webCommit });
  rmSync(temp, { recursive: true, force: true });
});
