import { currentStep } from "../domain/workflow.ts";
import { useState } from "react";
import type { Delivery, Mission, ReleaseStatus, State, UpdateEvent, Workspace } from "../domain/model.ts";

const date = (value: string) => new Date(value).toLocaleString("ja-JP");
const phases: Record<string, string> = {
  requested: "承認待ち", approved: "事前検証", draining: "停止処理中", stopped: "保存・停止済み",
  verified: "起動確認", succeeded: "成功", failed: "失敗", interrupted: "中断", cancelled: "取消",
  "recovery-required": "要復旧", "recovery-approved": "復旧承認", recovered: "復旧済み", halted: "停止",
};

function Diff({ workspace }: { workspace: Workspace }) {
  const [diff, setDiff] = useState("");
  async function load() {
    try {
      const response = await fetch("/api/workspaces/" + workspace.executionId + "/diff");
      const result = await response.json();
      if (!response.ok || result.commit !== workspace.result?.commit)
        throw new Error(result.error ?? "対象が一致しません。");
      setDiff(result.files ? result.files + "\n\n" + result.patch : "差分なし");
    } catch (error) { setDiff(String(error)); }
  }
  return <details onToggle={e => { if (e.currentTarget.open && !diff) void load(); }}>
    <summary>変更ファイルと差分を確認</summary>
    <pre className="asset-text">{diff || "読み込み中…"}</pre>
  </details>;
}

export function Workspaces({ mission, state }: { mission: Mission; state: State }) {
  if (!mission.development) return null;
  return <div className="release">
    <h3>Workspace</h3>
    <small>起点 {mission.development.base}</small>
    {state.workspaces.filter(w => w.missionId === mission.id).map(w =>
      <div key={w.executionId} className="release-row">
        <b>{w.result ? "Rev." + w.result.output.revision : state.executions.find(e => e.id === w.executionId)?.status}</b>
        <small>{w.branch} · {w.cwd}</small>
        {w.parent !== w.base && <small>{w.parent === w.result?.commit ? "検証元" : "差し戻し元"} {w.parent}</small>}
        {w.result && <><code>{w.result.commit}</code><Diff workspace={w} /></>}
      </div>)}
  </div>;
}

function status(runtime: ReleaseStatus, d: Delivery) {
  if (runtime.current?.commit === d.commit && (runtime.current.artifactId === d.artifactId ||
      ("operationId" in runtime.current && runtime.current.executionId === d.executionId &&
        runtime.current.missionId === d.missionId))) return "適用済み · 稼働中";
  if (runtime.historyError) return "履歴不明";
  const last = runtime.updates.findLast(u => u.artifactId === d.artifactId && u.commit === d.commit);
  if (!last) return "反映待ち";
  if (last.phase === "succeeded") return "適用済み · 過去";
  if (["failed", "recovered", "halted"].includes(last.phase)) return "更新失敗";
  if (last.phase === "cancelled") return "反映待ち";
  return phases[last.phase] ?? last.phase;
}

function History({ events, state }: { events: UpdateEvent[]; state: State }) {
  const groups = new Map<string, UpdateEvent[]>();
  for (const item of events) {
    if (!groups.has(item.id)) groups.set(item.id, []);
    groups.get(item.id)!.push(item);
  }
  return <section className="panel">
    <h2>更新履歴</h2>
    {!groups.size && <p>記録はありません。</p>}
    {[...groups.values()].reverse().map(items => {
      const last = items.at(-1)!;
      return <details className="release-row" key={last.id}>
        <summary>{date(last.at)} · {last.action === "rollback" ? "ロールバック" : "更新"} · {phases[last.phase] ?? last.phase} · {state.missions.find(m => m.id === last.missionId)?.title ?? "対象不明"}</summary>
        <small>Mission {last.missionId ?? "不明"} · Artifact {last.artifactId ?? "不明"} {last.revision && " · Rev." + last.revision}</small>
        <code>{last.from ?? "不明"} → {last.commit ?? "不明"}</code>
        {items.map((item, i) => <small key={i}>{date(item.at)} · {phases[item.phase] ?? item.phase} {item.error}</small>)}
      </details>;
    })}
  </section>;
}

