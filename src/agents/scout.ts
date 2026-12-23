import { execFile } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { npmInvocation } from "../npm-process.js";

const execFileAsync = promisify(execFile);

export interface OutdatedDependency {
  current: string;
  wanted: string;
  latest: string;
  dependent: string;
  location: string;
  packageType?: string;
}

export interface VulnerabilityDetail {
  name: string;
  severity: string;
  isDirect: boolean;
  via: unknown[];
  range: string;
  nodes: string[];
  fixAvailable: unknown;
}

export interface ScoutReport {
  scannedAt: string;
  projectPath: string;
  outdatedDependencies: Record<string, OutdatedDependency>;
  vulnerabilityCounts: Record<string, number>;
  vulnerabilities: VulnerabilityDetail[];
}

interface ProcessOutput {
  stdout: string;
  stderr: string;
}

async function runNpm(args: string[], cwd: string): Promise<ProcessOutput> {
  try {
    const invocation = await npmInvocation(args);
    const result = await execFileAsync(invocation.command, invocation.args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: result.stdout, stderr: result.stderr };
  } catch (error: unknown) {
    // npm outdated exits 1 when it found outdated packages; npm audit exits 1 for findings.
    if (typeof error === "object" && error !== null && "stdout" in error && "stderr" in error) {
      return { stdout: String(error.stdout), stderr: String(error.stderr) };
    }
    throw error;
  }
}

function parseJson<T>(output: string, command: string): T {
  try {
    return JSON.parse(output) as T;
  } catch {
    throw new Error(`${command} did not return valid JSON.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function scanDependencies(
  projectPath: string,
  onProgress?: (message: string) => void,
): Promise<ScoutReport> {
  const resolvedProjectPath = path.resolve(projectPath);
  try {
    await access(path.join(resolvedProjectPath, "package.json"));
  } catch {
    throw new Error(`No package.json found in ${resolvedProjectPath}.`);
  }

  onProgress?.("Running npm outdated --json.");
  const outdatedOutput = await runNpm(["outdated", "--json"], resolvedProjectPath);
  onProgress?.("Running npm audit --json.");
  const auditOutput = await runNpm(["audit", "--json"], resolvedProjectPath);
  const outdatedRaw = parseJson<unknown>(outdatedOutput.stdout || "{}", "npm outdated");
  const auditRaw = parseJson<unknown>(auditOutput.stdout || "{}", "npm audit");
  const outdatedDependencies = isRecord(outdatedRaw)
    ? outdatedRaw as Record<string, OutdatedDependency>
    : {};

  const metadata = isRecord(auditRaw) && isRecord(auditRaw.metadata) ? auditRaw.metadata : {};
  const countsRaw = isRecord(metadata.vulnerabilities) ? metadata.vulnerabilities : {};
  const vulnerabilityCounts: Record<string, number> = {};
  for (const severity of ["info", "low", "moderate", "high", "critical", "total"]) {
    const count = countsRaw[severity];
    vulnerabilityCounts[severity] = typeof count === "number" ? count : 0;
  }

  const vulnerabilitiesRaw = isRecord(auditRaw) && isRecord(auditRaw.vulnerabilities)
    ? auditRaw.vulnerabilities
    : {};
  const vulnerabilities = Object.entries(vulnerabilitiesRaw).map(([name, value]): VulnerabilityDetail => {
    const item = isRecord(value) ? value : {};
    return {
      name,
      severity: typeof item.severity === "string" ? item.severity : "unknown",
      isDirect: item.isDirect === true,
      via: Array.isArray(item.via) ? item.via : [],
      range: typeof item.range === "string" ? item.range : "",
      nodes: Array.isArray(item.nodes) ? item.nodes.filter((node): node is string => typeof node === "string") : [],
      fixAvailable: item.fixAvailable ?? false,
    };
  });

  const report: ScoutReport = {
    scannedAt: new Date().toISOString(),
    projectPath: resolvedProjectPath,
    outdatedDependencies,
    vulnerabilityCounts,
    vulnerabilities,
  };
  const outputPath = path.join(resolvedProjectPath, "runs", "scout-report.json");
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  onProgress?.(`Scan report saved to ${outputPath}.`);
  return report;
}
