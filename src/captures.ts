import { Worker } from "node:worker_threads";
import type { Exchange } from "./capture.js";

export interface WorkerSetup {
  directory: string;
  agent: string;
  review: boolean;
}
export type ToWorker =
  { type: "save"; id: number; exchange: Exchange } | { type: "start" } | { type: "close" };
export type FromWorker =
  | { type: "saved"; id: number; file: string }
  | { type: "failed"; id: number; error: unknown }
  | { type: "started"; file?: string }
  | { type: "review-error"; error: unknown }
  | { type: "closed" };

export interface Captures {
  /** The current review file, once one exists. A restarted worker begins a new one. */
  readonly reviewFile: string | undefined;
  /** Create the empty review file and return its path, if reviews are on. */
  start(): Promise<string | undefined>;
  /** Write one exchange's files and add it to the review. */
  save(exchange: Exchange): Promise<string>;
  /** Wait for every write, then stop the worker. */
  close(): Promise<void>;
}

interface Waiting {
  resolve: (value?: string) => void;
  reject: (error: unknown) => void;
}

export function createCaptures(
  setup: WorkerSetup & {
    onReviewError: (error: unknown) => void;
    /** Called when a restarted worker moves the review to a new file. */
    onNewReview?: (file: string) => void;
    script?: URL;
  },
): Captures {
  const { directory, agent, review, onReviewError, onNewReview } = setup;
  const script = setup.script ?? new URL("./capture-worker.js", import.meta.url);
  let worker: Worker | undefined;
  let waiting = new Map<number | "start" | "close", Waiting>();
  let lastId = 0;
  let reviewFile: string | undefined;
  let crashed = false;

  function spawn(): Worker {
    const created = new Worker(script, { workerData: { directory, agent, review } });
    const pending = new Map<number | "start" | "close", Waiting>();
    waiting = pending;
    const settle = (key: number | "start" | "close") => {
      const entry = pending.get(key);
      pending.delete(key);
      return entry;
    };
    let crash: unknown;
    created.on("message", (message: FromWorker) => {
      if (message.type === "saved") settle(message.id)?.resolve(message.file);
      else if (message.type === "failed") settle(message.id)?.reject(message.error);
      else if (message.type === "started") {
        reviewFile = message.file;
        settle("start")?.resolve(message.file);
      } else if (message.type === "closed") settle("close")?.resolve();
      else onReviewError(message.error);
    });
    created.on("error", (error) => {
      crash = error;
    });
    // A crash (out of memory on a huge body) fails what it held. The next
    // exchange starts a fresh worker, so forwarding and later captures continue.
    created.on("exit", (status) => {
      if (worker === created) {
        worker = undefined;
        crashed = true;
      }
      const error = crash ?? new Error(`The capture worker exited with status ${status}.`);
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
    });
    return created;
  }

  function request(
    key: number | "start" | "close",
    message: ToWorker,
  ): Promise<string | undefined> {
    if (!worker) {
      worker = spawn();
      if (crashed && review) {
        crashed = false;
        void request("start", { type: "start" }).then(
          (file) => file && onNewReview?.(file),
          onReviewError,
        );
      }
    }
    const target = worker;
    return new Promise((resolve, reject) => {
      waiting.set(key, { resolve, reject });
      target.postMessage(message);
    });
  }

  return {
    get reviewFile() {
      return reviewFile;
    },
    start: () => request("start", { type: "start" }),
    save(exchange) {
      const id = ++lastId;
      return request(id, { type: "save", id, exchange }) as Promise<string>;
    },
    async close() {
      if (!worker) return;
      const closing = worker;
      await request("close", { type: "close" });
      await closing.terminate();
    },
  };
}
