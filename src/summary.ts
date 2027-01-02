import type { Bodies, Exchange } from "./capture.js";
import { asText, fingerprint, messageList, toolName } from "./conversation.js";
import { type BodyText, decodeResponse, parseJson } from "./response-decoder.js";

export const SUMMARY_SCHEMA_VERSION = 1;

/** A part of the request: a hash that ignores caching markers, and the size of its JSON. */
export interface PartSummary {
  hash: string;
  bytes: number;
}
export interface BodyFile {
  name: string;
  /** Content encoding of the saved bytes. */
  encoding: string;
  bytes: number;
  truncated: boolean;
  /** The .md file and this summary read only the beginning of the decompressed body. */
  displayTruncated: boolean;
}
/** Null always means unknown. docs/summary-schema.md explains every field. */
export interface CaptureSummary {
  schemaVersion: typeof SUMMARY_SCHEMA_VERSION;
  requestId: string | null;
  startedAt: string | null;
  durationMs: number;
  agent: string;
  protocol: Exchange["protocol"];
  provider: string | null;
  model: string | null;
  method: string;
  path: string;
  status: number;
  stopReason: string | null;
  tokens: TokenSummary;
  system: PartSummary | null;
  tools: Array<PartSummary & { name: string }> | null;
  messages: Array<PartSummary & { role: string }> | null;
  toolCalls: string[] | null;
  requestDecoded: boolean;
  responseDecoded: boolean;
  incomplete: boolean;
  files: { request: BodyFile; response: BodyFile; markdown: string };
}
export interface TokenSummary {
  /** Everything the model read, cached or not. */
  input: number | null;
  cachedRead: number | null;
  cacheWrite: number | null;
  /** Read neither from the cache nor written to it. */
  uncachedInput: number | null;
  output: number | null;
}

const NO_TOKENS: TokenSummary = {
  input: null,
  cachedRead: null,
  cacheWrite: null,
  uncachedInput: null,
  output: null,
};

function part(value: unknown): PartSummary {
  return {
    hash: fingerprint(value),
    bytes: Buffer.byteLength(JSON.stringify(value) ?? ""),
  };
}

const field = (value: unknown, name: string): unknown =>
  value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;

// A stream repeats or grows its counts in later events, so the largest is the final one.
function largest(values: unknown[]): number | null {
  let result: number | null = null;
  for (const value of values) {
    if (typeof value === "number" && (result === null || value > result)) result = value;
  }
  return result;
}

/** Pure: give both providers' usage one meaning. A count that was not reported stays null. */
export function tokenSummary(usage: unknown[], protocol: Exchange["protocol"]): TokenSummary {
  const count = (...names: string[]) =>
    largest(usage.flatMap((entry) => names.map((name) => field(entry, name))));
  if (protocol === "anthropic") {
    // Anthropic's input_tokens leaves out both kinds of cached tokens.
    const uncachedInput = count("input_tokens");
    const cachedRead = count("cache_read_input_tokens");
    const cacheWrite = count("cache_creation_input_tokens");
    const known = uncachedInput !== null && cachedRead !== null && cacheWrite !== null;
    return {
      input: known ? uncachedInput + cachedRead + cacheWrite : null,
      cachedRead,
      cacheWrite,
      uncachedInput,
      output: count("output_tokens"),
    };
  }
  if (protocol === "openai") {
    // OpenAI's input count already holds the cached tokens and gives them as a detail.
    const input = count("input_tokens", "prompt_tokens");
    const detail = (name: string) =>
      largest(
        usage.flatMap((entry) =>
          ["input_tokens_details", "prompt_tokens_details"].map((group) =>
            field(field(entry, group), name),
          ),
        ),
      );
    const cachedRead = detail("cached_tokens");
    const cacheWrite = detail("cache_write_tokens");
    const rest =
      input === null || cachedRead === null ? null : input - cachedRead - (cacheWrite ?? 0);
    return {
      input,
      cachedRead,
      cacheWrite,
      uncachedInput: rest !== null && rest >= 0 ? rest : null,
      output: count("output_tokens", "completion_tokens"),
    };
  }
  return { ...NO_TOKENS };
}

function requestParts(exchange: Exchange, request: BodyText) {
  const parsed =
    exchange.protocol === "raw" || exchange.requestTruncated || request.cut
      ? undefined
      : parseJson(request.text);
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  if (!body) {
    return { requestDecoded: false, model: null, system: null, tools: null, messages: null };
  }
  const system = body.system ?? body.instructions;
  const messages = messageList(body);
  // An absent list is known to be empty; one of another shape is not understood.
  const tools = body.tools == null ? [] : Array.isArray(body.tools) ? body.tools : undefined;
  return {
    requestDecoded: true,
    model: typeof body.model === "string" ? body.model : null,
    system: system == null ? null : part(system),
    tools: tools?.map((tool: unknown) => ({ name: toolName(tool), ...part(tool) })) ?? null,
    messages:
      messages?.map((message) => ({
        role: asText(field(message, "role") ?? field(message, "type") ?? "unknown"),
        ...part(message),
      })) ?? null,
  };
}

function responseParts(exchange: Exchange, body: BodyText) {
  const response = decodeResponse(body.text, exchange.protocol);
  const responseDecoded = exchange.protocol !== "raw" && response.payloads.length > 0;
  const stopReason = response.stopReason ?? null;
  const tokens = tokenSummary(response.usage, exchange.protocol);
  // A stream's first event can hold a provisional output count. Without the end, it is not the total.
  const cut = exchange.responseIncomplete || exchange.responseTruncated || body.cut;
  if (cut && !stopReason) tokens.output = null;
  return {
    responseDecoded,
    stopReason,
    tokens,
    toolCalls: responseDecoded ? response.tools.map((tool) => asText(tool.name)) : null,
  };
}

/** Pure: the machine-readable summary of one exchange. It holds no body text and no header. */
export function captureSummary(exchange: Exchange, base: string, bodies: Bodies): CaptureSummary {
  const header = exchange.headers["content-encoding"];
  const requestEncoding = (Array.isArray(header) ? header[0] : header) || "identity";
  const responseEncoding = exchange.responseEncoding || "identity";
  const { requestDecoded, model, ...request } = requestParts(exchange, bodies.request);
  const { responseDecoded, stopReason, tokens, toolCalls } = responseParts(
    exchange,
    bodies.response,
  );
  return {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    requestId: exchange.requestId ?? null,
    startedAt: exchange.startedAt?.toISOString() ?? null,
    durationMs: exchange.elapsedMs,
    agent: exchange.agent,
    protocol: exchange.protocol,
    provider: exchange.provider ?? null,
    model,
    method: exchange.method,
    path: exchange.url.split("?")[0],
    status: exchange.status,
    stopReason,
    tokens,
    ...request,
    toolCalls,
    requestDecoded,
    responseDecoded,
    incomplete: !!exchange.responseIncomplete,
    files: {
      request: {
        name: `${base}.request.txt`,
        encoding: requestEncoding,
        bytes: exchange.request.length,
        truncated: !!exchange.requestTruncated,
        displayTruncated: bodies.request.cut,
      },
      response: {
        name: `${base}.response.txt`,
        encoding: responseEncoding,
        bytes: exchange.response.length,
        truncated: !!exchange.responseTruncated,
        displayTruncated: bodies.response.cut,
      },
      markdown: `${base}.md`,
    },
  };
}
