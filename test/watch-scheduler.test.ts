import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runWatchScheduler } from "../src/watch-scheduler.js";

async function tempRuns(): Promise<{ root: string; close: () => Promise<void> }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "depguard-watch-test-"));
  return { root, close: () => rm(root, { recursive: true, force: true }) };
}

test("schedules immediate and interval-spaced cycles within duration", async () => {
  const fixture = await tempRuns();
  try {
    let time = 0;
    const starts: number[] = [];
    const waits: number[] = [];
    const result = await runWatchScheduler({
      runsDirectory: fixture.root, intervalMinutes: 30, durationHours: 1.1,
      now: () => time,
      wait: async (ms) => { waits.push(ms); time += ms; },
      executeCycle: async () => { starts.push(time); },
    });
    assert.deepEqual(starts, [0, 1_800_000, 3_600_000]);
    assert.equal(result.cycles, 3);
    assert.equal(result.status, "completed");
    assert.deepEqual(waits, [1_800_000, 1_800_000, 360_000]);
  } finally { await fixture.close(); }
});

test("duration bounds wait and cycle start", async () => {
  const fixture = await tempRuns();
  try {
    let time = 0;
    let cycles = 0;
    const result = await runWatchScheduler({
      runsDirectory: fixture.root, intervalMinutes: 45, durationHours: 1,
      now: () => time, wait: async (ms) => { time += ms; },
      executeCycle: async () => { cycles++; },
    });
    assert.equal(cycles, 2);
    assert.equal(time, 3_600_000);
    assert.equal(result.status, "completed");
  } finally { await fixture.close(); }
});

test("graceful shutdown completes the active cycle and records stopped state", async () => {
  const fixture = await tempRuns();
  const controller = new AbortController();
  try {
    let cycles = 0;
    const result = await runWatchScheduler({
      runsDirectory: fixture.root, signal: controller.signal,
      now: () => 10, wait: async () => undefined,
      executeCycle: async () => { cycles++; controller.abort(); return { done: true }; },
    });
    assert.equal(cycles, 1);
    assert.equal(result.status, "stopped");
    const state = JSON.parse(await readFile(path.join(fixture.root, "watch-state.json"), "utf8"));
    assert.equal(state.status, "stopped");
  } finally { await fixture.close(); }
});

test("failed cycles are reported and future cycles continue", async () => {
  const fixture = await tempRuns();
  try {
    let time = 0;
    let calls = 0;
    const result = await runWatchScheduler({
      runsDirectory: fixture.root, intervalMinutes: 30, durationHours: 1,
      now: () => time, wait: async (ms) => { time += ms; },
      executeCycle: async () => { calls++; if (calls === 1) throw new Error("temporary failure"); return "ok"; },
    });
    assert.equal(calls, 2);
    assert.equal(result.cycles, 2);
    const state = JSON.parse(await readFile(path.join(fixture.root, "watch-state.json"), "utf8"));
    const reports = [1, 2].map((n) => path.join(fixture.root, "cycles", result.runId, `${result.runId}-cycle-${String(n).padStart(4, "0")}`, "cycle-report.json"));
    const records = await Promise.all(reports.map(async (file) => JSON.parse(await readFile(file, "utf8"))));
    assert.equal(records[0].status, "failed");
    assert.equal(records[1].status, "completed");
    assert.equal(state.nextCycleNumber, 3);
  } finally { await fixture.close(); }
});

test("prevents overlapping scheduler processes", async () => {
  const fixture = await tempRuns();
  const controller = new AbortController();
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  try {
    const first = runWatchScheduler({
      runsDirectory: fixture.root, signal: controller.signal, now: () => 1,
      wait: async () => undefined,
      executeCycle: async () => { started(); await gate; },
    });
    await startedPromise;
    await assert.rejects(runWatchScheduler({ runsDirectory: fixture.root, executeCycle: async () => undefined }), /already active/);
    finish();
    controller.abort();
    await first;
  } finally { finish(); await fixture.close(); }
});

test("restarts a pending cycle with the same cycle ID", async () => {
  const fixture = await tempRuns();
  try {
    const runId = "saved-run";
    const cycleId = `${runId}-cycle-0003`;
    await (await import("node:fs/promises")).writeFile(path.join(fixture.root, "watch-state.json"), JSON.stringify({
      version: 1, runId, startedAt: 0, deadline: 10_000, intervalMs: 1000,
      nextCycleNumber: 4, pendingCycleId: cycleId, status: "running",
    }));
    const observed: string[] = [];
    let time = 1_000;
    const stop = new AbortController();
    const summary = await runWatchScheduler({
      runsDirectory: fixture.root, signal: stop.signal, now: () => time, wait: async (ms) => { time += ms; },
      executeCycle: async ({ cycleId: id }) => { observed.push(id); stop.abort(); },
    });
    assert.deepEqual(observed, [cycleId]);
    assert.equal(summary.runId, runId);
    assert.equal(summary.cycles, 3);
  } finally { await fixture.close(); }
});
