import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { expect, it } from "vitest";
import { decodeBodies, type Exchange } from "../../src/capture.js";
import { captureSummary, tokenSummary } from "../../src/summary.js";

const summaryOf = async (exchange: Exchange) =>
  captureSummary(exchange, "base", await decodeBodies(exchange));
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const stream = (...events: unknown[]) =>
  Buffer.from(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));

const anthropicRequest = {
  model: "claude",
  system: "SYSTEM-TEXT",
  tools: [{ name: "read", description: "TOOL-TEXT" }],
  messages: [{ role: "user", content: "MESSAGE-TEXT é" }],
};
const anthropicStart = {
  type: "message_start",
  message: {
    usage: {
      input_tokens: 10,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 10,
      output_tokens: 1,
    },
  },
};
const anthropicResponse = stream(
  anthropicStart,
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "read" } },
  { type: "content_block_delta", index: 0, delta: { partial_json: '{"path":"ARGUMENT-TEXT"}' } },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
);
const anthropic = (over: Partial<Exchange> = {}): Exchange => ({
  requestId: "id",
  startedAt: new Date("2026-01-02T03:04:05Z"),
  agent: "Example",
  provider: "api.example.com",
  protocol: "anthropic",
  method: "POST",
  url: "/v1/messages?key=QUERY-TEXT",
  status: 200,
  headers: { authorization: "Bearer HEADER-TEXT" },
  request: json(anthropicRequest),
  response: anthropicResponse,
  elapsedMs: 12,
  ...over,
});
const openai = (over: Partial<Exchange> = {}): Exchange =>
  anthropic({
    protocol: "openai",
    url: "/v1/responses",
    request: json({
      model: "gpt",
      instructions: "SYSTEM-TEXT",
      tools: [{ type: "function", name: "read" }],
      input: [{ role: "user", content: "MESSAGE-TEXT" }],
    }),
    response: stream(
      {
        type: "response.output_item.added",
        item: { id: "1", type: "function_call", name: "read", arguments: "ARGUMENT-TEXT" },
      },
      {
        type: "response.completed",
        response: {
          status: "completed",
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 80 },
            output_tokens: 7,
          },
        },
      },
    ),
    ...over,
  });

const shape = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(shape)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape(item)]))
      : null;

it("gives Anthropic and OpenAI requests the same shape and the same meaning of input", async () => {
  const first = await summaryOf(anthropic());
  const second = await summaryOf(openai());
  expect(shape(first)).toEqual(shape(second));
  expect(first).toMatchObject({
    schemaVersion: 1,
    startedAt: "2026-01-02T03:04:05.000Z",
    provider: "api.example.com",
    path: "/v1/messages",
    model: "claude",
    stopReason: "tool_use",
    system: { bytes: 13 },
    tools: [{ name: "read" }],
    // The size is in bytes: "é" takes two.
    messages: [{ role: "user", bytes: 43 }],
    toolCalls: ["read"],
    requestDecoded: true,
    responseDecoded: true,
    incomplete: false,
    files: { request: { name: "base.request.txt", encoding: "identity", truncated: false } },
  });
  expect(first.tokens).toEqual({
    input: 100,
    cachedRead: 80,
    cacheWrite: 10,
    uncachedInput: 10,
    output: 7,
  });
  expect(second.tokens).toEqual({
    input: 100,
    cachedRead: 80,
    cacheWrite: null,
    uncachedInput: 20,
    output: 7,
  });
});

