import { useState } from "react";
import { RefreshCcw, Square } from "lucide-react";
import { StepActions } from "./Workflow.tsx";
import { currentStep } from "../domain/workflow.ts";
import { ReviewDiscussion } from "./ReviewDiscussion.tsx";
import {
  decisionTarget,
  sameTarget,
  type Mission,
  type ReleaseStatus,
  type State,
} from "../domain/model.ts";

export function DecisionControls({
  mission,
  state,
  busy: unavailable,
  draining,
  action,
}: {
  mission: Mission;
  state: State & { runtime?: ReleaseStatus };
  busy: boolean;
  draining: boolean;
  action: (path: string, body: unknown) => Promise<unknown>;
}) {
  // The parent keys this component by mission and keeps it mounted on the log tab.
  // Polling may invalidate the form, but only the user can replace its target.
  const current = decisionTarget(mission, state);
  const [target, setTarget] = useState(current);
  const [feedback, setFeedback] = useState("");
  const busy = unavailable || (draining && mission.status !== "running");
  if (mission.artifactId) return null;
  if (!current)
    return <p role="alert">操作対象を特定できません。活動ログを確認してください。</p>;
  if (!target || !sameTarget(current, target))
    return (
      <div className="review-box" role="alert">
        <p>
          {target?.output && `確認中の Rev.${target.output.revision} は操作できません。`}
          状態が変わりました。対象を再確認してください。
          {feedback && "再確認すると入力内容はクリアされます。"}
        </p>
        {feedback && <textarea readOnly value={feedback} />}
        <button
          className="btn"
          disabled={busy}
          onClick={() => {
            setFeedback("");
            setTarget(current);
          }}
        >
          {current.output ? `Rev.${current.output.revision} を確認する` : "現在の状態を確認する"}
        </button>
      </div>
    );

  const send = (operation: string, body = {}) =>
    action("/missions/" + mission.id + "/" + operation, { ...body, target });
  const step = currentStep(mission);
  if (target.status === "review") {
    const report = state.assets.find(
      (a) =>
        a.kind === "report" &&
        a.assetId === target.output?.assetId &&
        a.revision === target.output.revision,
    );
    if (!report) return <p role="alert">確認対象の成果を参照できません。</p>;
    const turns = (state.reviewTurns ?? []).filter((t) => t.missionId === mission.id);
    const answering = turns.some((t) => t.status === "running");
    const agent = state.agents.find((a) => a.id === mission.agentId);
    return (
      <div className="review-box">
        <h3>成果確認 · Rev.{report.revision}</h3>
        <pre className="asset-text">{report.content}</pre>
        {agent && (!mission.flow || step?.action === "review") && (
          <ReviewDiscussion
            key={target.taskId + target.version}
            target={target}
            turns={turns}
            agent={agent}
            send={send}
            busy={busy}
            canInterrupt={!unavailable}
            workerBusy={state.executions.some((e) => e.status === "running" && !e.target) ||
              state.reviewTurns?.some((t) => t.status === "running")}
          />
        )}
        {step && <StepActions mission={mission} runtime={state.runtime!} disabled={busy || answering}
          feedback={feedback} send={send} />}
        <h3>{step ? "判断メモ・修正指示" : "Rev." + report.revision + " の採否・修正指示"}</h3>
        {answering && <small>回答の完了または中断後に判断できます。</small>}
        <textarea
          value={feedback}
          disabled={busy || step?.status === "running"}
          onChange={(e) => setFeedback(e.target.value)}
          placeholder={step ? "判断の理由、または差し戻す場合の修正指示" : "修正指示、またはAgentに引き継ぐ教訓"}
        />
        <div className="actions">
          {!step && <button
            disabled={busy || answering}
            className="btn primary"
            onClick={() => send("finalize", { outcome: "accepted", feedback })}
          >
            {mission.flow ? "採用して Mission を完了" : "Rev." + report.revision + " を採用"}
          </button>}
          <button
            disabled={busy || answering || step?.status === "running" || !feedback.trim()}
            className="btn"
            onClick={() => send("revise", { instruction: feedback })}
          >
            差し戻し
          </button>
          <button
            disabled={busy || answering || step?.status === "running"}
            className="btn"
            onClick={() => send("finalize", { outcome: step ? "cancelled" : "rejected", feedback })}
          >
            {step ? "Mission を取り消し" : "不採用"}
          </button>
        </div>
      </div>
    );
  }
  return (
    <>
      <h3>Controls</h3>
      {target.status === "blocked" && mission.flow?.result && <>
        <textarea value={feedback} placeholder="先頭工程への修正指示" onChange={e => setFeedback(e.target.value)} />
        <button className="btn" disabled={busy || !feedback.trim()}
          onClick={() => send("revise", { instruction: feedback })}>差し戻し</button>
      </>}
      {target.executionId && <small>Execution {target.executionId}</small>}
      <div className="actions">
        {target.status === "queued" && (
          <>
            <button
              disabled={busy}
              className="btn primary"
              onClick={() => send("intent", { intent: "requested" })}
            >
              実行対象にする
            </button>
            <button
              disabled={busy}
              className="btn"
              onClick={() => send("intent", { intent: "deferred" })}
            >
              やらなくてもいい
            </button>
            <button
              disabled={busy}
              className="btn"
              onClick={() => send("intent", { intent: "pending" })}
            >
              判断待ち
            </button>
          </>
        )}
        {target.status === "running" && (
          <button
            className="btn danger"
            disabled={busy}
            onClick={() => send("interrupt")}
          >
            <Square size={14} /> 中断
          </button>
        )}
        {target.status === "blocked" && step && !step.required &&
          <button className="btn" disabled={busy} onClick={() => {
            if (confirm("失敗または中断の影響を確認し、この任意工程を省略しますか？"))
              void send("workflow", { stepId: step.id, action: "skip", feedback });
          }}>この工程を省略</button>}
        {target.status === "blocked" && (
          <button
            className="btn"
            disabled={busy}
            onClick={() => {
              if (confirm("外部操作の成否を確認しましたか？ 再試行します。"))
                void send("retry");
            }}
          >
            <RefreshCcw size={15} /> 再試行
          </button>
        )}
        {target.status !== "running" && (
          <button
            className="btn"
            disabled={busy}
            onClick={() => send("finalize", { outcome: "cancelled" })}
          >
            取り消し
          </button>
        )}
      </div>
    </>
  );
}
