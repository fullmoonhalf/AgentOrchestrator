import { resolve, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { Store } from "./store.ts";
import { Engine } from "./engine.ts";
import { DemoHarness, CodexHarness } from "./harness.ts";
import { makeApi } from "./api.ts";
import fastifyStatic from "@fastify/static";

const dir = resolve(process.env.ORCH_DATA_DIR || "data");
mkdirSync(dir, { recursive: true });
const store = new Store(join(dir, "state.sqlite"));
store.recover();
const enabled = process.env.ORCH_CODEX_ENABLED === "1",
  write = process.env.ORCH_CODEX_WRITE === "1";
const workspace = resolve(process.env.ORCH_CODEX_WORKSPACE || process.cwd());
if (write && (!enabled || !process.env.ORCH_CODEX_WORKSPACE))
  throw new Error(
    "Workspace-write requires enabling Codex and an explicit ORCH_CODEX_WORKSPACE",
  );
const engine = new Engine(store, {
  demo: new DemoHarness(),
  codex: new CodexHarness({
    enabled,
    workspace,
    outputDir: join(dir, "executions"),
    write,
    timeoutMs: Math.max(
      1000,
      Number(process.env.ORCH_CODEX_TIMEOUT_MS) || 600000,
    ),
  }),
});
if (!store.all("project").length)
  store.createProject(
    "Agent Orchestrator",
    "オーケストレーター自身の開発・改善",
  );
if (!store.all("agent").length) {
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
const app = makeApi(
  store,
  engine,
  save,
  () => ({
    lastSave,
    codexEnabled: enabled,
    codexWrite: write,
    workspace,
    worker: "local",
    version: "0.1.0",
  }),
  () => void shutdown(),
);
const webDir = resolve("dist/web");
if (existsSync(webDir)) {
  await app.register(fastifyStatic, { root: webDir });
}
const port = Number(process.env.ORCH_PORT || 8787);
try {
  await app.listen({ host: "127.0.0.1", port });
} catch (e) {
  store.close();
  throw e;
}
console.log("Agent Orchestrator http://127.0.0.1:" + port);
const poll = setInterval(() => {
  try {
    engine.tick();
  } catch (e) {
    console.error("Scheduler", e);
  }
}, 250);
const autosave = setInterval(
  () => void save().catch((e) => console.error("Auto Save", e)),
  Math.max(1000, Number(process.env.ORCH_AUTOSAVE_MS) || 300000),
);
async function shutdown() {
  if (stopping) return;
  stopping = true;
  engine.draining = true;
  clearInterval(poll);
  clearInterval(autosave);
  console.log("Draining: waiting for current execution");
  try {
    await engine.drain();
    await saving;
    const path = await save();
    console.log("Shutdown save:", path);
    await app.close();
    store.close();
  } catch (e) {
    console.error("Shutdown save failed", e);
    process.exitCode = 1;
    await app.close();
    store.close();
  }
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
