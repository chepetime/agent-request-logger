import * as zlib from "node:zlib";
import { asText } from "./conversation.js";
import type { Protocol } from "./targets.js";

interface ToolCall {
  name: string;
  arguments: string;
}
interface Conversation {
  text: string;
  reasoning: string;
  tools: Map<string, ToolCall>;
  usage: unknown[];
  stopReason?: string;
}
export interface DecodedResponse {
  text: string;
  reasoning: string;
  tools: ToolCall[];
  usage: unknown[];
  /** Why the model stopped, as the provider reported it (end_turn, stop, completed…). */
  stopReason?: string;
  /** Token totals across all usage objects; absent when the provider sent none. */
  inputTokens?: number;
  outputTokens?: number;
  /** Parsed payloads are retained when no known text or tool shape was found. */
  payloads: unknown[];
}

// Provider payloads are untrusted and change independently of this package.
// Check containers as they are read; the full payload is not schema-validated.
// The complete stream is also kept in the Markdown capture.
function array(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

/** Bytes kept per body for captures, and shown of a body after decompression. */
export const DEFAULT_MAX_CAPTURE_BYTES = 64 * 1024 * 1024;

export interface BodyText {
  text: string;
  /** Decompression stopped at the limit; the text is only the beginning of the body. */
  cut: boolean;
}

function decompressor(encoding: string): zlib.Gunzip | undefined {
  switch (encoding) {
    case "gzip":
      return zlib.createGunzip();
    case "br":
      return zlib.createBrotliDecompress() as unknown as zlib.Gunzip;
    case "deflate":
      return zlib.createInflate() as unknown as zlib.Gunzip;
    case "zstd": {
      const create = (zlib as unknown as { createZstdDecompress?: () => zlib.Gunzip })
        .createZstdDecompress;
      if (!create) throw new Error("zstd requires Node 22.15+ or 23.8+");
      return create();
    }
    case "":
    case "identity":
      return undefined;
    default:
      throw new Error(`unsupported content encoding: ${encoding}`);
  }
}

/**
 * A body as text for display. A small compressed body can expand without bound,
 * so decompression is streamed and stops after `limit` bytes.
 */
export async function bodyText(bytes: Buffer, encoding: string, limit: number): Promise<BodyText> {
  try {
    const stream = decompressor(encoding.toLowerCase());
    // An uncompressed body was already limited when it was copied.
    if (!stream) return { text: bytes.toString(), cut: false };
    stream.end(bytes);
    const chunks: Buffer[] = [];
    let size = 0;
    let cut = false;
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      const room = limit - size;
      cut = chunk.length > room;
      chunks.push(cut ? chunk.subarray(0, room) : chunk);
      size += chunk.length;
      // Leaving the loop destroys the stream, which ends the decompression.
      if (cut) break;
    }
    return { text: Buffer.concat(chunks).toString(), cut };
  } catch (error) {
    return {
      text: `[Body could not be decoded: ${(error as Error).message}. Original bytes are in .request.txt]`,
      cut: false,
    };
  }
}

export function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function streamEvents(text: string): any[] {
  return text.split(/\r?\n\r?\n/).flatMap((event) => {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") return [];
    const payload = parseJson(data);
    return payload ? [payload] : [];
  });
}

/** Decode either SSE events or one completed JSON response into display data. */
export function decodeResponse(text: string, protocol: Protocol): DecodedResponse {
  const events = streamEvents(text);
  const payloads = events.length ? events : [parseJson(text)].filter(Boolean);
  const conversation: Conversation = {
    text: "",
    reasoning: "",
    tools: new Map(),
    usage: [],
  };

  if (protocol !== "raw") {
    for (const event of payloads) {
      appendUsage(conversation, event);
      if (protocol === "anthropic") appendAnthropic(conversation, event);
      else appendOpenAI(conversation, event, events.length > 0);
    }
  }

  return {
    text: conversation.text,
    reasoning: conversation.reasoning,
    tools: [...conversation.tools.values()],
    usage: conversation.usage,
    stopReason: conversation.stopReason,
    inputTokens: tokenCount(conversation.usage, ["input_tokens", "prompt_tokens"]),
    outputTokens: tokenCount(conversation.usage, ["output_tokens", "completion_tokens"]),
    payloads,
  };
}