it.each([
  ["anthropic", [], [null, null, null, null, null]],
  ["anthropic", [{ input_tokens: 5, output_tokens: 0 }], [null, null, null, 5, 0]],
  [
    "anthropic",
    [{ input_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: null }],
    [null, 0, null, 5, null],
  ],
  ["openai", [{ prompt_tokens: 5, completion_tokens: 2 }], [5, null, null, null, 2]],
  [
    "openai",
    [{ prompt_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } }],
    [5, 0, null, 5, null],
  ],
  [
    "openai",
    [{ input_tokens: 9, input_tokens_details: { cached_tokens: 4, cache_write_tokens: 3 } }],
    [9, 4, 3, 2, null],
  ],
  ["raw", [{ input_tokens: 5 }], [null, null, null, null, null]],
] as const)(
  "keeps unreported %s counts unknown and reported zeros zero: %j",
  (protocol, usage, expected) => {
    const [input, cachedRead, cacheWrite, uncachedInput, output] = expected;
    expect(tokenSummary([...usage], protocol)).toEqual({
      input,
      cachedRead,
      cacheWrite,
      uncachedInput,
      output,
    });
  },
);

it("reads usage and tool calls from completed JSON responses", async () => {
  const chat = await summaryOf(
    openai({
      url: "/v1/chat/completions",
      request: json({ model: "gpt", messages: [{ role: "system", content: "x" }] }),
      response: json({
        choices: [
          {
            finish_reason: "tool_calls",
            message: { tool_calls: [{ id: "1", function: { name: "read", arguments: "{}" } }] },
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      }),
    }),
  );
  expect(chat).toMatchObject({
    system: null,
    // A decoded request without tools is known to have none.
    tools: [],
    messages: [{ role: "system" }],
    toolCalls: ["read"],
    stopReason: "tool_calls",
    tokens: { input: 3, output: 1 },
  });
});

it.each([
  ["gzip", gzipSync],
  ["br", brotliCompressSync],
  ["deflate", deflateSync],
  ["zstd", zstdCompressSync],
] as const)(
  "reads a %s request and names the encoding of the raw file",
  async (encoding, compress) => {
    const request = compress(json(anthropicRequest));
    const summary = await summaryOf(
      anthropic({ request, headers: { "content-encoding": encoding } }),
    );
    expect(summary.system).toEqual((await summaryOf(anthropic())).system);
    expect(summary.files.request).toMatchObject({ encoding, bytes: request.length });
  },
);

it("reports the parts of an unreadable request as unknown, not as empty", async () => {
  const unknown = {
    requestDecoded: false,
    model: null,
    system: null,
    tools: null,
    messages: null,
  };
  const cut = json(anthropicRequest).subarray(0, 40);
  const truncated = await summaryOf(anthropic({ request: cut, requestTruncated: true }));
  expect(truncated).toMatchObject({
    ...unknown,
    files: { request: { truncated: true } },
    tokens: { input: 100 },
  });
  for (const over of [
    { request: Buffer.from("broken"), headers: { "content-encoding": "gzip" } },
    { request: Buffer.from("[1]") },
    // Cut at the limit, yet what is left still parses.
    { requestTruncated: true },
    { protocol: "raw" as const },
  ]) {
    expect(await summaryOf(anthropic(over))).toMatchObject(unknown);
  }
});

it("marks a cut response and does not report its provisional output count", async () => {
  const response = stream(anthropicStart);
  for (const over of [{ responseIncomplete: true }, { responseTruncated: true }]) {
    const summary = await summaryOf(anthropic({ response, ...over }));
    expect(summary).toMatchObject({
      stopReason: null,
      tokens: { input: 100, output: null },
      incomplete: !!over.responseIncomplete,
      files: { response: { truncated: !!over.responseTruncated } },
    });
  }
  // The stop reason arrived, so the count is final although the connection closed early.
  expect((await summaryOf(anthropic({ responseIncomplete: true }))).tokens.output).toBe(7);
});

it("reports a response that is not from a model as unknown", async () => {
  const summary = await summaryOf(
    anthropic({ status: 502, response: Buffer.from("<html>Bad gateway</html>") }),
  );
  expect(summary).toMatchObject({
    status: 502,
    responseDecoded: false,
    toolCalls: null,
    stopReason: null,
    tokens: { input: null, output: null },
  });
});

it("holds no body text, header value or query string", async () => {
  for (const exchange of [anthropic(), openai()]) {
    expect(JSON.stringify(await summaryOf(exchange))).not.toMatch(/-TEXT/);
  }
});
