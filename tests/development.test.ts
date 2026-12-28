import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { decisionTarget, type Mission, type Workspace } from "../src/domain/model.ts";
import { makeApi } from "../src/server/api.ts";
import { Engine } from "../src/server/engine.ts";
import { Development } from "../src/server/git.ts";
import { CodexHarness, DemoHarness } from "../src/server/harness.ts";
import { Store } from "../src/server/store.ts";
import { releaseStatus } from "../src/updater/history.ts";

function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orch-dev-")));
  const repo = join(dir, "repo");
  const remote = join(dir, "remote.git");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd: repo, encoding: "utf8", stdio: "pipe",
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|ORCH_)/.test(key))) }).trim();
  git("init", "-q");
  git("init", "-q", "--bare", remote);
  git("remote", "add", "origin", remote);
  writeFileSync(join(repo, "app"), "base");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "app"), "private changes");
  writeFileSync(join(repo, "untracked"), "keep me");
  const store = new Store(join(dir, "data/state.sqlite"));
  const development = new Development(repo, [join(dir, "data")]);
  const executable = join(dir, "mock-cli");
  writeFileSync(executable, `#!/usr/bin/env node
const fs=require("node:fs"), args=process.argv;
if(!args.includes("workspace-write") || process.cwd() !== args[args.indexOf("-C")+1]) process.exit(3);
process.stdin.resume();
process.stdin.on("end",()=>{
  fs.appendFileSync("app", "+changed");
  fs.writeFileSync("new-file", "new");
  fs.writeFileSync(args[args.indexOf("-o")+1], "mock report");
});`, { mode: 0o755 });
  const engine = new Engine(store, { demo: new DemoHarness(), codex: new CodexHarness({
    enabled: true, workspace: repo, outputDir: join(dir, "reports"), write: true, executable, timeoutMs: 5000,
  }) }, development);
  let requests = 0;
  const app = makeApi(store, engine, async () => "", () => ({ commit: base, managed: true }),
    undefined, async () => { ++requests; });
  const post = (url: string, payload: object) => app.inject({ method: "POST", url: "/api/" + url, payload });
  const input = { title: "Test", objective: "Edit", intent: "requested" as const, development: { base },
    agentId: store.createAgent("Mock", "", "codex").id, projectId: store.createProject("Test", "").id };
  const target = (m: Mission) => decisionTarget(store.get<Mission>("mission", m.id), store.snapshot())!;
  async function run() {
    engine.tick();
    await engine.drain();
    engine.draining = false;
    return store.all<Workspace>("workspace").at(-1)!;
  }
  t.after(async () => {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, git, repo, remote, store, development, base, input, target, engine, run, post, app, requests: () => requests };
}

