/** Run real CLIs with isolated homes and dummy API keys against a local provider. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { zstdDecompressSync } from "node:zlib";
import { shellArgument } from "../../src/agent-setup.js";
import { createGateway } from "../../src/gateway.js";
import { ReviewSession } from "../../src/review.js";
import { type Choice, resolveTarget } from "../../src/targets.js";

const execute = promisify(execFile);
const root = path.resolve(".cache/agents");
const reply = "LOCAL-AGENT-LOGGER-TEST-REPLY";
const key = "sk-local-test-no-account-required";
const tools = {
  "claude-code": ["@anthropic-ai/claude-code", "2.1.358", "claude"],
  codex: ["@openai/codex", "0.180.0", "codex"],
  opencode: ["opencode-ai", "1.19.6", "opencode"],
  pi: ["@earendil-works/pi-coding-agent", "1.12.0", "pi"],
} as const;
// OpenCode 2.x ships release binaries; npm's opencode-ai package stays on 1.x.
const openCode2 = {
  pinned: "2.7.0",
  releases: "https://github.com/anomalyco/opencode/releases",
  assets: {
    "darwin-arm64": "opencode-darwin-arm64.zip",
    "linux-x64": "opencode-linux-x64.tar.gz",
  } as Record<string, string>,
};
type Route = Choice & { v2?: boolean };
// The gateway override below stands in for the custom upstream.
function custom(agent: "opencode" | "pi", customRenderer: "anthropic" | "openai"): Choice {
  return {
    agent,
    provider: "custom",
    customRenderer,
    customBaseUrl: "http://upstream.invalid",
    customModel: "logger-test-model",
  };
}
const routes: Route[] = [
  { agent: "claude-code", provider: "anthropic" },
  { agent: "codex", provider: "openai" },
  { agent: "opencode", provider: "anthropic" },
  { agent: "opencode", provider: "openai" },
  { agent: "opencode", provider: "anthropic", v2: true },
  { agent: "opencode", provider: "openai", v2: true },
  { agent: "pi", provider: "anthropic" },
  { agent: "pi", provider: "openai" },
  { agent: "pi", provider: "codex" },
  custom("pi", "anthropic"),
  custom("pi", "openai"),
  custom("opencode", "openai"),
  { ...custom("opencode", "openai"), v2: true },
];
async function listen(server: http.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as net.AddressInfo).port;
}
async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
function stopProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
// AGENT_VERSIONS=latest checks the newest releases instead of the pins, so a
// scheduled run can warn about upstream agent changes before users hit them.
const useLatest = process.env.AGENT_VERSIONS === "latest";
async function latestVersion(pkg: string): Promise<string> {
  const { stdout } = await execute("npm", ["view", pkg, "version"]);
  return stdout.trim();
}
async function install(agent: keyof typeof tools): Promise<string> {
  const [pkg, pinned] = tools[agent];
  const version = useLatest ? await latestVersion(pkg) : pinned;
  if (useLatest) console.log(`Using ${pkg}@${version} (pinned ${pinned})`);
  const prefix = path.join(root, agent);
  try {
    const manifest = JSON.parse(
      await fs.readFile(path.join(prefix, "node_modules", pkg, "package.json"), "utf8"),
    );
    const ready = await fs.readFile(path.join(prefix, ".installed-version"), "utf8");
    if (manifest.version === version && ready === `${pkg}@${version}`) {
      return path.join(prefix, "node_modules", ".bin");
    }
  } catch {
    /* Missing or incomplete installs are recreated below. */
  }
  await fs.mkdir(prefix, { recursive: true });
  await fs.writeFile(path.join(prefix, "package.json"), '{"private":true}');
  // Agent installers are isolated from the repository's own package manifest.
  // Only the pinned CLIs and their known native dependencies need build hooks.
  await fs.writeFile(
    path.join(prefix, "pnpm-workspace.yaml"),
    [
      "allowBuilds:",
      `  '${pkg}': true`,
      "  esbuild: true",
      "  koffi: true",
      "  protobufjs: false",
      "  '@google/genai': false",
      "",
    ].join("\n"),
  );
  await execute("pnpm", [
    "--dir",
    prefix,
    "--workspace-root",
    "add",
    "--save-exact",
    `${pkg}@${version}`,
  ]);
  await fs.writeFile(path.join(prefix, ".installed-version"), `${pkg}@${version}`);
  return path.join(prefix, "node_modules", ".bin");
}
async function download(url: string): Promise<Buffer> {
  const response = await fetch(url);
  assert(response.ok, `${response.status} from ${url}`);
  return Buffer.from(await response.arrayBuffer());
}
async function installOpenCode2(): Promise<string> {
  let version = openCode2.pinned;
  if (useLatest) {
    const latest = await fetch(`${openCode2.releases}/latest`, { method: "HEAD" });
    version = latest.url.split("/tag/v")[1];
    assert(version?.startsWith("2."), `Unexpected latest OpenCode release: ${latest.url}`);
    console.log(`Using OpenCode ${version} (pinned ${openCode2.pinned})`);
  }
  const bin = path.join(root, "opencode-v2", version);
  try {
    await fs.access(path.join(bin, "opencode"));
    return bin;
  } catch {
    /* Downloaded below. */
  }
  const asset = openCode2.assets[`${process.platform}-${process.arch}`];
  assert(asset, `No OpenCode 2 test binary for ${process.platform}-${process.arch}`);
  const release = `${openCode2.releases}/download/v${version}`;
  const archive = await download(`${release}/${asset}`);
  const digest = createHash("sha256").update(archive).digest("hex");
  const sums = (await download(`${release}/SHA256SUMS`)).toString();
  assert(sums.includes(`${digest}  ${asset}`), `Checksum mismatch for ${asset}`);
  // Unpack aside, then rename, so an interrupted run never leaves a partial install.
  await fs.mkdir(path.dirname(bin), { recursive: true });
  const staging = await fs.mkdtemp(`${bin}-`);
  await fs.writeFile(path.join(staging, asset), archive);
  const unpack = asset.endsWith(".zip") ? ["unzip", "-q"] : ["tar", "-xzf"];
  await execute(unpack[0], [unpack[1], asset], { cwd: staging });
  await fs.rm(path.join(staging, asset));
  await fs.rename(staging, bin);
  return bin;
}
function provider(seen: Array<{ url: string; headers: http.IncomingHttpHeaders }>): http.Server {
  return http.createServer(async (req, res) => {
    const buffers: Buffer[] = [];
    for await (const data of req) buffers.push(Buffer.from(data));
    let data = Buffer.concat(buffers);
    // Pi compresses ChatGPT subscription requests.
    if (req.headers["content-encoding"] === "zstd") data = zstdDecompressSync(data);
    const body = JSON.parse(data.toString() || "{}");
    seen.push({ url: req.url!, headers: req.headers });
    const url = req.url!.split("?")[0];
    if (url.endsWith("/count_tokens")) {
      res.end('{"input_tokens":1}');
      return;
    }
    if (url.endsWith("/models")) {
      res.end('{"object":"list","data":[{"id":"test-model"}]}');
      return;
    }
    const sse = (events: unknown[], named = false) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) {
        if (named) res.write(`event: ${(event as { type: string }).type}\n`);
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
    };
    if (url.endsWith("/messages")) {
      const message = {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: body.model,
        content: [{ type: "text", text: reply }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      if (!body.stream) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(message));
        return;
      }
      sse(
        [
          { type: "message_start", message: { ...message, content: [], stop_reason: null } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 1 },
          },
          { type: "message_stop" },
        ],
        true,
      );
      return;
    }
    if (url.endsWith("/responses")) {
      const item = {
        id: "msg_test",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: reply, annotations: [] }],
      };
      const response = {
        id: "resp_test",
        object: "response",
        created_at: 0,
        status: "completed",
        model: body.model,
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      };
      if (!body.stream) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(response));
        return;
      }
      sse(
        [
          {
            type: "response.created",
            response: { ...response, status: "in_progress", output: [] },
          },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, status: "in_progress", content: [] },
          },
          {
            type: "response.content_part.added",
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          },
          {
            type: "response.output_text.delta",
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: reply,
          },
          {
            type: "response.output_text.done",
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            text: reply,
          },
          {
            type: "response.content_part.done",
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            part: item.content[0],
          },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response },
        ].map((event, sequence_number) => ({ ...event, sequence_number })),
      );
      return;
    }
    if (url.endsWith("/chat/completions")) {
      const base = {
        id: "chatcmpl_test",
        object: "chat.completion.chunk",
        created: 0,
        model: body.model,
      };
      sse([
        {
          ...base,
          choices: [
            { index: 0, delta: { role: "assistant", content: reply }, finish_reason: null },
          ],
        },
        {
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        },
      ]);
      return;
    }
    res.writeHead(404);
    res.end("Unknown local provider endpoint");
  });
}
async function freePort(): Promise<number> {
  const probe = http.createServer();
  const port = await listen(probe);
  await close(probe);
  return port;
}
/** Start a private OpenCode 2 service, away from any real one on this machine. */
async function startService(bin: string, env: NodeJS.ProcessEnv, cwd: string) {
  const opencode = (...args: string[]) =>
    execute(path.join(bin, "opencode"), ["service", ...args], { env, cwd, timeout: 30_000 });
  await opencode("set", "port", String(await freePort()));
  await opencode("start");
  return () => opencode("stop");
}
async function writeOpenCodeModels(home: string, choice: Route): Promise<void> {
  // The custom route carries its own model in the printed command.
  if (choice.provider === "custom") return;
  // Own the fake model metadata so a live provider catalogue cannot retire it.
  const modelId = "logger-test-model";
  const model = `${choice.provider}/${modelId}`;
  const config = {
    model,
    small_model: model,
    provider: {
      [choice.provider]: {
        models: {
          [modelId]: { name: "Local test model", limit: { context: 32000, output: 1024 } },
        },
      },
    },
  };
  const dest = path.join(home, ".config/opencode/opencode.json");
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, JSON.stringify(config));
}
/** Pi only needs a well-formed token to send ChatGPT subscription requests. */
async function writeChatGptLogin(home: string): Promise<void> {
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } };
  const access = `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.e30`;
  const login = { type: "oauth", access, refresh: key, expires: Date.now() + 86_400_000 };
  const dest = path.join(home, ".pi/agent/auth.json");
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, JSON.stringify({ "openai-codex": login }));
}
function piModel(choice: Route): string[] {
  // The custom command already selects its model.
  if (choice.provider === "custom") return [];
  if (choice.provider === "codex") return ["--model", "openai-codex/gpt-6.2-sol"];
  const model = choice.provider === "openai" ? "gpt-4o" : "claude-sonnet-4-5";
  return ["--provider", choice.provider, "--model", model];
}
async function run(choice: Route): Promise<void> {
  const agent = choice.agent as keyof typeof tools;
  const bin = choice.v2 ? await installOpenCode2() : await install(agent);
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "logger-real-agent-"));
  const home = path.join(scratch, "home");
  await fs.mkdir(home);
  const seen: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];
  const upstream = provider(seen);
  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const target = resolveTarget(choice, port, { openCodeMajor: choice.v2 ? 2 : 1 });
  const captures: string[] = [];
  const review = new ReviewSession(path.join(scratch, "captures"), target.name, (error) => {
    throw error;
  });
  const gateway = createGateway({
    target,
    directory: path.join(scratch, "captures"),
    override: new URL(`http://127.0.0.1:${upstreamPort}`),
    onCapture: (file, exchange) => {
      captures.push(file);
      void review.add(exchange, file);
    },
  });
  await new Promise<void>((resolve) => gateway.server.listen(port, "127.0.0.1", resolve));
  let success = false;
  let stopService: (() => Promise<unknown>) | undefined;
  try {
    if (agent === "codex") {
      await fs.mkdir(path.join(home, ".codex"), { recursive: true });
      await fs.writeFile(
        path.join(home, ".codex/auth.json"),
        JSON.stringify({ OPENAI_API_KEY: key }),
      );
    }
    if (agent === "pi" && choice.provider === "codex") await writeChatGptLogin(home);
    if (agent === "opencode") await writeOpenCodeModels(home, choice);
    const prompt = "Reply with a greeting.";
    const args =
      agent === "codex"
        ? ["exec", "--skip-git-repo-check", prompt]
        : agent === "opencode"
          ? [
              "--print-logs",
              "--log-level",
              // The accepted spelling differs between 1.x and 2.x.
              choice.v2 ? "debug" : "DEBUG",
              "run",
              prompt,
            ]
          : agent === "pi"
            ? [
                ...piModel(choice),
                "--no-extensions",
                "--no-skills",
                "--no-prompt-templates",
                "--no-themes",
                "-p",
                prompt,
              ]
            : ["-p", prompt];
    const env = {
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
      TERM: "dumb",
      NO_COLOR: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      // A routing bug must fail the test rather than reach a real provider, so
      // everything but loopback goes to a proxy that is not there.
      HTTPS_PROXY: "http://127.0.0.1:1",
      HTTP_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "127.0.0.1,localhost",
    };
    // A service that is already running never sees the printed variable, so the
    // command has to work around it.
    if (choice.v2) stopService = await startService(bin, env, scratch);
    const child = spawn("bash", ["-c", `${target.command} ${args.map(shellArgument).join(" ")}`], {
      cwd: scratch,
      detached: true,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    const timeout = setTimeout(() => {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    }, 90_000);
    let exit: number | null;
    try {
      [exit] = await once(child, "exit");
    } finally {
      clearTimeout(timeout);
      // Some CLIs leave plugin installers running after their main process exits.
      // Stop the isolated process group before removing its temporary home.
      stopProcessGroup(child.pid);
    }
    assert.equal(exit, 0, output.slice(-12000));
    assert(output.includes(reply), output.slice(-3000));
    for (let attempt = 0; captures.length === 0 && attempt < 50; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    const content = (await Promise.all(captures.map((file) => fs.readFile(file, "utf8")))).join(
      "\n",
    );
    assert(content.includes(reply));
    assert(content.includes(prompt));
    assert(!content.includes(key));
    // OpenCode's temporary provider for custom endpoints sends no credential.
    if (!(agent === "opencode" && choice.provider === "custom")) {
      assert(content.includes("[REDACTED]"));
      // The ChatGPT route authenticates with its login token instead of the key.
      const credential = choice.provider === "codex" ? "bearer e30." : key.toLowerCase();
      assert(seen.some((r) => JSON.stringify(r.headers).toLowerCase().includes(credential)));
    }
    // The review index must read this agent's real payloads: the prompt appears
    // as a message, the reply in the table, and no credential anywhere.
    await review.flush();
    const index = await fs.readFile(review.file, "utf8");
    assert(index.includes(prompt), index);
    assert(index.includes(reply), index);
    assert(!index.includes(key));
    console.log(`PASS ${name(choice)}: real CLI, routing, auth, streaming and capture`);
    success = true;
  } finally {
    await stopService?.();
    await gateway.close();
    await close(upstream);
    if (success)
      await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    else console.error(`Failure artifacts: ${scratch}`);
  }
}
function name(route: Route): string {
  const renderer = route.provider === "custom" ? `-${route.customRenderer}` : "";
  return `${route.agent}${route.v2 ? "-v2" : ""}/${route.provider}${renderer}`;
}
const filters = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const selected = routes.filter(
  (route) => !filters.length || filters.some((filter) => name(route).startsWith(filter)),
);
assert(selected.length, "No matching agent route");
for (const choice of selected) await run(choice);
