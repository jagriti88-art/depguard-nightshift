# DepGuard

DepGuard is an autonomous dependency maintenance system built for the Sonar Tirion Night Shift hackathon. It helps teams spot outdated or vulnerable npm packages, then safely prepare dependency updates without letting an automated coding worker change the original project.

## Problem

Node.js dependencies change quickly. Teams need to find outdated packages and security advisories, understand what needs attention, and validate updates without risking an unreviewed change to their working tree. DepGuard combines an npm-based scan, an isolated update workflow, and durable orchestration so a long run can recover from interruption.

## Architecture

```text
Target Node.js project
       |
       v
Scout -- npm outdated / npm audit --> Scout JSON report
       |
       v
Omega Core workflow -- Scout step -> Fixer step
                                |
                                v
                temporary isolated project copy
                       Tirion + controlled npm fallback
                                |
                                v
                exact-version verification and validation
```

The workflow is implemented with Omega Core 1.9.0. Omega's `defineWorkflow`, `AgentWorkflowRunner`, and checkpoint callbacks coordinate the Scout and Fixer tool steps. In the normal one-shot entry point, an optional Gemini-backed Omega agent summarizes the completed scan; model/provider errors are logged as degraded AI operation and do not replace the actual npm scan.

## Scout Agent

Scout checks that the target contains `package.json`, then runs `npm outdated --json` and `npm audit --json` in the target directory. It handles npm's nonzero result when findings are present and writes a structured report containing scan time, target path, outdated dependency versions, vulnerability counts, and vulnerability details.

Scout does not install or update packages. Its report is written to `<target>\runs\scout-report.json`.

## Fixer Agent

When Scout finds outdated dependencies or vulnerabilities, Fixer copies the target into a temporary workspace and asks the Tirion CLI to work there. DepGuard then performs a controlled exact-version npm fallback/reconciliation in that workspace and independently checks `package.json`, `package-lock.json`, and the installed package version. Available test and build scripts are run; absent scripts are recorded as skipped. Fixer reports success only when update verification and available validation succeed.

If Scout finds no update or vulnerability work, Fixer reports that no fixes are needed and does not invoke Tirion. Fixer writes timestamped reports under the target's `runs` directory. The temporary workspace is removed after Fixer finishes; the report retains its path for diagnostics, so that path may no longer exist after cleanup.

## Omega orchestration and durable recovery

Omega hands the Scout result to Fixer through the workflow's Scout and Fixer steps. Each workflow run has an atomic `checkpoint.json` and append-only `checkpoints.jsonl` in its run directory. Checkpoints contain completed step IDs and results. After a process restart, DepGuard resumes from the latest valid checkpoint, skipping completed steps such as a successful Scout scan. Corrupt or partial checkpoint data is ignored in favor of valid event-history snapshots where available.

In watch mode, each cycle gets a separate workflow directory and checkpoint pair, so one cycle's checkpoint is not reused for another target or cycle.

## Six-hour autonomous watch mode

Watch mode starts a cycle immediately, then waits the configured interval between later cycles until the duration expires. Defaults are six hours and 30 minutes. Cycles do not overlap. A failed cycle is recorded and does not prevent later cycles. Ctrl+C or SIGTERM requests a graceful stop: the current cycle finishes, its report and state are saved, and then the process exits. An interrupted run can be started again to resume its saved pending cycle.

```powershell
npm run dev -- --target "C:\NightShift\depguard-test" --watch
npm run dev -- --target "C:\NightShift\depguard-test" --watch --interval 15 --duration 6
```

`--interval` is in minutes and `--duration` is in hours. Both values must be positive numbers. `--target` is optional; without it, the current working directory is scanned.

## Windows PowerShell setup

1. Install a supported Node.js release with npm, then open PowerShell in this project directory.
2. Install the dependencies declared by the project:

   ```powershell
   npm install
   ```

3. Make the Tirion CLI available on `PATH`, or set `TIRION_PATH` to its executable. Tirion is used only when Fixer has work to do. Configure its Build provider/model if needed:

   ```powershell
   $env:TIRION_BUILD_PROVIDER = "google"
   $env:TIRION_BUILD_MODEL = "gemini-3.5-flash-lite"
   ```

4. For the optional one-shot Omega scan summary, configure the model ID and Gemini key in the current PowerShell session. Keep credentials out of source control and logs:

   ```powershell
   $env:OMEGA_MODEL_ID = "gemini-3.5-flash-lite"
   $env:GEMINI_API_KEY = "<your Gemini API key>"
   ```

   Without these Omega variables, Scout and Fixer still run; the optional summary is logged as degraded. Tirion provider credentials must be configured through Tirion's supported credential setup.

## Commands

Run from `C:\NightShift\depguard-nightshift`:

```powershell
# Compile TypeScript
npm run build

# Run the local test suite
npm test

# One-shot scan and maintenance of the current directory
npm run dev

# One-shot scan and maintenance of an explicit target
npm run dev -- --target "C:\NightShift\depguard-test"

# Six-hour watch, scanning every 30 minutes
npm run dev -- --target "C:\NightShift\depguard-test" --watch

# Example: two-hour watch with a 10-minute interval
npm run dev -- --target "C:\NightShift\depguard-test" --watch --interval 10 --duration 2
```

`npm start` runs the compiled entry point after `npm run build`.

