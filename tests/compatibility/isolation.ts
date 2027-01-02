/** Everything that keeps a real agent away from your configuration and from providers. */
import { once } from "node:events";
import fs from "node:fs/promises";
import type http from "node:http";
import type net from "node:net";
import path from "node:path";

export async function listen(server: http.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as net.AddressInfo).port;
}

/** Kill a detached child with everything it started. */
export function stopProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export async function writeHomeFile(home: string, file: string, value: unknown): Promise<void> {
  const destination = path.join(home, file);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, JSON.stringify(value));
}

/**
 * A private home and dummy credentials. Outside traffic goes to `proxy`, so a
 * routing bug cannot reach a real provider.
 */
export function agentEnvironment(options: {
  home: string;
  bin: string;
  key: string;
  proxy: string;
}): NodeJS.ProcessEnv {
  const { home, bin, key, proxy } = options;
  return {
    PATH: bin + path.delimiter + process.env.PATH,
    HOME: home,
    CODEX_HOME: path.join(home, ".codex"),
    PI_CODING_AGENT_DIR: path.join(home, ".pi/agent"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local/share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local/state"),
    ANTHROPIC_API_KEY: key,
    OPENAI_API_KEY: key,
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    NO_PROXY: "127.0.0.1,localhost",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_ERROR_REPORTING: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    TERM: "dumb",
    NO_COLOR: "1",
  };
}

/** Codex reads its API key from a login file rather than the environment. */
export function writeCodexLogin(home: string, key: string): Promise<void> {
  return writeHomeFile(home, ".codex/auth.json", { OPENAI_API_KEY: key });
}
