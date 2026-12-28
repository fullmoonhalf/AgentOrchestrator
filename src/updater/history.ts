import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Delivery, ReleaseStatus, UpdateEvent } from "../domain/model.ts";

export function releaseStatus(dir: string, commit: string | undefined, managed: boolean): ReleaseStatus {
  if (!commit) return { managed: false, updates: [] };
  const updates: UpdateEvent[] = [];
  try {
    const path = join(dir, "updates");
    const state = JSON.parse(readFileSync(join(path, "current.json"), "utf8"));
    const current: Delivery | undefined = state.current.delivery;
    // Older journals may only attach evidence to the requested/approved entries.
    // Join on operation ID only. Never match a Mission by timestamp or SHA.
    const operations = new Map<string, UpdateEvent>();
    for (const line of readFileSync(join(path, "history.jsonl"), "utf8").split("\n")) {
      if (!line) continue;
      const row = JSON.parse(line);
      const id = row.id ?? row.pending?.id;
      if (!id) continue;
      const prior = operations.get(id);
      if (!prior && !row.action && !row.pending) continue;
      const evidence = row.evidence ?? row.next?.delivery;
      const item: UpdateEvent = {
        id, at: row.at, phase: row.phase, action: row.action ?? prior?.action,
        from: row.from?.commit ?? prior?.from,
        commit: prior?.commit ?? row.commit ?? row.pending?.next?.commit,
        missionId: evidence?.missionId ?? row.missionId ?? prior?.missionId,
        artifactId: evidence?.artifactId ?? row.artifactId ?? prior?.artifactId,
        revision: evidence?.target?.output?.revision ?? evidence?.output?.revision ?? row.revision ?? prior?.revision,
        error: row.error,
      };
      updates.push(item);
      operations.set(id, item);
    }
    return { commit, managed, updates,
      current: state.current.commit === commit && current?.commit === commit ? current : undefined };
  } catch {
    return { commit, managed: false, updates, historyError: "履歴の読み取りに失敗しました。Updater 端末を確認してください。" };
  }
}