## Live monitoring dashboard

The React, Vite, and TypeScript dashboard is a read-only view of the selected project's persisted `runs` data. It does not start Scout, Fixer, Tirion, or Omega workflows. From the DepGuard repository root, start the local dashboard with:

```powershell
npm run dashboard
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). The dashboard polls the local API every three seconds and also has a manual refresh button. It binds to loopback only. To type-check and build the dashboard assets, run `npm run build`; to build only its Vite assets, run `npm run dashboard:build`.

### Dashboard API

All endpoints are local, read-only `GET` requests. Responses use JSON and `Cache-Control: no-store`.

| Endpoint | Data |
| --- | --- |
| `GET /api/dashboard?runId=<id>` | Overview and cycle metrics for one selected watch run, plus separate per-run history, activity, checkpoint state, and report index. Without `runId`, the saved current watch run is selected. |
| `GET /api/reports/scout?runId=<id>` | Scout report saved in the selected run's latest workflow checkpoint. |
| `GET /api/reports/fixer?runId=<id>&cycleId=<id>` | Fixer report saved in the selected run and cycle's workflow checkpoint. `cycleId` may be omitted to inspect the selected run's latest Fixer result. |

The API reads watch JSONL logs, cycle reports, and checkpoint files directly from the repository's `runs` directory. Cycle counts deduplicate IDs within a run; historical runs are selectable and are not folded into the selected run's metrics. Partial JSONL lines and malformed report files are ignored. The dashboard displays unavailable values as empty/unknown, shows configured duration separately from measured run elapsed time, and reports checkpoint resume as unrecorded when the run evidence has no resume marker.

## Reports, checkpoints, and logs

All durable outputs are stored under the selected target's `runs` directory:

- `scout-report.json`: latest Scout result.
- `fixer-report-<timestamp>.json`: Fixer result, including Tirion/fallback diagnostics and validation status.
- `depguard-run.log`: one-shot optional Omega summary status.
- `checkpoint.json` and `checkpoints.jsonl`: one-shot Omega workflow state and append-only checkpoint history.
- `watch-state.json`: active or most recently saved watch run state, including run ID and pending cycle.
- `watch-<run-id>.jsonl`: append-only watch events. Every cycle event includes its run and cycle IDs.
- `cycles/<run-id>/<cycle-id>/cycle-report.json`: timestamped outcome for an individual watch cycle.
- `cycles/<run-id>/<cycle-id>/checkpoint.json` and `checkpoints.jsonl`: that cycle's durable Omega state.
- `watch.lock`: process lock used to prevent concurrent watch schedulers.

For example, the watch log is `<target>\runs\watch-<run-id>.jsonl`. Keep the `runs` directory if you want restart recovery and run history.

## Safety and limitations

- Scout uses npm's `outdated` and `audit` commands and writes its report under `runs`; it does not install or update dependencies.
- Fixer performs update work only in a temporary copy. It does not commit, push, or merge changes into the target project.
- Fixer verifies the manifest, lockfile, and installed versions, and reports validation scripts that are missing as skipped.
- npm and Tirion may need registry/network access. Lifecycle scripts remain governed by npm's project-scoped policy; DepGuard does not globally disable npm protections.
- Watch mode can continue for the configured duration, but it depends on the machine, Node.js process, network, npm registry, and configured provider availability remaining usable. Failures are logged; a failed cycle is not a successful update.
- SonarQube Cloud is part of the hackathon context, but this repository's documented workflow does not claim a SonarQube integration or a passed Quality Gate.

## AI components

Tirion is Fixer's coding worker. The project also uses Omega Core for workflow orchestration and optionally calls a Gemini model through Omega Core to summarize the one-shot Scout report. Omega SDK is installed as a project dependency, but this workflow's entry point imports its orchestration APIs from Omega Core. The npm scan and version verification are executed directly by DepGuard rather than delegated to the summary model.

## Troubleshooting on Windows

- **`npm.ps1` is blocked by PowerShell policy:** DepGuard's npm subprocesses resolve and invoke the Windows npm command directly instead of relying on the PowerShell `npm.ps1` shim. If a manual npm command is blocked in your shell, use `npm.cmd` for that command or fix your local Node/npm PATH installation according to your organization's policy.
- **Tirion is not found:** Add the Tirion executable directory to `PATH`, or set `$env:TIRION_PATH` to the executable path for the current PowerShell session. Tirion's optional version probe does not by itself block the actual invocation.
- **Tirion or Gemini provider errors:** Check Tirion's provider credentials and the Gemini key/model environment variables above. Provider quota or network errors are recorded in Fixer's timestamped report; they are not reported as successful AI work.
- **npm registry/network errors:** Check network/proxy access and registry configuration. Fixer records failed fallback installation or verification in its report.
- **`EALLOWSCRIPTS`:** Review the target project's explicit lifecycle-script policy. DepGuard copies that policy into the isolated workspace and does not approve every package script automatically.
- **A watch run says another run is active:** Check whether the existing DepGuard watch process is still running. Do not remove `runs\watch.lock` while a live run owns it. Stale locks are reclaimed when the recorded process is no longer alive.
- **The process was interrupted:** Restart the same target with `--watch`; DepGuard reads the saved watch state and resumes the pending cycle from its Omega checkpoint.
