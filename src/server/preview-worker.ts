import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { verifyCommit } from "../updater/release.ts";
import { Store } from "./store.ts";

// Only build the pinned Web client. Do not execute the candidate's server,
// package scripts, Vite config, postcss config or a production Scheduler.
async function preview(repository: string, commit: string) {
  verifyCommit(repository, commit);
  const root = process.cwd();
  const cwd = join(root, "source");
  const dataDir = join(root, "data");
  const outDir = join(root, "web");
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" };
  const git = (dir: string, ...args: string[]) => execFileSync("git",
    ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd: dir, env, encoding: "utf8", timeout: 60000, stdio: "pipe" }).trimEnd();
  git(root, "clone", "--local", "--no-hardlinks", "--no-checkout", "--", repository, cwd);
  const tree = git(cwd, "ls-tree", "-r", commit);
  if (/^(120000|160000) /m.test(tree)) throw new Error("プレビューでリンク、サブモジュールは利用できません。");
  git(cwd, "checkout", "--detach", commit);
  if (git(cwd, "rev-parse", "HEAD") !== commit) throw new Error("Preview SHA mismatch");
  const { build } = await import("vite");
  const { default: react } = await import("@vitejs/plugin-react");
  await build({
    root: cwd, configFile: false, envFile: false, envPrefix: "ORCH_PREVIEW_PUBLIC_",
    publicDir: false, logLevel: "error", plugins: [react({ babel: { babelrc: false, configFile: false } })],
    css: { postcss: { plugins: [] } },
    resolve: { alias: ["react", "react-dom", "lucide-react", "zod"].map(find =>
      ({ find, replacement: fileURLToPath(new URL("../../node_modules/" + find, import.meta.url)) })) },
    define: { __BUILD_ID__: JSON.stringify(commit) },
    build: { outDir, emptyOutDir: false },
  });
  const db = new Store(join(dataDir, "state.sqlite"));
  const app = Fastify();
  try {
    const project = db.createProject("Preview · " + commit.slice(0, 10), "読み取り専用の確認用データ");
    const agent = db.createAgent("Preview", "Scheduler 停止中", "demo");
    db.createMission({ title: "プレビュー用 Mission", objective: "画面を確認", projectId: project.id,
      agentId: agent.id, intent: "pending", workflow: "", currentState: "", desiredState: "", inputs: [] });
    app.addHook("onRequest", async (req, reply) => {
      if (req.headers.host !== new URL(url).host || !["GET", "HEAD"].includes(req.method))
        return reply.code(403).send({ error: "読み取り専用プレビューです。" });
      reply.header("Cache-Control", "no-store");
      reply.header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; worker-src 'none'");
    });
    app.get("/api/state", () => ({ ...db.snapshot(), draining: false, runtime: {
      preview: true, managed: false, commit, updates: [], buildId: commit, apiVersion: 3,
      codexEnabled: false, codexWrite: false, worker: "停止中", workspace: cwd, version: "preview",
    } }));
    app.get("/api/missions/:id/events", () => db.events());
    await app.register(fastifyStatic, { root: outDir });
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    return { info: { cwd, dataDir, url }, async close() { await app.close(); db.close(); } };
  } catch (error) {
    await app.close();
    db.close();
    throw error;
  }
}


// Parent owns the lifetime. A crash or a normal stop both close the IPC channel.
if (!process.send) throw new Error("Preview IPC required");
let session: Awaited<ReturnType<typeof preview>> | undefined;
process.once("disconnect", async () => {
  try { await session?.close(); } finally { process.exit(0); }
});
try {
  session = await preview(process.argv[2]!, process.argv[3]!);
  process.send({ info: session.info });
} catch (error) {
  process.send({ error: String(error) });
  process.disconnect();
}
