import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { makeApi } from "../src/server/api.ts";
import { Engine } from "../src/server/engine.ts";
import { Store, TargetConflict } from "../src/server/store.ts";
import { RuntimeSettings } from "../src/server/settings.ts";
import { diagnose, type Probe, type Target } from "../src/server/diagnostics.ts";
import { classifyFailure } from "../src/server/failures.ts";
import { fingerprint, readState } from "../src/updater/state.ts";
import type { Configuration, Report } from "../src/domain/environment.ts";

function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orch-env-")));
  const store = new Store(join(dir, "state.sqlite"));
  const project = store.createProject("test", "");
  const agent = store.createAgent("test", "", "codex");
  const mission = store.createMission({
    projectId: project.id, agentId: agent.id, title: "fixture", currentState: "", desiredState: "",
    objective: "test", workflow: "", inputs: [], intent: "pending",
  });
  const settings = new RuntimeSettings(store, {});
  const engine = new Engine(store, { demo: { run: async () => "demo" }, codex: { run: async () => "old" } });
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  return { store, engine, settings, dir, mission };
}
const update = (view: Configuration, changes: object) => ({ session: view.session, revision: view.revision, changes });

test("v1 settings append without changing workflow state, survive backup and respect startup overrides", async t => {
  const { store, settings, dir } = setup(t);
  const before = store.snapshot();
  const initial = settings.view(8000);
  assert.equal(initial.effective.timeoutMs, 600000);
  assert.equal(initial.revision, 0);
  const change = update(initial, { enabled: true, timeoutMs: 1800000, autosaveMs: 90000 });
  settings.update(change);
  const after = settings.view(8000);
  assert.equal(after.effective.enabled, false);
  assert.equal(after.next.enabled, true);
  assert.equal(after.effective.timeoutMs, 1800000);
  assert.equal(after.effective.autosaveMs, 90000);
  assert.throws(() => settings.update(change), TargetConflict);
  assert.deepEqual(store.snapshot(), before);
  const copy = await store.save(join(dir, "backups"));
  assert.equal(readState(copy, fingerprint), fingerprint(store.db));
  const restored = new Store(copy);
  try {
    const boot = new RuntimeSettings(restored, { ORCH_CODEX_TIMEOUT_MS: "2000", GH_TOKEN: "do-not-return" });
    const view = boot.view(8000);
    assert.equal(view.effective.enabled, true);
    assert.equal(view.effective.timeoutMs, 2000);
    assert.equal(view.saved.timeoutMs, 1800000);
    assert.doesNotMatch(JSON.stringify(view), /do-not-return/);
    assert.throws(() => boot.update(update(view, { timeoutMs: 3000 })), TargetConflict);
    assert.throws(() => boot.update(update(after, { enabled: false })), TargetConflict);
    const restarted = new RuntimeSettings(restored, {});
    assert.equal(restarted.effective.timeoutMs, 1800000);
    restarted.update({ ...update(restarted.view(8000), {}), reset: ["timeoutMs"] });
    assert.equal(restarted.effective.timeoutMs, 600000);
    assert.deepEqual(restarted.view(8000).history[1], after.history[0]);
    assert.deepEqual(restored.snapshot(), before);
  } finally { restored.close(); }
});

test("settings and diagnostics API reject unsafe input, duplicates, cross-site requests and writes during drain", async t => {
  const { store, engine, settings, dir } = setup(t);
  let updated = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const app = makeApi(store, engine, async () => "", () => ({}), undefined, undefined, {
    settings, port: () => 8799, webApply: false, workflowApply: false, changed: () => { ++updated; },
    check: async target => {
      await gate;
      return diagnose({ ...target, settings: { ...target.settings, workspace: dir } }, mock(dir));
    },
  });
  t.after(() => app.close());
  const post = (url: string, payload: object, headers = {}) =>
    app.inject({ method: "POST", url: "/api/" + url, headers, payload });
  const view = (await app.inject({ method: "GET", url: "/api/settings" })).json();
  for (const item of [{ command: "secret" }, { dataDir: dir }, { workspace: "https://token@site" },
    { workspace: "." }, { workspace: join(dir, "missing") }, { timeoutMs: 0 }, { timeoutMs: 1500.2 },
    { autosaveMs: 2147483648 }, { enabled: "1" }, { write: true }, { write: true, enabled: true, workspace: dir }]) {
    const res = await post("settings", update(view, item));
    assert.equal(res.statusCode, 400);
    assert.doesNotMatch(res.body, /secret|token@/);
  }
  assert.equal(updated, 0);
  const save = update(view, { timeoutMs: 11000 });
  assert.equal((await post("settings", save, { origin: "https://example.com" })).statusCode, 403);
  assert.equal((await post("settings", save)).statusCode, 200);
  assert.equal(updated, 1);
  assert.equal((await post("settings", save)).statusCode, 409);
  assert.equal((await post("environment/check", { args: ["push"] })).statusCode, 400);
  const checking = post("environment/check", {}).then(r => r);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await post("environment/check", {})).statusCode, 409);
  release();
  const report = (await checking).json();
  assert.ok(report.id && report.at);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/settings" })).json().report, report);
  assert.doesNotMatch(JSON.stringify(store.all("environmentCheck")), /secret/);
  await engine.drain();
  assert.equal((await post("environment/check", {})).statusCode, 503);
  assert.equal((await post("settings", save)).statusCode, 503);
  assert.equal(store.snapshot().missions[0]!.intent, "pending");
});

