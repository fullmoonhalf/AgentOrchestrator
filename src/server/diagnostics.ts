import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, realpath, rmdir, statfs, unlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import type { Check, CheckStatus, Report, Settings } from "../domain/environment.ts";
import { classifyFailure } from "./failures.ts";

export interface Target {
  settings: Settings;
  dataDir: string;
  port: number;
  listening: boolean;
  commit?: string;
  connected: boolean;
  webApply: boolean;
  workflowApply: boolean;
  legacyUpdater: boolean;
}

type Output = { code: string | number; stdout: string; stderr: string };
export type Probe = (file: string, args: string[], cwd?: string) => Promise<Output>;
const deadline = 6000;
const execute: Probe = (file, args, cwd = tmpdir()) => new Promise(resolve => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|HOME|USERPROFILE|SYSTEMROOT|TEMP|TMP|TMPDIR|XDG_CONFIG_HOME|HTTPS?_PROXY|NO_PROXY)$/i.test(key) ||
    (file === "gh" && /^(GH_CONFIG_DIR|GH_TOKEN|GITHUB_TOKEN)$/.test(key)) ||
    (file === "codex" && /^(CODEX_HOME|CODEX_API_KEY|OPENAI_API_KEY)$/.test(key)) ||
    (file === "git" && key === "SSH_AUTH_SOCK")));
  const child = execFile(file, args, {
    cwd, encoding: "utf8", timeout: deadline, killSignal: "SIGKILL", maxBuffer: 65536,
    env: { ...env, LC_ALL: "C", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1",
      GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CEILING_DIRECTORIES: dirname(cwd), GIT_ALLOW_PROTOCOL: "file:https:ssh", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1",
      GIT_SSH_COMMAND: "ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ConnectTimeout=4",
      COREPACK_ENABLE_NETWORK: "0" },
  }, (err, stdout, stderr) => resolve({
    code: err?.killed ? "timeout" : err ? err.code ?? "failed" : 0, stdout, stderr,
  }));
  child.stdin?.end();
});

function result(name: string, status: CheckStatus, detail: string, remedy?: string): Check {
  return { name, status, detail, remedy };
}
function failure(name: string, out: Output, remedy: string): Check {
  if (out.code === "ENOENT") return result(name, "error", "実行ファイルまたは作業場所が見つかりません。", remedy);
  if (out.code === "timeout") return result(name, "unknown", "6 秒でタイムアウトしました。", remedy);
  const reason = classifyFailure(out.stderr + " " + out.stdout);
  return result(name, "error", reason?.[0] ?? ("確認失敗" + (typeof out.code === "number" ? " · 終了コード " + out.code : "")),
    reason?.[1] ?? remedy);
}
async function bounded(name: string, work: () => Promise<Check>, remedy: string, ms = deadline + 500) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work(), new Promise<Check>(resolve => {
      timer = setTimeout(() => resolve(result(name, "unknown", "確認がタイムアウトしました。", remedy)), ms);
    })]);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    const detail = code === "ENOENT" ? "パスが見つかりません。" :
      code === "EACCES" || code === "EPERM" ? "アクセス権がありません。" :
      code === "ENOSPC" ? "空き容量がありません。" : "確認処理が失敗しました。";
    return result(name, "error", detail, remedy);
  } finally { clearTimeout(timer); }
}

async function workspace(path: string, write: boolean) {
  const name = "Workspace";
  const remedy = "作業場所と、開発時はリポジトリの親の書き込み権限を確認してください。";
  return bounded(name, async () => {
    const root = await realpath(path);
    await access(root, constants.R_OK | constants.X_OK);
    const dir = await mkdtemp(join(write ? dirname(root) : root, ".orch-check-"));
    const file = join(dir, "probe");
    try {
      await writeFile(file, "", { flag: "wx", mode: 0o600 });
      await unlink(file);
    } finally { await rmdir(dir); }
    return result(name, "ok", write ? "開発用 Worktree の親で作成・書込・削除に成功" : "作業場所で一時ディレクトリの作成・書込・削除に成功");
  }, remedy);
}

