import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

type JsonRecord = Record<string, unknown>;
interface WatchEvent { at: string; runId: string; cycleId?: string; event: string; status?: string; error?: string }

async function readJson(file: string): Promise<unknown | undefined> {
  try { return JSON.parse(await readFile(file, "utf8")) as unknown; } catch { return undefined; }
}

function record(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function number(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }

async function filesUnder(directory: string, predicate: (name: string) => boolean): Promise<string[]> {
  const result: string[] = [];
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch { return result; }
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await filesUnder(file, predicate));
    else if (entry.isFile() && predicate(entry.name)) result.push(file);
  }
  return result;
}

function parseEvents(raw: string): WatchEvent[] {
  const events: WatchEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const item: unknown = JSON.parse(line);
      if (record(item) && text(item.at) && text(item.runId) && text(item.event)) {
        const cycleId = text(item.cycleId);
        const status = text(item.status);
        const error = text(item.error);
        events.push({ at: text(item.at)!, runId: text(item.runId)!, event: text(item.event)!, ...(cycleId ? { cycleId } : {}), ...(status ? { status } : {}), ...(error ? { error } : {}) });
      }
    } catch { /* Ignore a partial trailing JSONL record. */ }
  }
  return events;
}

function redact(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(/(\b(?:api[_-]?key|token|authorization)\b\s*[:=]\s*)([^\s,;]+)/gi, "$1[REDACTED]")
      .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]");
  }
  if (Array.isArray(value)) return value.map(redact);
  if (record(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redact(child)]));
  return value;
}

