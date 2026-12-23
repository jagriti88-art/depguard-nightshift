import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";
import "./overrides.css";

type Status = "idle" | "running" | "completed" | "failed" | string;
interface Agent { status: Status; at?: string; result?: string; phase?: string }
interface Dependency { name: string; installed: string; wanted: string; latest: string; status: string }
interface Activity { id: string; at: string; event: string; agent?: string; status?: string; error?: string; runId?: string; cycleId?: string }
interface Cycle { runId?: string; cycleId?: string; timestamp?: string; durationMs?: number; status?: string; error?: string }
interface Run { runId: string; startedAt?: string; endedAt?: string; durationMs?: number; status?: string; totalCycles: number; completedCycles: number; failedCycles: number; cycles: Cycle[] }
interface Snapshot {
  generatedAt: string;
  project: string;
  selectedRunId?: string;
  availableRuns: Run[];
  agents: { scout: Agent; fixer: Agent; omega: Agent };
  scheduler: { status: Status; runId?: string; currentCycleId?: string; totalCycles: number; intervalMinutes?: number; durationHours?: number; durationMs?: number; nextCycleAt?: string };
  overview: { completedCycles: number; failedCycles: number; outdatedPackages: number; vulnerabilities: Record<string, number> };
  dependencies: Dependency[];
  vulnerabilities: Array<{ name: string; severity: string; range?: string; isDirect?: boolean }>;
  recovery: { latestCheckpoint?: { file?: string; at?: string; phase?: string; completedStepIds?: string[] }; resumedAfterInterruption: string };
  activity: Activity[];
  runs: Run[];
  cycles: Cycle[];
  reports: { scout?: unknown; fixer?: unknown; fixerHistory: Array<{ cycleId?: string; timestamp?: string; status?: string; reason?: string }> };
}

