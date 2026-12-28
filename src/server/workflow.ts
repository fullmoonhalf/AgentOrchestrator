import { randomUUID } from "node:crypto";
import { now, type Execution, type Mission, type ReleaseStatus, type Task,
  type UpdateRequest, type Workspace } from "../domain/model.ts";
import { currentStep, dependenciesMet, type Step, type WorkflowAction } from "../domain/workflow.ts";
import { TargetConflict, type Store } from "./store.ts";

// Called within the Store transaction that checked the pinned target.
export function advance(store: Store, m: Mission, instruction?: string) {
  const flow = m.flow!;
  const step = currentStep(m);
  if (!step) return store.setMission(m, "review");
  if (step.status !== "pending" || !dependenciesMet(flow, step)) throw new TargetConflict();
  if (step.actor === "Agent" && (step.required || instruction !== undefined)) {
    const task = store.addTask(m.id, [step.objective, step.instruction, instruction].filter(Boolean).join("\n"),
      flow.result?.taskId ?? null, step);
    step.taskId = task.id;
    step.status = "queued";
    return store.setMission(m, "queued", { outcome: null });
  }
  step.status = "waiting";
  return store.setMission(m, "review", { outcome: null });
}

export function checkResult(store: Store, m: Mission) {
  const result = m.flow!.result;
  if (!result || !store.asset(result.output).content.trim()) throw new TargetConflict();
  if (m.development) {
    const w = store.get<Workspace>("workspace", result.executionId);
    if (!result.commit || w.missionId !== m.id || w.executionId !== result.executionId ||
        w.repository !== m.development.repository || w.base !== m.development.base ||
        w.result?.commit !== result.commit || w.result.output.assetId !== result.output.assetId ||
        w.result.output.revision !== result.output.revision) throw new TargetConflict();
  }
  return result;
}

function startActivity(store: Store, m: Mission, step: Step, action: WorkflowAction) {
  const { target, feedback, from, previousId } = action;
  const task = store.addTask(m.id, step.objective, target.taskId, step);
  const execution: Execution = {
    id: randomUUID(), taskId: task.id, missionId: m.id, status: "running", target,
    note: feedback,
    ...(step.action === "approve" && from && previousId !== undefined && { release: { from, previousId } }),
    commit: m.flow!.result?.commit, startedAt: now(), endedAt: null, error: null,
  };
  store.put<Task>("task", task.id, { ...task, status: "running" });
  store.put("execution", execution.id, execution);
  step.taskId = task.id;
  step.executionId = execution.id;
  step.status = "running";
  delete step.error;
  store.event("workflow.started", JSON.stringify({ step: step.id, target, commit: execution.commit }), m.id, execution.id);
}

function endActivity(store: Store, m: Mission, step: Step, status: Exclude<Execution["status"], "running">, error?: string) {
  const e = store.get<Execution>("execution", step.executionId!);
  const task = store.get<Task>("task", e.taskId);
  if (e.status !== "running" || e.missionId !== m.id || task.id !== step.taskId) throw new TargetConflict();
  store.put<Execution>("execution", e.id, { ...e, status, endedAt: now(), error: error ?? null });
  store.put<Task>("task", task.id, { ...task, status: status === "interrupted" ? "failed" : status });
  step.status = status;
  step.error = error;
  store.event("workflow." + status, JSON.stringify({ step: step.id, error }), m.id, e.id);
}

function checkRuntime(store: Store): ReleaseStatus {
  const runtime = store.releases?.();
  if (!runtime?.managed || !runtime.workflowApply || runtime.historyError || !runtime.commit ||
      ["requested", "approved", "draining", "stopped", "verified", "recovery-required", "recovery-approved"]
        .includes(runtime.updates.at(-1)?.phase ?? ""))
    throw new TargetConflict("対応版 Updater と稼働状況を確認してください。");
  return runtime;
}

export function checkApplied(m: Mission, runtime: ReleaseStatus) {
  const flow = m.flow!;
  const current = runtime.current;
  const result = flow.result!;
  const operation = runtime.updates.findLast(u => u.id === flow.operationId);
  const lastSwitch = runtime.updates.findLast(u => u.phase === "succeeded");
  if (!current || current.missionId !== m.id || !("operationId" in current) || !flow.operationId || current.operationId !== flow.operationId ||
      current.approvalId !== flow.approval?.id || runtime.commit !== result.commit ||
      current.commit !== result.commit || current.executionId !== result.executionId ||
      current.output.assetId !== result.output.assetId || current.output.revision !== result.output.revision ||
      operation?.phase !== "succeeded" || operation.action !== "apply" || operation.commit !== result.commit ||
      operation.missionId !== current.missionId || operation.from !== flow.approval.from ||
      lastSwitch?.id !== flow.operationId)
    throw new TargetConflict("反映記録と稼働版が一致しません。Releases と切り戻し状況を確認してください。");
}

