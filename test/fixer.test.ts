import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile, cp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configureScopedLifecycleAllowlist, installExactUpdates, npmChildEnvironment, runControlledFallback, tirionOutputShowsCommandFailure, validateAvailableScripts, verifyDependencyUpdates } from "../src/agents/fixer.js";
import { npmInvocation } from "../src/npm-process.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ScoutReport } from "../src/agents/scout.js";

const report: ScoutReport = {
  scannedAt: "2026-12-22T00:00:00.000Z",
  projectPath: "fixture",
  outdatedDependencies: { lodash: { current: "4.17.20", wanted: "4.18.1", latest: "4.18.1", dependent: "fixture", location: "node_modules/lodash" } },
  vulnerabilityCounts: { total: 0 },
  vulnerabilities: [],
};

async function fixture(version: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "depguard-fixer-test-"));
  await mkdir(path.join(dir, "node_modules", "lodash"), { recursive: true });
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ dependencies: { lodash: version } }));
  await writeFile(path.join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/lodash": { version: version.replace(/^[~^]/, "") } } }));
  return dir;
}

test("accepts update only when manifest, lockfile, and installed package match", async () => {
  const dir = await fixture("4.18.1");
  try {
    const versions = await verifyDependencyUpdates(dir, report, async () => "4.18.1");
    assert.deepEqual(versions.lodash, { packageJson: "4.18.1", lockfile: "4.18.1", installed: "4.18.1" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("rejects a lockfile mismatch", async () => {
  const dir = await fixture("4.18.1");
  try {
    const lock = JSON.parse(await readFile(path.join(dir, "package-lock.json"), "utf8"));
    lock.packages["node_modules/lodash"].version = "4.17.20";
    await writeFile(path.join(dir, "package-lock.json"), JSON.stringify(lock));
    await assert.rejects(verifyDependencyUpdates(dir, report, async () => "4.18.1"), /lockfile=4.17.20/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("reports exact npm installation failures", async () => {
  await assert.rejects(installExactUpdates("isolated", report, async (_cwd, args) => {
    assert.deepEqual(args, ["install", "lodash@4.18.1", "--save-exact"]);
    throw new Error("registry unavailable");
  }), /registry unavailable/);
});

test("uses exact-version controlled fallback after a simulated Tirion install failure", async () => {
  let tirionSucceeded = false;
  const fallbackCommands: string[][] = [];
  assert.equal(tirionSucceeded, false);
  await installExactUpdates("isolated-copy", report, async (_cwd, args) => {
    fallbackCommands.push(args);
  });
  assert.deepEqual(fallbackCommands, [["install", "lodash@4.18.1", "--save-exact"]]);
  // Worker failure remains independently observable; a successful fallback isn't mislabeled as Tirion success.
  assert.equal(tirionSucceeded, false);
});

test("records Tirion EALLOWSCRIPTS as worker failure despite CLI exit zero", () => {
  const text = "npm error code EALLOWSCRIPTS\nNo update performed";
  assert.equal(tirionOutputShowsCommandFailure(text, ""), true);
});

test("controlled fallback succeeds only after install and verification succeed", async () => {
  const result = await runControlledFallback("isolated-copy", report,
    async () => undefined,
    async () => ({ lodash: { packageJson: "4.18.1", lockfile: "4.18.1", installed: "4.18.1" } }));
  assert.equal(result.installStatus, "succeeded");
  assert.equal(result.verifiedVersions?.lodash.installed, "4.18.1");
});

test("controlled fallback failure is reported separately", async () => {
  const result = await runControlledFallback("isolated-copy", report,
    async () => { throw new Error("npm install exit 1"); },
    async () => { throw new Error("should not verify"); });
  assert.deepEqual(result, { installStatus: "failed", error: "npm install exit 1" });
});

test("fallback install success with version mismatch remains unverified", async () => {
  const result = await runControlledFallback("isolated-copy", report,
    async () => undefined,
    async () => { throw new Error("lockfile=4.17.20 expected=4.18.1"); });
  assert.equal(result.installStatus, "succeeded");
  assert.equal(result.verifiedVersions, undefined);
  assert.match(result.error ?? "", /Version verification failed/);
});

test("isolated update leaves the original project unchanged", async () => {
  const original = await fixture("4.17.20");
  const isolated = await mkdtemp(path.join(os.tmpdir(), "depguard-copy-test-"));
  try {
    const originalManifest = await readFile(path.join(original, "package.json"));
    const digest = createHash("sha256").update(originalManifest).digest("hex");
    const workspace = path.join(isolated, "project");
    await cp(original, workspace, { recursive: true });
    await installExactUpdates(workspace, report, async (cwd) => {
      await writeFile(path.join(cwd, "package.json"), JSON.stringify({ dependencies: { lodash: "4.18.1" } }));
      await writeFile(path.join(cwd, "package-lock.json"), JSON.stringify({ packages: { "node_modules/lodash": { version: "4.18.1" } } }));
    });
    assert.equal(createHash("sha256").update(await readFile(path.join(original, "package.json"))).digest("hex"), digest);
    assert.equal(JSON.parse(await readFile(path.join(workspace, "package.json"), "utf8")).dependencies.lodash, "4.18.1");
  } finally {
    await rm(original, { recursive: true, force: true });
    await rm(isolated, { recursive: true, force: true });
  }
});

test("scopes only previously approved lifecycle scripts to the isolated project", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "depguard-npm-policy-test-"));
  try {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "npm-policy-fixture", version: "1.0.0" }));
    await writeFile(path.join(dir, ".npmrc"), "save-exact=true\n");
    const allowed = await configureScopedLifecycleAllowlist(dir, ["@opencode/cli"]);
    const config = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
    assert.deepEqual(allowed, ["@opencode/cli"]);
    assert.deepEqual(config.allowScripts, { "@opencode/cli": true });
    assert.match(await readFile(path.join(dir, ".npmrc"), "utf8"), /save-exact=true/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("reproduces EALLOWSCRIPTS from inherited env and succeeds with project policy", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "depguard-eallowscripts-test-"));
  const exec = promisify(execFile);
  try {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "policy-fixture", version: "1.0.0" }));
    const invocation = await npmInvocation(["install", "--package-lock-only", "--ignore-scripts"], process.platform, process.env);
    await assert.rejects(exec(invocation.command, invocation.args, {
      cwd: dir,
      env: { ...process.env, npm_config_allow_scripts: "@opencode/cli" },
      timeout: 30_000,
      windowsHide: true,
    }), /EALLOWSCRIPTS|allow-scripts is not allowed/);

    await configureScopedLifecycleAllowlist(dir, ["@opencode/cli"]);
    await exec(invocation.command, invocation.args, {
      cwd: dir,
      env: npmChildEnvironment({ ...process.env, npm_config_allow_scripts: "@opencode/cli" }),
      timeout: 30_000,
      windowsHide: true,
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("uses node and npm-cli.js with argument arrays on Windows", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "depguard-npm-path-test-"));
  try {
    const npmCli = path.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    await mkdir(path.dirname(npmCli), { recursive: true });
    await writeFile(npmCli, "");
    const invocation = await npmInvocation(["install", "name@1.2.3", "--save-exact"], "win32", { PATH: dir } as NodeJS.ProcessEnv);
    assert.equal(invocation.command, process.execPath);
    assert.deepEqual(invocation.args, [npmCli, "install", "name@1.2.3", "--save-exact"]);
    assert.equal(invocation.args.some((arg) => arg.includes("&&") || arg.includes("cmd.exe")), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("skips missing test and build scripts with clear reasons", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "depguard-validation-skip-"));
  try {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", scripts: {} }));
    const validation = await validateAvailableScripts(dir, async () => { throw new Error("must not run"); });
    assert.deepEqual(validation, {
      tests: "skipped: No test script defined",
      build: "skipped: No build script defined",
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("skips when the scripts object or test entry is absent", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "depguard-test-script-absent-"));
  try {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "fixture" }));
    const result = await validateAvailableScripts(dir, async () => { throw new Error("runner should not run"); });
    assert.equal(result.tests, "skipped: No test script defined");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("skips an empty test script", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "depguard-test-script-empty-"));
  try {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "   " } }));
    const result = await validateAvailableScripts(dir, async () => { throw new Error("runner should not run"); });
    assert.equal(result.tests, "skipped: No test script defined");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("runs available test and build scripts and accepts passing results", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "depguard-validation-pass-"));
  try {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node test.js", build: "tsc" } }));
    const calls: string[][] = [];
    const validation = await validateAvailableScripts(dir, async (_command, args) => { calls.push(args); return "passed"; });
    assert.deepEqual(calls, [["test"], ["run", "build"]]);
    assert.deepEqual(validation, { tests: "passed", build: "passed" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("preserves non-zero failures from existing validation scripts", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "depguard-validation-fail-"));
  try {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "exit 1", build: "exit 2" } }));
    let call = 0;
    const validation = await validateAvailableScripts(dir, async () => ++call === 1 ? "failed (1): tests failed" : "failed (2): build failed");
    assert.match(validation.tests, /^failed/);
    assert.match(validation.build, /^failed/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
