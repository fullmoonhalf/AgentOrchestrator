import { conditionLabel, currentStep, operations, research, software, type Operation, type StepDefinition, type WorkflowAction } from "../domain/workflow.ts";
import type { Mission, ReleaseStatus } from "../domain/model.ts";

const labels = {
  pending: "未着手", waiting: "判断待ち", running: "実行中", completed: "完了",
  queued: "実行待ち", failed: "失敗", interrupted: "中断", cancelled: "取消", skipped: "省略",
};

export function WorkflowEditor({ development, steps, change }: {
  development: boolean; steps?: StepDefinition[]; change: (value?: StepDefinition[]) => void;
}) {
  const patch = (i: number, changes: Partial<StepDefinition>) =>
    change(steps!.map((s, n) => n === i ? { ...s, ...changes } : s));
  return <>
    <label>Workflow
      <select value={steps ? "structured" : "legacy"} onChange={e =>
        change(e.target.value === "legacy" ? undefined : development ? software : research)}>
        <option value="legacy">従来の単一 Task と成果確認</option>
        <option value="structured">{development ? "ソフトウェア開発・反映・受入" : "調査・分析・報告・成果確認（編集可）"}</option>
      </select>
    </label>
    {steps && <div className="workflow">
      {steps.map((s, i) => <details key={s.id}>
        <summary>{i + 1} · {s.objective} / {s.actor} · {s.required ? "必須" : "任意"}</summary>
        <label>目的<input value={s.objective} required maxLength={160}
          onChange={e => patch(i, { objective: e.target.value })} /></label>
        <label>実行内容・確認基準<textarea rows={2} value={s.instruction} required maxLength={8000}
          onChange={e => patch(i, { instruction: e.target.value })} /></label>
        {!development && i > 0 && <label>処理
          <select value={s.action} onChange={e => {
            const action = e.target.value as Operation;
            patch(i, { action, requireNote: undefined, actor: operations[action][0], condition: operations[action][1] });
          }}>
            <option value="report">Agent · 報告</option>
            <option value="review">Human · 確認と質疑</option>
            <option value="check">System · 報告の存在確認</option>
          </select></label>}
        <small>完了条件 · {conditionLabel(s)}</small>
        {s.actor === "Human" && <label className="checkbox-row">
          <input type="checkbox" checked={!!s.requireNote} onChange={e => patch(i, { requireNote: e.target.checked })} />
          確認・承認には判断メモを必須にする
        </label>}
        {(!development && i > 0 || s.action === "preview") && <label className="checkbox-row">
          <input type="checkbox" checked={s.required} onChange={e => patch(i, { required: e.target.checked })} />必須
        </label>}
        {!development && i > 0 && <>
          <small>依存先（複数選択可）</small>
          {steps.slice(0, i).map(d => <label key={d.id} className="checkbox-row">
            <input type="checkbox" checked={s.dependsOn.includes(d.id)}
              onChange={e => patch(i, { dependsOn: e.target.checked ? [...s.dependsOn, d.id] :
                s.dependsOn.filter(id => id !== d.id) })} />{d.objective}
          </label>)}
          <button type="button" className="link" onClick={() => change(steps.filter(d => d !== s)
            .map(d => ({ ...d, dependsOn: d.dependsOn.filter(id => id !== s.id) })))}>工程を削除</button>
        </>}
      </details>)}
      {!development && steps.length < 32 && <button type="button" className="btn"
        onClick={() => change([...steps, { ...research[0]!, id: "step-" + crypto.randomUUID(),
          objective: "追加報告", instruction: "", dependsOn: [steps.at(-1)!.id] }])}>＋ 工程を追加</button>}
      <small>依存関係に従い、同時に開始できる工程は上から順に実行します。最後に人間が Mission を確定します。</small>
    </div>}
  </>;
}

export function WorkflowProgress({ mission }: { mission: Mission }) {
  const flow = mission.flow;
  if (!flow) return null;
  const active = !mission.artifactId && currentStep(mission);
  return <section className="workflow">
    <h3>Workflow · {flow.steps.filter(s => s.status === "completed" || s.status === "skipped").length} / {flow.steps.length}</h3>
    {flow.steps.map((s, i) => <details key={s.id} className={s.status} open={s === active}>
      <summary>{i + 1} · {s.objective} <b>{labels[s.status]}</b></summary>
      <small>{s.actor} · {s.required ? "必須" : "任意"} · 依存先 {s.dependsOn.map(id =>
        flow.steps.find(d => d.id === id)?.objective).join("、") || "なし"}</small>
      <p>{s.instruction}</p>
      <small>完了条件 · {conditionLabel(s)}</small>
      {s.executionId && <small>Execution {s.executionId}</small>}
      {s.error && <p role="alert">{s.error}</p>}
    </details>)}
    {!mission.artifactId && <p>{active ? "現在の工程 · " + active.objective : "全工程の確認済み · Mission を確定してください"}
      {mission.status === "queued" && mission.intent !== "requested" && "（実行対象への変更が必要です）"}</p>}
  </section>;
}