test("a running task keeps its harness snapshot; replacement is used for the next task", async t => {
  const { store, engine, mission } = setup(t);
  const input = { ...mission, intent: "requested" as const };
  const first = store.createMission(input);
  const second = store.createMission(input);
  engine.tick();
  engine.harnesses.codex = { run: async () => "new" };
  await engine.drain();
  engine.draining = false;
  engine.tick();
  await engine.drain();
  for (const [m, text] of [[first, "old"], [second, "new"]] as const) {
    const task = store.snapshot().tasks.find(x => x.missionId === m.id)!;
    assert.equal(store.asset(task.output!).content, text);
  }
});

function target(dir: string, settings: RuntimeSettings): Target {
  return { settings: { ...settings.effective, workspace: dir }, dataDir: dir, port: 8799, listening: true,
    connected: false, webApply: false, workflowApply: false, legacyUpdater: false };
}
function mock(dir: string, remote = "git@github.com:example/project.git", authenticated = false): Probe {
  return async (file, args) => {
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (file === process.execPath) return ok("ok");
    if (args.includes("--version")) return ok("11.2.3 secret");
    if (file === "codex") return ok("Logged in with ChatGPT secret");
    if (args.includes("rev-parse")) return ok(dir);
    if (args.includes("get-url")) return ok(remote);
    if (args.includes("ls-remote")) return { code: 128, stdout: "", stderr: "Could not resolve hostname secret" };
    if (!authenticated) return { code: 1, stdout: "", stderr: "not logged in secret" };
    return args.includes("api") ? ok('{"pull":true,"push":false}') : ok("Logged in secret");
  };
}
function row(report: Report, name: string) { return report.results.find(x => x.name === name)!; }

test("diagnostics classify authentication, DNS, API permissions and timeouts, without leaking CLI output", async t => {
  const { dir, settings } = setup(t);
  const before = readdirSync(dir);
  const calls: string[][] = [];
  const report = await diagnose(target(dir, settings), async (file, args) => {
    calls.push([file, ...args]);
    return file === "pnpm" ? { code: "timeout", stdout: "secret", stderr: "" } : mock(dir)(file, args);
  });
  assert.equal(row(report, "pnpm").status, "unknown");
  assert.equal(row(report, "GitHub CLI 認証").status, "error");
  assert.match(row(report, "Git リモート").detail, /名前解決/);
  assert.equal(row(report, "GitHub 書き込み").status, "unknown");
  assert.equal(row(report, "Codex 認証").status, "ok");
  assert.equal(row(report, "Updater").status, "na");
  assert.equal(row(report, "Workspace").status, "ok");
  assert.deepEqual(readdirSync(dir), before);
  assert.doesNotMatch(JSON.stringify(report), /secret/);
  assert.deepEqual(calls.find(c => c[1] === "api"), ["gh", "api", "--hostname", "github.com", "--method",
    "GET", "repos/example/project", "--jq", ".permissions"]);
  assert.ok(!calls.some(c => c.includes("push") || c.includes("exec")));
  const allowed = await diagnose(target(dir, settings), mock(dir, undefined, true));
  assert.equal(row(allowed, "GitHub 読み取り").status, "ok");
  assert.equal(row(allowed, "GitHub 書き込み").status, "warning");
  const uncertain = await diagnose(target(dir, settings), async (file, args) => {
    if (args.includes("auth")) return { code: 0, stdout: "Not authenticated", stderr: "" };
    if (args.includes("api")) return { code: 0, stdout: "unknown secret", stderr: "" };
    if (args.includes("login")) return { code: 0, stdout: "unrecognized subcommand", stderr: "" };
    return mock(dir)(file, args);
  });
  assert.equal(row(uncertain, "GitHub CLI 認証").status, "error");
  assert.equal(row(uncertain, "GitHub 読み取り").status, "unknown");
  assert.equal(row(uncertain, "Codex 認証").status, "unknown");
  assert.match(classifyFailure("GH013 secret")!.join(""), /ブランチ保護/);
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { tsImport } = await import("tsx/esm/api");
  const { Results } = await tsImport("../src/web/Environment.tsx", import.meta.url);
  const html = renderToStaticMarkup(createElement(Results, { report, related: { kind: "Push", id: "fixture" } }));
  assert.match(html, /名前解決/);
  assert.ok(html.indexOf("GitHub CLI") < html.indexOf("Node.js"));
});

test("untrusted origins never select a transport or GitHub API route", async t => {
  const { dir, settings } = setup(t);
  for (const remote of ["ext::secret", "https://secret@github.com/a/b", "https://github.com/a/b?secret", "git@github.com:a/.."]) {
    const calls: string[][] = [];
    const report = await diagnose(target(dir, settings), async (file, args) => {
      calls.push(args);
      return mock(dir, remote)(file, args);
    });
    assert.equal(row(report, "Git リモート").status, "unknown");
    assert.ok(!calls.some(c => c.includes("ls-remote") || c.includes("api")));
    assert.doesNotMatch(JSON.stringify(report), /secret/);
  }
});

test("real read-only SQLite probe and stub executables keep credentials and unsupported commands out of reports", async t => {
  const { dir, settings } = setup(t);
  const path = process.env.PATH;
  // No fallback to installed model or service clients.
  for (const file of ["gh", "codex", "pnpm", "git"]) {
    writeFileSync(join(dir, file), `#!/bin/sh
case "$1" in
  --version) echo "cli 11.0.0 secret" ;;
  login) echo "Logged in using an API key secret" >&2 ;;
  auth) echo "not logged in secret" >&2; exit 1 ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  }
  try {
    process.env.PATH = dir;
    const report = await diagnose(target(dir, settings));
    assert.equal(row(report, "SQLite").status, "ok");
    assert.equal(row(report, "Codex 認証").status, "ok");
    assert.equal(row(report, "GitHub CLI 認証").status, "error");
    assert.equal(row(report, "Git リモート").status, "unknown");
    assert.doesNotMatch(JSON.stringify(report), /secret/);
  } finally { process.env.PATH = path; }
});
