import { appendFile, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";

export interface WatchCycleResult {
  status: "completed" | "failed";
  details?: unknown;
  error?: string;
}

export interface WatchCycleContext { runId: string; cycleId: string; cycleNumber: number; cycleDirectory: string }
export interface WatchSchedulerOptions {
  runsDirectory: string;
  intervalMinutes?: number;
  durationHours?: number;
  signal?: AbortSignal;
  executeCycle: (context: WatchCycleContext) => Promise<unknown>;
  now?: () => number;
  wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}
export interface WatchRunSummary { runId: string; cycles: number; status: "completed" | "stopped" }

interface WatchState {
  version: 1;
  runId: string;
  startedAt: number;
  deadline: number;
  intervalMs: number;
  nextCycleNumber: number;
  pendingCycleId?: string;
  status: "running" | "stopped" | "completed";
}

const defaultWait = async (milliseconds: number, signal?: AbortSignal): Promise<void> => {
  if (milliseconds <= 0) return;
  await delay(milliseconds, undefined, signal ? { signal } : undefined);
};

async function atomicJson(filePath: string, value: unknown): Promise<void> {
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, filePath);
}

async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
      await handle.close();
      return async () => { await unlink(lockPath).catch(() => undefined); };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let pid = 0;
      try { pid = (JSON.parse(await readFile(lockPath, "utf8")) as { pid?: number }).pid ?? 0; } catch { /* corrupt lock treated as stale */ }
      let alive = false;
      if (pid > 0) {
        try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      }
      if (alive) throw new Error(`A DepGuard watch run is already active (pid ${pid}).`);
      await unlink(lockPath).catch(() => undefined);
    }
  }
  throw new Error("Could not acquire the DepGuard watch lock.");
}

export async function runWatchScheduler(options: WatchSchedulerOptions): Promise<WatchRunSummary> {
  const intervalMinutes = options.intervalMinutes ?? 30;
  const durationHours = options.durationHours ?? 6;
  if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0) throw new RangeError("intervalMinutes must be greater than zero.");
  if (!Number.isFinite(durationHours) || durationHours <= 0) throw new RangeError("durationHours must be greater than zero.");
  const now = options.now ?? Date.now;
  const wait = options.wait ?? defaultWait;
  const root = path.resolve(options.runsDirectory);
  const statePath = path.join(root, "watch-state.json");
  const lockPath = path.join(root, "watch.lock");
  const releaseLock = await acquireLock(lockPath);
  await mkdir(path.join(root, "cycles"), { recursive: true });
  let loadedState: WatchState | undefined;
  try {
    try {
      const saved = JSON.parse(await readFile(statePath, "utf8")) as WatchState;
      if (saved.version === 1 && saved.status !== "completed") loadedState = saved;
    } catch { /* create a new run if the state is absent or corrupt */ }
    if (!loadedState) {
      const startedAt = now();
      loadedState = {
        version: 1, runId: randomUUID(), startedAt,
        deadline: startedAt + durationHours * 60 * 60 * 1000,
        intervalMs: intervalMinutes * 60 * 1000,
        nextCycleNumber: 1, status: "running",
      };
      await atomicJson(statePath, loadedState);
    }
    let state: WatchState = loadedState;
    const logPath = path.join(root, `watch-${state.runId}.jsonl`);
    let cycles = state.nextCycleNumber - 1;
    let first = true;
    while (now() < state.deadline && !options.signal?.aborted) {
      if (!first && !state.pendingCycleId) {
        const remaining = state.deadline - now();
        if (remaining <= 0) break;
        try { await wait(Math.min(state.intervalMs, remaining), options.signal); }
        catch (error: unknown) { if (options.signal?.aborted) break; throw error; }
        if (options.signal?.aborted || now() >= state.deadline) break;
      }
      first = false;
      const cycleNumber = state.pendingCycleId ? state.nextCycleNumber - 1 : state.nextCycleNumber;
      const cycleId = state.pendingCycleId ?? `${state.runId}-cycle-${String(cycleNumber).padStart(4, "0")}`;
      const cycleDirectory = path.join(root, "cycles", state.runId, cycleId);
      await mkdir(cycleDirectory, { recursive: true });
      if (!state.pendingCycleId) {
        state = { ...state, pendingCycleId: cycleId, status: "running" };
        await atomicJson(statePath, state);
      }
      const started = now();
      await appendFile(logPath, `${JSON.stringify({ at: new Date(started).toISOString(), runId: state.runId, cycleId, event: "cycle_started" })}\n`);
      let record: WatchCycleResult;
      try {
        const details = await options.executeCycle({ runId: state.runId, cycleId, cycleNumber, cycleDirectory });
        record = { status: "completed", details };
      } catch (error: unknown) {
        record = { status: "failed", error: error instanceof Error ? error.message : String(error) };
      }
      const cycleReport = {
        runId: state.runId, cycleId, cycleNumber,
        startedAt: new Date(started).toISOString(), endedAt: new Date(now()).toISOString(), ...record,
      };
      await atomicJson(path.join(cycleDirectory, "cycle-report.json"), cycleReport);
      await appendFile(logPath, `${JSON.stringify({ at: new Date(now()).toISOString(), runId: state.runId, cycleId, event: "cycle_finished", status: record.status, error: record.error })}\n`);
      cycles = Math.max(cycles, cycleNumber);
      const { pendingCycleId: _finishedCycle, ...withoutPending } = state;
      state = { ...withoutPending, nextCycleNumber: cycleNumber + 1 };
      await atomicJson(statePath, state);
    }
    state = { ...state, status: now() >= state.deadline ? "completed" : "stopped" };
    await atomicJson(statePath, state);
    await appendFile(path.join(root, `watch-${state.runId}.jsonl`), `${JSON.stringify({ at: new Date(now()).toISOString(), runId: state.runId, event: state.status })}\n`);
    return { runId: state.runId, cycles, status: state.status === "running" ? "stopped" : state.status };
  } finally {
    await releaseLock();
  }
}
