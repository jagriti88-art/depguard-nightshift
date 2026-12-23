import { execFile, spawn } from "node:child_process";
import { access, cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ScoutReport } from "./scout.js";
import { npmInvocation } from "../npm-process.js";

const execFileAsync = promisify(execFile);

export interface FixerReport {
  timestamp: string;
  projectPath: string;
  status: "no_fixes_needed" | "completed" | "failed";
  reason: string;
  isolatedWorkspace?: string;
  tirionExitCode?: number;
  tirionOutput?: string;
  tirionStatus?: "succeeded" | "failed";
  fallbackInstallStatus?: "succeeded" | "failed";
  fallbackExitCode?: number;
  verificationStatus?: "succeeded" | "failed";
  validation?: { tests: string; build: string };
  verifiedVersions?: Record<string, { packageJson: string; lockfile: string; installed: string }>;
}

function countOutdated(report: ScoutReport): number {
  return Object.keys(report.outdatedDependencies).filter((name) => name !== "error").length;
}

async function locateTirion(): Promise<string> {
  const configured = process.env.TIRION_PATH?.trim();
  const candidates: string[] = [];
  const windows = process.platform === "win32";
  const addCandidate = (value: string): void => {
    if (windows && !path.extname(value)) {
      candidates.push(`${value}.exe`, `${value}.cmd`, value);
    } else {
      candidates.push(value);
    }
  };
  if (configured) {
    try {
      const stat = await import("node:fs/promises").then(({ stat }) => stat(configured));
      if (stat.isDirectory()) {
        for (const name of windows ? ["tirion.exe", "tirion.cmd", "tirion"] : ["tirion"]) {
          candidates.push(path.join(configured, name));
        }
      } else addCandidate(configured);
    } catch {
      addCandidate(configured);
    }
  }
  for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of windows ? ["tirion.exe", "tirion.cmd", "tirion"] : ["tirion"]) {
      candidates.push(path.join(directory, name));
    }
  }
  for (const candidate of candidates) {
    try {
      await access(candidate);
      if (candidate.toLowerCase().endsWith(".cmd") || candidate.toLowerCase().endsWith(".bat")) continue;
      return candidate;
    } catch {
      // Try the next explicit path or PATH entry.
    }
  }
  throw new Error("Tirion executable not found. Set TIRION_PATH to tirion.exe or add its folder to PATH.");
}

