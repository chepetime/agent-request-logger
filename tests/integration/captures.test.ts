import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import type { Exchange } from "../../src/capture.js";
import { createCaptures } from "../../src/captures.js";

// Stands in for the compiled worker: it dies on request, as when memory runs out.
const stub = `
  import { parentPort } from "node:worker_threads";
  parentPort.on("message", (message) => {
    if (message.exchange?.url === "crash") throw new Error("boom");
    if (message.type === "start") parentPort.postMessage({ type: "started", file: "review" });
    if (message.type === "save") parentPort.postMessage({ type: "saved", id: message.id, file: "ok" });
    if (message.type === "close") parentPort.postMessage({ type: "closed" });
  });
`;

it("fails what a crashed worker held and keeps saving afterwards", async () => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "logger-worker-"));
  const script = path.join(scratch, "stub.mjs");
  await fs.writeFile(script, stub);
  const reviews: string[] = [];
  const captures = createCaptures({
    directory: scratch,
    agent: "test",
    review: true,
    onReviewError() {},
    onNewReview: (file) => reviews.push(file),
    script: pathToFileURL(script),
  });
  const exchange = (url: string) => ({ url }) as Exchange;
  await expect(captures.save(exchange("crash"))).rejects.toThrow("boom");
  await expect(captures.save(exchange("fine"))).resolves.toBe("ok");
  expect(reviews).toEqual(["review"]);
  await captures.close();
  await fs.rm(scratch, { recursive: true, force: true });
});
