import React, { useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  ArrowRight,
  BookOpen,
  Box,
  CheckCircle2,
  ChevronRight,
  Clock,
  Code2,
  Database,
  Folder,
  GitBranch,
  Inbox,
  LayoutDashboard,
  Network,
  Plus,
  Power,
  RefreshCcw,
  Save,
  Settings,
  Square,
  Target,
  Users,
  Wallet,
  X,
} from "lucide-react";
import type { State, Mission, AssetRef, Intent } from "../domain/model.ts";
import "./style.css";

type Runtime = {
  lastSave: string | null;
  codexEnabled: boolean;
  codexWrite: boolean;
  workspace: string;
  worker: string;
  version: string;
};
type Snapshot = State & { runtime: Runtime; draining: boolean };
const empty: Snapshot = {
  projects: [],
  agents: [],
  missions: [],
  tasks: [],
  executions: [],
  products: [],
  artifacts: [],
  assets: [],
  memories: [],
  events: [],
  runtime: {
    lastSave: null,
    codexEnabled: false,
    codexWrite: false,
    workspace: "",
    worker: "local",
    version: "0.1.0",
  },
  draining: false,
};
const labels: Record<string, string> = {
  queued: "未着手",
  running: "実行中",
  review: "成果確認待ち",
  blocked: "中断・要確認",
  completed: "終了",
  cancelled: "取り消し",
  requested: "やってほしい",
  pending: "判断待ち",
  deferred: "やらなくてもいい",
  accepted: "採用",
  rejected: "不採用",
};
const date = (v: string | null) =>
  v ? new Date(v).toLocaleString("ja-JP") : "—";
