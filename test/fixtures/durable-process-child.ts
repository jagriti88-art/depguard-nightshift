import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { runCheckpointedDepGuard } from "../../src/durable-workflow.js";
import type { ScoutReport } from "../../src/agents/scout.js";
import type { FixerReport } from "../../src/agents/fixer.js";

const [target, mode, statsFile, ...flags] = process.argv.slice(2);
if (!target || !mode || !statsFile) throw new Error("Expected target, mode, and stats file arguments.");
const crashRequested = flags.includes("--simulate-crash-after") && flags[flags.indexOf("--simulate-crash-after") + 1] === "scout";
if (crashRequested && process.env.DEPGUARD_ENABLE_FAULT_INJECTION !== "1") throw new Error("Fault injection disabled.");

interface Stats { scout: number; fixer: number }
async function saveStats(update: Partial<Stats>): Promise<Stats> {
  let current: Stats = { scout: 0, fixer: 0 };
  try { current = JSON.parse(await readFile(statsFile, "utf8")) as Stats; } catch { /* initial process */ }
  const next = { ...current, ...update };
  await writeFile(statsFile, JSON.stringify(next));
  return next;
}

const result = await runCheckpointedDepGuard(target, path.join(target, "runs"), {
  scan: async (projectPath): Promise<ScoutReport> => {
    let prior: Stats = { scout: 0, fixer: 0 };
    try { prior = JSON.parse(await readFile(statsFile, "utf8")) as Stats; } catch { /* first scan */ }
    const stats = await saveStats({ scout: prior.scout + 1 });
    const report: ScoutReport = {
      scannedAt: new Date().toISOString(), projectPath, outdatedDependencies: {},
      vulnerabilityCounts: { total: 0 }, vulnerabilities: [],
    };
    await writeFile(path.join(projectPath, "runs", "scout-report.json"), JSON.stringify(report));
    return { ...report, vulnerabilityCounts: { ...report.vulnerabilityCounts, total: stats.scout * 0 } };
  },
  fix: async (projectPath, report): Promise<FixerReport> => {
    const current = JSON.parse(await readFile(statsFile, "utf8")) as Stats;
    await saveStats({ fixer: current.fixer + 1 });
    if (report.projectPath !== projectPath) throw new Error("Fixer received a report for the wrong target.");
    return { timestamp: new Date().toISOString(), projectPath, status: "no_fixes_needed", reason: "fixture" };
  },
}, { simulateCrashAfterScout: crashRequested });

await writeFile(path.join(target, "runs", "result.json"), JSON.stringify(result));
