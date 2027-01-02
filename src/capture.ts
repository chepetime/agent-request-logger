import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import path from "node:path";
import {
  type BodyText,
  bodyText,
  DEFAULT_MAX_CAPTURE_BYTES,
  decodeResponse,
  parseJson,
} from "./response-decoder.js";
import { captureSummary } from "./summary.js";
import type { Protocol } from "./targets.js";

export interface Exchange {
  requestId?: string;
  /** When the agent's request reached the logger. */
  startedAt?: Date;
  responseEncoding?: string;
  agent: string;
  /** Host name of the upstream. */
  provider?: string;
  protocol: Protocol;
  method: string;
  url: string;
  status: number;
  headers: IncomingHttpHeaders;
  request: Buffer;
  response: Buffer;
  elapsedMs: number;
  responseIncomplete?: boolean;
  /** The body exceeded the capture limit; the copy holds only its beginning. */
  requestTruncated?: boolean;
  responseTruncated?: boolean;
  /** Most bytes to show of a decompressed body. Defaults to the capture limit. */
  displayLimit?: number;
}
export interface Bodies {
  request: BodyText;
  response: BodyText;
}
/** Both bodies as display text, each limited in size. */
export async function decodeBodies(exchange: Exchange): Promise<Bodies> {
  const header = exchange.headers["content-encoding"];
  const limit = exchange.displayLimit ?? DEFAULT_MAX_CAPTURE_BYTES;
  const requestEncoding = (Array.isArray(header) ? header[0] : header) ?? "";
  return {
    request: await bodyText(exchange.request, requestEncoding, limit),
    response: await bodyText(exchange.response, exchange.responseEncoding ?? "", limit),
  };
}
// Names are matched as whole words, so "x-auth-token" and "x_api_key" are hidden
// while "anthropic-beta" and "session_id" remain.
const credentialHeader =
  /(?:^|[-_])(?:authorization|auth|api[-_]?key|token|secret|password|cookie|signature|credentials?)(?:[-_]|$)/i;
export function isCredentialHeader(name: string): boolean {
  return credentialHeader.test(name);
}
export function safeHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      isCredentialHeader(name) ? "[REDACTED]" : value,
    ]),
  );
}
// Short query names that carry credentials (Google's ?key=, signed URLs' ?sig=).
const credentialParameter = /^(?:key|sig)$/i;
function safeUrl(url: string): string {
  return url.replaceAll(/([?&])([^=&]+)=[^&]*/g, (whole, separator, name) => {
    let decoded = name;
    try {
      decoded = decodeURIComponent(name);
    } catch {
      /* A malformed escape is matched as written. */
    }
    return isCredentialHeader(decoded) || credentialParameter.test(decoded)
      ? `${separator}${name}=[REDACTED]`
      : whole;
  });
}
function code(value: unknown): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "null");
  // Captured prompts may contain Markdown fences of their own. The enclosing
  // fence must be longer or the rest of the capture would render incorrectly.
  // A loop, not Math.max(...): long sessions hold more runs than the stack takes.
  let longest = 2;
  for (const [run] of text.matchAll(/`{3,}/g)) longest = Math.max(longest, run.length);
  const delimiter = "`".repeat(longest + 1);
  return `${delimiter}\n${text}\n${delimiter}`;
}
export function responseSummary(text: string, protocol: Protocol): string {
  const decoded = decodeResponse(text, protocol);
  const sections: string[] = [];
  if (decoded.text) sections.push(`### Assistant text\n\n${code(decoded.text)}`);
  if (decoded.reasoning) sections.push(`### Reasoning\n\n${code(decoded.reasoning)}`);
  if (decoded.tools.length) sections.push(`### Tool calls\n\n${code(decoded.tools)}`);
  if (decoded.usage.length) sections.push(`### Token usage\n\n${code(decoded.usage)}`);
  return sections.join("\n\n") || code(decoded.payloads.length ? decoded.payloads : text);
}

const cutNote = (body: "Request" | "Response") =>
  `${body} body was decompressed only up to the display limit; the rest is left out here. ` +
  `The .${body.toLowerCase()}.txt file keeps the bytes as received.`;

export function markdown(exchange: Exchange, bodies: Bodies): string {
  const text = bodies.request.text;
  const request = bodies.request.cut ? undefined : parseJson(text);
  const responseText = bodies.response.text;
  const notes = [
    exchange.responseIncomplete &&
      "Response stream closed before the upstream finished; capture may be incomplete.",
    exchange.requestTruncated &&
      "Request body exceeded the capture limit; only its beginning was saved.",
    exchange.responseTruncated &&
      "Response body exceeded the capture limit; only its beginning was saved.",
    bodies.request.cut && cutNote("Request"),
    bodies.response.cut && cutNote("Response"),
  ].filter(Boolean);
  const sections = [
    "# Agent HTTP capture",
    [
      exchange.agent,
      `Request: ${exchange.requestId ?? "unassigned"}`,
      `${exchange.method} ${safeUrl(exchange.url)} → ${exchange.status} (${exchange.elapsedMs} ms)`,
      ...notes.map((note) => `> ${note}`),
    ].join("\n\n"),
    `## Request headers\n\n${code(safeHeaders(exchange.headers))}`,
  ];
  if (request && exchange.protocol !== "raw") {
    const system = request.system ?? request.instructions;
    if (system != null) sections.push(`## System instructions\n\n${code(system)}`);
    if (request.tools) sections.push(`## Tools\n\n${code(request.tools)}`);
    const messages = request.messages ?? request.input;
    if (messages) sections.push(`## Messages\n\n${code(messages)}`);
  }
  sections.push(`## Complete request\n\n${code(request ?? text)}`);
  sections.push(`## Response\n\n${responseSummary(responseText, exchange.protocol)}`);
  // Keep unrecognized events and provider-specific fields visible as well.
  sections.push(`## Complete response stream\n\n${code(responseText)}`);
  return `${sections.join("\n\n")}\n`;
}
export async function saveExchange(directory: string, exchange: Exchange): Promise<string> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const prefix = `${new Date().toISOString().replaceAll(":", "-")}_${exchange.requestId ?? randomUUID()}`;
  const base = path.join(directory, prefix);
  await Promise.all([
    fs.writeFile(`${base}.request.txt`, exchange.request, { mode: 0o600 }),
    fs.writeFile(`${base}.response.txt`, exchange.response, { mode: 0o600 }),
  ]);
  // Decoded after the raw files, so those exist even if this fails.
  const bodies = await decodeBodies(exchange);
  await fs.writeFile(`${base}.md`, markdown(exchange, bodies), { mode: 0o600 });
  // Written last, and whole at once: a visible .json file means the capture is ready to read.
  const temporary = path.join(directory, `.${prefix}.json.tmp`);
  await fs.writeFile(
    temporary,
    `${JSON.stringify(captureSummary(exchange, prefix, bodies), null, 2)}\n`,
    {
      mode: 0o600,
    },
  );
  await fs.rename(temporary, `${base}.json`);
  return `${base}.md`;
}
