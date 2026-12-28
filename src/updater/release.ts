import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

export interface Release {
  delivery?: import("../domain/model.ts").ReleaseStatus["current"];
  cwd: string;
  commit: string;
  web: string;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, encoding: "utf8", env: buildEnv() }).trimEnd();
}

export function verifyCommit(cwd: string, pin: string) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(pin) ||
      git(cwd, "cat-file", "-t", pin) !== "commit" ||
      git(cwd, "rev-parse", "--verify", pin + "^{commit}") !== pin)
    throw new Error("Specify the full lowercase SHA of a local commit");
}

export function checkTree(cwd: string, commit: string) {
  verifyCommit(cwd, commit);
  if (realpathSync(git(cwd, "rev-parse", "--show-toplevel")) !== cwd ||
      git(cwd, "rev-parse", "HEAD") !== commit)
    throw new Error("Checkout no longer matches " + commit);
  const changes = git(cwd, "status", "--porcelain=v1", "--ignored=matching",
    "--untracked-files=normal", "--ignore-submodules=none").split("\n");
  if (changes.some(line => line && !/^!! (node_modules|data|dist)\/$/.test(line)))
    throw new Error("Unreviewed files in " + cwd);
}

export function inspect(cwd: string, commit: string): Release {
  checkTree(cwd, commit);
  const web = join(cwd, "dist/web");
  const hash = createHash("sha256");
  if (!lstatSync(join(web, "index.html")).isFile()) throw new Error("Missing web build");
  for (const name of readdirSync(web, { recursive: true, encoding: "utf8" }).sort()) {
    const path = join(web, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) continue;
    if (!stat.isFile()) throw new Error("Unexpected web build entry");
    hash.update(JSON.stringify([name, stat.size])).update(readFileSync(path));
  }
  return { cwd, commit, web: hash.digest("hex") };
}

export function verifyRelease(r: Release) {
  if (inspect(r.cwd, r.commit).web !== r.web)
    throw new Error("Web build changed in " + r.cwd);
}

function buildEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !/^(ORCH_|GIT_|NODE_TEST_|npm_lifecycle_|npm_package_|INIT_CWD$)/i.test(k)));
}

function pnpm(cwd: string, ...args: string[]) {
  return new Promise<void>((ok, fail) => {
    const child = spawn("pnpm", args, { cwd, stdio: ["ignore", "inherit", "inherit"], env: buildEnv() });
    child.once("error", fail);
    child.once("exit", code => code === 0 ? ok() : fail(new Error("Failed: pnpm " + args.join(" "))));
  });
}

export async function prepare(source: string, commit: string, repository = source) {
  verifyCommit(repository, commit);
  const cwd = realpathSync(mkdtempSync(resolve(source + "-release-")));
  console.log("Preparing", cwd);
  git(repository, "clone", "--local", "--no-hardlinks", "--no-checkout", "--", repository, cwd);
  git(cwd, "checkout", "--detach", commit);
  checkTree(cwd, commit);
  await pnpm(cwd, "install", "--offline", "--frozen-lockfile");
  await pnpm(cwd, "test");
  await pnpm(cwd, "build");
  return inspect(cwd, commit);
}
