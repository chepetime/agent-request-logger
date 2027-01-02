import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Installed } from "./agent-setup.js";
import type { AgentId } from "./targets.js";

const execute = promisify(execFile);

/** Ask the installed agent for the facts its command depends on. */
export async function detectInstalled(agent: AgentId): Promise<Installed> {
  if (agent !== "opencode") return {};
  try {
    const { stdout } = await execute("opencode", ["--version"], { timeout: 5000 });
    // 1.x prints "1.19.6"; 2.x prints "opencode v2.7.0".
    const major = /(\d+)\.\d+\.\d+/.exec(stdout)?.[1];
    return major ? { openCodeMajor: Number(major) } : {};
  } catch {
    // Not on PATH here, or it failed to start; the printed hints cover both versions.
    return {};
  }
}
