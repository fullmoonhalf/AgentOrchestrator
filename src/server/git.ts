import { classifyFailure } from "./failures.ts";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { now, type Delivery, type Execution, type Mission, type PushAttempt, type Task, type Workspace } from "../domain/model.ts";
import { currentStep } from "../domain/workflow.ts";
import { verifyCommit } from "../updater/release.ts";
import { approvedDelivery } from "../updater/state.ts";
import { Store, TargetConflict } from "./store.ts";

const flags = ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
function options(cwd: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|ORCH_)/i.test(k)));
  return { cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8" as const,
    timeout: 60000, maxBuffer: 8 * 1024 * 1024 };
}
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", [...flags, ...args], { ...options(cwd), stdio: "pipe" }).trimEnd();
}

export interface PushRequest extends Delivery {
  remote: string;
  branch: string;
  approval: "push" | "push-main";
  previousId: string | null;
}

export class Development {
  readonly repository: string;
  constructor(repository: string, protectedDirs: string[]) {
    const repo = realpathSync(repository);
    if (realpathSync(git(repo, "rev-parse", "--show-toplevel")) !== repo ||
        protectedDirs.map(p => realpathSync(p)).some(p =>
          p === repo || p.startsWith(repo + sep) || repo.startsWith(p + sep)))
      throw new Error("Use a separate development repository root");
    this.repository = repo;
  }
  pin(base: string) {
    verifyCommit(this.repository, base);
    return { base, repository: this.repository };
  }
  prepare(store: Store, m: Mission, task: Task, e: Execution) {
    const repository = this.repository;
    if (!m.development || m.development.repository !== repository || realpathSync(repository) !== repository)
      throw new Error("開発リポジトリの設定が変わりました。");
    const { base } = m.development;
    let parent = base;
    if (task.dependsOn) {
      const prior = store.get<Task>("task", task.dependsOn);
      const attempt = store.all<Execution>("execution").find(x =>
        x.taskId === prior.id && x.status === "completed" && x.missionId === m.id);
      const w = attempt && store.get<Workspace>("workspace", attempt.id);
      if (!w?.result || !prior.output || w.result.output.assetId !== prior.output.assetId ||
          w.result.output.revision !== prior.output.revision || w.repository !== repository || w.base !== base)
        throw new Error("差し戻し元のコミットが不明です。");
      parent = w.result.commit;
    }
    const verify = currentStep(m)?.action === "verify";
    if (verify && parent !== m.flow?.result?.commit) throw new TargetConflict();
    const branch = "mission/" + m.id + "/" + e.id;
    const cwd = resolve(repository + "-mission-" + e.id);
    const w: Workspace = { executionId: e.id, missionId: m.id, repository, cwd, branch, base, parent };
    store.reserveWorkspace(e, w);
    verifyCommit(repository, parent);
    mkdirSync(cwd, { mode: 0o700 }); // exclusive, never clean or reuse an older attempt
    git(repository, "worktree", "add", "-b", branch, "--", cwd, verify ? parent : base);
    this.check(w, verify ? parent : base);
    // Carry the reviewed tree forward, without publishing rejected intermediate history.
    if (!verify && parent !== base)
      git(cwd, "restore", "--source=" + parent, "--staged", "--worktree", "--", ".");
    return w;
  }
  verified(w: Workspace) {
    this.check(w, w.parent);
    if (git(w.cwd, "status", "--porcelain")) throw new Error("検証対象に変更があります。");
    return w.parent;
  }
  private check(w: Workspace, expected = w.base) {
    if (realpathSync(w.cwd) !== w.cwd ||
        realpathSync(git(w.cwd, "rev-parse", "--show-toplevel")) !== w.cwd ||
        git(w.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir") !==
          git(this.repository, "rev-parse", "--path-format=absolute", "--git-common-dir") ||
        git(w.cwd, "symbolic-ref", "HEAD") !== "refs/heads/" + w.branch ||
        git(w.cwd, "rev-parse", "HEAD") !== expected)
      throw new Error("Workspace の起点または Branch が変わりました。手動確認が必要です。");
  }
  finish(w: Workspace) {
    this.check(w);
    git(w.cwd, "add", "-A", "--", ".");
    if (!git(w.cwd, "diff", "--cached", "--name-only", w.base, "--"))
      throw new Error("差分がありません。作業内容を確認してください。");
    git(w.cwd, "-c", "user.name=Agent Orchestrator", "-c", "user.email=orchestrator@localhost",
      "commit", "--no-gpg-sign", "-m", "Mission " + w.missionId + " / Execution " + w.executionId);
    const commit = git(w.cwd, "rev-parse", "HEAD");
    if (git(this.repository, "rev-list", "--parents", "-n", "1", commit) !== commit + " " + w.base ||
        git(w.cwd, "status", "--porcelain"))
      throw new Error("コミットと作業内容を確認してください。");
    return commit;
  }
  diff(w: Workspace) {
    if (w.repository !== this.repository || !w.result) throw new TargetConflict();
    const { commit } = w.result;
    verifyCommit(this.repository, commit);
    verifyCommit(this.repository, w.base);
    const diff = (...args: string[]) => git(this.repository, "diff", "--no-ext-diff", "--no-textconv",
      "--no-color", ...args, w.base, commit, "--");
    return { commit, files: diff("--name-status"), patch: diff() };
  }
  remote() {
    try {
      const url = git(this.repository, "remote", "get-url", "--push", "--all", "origin");
      if (!/[\r\n?#]/.test(url) && (isAbsolute(url) ||
          /^(?:https:\/\/[\w.-]+(?::\d+)?\/|git@[\w.-]+:|ssh:\/\/(?:git@)?[\w.-]+(?::\d+)?\/)[\w.\/-]+$/.test(url)))
        return url;
    } catch { /* origin is optional */ }
    return undefined;
  }
  async push(store: Store, request: PushRequest) {
    const delivery = approvedDelivery(store.path, request, this.repository);
    const w = store.get<Workspace>("workspace", delivery.executionId);
    const { remote, branch, approval, previousId } = request;
    const attempts = store.all<PushAttempt>("push");
    const last = attempts.findLast(p => p.artifactId === delivery.artifactId);
    if (attempts.some(p => p.status === "running") || (last?.id ?? null) !== previousId ||
        !remote || this.remote() !== remote || branch !== (approval === "push-main" ? "main" : w.branch))
      throw new TargetConflict("Push 先または履歴を再確認してください。");
    const attempt: PushAttempt = { ...delivery, remote, branch, id: randomUUID(),
      startedAt: now(), status: "running" };
    store.put("push", attempt.id, attempt);
    try {
      verifyCommit(this.repository, delivery.commit);
      await promisify(execFile)("git", [...flags, "-c", "remote.origin.mirror=false",
        "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--",
        "origin", delivery.commit + ":refs/heads/" + branch], options(this.repository));
    } catch (cause) {
      // Transport errors can contain credentials. A lost acknowledgement is ambiguous.
      const detail = cause as { stderr?: string; stdout?: string };
      const reason = classifyFailure((detail.stderr ?? "") + " " + (detail.stdout ?? ""));
      const error = "Push 失敗または結果不明。" + (reason?.join("") ?? "Environment Check で接続と権限を確認してください。") +
        "再承認の前にリモートを確認してください。";
      store.put<PushAttempt>("push", attempt.id, { ...attempt, status: "failed", endedAt: now(), error });
      throw new Error(error);
    }
    return store.put<PushAttempt>("push", attempt.id, { ...attempt, status: "succeeded", endedAt: now() });
  }
}
