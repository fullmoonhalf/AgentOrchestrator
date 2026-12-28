import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { workflowEvidence, approvedDelivery, accepted, fingerprint, lock, readState } from "./state.ts";
import { checkTree, inspect, prepare, verifyCommit, verifyRelease, type Release } from "./release.ts";
import type { UpdateRequest } from "../domain/model.ts";
import { releaseStatus } from "./history.ts";
import { savedSettings } from "../server/settings.ts";
import { launch, type Respond } from "./server.ts";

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
  if (pin === "adopt-updater" && !state.pending && state.current.cwd === root &&
      process.argv[3] === state.current.commit) {
    verifyRelease(state.current);
    record("updater-adopted", { source: state.current });
    return persist({ ...state, source: state.current });
  }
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

let activeWorkspace: string | undefined;
async function start(release: Release, id: string) {
  if (quitting) throw new Error("Interrupted before startup");
  // Freeze the updater's repository to the same boot snapshot as the server.
  const saved = readState(db, savedSettings).saved;
  const workspace = process.env.ORCH_CODEX_WORKSPACE || saved.workspace;
  const writable = process.env.ORCH_CODEX_WRITE ? process.env.ORCH_CODEX_WRITE === "1" : saved.write;
  activeWorkspace = undefined;
  if (workspace && writable && realpathSync(workspace) === workspace &&
      ![root, dir, release.cwd].some(p => p === workspace ||
        p.startsWith(workspace + sep) || workspace.startsWith(p + sep)))
    activeWorkspace = workspace;
  const child = launch(release, dir, (request, respond) => {
    if (quitting || switching || child !== server || !request || request.approval !== "apply" ||
        request.from !== state.current.commit || !activeWorkspace)
      return respond("更新できません。稼働版と更新状況を確認してください。");
    const history = releaseStatus(dir, state.current.commit, true);
    if (history.historyError || ("operationId" in request && history.updates.some(u => u.id === request.operationId)) || (history.updates.at(-1)?.id ?? null) !== request.previousId)
      return respond("更新履歴が変わりました。再確認してください。");
    switching = switchRelease(["apply", request.artifactId ?? "", request.commit], { request, respond })
      .catch(e => {
        console.error(e);
        process.exitCode = 1;
        quit();
      })
      .finally(() => { switching = undefined; });
  });
  server = child;
  const address = await child.ready();
  if (quitting) throw new Error("Interrupted during startup");
  record("verified", { id, commit: release.commit, address });
  await child.resume();
  void child.closed.then(() => {
    if (server === child) quit();
  });
}

let switching: Promise<void> | undefined;
async function switchRelease(args: string[], web?: { request: UpdateRequest; respond: Respond }) {
  const [action, artifactId] = args;
  const rollback = action === "rollback";
  const commit = args.at(-1)!;
  const workflow = web && "operationId" in web.request ? web.request : undefined;
  const id = workflow?.operationId ?? randomUUID();
  const from = state.current;
  const info = {
    id, action, from, commit, artifactId: rollback || workflow ? undefined : artifactId, via: web ? "web" : "terminal",
    missionId: web?.request.missionId, revision: web?.request.output?.revision,
  };
  let acknowledged = false;
  try {
    if (args.length !== (rollback ? 2 : 3)) throw new Error("Invalid arguments");
    verifyRelease(state.source);
    verifyRelease(from);
    const previous = state.previous;
    if (rollback) {
      if (!previous || previous.commit !== commit) throw new Error("Not the retained previous release");
      verifyRelease(previous);
    }
    if (from.commit === commit) throw new Error("Already running this commit");
    const readEvidence = () => workflow
      ? workflowEvidence(db, workflow, activeWorkspace!)
      : accepted(db, artifactId!);
    const evidence = rollback ? undefined : readEvidence();
    const w = evidence?.workspace;
    if (!rollback && !w && readState(db, db => db.prepare(
      "SELECT 1 FROM records WHERE kind='workspace' AND json_extract(data,'$.result.commit')=?",
    ).get(commit))) throw new Error("Use the accepted development Artifact for this commit");
    const repository = w ? activeWorkspace : root;
    if (!repository || (w && (w.repository !== repository || commit !== w.result?.commit)))
      throw new Error("Development repository or pin mismatch");
    if (!rollback) verifyCommit(repository, commit);
    const delivery = evidence && "delivery" in evidence ? evidence.delivery :
      web && !("operationId" in web.request) ? approvedDelivery(db, web.request, repository) :
      w && evidence && "artifactId" in evidence ? approvedDelivery(db, {
        artifactId: evidence.artifactId, missionId: evidence.missionId, executionId: w.executionId,
        output: evidence.target.output!, commit,
      }, repository) : undefined;
    record("requested", { ...info, evidence });
    if (!web && !await confirm("approve", commit)) {
      record("cancelled", info);
      return;
    }
    record("approved", { ...info, evidence });
    acknowledged = true;
    web?.respond();
    const next = rollback ? previous! : await prepare(root, commit, repository);
    if (delivery) next.delivery = delivery;
    if (quitting) throw new Error("Interrupted during preparation");
    verifyRelease(state.source);
    verifyRelease(from);
    verifyRelease(next);
    if (evidence && JSON.stringify(readEvidence()) !== JSON.stringify(evidence))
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
    if (!acknowledged) web?.respond("Updater が拒否しました。更新履歴を確認してください。");
    if (state.pending || !server) throw e;
  }
}

try {
  const pending = state.pending;
  // We hold the exclusive updater lock. A previous operation without a final
  // journal entry cannot still be preparing here. Never resume its approval.
  const history = releaseStatus(dir, state.current.commit, true);
  const last = history.updates.at(-1);
  if (!pending && !history.historyError && last &&
      ["requested", "approved", "draining", "stopped", "verified"].includes(last.phase))
    record("interrupted", { id: last.id, error: "完了記録がありません。稼働版と外部操作を確認してください。" });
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
    if (args[0] === "apply" || args[0] === "rollback") {
      if (switching) console.log("Update in progress");
      else {
        switching = switchRelease(args);
        try { await switching; } finally { switching = undefined; }
      }
    }
  }
} catch (e) {
  if (!quitting || !(e instanceof Error && e.name === "AbortError")) {
    record("halted", { current: state.current, pending: state.pending, error: String(e) });
    process.exitCode = 1;
  }
} finally {
  quit();
  await switching;
  if (server) {
    try {
      await server.stop();
    } catch (e) {
      record("shutdown-failed", { current: state.current, error: String(e) });
      process.exitCode = 1;
    }
  }
}
