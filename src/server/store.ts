import { DatabaseSync, backup } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  now,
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
} from "../domain/model.ts";

const id = () => randomUUID();
export class Store {
  readonly db: DatabaseSync;
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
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
      products: this.all("product"),
      artifacts: this.all("artifact"),
      assets: this.all("asset"),
      memories: this.all("memory"),
      events: this.events(),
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
  productRefs(projectId: string): AssetRef[] {
    const p = this.get<Project>("project", projectId);
    return this.get<Product>("product", p.productId).artifactIds.flatMap(
      (a) => this.get<Artifact>("artifact", a).refs,
    );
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
    >,
  ): Mission {
    return this.atomic(() => {
      this.get<Project>("project", input.projectId);
      this.get<Agent>("agent", input.agentId);
      const allowed = new Set(
        this.productRefs(input.projectId).map(
          (r) => r.assetId + ":" + r.revision,
        ),
      );
      for (const r of input.inputs) {
        if (!allowed.has(r.assetId + ":" + r.revision))
          throw new Error("Input is not in this Product");
        this.asset(r);
      }
      const m: Mission = {
        ...input,
        id: id(),
        origin: "human",
        status: "queued",
        artifactId: null,
        createdAt: now(),
        updatedAt: now(),
        outcome: null,
      };
      this.put("mission", m.id, m);
      this.addTask(m.id, m.objective, null);
      this.event("mission.created", m.title, m.id);
      return m;
    });
  }
  addTask(
    missionId: string,
    objective: string,
    dependsOn: string | null,
  ): Task {
    const t: Task = {
      id: id(),
      missionId,
      objective,
      status: "queued",
      dependsOn,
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
    });
  }
  setIntent(mid: string, intent: Intent) {
    return this.atomic(() => {
      const m = this.get<Mission>("mission", mid);
      if (m.status !== "queued")
        throw new Error("Only queued missions can change scheduling intent");
      const result = this.setMission(m, m.status, { intent });
      this.event("mission.intent", intent, mid);
      return result;
    });
  }
  queued(): Task | undefined {
    return this.all<Task>("task").find((t) => {
      if (t.status !== "queued") return false;
      const m = this.get<Mission>("mission", t.missionId);
      return (
        m.status === "queued" &&
        m.intent === "requested" &&
        (!t.dependsOn ||
          this.get<Task>("task", t.dependsOn).status === "completed")
      );
    });
  }
  start(t: Task): Execution {
    return this.atomic(() => {
      const m = this.get<Mission>("mission", t.missionId);
      this.setMission(m, "running");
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
      this.put("execution", e.id, e);
      this.event("execution.started", t.objective, m.id, e.id);
      return e;
    });
  }
  success(e: Execution, report: string) {
    return this.atomic(() => {
      const m = this.get<Mission>("mission", e.missionId);
      const t = this.get<Task>("task", e.taskId);
      const ref = this.addAsset(
        m.title + " — 成果案",
        "report",
        report,
        "report-" + m.id,
      );
      this.put<Task>("task", t.id, { ...t, status: "completed", output: ref });
      this.put<Execution>("execution", e.id, {
        ...e,
        status: "completed",
        endedAt: now(),
      });
      this.setMission(m, "review");
      this.event("execution.completed", "成果確認待ち", m.id, e.id);
      return ref;
    });
  }
  fail(
    e: Execution,
    message: string,
    status: "failed" | "cancelled" | "interrupted" = "failed",
  ) {
    return this.atomic(() => {
      const t = this.get<Task>("task", e.taskId);
      const m = this.get<Mission>("mission", e.missionId);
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
      this.setMission(m, "blocked", { outcome: message });
      this.event("execution." + status, message, m.id, e.id);
    });
  }
  recover() {
    for (const e of this.all<Execution>("execution").filter(
      (e) => e.status === "running",
    ))
      this.fail(
        e,
        "前回の実行が途中で停止した可能性があります。外部操作の成否を確認してから再試行してください。",
        "interrupted",
      );
  }
  retry(mid: string) {
    return this.atomic(() => {
      const m = this.get<Mission>("mission", mid);
      if (m.status !== "blocked") throw new Error("Mission is not blocked");
      const t = this.all<Task>("task")
        .filter((t) => t.missionId === mid)
        .at(-1);
      if (!t) throw new Error("Task not found");
      this.put("task", t.id, { ...t, status: "queued" });
      this.setMission(m, "queued", { intent: "requested", outcome: null });
      this.event("mission.retry", "明示的な再試行", mid);
    });
  }
  revise(mid: string, instruction: string) {
    return this.atomic(() => {
      const m = this.get<Mission>("mission", mid);
      if (m.status !== "review")
        throw new Error("Mission is not waiting for review");
      const t = this.all<Task>("task")
        .filter((t) => t.missionId === mid)
        .at(-1);
      if (!t) throw new Error("Task not found");
      this.addTask(mid, instruction, t.id);
      this.setMission(m, "queued", { intent: "requested" });
      this.event("mission.revision_requested", instruction, mid);
    });
  }
  finalize(
    mid: string,
    outcome: "accepted" | "rejected" | "cancelled",
    feedback: string,
  ) {
    return this.atomic(() => {
      const m = this.get<Mission>("mission", mid);
      if (m.artifactId) throw new Error("Artifact is already final");
      if (outcome !== "cancelled" && m.status !== "review")
        throw new Error("Mission is not waiting for review");
      if (m.status === "running")
        throw new Error("Stop running execution first");
      if (outcome === "cancelled")
        for (const t of this.all<Task>("task").filter(
          (t) => t.missionId === mid && t.status === "queued",
        ))
          this.put("task", t.id, { ...t, status: "cancelled" });
      this.event("mission." + outcome, feedback || outcome, mid);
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
        createdAt: now(),
        outcome,
      };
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