async function req(path: string, body?: unknown) {
  const res = await fetch(
    "/api" + path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || "通信エラー");
  return json;
}
const tabs = [
  ["Overview", LayoutDashboard],
  ["Missions", Target],
  ["Projects", Folder],
  ["Agents", Users],
  ["Products", Box],
  ["Inbox", Inbox],
  ["Settings", Settings],
] as const;
type Tab = (typeof tabs)[number][0];
function Pill({ label }: { label: string }) {
  return <span className={"pill " + label}>{labels[label] || label}</span>;
}
function App() {
  const [s, setS] = useState<Snapshot>(empty),
    [tab, setTab] = useState<Tab>("Overview"),
    [selected, setSelected] = useState<string | null>(null),
    [modal, setModal] = useState<"mission" | "agent" | "project" | null>(null),
    [notice, setNotice] = useState(""),
    [connected, setConnected] = useState(false),
    [busy, setBusy] = useState(false),
    [feedback, setFeedback] = useState(""),
    [mLogs, setMLogs] = useState<State["events"]>([]),
    [asset, setAsset] = useState<AssetRef | null>(null),
    [detailTab, setDetailTab] = useState<"summary" | "logs">("summary"),
    [intentFilter, setIntentFilter] = useState<string>("all");
  const load = async () => {
    try {
      setS(await req("/state"));
      setConnected(true);
    } catch {
      setConnected(false);
    }
  };
  useEffect(() => {
    void load();
    const t = setInterval(load, 1200);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    setFeedback("");
    setDetailTab("summary");
    setMLogs([]);
  }, [selected]);
  useEffect(() => {
    if (!selected) return;
    let live = true;
    const fetchLogs = () =>
      req("/missions/" + selected + "/events")
        .then((x) => {
          if (live) setMLogs(x);
        })
        .catch(() => {});
    void fetchLogs();
    const t = setInterval(fetchLogs, 1200);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [selected]);
  const action = async (path: string, body: unknown = {}) => {
    if (busy) return;
    setBusy(true);
    setNotice("");
    try {
      const v = await req(path, body);
      await load();
      setNotice("操作を受け付けました。");
      return v;
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  const mission = s.missions.find((m) => m.id === selected),
    project = (id: string) => s.projects.find((p) => p.id === id),
    agent = (id: string) => s.agents.find((a) => a.id === id),
    findAsset = (r: AssetRef) =>
      s.assets.find(
        (a) => a.assetId === r.assetId && a.revision === r.revision,
      );
  const count = (status: string) =>
    s.missions.filter((m) => m.status === status).length;
  const inbox = s.missions.filter(
    (m) =>
      m.status === "review" ||
      m.status === "blocked" ||
      (m.status === "queued" && m.intent === "pending"),
  );
  function open(m: Mission) {
    setSelected(m.id);
    setTab("Missions");
  }
  function missionList(items: Mission[]) {
    return items.length ? (
      <div className="mission-list">
        {items.map((m) => (
          <button
            className={"mission-row " + (selected === m.id ? "chosen" : "")}
            key={m.id}
            onClick={() => open(m)}
          >
            <div className="mission-icon">
              <Target size={18} />
            </div>
            <div className="mission-text">
              <strong>{m.title}</strong>
              <small>
                {project(m.projectId)?.name} · {agent(m.agentId)?.name}
              </small>
            </div>
            <Pill label={m.status} />
            <ChevronRight size={16} className="muted" />
          </button>
        ))}
      </div>
    ) : (
      <div className="empty">
        <Target size={29} />
        <p>Mission はまだありません</p>
        <button className="btn" onClick={() => setModal("mission")}>
          <Plus size={16} /> Missionを作成
        </button>
      </div>
    );
  }
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <Network size={23} />
          </div>
          <div>
            <b>ORCHESTRA</b>
            <small>Agent Orchestrator</small>
          </div>
        </div>
        <div className="nav-label">WORKSPACE</div>
        <nav>
          {tabs.map(([name, Icon]) => (
            <button
              key={name}
              className={tab === name ? "active" : ""}
              onClick={() => {
                setTab(name);
                setSelected(null);
              }}
            >
              <Icon size={18} />
              {name}
              {name === "Inbox" && inbox.length > 0 && (
                <span className="nav-count">{inbox.length}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="sidebar-footer">
          <span className={"dot " + (connected ? "online" : "")} />
          <div>
            <b>
              {connected
                ? s.draining
                  ? "Draining"
                  : "Local worker"
                : "Offline"}
            </b>
            <small>v{s.runtime.version} · Bootstrap</small>
          </div>
        </div>
      </aside>
      <main>
        <header>
          <div className="breadcrumb">
            Workspace <ChevronRight size={14} /> <span>{tab}</span>
          </div>
          <div className="header-right">
            <span className="connection">
              <span className={"dot " + (connected ? "online" : "")} />
              {connected ? "Connected" : "Disconnected"}
            </span>
            <button
              className="btn primary"
              disabled={busy || !connected || s.draining}
              onClick={() => setModal("mission")}
            >
              <Plus size={17} /> New Mission
            </button>
          </div>
        </header>
        <div className="content">
          {notice && (
            <div className="notice">
              <span>{notice}</span>
              <button onClick={() => setNotice("")} aria-label="閉じる">
                <X size={16} />
              </button>
            </div>
          )}
          {tab === "Overview" && (
            <>
              <div className="page-title">
                <div>
                  <h1>Overview</h1>
                  <p>活動と成果の現在地。</p>
                </div>
                <span className="tag">LOCAL • BOOTSTRAP</span>
              </div>
              <div className="stats">
                {[
                  [Activity, "実行中", count("running"), "running"],
                  [
                    Clock,
                    "実行待ち",
                    s.missions.filter(
                      (m) => m.status === "queued" && m.intent === "requested",
                    ).length,
                    "queued",
                  ],
                  [Inbox, "確認・判断", inbox.length, "review"],
                  [CheckCircle2, "終了", count("completed"), "completed"],
                ].map(([Icon, label, n, style]) => {
                  const C = Icon as typeof Activity;
                  return (
                    <div key={String(label)} className="stat">
                      <div className={"stat-icon " + style}>
                        <C size={19} />
                      </div>
                      <span>{String(label)}</span>
                      <strong>{String(n).padStart(2, "0")}</strong>
                    </div>
                  );
                })}
              </div>
              <div className="overview-grid">
                <section className="panel">
                  <div className="panel-title">
                    <h2>Recent missions</h2>
                    <button className="link" onClick={() => setTab("Missions")}>
                      すべて <ArrowRight size={14} />
                    </button>
                  </div>
                  {missionList([...s.missions].reverse().slice(0, 6))}
                </section>
                <section className="panel">
                  <div className="panel-title">
                    <h2>Agents</h2>
                    <button className="link" onClick={() => setTab("Agents")}>
                      管理 <ArrowRight size={14} />
                    </button>
                  </div>
                  {s.agents.map((a) => (
                    <div className="agent-row" key={a.id}>
                      <div className="avatar">{a.name.slice(0, 1)}</div>
                      <div>
                        <b>{a.name}</b>
                        <small>
                          {a.harness === "demo"
                            ? "Demo harness"
                            : "Codex harness"}{" "}
                          ·{" "}
                          {s.memories.filter((m) => m.agentId === a.id).length}
                          件の経験
                        </small>
                      </div>
                      <span
                        className={
                          "dot " +
                          (s.missions.some(
                            (m) => m.agentId === a.id && m.status === "running",
                          )
                            ? "online"
                            : "")
                        }
                      />
                    </div>
                  ))}
                  <div className="panel-foot">
                    <Database size={15} /> 最終保存 {date(s.runtime.lastSave)}
                  </div>
                </section>
                <section className="panel wide">
                  <div className="panel-title">
                    <h2>Activity stream</h2>
                    <span className="tag">LIVE</span>
                  </div>
                  {s.events.slice(0, 6).map((e) => (
                    <div className="event-row" key={e.id}>
                      <span className="event-dot" />
                      <div>
                        <b>{e.type}</b>
                        <small>{e.message.slice(0, 120)}</small>
                      </div>
                      <time>{date(e.at)}</time>
                    </div>
                  ))}
                  {!s.events.length && (
                    <p className="muted">活動はここに記録されます。</p>
                  )}
                </section>
              </div>
            </>
          )}
          {tab === "Missions" && (
            <>
              <div className="page-title">
                <div>
                  <h1>Missions</h1>
                  <p>目的を定義し、活動を確認する。</p>
                </div>
                <select
                  value={intentFilter}
                  onChange={(e) => setIntentFilter(e.target.value)}
                >
                  <option value="all">すべて</option>
                  <option value="requested">やってほしい</option>
                  <option value="pending">判断待ち</option>
                  <option value="deferred">やらなくてもいい</option>
                </select>
              </div>
              <div className={"split " + (!mission ? "single" : "")}>
                <section className="panel">
                  {missionList(
                    [...s.missions]
                      .reverse()
                      .filter(
                        (m) =>
                          intentFilter === "all" || m.intent === intentFilter,
                      ),
                  )}
                </section>
                {mission && (
                  <section className="panel detail">
                    <div className="panel-title">
                      <span className="eyebrow">
                        {project(mission.projectId)?.name}
                      </span>
                      <button
                        className="icon-btn"
                        onClick={() => setSelected(null)}
                      >
                        <X size={18} />
                      </button>
                    </div>
                    <h2>{mission.title}</h2>
                    <div className="flex">
                      <Pill label={mission.status} />
                      <Pill label={mission.intent} />
                      {mission.outcome && <Pill label={mission.outcome} />}
                    </div>
                    <div className="detail-tabs">
                      <button
                        className={detailTab === "summary" ? "active" : ""}
                        onClick={() => setDetailTab("summary")}
                      >
                        概要
                      </button>
                      <button
                        className={detailTab === "logs" ? "active" : ""}
                        onClick={() => setDetailTab("logs")}
                      >
                        活動ログ
                      </button>
                    </div>
                    {detailTab === "summary" ? (
                      <>
                        <div className="field-view">
                          <label>Objective</label>
                          <p>{mission.objective}</p>
                        </div>
                        <div className="field-view">
                          <label>Current → Desired</label>
                          <p>
                            {mission.currentState || "未指定"} →{" "}
                            {mission.desiredState || mission.objective}
                          </p>
                        </div>
                        <div className="field-view">
                          <label>Workflow requirements</label>
                          <p>{mission.workflow || "未指定"}</p>
                        </div>
                        <h3>Task graph</h3>
                        <div className="task-stack">
                          {s.tasks
                            .filter((t) => t.missionId === mission.id)
                            .map((t, i) => (
                              <React.Fragment key={t.id}>
                                {i > 0 && <div className="connector" />}
                                <div className={"task " + t.status}>
                                  <span className="task-dot" />
                                  <div>
                                    <b>{t.objective}</b>
                                    <small>
                                      {labels[t.status] || t.status}
                                    </small>
                                  </div>
                                  {t.output && (
                                    <button
                                      className="link"
                                      onClick={() => setAsset(t.output)}
                                    >
                                      成果案 <ArrowRight size={14} />
                                    </button>
                                  )}
                                </div>
                              </React.Fragment>
                            ))}
                        </div>
                        <h3>Controls</h3>
                        <div className="actions">
                          {mission.status === "queued" && (
                            <>
                              <button
                                disabled={busy}
                                className="btn primary"
                                onClick={() =>
                                  action(
                                    "/missions/" + mission.id + "/intent",
                                    { intent: "requested" },
                                  )
                                }
                              >
                                実行対象にする
                              </button>
                              <button
                                disabled={busy}
                                className="btn"
                                onClick={() =>
                                  action(
                                    "/missions/" + mission.id + "/intent",
                                    { intent: "deferred" },
                                  )
                                }
                              >
                                やらなくてもいい
                              </button>
                              <button
                                disabled={busy}
                                className="btn"
                                onClick={() =>
                                  action(
                                    "/missions/" + mission.id + "/intent",
                                    { intent: "pending" },
                                  )
                                }
                              >
                                判断待ち
                              </button>
                            </>
                          )}
                          {mission.status === "running" && (
                            <button
                              className="btn danger"
                              disabled={busy}
                              onClick={() =>
                                action("/missions/" + mission.id + "/interrupt")
                              }
                            >
                              <Square size={14} />
                              中断
                            </button>
                          )}
                          {mission.status === "blocked" && (
                            <button
                              className="btn"
                              disabled={busy}
                              onClick={() => {
                                if (
                                  confirm(
                                    "外部操作の成否を確認しましたか？ 再試行します。",
                                  )
                                )
                                  void action(
                                    "/missions/" + mission.id + "/retry",
                                  );
                              }}
                            >
                              <RefreshCcw size={15} />
                              再試行
                            </button>
                          )}
                          {["queued", "blocked"].includes(mission.status) && (
                            <button
                              className="btn"
                              disabled={busy}
                              onClick={() =>
                                action(
                                  "/missions/" + mission.id + "/finalize",
                                  { outcome: "cancelled" },
                                )
                              }
                            >
                              取り消し
                            </button>
                          )}
                        </div>
                        {mission.status === "review" && (
                          <div className="review-box">
                            <h3>成果確認</h3>
                            <p>
                              結果を確認し、必要なら修正指示や次回に引き継ぐ教訓を入力してください。
                            </p>
                            <textarea
                              value={feedback}
                              onChange={(e) => setFeedback(e.target.value)}
                              placeholder="修正指示、またはAgentに引き継ぐ教訓"
                            />
                            <div className="actions">
                              <button
                                disabled={busy}
                                className="btn primary"
                                onClick={() =>
                                  action(
                                    "/missions/" + mission.id + "/finalize",
                                    { outcome: "accepted", feedback },
                                  )
                                }
                              >
                                採用
                              </button>
                              <button
                                disabled={busy || !feedback.trim()}
                                className="btn"
                                onClick={() =>
                                  action(
                                    "/missions/" + mission.id + "/revise",
                                    { instruction: feedback },
                                  )
                                }
                              >
                                差し戻し
                              </button>
                              <button
                                disabled={busy}
                                className="btn"
                                onClick={() =>
                                  action(
                                    "/missions/" + mission.id + "/finalize",
                                    { outcome: "rejected", feedback },
                                  )
                                }
                              >
                                不採用
                              </button>
                            </div>
                          </div>
                        )}
                        {mission.artifactId && (
                          <>
                            <h3>Artifact</h3>
                            {s.artifacts
                              .find((a) => a.id === mission.artifactId)
                              ?.refs.map((r) => (
                                <button
                                  className="asset-row"
                                  key={r.assetId + ":" + r.revision}
                                  onClick={() => setAsset(r)}
                                >
                                  <BookOpen size={17} />
                                  <span>
                                    {findAsset(r)?.name || r.assetId}
                                    <small>Revision {r.revision}</small>
                                  </span>
                                  <ChevronRight size={15} />
                                </button>
                              ))}
                          </>
                        )}
                      </>
                    ) : (
                      <div className="logs">
                        {mLogs.map((e) => (
                          <div key={e.id}>
                            <small>
                              {date(e.at)} · {e.type}
                            </small>
                            <pre>{e.message}</pre>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                )}
              </div>
            </>
          )}
          {tab === "Projects" && (
            <>
              <div className="page-title">
                <div>
                  <h1>Projects</h1>
                  <p>継続的な活動の文脈。</p>
                </div>
                <button className="btn" onClick={() => setModal("project")}>
                  <Plus size={16} /> Project
                </button>
              </div>
              <div className="cards">
                {s.projects.map((p) => (
                  <section className="panel record-card" key={p.id}>
                    <div className="stat-icon">
                      <Folder size={21} />
                    </div>
                    <h2>{p.name}</h2>
                    <p>{p.description || "説明なし"}</p>
                    <small>
                      {s.missions.filter((m) => m.projectId === p.id).length}{" "}
                      Missions ·{" "}
                      {s.products.find((x) => x.id === p.productId)?.artifactIds
                        .length || 0}{" "}
                      Artifacts
                    </small>
                  </section>
                ))}
              </div>
            </>
          )}
          {tab === "Agents" && (
            <>
              <div className="page-title">
                <div>
                  <h1>Agents</h1>
                  <p>経験と専門性を蓄積する活動主体。</p>
                </div>
                <button className="btn" onClick={() => setModal("agent")}>
                  <Plus size={16} /> Agent
                </button>
              </div>
              <div className="cards">
                {s.agents.map((a) => (
                  <section className="panel record-card" key={a.id}>
                    <div className="avatar big">{a.name.slice(0, 1)}</div>
                    <h2>{a.name}</h2>
                    <span className="tag">{a.harness.toUpperCase()}</span>
                    <p>{a.profile}</p>
                    <h3>Memory</h3>
                    {s.memories
                      .filter((m) => m.agentId === a.id)
                      .map((m) => (
                        <button
                          className="asset-row"
                          key={m.id}
                          onClick={() => setAsset(m.ref)}
                        >
                          <BookOpen size={16} />
                          <span>{findAsset(m.ref)?.name}</span>
                          <ChevronRight size={14} />
                        </button>
                      ))}
                    {!s.memories.some((m) => m.agentId === a.id) && (
                      <small>成果確認時に教訓を入力すると蓄積されます。</small>
                    )}
                  </section>
                ))}
              </div>
            </>
          )}
          {tab === "Products" && (
            <>
              <div className="page-title">
                <div>
                  <h1>Products</h1>
                  <p>Artifactと固定Revisionを参照する。</p>
                </div>
              </div>
              {s.products.map((p) => (
                <section key={p.id} className="panel">
                  <div className="panel-title">
                    <h2>{p.name}</h2>
                    <span className="tag">
                      {p.artifactIds.length} Artifacts
                    </span>
                  </div>
                  {p.artifactIds.length === 0 && (
                    <p className="muted">
                      Missionの成果確認後にArtifactが登録されます。
                    </p>
                  )}
                  {p.artifactIds.map((id) => {
                    const a = s.artifacts.find((a) => a.id === id);
                    if (!a) return null;
                    return (
                      <div className="product-artifact" key={id}>
                        <div className="flex">
                          <b>
                            {
                              s.missions.find((m) => m.id === a.missionId)
                                ?.title
                            }
                          </b>
                          <Pill label={a.outcome} />
                        </div>
                        {a.refs.map((r) => (
                          <button
                            className="asset-row"
                            key={r.assetId + ":" + r.revision}
                            onClick={() => setAsset(r)}
                          >
                            <BookOpen size={16} />
                            <span>
                              {findAsset(r)?.name}
                              <small>
                                Revision {r.revision} · {findAsset(r)?.kind}
                              </small>
                            </span>
                            <ChevronRight size={14} />
                          </button>
                        ))}
                      </div>
                    );
                  })}
                </section>
              ))}
            </>
          )}
          {tab === "Inbox" && (
            <>
              <div className="page-title">
                <div>
                  <h1>Human Inbox</h1>
                  <p>人間の確認・判断を待っている活動。</p>
                </div>
                <span className="tag">{inbox.length} 件</span>
              </div>
              <section className="panel">{missionList(inbox)}</section>
            </>
          )}
          {tab === "Settings" && (
            <>
              <div className="page-title">
                <div>
                  <h1>Settings</h1>
                  <p>実行環境と保存。</p>
                </div>
              </div>
              <section className="panel">
                <div className="panel-title">
                  <h2>Local runtime</h2>
                  <Pill label={connected ? "running" : "blocked"} />
                </div>
                <div className="setting-row">
                  <div>
                    <b>Codex CLI</b>
                    <small>
                      {s.runtime.codexEnabled
                        ? "有効"
                        : "無効（デモ実行は利用可能）"}{" "}
                      · {s.runtime.codexWrite ? "workspace-write" : "read-only"}
                    </small>
                  </div>
                  <Code2 size={21} />
                </div>
                <div className="setting-row">
                  <div>
                    <b>作業ディレクトリ</b>
                    <small>{s.runtime.workspace}</small>
                  </div>
                  <Folder size={21} />
                </div>
                <div className="setting-row">
                  <div>
                    <b>定期セーブ</b>
                    <small>最終保存 {date(s.runtime.lastSave)}</small>
                  </div>
                  <button
                    className="btn"
                    disabled={busy}
                    onClick={() => action("/save")}
                  >
                    <Save size={15} /> 保存
                  </button>
                </div>
                <div className="setting-row">
                  <div>
                    <b>安全なシャットダウン</b>
                    <small>新規実行を停止し、現在のTaskを待って保存。</small>
                  </div>
                  <button
                    className="btn danger"
                    disabled={busy || s.draining}
                    onClick={() => {
                      if (
                        confirm(
                          "進行中のTaskを待機してシャットダウンしますか？",
                        )
                      )
                        void action("/shutdown");
                    }}
                  >
                    <Power size={15} /> Shutdown
                  </button>
                </div>
              </section>
            </>
          )}
        </div>
      </main>
      {modal && (
        <CreateModal
          kind={modal}
          state={s}
          close={() => setModal(null)}
          submit={async (path, body) => {
            const v = await action(path, body);
            if (v) {
              setModal(null);
              if (modal === "mission") open(v);
              else setTab(modal === "agent" ? "Agents" : "Projects");
            }
          }}
        />
      )}
      {asset && (
        <div className="overlay" onClick={() => setAsset(null)}>
          <section
            className="dialog asset-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="panel-title">
              <h2>{findAsset(asset)?.name || "Asset"}</h2>
              <button className="icon-btn" onClick={() => setAsset(null)}>
                <X size={20} />
              </button>
            </div>
            <span className="tag">Revision {asset.revision}</span>
            <pre className="asset-text">
              {findAsset(asset)?.content || "参照不能"}
            </pre>
          </section>
        </div>
      )}
    </div>
  );
}
function CreateModal({
  kind,
  state,
  close,
  submit,
}: {
  kind: "mission" | "agent" | "project";
  state: Snapshot;
  close: () => void;
  submit: (path: string, body: unknown) => Promise<void>;
}) {
  const [projectId, setProjectId] = useState(state.projects[0]?.id || ""),
    [refs, setRefs] = useState<AssetRef[]>([]),
    [sending, setSending] = useState(false);
  const product = state.products.find((p) => p.projectId === projectId),
    artifacts = state.artifacts.filter((a) =>
      product?.artifactIds.includes(a.id),
    ),
    available = artifacts
      .flatMap((a) => a.refs)
      .filter(
        (r, i, arr) =>
          arr.findIndex(
            (v) => v.assetId === r.assetId && v.revision === r.revision,
          ) === i,
      );
  async function handle(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSending(true);
    const f = Object.fromEntries(new FormData(e.currentTarget));
    try {
      await submit(
        "/" +
          (kind === "mission"
            ? "missions"
            : kind === "agent"
              ? "agents"
              : "projects"),
        kind === "mission" ? { ...f, inputs: refs } : f,
      );
    } finally {
      setSending(false);
    }
  }
  return (
    <div className="overlay" onClick={close}>
      <form
        className="dialog"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handle}
      >
        <div className="panel-title">
          <h2>
            {kind === "mission"
              ? "New Mission"
              : kind === "agent"
                ? "New Agent"
                : "New Project"}
          </h2>
          <button type="button" className="icon-btn" onClick={close}>
            <X size={20} />
          </button>
        </div>
        {kind === "mission" ? (
          <>
            <label>
              Title
              <input
                name="title"
                required
                placeholder="例：既存設計のレビュー"
                maxLength={160}
              />
            </label>
            <div className="form-grid">
              <label>
                Project
                <select
                  name="projectId"
                  value={projectId}
                  onChange={(e) => {
                    setProjectId(e.target.value);
                    setRefs([]);
                  }}
                  required
                >
                  {state.projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Agent
                <select name="agentId" required>
                  {state.agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({a.harness})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              Objective
              <textarea
                name="objective"
                required
                placeholder="何を達成するか"
              />
            </label>
            <label>
              Current state
              <textarea name="currentState" rows={2} />
            </label>
            <label>
              Desired state
              <textarea name="desiredState" rows={2} />
            </label>
            <label>
              Workflow requirements
              <textarea
                name="workflow"
                rows={2}
                placeholder="調査、作成、検証など"
              />
            </label>
            <label>
              Intent
              <select name="intent" defaultValue="pending">
                <option value="pending">判断待ち</option>
                <option value="requested">やってほしい</option>
                <option value="deferred">やらなくてもいい</option>
              </select>
            </label>
            <label>Inputs — 固定Revisionを選択</label>
            {available.length ? (
              available.map((r) => {
                const a = state.assets.find(
                  (a) => a.assetId === r.assetId && a.revision === r.revision,
                );
                const checked = refs.some(
                  (v) => v.assetId === r.assetId && v.revision === r.revision,
                );
                return (
                  <label
                    className="checkbox-row"
                    key={r.assetId + ":" + r.revision}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setRefs(
                          checked
                            ? refs.filter(
                                (v) =>
                                  v.assetId !== r.assetId ||
                                  v.revision !== r.revision,
                              )
                            : [...refs, r],
                        )
                      }
                    />
                    {a?.name} / Rev.{r.revision}
                  </label>
                );
              })
            ) : (
              <small>登録済みのArtifactはありません。</small>
            )}
          </>
        ) : (
          <>
            <label>
              Name
              <input name="name" required maxLength={160} />
            </label>
            {kind === "agent" ? (
              <>
                <label>
                  Profile
                  <textarea name="profile" />
                </label>
                <label>
                  Harness
                  <select name="harness">
                    <option value="demo">Demo</option>
                    <option value="codex">Codex</option>
                  </select>
                </label>
              </>
            ) : (
              <label>
                Description
                <textarea name="description" />
              </label>
            )}
          </>
        )}
        <div className="actions end">
          <button type="button" className="btn" onClick={close}>
            キャンセル
          </button>
          <button className="btn primary" disabled={sending} type="submit">
            {sending ? "作成中…" : "作成する"}
          </button>
        </div>
      </form>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
