import { randomUUID } from "node:crypto";
import { RuntimeSettings } from "./settings.ts";
import { releaseStatus } from "../updater/history.ts";
import type { UpdateRequest } from "../domain/model.ts";
import { resolve, join } from "node:path";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { fingerprint, lock, readState } from "../updater/state.ts";
import { Store } from "./store.ts";
import { Engine } from "./engine.ts";
import { DemoHarness, CodexHarness } from "./harness.ts";
import { makeApi } from "./api.ts";
import fastifyStatic from "@fastify/static";

// A release without this handshake only ever sees a disposable directory.
const commit = process.env.ORCH_MANAGED_COMMIT;
let updaterRoot: string | undefined;
let webApply = false;
let workflowApply = false;
let dir = resolve(process.env.ORCH_DATA_DIR || "data");
if (commit) {
  if (!process.send) throw new Error("Updater IPC required");
  process.send({ type: "hello", protocol: 1, workflowVersion: 1 });
  const [config] = await once(process, "message");
  if (config?.type !== "open") throw new Error("Expected updater configuration");
  dir = config.dir;
  if (config.settingsVersion === 1) updaterRoot = config.updaterRoot;
  webApply = config.webApply === true;
  workflowApply = config.workflowApply === true;
  process.env.ORCH_DATA_DIR = dir;
  delete process.env.ORCH_MANAGED_COMMIT;
}
mkdirSync(dir, { recursive: true });
lock(join(dir, "server.lock"));
if (!commit && existsSync(join(dir, "updates", "current.json")))
  throw new Error("Managed database: use pnpm managed");
const dbPath = join(dir, "state.sqlite");
if (commit) readState(dbPath, fingerprint);
const releases = () => ({ ...releaseStatus(dir, commit, webApply && Boolean(development)), workflowApply });
const store: Store = new Store(dbPath, releases);
const settings = new RuntimeSettings(store, process.env, updaterRoot, Boolean(commit && !updaterRoot));
const { development } = settings;
if (!commit) store.recover();
const codex = () => new CodexHarness({ ...settings.effective, outputDir: join(dir, "executions") });
const engine = new Engine(store, { demo: new DemoHarness(), codex: codex() }, development);
engine.draining = Boolean(commit);
if (!commit && !store.all("project").length)
  store.createProject(
    "Agent Orchestrator",
    "オーケストレーター自身の開発・改善",
  );
if (!commit && !store.all("agent").length) {
  store.createAgent(
    "もなか",
    "成果と事実を区別し、根拠を明示する。ユーザーの確認を受けて改善を進める。",
    "demo",
  );
  store.createAgent(
    "開発担当",
    "既存設計を尊重し、変更理由と検証結果を報告する。不確実な点は相談する。",
    "codex",
  );
}
let lastSave: string | null = null,
  saving: Promise<string> | null = null,
  stopping = false;
function save() {
  if (saving) return saving;
  saving = store
    .save(join(dir, "saves"))
    .then((p) => {
      lastSave = new Date().toISOString();
      return p;
    })
    .finally(() => {
      saving = null;
    });
  return saving;
}
function requestApply(request: UpdateRequest) {
  return new Promise<void>((resolve, reject) => {
    const id = randomUUID();
    const timer = setTimeout(unknown, 30000);
    function unknown() { finish("更新要求の成否が不明です。履歴を確認してください。"); }
    function finish(error?: string) {
      clearTimeout(timer);
      process.off("message", receive);
      process.off("disconnect", unknown);
      if (error) reject(new Error(error));
      else resolve();
    }
    function receive(msg: { type: string; id: string; error?: string }) {
      if (msg.type === "apply-result" && msg.id === id) finish(msg.error);
    }
    process.on("message", receive);
    process.once("disconnect", unknown);
    process.send!({ type: "apply", id, request }, e => { if (e) unknown(); });
  });
}
const webDir = resolve("dist/web");
const buildFile = join(webDir, "build-id.txt");
const buildId = existsSync(buildFile) ? readFileSync(buildFile, "utf8") : undefined;
const app = makeApi(
  store,
  engine,
  save,
  () => ({
    lastSave,
    settingsSession: settings.session,
    codexEnabled: settings.effective.enabled,
    codexWrite: settings.effective.write,
    workspace: settings.effective.workspace,
    worker: "local",
    version: "0.1.0",
    buildId,
    apiVersion: 3,
    remote: development?.remote(),
    ...releases(),
  }),
  () => void shutdown(),
  webApply ? requestApply : undefined,
  {
    settings, port: () => listeningPort, commit, webApply, workflowApply,
    changed: previous => {
      if (previous.timeoutMs !== settings.effective.timeoutMs) engine.harnesses.codex = codex();
      if (previous.autosaveMs !== settings.effective.autosaveMs) {
        clearInterval(autosave);
        autosave = scheduleSave();
      }
    },
  },
);
if (existsSync(webDir)) {
  await app.register(fastifyStatic, { root: webDir });
}
let listeningPort = Number(process.env.ORCH_PORT || 8787);
try {
  const address = await app.listen({ host: "127.0.0.1", port: listeningPort });
  listeningPort = Number(new URL(address).port);
  console.log("Agent Orchestrator " + address);
  if (commit) {
    process.on("message", (msg: { type: string }) => {
      if (msg.type === "stop") void shutdown();
      if (msg.type === "resume" && engine.draining && !stopping) {
        store.recover();
        engine.draining = false;
        process.send?.({ type: "running" });
      }
    });
    process.on("disconnect", () => void shutdown());
    if (!process.connected) throw new Error("Updater disconnected during startup");
    process.send!({ type: "ready", address, digest: fingerprint(store.db) });
  }
} catch (e) {
  store.close();
  throw e;
}
const poll = setInterval(() => {
  try {
    if (!engine.draining) store.reconcileUpdates();
    engine.tick();
  } catch (e) {
    console.error("Scheduler", e);
  }
}, 250);
function scheduleSave() {
  return setInterval(() => {
    if (!engine.draining) void save().catch((e) => console.error("Auto Save", e));
  }, settings.effective.autosaveMs);
}
let autosave = scheduleSave();
async function shutdown() {
  if (stopping) return;
  stopping = true;
  engine.draining = true;
  clearInterval(poll);
  clearInterval(autosave);
  console.log("Draining: waiting for current execution");
  try {
    await engine.drain();
    await app.close();
    await saving;
    const path = await save();
    console.log("Shutdown save:", path);
    store.close();
    if (commit && process.connected) process.send?.({ type: "saved", path });
  } catch (e) {
    console.error("Shutdown save failed", e);
    process.exitCode = 1;
    await app.close();
    store.close();
  } finally {
    if (commit && process.connected) process.disconnect();
  }
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