export function StepActions({ mission, runtime, disabled, feedback, send }: {
  mission: Mission; runtime: ReleaseStatus; disabled: boolean; feedback: string;
  send: (path: string, body: object) => Promise<unknown>;
}) {
  const step = currentStep(mission)!;
  const flow = mission.flow!;
  const commit = flow.result?.commit;
  const from = runtime.commit;
  const previousId = runtime.updates.at(-1)?.id ?? null;
  const act = (action: WorkflowAction["action"], extra = {}) =>
    void send("workflow", { stepId: step.id, action, feedback, commit, ...extra });
  const failed = ["failed", "interrupted"].includes(step.status);
  const missingNote = step.requireNote && !feedback.trim();
  const applying = step.action === "apply";
  const approval = flow.approval;
  const changed = applying && (from !== approval?.from || previousId !== approval?.previousId);
  return <div className="workflow">
    <b>{step.objective} · {conditionLabel(step)}</b>
    {commit && <code>{commit}</code>}
    {step.action === "preview" && <p>固定版の Web 画面と専用データで確認します。読み取り専用です。</p>}
    {flow.preview && <a target="_blank" rel="noreferrer" href={flow.preview.url}>プレビューを開く ↗</a>}
    {(applying || step.action === "approve" || step.action === "accept") && <>
      <small>現在の稼働版 · {from ?? "管理外"}</small>
      {!runtime.workflowApply && <p>対応版 Updater が必要です。</p>}
      {flow.operationId && <small>Releases · 操作 {flow.operationId}</small>}
      {step.status !== "running" && changed && <p>稼働版または更新履歴が変わりました。再承認が必要です。</p>}
      {step.action === "accept" && <p>期待状態と照合してください。問題があれば Updater 端末で切り戻しを確認し、修正を指示してください。</p>}
    </>}
    <div className="actions">
      {step.status === "running" ? flow.preview
        ? <button className="btn" disabled={disabled} onClick={() => act("stop")}>プレビューを停止</button>
        : <span role="status">{applying ? "更新処理中 · Releases で履歴を確認" : "プレビューの起動・停止処理中"}</span>
        : <>
          {failed || changed ? <button className="btn" disabled={disabled} onClick={() => {
            if (confirm("操作の成否と履歴を確認しましたか？")) act("retry");
          }}>{applying ? "反映承認へ戻る" : "再試行の準備"}</button> : <>
            {step.action === "preview" && <button className="btn" disabled={disabled} onClick={() => act("start")}>プレビューを起動</button>}
            {(step.action === "review" || step.action === "accept" || (step.action === "preview" && flow.previewed)) &&
              <button className="btn primary" disabled={disabled || missingNote} onClick={() => act("confirm")}>
                {step.action === "accept" ? "稼働版の受入を確認" : "確認して次へ"}</button>}
            {(step.actor === "Agent" || step.action === "check") &&
              <button className="btn primary" disabled={disabled} onClick={() => act("run")}>この工程を実行</button>}
            {(step.action === "approve" || applying) && <button className="btn primary"
              disabled={disabled || missingNote || !runtime.workflowApply || !runtime.managed || !from || from === commit}
              onClick={() => {
                if (confirm("起点 " + mission.development?.base + "\n稼働中 " + from + "\n反映先 " + commit +
                    (applying ? "\n検証、保存、再起動を実行しますか？" : "\n差分を確認し、この切替を承認しますか？")))
                  act(applying ? "apply" : "approve", { from, previousId });
              }}>{applying ? "稼働環境に反映…" : "固定版の反映を承認…"}</button>}
          </>}
          {!step.required && <button className="btn" disabled={disabled} onClick={() => {
            if (confirm(step.objective + " を省略しますか？")) act("skip");
          }}>この工程を省略</button>}
        </>}
    </div>
  </div>;
}