export function checkCompletion(store: Store, m: Mission) {
  if (currentStep(m) || !m.flow!.steps.every(s => dependenciesMet(m.flow!, s))) throw new TargetConflict("未完了の工程があります。");
  checkResult(store, m);
  if (m.development) checkApplied(m, checkRuntime(store));
}

export function decide(store: Store, m: Mission, x: WorkflowAction): UpdateRequest | undefined {
  const step = currentStep(m);
  const flow = m.flow!;
  if (!step || step.id !== x.stepId || m.intent !== "requested" || !dependenciesMet(flow, step))
    throw new TargetConflict();
  const { commit, output, executionId } = checkResult(store, m);
  if (commit !== x.commit) throw new TargetConflict();
  const { action, target } = x;
  store.event("workflow." + action, JSON.stringify(x), m.id, target.executionId);
  if (step.status === "running") {
    if (step.action !== "preview" || action !== "stop" || !flow.preview) throw new TargetConflict();
    // Keep the decision gate closed until the adapter observes child exit.
    delete flow.preview;
    store.setMission(m, "review");
    return;
  }
  if (step.status === "failed" || step.status === "interrupted" || step.status === "cancelled" ||
      (step.action === "apply" && step.status === "waiting" && action === "retry")) {
    if (action !== "retry" && action !== "skip") throw new TargetConflict();
    if (action === "retry") {
      if (step.action === "apply") {
        const approval = flow.steps.find(s => s.action === "approve")!;
        approval.status = "waiting";
        step.status = "pending";
        delete flow.approval;
        delete flow.operationId;
      } else step.status = "waiting";
      delete step.error;
      store.setMission(m, "review");
      return;
    }
  } else if (step.status !== "waiting") throw new TargetConflict();
  if (action === "skip" && !step.required) {
    step.status = "skipped";
    m.outcome = null;
    advance(store, m);
    return;
  }
  if (step.actor === "Agent" && action === "run" && !step.required) {
    step.status = "pending";
    advance(store, m, "");
    return;
  }
  if (step.action === "preview" && action === "start") {
    startActivity(store, m, step, x);
    delete flow.previewed;
    store.setMission(m, "review");
    return;
  }
  if (step.action === "apply" && action === "apply") {
    const runtime = checkRuntime(store);
    const a = flow.approval;
    if (!a || !commit || a.commit !== commit || a.from !== x.from || a.previousId !== x.previousId ||
        runtime.commit !== a.from || (runtime.updates.at(-1)?.id ?? null) !== a.previousId)
      throw new TargetConflict("稼働版または履歴が変わりました。反映承認をやり直してください。");
    startActivity(store, m, step, x);
    flow.operationId = step.executionId!;
    store.setMission(m, "review");
    return { approval: "apply", approvalId: a.id, operationId: flow.operationId, missionId: m.id,
      commit, from: a.from, previousId: a.previousId, output, executionId };
  }
  if (step.requireNote && !x.feedback?.trim()) throw new TargetConflict("判断メモを入力してください。");
  if (step.action === "approve" && action === "approve") {
    const runtime = checkRuntime(store);
    if (!commit || !x.from || x.from !== runtime.commit || commit === x.from ||
        x.previousId !== (runtime.updates.at(-1)?.id ?? null)) throw new TargetConflict();
    startActivity(store, m, step, x);
    flow.approval = { id: step.executionId!, target, commit, from: x.from, previousId: x.previousId };
    store.event("workflow.approved", JSON.stringify(flow.approval), m.id, step.executionId);
  } else {
    if (!(step.action === "check" && action === "run") &&
        !(action === "confirm" && (step.action === "review" || step.action === "accept" ||
          (step.action === "preview" && flow.previewed)))) throw new TargetConflict();
    if (step.action === "accept") checkApplied(m, checkRuntime(store));
    startActivity(store, m, step, x);
  }
  endActivity(store, m, step, "completed");
  advance(store, m);
}

export function previewStopped(store: Store, m: Mission, step: Step) {
  if (m.flow!.preview) throw new TargetConflict();
  endActivity(store, m, step, "completed");
  m.flow!.previewed = true;
  step.status = "waiting";
  store.setMission(m, "review");
}

export function finishExternal(store: Store, m: Mission, step: Step, status: "failed" | "interrupted" | "completed", error?: string) {
  delete m.flow!.preview;
  endActivity(store, m, step, status, error);
  if (status === "completed") advance(store, m);
  else store.setMission(m, "review");
}
