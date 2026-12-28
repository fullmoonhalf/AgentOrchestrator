import { currentStep, defineWorkflow, dependenciesMet } from "../domain/workflow.ts";
import { sameTarget, type AssetRef, type UpdateRequest } from "../domain/model.ts";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Delivery, Workspace, Artifact, Asset, Execution, Mission, Product, Project, Task } from "../domain/model.ts";

// Dedicated SQLite lock files, separate from the state DB. The OS releases
// the lock even after a crash. Never infer ownership from a reused PID.
export function lock(path: string) {
  const handle = new DatabaseSync(path);
  try {
    handle.exec("BEGIN EXCLUSIVE");
  } catch (e) {
    handle.close();
    throw new Error("Already in use: " + path, { cause: e });
  }
  const release = () => {
    process.off("exit", release);
    handle.close();
  };
  process.once("exit", release);
  return release;
}

export function readState<T>(path: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    if (db.prepare("PRAGMA user_version").get()?.user_version !== 1)
      throw new Error("Updater requires an existing v1 database");
    return fn(db);
  } finally {
    db.close();
  }
}

// Include old events outside the dashboard's 200-row window and record order.
export function fingerprint(db: DatabaseSync) {
  if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
    throw new Error("SQLite integrity check failed");
  const hash = createHash("sha256");
  const kinds = new Set<string>();
  for (const row of db.prepare("SELECT * FROM records ORDER BY rowid").iterate()) {
    JSON.parse(String(row.data));
    kinds.add(String(row.kind));
    hash.update(JSON.stringify(row) + "\n");
  }
  if (!kinds.has("project") || !kinds.has("agent"))
    throw new Error("Missing project or agent");
  for (const row of db.prepare("SELECT * FROM events ORDER BY id").iterate())
    hash.update(JSON.stringify(row) + "\n");
  return hash.digest("hex");
}

export function accepted(path: string, artifactId: string) {
  return readState(path, (db) => {
    function get<T>(kind: string, id: string): T {
      const row = db.prepare("SELECT data FROM records WHERE kind=? AND id=?").get(kind, id);
      if (!row) throw new Error("Missing " + kind);
      return JSON.parse(String(row.data));
    }
    const a = get<Artifact>("artifact", artifactId);
    const m = get<Mission>("mission", a.missionId);
    const p = get<Project>("project", m.projectId);
    const product = get<Product>("product", p.productId);
    const target = a.decisionTarget;
    const output = target?.output;
    if (
      a.id !== artifactId || a.outcome !== "accepted" ||
      m.artifactId !== a.id || m.status !== "completed" || m.outcome !== "accepted" ||
      !product.artifactIds.includes(a.id) || target?.status !== "review" ||
      !target.executionId || !output || !Number.isSafeInteger(output.revision) ||
      output.revision < 1 ||
      !a.refs.some(r => r.assetId === output.assetId && r.revision === output.revision) ||
      get<Asset>("asset", output.assetId + ":" + output.revision).kind !== "report"
    ) throw new Error("Expected accepted Artifact with exact reviewed report revision");
    const task = get<Task>("task", target.taskId);
    const execution = get<Execution>("execution", target.executionId);
    if (task.missionId !== m.id || task.status !== "completed" ||
        task.output?.assetId !== output.assetId || task.output.revision !== output.revision ||
        execution.missionId !== m.id || execution.taskId !== task.id || execution.status !== "completed")
      throw new Error("Inconsistent Task or Execution");
    const workspace = m.development ? get<Workspace>("workspace", target.executionId) : undefined;
    if (workspace && (a.git?.executionId !== target.executionId || a.git.commit !== workspace.result?.commit ||
        a.git.output.assetId !== output.assetId || a.git.output.revision !== output.revision ||
        workspace.executionId !== execution.id || workspace.missionId !== m.id ||
        workspace.base !== m.development?.base || workspace.repository !== m.development.repository ||
        !workspace.result || workspace.result.output.assetId !== output.assetId ||
        workspace.result.output.revision !== output.revision))
      throw new Error("Inconsistent development result");
    return { artifactId, projectId: p.id, missionId: m.id, target, ...(workspace && { workspace }) };
  });
}

// Both the UI adapter and the independent updater re-read the fixed decision.
export function approvedDelivery(path: string, request: Delivery, repository: string): Delivery {
  const evidence = accepted(path, request.artifactId);
  const { missionId, target } = evidence;
  const output = target.output!;
  if (missionId !== request.missionId || target.executionId !== request.executionId ||
      output.assetId !== request.output.assetId || output.revision !== request.output.revision ||
      !evidence.workspace || evidence.workspace.repository !== repository ||
      evidence.workspace.result?.commit !== request.commit)
    throw new Error("採用済み成果と Git コミットの対応を確認してください。");
  return { artifactId: evidence.artifactId, missionId, executionId: target.executionId!, output, commit: request.commit };
}

