import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { runCheckpointedDepGuard } from "../src/durable-workflow.js";
import type { ScoutReport } from "../src/agents/scout.js";
import type { FixerReport } from "../src/agents/fixer.js";

const scoutReport: ScoutReport = {
  scannedAt: "2026-12-22T00:00:00.000Z", projectPath: "fixture", outdatedDependencies: {},
  vulnerabilityCounts: { total: 0 }, vulnerabilities: [],
};
const fixerReport: FixerReport = {
  timestamp: "2026-12-22T00:00:00.000Z", projectPath: "fixture", status: "no_fixes_needed", reason: "none",
};

async function setup(): Promise<{ root: string; target: string; runs: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "depguard-workflow-test-"));
  const target = path.join(root, "target");
  const runs = path.join(target, "runs");
  await mkdir(runs, { recursive: true });
  return { root, target, runs };
}

test("normal completion persists checkpoint and append-only event history", async () => {
  const fixture = await setup();
  try {
    let scans = 0;
    let fixes = 0;
    await runCheckpointedDepGuard(fixture.target, fixture.runs, {
      scan: async () => { scans++; await writeFile(path.join(fixture.runs, "scout-report.json"), JSON.stringify(scoutReport)); return scoutReport; },
      fix: async () => { fixes++; return fixerReport; },
    });
    assert.equal(scans, 1);
    assert.equal(fixes, 1);
    const checkpoint = JSON.parse(await readFile(path.join(fixture.runs, "checkpoint.json"), "utf8"));
    assert.deepEqual(checkpoint.completedStepIds, ["input", "scout", "fixer", "final"]);
    assert.equal(checkpoint.checkpoint.phase, "finished");
    assert.equal((await readFile(path.join(fixture.runs, "checkpoints.jsonl"), "utf8")).trim().split(/\r?\n/).length > 1, true);
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test("restart resumes after interruption and skips the completed Scout step", async () => {
  const fixture = await setup();
  try {
    let scans = 0;
    let fixes = 0;
    const operations = {
      scan: async () => { scans++; await writeFile(path.join(fixture.runs, "scout-report.json"), JSON.stringify(scoutReport)); return scoutReport; },
      fix: async () => { fixes++; if (fixes === 1) throw new Error("simulated interruption"); return fixerReport; },
    };
    await runCheckpointedDepGuard(fixture.target, fixture.runs, operations);
    const recovered = await runCheckpointedDepGuard(fixture.target, fixture.runs, operations);
    assert.equal(scans, 1);
    assert.equal(fixes, 2);
    assert.equal(recovered.fixer?.status, "no_fixes_needed", JSON.stringify(recovered));
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test("failed Fixer report is retried from the Scout checkpoint without rescanning", async () => {
  const fixture = await setup();
  try {
    let scans = 0;
    let fixes = 0;
    const operations = {
      scan: async () => {
        scans++;
        await writeFile(path.join(fixture.runs, "scout-report.json"), JSON.stringify(scoutReport));
        return scoutReport;
      },
      fix: async () => {
        fixes++;
        return fixes === 1
          ? { ...fixerReport, status: "failed" as const, reason: "first controlled install failed" }
          : fixerReport;
      },
    };
    const first = await runCheckpointedDepGuard(fixture.target, fixture.runs, operations);
    assert.equal(first.fixer?.status, "failed");
    const recovered = await runCheckpointedDepGuard(fixture.target, fixture.runs, operations);
    assert.equal(scans, 1);
    assert.equal(fixes, 2);
    assert.equal(recovered.fixer?.status, "no_fixes_needed");
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test("reports live agent progress and makes checkpoint-based Scout skipping visible", async () => {
  const fixture = await setup();
  try {
    const progress: string[] = [];
    const operations = {
      scan: async (_path: string, onProgress?: (message: string) => void) => {
        onProgress?.("npm outdated finished.");
        await writeFile(path.join(fixture.runs, "scout-report.json"), JSON.stringify(scoutReport));
        return scoutReport;
      },
      fix: async () => fixerReport,
    };
    await runCheckpointedDepGuard(fixture.target, fixture.runs, operations, { onProgress: (message) => progress.push(message) });
    assert.ok(progress.includes("Scout started."));
    assert.ok(progress.includes("Scout: npm outdated finished."));
    assert.ok(progress.includes("Fixer started in an isolated temporary workspace."));
    assert.ok(progress.some((message) => message.startsWith("Omega checkpoint persisted")));

    const resumedProgress: string[] = [];
    await runCheckpointedDepGuard(fixture.target, fixture.runs, operations, { onProgress: (message) => resumedProgress.push(message) });
    assert.ok(resumedProgress.some((message) => message.includes("Scout is already complete and will be skipped")));
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test("finished workflow skips every completed step on later startup", async () => {
  const fixture = await setup();
  try {
    let calls = 0;
    const ops = { scan: async () => { calls++; return scoutReport; }, fix: async () => { calls++; return fixerReport; } };
    await runCheckpointedDepGuard(fixture.target, fixture.runs, ops);
    await runCheckpointedDepGuard(fixture.target, fixture.runs, ops);
    assert.equal(calls, 2);
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test("corrupt atomic checkpoint recovers from last valid JSONL event", async () => {
  const fixture = await setup();
  try {
    let calls = 0;
    const ops = { scan: async () => { calls++; return scoutReport; }, fix: async () => { calls++; return fixerReport; } };
    await runCheckpointedDepGuard(fixture.target, fixture.runs, ops);
    await writeFile(path.join(fixture.runs, "checkpoint.json"), "{ partial");
    const output = await runCheckpointedDepGuard(fixture.target, fixture.runs, ops);
    assert.equal(calls, 2);
    assert.equal(output.scout?.projectPath, "fixture");
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test("separate processes recover after Scout and keep target checkpoints isolated", async () => {
  const fixture = await setup();
  const targetB = path.join(fixture.root, "target-b");
  const child = path.resolve("test/fixtures/durable-process-child.ts");
  const runChild = (target: string, stats: string, crash: boolean, enabled = true) => new Promise<number>((resolve, reject) => {
    const args = ["--import", "tsx", child, target, "run", stats, ...(crash ? ["--simulate-crash-after", "scout"] : [])];
    const proc = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, ...(enabled ? { DEPGUARD_ENABLE_FAULT_INJECTION: "1" } : {}) },
      windowsHide: true,
      shell: false,
    });
    proc.once("error", reject);
    proc.once("close", (code) => resolve(code ?? -1));
  });
  try {
    await mkdir(targetB, { recursive: true });
    const statsA = path.join(fixture.root, "stats-a.json");
    const statsB = path.join(fixture.root, "stats-b.json");
    assert.equal(await runChild(fixture.target, statsA, true), 86);
    const afterCrash = JSON.parse(await readFile(statsA, "utf8")) as { scout: number; fixer: number };
    assert.deepEqual(afterCrash, { scout: 1, fixer: 0 });
    const firstCheckpoint = JSON.parse(await readFile(path.join(fixture.runs, "checkpoint.json"), "utf8"));
    assert.equal(firstCheckpoint.projectPath, fixture.target);
    assert.ok(firstCheckpoint.completedStepIds.includes("scout"));
    assert.ok((await readFile(path.join(fixture.runs, "checkpoints.jsonl"), "utf8")).includes('"scout"'));

    assert.equal(await runChild(fixture.target, statsA, false), 0);
    const afterRestart = JSON.parse(await readFile(statsA, "utf8")) as { scout: number; fixer: number };
    assert.deepEqual(afterRestart, { scout: 1, fixer: 1 });
    const resumed = JSON.parse(await readFile(path.join(fixture.runs, "result.json"), "utf8"));
    assert.equal(resumed.scout.projectPath, fixture.target);
    assert.equal(resumed.fixer.projectPath, fixture.target);

    assert.equal(await runChild(targetB, statsB, false), 0);
    const checkpointB = JSON.parse(await readFile(path.join(targetB, "runs", "checkpoint.json"), "utf8"));
    assert.equal(checkpointB.projectPath, targetB);
    assert.notEqual(checkpointB.projectPath, firstCheckpoint.projectPath);
    assert.equal(JSON.parse(await readFile(statsB, "utf8")).scout, 1);
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});