const gitFlags = ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
async function repository(path: string, run: Probe) {
  const name = "Git リポジトリ";
  const fix = "Workspace にアクセス可能な Git ルートを指定してください。";
  let remote: string | undefined;
  const repo = await bounded(name, async () => {
    const root = await run("git", [...gitFlags, "rev-parse", "--show-toplevel"], path);
    if (root.code !== 0) return failure(name, root, fix);
    if (await realpath(root.stdout.trimEnd()) !== await realpath(path))
      return result(name, "warning", "指定先はリポジトリのルートではありません。", fix);
    return result(name, "ok", "ルートを読み取り可能");
  }, fix);
  const checkRemote = "Git リモート";
  const originFix = "origin の Push 先を、認証情報を含まない単一の URL に設定してください。";
  const origin = await bounded(checkRemote, async () => {
    if (repo.status !== "ok") return result(checkRemote, "unknown", "リポジトリを確認できません。", fix);
    const out = await run("git", [...gitFlags, "remote", "get-url", "--push", "--all", "origin"], path);
    if (out.code !== 0) return failure(checkRemote, out, originFix);
    const url = out.stdout.trimEnd();
    const github = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?$/i.exec(url);
    if (/[\r\n?#]/.test(url) || (!isAbsolute(url) && !github) || github?.[1]?.match(/\/\.{1,2}$/))
      return result(checkRemote, "unknown", "自動接続は github.com とローカル絶対パスのみです。", originFix);
    remote = github?.[1];
    // Never run a repository-supplied transport/helper. HTTPS is deliberately anonymous.
    const connection = await run("git", [...gitFlags, "-c", "credential.helper=", "-c", "http.followRedirects=false",
      "ls-remote", "--", url, "HEAD"]);
    const anonymous = url.startsWith("https:");
    if (connection.code !== 0) {
      const failed = failure(checkRemote, connection, "origin と接続設定を確認してください。");
      if (anonymous && /could not read username|authentication failed|repository .*not found/i.test(connection.stderr))
        return result(checkRemote, "unknown", "匿名 HTTPS で参照できません。", "非公開の場合は GitHub 読み取り診断と Git の認証管理を確認してください。");
      return failed;
    }
    return result(checkRemote, "ok", "origin の Push 先に ls-remote で接続" + (anonymous ? "（匿名 HTTPS）" : ""));
  }, originFix, 2 * deadline + 500);

  const read = "GitHub 読み取り", write = "GitHub 書き込み";
  const permissions = "gh のログイン先・リポジトリの権限と組織の SSO を確認してください。";
  if (!remote) {
    const status = origin.status === "ok" ? "na" : "unknown";
    return [repo, origin, ...[read, write].map(n => result(n, status, "github.com の対象を特定できません。", originFix))];
  }
  let push: unknown;
  const readable = await bounded(read, async () => {
    const out = await run("gh", ["api", "--hostname", "github.com", "--method", "GET", "repos/" + remote, "--jq", ".permissions"]);
    if (out.code !== 0) return failure(read, out, permissions);
    if (!out.stdout.trim()) return result(read, "unknown", "API から権限情報を取得できません。", permissions);
    let data;
    try { data = JSON.parse(out.stdout); }
    catch { return result(read, "unknown", "API の権限情報を判別できません。", permissions); }
    push = data?.push;
    if (data?.pull === false) return result(read, "error", "pull 権限がありません。", permissions);
    return data?.pull === true ? result(read, "ok", remote + " · pull 権限あり")
      : result(read, "unknown", "メタデータのみ取得。pull 権限は未確認です。", permissions);
  }, permissions);
  const writable = push === true ? result(write, "ok", "gh アカウントに push 権限あり。トークン範囲・ブランチ保護は未確認。")
    : push === false ? result(write, "warning", "push 権限がありません。", permissions)
      : result(write, "unknown", "push 権限を取得できません。", permissions);
  return [repo, origin, readable, writable];
}

export async function diagnose(target: Target, run = execute): Promise<Report> {
  const { settings, dataDir, port, commit } = target;
  const at = new Date().toISOString();
  function version(file: string, name: string) {
    const fix = name + " のインストールと Worker の PATH を確認してください。";
    return bounded(name, async () => {
      const out = await run(file, ["--version"]);
      if (out.code !== 0) return failure(name, out, fix);
      const value = /\b(\d{1,6}\.\d{1,6}\.\d{1,6})\b/.exec(out.stdout)?.[1];
      if (!value) return result(name, "unknown", "バージョンの形式を判別できません。", fix);
      if (file === "pnpm" && !value.startsWith("11.")) return result(name, "warning", value, "検証対象は pnpm 11 です。");
      return result(name, "ok", value);
    }, fix);
  }
  function auth(file: "gh" | "codex") {
    const gh = file === "gh";
    const name = gh ? "GitHub CLI 認証" : "Codex 認証";
    const fix = gh ? "Worker と同じユーザーで gh auth status を確認してください。" :
      "CLI の対応バージョンと codex login status を確認してください。";
    return bounded(name, async () => {
      const out = await run(file, gh ? ["auth", "status", "--hostname", "github.com", "--active"] : ["login", "status"]);
      const text = out.stdout + " " + out.stderr;
      if (out.code === "ENOENT" || /unknown (flag|command)|unexpected argument|unrecognized subcommand/i.test(text))
        return result(name, "unknown", "CLI または認証確認コマンドを利用できません。", fix);
      if (out.code !== 0 || /not logged in|not signed in|not authenticated|unauthenticated|invalid token|token .*invalid/i.test(text))
        return failure(name, out, fix);
      return /\b(logged in|authenticated)\b/i.test(text) ? result(name, "ok", "CLI がログイン状態を報告")
        : result(name, "unknown", "認証状態を判別できません。", fix);
    }, fix);
  }
  const supportedNode = Number(process.versions.node.split(".")[0]) >= 24;
  const dbFix = "保存先と SQLite の状態を確認し、停止後にバックアップを保全してください。";
  const checks = await Promise.all([
    result("Node.js", supportedNode ? "ok" : "error", process.version,
      supportedNode ? undefined : "Node.js 24 以上が必要です。"),
    version("pnpm", "pnpm"), version("git", "Git"), version("gh", "GitHub CLI"), auth("gh"),
    version("codex", "Codex CLI"), auth("codex"),
    result("Codex 実行設定", settings.enabled ? "ok" : "na",
      settings.enabled ? (settings.write ? "開発 Mission のみ書き込み許可" : "読み取り専用") : "設定で無効"),
    repository(settings.workspace, run), workspace(settings.workspace, settings.write),
    bounded("データ保存先", async () => {
      await access(dataDir, constants.R_OK | constants.W_OK | constants.X_OK);
      await access(join(dataDir, "state.sqlite"), constants.R_OK | constants.W_OK);
      return result("データ保存先", "ok", "ディレクトリと DB に読み書き権限あり");
    }, dbFix),
    bounded("SQLite", async () => {
      // Isolate potentially slow integrity checks from the scheduler and cap their duration.
      const out = await run(process.execPath, ["--input-type=module", "-e",
        'import {DatabaseSync} from "node:sqlite"; const db=new DatabaseSync(process.argv[1],{readOnly:true});' +
        'console.log(db.prepare("PRAGMA integrity_check(1)").get().integrity_check==="ok"?"ok":"invalid");db.close();',
        join(dataDir, "state.sqlite")]);
      if (out.code !== 0) return failure("SQLite", out, dbFix);
      return out.stdout.trim() === "ok" ? result("SQLite", "ok", "integrity_check 成功")
        : result("SQLite", "error", "DB の整合性を確認できません。", dbFix);
    }, dbFix),
    target.listening ? result("HTTP ポート", "ok", "127.0.0.1:" + port + " で待受中")
      : result("HTTP ポート", "error", "待受を確認できません。", "ORCH_PORT と起動状態を確認してください。"),
    bounded("ディスク空き容量", async () => {
      const { bavail, bsize } = await statfs(dataDir);
      const free = bavail * bsize / 2 ** 30;
      return result("ディスク空き容量", free < 1 ? "warning" : "ok", free.toFixed(2) + " GiB（データ保存先）",
        free < 1 ? "保存と更新のため空き容量を確保してください。" : undefined);
    }, dbFix),
    !commit ? result("Updater", "na", "通常起動") : !target.connected
      ? result("Updater", "error", "IPC 切断", "管理端末と履歴を確認してください。")
      : result("Updater", target.legacyUpdater || !target.workflowApply || !target.webApply ? "warning" : "ok",
        "IPC 接続 · protocol 1 · Web 反映 " + (target.webApply ? "対応" : "非対応") +
        " · Workflow " + (target.workflowApply ? "v1" : "未確認") + " · 設定 " + (target.legacyUpdater ? "未対応" : "v1"),
        target.legacyUpdater ? "docs/self-update.md の移行手順を確認してください。" : undefined),
  ]);
  return { id: randomUUID(), at, worker: "local", workspace: settings.workspace, dataDir, port, commit,
    results: checks.flat() };
}
