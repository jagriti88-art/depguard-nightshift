import { AgentWorkflowRunner, defineWorkflow, toolStep, OmegaRuntime, ToolRegistry, type ToolDefinition, type AgentWorkflowCheckpoint, type JsonValue } from "@future-agi/omega-core";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ScoutReport } from "./agents/scout.js";
import type { FixerReport } from "./agents/fixer.js";

export interface DepGuardWorkflowResults {
  scout?: ScoutReport;
  fixer?: FixerReport;
}

interface DurableSnapshot {
  version: 1;
  workflowId: string;
  projectPath: string;
  checkpoint: AgentWorkflowCheckpoint;
  completedStepIds: string[];
  results: DepGuardWorkflowResults;
}

export interface WorkflowOperations {
  scan: (projectPath: string, onProgress?: (message: string) => void) => Promise<ScoutReport>;
  fix: (projectPath: string, report: ScoutReport, onProgress?: (message: string) => void) => Promise<FixerReport>;
}

export interface WorkflowFaultInjection {
  /** Test-only hard exit after the Scout checkpoint has been durably written. */
  readonly simulateCrashAfterScout?: boolean;
  readonly onProgress?: (message: string) => void;
}

function validSnapshot(value: unknown): value is DurableSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<DurableSnapshot>;
  return candidate.version === 1 && typeof candidate.workflowId === "string"
    && typeof candidate.projectPath === "string" && Array.isArray(candidate.completedStepIds)
    && typeof candidate.results === "object" && candidate.results !== null
    && typeof candidate.checkpoint === "object" && candidate.checkpoint !== null
    && Array.isArray(candidate.checkpoint.completedNodeIds);
}

async function loadLastSnapshot(checkpointFile: string, eventsFile: string, workflowId: string, projectPath: string): Promise<DurableSnapshot | undefined> {
  const candidates: DurableSnapshot[] = [];
  try {
    const parsed: unknown = JSON.parse(await readFile(checkpointFile, "utf8"));
    if (validSnapshot(parsed)) candidates.push(parsed);
  } catch { /* damaged/partial atomic checkpoint is recovered from event history */ }
  try {
    const lines = (await readFile(eventsFile, "utf8")).split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (validSnapshot(parsed)) candidates.push(parsed);
      } catch { /* skip incomplete or corrupt event lines */ }
    }
  } catch { /* first run */ }
  const scoped = candidates.filter((entry) => entry.workflowId === workflowId && entry.projectPath === projectPath);
  const latest = scoped.at(-1);
  if (latest?.results.fixer?.status === "failed" && latest.completedStepIds.includes("fixer")) {
    // A failed Fixer report is a completed tool invocation, but not completed
    // maintenance. Resume from the durable Scout checkpoint so the scan is
    // reused and Fixer gets another controlled attempt.
    const retryCheckpoint = [...scoped].reverse().find((entry) =>
      entry.completedStepIds.includes("scout")
      && !entry.completedStepIds.includes("fixer")
      && entry.results.scout !== undefined,
    );
    if (retryCheckpoint) return retryCheckpoint;
  }
  return latest;
}

