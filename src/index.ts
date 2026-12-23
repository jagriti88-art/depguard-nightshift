import { createProviderFromModel, runAgent } from "@future-agi/omega-core";
import { isModelStreamInterruptedError } from "@future-agi/omega-core";
import { scanDependencies } from "./agents/scout.js";
import { runFixer } from "./agents/fixer.js";
import { runCheckpointedDepGuard } from "./durable-workflow.js";
import { runWatchScheduler } from "./watch-scheduler.js";
import path from "node:path";
import { appendFile, mkdir } from "node:fs/promises";

function targetPathFromArgs(args: string[]): string {
  const targetIndex = args.indexOf("--target");
  if (targetIndex >= 0) {
    const target = args[targetIndex + 1];
    if (!target || target.startsWith("--")) {
      throw new Error('Expected a path after "--target".');
    }
    return path.resolve(target);
  }
  const inlineTarget = args.find((arg) => arg.startsWith("--target="));
  return inlineTarget ? path.resolve(inlineTarget.slice("--target=".length)) : process.cwd();
}

const projectPath = targetPathFromArgs(process.argv.slice(2));
const args = process.argv.slice(2);
const simulateCrashAfterScout = args.includes("--simulate-crash-after") && args[args.indexOf("--simulate-crash-after") + 1] === "scout";
if (simulateCrashAfterScout && process.env.DEPGUARD_ENABLE_FAULT_INJECTION !== "1") {
  throw new Error("Fault injection is disabled. Set DEPGUARD_ENABLE_FAULT_INJECTION=1 only in an isolated test environment.");
}
const watch = args.includes("--watch");
function numericOption(name: string, fallback: number): number {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = Number(args[index + 1]);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Expected a positive number after ${name}.`);
  return value;
}
if (watch) {
  const shutdown = new AbortController();
  const onSignal = (): void => shutdown.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const summary = await runWatchScheduler({
      runsDirectory: path.join(projectPath, "runs"),
      intervalMinutes: numericOption("--interval", 30),
      durationHours: numericOption("--duration", 6),
      signal: shutdown.signal,
      executeCycle: async ({ cycleDirectory }) => {
        const result = await runCheckpointedDepGuard(projectPath, cycleDirectory, {
          scan: scanDependencies,
          fix: runFixer,
        }, { onProgress: (message) => console.log(`[${new Date().toISOString()}] ${message}`) });
        if (!result.scout) throw new Error("Cycle workflow did not produce a Scout report.");
        if (!result.fixer) throw new Error("Cycle workflow did not produce a Fixer report.");
        if (result.fixer.status === "failed") throw new Error(`Fixer failed: ${result.fixer.reason}`);
        return {
          scout: result.scout ? { outdated: Object.keys(result.scout.outdatedDependencies).length, vulnerabilities: result.scout.vulnerabilityCounts } : undefined,
          fixer: result.fixer ? { status: result.fixer.status, reason: result.fixer.reason } : undefined,
        };
      },
    });
    console.log(`Watch run ${summary.runId} ${summary.status}; cycles: ${summary.cycles}.`);
    console.log(`Logs: ${path.join(projectPath, "runs", `watch-${summary.runId}.jsonl`)}`);
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
} else {
const workflowResults = await runCheckpointedDepGuard(projectPath, path.join(projectPath, "runs"), {
  scan: scanDependencies,
  fix: runFixer,
}, {
  simulateCrashAfterScout,
  onProgress: (message) => console.log(`[${new Date().toISOString()}] ${message}`),
});
const scoutReport = workflowResults.scout;
if (!scoutReport) throw new Error("Checkpointed workflow completed without a Scout report.");
const reportPath = path.join(projectPath, "runs", "scout-report.json");
const outdatedCount = Object.keys(scoutReport.outdatedDependencies).filter((name) => name !== "error").length;

console.log("DepGuard Scout scan complete");
console.log(`Outdated packages: ${outdatedCount}`);
console.log(
  `Vulnerabilities — critical: ${scoutReport.vulnerabilityCounts.critical ?? 0}, ` +
  `high: ${scoutReport.vulnerabilityCounts.high ?? 0}, ` +
  `moderate: ${scoutReport.vulnerabilityCounts.moderate ?? 0}, ` +
  `low: ${scoutReport.vulnerabilityCounts.low ?? 0}`,
);
console.log(`Report: ${reportPath}`);

const fixerReport = workflowResults.fixer;
if (fixerReport) console.log(`Fixer: ${fixerReport.status} — ${fixerReport.reason}`);

const runLogPath = path.join(projectPath, "runs", "depguard-run.log");
await mkdir(path.dirname(runLogPath), { recursive: true });
const modelId = process.env.OMEGA_MODEL_ID;
const apiKey = process.env.GEMINI_API_KEY;

if (!modelId || !apiKey) {
  const reason = !modelId ? "OMEGA_MODEL_ID is not set" : "GEMINI_API_KEY is not set";
  const entry = `${new Date().toISOString()} AI_DEGRADED ${reason}\n`;
  await appendFile(runLogPath, entry, "utf8");
  console.warn(`AI step degraded: ${reason}. Scout report is available at ${reportPath}.`);
} else {
  try {
    const providerModelId = `google:${modelId}`;
    const provider = createProviderFromModel(providerModelId);
    const result = await runAgent(
      {
        name: "DepGuard",
        instructions: "You are DepGuard, an AI dependency maintenance assistant.",
        model: providerModelId,
        tools: [],
      },
      `Summarize this completed dependency scan report: ${JSON.stringify(scoutReport)}`,
      { providers: [provider] },
    );
    console.log("AI orchestration complete:");
    console.log(result.content);
    await appendFile(runLogPath, `${new Date().toISOString()} AI_SUCCESS\n`, "utf8");
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const kind = isModelStreamInterruptedError(error) ? "ModelStreamInterruptedError" : "Model/provider error";
    await appendFile(runLogPath, `${new Date().toISOString()} AI_DEGRADED ${kind}: ${message}\n`, "utf8");
    console.warn(`AI step degraded (${kind}); Scout completed and its report remains available at ${reportPath}.`);
  }
}

}