test("mock CLI edits only its worktree; fixed cumulative diff, revision, origin and independent approvals", async t => {
  const { repo, git, remote, store, base, input, target, run, post, app, requests } = setup(t);
  for (const selector of ["HEAD", "main", base.slice(0, 12)])
    assert.equal((await post("missions", { ...input, development: { base: selector } })).statusCode, 400);
  const m = (await post("missions", input)).json();
  const w1 = await run();
  assert.ok(w1.result, JSON.stringify(store.snapshot().executions));
  assert.equal(w1.base, base);
  assert.equal(readFileSync(join(repo, "app"), "utf8"), "private changes");
  assert.equal(readFileSync(join(repo, "untracked"), "utf8"), "keep me");
  writeFileSync(join(w1.cwd, "app"), "subsequent edits");
  store.revise(m.id, "add more", target(m));
  const w = await run();
  assert.equal(w.parent, w1.result.commit);
  assert.equal(git("rev-parse", w.result!.commit + "^"), base);
  assert.notEqual(w.cwd, w1.cwd);
  assert.equal(w.result!.output.revision, 2);
  const diff = (await app.inject("/api/workspaces/" + w.executionId + "/diff")).json();
  assert.match(diff.files, /new-file/);
  assert.match(diff.patch, /base\+changed\+changed/);
  assert.doesNotMatch(diff.patch, /subsequent edits/);
  const a = store.finalize(m.id, "accepted", "", target(m));
  assert.equal(store.snapshot().pushes.length, 0);
  const d = { missionId: m.id, artifactId: a.id, executionId: w.executionId, ...w.result! };
  const push = { ...d, branch: w.branch, remote, approval: "push", previousId: null };
  assert.deepEqual(a.git, { executionId: w.executionId, ...w.result! });
  const apply = { ...d, from: base, approval: "apply", previousId: null };
  for (const invalid of [{ commit: w1.result.commit }, { executionId: w1.executionId },
      { output: w1.result.output }, { approval: undefined }, { command: "other" }]) {
    assert.ok((await post("git/push", { ...push, ...invalid })).statusCode >= 400);
    assert.ok((await post("updates/apply", { ...apply, ...invalid })).statusCode >= 400);
  }
  assert.equal((await post("updates/apply", { ...apply, from: w1.result.commit })).statusCode, 409);
  assert.equal(requests(), 0);
  assert.equal((await post("git/push", { ...push, branch: "main" })).statusCode, 409);
  assert.equal((await post("git/push", { ...push, remote: repo })).statusCode, 409);
  assert.equal(git("--git-dir=" + remote, "branch"), "");
  const res = await post("git/push", push);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(git("--git-dir=" + remote, "rev-parse", "refs/heads/" + w.branch), d.commit);
  assert.throws(() => git("--git-dir=" + remote, "cat-file", "-e", w1.result!.commit));
  assert.equal((await post("git/push", push)).statusCode, 409);
  assert.equal(requests(), 0);
  const main = { ...push, branch: "main", approval: "push-main", previousId: res.json().id };
  assert.equal((await post("git/push", main)).statusCode, 200);
  assert.equal(git("--git-dir=" + remote, "rev-parse", "refs/heads/main"), d.commit);
  assert.equal((await post("updates/apply", apply)).statusCode, 202);
  assert.equal(requests(), 1);
  // Remote advances independently. A new explicit attempt cannot overwrite it.
  const ahead = git("commit-tree", "HEAD^{tree}", "-p", d.commit, "-m", "independent");
  git("push", "-q", "origin", ahead + ":refs/heads/main");
  const failed = await post("git/push", { ...main, previousId: store.snapshot().pushes.at(-1)!.id });
  assert.equal(failed.statusCode, 400);
  assert.equal(store.snapshot().pushes.at(-1)!.status, "failed");
  assert.equal(git("--git-dir=" + remote, "rev-parse", "refs/heads/main"), ahead);
  assert.deepEqual(store.snapshot().artifacts, [a]);
});

test("failed workspace survives retry; rejected and interrupted attempts never publish or auto-retry", async t => {
  const { dir, repo, development, store, base, remote, input, target, engine, run, post, requests } = setup(t);
  assert.throws(() => new Development(repo, [repo]));
  assert.throws(() => new Development(repo, [dir]));
  const m = (await post("missions", { ...input, intent: "pending" })).json();
  engine.tick();
  assert.equal(store.snapshot().workspaces.length, 0);
  store.setIntent(m.id, "requested", target(m));
  const cli = engine.harnesses.codex;
  engine.harnesses.codex = { async run(r) {
    writeFileSync(join(r.workspace!, "partial"), "unfinished");
    throw new Error("simulated error");
  } };
  const failed = await run();
  assert.equal(target(m).status, "blocked");
  engine.tick();
  assert.equal(store.snapshot().executions.length, 1);
  store.retry(m.id, target(m));
  engine.harnesses.codex = cli;
  const w = await run();
  assert.notEqual(failed.branch, w.branch);
  assert.equal(readFileSync(join(failed.cwd, "partial"), "utf8"), "unfinished");
  const a = store.finalize(m.id, "rejected", "", target(m));
  const d = { missionId: m.id, artifactId: a.id, executionId: w.executionId, ...w.result! };
  assert.equal((await post("git/push", { ...d, remote, branch: w.branch,
    approval: "push", previousId: null })).statusCode, 400);
  assert.equal((await post("updates/apply", { ...d, from: base, approval: "apply", previousId: null })).statusCode, 400);
  assert.equal(requests(), 0);
  assert.equal(store.snapshot().pushes.length, 0);
  const previous = store.snapshot();
  store.put("push", "fixture", { ...d, remote, branch: w.branch, id: "fixture", status: "running" });
  store.recover();
  assert.equal(store.snapshot().pushes[0]!.status, "interrupted");
  assert.deepEqual(store.snapshot().assets, previous.assets);
  assert.deepEqual(store.snapshot().artifacts, previous.artifacts);
  assert.deepEqual(development.pin(base), { base, repository: repo });
});

