export const variables = {
  enabled: "ORCH_CODEX_ENABLED", write: "ORCH_CODEX_WRITE",
  workspace: "ORCH_CODEX_WORKSPACE", timeoutMs: "ORCH_CODEX_TIMEOUT_MS",
  autosaveMs: "ORCH_AUTOSAVE_MS",
};
export type Setting = keyof typeof variables;
export interface Settings {
  enabled: boolean;
  write: boolean;
  workspace: string;
  timeoutMs: number;
  autosaveMs: number;
}
export interface Change {
  revision: number;
  at: string;
  saved: Partial<Settings>;
  changed: Setting[];
}
export interface Configuration {
  session: string;
  revision: number;
  effective: Settings;
  next: Settings;
  saved: Partial<Settings>;
  overrides: Setting[];
  history: Change[];
  port: number;
  dataDir: string;
  legacyUpdater: boolean;
}
export type CheckStatus = "ok" | "warning" | "error" | "unknown" | "na";
export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  remedy?: string;
}
export interface Report {
  id: string;
  at: string;
  worker: string;
  workspace: string;
  dataDir: string;
  port: number;
  commit?: string;
  results: Check[];
}
