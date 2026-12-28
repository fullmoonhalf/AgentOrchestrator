import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { variables, type Setting, type Settings, type Configuration, type Change } from "../domain/environment.ts";
import { Development } from "./git.ts";
import { Store, TargetConflict } from "./store.ts";

const interval = z.number().int().min(1000).max(2147483647);
const directory = z.string().min(1).max(4096).refine(p =>
  isAbsolute(p) && !/[\x00-\x1f?#@]|:\/\//.test(p));
const fields = z.strictObject({
  workspace: directory, enabled: z.boolean(), write: z.boolean(), timeoutMs: interval, autosaveMs: interval,
});
const request = z.strictObject({
  session: z.uuid(), revision: z.number().int().nonnegative(),
  changes: fields.partial(), reset: z.array(z.enum(Object.keys(variables) as Setting[])).max(5).default([]),
});
const keys = Object.keys(variables) as Setting[];

export function savedSettings(db: DatabaseSync): Change {
  const row = db.prepare("SELECT data FROM records WHERE kind='settings' ORDER BY rowid DESC LIMIT 1").get();
  if (!row) return { revision: 0, saved: {}, at: "", changed: [] };
  const change = JSON.parse(String(row.data)) as Change;
  if (!fields.partial().safeParse(change.saved).success || !Number.isSafeInteger(change.revision))
    throw new Error("保存済みの環境設定を確認してください。");
  return change;
}

function environment(env: NodeJS.ProcessEnv) {
  const values: Partial<Settings> = {};
  for (const key of keys) {
    const raw = env[variables[key]];
    if (!raw) continue;
    if (key === "workspace") values.workspace = resolve(raw);
    else if (key === "enabled" || key === "write") {
      if (!/^[01]$/.test(raw)) throw new Error(variables[key] + " は 0 または 1 を指定してください。");
      values[key] = raw === "1";
    } else values[key] = Number(raw);
  }
  if (!fields.partial().safeParse(values).success)
    throw new Error("環境変数のパスと時間（1000〜2147483647 ms）を確認してください。");
  return values;
}

export class RuntimeSettings {
  readonly session = randomUUID();
  private readonly overrides: Partial<Settings>;
  private readonly defaults: Settings = {
    enabled: false, write: false, workspace: process.cwd(), timeoutMs: 600000, autosaveMs: 300000,
  };
  effective: Settings;
  readonly development?: Development;
  readonly dataDir: string;
  constructor(private store: Store, env: NodeJS.ProcessEnv, private updaterRoot?: string,
    readonly legacyUpdater = false) {
    this.dataDir = dirname(store.path);
    this.overrides = environment(env);
    const saved = savedSettings(store.db).saved;
    this.effective = this.resolve(saved);
    this.development = this.validate(this.effective, saved);
  }
  private resolve(saved: Partial<Settings>) {
    return { ...this.defaults, ...saved, ...this.overrides };
  }
  private validate(next: Settings, saved: Partial<Settings>) {
    if (next.write && (!next.enabled || !(this.overrides.workspace || saved.workspace)))
      throw new Error("書き込みには Codex の有効化と開発用 Git ルートの明示が必要です。");
    if (next.write && this.legacyUpdater && !this.overrides.workspace)
      throw new Error("開発用 Git の指定には Updater の移行または ORCH_CODEX_WORKSPACE が必要です。");
    try {
      if (!statSync(next.workspace).isDirectory() ||
          (!this.overrides.workspace && saved.workspace && realpathSync(next.workspace) !== saved.workspace))
        throw new Error();
      if (next.write) return new Development(next.workspace,
        [this.dataDir, process.cwd(), ...(this.updaterRoot ? [this.updaterRoot] : [])]);
    } catch {
      throw new Error(next.write ? "開発用 Git ルートを確認してください。稼働版・起動元・データ保存先と分離してください。"
        : "Workspace のディレクトリが存在しないか、アクセスできません。");
    }
  }
  view(port: number): Configuration {
    const { revision, saved } = savedSettings(this.store.db);
    const history = this.store.db.prepare("SELECT data FROM records WHERE kind='settings' ORDER BY rowid DESC LIMIT 20")
      .all().map(row => JSON.parse(String(row.data)) as Change);
    return { session: this.session, revision, saved, history, port, dataDir: this.dataDir,
      effective: this.effective, next: this.resolve(saved), legacyUpdater: this.legacyUpdater,
      overrides: Object.keys(this.overrides) as Setting[] };
  }
  update(body: unknown) {
    const parsed = request.safeParse(body);
    if (!parsed.success) throw new Error("設定項目・絶対パス・時間（整数 1000〜2147483647 ms）を確認してください。");
    const { session, revision, changes, reset } = parsed.data;
    const previous = savedSettings(this.store.db);
    if (session !== this.session || revision !== previous.revision)
      throw new TargetConflict("設定または起動状態が変わりました。再読み込みして確認してください。");
    if (keys.some(k => k in changes && (k in this.overrides || reset.includes(k))))
      throw new TargetConflict("環境変数で指定した項目やリセット対象は編集できません。");
    if (changes.workspace) {
      try { changes.workspace = directory.parse(realpathSync(changes.workspace)); }
      catch { throw new Error("Workspace の絶対パスとアクセス権を確認してください。"); }
    }
    const saved = { ...previous.saved, ...changes };
    for (const key of reset) delete saved[key];
    const changed = keys.filter(k => saved[k] !== previous.saved[k]);
    if (!changed.length) throw new Error("変更がありません。");
    const next = this.resolve(saved);
    if (changed.some(k => k === "enabled" || k === "write" || k === "workspace")) {
      this.validate(next, saved);
      if (saved.write && !next.write && (!saved.workspace || !saved.enabled))
        throw new Error("保存した書き込み許可も解除してください。");
    }
    const change: Change = { revision: revision + 1, saved, changed, at: new Date().toISOString() };
    this.store.db.prepare("INSERT INTO records VALUES('settings',?,?)").run(String(change.revision), JSON.stringify(change));
    this.effective = { ...this.effective, timeoutMs: next.timeoutMs, autosaveMs: next.autosaveMs };
  }
}