function timestamp(value: unknown): number {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function getDashboardSnapshot(runsDirectory: string, requestedRunId?: string): Promise<JsonRecord> {
  const [watchStateValue, logFiles, cycleFiles, checkpointFiles] = await Promise.all([
    readJson(path.join(runsDirectory, "watch-state.json")),
    filesUnder(runsDirectory, (name) => /^watch-.*\.jsonl$/i.test(name)),
    filesUnder(path.join(runsDirectory, "cycles"), (name) => name === "cycle-report.json"),
    filesUnder(runsDirectory, (name) => name === "checkpoint.json"),
  ]);

  const watchState = record(watchStateValue) ? watchStateValue : undefined;

  const cycleReports: JsonRecord[] = [];
  for (const file of cycleFiles) {
    const value = await readJson(file);
    if (record(value)) cycleReports.push(value);
  }

  const checkpoints: JsonRecord[] = [];
  for (const file of checkpointFiles) {
    const value = await readJson(file);
    if (record(value) && record(value.checkpoint)) {
      const info = await stat(file).catch(() => undefined);
      const relative = path.relative(runsDirectory, file);
      const parts = relative.split(path.sep);
      checkpoints.push({
        ...value,
        checkpointFile: relative,
        runId: parts[0] === "cycles" ? parts[1] : undefined,
        cycleId: parts[0] === "cycles" ? parts[2] : undefined,
        modifiedAt: info?.mtime.toISOString(),
      });
    }
  }

  const allWatchEvents: WatchEvent[] = [];
  for (const file of logFiles) {
    try { allWatchEvents.push(...parseEvents(await readFile(file, "utf8"))); } catch { /* A log can be unavailable while being appended. */ }
  }
  const eventTime = (event: WatchEvent): number => timestamp(event.at);
  const runIds = new Set<string>();
  for (const event of allWatchEvents) runIds.add(event.runId);
  for (const cycle of cycleReports) if (text(cycle.runId)) runIds.add(text(cycle.runId)!);
  for (const checkpoint of checkpoints) if (text(checkpoint.runId)) runIds.add(text(checkpoint.runId)!);
  if (text(watchState?.runId)) runIds.add(text(watchState!.runId)!);

  const availableRuns: JsonRecord[] = [...runIds].map((runId) => {
    const events = allWatchEvents.filter((event) => event.runId === runId).sort((a, b) => eventTime(a) - eventTime(b));
    const cycleMap = new Map<string, JsonRecord>();
    for (const report of cycleReports) {
      if (report.runId !== runId || !text(report.cycleId)) continue;
      const cycleId = text(report.cycleId)!;
      cycleMap.set(cycleId, { runId, cycleId, timestamp: report.startedAt, endedAt: report.endedAt, durationMs: Math.max(0, timestamp(report.endedAt) - timestamp(report.startedAt)), status: report.status, error: report.error });
    }
    for (const event of events) {
      if (!event.cycleId) continue;
      const current = cycleMap.get(event.cycleId) ?? { runId, cycleId: event.cycleId };
      if (event.event === "cycle_started") current.timestamp = event.at;
      if (event.event === "cycle_finished") {
        current.endedAt = event.at;
        current.status = event.status ?? current.status;
        current.error = event.error ?? current.error;
        if (!number(current.durationMs) && text(current.timestamp)) current.durationMs = Math.max(0, timestamp(event.at) - timestamp(current.timestamp));
      }
      cycleMap.set(event.cycleId, current);
    }
    const runCycles = [...cycleMap.values()].sort((a, b) => timestamp(a.timestamp) - timestamp(b.timestamp));
    const startEvent = events.find((event) => event.event === "cycle_started");
    const terminalEvent = [...events].reverse().find((event) => event.event === "completed" || event.event === "stopped");
    const lastStart = [...events].reverse().find((event) => event.event === "cycle_started");
    const lastFinish = [...events].reverse().find((event) => event.event === "cycle_finished");
    const hasPendingCycle = Boolean(lastStart && (!lastFinish || lastStart.cycleId !== lastFinish.cycleId));
    const stateForRun = watchState?.runId === runId ? watchState : undefined;
    const status = stateForRun && stateForRun.status === "running"
      ? "running"
      : stateForRun && stateForRun.status !== "running"
        ? stateForRun.status
        : terminalEvent?.event ?? (hasPendingCycle ? "running" : "unknown");
    return {
      runId,
      startedAt: startEvent?.at ?? runCycles[0]?.timestamp,
      endedAt: terminalEvent?.at,
      durationMs: startEvent && terminalEvent ? Math.max(0, eventTime(terminalEvent) - eventTime(startEvent)) : undefined,
      status,
      totalCycles: runCycles.length,
      completedCycles: new Set(runCycles.filter((cycle) => cycle.status === "completed").map((cycle) => cycle.cycleId)).size,
      failedCycles: new Set(runCycles.filter((cycle) => cycle.status === "failed").map((cycle) => cycle.cycleId)).size,
      cycles: runCycles,
    };
  }).sort((a, b) => timestamp(b.startedAt) - timestamp(a.startedAt));

  const latestRunId = requestedRunId ?? text(watchState?.runId) ?? text(availableRuns[0]?.runId);
  const selectedRun = availableRuns.find((run) => run.runId === latestRunId);
  const selectedEvents = latestRunId ? allWatchEvents.filter((event) => event.runId === latestRunId).sort((a, b) => eventTime(a) - eventTime(b)) : [];
  const selectedCycles = Array.isArray(selectedRun?.cycles) ? selectedRun.cycles.filter(record) : [];
  const selectedCycleIds = new Set(selectedCycles.map((cycle) => text(cycle.cycleId)).filter((value): value is string => Boolean(value)));
  const runCheckpoints = checkpoints.filter((item) => item.runId === latestRunId && (!item.cycleId || selectedCycleIds.has(text(item.cycleId) ?? "")));
  runCheckpoints.sort((a, b) => timestamp(record(a.checkpoint) ? a.checkpoint.createdAt : undefined) - timestamp(record(b.checkpoint) ? b.checkpoint.createdAt : undefined));
  const latestCheckpoint = runCheckpoints.at(-1);
  const checkpoint = record(latestCheckpoint?.checkpoint) ? latestCheckpoint!.checkpoint as JsonRecord : undefined;
  const checkpointSteps = checkpoint && record(checkpoint.state) && Array.isArray(checkpoint.state.steps)
    ? checkpoint.state.steps.filter(record) : [];
  const savedResults = record(latestCheckpoint?.results) ? latestCheckpoint!.results as JsonRecord : undefined;
  const latestFixer = record(savedResults?.fixer) ? savedResults!.fixer : undefined;
  const latestScout = record(savedResults?.scout) ? savedResults!.scout : undefined;
  const lastStart = [...selectedEvents].reverse().find((event) => event.event === "cycle_started");
  const lastFinish = [...selectedEvents].reverse().find((event) => event.event === "cycle_finished");
  const unmatchedStart = Boolean(lastStart && (!lastFinish || lastStart.cycleId !== lastFinish.cycleId));
  const currentRunIsSelected = watchState?.runId === latestRunId;
  const schedulerRunning = currentRunIsSelected && watchState?.status === "running";
  const cycleRunning = schedulerRunning && unmatchedStart;
  const checkpointMatchesActiveCycle = Boolean(unmatchedStart && latestCheckpoint?.cycleId === lastStart?.cycleId);
  const selectedRunStatus = text(selectedRun?.status) ?? "idle";
  const stepStatus = (stepId: string, reportExists: boolean): string => {
    if (cycleRunning && !checkpointMatchesActiveCycle) return stepId === "scout" ? "running" : "idle";
    const step = [...checkpointSteps].reverse().find((item) => item.nodeId === stepId);
    if (step && text(step.status) === "failed") return "failed";
    if (step && text(step.status) === "succeeded") return "completed";
    if (step && text(step.status) === "running") return "running";
    if (cycleRunning && (stepId === "scout" || (stepId === "fixer" && Boolean(latestScout)))) return "running";
    return reportExists ? "completed" : "idle";
  };

  const stepEvents: JsonRecord[] = [];
  for (const item of checkpointSteps) {
    if (!text(item.nodeId) || !["scout", "fixer"].includes(text(item.nodeId)!)) continue;
    const at = text(item.endedAt) ?? text(item.startedAt);
    if (!at) continue;
    stepEvents.push({ id: `step-${item.nodeId}-${at}`, at, event: `${item.nodeId} step ${text(item.status) ?? "unknown"}`, agent: item.nodeId, status: text(item.status) ?? "unknown", runId: latestRunId, cycleId: text(latestCheckpoint?.cycleId) });
  }
  const activities = [
    ...selectedEvents.map((item) => ({ id: `${item.runId}-${item.cycleId ?? "run"}-${item.event}-${item.at}`, at: item.at, event: item.event, status: item.status, error: item.error, runId: item.runId, cycleId: item.cycleId, agent: "scheduler" })),
    ...stepEvents,
  ].sort((a, b) => timestamp(b.at) - timestamp(a.at)).slice(0, 80);

  const selectedState = currentRunIsSelected ? watchState : undefined;
  const intervalMs = number(selectedState?.intervalMs);
  const latestFinished = [...selectedEvents].reverse().find((event) => event.event === "cycle_finished");
  const nextCycleAt = schedulerRunning && !unmatchedStart && latestFinished && intervalMs ? new Date(timestamp(latestFinished.at) + intervalMs).toISOString() : undefined;

  const dependencies = record(latestScout?.outdatedDependencies)
    ? Object.entries(latestScout.outdatedDependencies).filter(([name]) => name !== "error").map(([name, value]) => {
      const item = record(value) ? value : {};
      return { name, installed: text(item.current) ?? "Unknown", wanted: text(item.wanted) ?? "Unknown", latest: text(item.latest) ?? "Unknown", status: "outdated" };
    }) : [];
  const vulnerabilityCounts = record(latestScout?.vulnerabilityCounts) ? latestScout.vulnerabilityCounts : {};
  const reportIndex = selectedCycles.map((cycle) => {
    const saved = runCheckpoints.find((item) => item.cycleId === cycle.cycleId);
    const results = record(saved?.results) ? saved!.results as JsonRecord : undefined;
    const fixer = record(results?.fixer) ? results!.fixer as JsonRecord : undefined;
    return fixer ? { cycleId: cycle.cycleId, timestamp: fixer.timestamp, status: fixer.status, reason: fixer.reason } : undefined;
  }).filter((item) => item !== undefined).reverse();
  const configuredHours = number(selectedState?.startedAt) && number(selectedState?.deadline)
    ? (Number(selectedState!.deadline) - Number(selectedState!.startedAt)) / 3600000 : undefined;
  const completedCycleIds = new Set(selectedCycles.filter((cycle) => cycle.status === "completed").map((cycle) => text(cycle.cycleId)).filter((value): value is string => Boolean(value)));
  const failedCycleIds = new Set(selectedCycles.filter((cycle) => cycle.status === "failed").map((cycle) => text(cycle.cycleId)).filter((value): value is string => Boolean(value)));

  return redact({
    generatedAt: new Date().toISOString(),
    project: text(latestScout?.projectPath) ? path.basename(path.resolve(text(latestScout?.projectPath)!)) : path.basename(path.dirname(path.resolve(runsDirectory))),
    selectedRunId: latestRunId,
    availableRuns,
    scheduler: {
      status: schedulerRunning ? "running" : selectedRunStatus,
      runId: latestRunId,
      currentCycleId: cycleRunning ? lastStart?.cycleId : undefined,
      totalCycles: selectedCycles.length,
      intervalMinutes: intervalMs ? intervalMs / 60000 : undefined,
      durationHours: configuredHours,
      nextCycleAt,
    },
    agents: {
      scout: { status: stepStatus("scout", Boolean(latestScout)), at: latestScout?.scannedAt },
      fixer: { status: stepStatus("fixer", Boolean(latestFixer)), at: latestFixer?.timestamp, result: latestFixer?.status },
      omega: { status: cycleRunning ? "running" : checkpoint?.phase === "finished" ? "completed" : selectedRunStatus === "failed" ? "failed" : "idle", phase: checkpoint?.phase },
    },
    overview: { completedCycles: completedCycleIds.size, failedCycles: failedCycleIds.size, outdatedPackages: dependencies.length, vulnerabilities: vulnerabilityCounts },
    dependencies,
    vulnerabilities: Array.isArray(latestScout?.vulnerabilities) ? latestScout.vulnerabilities : [],
    recovery: {
      latestCheckpoint: latestCheckpoint ? { file: latestCheckpoint.checkpointFile, at: checkpoint?.createdAt, phase: checkpoint?.phase, completedStepIds: latestCheckpoint.completedStepIds } : undefined,
      resumedAfterInterruption: "Not recorded",
    },
    activity: activities,
    runs: availableRuns,
    cycles: [...selectedCycles].reverse().slice(0, 20),
    reports: { scout: latestScout, fixer: latestFixer, fixerHistory: reportIndex },
  }) as JsonRecord;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

export async function handleDashboardApi(request: IncomingMessage, response: ServerResponse, runsDirectory: string): Promise<void> {
  if (request.method !== "GET") { send(response, 405, { error: "Only GET is supported." }); return; }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/dashboard") {
    send(response, 200, await getDashboardSnapshot(runsDirectory));
    return;
  }
  if (url.pathname === "/api/reports/scout") {
    const runId = url.searchParams.get("runId");
    if (!runId) { send(response, 400, { error: "A runId is required for run-scoped Scout reports." }); return; }
    const snapshot = await getDashboardSnapshot(runsDirectory, runId);
    const reports = record(snapshot.reports) ? snapshot.reports : {};
    const selectedReport = reports.scout;
    if (selectedReport === undefined) { send(response, 404, { error: "Scout report is not available for this run." }); return; }
    send(response, 200, redact(selectedReport));
    return;
  }
  if (url.pathname === "/api/reports/fixer") {
    const runId = url.searchParams.get("runId");
    const cycleId = url.searchParams.get("cycleId");
    if (!runId || !/^[\w-]+$/.test(runId) || (cycleId && !/^[\w-]+$/.test(cycleId))) { send(response, 400, { error: "A valid runId and cycleId are required for run-scoped Fixer reports." }); return; }
    const snapshot = await getDashboardSnapshot(runsDirectory, runId);
    const reports = record(snapshot.reports) && Array.isArray(snapshot.reports.fixerHistory) ? snapshot.reports.fixerHistory : [];
    const item = reports.find((entry) => record(entry) && (!cycleId || entry.cycleId === cycleId));
    if (!item || !record(item)) { send(response, 404, { error: "Fixer report is not available for this run/cycle." }); return; }
    const reportCycleId = text(item.cycleId);
    if (!reportCycleId || !/^[\w-]+$/.test(reportCycleId)) { send(response, 404, { error: "Fixer report cycle ID is invalid." }); return; }
    const cycle = await readJson(path.join(runsDirectory, "cycles", runId, reportCycleId, "checkpoint.json"));
    const saved = record(cycle) && record(cycle.results) ? cycle.results as JsonRecord : undefined;
    if (!saved || !record(saved.fixer)) { send(response, 404, { error: "Fixer details are not available for this run/cycle." }); return; }
    send(response, 200, redact(saved.fixer));
    return;
  }
  send(response, 404, { error: "Unknown API endpoint." });
}
