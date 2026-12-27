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
  intent: Intent;
  status: MissionStatus;
  origin: "human" | "agent";
  inputs: AssetRef[];
  artifactId: string | null;
  createdAt: string;
  updatedAt: string;
  outcome: string | null;
}
export interface Task {
  id: string;
  missionId: string;
  objective: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  dependsOn: string | null;
  output: AssetRef | null;
  createdAt: string;
}
export interface Execution {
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
  products: Product[];
  artifacts: Artifact[];
  assets: Asset[];
  memories: Memory[];
  events: Activity[];
}
export const now = () => new Date().toISOString();
