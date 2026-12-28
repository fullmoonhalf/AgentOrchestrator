import {
  activeFilters, inspectInputFilter, matchesFilter, refKey, type FilterChange, type FilterRef, type FilterRevision,
} from "../domain/filters.ts";
import { conditionLabel, currentStep, defineWorkflow, dependenciesMet, type StepDefinition, type WorkflowAction, type Workflow } from "../domain/workflow.ts";
import { advance, checkApplied, checkCompletion, decide, finishExternal, previewStopped } from "./workflow.ts";
import type { ReleaseStatus } from "../domain/model.ts";
import { DatabaseSync, backup } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  now,
  decisionTarget,
  sameTarget,
  type DecisionTarget,
  type ReviewTurn,
  type State,
  type Project,
  type Agent,
  type Mission,
  type Task,
  type Execution,
  type Asset,
  type AssetRef,
  type Activity,
  type Artifact,
  type Product,
  type Memory,
  type Intent,
  type Workspace,
  type PushAttempt,
} from "../domain/model.ts";

const id = () => randomUUID();
export class TargetConflict extends Error {
  constructor(message = "操作対象が変わりました。現在の状態と成果を再確認してください。") {
    super(message);
  }
}

export class Store {
  readonly db: DatabaseSync;
  constructor(readonly path: string, readonly releases?: () => ReleaseStatus) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
    if (version !== 0 && version !== 1) {
      this.db.close();
      throw new Error("Unsupported database version: " + version);
    }
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, missionId TEXT, executionId TEXT, type TEXT NOT NULL, message TEXT NOT NULL, at TEXT NOT NULL);
      PRAGMA user_version=1;`);
  }
  all<T>(kind: string): T[] {
    return this.db
      .prepare("SELECT data FROM records WHERE kind=? ORDER BY rowid")
      .all(kind)
      .map((r) => JSON.parse(String(r.data)) as T);
  }
  get<T>(kind: string, key: string): T {
    const r = this.db
      .prepare("SELECT data FROM records WHERE kind=? AND id=?")
      .get(kind, key);
    if (!r) throw new Error(kind + " not found");
    return JSON.parse(String(r.data)) as T;
  }
  put<T>(kind: string, key: string, v: T): T {
    this.db
      .prepare(
        "INSERT INTO records VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
      )
      .run(kind, key, JSON.stringify(v));
    return v;
  }
  atomic<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const v = fn();
      this.db.exec("COMMIT");
      return v;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  event(
    type: string,
    message: string,
    missionId: string | null = null,
    executionId: string | null = null,
  ) {
    this.db
      .prepare(
        "INSERT INTO events(missionId,executionId,type,message,at) VALUES(?,?,?,?,?)",
      )
      .run(missionId, executionId, type, message, now());
  }
  events(missionId?: string): Activity[] {
    return (missionId
      ? this.db
          .prepare("SELECT * FROM events WHERE missionId=? ORDER BY id")
          .all(missionId)
      : this.db
          .prepare("SELECT * FROM events ORDER BY id DESC LIMIT 200")
          .all()) as unknown as Activity[];
  }
  snapshot(): State {
    return {
      projects: this.all("project"),
      agents: this.all("agent"),
      missions: this.all("mission"),
      tasks: this.all("task"),
      executions: this.all("execution"),
      reviewTurns: this.all("reviewTurn"),
      products: this.all("product"),
      productFilters: this.all("productFilter"),
      artifacts: this.all("artifact"),
      assets: this.all("asset"),
      memories: this.all("memory"),
      events: this.events(),
      workspaces: this.all("workspace"),
      pushes: this.all("push"),
    };
  }
  createProject(name: string, description: string): Project {
    return this.atomic(() => {
      const p: Project = {
        id: id(),
        name,
        description,
        productId: id(),
        createdAt: now(),
      };
      this.put("project", p.id, p);
      this.put<Product>("product", p.productId, {
        id: p.productId,
        projectId: p.id,
        name,
        artifactIds: [],
      });
      this.event("project.created", name);
      return p;
    });
  }
  createAgent(name: string, profile: string, harness: Agent["harness"]): Agent {
    const a: Agent = { id: id(), name, profile, harness, createdAt: now() };
    return this.put("agent", a.id, a);
  }
  asset(ref: AssetRef): Asset {
    return this.get("asset", ref.assetId + ":" + ref.revision);
  }
  addAsset(
    name: string,
    kind: Asset["kind"],
    content: string,
    assetId: string = id(),
  ): AssetRef {
    const revision =
      Math.max(
        0,
        ...this.all<Asset>("asset")
          .filter((a) => a.assetId === assetId)
          .map((a) => a.revision),
      ) + 1;
    const a: Asset = {
      assetId,
      revision,
      name,
      kind,
      content,
      createdAt: now(),
    };
    this.db
      .prepare("INSERT INTO records VALUES(?,?,?)")
      .run("asset", assetId + ":" + revision, JSON.stringify(a));
    return { assetId, revision };
  }
  private productIndex(product: Product) {
    const index = new Map<string, { ref: AssetRef; artifact: Artifact }>();
    for (const id of product.artifactIds) {
      const artifact = this.get<Artifact>("artifact", id);
      for (const ref of artifact.refs) index.set(refKey(ref), { ref, artifact });
    }
    return index;
  }
  productRefs(projectId: string): AssetRef[] {
    const p = this.get<Project>("project", projectId);
    const index = this.productIndex(this.get("product", p.productId));
    return [...index.values()].map(row => row.ref);
  }
  private checkedFilter(productId: string, target: FilterRef) {
    const filter = activeFilters(this.all("productFilter"), productId)
      .find(f => f.filterId === target.filterId && f.revision === target.revision);
    if (!filter) throw new TargetConflict("Filter が変更または削除されました。対象を再確認してください。");
    return filter;
  }
  changeFilter(productId: string, change: FilterChange): FilterRevision {
    return this.atomic(() => {
      const product = this.get<Product>("product", productId);
      const previous = change.action === "create" ? undefined : this.checkedFilter(productId, change.target);
      const definition = change.action === "delete" ? previous!.definition : change.definition;
      if (change.action !== "delete") {
        const index = this.productIndex(product);
        const seen = new Set<string>();
        for (const ref of [...definition.include, ...definition.exclude]) {
          const key = refKey(ref);
          if (seen.has(key)) throw new Error("追加・除外する Revision が重複しています。");
          if (!index.has(key)) throw new Error("この Product に存在しない Revision です。");
          this.asset(ref);
          seen.add(key);
        }
        const c = definition.conditions;
        if (c?.missionId && ![...index.values()].some(row => row.artifact.missionId === c.missionId))
          throw new Error("この Product の生成元 Mission を指定してください。");
        if (c?.agentId) this.get<Agent>("agent", c.agentId);
      }
      const record: FilterRevision = {
        productId, filterId: previous?.filterId ?? id(), revision: (previous?.revision ?? 0) + 1,
        definition, deleted: change.action === "delete", createdAt: now(),
      };
      this.db.prepare("INSERT INTO records VALUES('productFilter',?,?)")
        .run(record.filterId + ":" + record.revision, JSON.stringify(record));
      return record;
    });
  }
  createMission(
    input: Pick<
      Mission,
      | "projectId"
      | "agentId"
      | "title"
      | "objective"
      | "currentState"
      | "desiredState"
      | "workflow"
      | "intent"
      | "inputs"
      | "inputFilter"
      | "development"
    > & { steps?: StepDefinition[] },
  ): Mission {
    return this.atomic(() => {
      const project = this.get<Project>("project", input.projectId);
      const agent = this.get<Agent>("agent", input.agentId);
      if (input.development && agent.harness !== "codex")
        throw new Error("開発 Mission には Codex が必要です。");
      const index = this.productIndex(this.get("product", project.productId));
      const selected = new Set<string>();
      for (const ref of input.inputs) {
        const key = refKey(ref);
        if (selected.has(key)) throw new Error("Inputs に同一 Revision が重複しています。");
        if (!index.has(key)) throw new Error("Input is not in this Product");
        this.asset(ref);
        selected.add(key);
      }
      if (input.inputFilter) {
        const { source, stale } = inspectInputFilter(this.all("productFilter"), project.productId, input.inputFilter);
        if (stale || !source) throw new TargetConflict("出力フィルタの定義版と入力対象を再確認してください。");
        const matches = matchesFilter(source.definition);
        for (const ref of input.inputFilter.refs) {
          const key = refKey(ref);
          if (!selected.delete(key)) throw new Error("Filter からの選択と Inputs が一致しません。");
          const { artifact } = index.get(key)!;
          const mission = this.get<Mission>("mission", artifact.missionId);
          if (!matches({ ref, artifact, mission, asset: this.asset(ref) }))
            throw new Error("Filter の対象外の Revision です。");
        }
      }
      const { steps, ...fields } = input;
      const m: Mission = {
        ...fields,
        flow: steps && defineWorkflow(steps, Boolean(input.development)),
        id: id(),
        origin: "human",
        status: "queued",
        artifactId: null,
        createdAt: now(),
        updatedAt: now(),
        version: 0,
        outcome: null,
      };
      const created = m.flow ? advance(this, m) : this.put("mission", m.id, m);
      if (!m.flow) this.addTask(m.id, m.objective, null);
      this.event("mission.created", m.title, m.id);
      return created;
    });
  }
  addTask(
    missionId: string,
    objective: string,
    dependsOn: string | null,
    step?: StepDefinition,
  ): Task {
    const t: Task = {
      id: id(),
      missionId,
      objective,
      status: "queued",
      dependsOn,
      ...(step && { stepId: step.id, actor: step.actor }),
      output: null,
      createdAt: now(),
    };
    return this.put("task", t.id, t);
  }
  setMission(
    m: Mission,
    status: MissionStatusLike,
    extra: Partial<Mission> = {},
  ): Mission {
    return this.put("mission", m.id, {
      ...m,
      ...extra,
      status,
      updatedAt: now(),
      version: (m.version ?? 0) + 1,
    });
  }
  // Call inside the same BEGIN IMMEDIATE as the transition and decision log.
  private checkTarget(
    mid: string,
    target: DecisionTarget,
    allowed: DecisionTarget["status"][],
  ) {
    const m = this.get<Mission>("mission", mid);
    const current = decisionTarget(m, {
      tasks: this.all("task"),
      executions: this.all("execution"),
    });
    if (
      !current ||
      !target ||
      !allowed.includes(current.status) ||
      !sameTarget(current, target)
    )
      throw new TargetConflict();
    if (current.output && this.asset(current.output).kind !== "report")
      throw new TargetConflict();
    return m;
  }
  setIntent(mid: string, intent: Intent, target: DecisionTarget) {
    return this.atomic(() => {
      const m = this.checkTarget(mid, target, ["queued"]);
      const result = this.setMission(m, m.status, { intent });
      this.event("mission.intent", JSON.stringify({ target, intent }), mid);
      return result;
    });
  }
  private runnable(t: Task, m: Mission) {
    if (m.flow) {
      const s = currentStep(m);
      if (!s || s.status !== "queued" || s.actor !== "Agent" || s.taskId !== t.id ||
          s.id !== t.stepId || !dependenciesMet(m.flow, s)) return false;
    }
    return (
      t.status === "queued" &&
      m.status === "queued" &&
      m.intent === "requested" &&
      (!t.dependsOn || this.get<Task>("task", t.dependsOn).status === "completed")
    );
  }
  queued(): Task | undefined {
    return this.all<Task>("task").find((t) => {
      if (t.status !== "queued") return false;
      return this.runnable(t, this.get<Mission>("mission", t.missionId));
    });
  }
  start(candidate: Task): Execution {
    return this.atomic(() => {
      const t = this.get<Task>("task", candidate.id);
      const m = this.get<Mission>("mission", t.missionId);
      if (candidate.missionId !== m.id || !this.runnable(t, m))
        throw new TargetConflict();

      this.put("task", t.id, { ...t, status: "running" });
      const e: Execution = {
        id: id(),
        taskId: t.id,
        missionId: m.id,
        status: "running",
        startedAt: now(),
        endedAt: null,
        error: null,
      };
      const step = currentStep(m);
      if (step) {
        step.status = "running";
        step.executionId = e.id;
      }
      this.setMission(m, "running");
      this.put("execution", e.id, e);
      this.event("execution.started", t.objective, m.id, e.id);
      return e;
    });
  }
  private running(e: Execution) {
    const execution = this.get<Execution>("execution", e.id);
    const m = this.get<Mission>("mission", execution.missionId);
    const t = this.get<Task>("task", execution.taskId);
    if (
      execution.status !== "running" ||
      m.status !== "running" ||
      t.status !== "running" ||
      e.missionId !== m.id ||
      e.taskId !== t.id ||
      t.missionId !== m.id
    )
      throw new TargetConflict();
    return { m, t };
  }
  reserveWorkspace(e: Execution, workspace: Workspace) {
    this.atomic(() => {
      const { m } = this.running(e);
      if (workspace.executionId !== e.id || workspace.missionId !== m.id ||
          !m.development || m.development.base !== workspace.base ||
          m.development.repository !== workspace.repository || workspace.result)
        throw new TargetConflict();
      this.db.prepare("INSERT INTO records VALUES('workspace',?,?)").run(e.id, JSON.stringify(workspace));
      this.event("workspace.reserved", JSON.stringify(workspace), m.id, e.id);
    });
  }
  success(e: Execution, report: string, commit?: string) {
    return this.atomic(() => {
      const { m, t } = this.running(e);
      const step = currentStep(m);
      if (step && (!report.trim() || step.executionId !== e.id ||
          (step.action === "verify" && (!/(?:^|\n)VERIFIED$/.test(report.trim()) || commit !== m.flow?.result?.commit))))
        throw new Error("工程の完了条件未達: " + conditionLabel(step) + "\n" + report.slice(-4000));
      const ref = this.addAsset(
        m.title + " — 成果案",
        "report",
        report,
        "report-" + m.id,
      );
      if (m.development) {
        if (!commit) throw new Error("Missing development commit");
        const w = this.get<Workspace>("workspace", e.id);
        if (w.result || w.missionId !== m.id) throw new TargetConflict();
        const result = { commit, output: ref };
        this.put("workspace", e.id, { ...w, result });
        this.event("workspace.committed", JSON.stringify(result), m.id, e.id);
      }
      this.put<Task>("task", t.id, { ...t, status: "completed", output: ref });
      this.put<Execution>("execution", e.id, {
        ...e,
        status: "completed",
        endedAt: now(),
      });
      if (step) {
        step.status = "completed";
        m.flow!.result = { taskId: t.id, executionId: e.id, output: ref, commit };
        advance(this, m);
      } else this.setMission(m, "review");
      this.event("execution.completed", step?.objective ?? "成果確認待ち", m.id, e.id);
      return ref;
    });
  }
  fail(
    e: Execution,
    message: string,
    status: "failed" | "cancelled" | "interrupted" = "failed",
  ) {
    return this.atomic(() => {
      const { m, t } = this.running(e);
      this.put<Execution>("execution", e.id, {
        ...e,
        status,
        endedAt: now(),
        error: message,
      });
      this.put<Task>("task", t.id, {
        ...t,
        status: status === "cancelled" ? "cancelled" : "failed",
      });
      const step = currentStep(m);
      if (step) {
        step.status = status;
        step.error = message;
      }
      this.setMission(m, "blocked", { outcome: message });
      this.event("execution." + status, message, m.id, e.id);
    });
  }
  recover() {
    for (const push of this.all<PushAttempt>("push"))
      if (push.status === "running")
        this.put<PushAttempt>("push", push.id, {
          ...push, status: "interrupted", endedAt: now(),
          error: "Push の成否が不明です。リモートを確認してください。",
        });
    for (const turn of this.all<ReviewTurn>("reviewTurn"))
      if (turn.status === "running")
        this.endReview(turn.id, { status: "interrupted", error: "前回の回答生成が途中で停止しました。" });
    for (const e of this.all<Execution>("execution").filter(
      (e) => e.status === "running",
    )) {
      const m = this.get<Mission>("mission", e.missionId);
      const step = currentStep(m);
      if (step?.executionId === e.id && step.status === "running" && step.actor !== "Agent") {
        if (step.action === "apply") continue; // Reconcile by updater operation, never replay.
        this.atomic(() => finishExternal(this, m, step, "interrupted", "プレビューが中断されました。"));
        continue;
      }
      this.fail(
        e,
        "前回の実行が途中で停止した可能性があります。外部操作の成否を確認してから再試行してください。",
        "interrupted",
      );
    }
    this.reconcileUpdates(true);
  }
  reconcileUpdates(restart = false, operationId?: string) {
    const rows = this.db.prepare("SELECT data FROM records WHERE kind='execution' AND json_extract(data,'$.status')='running' AND json_type(data,'$.target')='object'").all();
    for (const { data } of rows) {
      const execution: Execution = JSON.parse(String(data));
      if (operationId && execution.id !== operationId) continue;
      const m = this.get<Mission>("mission", execution.missionId);
      const step = currentStep(m);
      if (step?.action !== "apply" || step.status !== "running" || m.artifactId || m.flow?.operationId !== execution.id) continue;
      const runtime = this.releases?.();
      if (!runtime || runtime.historyError) continue;
      const item = runtime.updates.findLast(u => u.id === m.flow!.operationId);
      if (!item && !restart) continue;
      if (item?.phase === "succeeded") {
        try { checkApplied(m, runtime); }
        catch {
          this.atomic(() => finishExternal(this, m, step, "interrupted", "稼働版と反映記録が不一致です。"));
          continue;
        }
        this.atomic(() => finishExternal(this, m, step, "completed"));
      } else if (!item || ["failed", "cancelled", "interrupted", "recovered"].includes(item.phase)) {
        this.atomic(() => finishExternal(this, m, step, item?.phase === "failed" ? "failed" : "interrupted",
          item?.error ?? "反映の成否と稼働状況を確認してください。"));
      }
    }
  }
  workflowAction(mid: string, action: WorkflowAction) {
    return this.atomic(() => {
      const m = this.checkTarget(mid, action.target, action.action === "skip" ? ["review", "blocked"] : ["review"]);
      this.settledHistory(mid);
      return decide(this, m, action);
    });
  }
  previewResult(mid: string, executionId: string, result: { ready: NonNullable<Workflow["preview"]> } | { error: string } | { stopped: true }) {
    this.atomic(() => {
      const m = this.get<Mission>("mission", mid);
      const s = currentStep(m);
      if (s?.action !== "preview" || s.status !== "running" || s.executionId !== executionId)
        throw new TargetConflict();
      if ("error" in result) return finishExternal(this, m, s, "failed", result.error);
      if ("stopped" in result) return previewStopped(this, m, s);
      const preview = result.ready;
      m.flow!.preview = preview;
      this.setMission(m, "review");
      this.event("preview.ready", JSON.stringify(preview), mid, executionId);
    });
  }
  private settledHistory(mid: string) {
    const turns = this.all<ReviewTurn>("reviewTurn").filter((t) => t.missionId === mid);
    if (turns.some((t) => t.status === "running"))
      throw new TargetConflict("回答の完了を待つか、回答生成を中断してください。");
    return turns;
  }
  startReview(mid: string, target: DecisionTarget, question: string, previousTurnId: string | null) {
    return this.atomic(() => {
      const mission = this.checkTarget(mid, target, ["review"]);
      if (mission.flow && currentStep(mission)?.action !== "review") throw new TargetConflict();
      const history = this.settledHistory(mid).filter((t) => sameTarget(t.target, target));
      if ((history.at(-1)?.id ?? null) !== previousTurnId)
        throw new TargetConflict("対話履歴が更新されました。確認してから質問してください。");
      if (!question.trim()) throw new Error("質問を入力してください。");
      const agent = this.get<Agent>("agent", mission.agentId);
      const report = this.asset(target.output!);
      const task = this.get<Task>("task", target.taskId);
      const turn: ReviewTurn = {
        id: id(), missionId: mid, agentId: agent.id, target, question,
        startedAt: now(), endedAt: null, status: "running", answer: null, error: null,
      };
      this.put("reviewTurn", turn.id, turn);
      this.event("review.started", JSON.stringify({ turnId: turn.id, target, agentId: agent.id }), mid);
      return { turn, agent, mission, task, report, history };
    });
  }
  endReview(turnId: string, result:
    | { status: "completed"; answer: string }
    | { status: "failed" | "interrupted" | "cancelled"; error: string },
  ) {
    return this.atomic(() => {
      const turn = this.get<ReviewTurn>("reviewTurn", turnId);
      if (turn.status !== "running") throw new TargetConflict();
      this.put<ReviewTurn>("reviewTurn", turnId, { ...turn, ...result, endedAt: now() });
      this.event("review." + result.status, JSON.stringify({ turnId }), turn.missionId);
    });
  }
  recordInterrupt(mid: string, target: DecisionTarget) {
    return this.atomic(() => {
      this.checkTarget(mid, target, ["running"]);
      this.event(
        "mission.interrupt",
        JSON.stringify({ target }),
        mid,
        target.executionId,
      );
    });
  }
  retry(mid: string, target: DecisionTarget) {
    return this.atomic(() => {
      const m = this.checkTarget(mid, target, ["blocked"]);
      const t = this.get<Task>("task", target.taskId);
      const step = currentStep(m);
      if (step) {
        step.status = "queued";
        delete step.error;
      }
      this.put("task", t.id, { ...t, status: "queued" });
      this.setMission(m, "queued", { intent: "requested", outcome: null });
      this.event(
        "mission.retry",
        JSON.stringify({ target }),
        mid,
        target.executionId,
      );
    });
  }
  revise(mid: string, instruction: string, target: DecisionTarget) {
    return this.atomic(() => {
      const m = this.checkTarget(mid, target, ["review", "blocked"]);
      this.settledHistory(mid);
      if (!instruction.trim() || currentStep(m)?.status === "running") throw new TargetConflict();
      if (m.flow) {
        if (!m.flow.result) throw new TargetConflict();
        this.event("workflow.returned", JSON.stringify({ step: currentStep(m)?.id, result: m.flow.result,
          approval: m.flow.approval, operationId: m.flow.operationId, target, instruction }), mid, target.executionId);
        m.flow = { ...defineWorkflow(m.flow.steps, !!m.development), result: m.flow.result };
        advance(this, m, instruction);
      } else {
        if (target.status !== "review") throw new TargetConflict();
        this.addTask(mid, instruction, target.taskId);
        this.setMission(m, "queued", { intent: "requested" });
      }
      this.event(
        "mission.revision_requested",
        JSON.stringify({ target, instruction }),
        mid,
        target.executionId,
      );
    });
  }
  finalize(
    mid: string,
    outcome: "accepted" | "rejected" | "cancelled",
    feedback: string,
    target: DecisionTarget,
  ) {
    return this.atomic(() => {
      const m = this.checkTarget(
        mid,
        target,
        outcome === "cancelled" ? ["queued", "blocked", "review"] : ["review"],
      );
      const turns = this.settledHistory(mid);
      if (m.flow) {
        if (currentStep(m)?.status === "running") throw new TargetConflict();
        if (outcome !== "cancelled") checkCompletion(this, m);
        else {
          const step = currentStep(m);
          if (step) step.status = "cancelled";
        }
      }
      if (m.status === "queued") {
        const t = this.get<Task>("task", target.taskId);
        this.put("task", t.id, { ...t, status: "cancelled" });
      }
      this.event(
        "mission." + outcome,
        JSON.stringify({ target, feedback }),
        mid,
        target.executionId,
      );
      const logRef = this.addAsset(
        m.title + " — 活動ログ",
        "log",
        JSON.stringify(this.events(mid), null, 2),
        "log-" + mid,
      );
      const outputs = this.all<Task>("task")
        .filter((t) => t.missionId === mid && t.output)
        .map((t) => t.output!);
      const refs = [...outputs, logRef];
      if (turns.length)
        refs.push(this.addAsset(
          m.title + " — 成果確認の対話ログ", "log",
          JSON.stringify(turns, null, 2), "review-" + mid,
        ));
      if (outcome === "accepted" && feedback.trim()) {
        const memoryRef = this.addAsset(
          "学習メモ：" + m.title,
          "memory",
          feedback,
        );
        refs.push(memoryRef);
        const memory: Memory = {
          id: id(),
          agentId: m.agentId,
          projectId: m.projectId,
          ref: memoryRef,
          missionId: mid,
          createdAt: now(),
        };
        this.put("memory", memory.id, memory);
      }
      const a: Artifact = {
        id: id(),
        missionId: mid,
        refs,
        decisionTarget: target,
        createdAt: now(),
        outcome,
      };
      if (m.development && target.status === "review" && target.executionId) {
        const w = this.get<Workspace>("workspace", target.executionId);
        if (!w.result || w.missionId !== mid || w.executionId !== target.executionId ||
            w.result.output.assetId !== target.output?.assetId || w.result.output.revision !== target.output.revision)
          throw new TargetConflict();
        a.git = { executionId: w.executionId, ...w.result };
      }
      this.put("artifact", a.id, a);
      const p = this.get<Project>("project", m.projectId);
      const product = this.get<Product>("product", p.productId);
      this.put("product", product.id, {
        ...product,
        artifactIds: [...product.artifactIds, a.id],
      });
      this.setMission(m, outcome === "cancelled" ? "cancelled" : "completed", {
        artifactId: a.id,
        outcome,
      });
      return a;
    });
  }
  async save(dir: string) {
    mkdirSync(dir, { recursive: true });
    const dest = join(
      dir,
      "orchestrator-" +
        new Date().toISOString().replace(/[:.]/g, "-") +
        "-" +
        id().slice(0, 8) +
        ".sqlite",
    );
    const temp = dest + ".tmp";
    try {
      await backup(this.db, temp);
      renameSync(temp, dest);
      return dest;
    } catch (e) {
      rmSync(temp, { force: true });
      throw e;
    }
  }
  close() {
    this.db.close();
  }
}
type MissionStatusLike = Mission["status"];
