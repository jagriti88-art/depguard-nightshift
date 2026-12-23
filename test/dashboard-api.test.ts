import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getDashboardSnapshot } from "../src/dashboard/api.js";

test("dashboard snapshot reads persisted cycles, Scout data, and checkpoints without inferring resume", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "depguard-dashboard-test-"));
  const runs = path.join(root, "runs");
  const cycle = path.join(runs, "cycles", "run-one", "run-one-cycle-0001");
  await mkdir(cycle, { recursive: true });
  try {
    await writeFile(path.join(runs, "watch-state.json"), JSON.stringify({ version: 1, runId: "run-one", startedAt: 1000, deadline: 21_601_000, intervalMs: 1_800_000, nextCycleNumber: 2, status: "completed" }));
    await writeFile(path.join(runs, "watch-run-one.jsonl"), [
      { at: "2026-12-23T09:00:00.000Z", runId: "run-one", cycleId: "run-one-cycle-0001", event: "cycle_started" },
      { at: "2026-12-23T09:00:05.000Z", runId: "run-one", cycleId: "run-one-cycle-0001", event: "cycle_finished", status: "completed" },
    ].map((item) => JSON.stringify(item)).join("\n"));
    await writeFile(path.join(runs, "scout-report.json"), JSON.stringify({
      scannedAt: "2026-12-23T09:00:03.000Z", projectPath: root,
      outdatedDependencies: { lodash: { current: "4.17.20", wanted: "4.18.1", latest: "4.18.1" } },
      vulnerabilityCounts: { total: 2, critical: 0, high: 1, moderate: 1, low: 0 },
      vulnerabilities: [{ name: "example", severity: "high" }],
    }));
    await writeFile(path.join(runs, "fixer-report-2026-12-23T09-00-04-000Z.json"), JSON.stringify({ timestamp: "2026-12-23T09:00:04.000Z", status: "completed", reason: "Verified" }));
    await writeFile(path.join(cycle, "cycle-report.json"), JSON.stringify({ runId: "run-one", cycleId: "run-one-cycle-0001", startedAt: "2026-12-23T09:00:00.000Z", endedAt: "2026-12-23T09:00:05.000Z", status: "completed" }));
    await writeFile(path.join(cycle, "checkpoint.json"), JSON.stringify({
      workflowId: "depguard-maintenance-v1", projectPath: root, completedStepIds: ["scout", "fixer"],
      results: {
        scout: { scannedAt: "2026-12-23T09:00:03.000Z", projectPath: root, outdatedDependencies: { lodash: { current: "4.17.20", wanted: "4.18.1", latest: "4.18.1" } }, vulnerabilityCounts: { total: 2, critical: 0, high: 1, moderate: 1, low: 0 }, vulnerabilities: [{ name: "example", severity: "high" }] },
        fixer: { timestamp: "2026-12-23T09:00:04.000Z", status: "completed", reason: "Verified" },
      },
      checkpoint: { phase: "finished", createdAt: "2026-12-23T09:00:05.000Z", completedNodeIds: ["input", "scout", "fixer", "final"], state: { steps: [
        { nodeId: "scout", status: "succeeded", startedAt: "2026-12-23T09:00:01.000Z", endedAt: "2026-12-23T09:00:03.000Z" },
        { nodeId: "fixer", status: "succeeded", startedAt: "2026-12-23T09:00:03.000Z", endedAt: "2026-12-23T09:00:04.000Z" },
      ] } },
    }));

    const snapshot = await getDashboardSnapshot(runs);
    const overview = snapshot.overview as Record<string, unknown>;
    const agents = snapshot.agents as Record<string, Record<string, unknown>>;
    const recovery = snapshot.recovery as Record<string, unknown>;
    assert.equal(overview.completedCycles, 1);
    assert.equal(overview.outdatedPackages, 1);
    assert.equal((overview.vulnerabilities as Record<string, number>).high, 1);
    assert.equal(agents.scout?.status, "completed");
    assert.equal(agents.fixer?.status, "completed");
    assert.equal(recovery.resumedAfterInterruption, "Not recorded");
    assert.equal((snapshot.runs as unknown[]).length, 1);
    assert.ok((snapshot.activity as unknown[]).length >= 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dashboard shows empty history and unknown metrics when run files are absent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "depguard-dashboard-empty-"));
  try {
    const snapshot = await getDashboardSnapshot(path.join(root, "runs"));
    const overview = snapshot.overview as Record<string, unknown>;
    assert.equal(overview.completedCycles, 0);
    assert.equal(overview.outdatedPackages, 0);
    assert.deepEqual(snapshot.runs, []);
    assert.deepEqual(snapshot.dependencies, []);
    assert.deepEqual(snapshot.activity, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("selected run scopes counts, reports, activity, and checkpoint while deduplicating cycle IDs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "depguard-dashboard-runs-"));
  const runs = path.join(root, "runs");
  try {
    await mkdir(path.join(runs, "cycles"), { recursive: true });
    await writeFile(path.join(runs, "watch-state.json"), JSON.stringify({ version: 1, runId: "run-a", startedAt: 1000, deadline: 21_601_000, intervalMs: 1_800_000, nextCycleNumber: 3, status: "completed" }));
    const logA = [
      { at: "2026-12-23T01:00:00.000Z", runId: "run-a", cycleId: "a-cycle-1", event: "cycle_started" },
      { at: "2026-12-23T01:00:04.000Z", runId: "run-a", cycleId: "a-cycle-1", event: "cycle_finished", status: "completed" },
      { at: "2026-12-23T01:00:04.100Z", runId: "run-a", cycleId: "a-cycle-1", event: "cycle_finished", status: "completed" },
      { at: "2026-12-23T01:30:00.000Z", runId: "run-a", cycleId: "a-cycle-2", event: "cycle_started" },
      { at: "2026-12-23T01:30:05.000Z", runId: "run-a", cycleId: "a-cycle-2", event: "cycle_finished", status: "completed" },
      { at: "2026-12-23T02:00:00.000Z", runId: "run-a", event: "completed" },
    ];
    const logB = [
      { at: "2026-12-22T01:00:00.000Z", runId: "run-b", cycleId: "b-cycle-1", event: "cycle_started" },
      { at: "2026-12-22T01:00:05.000Z", runId: "run-b", cycleId: "b-cycle-1", event: "cycle_finished", status: "completed" },
      { at: "2026-12-22T02:00:00.000Z", runId: "run-b", event: "completed" },
    ];
    await writeFile(path.join(runs, "watch-run-a.jsonl"), logA.map((event) => JSON.stringify(event)).join("\n"));
    await writeFile(path.join(runs, "watch-run-b.jsonl"), logB.map((event) => JSON.stringify(event)).join("\n"));
    await writeFile(path.join(runs, "scout-report.json"), JSON.stringify({ projectPath: root, outdatedDependencies: { unrelated: { latest: "9.9.9" } }, vulnerabilityCounts: { total: 99 } }));

    const addCycle = async (runId: string, cycleId: string, startedAt: string, scout: Record<string, unknown>, fixerStatus: string) => {
      const dir = path.join(runs, "cycles", runId, cycleId);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "cycle-report.json"), JSON.stringify({ runId, cycleId, startedAt, endedAt: new Date(Date.parse(startedAt) + 5000).toISOString(), status: "completed" }));
      await writeFile(path.join(dir, "checkpoint.json"), JSON.stringify({
        runId, cycleId, completedStepIds: ["scout", "fixer"], checkpoint: { phase: "finished", createdAt: new Date(Date.parse(startedAt) + 5000).toISOString(), state: { steps: [] } },
        results: { scout: { projectPath: root, scannedAt: new Date(Date.parse(startedAt) + 3000).toISOString(), ...scout }, fixer: { timestamp: new Date(Date.parse(startedAt) + 4000).toISOString(), status: fixerStatus, reason: runId } },
      }));
    };
    await addCycle("run-a", "a-cycle-1", "2026-12-23T01:00:00.000Z", { outdatedDependencies: {}, vulnerabilityCounts: { total: 0, high: 0 } }, "no_fixes_needed");
    await addCycle("run-a", "a-cycle-2", "2026-12-23T01:30:00.000Z", { outdatedDependencies: {}, vulnerabilityCounts: { total: 0, high: 0 } }, "no_fixes_needed");
    await addCycle("run-b", "b-cycle-1", "2026-12-22T01:00:00.000Z", { outdatedDependencies: { historic: { latest: "2.0.0" } }, vulnerabilityCounts: { total: 5, high: 5 } }, "failed");

    const selectedA = await getDashboardSnapshot(runs);
    const overviewA = selectedA.overview as Record<string, unknown>;
    const schedulerA = selectedA.scheduler as Record<string, unknown>;
    assert.equal(selectedA.selectedRunId, "run-a");
    assert.equal(overviewA.completedCycles, 2, "repeated cycle_finished event must count once");
    assert.equal(schedulerA.totalCycles, 2);
    assert.equal(schedulerA.durationHours, 6);
    assert.equal(overviewA.outdatedPackages, 0, "historical Scout data must not leak into selected run");
    assert.equal((overviewA.vulnerabilities as Record<string, number>).total, 0);
    assert.equal(((selectedA.reports as Record<string, unknown>).fixer as Record<string, unknown>).status, "no_fixes_needed");
    assert.deepEqual((selectedA.cycles as Array<Record<string, unknown>>).map((cycle) => cycle.cycleId), ["a-cycle-2", "a-cycle-1"]);
    assert.ok((selectedA.activity as Array<Record<string, unknown>>).every((event) => event.runId === "run-a"));
    assert.equal(((selectedA.recovery as Record<string, unknown>).resumedAfterInterruption), "Not recorded");

    const selectedB = await getDashboardSnapshot(runs, "run-b");
    assert.equal(selectedB.selectedRunId, "run-b");
    assert.equal(((selectedB.overview as Record<string, unknown>).completedCycles), 1);
    assert.equal(((selectedB.overview as Record<string, unknown>).outdatedPackages), 1);
    assert.equal((((selectedB.overview as Record<string, unknown>).vulnerabilities as Record<string, number>).total), 5);
    const runHistory = selectedB.runs as Array<Record<string, unknown>>;
    assert.equal(runHistory.length, 2, "run history should list run IDs separately from cycles");
    assert.deepEqual(Object.fromEntries(runHistory.map((run) => [run.runId, run.totalCycles])), { "run-a": 2, "run-b": 1 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
