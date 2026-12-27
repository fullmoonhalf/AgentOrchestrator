import { Store, TargetConflict } from "./store.ts";
import type { Harness } from "./harness.ts";
import type {
  Agent,
  DecisionTarget,
  Mission,
  Task,
  Memory,
  Execution,
} from "../domain/model.ts";
export class Engine {
  private active: {
    execution: Execution;
    controller: AbortController;
    promise: Promise<void>;
  } | null = null;
  draining = false;
  constructor(
    readonly store: Store,
    readonly harnesses: Record<Agent["harness"], Harness>,
  ) {}
  tick() {
    if (this.draining || this.active) return;
    const task = this.store.queued();
    if (!task) return;
    const mission = this.store.get<Mission>("mission", task.missionId),
      agent = this.store.get<Agent>("agent", mission.agentId);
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
        const report = await this.harnesses[agent.harness].run({
          agent,
          mission,
          task,
          inputs,
          memory,
          previous,
          executionId: execution.id,
          signal: controller.signal,
          event: (type, msg) =>
            this.store.event(type, msg, mission.id, execution.id),
        });
        if (controller.signal.aborted) throw new Error("中断指示");
        this.store.success(execution, report);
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
      this.active?.execution.missionId !== mid ||
      this.active.execution.id !== target.executionId ||
      this.active.controller.signal.aborted
    )
      throw new TargetConflict();
    this.store.recordInterrupt(mid, target);
    this.active.controller.abort();
  }
  async drain() {
    this.draining = true;
    await this.active?.promise;
  }
}