// Separate authority from accepted(). This proof cannot authorize Git Push or terminal apply.
export function workflowEvidence(path: string, request: WorkflowRequest, repository: string) {
  return readState(path, db => {
    const get = <T>(kind: string, id: string): T => {
      const r = db.prepare("SELECT data FROM records WHERE kind=? AND id=?").get(kind, id);
      if (!r) throw new Error("Missing workflow evidence: " + kind);
      return JSON.parse(String(r.data));
    };
    const { missionId, commit, executionId, output, operationId, approvalId } = request;
    const m = get<Mission>("mission", missionId);
    const flow = m.flow;
    const step = currentStep(m);
    const a = flow?.approval;
    if (!flow || !a || m.id !== missionId || !m.development || m.artifactId || m.status !== "review" ||
        m.intent !== "requested" || request.approval !== "apply" || request.artifactId !== undefined ||
        flow.operationId !== operationId || step?.action !== "apply" || step.status !== "running" ||
        step.executionId !== operationId || !dependenciesMet(flow, step) || a.id !== approvalId ||
        a.commit !== commit || a.from !== request.from || a.previousId !== request.previousId ||
        a.target.status !== "review" || !sameRef(a.target.output, output) || a.target.executionId !== executionId ||
        flow.result?.commit !== commit || flow.result.taskId !== a.target.taskId ||
        flow.result.executionId !== executionId || !sameRef(flow.result.output, output))
      throw new Error("Invalid workflow approval");
    const definitions = defineWorkflow(flow.steps, true).steps;
    for (const [i, s] of flow.steps.entries()) {
      if (s.id !== definitions[i]?.id) throw new Error("Invalid workflow order");
      if (s === step) break;
      if (s.action === "preview" && !s.required && s.status === "skipped") continue;
      if (s.status !== "completed" || !s.executionId || !s.taskId) throw new Error("Incomplete prerequisite");
      const e = get<Execution>("execution", s.executionId);
      const task = get<Task>("task", s.taskId);
      if (e.id !== s.executionId || e.status !== "completed" || e.missionId !== missionId ||
          task.id !== s.taskId || task.missionId !== missionId || task.status !== "completed" ||
          task.stepId !== s.id || e.taskId !== task.id || task.actor !== s.actor)
        throw new Error("Inconsistent workflow execution");
      if (s.actor === "Human" && (!e.target || (s.requireNote && !e.note?.trim()) || e.target.taskId !== a.target.taskId ||
          e.target.executionId !== executionId || !sameRef(e.target.output, output) || e.commit !== commit ||
          (s.action === "approve" && (e.id !== approvalId || e.release?.from !== request.from ||
            e.release.previousId !== request.previousId || !sameTarget(a.target, e.target)))))
        throw new Error("Inconsistent human decision");
      if (s.actor === "Agent") {
        const w = get<Workspace>("workspace", e.id);
        if (!task.output || w.executionId !== e.id || w.missionId !== missionId ||
            w.repository !== repository || m.development.repository !== repository || w.base !== m.development.base ||
            w.result?.commit !== commit || !sameRef(w.result.output, task.output) ||
            get<Asset>("asset", task.output.assetId + ":" + task.output.revision).kind !== "report" ||
            (s.action === "verify" && (e.id !== executionId || task.id !== a.target.taskId ||
              w.parent !== commit || !sameRef(task.output, output))))
          throw new Error("Inconsistent workflow workspace");
      }
    }
    const applying = get<Execution>("execution", operationId);
    const applyingTask = get<Task>("task", applying.taskId);
    if (applying.id !== operationId || applyingTask.missionId !== m.id || applyingTask.status !== "running" ||
        applyingTask.stepId !== step.id || applyingTask.actor !== "System" ||
        applying.target?.taskId !== a.target.taskId || applying.target.version !== a.target.version + 1 ||
        applying.status !== "running" || applying.missionId !== missionId || applying.taskId !== step.taskId ||
        applying.commit !== commit || applying.target?.executionId !== executionId ||
        applying.target.version + 1 !== m.version || !sameRef(applying.target.output, output))
      throw new Error("Inactive workflow request");
    const delivery = { missionId, commit, executionId, output, operationId, approvalId };
    return { missionId, target: a.target, workspace: get<Workspace>("workspace", executionId), delivery, approval: a };
  });
}

type WorkflowRequest = Extract<UpdateRequest, { approvalId: string }>;
function sameRef(a: AssetRef | null, b: AssetRef) {
  return a?.assetId === b.assetId && a.revision === b.revision && Number.isSafeInteger(a.revision) && a.revision > 0;
}