export async function runCheckpointedDepGuard(
  projectPath: string,
  runDirectory: string,
  operations: WorkflowOperations,
  faultInjection: WorkflowFaultInjection = {},
): Promise<DepGuardWorkflowResults> {
  const resolvedProject = path.resolve(projectPath);
  const checkpointFile = path.join(runDirectory, "checkpoint.json");
  const eventsFile = path.join(runDirectory, "checkpoints.jsonl");
  const workflowId = "depguard-maintenance-v1";
  const recovered = await loadLastSnapshot(checkpointFile, eventsFile, workflowId, resolvedProject);
  let results: DepGuardWorkflowResults = recovered?.results ?? {};
  const progress = faultInjection.onProgress;
  if (recovered?.completedStepIds.includes("scout")) progress?.("Omega resumed from checkpoint; Scout is already complete and will be skipped.");
  if (recovered?.completedStepIds.includes("fixer")) progress?.("Omega resumed from checkpoint; Fixer is already complete and will be skipped.");
  const scoutTool: ToolDefinition = {
    name: "depguard_scout",
    description: "Run the read-only dependency scan for the target project.",
    inputSchema: { type: "object", properties: { projectPath: { type: "string" } }, required: ["projectPath"] },
    annotations: { readOnly: true, idempotent: true },
    execute: async (input) => {
      progress?.("Scout started.");
      const report = await operations.scan(String(input.projectPath), (message) => progress?.(`Scout: ${message}`));
      results = { ...results, scout: report };
      await mkdir(path.join(resolvedProject, "runs"), { recursive: true });
      await writeFile(path.join(resolvedProject, "runs", "scout-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
      progress?.(`Scout completed: ${Object.keys(report.outdatedDependencies).length} outdated package(s), ${report.vulnerabilityCounts.total ?? 0} vulnerability(ies).`);
      return report as unknown as JsonValue;
    },
  };
  const fixerTool: ToolDefinition = {
    name: "depguard_fixer",
    description: "Run isolated dependency maintenance from the saved Scout report.",
    inputSchema: { type: "object", properties: { projectPath: { type: "string" } }, required: ["projectPath"] },
    annotations: { idempotent: true },
    execute: async (input) => {
      progress?.("Fixer started in an isolated temporary workspace.");
      const report = JSON.parse(await readFile(path.join(resolvedProject, "runs", "scout-report.json"), "utf8")) as ScoutReport;
      const fixed = await operations.fix(String(input.projectPath), report, (message) => progress?.(`Fixer: ${message}`));
      results = { ...results, fixer: fixed };
      progress?.(`Fixer ${fixed.status}: ${fixed.reason}`);
      return fixed as unknown as JsonValue;
    },
  };
  const workflow = defineWorkflow({
    id: workflowId,
    name: "DepGuard dependency maintenance",
    steps: [
      toolStep("scout", scoutTool, { arguments: { projectPath: resolvedProject } }),
      toolStep("fixer", fixerTool, { arguments: { projectPath: resolvedProject } }),
    ],
  });
  if (recovered?.checkpoint.phase === "finished") return recovered.results;
  await mkdir(runDirectory, { recursive: true });
  const persist = async (checkpoint: AgentWorkflowCheckpoint): Promise<void> => {
    const ids = [...checkpoint.completedNodeIds];
    const snapshot: DurableSnapshot = { version: 1, workflowId, projectPath: resolvedProject, checkpoint, completedStepIds: ids, results };
    await appendFile(eventsFile, `${JSON.stringify(snapshot)}\n`, "utf8");
    const temporary = `${checkpointFile}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    await rename(temporary, checkpointFile);
    progress?.(`Omega checkpoint persisted (${ids.join(", ")}).`);
    if (faultInjection.simulateCrashAfterScout && ids.includes("scout") && !ids.includes("fixer")) {
      // Both the append-only event and atomic checkpoint replacement have completed.
      process.exit(86);
    }
  };
  const tools = new ToolRegistry().register(scoutTool).register(fixerTool);
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), journal: false, durability: "sync", onCheckpoint: persist });
  const input = { input: { projectPath: resolvedProject } };
  const output = recovered
    ? await runner.resume(workflow.workflow, input, { checkpoint: recovered.checkpoint })
    : await runner.run(workflow.workflow, input);
  const scout = output.steps.find((step) => step.nodeId === "scout" && step.status === "succeeded")?.output;
  const fixer = output.steps.find((step) => step.nodeId === "fixer" && step.status === "succeeded")?.output;
  if (scout && typeof scout === "object") results = { ...results, scout: unwrapToolOutput(scout) as ScoutReport };
  if (fixer && typeof fixer === "object") results = { ...results, fixer: unwrapToolOutput(fixer) as FixerReport };
  return results;
}

function unwrapToolOutput(value: object): unknown {
  if ("content" in value && typeof value.content === "object" && value.content !== null) return value.content;
  return value;
}
