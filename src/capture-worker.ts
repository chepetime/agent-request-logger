/**
 * Formats and writes captures away from the forwarding thread. Rendering a large
 * conversation takes tens of milliseconds, which would stall every open stream.
 */
import { parentPort, workerData } from "node:worker_threads";
import { type Exchange, saveExchange } from "./capture.js";
import type { FromWorker, ToWorker, WorkerSetup } from "./captures.js";
import { ReviewSession } from "./review.js";

if (!parentPort) throw new Error("This module only runs as a worker thread.");
const port = parentPort;
const { directory, agent, review: reviewing } = workerData as WorkerSetup;
const send = (message: FromWorker) => port.postMessage(message);
const review = reviewing
  ? new ReviewSession(directory, agent, (error) => send({ type: "review-error", error }))
  : undefined;
const saving = new Set<Promise<void>>();

// A Buffer arrives as a plain Uint8Array; view the same bytes as a Buffer again.
const asBuffer = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

async function save(id: number, received: Exchange): Promise<void> {
  const exchange = {
    ...received,
    request: asBuffer(received.request),
    response: asBuffer(received.response),
  };
  try {
    const file = await saveExchange(directory, exchange);
    send({ type: "saved", id, file });
    await review?.add(exchange, file);
  } catch (error) {
    send({ type: "failed", id, error });
  }
}

port.on("message", async (message: ToWorker) => {
  if (message.type === "save") {
    const task = save(message.id, message.exchange).finally(() => saving.delete(task));
    saving.add(task);
  } else if (message.type === "start") {
    await review?.start();
    send({ type: "started", file: review?.file });
  } else {
    await Promise.all([...saving]);
    await review?.flush();
    send({ type: "closed" });
  }
});
