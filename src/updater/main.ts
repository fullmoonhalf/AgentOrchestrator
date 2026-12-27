import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { accepted, fingerprint, lock, readState } from "./state.ts";
import { checkTree, inspect, prepare, verifyCommit, verifyRelease, type Release } from "./release.ts";
import { launch } from "./server.ts";

interface Installation {
  source: Release;
  current: Release;
  previous?: Release;
  pending?: { id: string; next: Release; backup?: string };
}

if (!process.stdin.isTTY || !process.stdout.isTTY)
  throw new Error("Managed updates require a local interactive terminal");
const root = realpathSync(process.cwd());
const dir = realpathSync(resolve(process.env.ORCH_DATA_DIR || "data"));
const db = join(dir, "state.sqlite");
const updates = join(dir, "updates");
const manifest = join(updates, "current.json");
const journal = join(updates, "history.jsonl");
mkdirSync(updates, { recursive: true, mode: 0o700 });
lock(join(updates, "updater.lock"));
const releaseBootstrapLock = lock(join(dir, "server.lock"));
readState(db, fingerprint);
if (process.env.ORCH_CODEX_WORKSPACE)
  process.env.ORCH_CODEX_WORKSPACE = realpathSync(process.env.ORCH_CODEX_WORKSPACE);
if (process.env.ORCH_CODEX_WRITE === "1") {
  const workspace = process.env.ORCH_CODEX_WORKSPACE;
  if (!workspace || [root, dir].some(p => p === workspace ||
      p.startsWith(workspace + sep) || workspace.startsWith(p + sep)))
    throw new Error("Use an independent Codex workspace");
}

function record(phase: string, details: object) {
  const entry = JSON.stringify({ at: new Date().toISOString(), phase, ...details });
  appendFileSync(journal, entry + "\n", { mode: 0o600, flush: true });
  console.log(entry);
}

function persist(value: Installation) {
  const tmp = manifest + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flush: true });
  renameSync(tmp, manifest);
  return value;
}

function load(): Installation {
  const pin = process.argv[2];
  if (!existsSync(manifest)) {
    if (!pin || existsSync(journal)) throw new Error("First start requires the reviewed bootstrap SHA and no prior journal");
    const source = inspect(root, pin);
    record("bootstrap", { source });
    return persist({ source, current: source });
  }
  const state: Installation = JSON.parse(readFileSync(manifest, "utf8"));
  if (pin || state.source.cwd !== root) throw new Error("Restart from original checkout without arguments");
  verifyRelease(state.source);
  return state;
}

let state = load();
releaseBootstrapLock();
let server: ReturnType<typeof launch> | undefined;
let quitting = false;
const stopInput = new AbortController();
const terminal = createInterface({ input: process.stdin, output: process.stdout });
function quit() {
  quitting = true;
  terminal.close();
}
terminal.on("close", () => {
  quitting = true;
  stopInput.abort();
});
terminal.on("SIGINT", quit);
process.on("SIGTERM", quit);
process.on("SIGINT", quit);

async function confirm(action: string, sha: string) {
  const text = action + " " + sha;
  return await terminal.question("Type " + text + " to confirm > ", { signal: stopInput.signal }) === text;
}

async function start(release: Release, id: string) {
  if (quitting) throw new Error("Interrupted before startup");
  const child = launch(release, dir);
  server = child;
  const address = await child.ready();
  if (quitting) throw new Error("Interrupted during startup");
  record("verified", { id, commit: release.commit, address });
  await child.resume();
  void child.closed.then(() => {
    if (server === child) quit();
  });
}

async function switchRelease(args: string[]) {
  const [action, artifactId] = args;
  const rollback = action === "rollback";
  const commit = args.at(-1)!;
  const id = randomUUID();
  const from = state.current;
  const info = { id, action, from, commit };
  try {
    if (args.length !== (rollback ? 2 : 3)) throw new Error("Invalid arguments");
    verifyRelease(state.source);
    verifyRelease(from);
    const previous = state.previous;
    if (rollback) {
      if (!previous || previous.commit !== commit) throw new Error("Not the retained previous release");
      verifyRelease(previous);
    } else {
      verifyCommit(root, commit);
    }
    if (from.commit === commit) throw new Error("Already running this commit");
    const evidence = rollback ? undefined : accepted(db, artifactId!);
    record("requested", { ...info, evidence });
    if (!await confirm("approve", commit)) {
      record("cancelled", info);
      return;
    }
    record("approved", { ...info, evidence });
    const next = rollback ? previous! : await prepare(root, commit);
    if (quitting) throw new Error("Interrupted during preparation");
    verifyRelease(state.source);
    verifyRelease(from);
    verifyRelease(next);
    if (evidence && JSON.stringify(accepted(db, artifactId!)) !== JSON.stringify(evidence))
      throw new Error("Decision changed");
    const pending = { id, next };
    state = persist({ ...state, pending });
    record("draining", { ...info, next });
    const old = server!;
    server = undefined;
    const backup = await old.stop();
    state = persist({ ...state, pending: { ...pending, backup } });
    record("stopped", { ...info, backup });
    if (readState(backup, fingerprint) !== readState(db, fingerprint))
      throw new Error("Shutdown backup mismatch");
    checkTree(root, state.source.commit);
    verifyRelease(from);
    await start(next, id);
    state = persist({ source: state.source, current: next, previous: from });
    record("succeeded", { ...info, next, backup });
  } catch (e) {
    record(quitting ? "interrupted" : "failed", { ...info, error: String(e), pending: state.pending });
    if (state.pending || !server) throw e;
  }
}

try {
  const pending = state.pending;
  if (pending) {
    record("recovery-required", { pending, current: state.current });
    console.log("Review history, external actions and the CURRENT database. No backup will be restored.");
    if (!await confirm("recover", state.current.commit)) throw new Error("Recovery cancelled");
    record("recovery-approved", { id: pending.id, current: state.current });
  }
  await start(state.current, pending?.id ?? randomUUID());
  if (pending) {
    state = persist({ ...state, pending: undefined });
    record("recovered", { id: pending.id, current: state.current });
  }
  while (!quitting) {
    const line = await terminal.question("apply <artifactId> <SHA> | rollback <SHA> | status | quit > ",
      { signal: stopInput.signal });
    const args = line.trim().split(/\s+/);
    if (args[0] === "quit") break;
    if (args[0] === "status") console.log(JSON.stringify(state), journal);
    if (args[0] === "apply" || args[0] === "rollback") await switchRelease(args);
  }
} catch (e) {
  if (!quitting || !(e instanceof Error && e.name === "AbortError")) {
    record("halted", { current: state.current, pending: state.pending, error: String(e) });
    process.exitCode = 1;
  }
} finally {
  quit();
  if (server) {
    try {
      await server.stop();
    } catch (e) {
      record("shutdown-failed", { current: state.current, error: String(e) });
      process.exitCode = 1;
    }
  }
}
