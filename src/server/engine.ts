import { currentStep } from "../domain/workflow.ts";
import type { Development } from "./git.ts";
import { Store, TargetConflict } from "./store.ts";
import type { Harness } from "./harness.ts";
import {
  sameTarget,
  type ReviewTurn,
  type Agent,
  type DecisionTarget,
  type Mission,
  type Task,
  type Memory,
  type Execution,
} from "../domain/model.ts";
export class Engine {
  private active: ({
    execution: Execution;
  } | {
    turn: ReviewTurn;
  }) & {
    controller: AbortController;
    promise: Promise<void>;
  } | null = null;
  draining = false;
  constructor(
    readonly store: Store,
    readonly harnesses: Record<Agent["harness"], Harness>,
    readonly development?: Development,
  ) {}
  tick() {
    if (this.draining || this.active) return;
    const task = this.store.queued();
    if (!task) return;
    const mission = this.store.get<Mission>("mission", task.missionId),
      agent = this.store.get<Agent>("agent", mission.agentId);
    const harness = this.harnesses[agent.harness];
    const execution = this.store.start(task),
      controller = new AbortController();
    const promise = Promise.resolve().then(async () => {
      try {
        const inputs = mission.inputs.map((ref) => this.store.asset(ref));
        const memory = this.store
          .all<Memory>("memory")
          .filter(
            (m) => m.agentId === agent.id && m.projectId === mission.projectId,
          )
          .slice(-20)
          .map((m) => this.store.asset(m.ref));
        const previous = this.store
          .all<Task>("task")
          .filter((t) => t.missionId === mission.id && t.output)
          .map((t) => this.store.asset(t.output!));
        this.store.event(
          "context.resolved",
          JSON.stringify({
            inputs: mission.inputs,
            memory: memory.map((a) => ({
              assetId: a.assetId,
              revision: a.revision,
            })),
            previous: previous.map((a) => ({
              assetId: a.assetId,
              revision: a.revision,
            })),
            agent,
          }),
          mission.id,
          execution.id,
        );
        controller.signal.throwIfAborted();
        if (mission.development && !this.development) throw new Error("開発 Workspace が無効です。");
        const workspace = mission.development && this.development!.prepare(this.store, mission, task, execution);
        const report = await harness.run({
          agent,
          mission,
          task,
          inputs,
          memory,
          previous,
          workspace: workspace?.cwd,
          executionId: execution.id,
          signal: controller.signal,
          event: (type, msg) =>
            this.store.event(type, msg, mission.id, execution.id),
        });
        if (controller.signal.aborted) throw new Error("中断指示");
        const commit = workspace && (currentStep(mission)?.action === "verify"
          ? this.development!.verified(workspace) : this.development!.finish(workspace));
        this.store.success(execution, report, commit);
      } catch (e) {
        this.store.fail(
          execution,
          e instanceof Error ? e.message : String(e),
          controller.signal.aborted ? "cancelled" : "failed",
        );
      } finally {
        this.active = null;
      }
    });
    this.active = { execution, controller, promise };
  }
  interrupt(mid: string, target: DecisionTarget) {
    if (
      !this.active || !("execution" in this.active) ||
      this.active.execution.missionId !== mid ||
      this.active.execution.id !== target.executionId ||
      this.active.controller.signal.aborted
    )
      throw new TargetConflict();
    this.store.recordInterrupt(mid, target);
    this.active.controller.abort();
  }
  ask(mid: string, target: DecisionTarget, question: string, previousTurnId: string | null) {
    if (this.draining || this.active)
      throw new TargetConflict("Worker は使用中または停止中です。終了後に質問してください。");
    const { turn, ...context } = this.store.startReview(mid, target, question, previousTurnId);
    const controller = new AbortController();
    const harness = this.harnesses[context.agent.harness];
    const { signal } = controller;
    const promise = Promise.resolve().then(async () => {
      try {
        signal.throwIfAborted();
        if (!harness.answer) throw new Error("読み取り専用の回答に対応していません。");
        const answer = await harness.answer({ ...context, question, signal });
        signal.throwIfAborted();
        if (!answer.trim()) throw new Error("回答が空でした。");
        this.store.endReview(turn.id, { status: "completed", answer });
      } catch (e) {
        this.store.endReview(turn.id, signal.aborted
          ? { status: "cancelled", error: "回答生成を中断しました。" }
          : { status: "failed", error: e instanceof Error ? e.message : String(e) });
      } finally {
        this.active = null;
      }
    });
    this.active = { turn, controller, promise };
    return turn;
  }
  interruptReview(mid: string, target: DecisionTarget, turnId: string) {
    const job = this.active;
    if (!job || !("turn" in job) || job.turn.id !== turnId ||
        job.turn.missionId !== mid || !sameTarget(job.turn.target, target) ||
        job.controller.signal.aborted)
      throw new TargetConflict();
    job.controller.abort();
  }
  async drain() {
    this.draining = true;
    await this.active?.promise;
  }
}
