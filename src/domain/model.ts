export type Intent = "requested" | "pending" | "deferred";
export type MissionStatus =
  | "queued"
  | "running"
  | "review"
  | "blocked"
  | "completed"
  | "cancelled";
export type HarnessKind = "demo" | "codex";
export interface Project {
  id: string;
  name: string;
  description: string;
  productId: string;
  createdAt: string;
}
export interface Agent {
  id: string;
  name: string;
  profile: string;
  harness: HarnessKind;
  createdAt: string;
}
export interface AssetRef {
  assetId: string;
  revision: number;
}
export interface Mission {
  id: string;
  projectId: string;
  agentId: string;
  title: string;
  objective: string;
  currentState: string;
  desiredState: string;
  workflow: string;
  flow?: import("./workflow.ts").Workflow;
  intent: Intent;
  development?: { base: string; repository: string };
  status: MissionStatus;
  origin: "human" | "agent";
  inputs: AssetRef[];
  inputFilter?: import("./filters.ts").InputFilter;
  artifactId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Pre-versioned missions start at zero on read. */
  version?: number;
  outcome: string | null;
}
export interface Task {
  stepId?: string;
  actor?: "Agent" | "System" | "Human";
  id: string;
  missionId: string;
  objective: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  dependsOn: string | null;
  output: AssetRef | null;
  createdAt: string;
}
export interface Execution {
  target?: DecisionTarget;
  commit?: string;
  release?: { from: string; previousId: string | null };
  note?: string;
  id: string;
  taskId: string;
  missionId: string;
  status: "running" | "completed" | "failed" | "interrupted" | "cancelled";
  startedAt: string;
  endedAt: string | null;
  error: string | null;
}
export interface Asset {
  assetId: string;
  revision: number;
  name: string;
  kind: "report" | "log" | "memory";
  content: string;
  createdAt: string;
}
export interface Artifact {
  id: string;
  missionId: string;
  refs: AssetRef[];
  createdAt: string;
  outcome: string;
  /** Absent on historical artifacts. Never infer acceptance from refs. */
  decisionTarget?: DecisionTarget;
  git?: { executionId: string; output: AssetRef; commit: string };
}
export interface DecisionTarget {
  status: "queued" | "running" | "blocked" | "review";
  version: number;
  taskId: string;
  executionId: string | null;
  output: AssetRef | null;
}
/** One question and its answer attempt. A revision's thread is ordered by insertion. */
export interface ReviewTurn {
  id: string;
  missionId: string;
  agentId: string;
  target: DecisionTarget;
  question: string;
  startedAt: string;
  endedAt: string | null;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  answer: string | null;
  error: string | null;
}
export interface Product {
  id: string;
  projectId: string;
  name: string;
  artifactIds: string[];
}
export interface Activity {
  id: number;
  missionId: string | null;
  executionId: string | null;
  type: string;
  message: string;
  at: string;
}
export interface Memory {
  id: string;
  agentId: string;
  projectId: string;
  ref: AssetRef;
  missionId: string;
  createdAt: string;
}
export interface State {
  projects: Project[];
  agents: Agent[];
  missions: Mission[];
  tasks: Task[];
  executions: Execution[];
  reviewTurns: ReviewTurn[];
  products: Product[];
  productFilters: import("./filters.ts").FilterRevision[];
  artifacts: Artifact[];
  assets: Asset[];
  memories: Memory[];
  events: Activity[];
  workspaces: Workspace[];
  pushes: PushAttempt[];
}
export const now = () => new Date().toISOString();

// Bootstrap appends tasks and attempts in creation order, including in v1 DBs.
// A retry reuses the task. Only its current attempt can be acted upon.
export function decisionTarget(
  m: Mission,
  state: Pick<State, "tasks" | "executions">,
): DecisionTarget | null {
  const result = m.status === "review" && m.flow?.result;
  const t = state.tasks.findLast((t) => t.missionId === m.id && (!result || t.id === result.taskId));
  if (!t || m.artifactId) return null;
  const base = { taskId: t.id, version: m.version ?? 0 };
  if (m.status === "queued" && t.status === "queued")
    return { ...base, status: m.status, executionId: null, output: null };
  const e = state.executions.findLast((e) => e.missionId === m.id && (!result || e.id === result.executionId));
  if (result && (t.output?.assetId !== result.output.assetId || t.output.revision !== result.output.revision)) return null;
  if (!e || e.taskId !== t.id) return null;
  if (
    (m.status === "review" &&
      t.status === "completed" &&
      t.output &&
      e.status === "completed") ||
    (m.status === "running" &&
      t.status === "running" &&
      e.status === "running") ||
    (m.status === "blocked" &&
      (t.status === "failed" || t.status === "cancelled") &&
      ["failed", "cancelled", "interrupted"].includes(e.status))
  )
    return { ...base, status: m.status, executionId: e.id, output: t.output };
  return null;
}

export function sameTarget(a: DecisionTarget, b: DecisionTarget): boolean {
  return (
    a.status === b.status &&
    a.version === b.version &&
    a.taskId === b.taskId &&
    a.executionId === b.executionId &&
    (a.output === b.output ||
      (a.output != null &&
        b.output != null &&
        a.output.assetId === b.output.assetId &&
        a.output.revision === b.output.revision))
  );
}

// The execution ID identifies a single attempt, including abandoned checkouts.
export interface Workspace {
  executionId: string;
  missionId: string;
  repository: string;
  cwd: string;
  branch: string;
  base: string;
  parent: string;
  result?: { commit: string; output: AssetRef };
}

export interface Delivery {
  artifactId: string;
  missionId: string;
  executionId: string;
  output: AssetRef;
  commit: string;
}

export interface PushAttempt extends Delivery {
  id: string;
  remote: string;
  branch: string;
  startedAt: string;
  endedAt?: string;
  status: "running" | "succeeded" | "failed" | "interrupted";
  error?: string;
}

export interface ApplyRequest extends Delivery {
  from: string;
  approval: "apply";
  previousId: string | null;
}

export interface WorkflowDelivery extends Omit<Delivery, "artifactId"> {
  approvalId: string;
  operationId: string;
  artifactId?: never;
}
export type UpdateRequest = ApplyRequest | (WorkflowDelivery & Pick<ApplyRequest, "from" | "previousId" | "approval">);

export interface UpdateEvent {
  at: string;
  id: string;
  phase: string;
  action?: string;
  from?: string;
  commit?: string;
  missionId?: string;
  artifactId?: string;
  revision?: number;
  error?: string;
}

export interface ReleaseStatus {
  commit?: string;
  current?: Delivery | WorkflowDelivery;
  workflowApply?: boolean;
  updates: UpdateEvent[];
  managed: boolean;
  historyError?: string;
  remote?: string;
}