export async function runFixer(
  projectPath: string,
  scoutReport: ScoutReport,
  onProgress?: (message: string) => void,
): Promise<FixerReport> {
  const resolvedPath = path.resolve(projectPath);
  const timestamp = new Date().toISOString();
  const reportPath = path.join(resolvedPath, "runs", `fixer-report-${timestamp.replace(/[:.]/g, "-")}.json`);
  const hasIssues = countOutdated(scoutReport) > 0 || (scoutReport.vulnerabilityCounts.total ?? 0) > 0;
  const result: FixerReport = {
    timestamp,
    projectPath: resolvedPath,
    status: "no_fixes_needed",
    reason: "No outdated dependencies or vulnerabilities were reported; Tirion was not invoked.",
  };
  if (!hasIssues) {
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
    onProgress?.("No dependency changes are needed; Tirion was skipped.");
    return result;
  }

  let temporaryRoot: string | undefined;
  const buildProvider = process.env.TIRION_BUILD_PROVIDER?.trim() || "google";
  const buildModel = process.env.TIRION_BUILD_MODEL?.trim() || "gemini-3.5-flash-lite";
  try {
    onProgress?.("Preparing an isolated temporary workspace.");
    const tirion = await locateTirion();
    // Version reporting is optional; don't block a valid invocation if this check fails.
    try {
      await execFileAsync(tirion, ["--version"], { timeout: 10_000, windowsHide: true });
    } catch {
      // Actual run below provides authoritative diagnostics.
    }
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "depguard-fixer-"));
    const isolatedWorkspace = path.join(temporaryRoot, "project");
    await cp(resolvedPath, isolatedWorkspace, {
      recursive: true,
      filter: (source) => ![".git", "runs"].includes(path.basename(source)),
    });
    await configureScopedLifecycleAllowlist(isolatedWorkspace);
    const manifestSnapshots = await preserveWorkspaceManifestSnapshots(
      isolatedWorkspace,
      path.join(temporaryRoot, "manifest-snapshots"),
    );
    const inputPath = path.join(temporaryRoot, "scout-report.json");
    await writeFile(inputPath, JSON.stringify(scoutReport, null, 2), "utf8");
    const outdated = Object.entries(scoutReport.outdatedDependencies)
      .filter(([name]) => name !== "error");
    const requiredInstalls = outdated.map(([name, info]) => `npm install ${name}@${info.latest} --save-exact`).join("\n");
    const verifyCommands = outdated.map(([name]) => `npm ls ${name} --depth=0, then inspect package-lock.json`).join("\n");
    const prompt = `Read the Scout report at ${inputPath}. Work ONLY in this isolated temporary workspace. For every outdated package, run the exact npm install command below, using the version shown in Scout's latest field:
${requiredInstalls}
These commands must update BOTH package.json and package-lock.json. Do not edit only one file. Then run each verification command:
${verifyCommands}
On Windows, do NOT invoke npm.ps1 or run npm through PowerShell. Execute npm.cmd directly with an argument array, or use node.exe with the resolved npm-cli.js path. If your npm command fails or is blocked by PowerShell policy, report the exact failure and stop; DepGuard will perform a controlled fallback npm install in this same isolated workspace. Inspect package.json and package-lock.json and confirm both declare/resolve each package at exactly the Scout latest version. Never modify the original target project. Preserve project behavior. Report exact versions, commands, verification output, and concerns. Do not publish, push, or merge.`;

    onProgress?.(`Starting Tirion Build with ${buildProvider}/${buildModel} (600-second worker timeout).`);
    let stdout = "";
    let exitCode = 0;
    try {
      const response = await runTirionStreaming(tirion, [
        "--cd", isolatedWorkspace,
        "--mode", "build",
        "--build-provider-profile", buildProvider,
        "--build-base-model", buildModel,
        "--allow-network",
        "--prompt", prompt,
        "--timeout", "600",
      ], isolatedWorkspace, (line) => onProgress?.(line), 610_000);
      stdout = response.stdout;
      exitCode = response.exitCode;
      result.tirionOutput = redactCredentials([response.stdout, response.stderr].filter(Boolean).join("\n"));
      result.tirionStatus = tirionOutputShowsCommandFailure(response.stdout, response.stderr) ? "failed" : "succeeded";
      if (result.tirionStatus === "failed") {
        result.reason = "Tirion exited successfully, but its output records a failed command; DepGuard will attempt controlled npm installation in the isolated workspace.";
      }
    } catch (error: unknown) {
      const e = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string; killed?: boolean };
      stdout = e.stdout ?? "";
      const parsedCode = typeof e.code === "number" ? e.code : Number(e.code);
      exitCode = Number.isFinite(parsedCode) ? parsedCode : e.killed ? 143 : 1;
      result.tirionExitCode = exitCode;
      result.tirionOutput = redactCredentials([e.stderr, e.stdout].filter(Boolean).join("\n").slice(-5000));
      result.tirionStatus = "failed";
      if (exitCode !== 0) {
        const detail = redactCredentials(e.stderr?.trim().slice(-1500) ?? "");
        result.reason = `Tirion failed with exit code ${exitCode}; DepGuard will attempt controlled npm installation in the isolated workspace.${detail ? ` ${detail}` : ""}`;
      }
    }

    // Tirion edits are untrusted until both JSON manifests parse. Repair any
    // malformed file from the isolated pre-worker snapshot before npm runs.
    await restoreInvalidWorkspaceManifests(isolatedWorkspace, manifestSnapshots);

    // A clean Tirion result can complete without reinstalling. Tool errors or
    // a strict version mismatch trigger the controlled exact-version fallback.
    let verifiedVersions: FixerReport["verifiedVersions"];
    if (result.tirionStatus === "succeeded") {
      try {
        verifiedVersions = await verifyDependencyUpdates(isolatedWorkspace, scoutReport);
        result.verificationStatus = "succeeded";
      } catch (error: unknown) {
        result.verificationStatus = "failed";
        onProgress?.(`Tirion's dependency update did not pass strict verification; fallback will run. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!verifiedVersions) {
      onProgress?.("Running controlled exact-version npm fallback and strict manifest, lockfile, and installed-version checks.");
      const fallback = await runControlledFallback(isolatedWorkspace, scoutReport);
      result.fallbackInstallStatus = fallback.installStatus;
      result.fallbackExitCode = fallback.installStatus === "succeeded" ? 0 : 1;
      if (fallback.installStatus === "failed") throw new Error(`Controlled fallback installation failed: ${fallback.error}`);
      if (!fallback.verifiedVersions) {
        result.verificationStatus = "failed";
        throw new Error(fallback.error ?? "Dependency verification did not complete.");
      }
      verifiedVersions = fallback.verifiedVersions;
      result.verificationStatus = "succeeded";
    }
    const validation = await validateAvailableScripts(isolatedWorkspace);
    const { tests, build } = validation;
    result.isolatedWorkspace = isolatedWorkspace;
    result.validation = validation;
    if (isValidationFailure(tests) || isValidationFailure(build)) {
      throw new Error(`Validation failed. tests=${tests}; build=${build}`);
    }
    const completion = evaluateFixerCompletion({
      tirionStatus: result.tirionStatus,
      ...(result.fallbackInstallStatus ? { fallbackInstallStatus: result.fallbackInstallStatus } : {}),
      ...(result.verificationStatus ? { verificationStatus: result.verificationStatus } : {}),
      validationPassed: true,
    });
    result.status = completion.status;
    onProgress?.("Dependency verification succeeded; available tests and build checks finished.");
    result.reason = completion.reason || stdout.trim();
    result.isolatedWorkspace = isolatedWorkspace;
    result.tirionExitCode = exitCode;
    result.validation = validation;
    result.verifiedVersions = verifiedVersions;
  } catch (error: unknown) {
    result.status = "failed";
    result.reason = redactCredentials(error instanceof Error ? error.message : String(error));
    onProgress?.(`Fixer failed: ${result.reason}`);
    if (temporaryRoot && !result.tirionOutput) {
      try {
        const files = await import("node:fs/promises");
        const entries = await files.readdir(temporaryRoot);
        const logs: string[] = [];
        for (const entry of entries) {
          if (entry.toLowerCase().includes("tirion") && entry.toLowerCase().endsWith(".log")) {
            logs.push(await files.readFile(path.join(temporaryRoot, entry), "utf8"));
          }
        }
        if (logs.length) result.tirionOutput = redactCredentials(logs.join("\n").slice(-20_000));
      } catch {
        // Preserve the primary verification error if optional diagnostics cannot be read.
      }
    }
  }

  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  return result;
}

export interface FixerCompletionInput {
  tirionStatus: "succeeded" | "failed";
  fallbackInstallStatus?: "succeeded" | "failed";
  verificationStatus?: "succeeded" | "failed";
  validationPassed: boolean;
}

export function evaluateFixerCompletion(input: FixerCompletionInput): {
  status: "completed" | "failed";
  reason: string;
} {
  if (input.fallbackInstallStatus === "failed") {
    return { status: "failed", reason: "Controlled fallback installation failed." };
  }
  if (input.verificationStatus !== "succeeded") {
    return { status: "failed", reason: "Strict dependency verification did not succeed." };
  }
  if (!input.validationPassed) {
    return { status: "failed", reason: "Available tests or build validation failed." };
  }
  if (input.tirionStatus === "failed" && input.fallbackInstallStatus !== "succeeded") {
    return { status: "failed", reason: "Tirion failed and controlled fallback did not succeed." };
  }
  if (input.tirionStatus === "failed") {
    return {
      status: "completed",
      reason: "Tirion encountered tool errors, but controlled fallback installation and dependency verification succeeded.",
    };
  }
  if (input.fallbackInstallStatus === "succeeded") {
    return { status: "completed", reason: "Controlled fallback installation and dependency verification succeeded." };
  }
  return { status: "completed", reason: "Tirion completed and dependency verification succeeded." };
}

export interface TirionProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface WorkspaceManifestSnapshots {
  packageJson: string;
  packageLock?: string;
  packageLockExisted: boolean;
}

function parseJsonObject(contents: string, fileLabel: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (error: unknown) {
    throw new Error(`${fileLabel} is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${fileLabel} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

/** Save validated pre-Tirion copies inside the Fixer temporary root. */
export async function preserveWorkspaceManifestSnapshots(
  workspace: string,
  snapshotDirectory: string,
): Promise<WorkspaceManifestSnapshots> {
  const packageJson = await readFile(path.join(workspace, "package.json"), "utf8");
  parseJsonObject(packageJson, "package.json");
  const lockPath = path.join(workspace, "package-lock.json");
  let packageLock: string | undefined;
  try {
    packageLock = await readFile(lockPath, "utf8");
    parseJsonObject(packageLock, "package-lock.json");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(snapshotDirectory, { recursive: true });
  await writeFile(path.join(snapshotDirectory, "package.json"), packageJson, "utf8");
  if (packageLock !== undefined) await writeFile(path.join(snapshotDirectory, "package-lock.json"), packageLock, "utf8");
  return {
    packageJson,
    ...(packageLock === undefined ? {} : { packageLock }),
    packageLockExisted: packageLock !== undefined,
  };
}

/** Restore only malformed manifests; preserve valid Tirion edits for fallback reconciliation. */
export async function restoreInvalidWorkspaceManifests(
  workspace: string,
  snapshots: WorkspaceManifestSnapshots,
): Promise<{ packageJsonRestored: boolean; packageLockRestored: boolean }> {
  const packageJsonPath = path.join(workspace, "package.json");
  let packageJsonRestored = false;
  try {
    parseJsonObject(await readFile(packageJsonPath, "utf8"), "package.json");
  } catch {
    await writeFile(`${packageJsonPath}.${process.pid}.restore`, snapshots.packageJson, "utf8");
    await rename(`${packageJsonPath}.${process.pid}.restore`, packageJsonPath);
    packageJsonRestored = true;
  }

  const lockPath = path.join(workspace, "package-lock.json");
  let packageLockRestored = false;
  try {
    parseJsonObject(await readFile(lockPath, "utf8"), "package-lock.json");
  } catch {
    if (snapshots.packageLockExisted && snapshots.packageLock !== undefined) {
      await writeFile(`${lockPath}.${process.pid}.restore`, snapshots.packageLock, "utf8");
      await rename(`${lockPath}.${process.pid}.restore`, lockPath);
    } else {
      await rm(lockPath, { force: true });
    }
    packageLockRestored = true;
  }
  return { packageJsonRestored, packageLockRestored };
}

/** Stream Tirion's line output while retaining complete bounded diagnostics for the report. */
export function runTirionStreaming(
  command: string,
  args: string[],
  cwd: string,
  onOutput: (line: string) => void,
  timeoutMs = 610_000,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TirionProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, windowsHide: true, shell: false, env: npmChildEnvironment(env) });
    let stdout = "";
    let stderr = "";
    let stdoutPending = "";
    let stderrPending = "";
    let timedOut = false;
    let tooLarge = false;
    let spawnError: Error | undefined;
    const maxBuffer = 10 * 1024 * 1024;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const emitLines = (stream: "stdout" | "stderr", chunk: string, final = false): void => {
      const pending = stream === "stdout" ? stdoutPending : stderrPending;
      const combined = pending + chunk;
      const lines = combined.split(/\r?\n/);
      const remainder = final ? "" : lines.pop() ?? "";
      if (stream === "stdout") stdoutPending = remainder;
      else stderrPending = remainder;
      for (const line of lines) if (line) onOutput(redactCredentials(`Tirion ${stream}: ${line}`));
      if (final && remainder) onOutput(redactCredentials(`Tirion ${stream}: ${remainder}`));
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      emitLines("stdout", chunk);
      if (stdout.length + stderr.length > maxBuffer) {
        tooLarge = true;
        child.kill();
      }
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      emitLines("stderr", chunk);
      if (stdout.length + stderr.length > maxBuffer) {
        tooLarge = true;
        child.kill();
      }
    });
    child.once("error", (error) => { spawnError = error; });
    child.once("close", (code) => {
      clearTimeout(timer);
      emitLines("stdout", "", true);
      emitLines("stderr", "", true);
      if (timedOut || tooLarge || spawnError || code !== 0) {
        const error = new Error(timedOut ? `Tirion timed out after ${timeoutMs} ms.`
          : tooLarge ? `Tirion output exceeded ${maxBuffer} bytes.`
          : spawnError?.message ?? `Tirion exited with code ${String(code)}.`) as Error & {
            stdout: string; stderr: string; code: number | string;
          };
        error.stdout = stdout;
        error.stderr = stderr;
        error.code = timedOut ? "ETIMEDOUT" : tooLarge ? "MAXBUFFER" : code ?? "SPAWN_ERROR";
        reject(error);
      } else resolve({ stdout, stderr, exitCode: code });
    });
  });
}

