import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { decisionTarget, type Mission, type State } from "../src/domain/model.ts";
import { Store } from "../src/server/store.ts";
import { readState, fingerprint, lock } from "../src/updater/state.ts";

// Separate from tests/*.test.ts: the updater runs the full unit suite itself.
test("local managed release, rejection, preflight failure, rollback and failed-boot recovery", async t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "orch-update-")));
  const cwd = join(temp, "source");
  const dir = join(temp, "data");
  const db = join(dir, "state.sqlite");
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
  store.createMission({ ...base, intent: "pending" });
  store.createMission({ ...base, intent: "deferred" });
  const initial = fingerprint(store.db);
  store.close();

  // Exercise the same TTY confirmation as an operator. No unattended approval flag.
  function session(pin = "") {
    const bridge = "import os,pty,sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))";
    const proc = spawn("python3", ["-c", bridge, "pnpm", "managed", ...(pin ? [pin] : [])], options);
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
  assert.equal(readState(log().at(-1).backup, fingerprint), initial);
  assert.equal(log().find(e => e.phase === "approved" && e.commit === next).evidence.artifactId, a.id);
  const address = log().findLast(e => e.phase === "verified").address;
  assert.ok((await fetch(address + "/api/projects", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Created after upgrade" }) })).ok);
  const later = readState(db, fingerprint);
  assert.notEqual(later, initial);
  assert.ok((await fetch(address + "/api/shutdown", { method: "POST" })).ok);
  assert.equal(await first.exit, 0);
  first = session();
  await first.prompt();
  const restarted = log().at(-1).address;
  assert.equal(await running(restarted), next);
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
  second.send("quit");
  assert.equal(await second.exit, 0);
  assert.equal(readState(db, fingerprint), beforeFailure);
  assert.deepEqual(log().filter(e => e.phase === "succeeded").map(e => e.commit), [next, old]);
  console.log("Fixture commits", { old, next, broken, fails, buildFailure });
  rmSync(temp, { recursive: true, force: true });
});
