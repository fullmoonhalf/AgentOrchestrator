import React, { useEffect, useState } from "react";
import { variables, type Configuration, type Report, type Setting, type Settings } from "../domain/environment.ts";

const labels = {
  timeoutMs: "Codex 制限時間（ms）", autosaveMs: "定期セーブ間隔（ms）",
  enabled: "Codex CLI", workspace: "Workspace / 開発用 Git ルート", write: "開発 Mission での書き込み",
};
const status = { ok: "正常", warning: "警告", error: "異常", unknown: "未確認", na: "対象外" };
const date = (at: string) => new Date(at).toLocaleString("ja-JP");
const display = (value?: string | number | boolean) =>
  typeof value === "boolean" ? value ? "有効" : "無効" : value ?? "未指定";
type View = Configuration & { report: Report | null };
export type Related = { kind: "Push" | "Execution"; id: string };

export function Results({ report, related }: { report: Report; related?: Related }) {
  const important = related?.kind === "Push" ? /^Git/ : /Codex|Workspace|Git|SQLite|ディスク|データ/;
  const rows = [...report.results];
  if (related) rows.sort((a, b) => Number(important.test(b.name)) - Number(important.test(a.name)));
  return <>
    <small>{date(report.at)} · {report.worker} · 127.0.0.1:{report.port}</small>
    <small>{report.workspace} · {report.dataDir} · {report.commit ?? "通常起動"}</small>
    {rows.map(row => <div className="check-row" key={row.name}>
      <span className={"check-status " + row.status}>{status[row.status]}</span>
      <b>{row.name}</b>
      <div>{row.detail}{row.remedy && <small>{row.remedy}</small>}</div>
    </div>)}
  </>;
}

export function Environment({ req, disabled, related, refresh }: {
  req: (path: string, body?: unknown) => Promise<any>;
  disabled: boolean;
  related?: Related;
  refresh: () => Promise<void>;
}) {
  const [view, setView] = useState<View>();
  const [changes, setChanges] = useState<Partial<Settings>>({});
  const [reset, setReset] = useState<Setting[]>([]);
  const [pending, setPending] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const busy = disabled || !!pending;
  function replace(data: View) {
    setView(data);
    setChanges({});
    setReset([]);
  }
  useEffect(() => {
    let live = true;
    req("/settings").then(data => { if (live) replace(data); })
      .catch(() => { if (live) setError("環境設定を取得できません。再読み込みしてください。"); });
    return () => { live = false; };
  }, [req]);
  async function submit(action: "save" | "check" | "reload") {
    if (busy || !view) return;
    if (action === "save" && (changes.write || changes.enabled || changes.workspace || reset.length) &&
        !confirm("次回起動時の権限・作業場所と待機中の Task を確認しましたか？ 開発リポジトリの変更は既存成果の利用に影響します。")) return;
    setPending(action);
    setMessage("");
    setError("");
    try {
      if (action === "check") {
        const report = await req("/environment/check", {});
        setView({ ...view, report });
      } else if (action === "reload") replace(await req("/settings"));
      else {
        replace(await req("/settings", { session: view.session, revision: view.revision, changes, reset }));
        setMessage("保存しました。各項目の反映状態を確認してください。");
        await refresh();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "処理結果を確認できません。再読み込みしてください。");
    } finally { setPending(""); }
  }
  if (!view) return <p role="status">{error || "設定を読み込んでいます…"}</p>;
  const settings = <section className="panel">
    <h2>環境設定</h2>
    <p>環境変数 → 保存値 → 既定値 の順に優先します。環境変数の指定中は編集できません。</p>
    <small>HTTP · 127.0.0.1:{view.port}（ORCH_PORT・再起動）</small>
    <small>保存先 · {view.dataDir}（ORCH_DATA_DIR・停止後に手動移管）</small>
    {view.legacyUpdater && <p role="alert">旧 Updater 接続中。開発用 Git の切り替え前に Updater を移行してください。</p>}
    <form onSubmit={e => { e.preventDefault(); void submit("save"); }}>
      {(Object.keys(labels) as Setting[]).map(key => {
        const overridden = view.overrides.includes(key);
        const source = overridden ? "環境変数" : key in view.saved ? "保存値" : "既定値";
        const value = changes[key] ?? view.next[key];
        const resetting = reset.includes(key);
        const waiting = view.effective[key] !== view.next[key];
        const timing = key === "timeoutMs" ? "次の Task・回答から" : key === "autosaveMs" ? "即時" : "再起動時";
        const locked = busy || overridden || resetting;
        return <div className="config-row" key={key}>
          <div>
            <label htmlFor={key}>{labels[key]}</label>
            <small>{variables[key]} · {timing}</small>
            <small>有効値 {display(view.effective[key])} ／ 保存値 {display(view.saved[key])}</small>
            <small className={waiting ? "waiting" : ""}>{waiting ? "再起動待ち → " + display(view.next[key]) : "適用済み"} · {source}</small>
          </div>
          <div>
            {typeof value === "boolean" ?
              <select id={key} disabled={locked} value={String(value)}
                onChange={e => setChanges({ ...changes, [key]: e.target.value === "true" })}>
                <option value="false">無効</option><option value="true">有効</option>
              </select> :
              <input id={key} disabled={locked} required type={key === "workspace" ? "text" : "number"}
                min={1000} max={2147483647} step={1} value={Number.isNaN(value) ? "" : value}
                onChange={e => setChanges({ ...changes, [key]: key === "workspace" ? e.target.value : e.target.valueAsNumber })} />}
            {key in view.saved && <button type="button" className="link" disabled={busy} onClick={() => {
              const draft = { ...changes };
              delete draft[key];
              setChanges(draft);
              setReset(resetting ? reset.filter(k => k !== key) : [...reset, key]);
            }}>{resetting ? "保存値の解除を取り消す" : "保存値を解除"}</button>}
          </div>
        </div>;
      })}
      <div className="actions">
        <button className="btn primary" disabled={busy || (!reset.length && !Object.keys(changes).length)}>設定を保存</button>
        <button type="button" className="btn" disabled={busy} onClick={() => void submit("reload")}>編集を破棄して再読込</button>
      </div>
      {message && <p role="status">{message}</p>}
    </form>
    <details className="release-row"><summary>設定変更履歴 · 直近 20 件</summary>
      {view.history.map(item => <div key={item.revision}>
        <b>#{item.revision} · {date(item.at)}</b>
        {item.changed.map(k => <small key={k}>{labels[k]} → {display(item.saved[k])}</small>)}
      </div>)}
      {!view.history.length && <small>変更履歴はありません。</small>}
    </details>
  </section>;
  const checks = <section className="panel">
    <div className="panel-title"><h2>Environment Check</h2>
      <button className="btn primary" disabled={busy} onClick={() => void submit("check")}>
        {pending === "check" ? "診断中…" : "診断を実行"}
      </button>
    </div>
    {related && <p>{related.kind} · {related.id} の関連項目を先頭に表示します。失敗当時と現在の環境は異なる場合があります。</p>}
    <p>現在の有効値で CLI、GitHub への読み取り接続、ローカルの一時書き込みを確認します。Push やモデル実行は行いません。</p>
    {view.report ? <><b>前回の診断</b><Results report={view.report} related={related} /></> : <small>まだ診断していません。</small>}
  </section>;
  return <div className="environment release">
    {error && <p className="notice" role="alert">{error}</p>}
    {related ? checks : settings}
    {related ? settings : checks}
  </div>;
}
