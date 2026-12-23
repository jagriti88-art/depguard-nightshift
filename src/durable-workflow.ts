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
  scan: (projectPath: string) => Promise<ScoutReport>;
  fix: (projectPath: string, report: ScoutReport) => Promise<FixerReport>;
}

export interface WorkflowFaultInjection {
  /** Test-only hard exit after the Scout checkpoint has been durably written. */
  readonly simulateCrashAfterScout?: boolean;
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
  return candidates.reverse().find((entry) => entry.workflowId === workflowId && entry.projectPath === projectPath);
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
  const scoutTool: ToolDefinition = {
    name: "depguard_scout",
    description: "Run the read-only dependency scan for the target project.",
    inputSchema: { type: "object", properties: { projectPath: { type: "string" } }, required: ["projectPath"] },
    annotations: { readOnly: true, idempotent: true },
    execute: async (input) => {
      const report = await operations.scan(String(input.projectPath));
      results = { ...results, scout: report };
      await mkdir(path.join(resolvedProject, "runs"), { recursive: true });
      await writeFile(path.join(resolvedProject, "runs", "scout-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
      return report as unknown as JsonValue;
    },
  };
  const fixerTool: ToolDefinition = {
    name: "depguard_fixer",
    description: "Run isolated dependency maintenance from the saved Scout report.",
    inputSchema: { type: "object", properties: { projectPath: { type: "string" } }, required: ["projectPath"] },
    annotations: { idempotent: true },
    execute: async (input) => {
      const report = JSON.parse(await readFile(path.join(resolvedProject, "runs", "scout-report.json"), "utf8")) as ScoutReport;
      const fixed = await operations.fix(String(input.projectPath), report);
      results = { ...results, fixer: fixed };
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
