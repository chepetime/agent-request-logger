/**
 * Try one real agent by hand without touching your configuration or a provider.
 *
 *   pnpm probe [NAME=value ...] <agent> -- <agent arguments>
 *
 * `{url}` in a value or argument becomes a local endpoint that answers every
 * request with an error. Run `pnpm test:compat` once first to install agents.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  agentEnvironment,
  listen,
  stopProcessGroup,
  writeCodexLogin,
  writeHomeFile,
} from "./isolation.js";

const TIMEOUT_MS = 20_000;
const root = path.resolve(".cache/agents");
const binaries: Record<string, string> = {
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  "opencode-v2": "opencode",
  pi: "pi",
};
const usage = `Usage: pnpm probe [NAME=value ...] <${Object.keys(binaries).join("|")}> -- <arguments>`;

const input = process.argv.slice(2);
const split = input.indexOf("--");
assert(split > 0, usage);
const agent = input[split - 1];
const executable = binaries[agent];
assert(executable, usage);

async function binDirectory(): Promise<string> {
  if (agent !== "opencode-v2") return path.join(root, agent, "node_modules", ".bin");
  const versions = (await fs.readdir(path.join(root, agent)))
    .filter((name) => /^\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  assert(versions.length, "Run pnpm test:compat -- opencode-v2 first");
  return path.join(root, agent, versions[versions.length - 1]);
}
const local: string[] = [];
const endpoint = http.createServer((req, res) => {
  local.push(`${req.method} ${req.url}`);
  res.writeHead(400, { "content-type": "application/json" });
  res.end('{"error":{"message":"probe"}}');
});
endpoint.on("upgrade", (req, socket) => {
  local.push(`UPGRADE ${req.url}`);
  socket.end("HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n");
});
// Records the outside hosts the agent asks for, and refuses all of them.
const outside: string[] = [];
const proxy = http.createServer((req, res) => {
  outside.push(req.url!);
  res.writeHead(403);
  res.end();
});
proxy.on("connect", (req, socket) => {
  outside.push(req.url!);
  socket.on("error", () => {});
  socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
});
const url = `http://127.0.0.1:${await listen(endpoint)}`;
const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
const fill = (text: string) => text.replaceAll("{url}", url);

const home = await fs.mkdtemp(path.join(os.tmpdir(), "logger-probe-"));
const key = "sk-local-probe";
await writeCodexLogin(home, key);
// OpenCode sends nothing for a model it does not know; use <provider>/probe.
const models = { probe: { name: "probe", limit: { context: 32000, output: 1024 } } };
await writeHomeFile(home, ".config/opencode/opencode.json", {
  provider: { anthropic: { models }, openai: { models } },
});

const env = agentEnvironment({ home, bin: await binDirectory(), key, proxy: proxyUrl });
for (const pair of input.slice(0, split - 1)) {
  const equals = pair.indexOf("=");
  assert(equals > 0, usage);
  env[pair.slice(0, equals)] = fill(pair.slice(equals + 1));
}

// macOS can also stop an agent that ignores the proxy variables.
const sandbox =
  '(version 1)(allow default)(deny network-outbound (remote ip))(allow network-outbound (remote ip "localhost:*"))';
const command = [executable, ...input.slice(split + 1).map(fill)];
if (process.platform === "darwin") command.unshift("/usr/bin/sandbox-exec", "-p", sandbox);
const child = spawn(command[0], command.slice(1), {
  cwd: home,
  env,
  detached: true,
  stdio: ["ignore", "inherit", "inherit"],
});
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  stopProcessGroup(child.pid);
}, TIMEOUT_MS);
process.once("SIGINT", () => {
  stopProcessGroup(child.pid);
  process.exit(130);
});
const [code] = await once(child, "exit");
clearTimeout(timer);
stopProcessGroup(child.pid);
await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

function summary(lines: string[]): string {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return [...counts].map(([line, count]) => `\n  ${count}× ${line}`).join("") || " none";
}
console.log(`\nExit: ${timedOut ? `killed after ${TIMEOUT_MS / 1000} s` : code}`);
console.log(`Local endpoint:${summary(local)}`);
console.log(`Outside hosts (refused):${summary(outside)}`);
process.exit(0);
