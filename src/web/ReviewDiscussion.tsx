import { useEffect, useRef, useState } from "react";
import { MessageCircle, Send, Square } from "lucide-react";
import {
  sameTarget, type Agent, type DecisionTarget, type ReviewTurn,
} from "../domain/model.ts";

const status = {
  running: "回答生成中…",
  completed: "回答完了",
  failed: "生成失敗",
  cancelled: "中断済み",
  interrupted: "中断（再起動）",
};

function Thread({ turns, name }: { turns: ReviewTurn[]; name: string }) {
  const log = useRef<HTMLDivElement>(null);
  const last = turns.at(-1);
  useEffect(() => {
    const el = log.current;
    const current = el?.lastElementChild;
    if (el && current) el.scrollTop = current.getBoundingClientRect().top -
      el.getBoundingClientRect().top + el.scrollTop;
  }, [last?.id, last?.status]);
  if (!last) return null;
  return (
    <div className="review-thread" role="log" aria-label="質疑応答" ref={log} tabIndex={0}>
      {turns.map((t) => (
        <article key={t.id}>
          <p className="review-question">{t.question}</p>
          <small>{name} · {status[t.status]} · {new Date(t.endedAt ?? t.startedAt).toLocaleString("ja-JP")}</small>
          {t.answer && <p>{t.answer}</p>}
          {t.error && <p className="review-error">{t.error}</p>}
        </article>
      ))}
    </div>
  );
}

export function ReviewDiscussion({
  target, turns, agent, send, busy, canInterrupt, workerBusy,
}: {
  target: DecisionTarget;
  turns: ReviewTurn[];
  agent: Agent;
  send: (operation: string, body: object) => Promise<unknown>;
  busy: boolean;
  canInterrupt: boolean;
  workerBusy: boolean;
}) {
  const [question, setQuestion] = useState("");
  const current = turns.filter((t) => sameTarget(t.target, target));
  const last = current.at(-1);
  const earlier = new Map<string, ReviewTurn[]>();
  for (const turn of turns) {
    if (sameTarget(turn.target, target)) continue;
    const key = turn.target.taskId;
    if (!earlier.has(key)) earlier.set(key, []);
    earlier.get(key)!.push(turn);
  }
  const ask = async () => {
    const result = await send("questions", { question, previousTurnId: last?.id ?? null });
    if (result) setQuestion("");
  };
  return (
    <section className="review-discussion">
      <h3><MessageCircle size={16} /> {agent.name} に質問 · Rev.{target.output?.revision}</h3>
      <small>
        {agent.harness === "demo" ? "デモ応答（モデル分析なし）" : "読み取り専用（再検証なし）"}
        。質問で成果は変わりません。確定時に対話ログを保存します。
      </small>
      {Array.from(earlier, ([taskId, history]) => (
        <details key={taskId}>
          <summary>過去の対話 · Rev.{history[0]!.target.output?.revision}（{history.length}件）</summary>
          <Thread turns={history} name={agent.name} />
        </details>
      ))}
      <Thread turns={current} name={agent.name} />
      {last?.status === "running" ? (
        <button className="btn danger" disabled={!canInterrupt}
          onClick={() => send("questions/interrupt", { turnId: last.id })}>
          <Square size={14} /> 回答生成を中断
        </button>
      ) : (
        <>
          <textarea
            aria-label="担当Agentへの質問"
            placeholder="例：テストで確認できた範囲と、未確認の点を教えてください。"
            value={question} maxLength={8000} disabled={busy}
            onChange={(e) => setQuestion(e.target.value)}
          />
          <div className="actions">
            <button className="btn" disabled={busy || workerBusy || !question.trim()} onClick={ask}>
              <Send size={14} /> 質問を送信
            </button>
            {last?.error && (
              <button className="link" disabled={busy || !!question}
                onClick={() => setQuestion(last.question)}>前の質問を再入力</button>
            )}
            {workerBusy && <small>別の処理が完了すると送信できます。</small>}
          </div>
        </>
      )}
    </section>
  );
}