export async function verifyDependencyUpdates(
  workspace: string,
  report: ScoutReport,
  installedVersionLookup: (workspace: string, packageName: string) => Promise<string> = lookupInstalledVersion,
): Promise<Record<string, { packageJson: string; lockfile: string; installed: string }>> {
  const packageJson = JSON.parse(await readFile(path.join(workspace, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const lock = JSON.parse(await readFile(path.join(workspace, "package-lock.json"), "utf8")) as {
    packages?: Record<string, { version?: string }>;
    dependencies?: Record<string, { version?: string }>;
  };
  const verified: Record<string, { packageJson: string; lockfile: string; installed: string }> = {};
  for (const [name, info] of Object.entries(report.outdatedDependencies)) {
    if (name === "error") continue;
    const spec = packageJson.dependencies?.[name] ?? packageJson.devDependencies?.[name];
    const lockVersion = lock.packages?.[`node_modules/${name}`]?.version ?? lock.dependencies?.[name]?.version;
    if (!spec || !lockVersion) throw new Error(`Updated dependency ${name} is missing from package.json or lockfile.`);
    const expectedVersion = info.latest;
    const specVersion = spec.replace(/^[~^]/, "");
    if (specVersion !== expectedVersion || lockVersion !== expectedVersion) {
      throw new Error(`Dependency ${name} update was not verified: package.json=${spec}, lockfile=${lockVersion}, expected=${expectedVersion}.`);
    }
    const installed = await installedVersionLookup(workspace, name);
    if (installed !== expectedVersion) {
      throw new Error(`Installed ${name} version ${installed || "<missing>"} does not match expected ${expectedVersion}.`);
    }
    verified[name] = { packageJson: spec, lockfile: lockVersion, installed };
  }
  return verified;
}

async function lookupInstalledVersion(workspace: string, name: string): Promise<string> {
  try {
    const listing = await runNpm(workspace, ["ls", name, "--depth=0", "--json"]);
    const parsed = JSON.parse(listing.stdout) as { dependencies?: Record<string, { version?: string }> };
    return parsed.dependencies?.[name]?.version ?? "";
  } catch (error: unknown) {
    throw new Error(`npm ls ${name} --depth=0 failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function installExactUpdates(
  workspace: string,
  report: ScoutReport,
  installer: (cwd: string, args: string[]) => Promise<unknown> = runNpm,
): Promise<void> {
  for (const [name, info] of Object.entries(report.outdatedDependencies)) {
    if (name === "error") continue;
    await installer(workspace, ["install", `${name}@${info.latest}`, "--save-exact"]);
  }
}

async function runNpm(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    const invocation = await npmInvocation(args);
    return await execFileAsync(invocation.command, invocation.args, {
      cwd, timeout: 180_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true,
      env: npmChildEnvironment(),
    });
  } catch (error: unknown) {
    const e = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string; code?: number | string };
    throw new Error(`npm ${args.join(" ")} failed (${String(e.code)}): ${redactCredentials(e.stderr ?? e.stdout ?? e.message)}`);
  }
}

export async function configureScopedLifecycleAllowlist(workspace: string, userAllowlist?: string[]): Promise<string[]> {
  let userAllowed = userAllowlist;
  if (!userAllowed) {
    try {
      const invocation = await npmInvocation(["config", "get", "allow-scripts", "--location=user"]);
      const { stdout } = await execFileAsync(invocation.command, invocation.args, { windowsHide: true, timeout: 10_000 });
      userAllowed = parseAllowlist(stdout);
    } catch {
      userAllowed = [];
    }
  }
  const npmrcPath = path.join(workspace, ".npmrc");
  const existingNpmrc = await readFile(npmrcPath, "utf8").catch(() => "");
  const npmrcLine = existingNpmrc.split(/\r?\n/).find((line) => {
    const separator = line.indexOf("=");
    return separator >= 0 && line.slice(0, separator).trim().toLowerCase() === "allow-scripts";
  });
  const npmrcValue = npmrcLine?.slice(npmrcLine.indexOf("=") + 1).trim() ?? "";
  const projectAllowed = parseAllowlist(npmrcValue);
  const manifestPath = path.join(workspace, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    allowScripts?: Record<string, boolean>;
    [key: string]: unknown;
  };
  const projectPolicy = { ...(manifest.allowScripts ?? {}) };
  for (const packageName of [...projectAllowed, ...userAllowed]) {
    if (projectPolicy[packageName] === undefined) projectPolicy[packageName] = true;
  }
  const allowed = Object.entries(projectPolicy).filter(([, value]) => value === true).map(([name]) => name);
  if (Object.keys(projectPolicy).length > 0) {
    manifest.allowScripts = projectPolicy;
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }
  return allowed;
}

function parseAllowlist(raw: string): string[] {
  const value = raw.trim();
  if (!value || value === "null" || value === "undefined") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string");
    if (typeof parsed === "string") return parsed.split(/[\s,]+/).filter(Boolean);
  } catch {
    return value.split(/[\s,]+/).filter(Boolean);
  }
  return [];
}

export function npmChildEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const key of Object.keys(clean)) {
    if (key.toLowerCase() === "npm_config_allow_scripts") delete clean[key];
  }
  return clean;
}

function redactCredentials(text: string): string {
  return text
    .replace(/(\b(?:api[_-]?key|token|authorization)\b\s*[:=]\s*)([^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]");
}

async function runValidation(command: string, args: string[], cwd: string): Promise<string> {
  try {
    const result = command === "npm"
      ? await runNpm(cwd, args)
      : await execFileAsync(command, args, { cwd, timeout: 120_000, maxBuffer: 5 * 1024 * 1024, windowsHide: true });
    return `passed${result.stdout.trim() ? `: ${result.stdout.trim().slice(-1000)}` : ""}`;
  } catch (error: unknown) {
    const e = error as NodeJS.ErrnoException & { code?: number | string; stderr?: string };
    return `failed (${String(e.code)}): ${redactCredentials((e.stderr ?? e.message).slice(-1000))}`;
  }
}

export async function validateAvailableScripts(
  workspace: string,
  runner: (command: string, args: string[], cwd: string) => Promise<string> = runValidation,
): Promise<{ tests: string; build: string }> {
  const manifest = JSON.parse(await readFile(path.join(workspace, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const tests = manifest.scripts?.test?.trim()
    ? await runner("npm", ["test"], workspace)
    : "skipped: No test script defined";
  const build = manifest.scripts?.build?.trim()
    ? await runner("npm", ["run", "build"], workspace)
    : "skipped: No build script defined";
  return { tests, build };
}

export function tirionOutputShowsCommandFailure(stdout: string, stderr: string): boolean {
  const output = `${stdout}\n${stderr}`;
  return /tool:\s*shell[^\r\n]*failed:/i.test(output)
    || /npm error code E[A-Z0-9]+/i.test(output)
    || /unable to (?:perform|complete) the (?:install|update)/i.test(output);
}

export interface ControlledFallbackResult {
  installStatus: "succeeded" | "failed";
  verifiedVersions?: Record<string, { packageJson: string; lockfile: string; installed: string }>;
  error?: string;
}

export async function runControlledFallback(
  workspace: string,
  report: ScoutReport,
  installer: (cwd: string, args: string[]) => Promise<unknown> = runNpm,
  verifier: (cwd: string, scoutReport: ScoutReport) => Promise<Record<string, { packageJson: string; lockfile: string; installed: string }>> = verifyDependencyUpdates,
): Promise<ControlledFallbackResult> {
  try {
    await validateWorkspaceJsonBeforeInstall(workspace);
    await installExactUpdates(workspace, report, installer);
    await validateWorkspaceJsonBeforeInstall(workspace);
  } catch (error: unknown) {
    return { installStatus: "failed", error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const verifiedVersions = await verifier(workspace, report);
    return { installStatus: "succeeded", verifiedVersions };
  } catch (error: unknown) {
    return { installStatus: "succeeded", error: `Version verification failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function validateWorkspaceJsonBeforeInstall(workspace: string): Promise<void> {
  parseJsonObject(await readFile(path.join(workspace, "package.json"), "utf8"), "package.json");
  try {
    parseJsonObject(await readFile(path.join(workspace, "package-lock.json"), "utf8"), "package-lock.json");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function isValidationFailure(result: string): boolean {
  return !result.startsWith("passed") && !result.startsWith("skipped:");
}
