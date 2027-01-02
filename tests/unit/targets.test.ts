import { expect, it } from "vitest";
import { type Choice, catalogue, resolveTarget, upstreamUrl } from "../../src/targets.js";

it("routes every retained provider through the selected local port", () => {
  for (const [agent, entry] of Object.entries(catalogue))
    for (const provider of Object.keys(entry.routes)) {
      const target = resolveTarget({ agent: agent as Choice["agent"], provider }, 9876);
      expect(target.upstream.protocol).toBe("https:");
      expect(target.command).toContain("9876");
    }
});

it("keeps the ChatGPT-specific paths distinct between agents", () => {
  expect(resolveTarget({ agent: "codex", provider: "chatgpt" }, 1234).command).toContain(
    "/backend-api/codex",
  );
  expect(resolveTarget({ agent: "pi", provider: "codex" }, 1234).command).toContain(
    'http://127.0.0.1:1234/backend-api"',
  );
});

it.each([
  { openCodeMajor: 1, standalone: false, hinted: false },
  { openCodeMajor: 2, standalone: true, hinted: false },
  { openCodeMajor: undefined, standalone: false, hinted: true },
])("avoids the background service for OpenCode $openCodeMajor", (expected) => {
  const target = resolveTarget({ agent: "opencode", provider: "openai" }, 1234, {
    openCodeMajor: expected.openCodeMajor,
  });
  expect(target.command.endsWith(" opencode --standalone")).toBe(expected.standalone);
  expect(target.hints.join("\n").includes("--standalone")).toBe(expected.hinted);
});

it("rejects removed or unknown saved routes rather than changing providers", () => {
  expect(() => resolveTarget({ agent: "claude-code", provider: "unavailable" }, 8787)).toThrow(
    "--force",
  );
  expect(() =>
    resolveTarget({ agent: "unknown", provider: "openai" } as unknown as Choice, 8787),
  ).toThrow("--force");
});

it("requires a real model choice for Pi custom endpoints", () => {
  expect(() =>
    resolveTarget(
      {
        agent: "pi",
        provider: "custom",
        customBaseUrl: "http://localhost:8001",
        customRenderer: "anthropic",
      },
      8787,
    ),
  ).toThrow("model ID");
  const target = resolveTarget(
    {
      agent: "pi",
      provider: "custom",
      customBaseUrl: "http://localhost:8001",
      customRenderer: "anthropic",
      customModel: "local-model",
    },
    8787,
  );
  expect(target.command).toContain("--model 'anthropic/local-model'");
});

it.each([
  "ftp://host",
  "https://user:pass@host",
  "https://host?key=secret",
  "https://host#fragment",
])("rejects an unsuitable upstream %s", (url) => {
  expect(() => upstreamUrl(url)).toThrow();
});