export function Releases({ state, busy, action, open, diagnose }: {
  state: State & { runtime: ReleaseStatus };
  busy: boolean;
  action: (path: string, body: unknown) => Promise<unknown>;
  open: (m: Mission) => void;
  diagnose: (id: string) => void;
}) {
  const { runtime } = state;
  const { current, remote, commit } = runtime;
  const updating = ["requested", "approved", "draining", "stopped", "verified"]
    .includes(runtime.updates.at(-1)?.phase ?? "");
  const candidates = state.artifacts.flatMap(a => {
    const target = a.decisionTarget;
    const w = state.workspaces.find(x => x.executionId === target?.executionId && x.missionId === a.missionId);
    const m = state.missions.find(x => x.artifactId === a.id && x.id === a.missionId);
    if (!m || a.outcome !== "accepted" || !target?.output || !w?.result ||
        a.git?.commit !== w.result.commit || a.git.executionId !== w.executionId ||
        w.result.output.assetId !== target.output.assetId || w.result.output.revision !== target.output.revision) return [];
    const d: Delivery = { artifactId: a.id, missionId: m.id, executionId: w.executionId,
      output: target.output, commit: w.result.commit };
    return [{ d, m, w }];
  });
  return <div className="release">
    <div className="page-title"><div><h1>Releases</h1><p>採用された成果を選び、Push と稼働版の更新を個別に承認します。</p></div></div>
    <section className="panel">
      <h2>現在の稼働版</h2>
      <code>{commit ?? "管理外 · コミット未確認"}</code>
      {current ? <>
        <b>{state.missions.find(m => m.id === current.missionId)?.title}</b>
        <small>Mission {current.missionId} · {!("approvalId" in current) ? "Artifact " + current.artifactId : "反映承認 " + current.approvalId} · Rev.{current.output.revision}</small>
      </> : <small>適用元 Mission は不明です。</small>}
      {updating && <p role="status">更新処理中です。切替時には接続が一時的に切れます。</p>}
      {!runtime.managed && <p>Web 反映には対応版 Updater と開発設定が必要です。</p>}
      {runtime.historyError && <p role="alert">{runtime.historyError}</p>}
    </section>
    {state.missions.filter(m => m.flow && m.development && !m.artifactId).map(m =>
      <section className="panel" key={m.id}>
        <h2>開発 Workflow · {currentStep(m)?.objective ?? "最終確定待ち"}</h2>
        <button className="link" onClick={() => open(m)}>{m.title} の工程と判断対象を確認 →</button>
        <code>{m.flow?.result?.commit}</code>
        {m.flow?.operationId && <small>操作 {m.flow.operationId}</small>}
      </section>)}
    <section className="panel">
      <h2>採用済みの開発成果</h2>
      {!candidates.length && <p>固定コミットを持つ採用済み成果がありません。</p>}
      {candidates.reverse().map(({ d, m, w }) => {
        const pushes = state.pushes.filter(p => p.artifactId === d.artifactId);
        const label = m.title + " · Rev." + d.output.revision + "\nArtifact " + d.artifactId + "\n" + d.commit;
        const push = (main: boolean) => {
          const branch = main ? "main" : w.branch;
          if (main && prompt("main に直接 Push します。承認する場合は main と入力してください。") !== "main") return;
          if (confirm(label + "\norigin " + remote + "\n→ " + branch +
              "\n過去の試行結果を確認し、この送信を承認しますか？"))
            void action("/git/push", { ...d, remote, branch, approval: main ? "push-main" : "push",
              previousId: pushes.at(-1)?.id ?? null });
        };
        const pushing = state.pushes.some(p => p.status === "running");
        return <div key={d.artifactId} className="release-row">
          <div className="panel-title"><button className="link" onClick={() => open(m)}>{m.title} · Rev.{d.output.revision}</button>
            <span className="tag">{status(runtime, d)}</span></div>
          <small>Artifact {d.artifactId}</small>
          <code>{d.commit}</code>
          <small>起点 {w.base}</small>
          {commit && w.base !== commit && <p>稼働版と起点が異なります。反映すると稼働版固有の変更が失われる可能性があります。</p>}
          <Diff workspace={w} />
          <small>origin · {remote ?? "未設定または非対応"} → {w.branch}</small>
          <div className="actions">
            <button className="btn" disabled={busy || !remote || pushing} onClick={() => push(false)}>開発 Branch に Push</button>
            <button className="btn danger" disabled={busy || !remote || pushing} onClick={() => push(true)}>main に Push…</button>
            <button className="btn primary" disabled={busy || updating || !runtime.managed || commit === d.commit}
              onClick={() => {
                if (confirm(label + "\n現在 " + commit + "\n差分と起点を確認し、このコミットへの切替を承認しますか？ 検証後、保存・再起動します。"))
                  void action("/updates/apply", { ...d, approval: "apply", from: commit,
                    previousId: runtime.updates.at(-1)?.id ?? null });
              }}>稼働環境に反映…</button>
          </div>
          {pushes.map(p => <small key={p.id}>{date(p.startedAt)} · Push {p.status} · {p.remote} → {p.branch} · {p.commit} {p.error}
            {["failed", "interrupted"].includes(p.status) &&
              <button className="link" onClick={() => diagnose(p.id)}>Git・認証を診断 →</button>}
          </small>)}
        </div>;
      })}
    </section>
    <History events={runtime.updates} state={state} />
  </div>;
}
