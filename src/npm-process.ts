import { access } from "node:fs/promises";
import path from "node:path";

export interface NpmInvocation {
  command: string;
  args: string[];
}

export async function npmInvocation(
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NpmInvocation> {
  if (platform !== "win32") return { command: "npm", args };
  const candidates: string[] = [];
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const directory of pathValue.split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(directory, "node_modules", "npm", "bin", "npm-cli.js"));
    candidates.push(path.resolve(directory, "..", "node_modules", "npm", "bin", "npm-cli.js"));
  }
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return { command: process.execPath, args: [candidate, ...args] };
    } catch {
      // Continue through PATH candidates without invoking a .cmd shim.
    }
  }
  throw new Error("Could not locate npm-cli.js in PATH for a shell-free Windows npm invocation.");
}
