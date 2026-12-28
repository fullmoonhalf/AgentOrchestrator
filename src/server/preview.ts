import { fork } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Workflow } from "../domain/workflow.ts";

type Ready = NonNullable<Workflow["preview"]>;

export async function preview(repository: string, commit: string, onExit: () => void) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orch-preview-")));
  // Only run the trusted host adapter, with a fresh home and no inherited
  // ORCH settings, model credentials, Git overrides or candidate scripts.
  const child = fork(new URL("./preview-worker.ts", import.meta.url), [repository, commit], {
    cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd },
    execArgv: ["--experimental-transform-types"], stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  let closing = false;
  const stopped = new Promise<void>(resolve => {
    // IPC is explicitly disconnected during shutdown. Wait for the process
    // itself; "close" can be delayed indefinitely by inherited descriptors.
    const exited = () => {
      try { rmSync(cwd, { recursive: true, force: true }); }
      catch { console.error("Check preview directory", cwd); }
      resolve();
    };
    child.once("exit", exited);
    child.once("error", () => { if (!child.pid) exited(); });
  });
  async function close() {
    closing = true;
    if (child.connected) child.disconnect();
    const force = setTimeout(() => child.kill("SIGKILL"), 5000);
    try { await stopped; } finally { clearTimeout(force); }
  }
  const timer = setTimeout(() => child.kill("SIGTERM"), 120000);
  try {
    const info = await new Promise<Ready>((resolve, reject) => {
      child.once("error", reject);
      child.once("message", (msg: { info?: Ready; error?: string }) => {
        if (!msg.info) return reject(new Error(msg.error ?? "Preview failed"));
        resolve(msg.info);
      });
      child.once("exit", () => reject(new Error("プレビューの起動が中断されました。")));
    });
    void stopped.then(() => { if (!closing) onExit(); });
    return { info, close };
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