test("legacy update history never infers a current Mission by commit; rollback and recovery remain visible", t => {
  const { dir, base } = setup(t);
  const path = join(dir, "updates");
  mkdirSync(path);
  writeFileSync(join(path, "current.json"), JSON.stringify({ current: { commit: base } }));
  writeFileSync(join(path, "history.jsonl"), [
    { id: "1", phase: "approved", action: "apply", commit: base, evidence: { missionId: "legacy", artifactId: "old" } },
    { id: "1", phase: "succeeded", commit: base },
    { id: "2", phase: "failed", action: "rollback", from: { commit: base }, commit: "other" },
    { id: "2", phase: "recovered" },
  ].map(row => JSON.stringify(row)).join("\n"));
  const state = releaseStatus(dir, base, true);
  assert.equal(state.current, undefined);
  assert.equal(state.updates[1]?.missionId, "legacy");
  assert.equal(state.updates.at(-1)?.action, "rollback");
  assert.equal(state.updates.at(-1)?.missionId, undefined);
});

test("Releases renders the fixed review, update states and only accepted delivery controls", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { tsImport } = await import("tsx/esm/api");
  const { Releases, Workspaces } = await tsImport("../src/web/Releases.tsx", import.meta.url);
  const commit = "a".repeat(40);
  const base = "b".repeat(40);
  const output = { assetId: "report", revision: 2 };
  const git = { output, commit, executionId: "e" };
  const mission = { id: "m", title: "開発試験", artifactId: "a", development: { base } };
  const artifact = { id: "a", missionId: "m", git, outcome: "accepted", decisionTarget: { executionId: "e", output } };
  const state = {
    missions: [mission], artifacts: [artifact], pushes: [],
    workspaces: [{ missionId: "m", executionId: "e", base, parent: base, branch: "mission/test", result: git }],
  };
  const html = (extra = {}) => renderToStaticMarkup(createElement(Releases, { state: { ...state,
    runtime: { commit: base, managed: true, remote: "/tmp/remote", updates: [], ...extra } } }));
  assert.match(html(), /反映待ち/);
  assert.match(html(), /main に Push/);
  assert.match(html({ updates: [{ id: "change", artifactId: "a", missionId: "m", commit,
    phase: "failed", at: new Date().toISOString() }] }), /更新失敗/);
  assert.match(html({ commit, current: { artifactId: "a", missionId: "m", ...git } }), /適用済み · 稼働中/);
  assert.match(renderToStaticMarkup(createElement(Workspaces, { mission, state })), /変更ファイルと差分/);
  artifact.outcome = "rejected";
  assert.doesNotMatch(html(), /main に Push/);
});

test("software Agent verification uses read-only CLI in a separate checkout pinned to the implementation", async t => {
  const { software } = await import("../src/domain/workflow.ts");
  const { input, post, run, store, target, dir, engine } = setup(t);
  const m = (await post("missions", { ...input, steps: software })).json();
  const impl = await run();
  assert.ok(impl.result);
  const real = engine.harnesses.codex;
  engine.harnesses.codex = { async run(r) {
    writeFileSync(join(r.workspace!, "app"), "unexpected change");
    return "Mock\nVERIFIED";
  } };
  await run();
  assert.equal(target(m).status, "blocked");
  store.retry(m.id, target(m));
  engine.harnesses.codex = real;
  writeFileSync(join(dir, "mock-cli"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv;
if (!args.includes("read-only") || args.includes("workspace-write") ||
    fs.readFileSync("app", "utf8") !== "base+changed") process.exit(2);
let input = "";
process.stdin.on("data", d => input += d);
process.stdin.on("end", () => {
  if (!input.includes("VERIFIED") || !input.includes("mock report")) process.exit(3);
  fs.writeFileSync(args[args.indexOf("-o") + 1], "Mock verification\\nVERIFIED");
});`);
  const verified = await run();
  assert.equal(target(m).status, "review");
  assert.equal(verified.result?.commit, impl.result.commit);
  assert.notEqual(impl.cwd, verified.cwd);
  assert.equal(verified.result?.output.revision, 2);
  const path = "missions/" + m.id + "/workflow";
  const stale = { stepId: "review", target: target(m), action: "confirm", commit: impl.result.commit };
  assert.equal((await post(path, { ...stale, commit: impl.base })).statusCode, 409);
  assert.equal((await post(path, stale)).statusCode, 200);
  store.revise(m.id, "request changes", target(m));
  const revised = store.start(store.queued()!);
  const current = store.get<Mission>("mission", m.id);
  const tree = engine.development!.prepare(store, current, store.get("task", revised.taskId), revised);
  assert.equal(tree.parent, impl.result.commit);
  assert.equal(readFileSync(join(tree.cwd, "app"), "utf8"), "base+changed");
  store.fail(revised, "fixture stopped", "cancelled");
  assert.equal((await post(path, stale)).statusCode, 409);
});
