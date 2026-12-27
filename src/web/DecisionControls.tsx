import { useState } from "react";
import { RefreshCcw, Square } from "lucide-react";
import {
  decisionTarget,
  sameTarget,
  type Mission,
  type State,
} from "../domain/model.ts";

export function DecisionControls({
  mission,
  state,
  busy,
  action,
}: {
  mission: Mission;
  state: State;
  busy: boolean;
  action: (path: string, body: unknown) => Promise<unknown>;
}) {
  // The parent keys this component by mission and keeps it mounted on the log tab.
  // Polling may invalidate the form, but only the user can replace its target.
  const current = decisionTarget(mission, state);
  const [target, setTarget] = useState(current);
  const [feedback, setFeedback] = useState("");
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
  if (target.status === "review") {
    const report = state.assets.find(
      (a) =>
        a.kind === "report" &&
        a.assetId === target.output?.assetId &&
        a.revision === target.output.revision,
    );
    if (!report) return <p role="alert">確認対象の成果を参照できません。</p>;
    return (
      <div className="review-box">
        <h3>成果確認 · Rev.{report.revision}</h3>
        <pre className="asset-text">{report.content}</pre>
        <textarea
          value={feedback}
          disabled={busy}
          onChange={(e) => setFeedback(e.target.value)}
          placeholder="修正指示、またはAgentに引き継ぐ教訓"
        />
        <div className="actions">
          <button
            disabled={busy}
            className="btn primary"
            onClick={() => send("finalize", { outcome: "accepted", feedback })}
          >
            Rev.{report.revision} を採用
          </button>
          <button
            disabled={busy || !feedback.trim()}
            className="btn"
            onClick={() => send("revise", { instruction: feedback })}
          >
            差し戻し
          </button>
          <button
            disabled={busy}
            className="btn"
            onClick={() => send("finalize", { outcome: "rejected", feedback })}
          >
            不採用
          </button>
        </div>
      </div>
    );
  }
  return (
    <>
      <h3>Controls</h3>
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
