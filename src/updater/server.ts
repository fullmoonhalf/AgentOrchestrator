import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { verifyRelease, type Release } from "./release.ts";
import { fingerprint, readState } from "./state.ts";

export type Respond = (error?: string) => void;
export type ApplyHandler = (request: import("../domain/model.ts").UpdateRequest, respond: Respond) => void;

export function launch(release: Release, dir: string, apply?: ApplyHandler) {
  verifyRelease(release);
  const path = join(dir, "state.sqlite");
  const expected = readState(path, fingerprint);
  const scratch = mkdtempSync(join(tmpdir(), "orch-start-"));
  const child = fork("src/server/main.ts", [], {
    cwd: release.cwd,
    execArgv: ["--experimental-transform-types"],
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    env: {
      ...process.env,
      ORCH_DATA_DIR: scratch,
      ORCH_MANAGED_COMMIT: release.commit,
    },
  });
  let saved: string | undefined;
  let opened = false;
  let stopping = false;
  child.on("message", (msg: { type: string; path: string }) => {
    if (msg.type === "saved") saved = msg.path;
  });
  child.on("message", msg => {
    if (apply && msg && typeof msg === "object" && "type" in msg && msg.type === "apply" &&
        "request" in msg && "id" in msg) {
      apply(msg.request as import("../domain/model.ts").UpdateRequest, error => {
        if (child.connected) child.send({ type: "apply-result", id: msg.id, error });
      });
    }
  });
  const closed = new Promise<number | null>(resolve => {
    child.once("exit", resolve);
    child.on("error", e => {
      console.error(e);
      if (!child.pid) resolve(null);
    });
  });
  void closed.then(() => {
    try { rmdirSync(scratch); } catch { console.error("Check startup directory", scratch); }
  });

  async function expect(type: string, command?: object) {
    const signal = AbortSignal.timeout(30000);
    const message = once(child, "message", { signal });
    if (command) child.send(command);
    const msg = await Promise.race([message.then(([m]) => m), closed.then(() => null)]);
    if (msg?.type !== type) throw new Error("Startup failed waiting for " + type);
    return msg;
  }

  async function ready() {
    const hello = await expect("hello");
    if (hello.workflowVersion !== 1 && readState(path, db => db.prepare(
      "SELECT 1 FROM records WHERE kind='mission' AND json_type(data,'$.flow')='object' AND json_extract(data,'$.artifactId') IS NULL"
    ).get())) throw new Error("Release cannot resume active workflows");
    if (hello.protocol !== 1) throw new Error("Unsupported release protocol");
    opened = true;
    const msg = await expect("ready", { type: "open", dir, settingsVersion: 1, updaterRoot: process.cwd(), webApply: Boolean(apply), workflowApply: Boolean(apply) });
    if (msg.digest !== expected || readState(path, fingerprint) !== expected ||
        !/^http:\/\/127\.0\.0\.1:\d+$/.test(msg.address))
      throw new Error("Restored database or listen address mismatch");
    const response = await fetch(msg.address + "/api/state", { signal: AbortSignal.timeout(15000) });
    const state = await response.json();
    if (!response.ok || state.draining !== true || state.runtime?.commit !== release.commit ||
        !state.projects?.length || !state.agents?.length)
      throw new Error("Health check failed");
    verifyRelease(release);
    return msg.address as string;
  }

  async function stop() {
    if (!stopping && child.exitCode === null && child.signalCode === null) {
      stopping = true;
      if (!opened) child.kill("SIGTERM"); // No access to the state directory yet.
      else if (child.connected) child.send({ type: "stop" });
    }
    const code = await closed; // Deliberately no deadline for a real execution.
    if (code !== 0 || !saved) throw new Error("No confirmed clean shutdown and save");
    return saved;
  }

  return { closed, ready, stop, resume: () => expect("running", { type: "resume" }) };
}
