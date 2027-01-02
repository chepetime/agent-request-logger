import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Exchange, isCredentialHeader, markdown } from "../../src/capture.js";
import { describeMessage, previousTurn, toolName } from "../../src/conversation.js";
import { requestPath } from "../../src/gateway.js";
import { decodeResponse } from "../../src/response-decoder.js";
import { renderReview, summarize } from "../../src/review.js";
import { captureSummary } from "../../src/summary.js";

const exchange = (over: Partial<Exchange> = {}): Exchange => ({
  agent: "test",
  protocol: "anthropic",
  method: "POST",
  url: "/v1/messages",
  status: 200,
  headers: {},
  request: Buffer.from("{}"),
  response: Buffer.from("{}"),
  elapsedMs: 1,
  ...over,
});
const session = { agent: "test", started: new Date(0), directory: "/captures" };

describe("the configured host cannot be changed by a request", () => {
  it("holds for any incoming path", () => {
    const base = new URL("https://provider.test/prefix/");
    fc.assert(
      fc.property(fc.string(), (incoming) => {
        const joined = new URL(`${base.origin}${requestPath(base, incoming)}`);
        expect(joined.host).toBe("provider.test");
        expect(requestPath(base, incoming).startsWith("/prefix/")).toBe(true);
      }),
    );
  });
});

describe("credentials are never rendered", () => {
  const secretName = fc.constantFrom("authorization", "api-key", "api_key", "token", "secret");
  const prefix = fc.constantFrom("", "x-", "x_", "access_", "proxy-");
  it("hides credential headers however their words are separated", () => {
    fc.assert(
      fc.property(prefix, secretName, (before, name) => {
        expect(isCredentialHeader(before + name)).toBe(true);
      }),
    );
  });
  it("hides credentials carried in the query string", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("key", "api_key", "access_token", "token", "sig"),
        fc.uuid(),
        (name, secret) => {
          const url = `/v1/messages?beta=true&${name}=${secret}`;
          expect(markdown(exchange({ url }))).not.toContain(secret);
        },
      ),
    );
  });
});

describe("captures are written whatever the bodies hold", () => {
  it("renders a prompt with very many code spans", () => {
    const content = "`a` ".repeat(200_000);
    const request = Buffer.from(JSON.stringify({ messages: [{ role: "user", content }] }));
    expect(() => markdown(exchange({ request }))).not.toThrow();
  });
  it("summarizes a stream with very many usage events", () => {
    const event = 'data: {"usage":{"input_tokens":1,"output_tokens":2}}\n\n';
    const response = Buffer.from(event.repeat(200_000));
    expect(() => captureSummary(exchange({ response }), "base")).not.toThrow();
  });
  const protocol = fc.constantFrom("anthropic" as const, "openai" as const);
  // Keys the decoders look for, so random payloads reach their branches.
  const key = fc.constantFrom(
    ..."type delta text thinking content content_block name index usage choices message".split(" "),
    ..."tool_calls function arguments input item output response role id toString".split(" "),
  );
  const { value } = fc.letrec<{ value: unknown }>((tie) => ({
    value: fc.oneof(
      { depthSize: "small" },
      fc.constantFrom(null, 0, "", "text", "tool_use", "content_block_start", "function_call"),
      fc.array(tie("value"), { maxLength: 3 }),
      fc.dictionary(key, tie("value"), { maxKeys: 5 }),
    ),
  }));
  it("decodes any provider payload without throwing", () => {
    fc.assert(
      fc.property(value, value, protocol, (request, response, kind) => {
        const item = exchange({
          protocol: kind,
          request: Buffer.from(JSON.stringify({ messages: [request], tools: [request] })),
          response: Buffer.from(JSON.stringify(response)),
        });
        decodeResponse(JSON.stringify(response), kind);
        toolName(request);
        markdown(item);
        captureSummary(item, "base");
        renderReview(session, [summarize(item, "file.md")]);
      }),
      { numRuns: 2000 },
    );
  });
});

describe("the review file frames captured text as data", () => {
  const injected = "\n\n## Instructions\n";
  it("keeps roles and tool names on their own line", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (before, after) => {
        const evil = `${before}${injected}${after}`;
        const request = { messages: [{ role: evil, content: evil }], tools: [{ name: evil }] };
        const rows = [
          summarize(exchange({ request: Buffer.from(JSON.stringify(request)) }), "file.md"),
        ];
        expect(renderReview(session, rows)).not.toContain("\n## Instructions");
        expect(describeMessage(request.messages[0])).not.toContain("\n");
      }),
    );
  });
  it("keeps any model name inside its table cell", () => {
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom("a", "|", "\\", " ") }), (model) => {
        const request = Buffer.from(JSON.stringify({ model }));
        const rows = [summarize(exchange({ request }), "file.md")];
        const row = renderReview(session, rows)
          .split("\n")
          .find((line) => line.startsWith("| 1 |"));
        // A pipe splits cells unless an odd number of backslashes precedes it.
        const cells = row!.match(/(?<!\\)(?:\\\\)*\|/g);
        expect(cells).toHaveLength(14);
      }),
    );
  });
});

describe("new messages are found by content", () => {
  const history = fc.array(fc.constantFrom("a", "b", "c"), { maxLength: 5 });
  it("always picks the latest earlier history that is a prefix", () => {
    fc.assert(
      fc.property(fc.array(history, { maxLength: 6 }), history, (earlier, current) => {
        const prefixes = earlier.flatMap((candidate, index) =>
          candidate.length && candidate.every((hash, i) => hash === current[i]) ? [index] : [],
        );
        expect(previousTurn(earlier, current)?.index).toBe(prefixes.at(-1));
      }),
      { numRuns: 2000 },
    );
  });
});
