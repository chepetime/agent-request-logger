import { fileURLToPath } from "node:url";
import type { Choice, Protocol, Target } from "./targets.js";

type AgentSetup = Pick<Target, "command" | "hints">;
/** Facts about the local machine that change the command an agent needs. */
export interface Installed {
  openCodeMajor?: number;
}
interface SetupContext {
  choice: Choice;
  protocol: Protocol;
  localUrl: string;
  model?: string;
  installed: Installed;
}

// Shipped beside the compiled sources, so the same relative path works from both.
const piExtension = fileURLToPath(new URL("../extensions/pi.js", import.meta.url));

/** Quote one POSIX shell argument, including embedded quotes and metacharacters. */
export function shellArgument(text: string): string {
  return `'${text.replaceAll("'", "'\"'\"'")}'`;
}

export function buildAgentSetup(context: SetupContext): AgentSetup {
  const { choice, localUrl } = context;
  switch (choice.agent) {
    case "claude-code":
      return {
        command: `ANTHROPIC_BASE_URL=${shellArgument(localUrl)} ENABLE_TOOL_SEARCH=true claude`,
        // Changing the API host otherwise changes Claude's deferred-tool behavior.
        hints: [
          "Tool search stays enabled so the proxy does not cause Claude to send all deferred tools.",
        ],
      };
    case "codex":
      return codexSetup(choice, localUrl);
    case "copilot":
      return {
        command: `COPILOT_API_URL=${shellArgument(localUrl)} copilot`,
        hints: ["HTTP requests are captured; WebSocket model traffic is unsupported."],
      };
    case "opencode":
      return openCodeSetup(context);
    case "pi":
      return piSetup(context);
  }
}

function codexSetup(choice: Choice, localUrl: string): AgentSetup {
  // Subscription traffic uses a different path from the public OpenAI API.
  const suffix = choice.provider === "chatgpt" ? "/backend-api/codex" : "/v1";
  return {
    command: `codex -c ${shellArgument(`openai_base_url="${localUrl}${suffix}"`)}`,
    hints: ["This flag overrides the API URL for this invocation only."],
  };
}

function openCodeSetup(context: SetupContext): AgentSetup {
  const { choice, protocol, localUrl, model, installed } = context;
  const baseURL = `${localUrl}/v1`;
  let config: object;
  if (choice.provider === "custom" && protocol === "openai") {
    // A temporary provider lets OpenCode select a model absent from its catalogue
    // without editing the user's normal provider or small-model configuration.
    if (!model) throw new Error("A custom OpenCode setup requires a model ID.");
    const provider = "logger";
    config = {
      model: `${provider}/${model}`,
      small_model: `${provider}/${model}`,
      provider: {
        [provider]: {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL },
          models: { [model]: { name: model } },
        },
      },
    };
  } else {
    const anthropic =
      choice.provider === "custom" ? protocol === "anthropic" : choice.provider === "anthropic";
    config = { provider: { [anthropic ? "anthropic" : "openai"]: { options: { baseURL } } } };
  }

  const command = `OPENCODE_CONFIG_CONTENT=${shellArgument(JSON.stringify(config))} opencode`;
  // 2.x sends requests from a background service that does not see this
  // variable; 1.x does not accept the flag that avoids the service.
  const standalone = `${command} --standalone`;
  const hints = [
    "This replaces any OPENCODE_CONFIG_CONTENT you already set, for this invocation only.",
  ];
  const major = installed.openCodeMajor;
  if (major === undefined) {
    hints.unshift(
      `Could not read the OpenCode version. For OpenCode 2.x, run this instead:\n\n${standalone}\n`,
    );
  }
  return { command: major !== undefined && major >= 2 ? standalone : command, hints };
}

function piSetup({ choice, protocol, localUrl, model }: SetupContext): AgentSetup {
  const custom = choice.provider === "custom";
  if (custom && !model) throw new Error("A custom Pi setup requires a model ID.");
  const provider = custom
    ? protocol === "anthropic"
      ? "anthropic"
      : "openai"
    : choice.provider === "codex"
      ? "openai-codex"
      : choice.provider;
  // Pi's SDK supplies the remaining endpoint path, including /codex/responses.
  const suffix = provider === "openai-codex" ? "/backend-api" : provider === "openai" ? "/v1" : "";
  const setup = {
    provider,
    baseUrl: localUrl + suffix,
    // Supplying models replaces Pi's built-in list; omit it for known providers.
    ...(custom && model ? customPiModels(provider, model) : {}),
  };
  const select = custom ? ` --model ${shellArgument(`${provider}/${model}`)}` : "";
  return {
    command: `AGENT_REQUEST_LOGGER_PI=${shellArgument(JSON.stringify(setup))} pi -e ${shellArgument(piExtension)}${select}`,
    hints: [
      `Only ${provider} models are logged. If Pi starts on another provider, switch with /model.`,
    ],
  };
}

function customPiModels(provider: string, id: string) {
  const anthropic = provider === "anthropic";
  return {
    api: anthropic ? "anthropic-messages" : "openai-responses",
    models: [
      {
        id,
        name: id,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 16_384,
      },
    ],
  };
}