// Streams report usage in several events (Anthropic: input at the start,
// output at the end), and later events repeat or grow earlier counts.
function tokenCount(usage: unknown[], names: string[]): number | undefined {
  let largest: number | undefined;
  for (const entry of usage) {
    for (const name of names) {
      const value = (entry as Record<string, unknown> | null)?.[name];
      if (typeof value === "number" && (largest === undefined || value > largest)) largest = value;
    }
  }
  return largest;
}

function setStop(result: Conversation, value: unknown): void {
  if (typeof value === "string" && value) result.stopReason = value;
}

function appendUsage(result: Conversation, event: any): void {
  for (const usage of [event.usage, event.message?.usage, event.response?.usage]) {
    if (usage) result.usage.push(usage);
  }
}

function appendAnthropic(result: Conversation, event: any): void {
  setStop(result, event.delta?.stop_reason ?? event.stop_reason);
  if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
    result.tools.set(asText(event.index), { name: event.content_block.name, arguments: "" });
  }
  if (typeof event.delta?.text === "string") result.text += event.delta.text;
  if (typeof event.delta?.thinking === "string") result.reasoning += event.delta.thinking;
  if (typeof event.delta?.partial_json === "string") {
    const tool = result.tools.get(asText(event.index));
    if (tool) tool.arguments += event.delta.partial_json;
  }

  // A non-streaming Messages response carries complete blocks instead of deltas.
  for (const block of array(event.content)) {
    if (block?.type === "text") result.text += asText(block.text);
    if (block?.type === "thinking") result.reasoning += asText(block.thinking);
    if (block?.type === "tool_use") {
      result.tools.set(block.id, { name: block.name, arguments: JSON.stringify(block.input) });
    }
  }
}

function appendOpenAI(result: Conversation, event: any, streaming: boolean): void {
  if (event.type === "response.output_text.delta") result.text += asText(event.delta);
  if (event.type === "response.reasoning_summary_text.delta")
    result.reasoning += asText(event.delta);
  if (event.type === "response.output_item.added" && event.item?.type === "function_call") {
    result.tools.set(event.item.id, {
      name: event.item.name,
      arguments: event.item.arguments ?? "",
    });
  }
  if (event.type === "response.function_call_arguments.delta") {
    const tool = result.tools.get(event.item_id);
    if (tool) tool.arguments += asText(event.delta);
  }

  for (const choice of array(event.choices)) {
    appendChatMessage(result, choice?.delta ?? choice?.message);
    setStop(result, choice?.finish_reason);
  }
  if (event.type === "response.completed" || event.type === "response.incomplete") {
    setStop(result, event.response?.incomplete_details?.reason ?? event.response?.status);
  }
  if (!streaming && event.object === "response") {
    setStop(result, event.incomplete_details?.reason ?? event.status);
  }

  // A completed stream repeats output items in its final response event.
  // Read those only for JSON responses, or the text would be counted twice.
  if (!streaming) appendCompletedOutput(result, event.output);
}

function appendChatMessage(result: Conversation, message: any): void {
  if (typeof message?.content === "string") result.text += message.content;
  result.reasoning += asText(message?.reasoning_content);
  for (const call of array(message?.tool_calls)) {
    if (!call || typeof call !== "object") continue;
    // Stream fragments identify a call by index; complete messages use an ID.
    const key = asText(call.index ?? call.id);
    const tool = result.tools.get(key) ?? { name: "", arguments: "" };
    tool.name += asText(call.function?.name);
    tool.arguments += asText(call.function?.arguments);
    result.tools.set(key, tool);
  }
}

function appendCompletedOutput(result: Conversation, output: unknown): void {
  for (const item of array(output)) {
    for (const content of array(item?.content)) {
      if (content?.type === "output_text") result.text += asText(content.text);
    }
    if (item?.type === "function_call") {
      result.tools.set(item.id, { name: item.name, arguments: item.arguments });
    }
  }
}