async function fetchSnapshot(runId?: string): Promise<Snapshot> {
  const suffix = runId ? `?runId=${encodeURIComponent(runId)}` : "";
  const response = await fetch(`/api/dashboard${suffix}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`Dashboard API returned ${response.status}`);
  return response.json() as Promise<Snapshot>;
}

function shortDuration(milliseconds?: number): string {
  if (milliseconds === undefined) return "—";
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m ${seconds % 60}s`;
}
function timeLabel(value?: string): string {
  if (!value) return "Not available";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}
function statusLabel(value?: string): string { return value?.replaceAll("_", " ") ?? "unknown"; }
function count(value?: number): string { return value === undefined ? "—" : value.toLocaleString(); }

function Mark({ children, tone = "muted" }: { children: React.ReactNode; tone?: string }) {
  return <span className={`mark mark-${tone}`} aria-hidden="true">{children}</span>;
}

function App() {
  const [data, setData] = useState<Snapshot>();
  const [selectedRunId, setSelectedRunId] = useState<string>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [reportChoice, setReportChoice] = useState("scout");
  const refresh = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const next = await fetchSnapshot(selectedRunId);
      setData(next);
      if (!selectedRunId && next.selectedRunId) setSelectedRunId(next.selectedRunId);
      setError(undefined);
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Unable to load dashboard data."); }
    finally { setLoading(false); setRefreshing(false); }
  }, [selectedRunId]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 3000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const report = data?.reports.fixerHistory.find((item) => item.cycleId === reportChoice);
  const reportUrl = reportChoice === "scout"
    ? `/api/reports/scout?runId=${encodeURIComponent(data?.selectedRunId ?? "")}`
    : `/api/reports/fixer?runId=${encodeURIComponent(data?.selectedRunId ?? "")}&cycleId=${encodeURIComponent(reportChoice)}`;
  const [reportBody, setReportBody] = useState<unknown>();
  const [reportError, setReportError] = useState<string>();
  useEffect(() => {
    if (!data) return;
    let active = true;
    void fetch(reportUrl, { cache: "no-store" }).then(async (response) => {
      if (!response.ok) throw new Error(`Report request returned ${response.status}`);
      return response.json() as Promise<unknown>;
    }).then((value) => { if (active) { setReportBody(value); setReportError(undefined); } })
      .catch((reason: unknown) => { if (active) setReportError(reason instanceof Error ? reason.message : "Report unavailable."); });
    return () => { active = false; };
  }, [reportUrl]);

  const vulnerability = data?.overview.vulnerabilities ?? {};
  const severities = [
    { name: "Critical", key: "critical", color: "critical" },
    { name: "High", key: "high", color: "high" },
    { name: "Moderate", key: "moderate", color: "moderate" },
    { name: "Low", key: "low", color: "low" },
  ];

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark"><span>DG</span><i /></div><div><strong>depguard</strong><small>night shift ops</small></div></div>
      <div className="nav-caption">WORKSPACE</div>
      <nav>
        <a className="nav-item active" href="#overview"><Mark tone="cyan">◫</Mark> Overview <span className="nav-dot" /></a>
        <a className="nav-item" href="#agents"><Mark>⌘</Mark> Agent activity</a>
        <a className="nav-item" href="#dependencies"><Mark>◇</Mark> Dependencies</a>
        <a className="nav-item" href="#security"><Mark>⬡</Mark> Security</a>
        <a className="nav-item" href="#reports"><Mark>≡</Mark> Reports</a>
      </nav>
      <div className="sidebar-spacer" />
      <div className="connection-card"><span className="connection-light" /><div><b>Local monitor</b><small>Read-only · 3 sec refresh</small></div></div>
      <div className="sidebar-foot">DEP GUARD <span>v1.0</span></div>
    </aside>

    <main className="main-content" id="overview">
      <header className="topbar">
        <div className="breadcrumb">OPERATIONS <span>/</span> <b>OVERVIEW</b></div>
        <div className="top-actions"><div className="live-pill"><i className={data?.scheduler.status === "running" ? "pulse" : ""} />{data?.scheduler.status === "running" ? "LIVE MONITORING" : "MONITOR CONNECTED"}</div>
          <label className="run-picker"><span>RUN</span><select value={selectedRunId ?? ""} onChange={(event) => { setSelectedRunId(event.target.value); setReportChoice("scout"); }} disabled={!data?.availableRuns.length} aria-label="Select watch run">{!data?.availableRuns.length ? <option value="">No runs</option> : data.availableRuns.map((run) => <option key={run.runId} value={run.runId}>{run.runId.slice(0, 8)} · {run.totalCycles} cycles</option>)}</select></label>
          <button className="refresh-button" onClick={() => void refresh(true)} disabled={refreshing} aria-label="Refresh dashboard"><span className={refreshing ? "spin" : ""}>↻</span> Refresh</button>
          <div className="avatar">DG</div>
        </div>
      </header>

      <div className="content-wrap">
        <section className="page-heading">
          <div><div className="eyebrow"><span className="tiny-star">✦</span> DEPENDENCY INTELLIGENCE</div><h1>Operations overview</h1><p>Live visibility into scans, updates, and workflow recovery.</p></div>
          <div className="project-chip"><span className="folder-icon">⌂</span><div><small>PROJECT</small><b>{data?.project ?? "DepGuard"}</b></div><span className="chevron">⌄</span></div>
        </section>

        {loading && !data && <div className="notice loading-notice"><span className="loader" /> Connecting to the local run monitor…</div>}
        {error && <div className="notice error-notice"><b>Live data unavailable</b><span>{error}</span><button onClick={() => void refresh(true)}>Retry</button></div>}

        <section className="hero-banner">
          <div className="hero-orb orb-one" /><div className="hero-orb orb-two" />
          <div className="hero-copy"><div className="hero-kicker"><span className="spark">✦</span> NIGHT SHIFT AUTOMATION</div><h2>{data?.scheduler.status === "running" ? "Your maintenance loop is active." : "Your dependencies are in view."}</h2><p>{data?.scheduler.status === "running" ? "Scout and Fixer are being monitored from persisted workflow state." : "Real run evidence is connected. No agents are started by this dashboard."}</p></div>
          <div className="hero-summary"><div className="hero-summary-label">LATEST CYCLE</div><div className="hero-cycle"><span className="cycle-check">✓</span><b>{data?.cycles[0]?.cycleId ? data.cycles[0].cycleId.split("-cycle-").at(-1) : "—"}</b><span className={`status-tag ${data?.cycles[0]?.status === "failed" ? "tag-red" : "tag-green"}`}>{data?.cycles[0]?.status ? statusLabel(data.cycles[0].status) : "no run data"}</span></div><small>{timeLabel(data?.cycles[0]?.timestamp)}</small></div>
        </section>

        <section className="metrics-grid">
          <Metric title="Completed cycles" value={count(data?.overview.completedCycles)} detail={`${data?.overview.failedCycles ?? 0} failed cycles`} icon="↻" tone="cyan" />
          <Metric title="Outdated packages" value={count(data?.overview.outdatedPackages)} detail="From latest Scout report" icon="◇" tone="violet" />
          <Metric title="Vulnerabilities" value={count(vulnerability.total as number | undefined)} detail="Across all reported severities" icon="⬡" tone="amber" />
          <Metric title="Configured duration" value={data?.scheduler.durationHours ? `${data.scheduler.durationHours} hr` : "—"} detail="Persisted scheduler setting" icon="◷" tone="blue" />
        </section>

        <section className="section-block" id="agents">
          <div className="section-title"><div><h2>Agent monitoring</h2><p>Statuses read from workflow checkpoints and reports</p></div><span className="section-meta"><i className={data?.scheduler.status === "running" ? "pulse" : ""} /> {data?.scheduler.status === "running" ? "Cycle in progress" : "No active cycle recorded"}</span></div>
          <div className="agent-grid">
            <AgentCard name="Scout" role="Dependency intelligence" status={data?.agents.scout.status} at={data?.agents.scout.at} detail="npm outdated · npm audit" glyph="S" tone="cyan" />
            <AgentCard name="Fixer" role="Isolated remediation" status={data?.agents.fixer.status} at={data?.agents.fixer.at} detail={data?.agents.fixer.result ? `Result: ${statusLabel(data.agents.fixer.result)}` : "Tirion + controlled npm fallback"} glyph="F" tone="violet" />
            <AgentCard name="Omega" role="Workflow orchestration" status={data?.agents.omega.status} at={data?.recovery.latestCheckpoint?.at} detail={data?.agents.omega.phase ? `Checkpoint: ${data.agents.omega.phase}` : "Durable workflow runner"} glyph="Ω" tone="amber" />
          </div>
        </section>

        <div className="two-column">
          <section className="panel security-panel" id="security">
            <div className="panel-heading"><div><h2>Security posture</h2><p>npm audit severity counts</p></div><Mark tone="green">✓</Mark></div>
            <div className="security-total"><b>{count(vulnerability.total as number | undefined)}</b><span>known vulnerabilities</span><span className="safe-badge">{(vulnerability.total ?? 0) === 0 ? "NO FINDINGS" : "REVIEW NEEDED"}</span></div>
            <div className="severity-list">{severities.map((item) => <div className="severity-row" key={item.key}><span className={`severity-name ${item.color}`}><i />{item.name}</span><div className="severity-track"><span className={item.color} style={{ width: `${Math.min(100, Number(vulnerability[item.key] ?? 0) ? 100 : 0)}%` }} /></div><b>{count(vulnerability[item.key] as number | undefined)}</b></div>)}</div>
            <div className="panel-foot">Latest scan · {timeLabel((data?.reports.scout as { scannedAt?: string } | undefined)?.scannedAt)}</div>
          </section>

          <section className="panel scheduler-panel">
            <div className="panel-heading"><div><h2>Watch scheduler</h2><p>Persisted schedule state</p></div><span className={`status-tag ${data?.scheduler.status === "running" ? "tag-cyan" : "tag-neutral"}`}>{statusLabel(data?.scheduler.status)}</span></div>
            <div className="schedule-main"><div className="schedule-icon">◷</div><div><small>RUN ID</small><b className="mono">{data?.scheduler.runId ?? "No watch run recorded"}</b></div></div>
            <div className="schedule-stats"><div><small>CYCLES</small><b>{count(data?.scheduler.totalCycles)}</b></div><div><small>INTERVAL</small><b>{data?.scheduler.intervalMinutes ? `${data.scheduler.intervalMinutes} min` : "—"}</b></div><div><small>CONFIGURED</small><b>{data?.scheduler.durationHours ? `${data.scheduler.durationHours} hr` : "—"}</b></div></div>
            <div className="schedule-next"><span>Current cycle</span><b className="mono">{data?.scheduler.currentCycleId ?? "No cycle running"}</b></div>
            <div className="schedule-next"><span>Next cycle</span><b>{timeLabel(data?.scheduler.nextCycleAt)}</b></div>
          </section>
        </div>

        <section className="panel dependency-panel" id="dependencies">
          <div className="panel-heading"><div><h2>Dependency updates</h2><p>Installed, wanted, and latest versions from Scout</p></div><span className="count-pill">{data?.dependencies.length ?? 0} packages</span></div>
          {data?.dependencies.length ? <div className="table-scroll"><table><thead><tr><th>PACKAGE</th><th>INSTALLED</th><th>WANTED</th><th>LATEST</th><th>STATUS</th></tr></thead><tbody>{data.dependencies.map((dep) => <tr key={dep.name}><td className="package-name"><span className="package-glyph">▦</span>{dep.name}</td><td className="mono">{dep.installed}</td><td className="mono">{dep.wanted}</td><td className="mono latest-version">{dep.latest}</td><td><span className="status-tag tag-amber">{dep.status}</span></td></tr>)}</tbody></table></div> : <div className="empty-state"><div className="empty-icon">✓</div><b>No outdated packages in the latest scan</b><span>Scout has not reported a dependency update to review.</span></div>}
        </section>

        <div className="two-column lower-grid">
          <section className="panel activity-panel" id="activity">
            <div className="panel-heading"><div><h2>Activity feed</h2><p>Timestamped events from logs and checkpoints</p></div><span className="live-mini"><i /> POLLING</span></div>
            {data?.activity.length ? <div className="activity-list">{data.activity.slice(0, 10).map((item) => <div className="activity-item" key={item.id}><div className={`activity-icon ${item.status === "failed" ? "activity-failed" : item.event.includes("started") ? "activity-running" : ""}`}>{item.event.includes("started") ? "↗" : item.status === "failed" ? "!" : "✓"}</div><div className="activity-copy"><b>{item.agent ? `${item.agent} · ` : ""}{item.event.replaceAll("_", " ")}</b><small>{item.error ?? (item.cycleId ? `Cycle ${item.cycleId.split("-cycle-").at(-1)} · ${item.runId?.slice(0, 8)}` : item.runId ?? "Persisted checkpoint event")}</small></div><time>{timeLabel(item.at)}</time></div>)}</div> : <div className="empty-state compact"><b>No activity recorded</b><span>Activity appears when persisted run logs or checkpoints are available.</span></div>}
          </section>

          <section className="panel recovery-panel">
            <div className="panel-heading"><div><h2>Recovery & checkpoint</h2><p>Latest durable Omega state</p></div><Mark tone="cyan">⌁</Mark></div>
            <div className="recovery-status"><div className="recovery-check">✓</div><div><b>{data?.recovery.latestCheckpoint ? "Checkpoint available" : "No checkpoint found"}</b><small>{data?.recovery.latestCheckpoint?.phase ?? "Waiting for workflow evidence"}</small></div></div>
            <div className="recovery-details"><div><span>Checkpoint</span><b className="mono">{data?.recovery.latestCheckpoint?.file ?? "—"}</b></div><div><span>Last persisted</span><b>{timeLabel(data?.recovery.latestCheckpoint?.at)}</b></div><div><span>Completed steps</span><b>{data?.recovery.latestCheckpoint?.completedStepIds?.filter((step) => ["scout", "fixer"].includes(step)).join(" · ") || "—"}</b></div><div><span>Resumed after interruption</span><b>Not recorded in run data</b></div></div>
          </section>
        </div>

        <section className="panel history-panel">
          <div className="panel-heading"><div><h2>Run history</h2><p>Distinct watch runs; each count is scoped to its run ID</p></div><span className="count-pill">{data?.runs.length ?? 0} runs</span></div>
          {data?.runs.length ? <div className="table-scroll"><table><thead><tr><th>RUN ID</th><th>STARTED</th><th>ELAPSED</th><th>CYCLES</th><th>STATUS</th></tr></thead><tbody>{data.runs.map((run) => <tr key={run.runId}><td className="mono history-id">{run.runId}</td><td>{timeLabel(run.startedAt)}</td><td>{shortDuration(run.durationMs)}</td><td>{run.totalCycles}</td><td><span className={`status-tag ${run.status === "failed" ? "tag-red" : run.status === "running" ? "tag-cyan" : run.status === "completed" || run.status === "stopped" ? "tag-green" : "tag-neutral"}`}>{statusLabel(run.status)}</span></td></tr>)}</tbody></table></div> : <div className="empty-state compact"><b>No watch runs recorded</b><span>Run history is populated from watch JSONL logs.</span></div>}
        </section>

        <section className="panel history-panel">
          <div className="panel-heading"><div><h2>Cycles in selected run</h2><p className="mono">{data?.selectedRunId ?? "No selected run"}</p></div><span className="count-pill">{data?.cycles.length ?? 0} cycles shown</span></div>
          {data?.cycles.length ? <div className="table-scroll"><table><thead><tr><th>CYCLE ID</th><th>STARTED</th><th>ELAPSED</th><th>STATUS</th></tr></thead><tbody>{data.cycles.slice(0, 12).map((cycle) => <tr key={cycle.cycleId}><td className="mono history-id">{cycle.cycleId}</td><td>{timeLabel(cycle.timestamp)}</td><td>{shortDuration(cycle.durationMs)}</td><td><span className={`status-tag ${cycle.status === "failed" ? "tag-red" : cycle.status === "running" ? "tag-cyan" : cycle.status === "completed" ? "tag-green" : "tag-neutral"}`}>{statusLabel(cycle.status)}</span></td></tr>)}</tbody></table></div> : <div className="empty-state compact"><b>No cycles in this run</b><span>Select a run with persisted cycle events or reports.</span></div>}
        </section>

        <section className="panel report-panel" id="reports">
          <div className="panel-heading"><div><h2>Detailed reports</h2><p>Inspect persisted reports for the selected run</p></div><select value={reportChoice} onChange={(event) => setReportChoice(event.target.value)} aria-label="Choose report"><option value="scout">Latest Scout report</option>{data?.reports.fixerHistory.map((item) => <option key={item.cycleId} value={item.cycleId}>{item.cycleId} · Fixer</option>)}</select></div>
          {report ? <div className="report-meta"><span className={`status-tag ${report.status === "failed" ? "tag-red" : "tag-green"}`}>{statusLabel(report.status)}</span><span>{timeLabel(report.timestamp)}</span><span>{report.reason}</span></div> : null}
          {reportError ? <div className="empty-state compact"><b>Report unavailable</b><span>{reportError}</span></div> : <pre className="report-json">{reportBody ? JSON.stringify(reportBody, null, 2) : "Loading report…"}</pre>}
        </section>
        <footer className="page-footer"><span>DepGuard local operations monitor</span><span>Read-only API · No agents are launched from this dashboard</span></footer>
      </div>
    </main>
  </div>;
}

function Metric({ title, value, detail, icon, tone }: { title: string; value: string; detail: string; icon: string; tone: string }) {
  return <article className="metric-card"><div className={`metric-icon ${tone}`}>{icon}</div><div className="metric-label">{title}<span className="metric-more">···</span></div><div className="metric-value">{value}</div><div className="metric-detail">{detail}</div></article>;
}

function AgentCard({ name, role, status, at, detail, glyph, tone }: { name: string; role: string; status?: Status; at?: string; detail: string; glyph: string; tone: string }) {
  const state = status ?? "idle";
  return <article className="agent-card"><div className="agent-top"><div className={`agent-avatar ${tone}`}>{glyph}</div><span className={`status-tag ${state === "completed" ? "tag-green" : state === "running" ? "tag-cyan" : state === "failed" ? "tag-red" : "tag-neutral"}`}><i className={state === "running" ? "pulse" : ""} />{statusLabel(state)}</span></div><h3>{name}</h3><div className="agent-role">{role}</div><div className="agent-divider" /><div className="agent-bottom"><span>{detail}</span><small>{timeLabel(at)}</small></div></article>;
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);
