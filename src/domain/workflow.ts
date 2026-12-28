import type { AssetRef, DecisionTarget, Mission } from "./model.ts";

// Action selects a closed implementation and its minimum completion predicate.
// The instruction can add review criteria, never replace the predicate.
export const operations = {
  report: ["Agent", "reported", "空でない成果報告"],
  implement: ["Agent", "committed", "成果報告と固定コミット"],
  verify: ["Agent", "verified", "固定コミットを検証し末尾に VERIFIED"],
  review: ["Human", "confirmed", "成果を確認し明示的に承認"],
  preview: ["Human", "previewed", "固定版を起動・停止し動作を確認"],
  approve: ["Human", "approved", "反映元と反映先を明示的に承認"],
  apply: ["System", "applied", "Updater の成功記録と稼働版が一致"],
  accept: ["Human", "accepted", "稼働版が期待状態に達したと確認"],
  check: ["System", "present", "固定 Revision の報告本文が存在"],
} as const;

export type Operation = keyof typeof operations;
export interface StepDefinition {
  id: string;
  actor: "Agent" | "Human" | "System";
  action: Operation;
  objective: string;
  instruction: string;
  dependsOn: string[];
  required: boolean;
  condition: typeof operations[Operation][1];
  requireNote?: boolean;
}

export interface Step extends StepDefinition {
  status: "pending" | "queued" | "running" | "waiting" | "completed" | "skipped" |
    "failed" | "cancelled" | "interrupted";
  taskId?: string;
  executionId?: string;
  error?: string;
}
export interface Workflow {
  steps: Step[];
  result?: { taskId: string; executionId: string; output: AssetRef; commit?: string };
  preview?: { url: string; cwd: string; dataDir: string };
  previewed?: boolean;
  approval?: { id: string; target: DecisionTarget; commit: string; from: string; previousId: string | null };
  operationId?: string;
}

export interface WorkflowAction {
  target: DecisionTarget;
  stepId: string;
  action: "confirm" | "skip" | "run" | "approve" | "apply" | "start" | "stop" | "retry";
  feedback?: string;
  commit?: string;
  from?: string;
  previousId?: string | null;
}

function sequence(rows: [string, Operation, string, string, boolean?][]): StepDefinition[] {
  return rows.map(([id, action, objective, instruction, required = true], i) => ({
    id, action, objective, instruction, required, dependsOn: i ? [rows[i - 1]![0]] : [],
    actor: operations[action][0], condition: operations[action][1],
  }));
}

export const research = sequence([
  ["research", "report", "調査", "目的に沿って資料を調べ、出典を示す。"],
  ["analysis", "report", "分析", "調査結果を比較し、根拠と不確実性を整理する。"],
  ["report", "report", "報告", "調査と分析から結論と提案をまとめる。"],
  ["review", "review", "成果確認", "結論と根拠を確認し、必要なら質問する。"],
]);
export const software = sequence([
  ["implement", "implement", "実装", "期待状態に向けて変更し、変更点とテストを報告する。"],
  ["verify", "verify", "検証", "変更せず、固定版の差分とテスト結果を検証し、根拠と残るリスクを記す。"],
  ["review", "review", "成果レビュー・質疑応答", "実装と検証の報告、差分を確認する。"],
  ["preview", "preview", "プレビュー", "別ポートの確認用画面で動作を確認する。", false],
  ["approve", "approve", "反映承認", "起点、変更内容、稼働 SHA と反映先を照合する。"],
  ["apply", "apply", "Publish・反映", "ローカルの管理環境で検証・保存・切替を行う。"],
  ["accept", "accept", "受入確認", "稼働環境で目的と期待状態を満たすことを確認する。"],
]);

// Stable topological order. Only one step is dispatched at a time.
export function defineWorkflow(input: StepDefinition[], development: boolean): Workflow {
  const ids = new Set(input.map(s => s.id));
  if (!input.length || input.length > 32 || ids.size !== input.length)
    throw new Error("工程数または ID の重複を確認してください。");
  for (const s of input) {
    const op = operations[s.action];
    if ((s.requireNote !== undefined && (typeof s.requireNote !== "boolean" || s.actor !== "Human")) ||
        !op || s.actor !== op[0] || s.condition !== op[1] || !s.objective.trim() || !s.instruction.trim() ||
        !/^[a-zA-Z][\w-]{0,63}$/.test(s.id) || typeof s.required !== "boolean" ||
        new Set(s.dependsOn).size !== s.dependsOn.length || s.dependsOn.some(d => !ids.has(d)))
      throw new Error("工程の主体、処理、条件または依存先が不正です: " + s.id);
  }
  const steps: Step[] = [];
  const done = new Set<string>();
  while (steps.length < input.length) {
    const next = input.find(s => !done.has(s.id) && s.dependsOn.every(d => done.has(d)));
    if (!next) throw new Error("工程の依存関係が循環しています。");
    done.add(next.id);
    const { id, action, objective, instruction, required, dependsOn, actor, condition } = next;
    steps.push({ id, action, objective, instruction, required, dependsOn, actor, condition, ...(next.requireNote && { requireNote: true }), status: "pending" });
  }
  if (development) {
    // Keep the approval chain mandatory even for API-defined workflows.
    if (steps.length !== software.length || steps.some((s, i) =>
      s.action !== software[i]!.action || (!s.required && s.action !== "preview") ||
      (i > 0 && !s.dependsOn.includes(steps[i - 1]!.id))))
      throw new Error("開発工程には実装から受入確認までの依存関係が必要です。");
  } else if (steps[0]!.action !== "report" || !steps[0]!.required ||
      steps.some(s => !["report", "check", "review"].includes(s.action))) {
    throw new Error("通常工程は必須の報告から始め、report / check / review を指定してください。");
  }
  return { steps };
}

export function conditionLabel(s: StepDefinition) {
  return operations[s.action][2] + (s.requireNote ? "・判断メモ必須" : "");
}

export function currentStep(m: Mission) {
  return m.flow?.steps.find(s => s.status !== "completed" && !(s.status === "skipped" && !s.required));
}

export function dependenciesMet(flow: Workflow, step: Step) {
  return step.dependsOn.every(id => flow.steps.some(s => s.id === id &&
    (s.status === "completed" || (!s.required && s.status === "skipped"))));
}
