import { type Captures, createCaptures } from "./captures.js";
import type { StartOptions } from "./cli.js";
import { formatError, LoggerError } from "./errors.js";
import { createGateway, type Gateway } from "./gateway.js";
import { detectInstalled } from "./installed.js";
import { readPreference, writePreference } from "./preferences.js";
import { resolveTarget, type Target } from "./targets.js";
import { choose } from "./wizard.js";

/** Grace period for capture writes after Ctrl+C before the process gives up. */
const SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * Choose a setup, start the proxy, and resolve after a shutdown signal once
 * open streams are recorded. Resolves immediately when setup is cancelled.
 */
export async function start(options: StartOptions): Promise<void> {
  const target = await selectTarget(options);
  if (!target) return;

  const report = (error: unknown) => console.error(formatError(error, options.debug));
  const captures = createCaptures({
    directory: options.logDir,
    agent: target.name,
    review: options.review,
    onReviewError: (error) =>
      report(new LoggerError("CAPTURE_FAILED", "Could not update the review file.", error)),
    onNewReview: (file) => console.log(`The review continues in ${file}`),
  });
  const gateway = createGateway({
    target,
    directory: options.logDir,
    override: options.testUpstream,
    save: captures.save,
    onCapture: (file) => console.log(`Captured ${file}`),
    onError: report,
  });
  await listen(gateway, options.port);
  const reviewFile = await captures.start();
  printInstructions(target, options, reviewFile);
  await stopOnSignal(gateway, captures);
}

async function selectTarget(options: StartOptions): Promise<Target | undefined> {
  // --force ignores the saved setup but keeps it until a new one replaces it,
  // so cancelling the wizard never loses a working configuration.
  const saved = options.force ? undefined : await readPreference(options.preferenceFile);
  if (saved) {
    try {
      return resolveTarget(saved, options.port, await detectInstalled(saved.agent));
    } catch (error) {
      console.warn(
        formatError(
          new LoggerError(
            "SETUP_FAILED",
            "Saved setup could not be loaded; choose a setup again.",
            error,
          ),
        ),
      );
    }
  }

  const selected = await choose(options.force || !!saved);
  if (!selected) return;
  const installed = await detectInstalled(selected.choice.agent);
  const target = resolveTarget(selected.choice, options.port, installed);
  if (selected.remember) {
    try {
      await writePreference(options.preferenceFile, selected.choice);
    } catch (error) {
      // Remembering is optional: an unwritable preference directory should not
      // prevent logging with the setup the user just selected.
      console.warn(
        formatError(new LoggerError("PREFERENCES_FAILED", "Could not remember the setup.", error)),
      );
    }
  }
  return target;
}

async function listen(gateway: Gateway, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    gateway.server.once("error", (error) =>
      reject(
        new LoggerError(
          "LISTEN_FAILED",
          `Cannot listen on 127.0.0.1:${port}. Use --port to choose another port.`,
          error,
        ),
      ),
    );
    gateway.server.listen(port, "127.0.0.1", resolve);
  });
}

function stopOnSignal(gateway: Gateway, captures: Captures): Promise<void> {
  return new Promise((resolve) => {
    const stop = (signal: NodeJS.Signals) => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      // A second signal exits at once, even if a capture write is stuck.
      process.once(signal, () => process.exit(130));
      console.log("\nStopping; saving open captures…");
      const timeout = setTimeout(() => {
        console.error("Capture writes did not finish in time; some files may be missing.");
        process.exit(1);
      }, SHUTDOWN_TIMEOUT_MS);
      timeout.unref();
      void gateway
        .close()
        .then(() => captures.close())
        .then(() => {
          clearTimeout(timeout);
          if (captures.reviewFile) console.log(`Review: ${captures.reviewFile}`);
          resolve();
        });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

function printInstructions(target: Target, options: StartOptions, reviewFile?: string): void {
  console.log(
    `\n${target.name}\nListening: http://127.0.0.1:${options.port}\nUpstream: ${target.upstream}\nCaptures: ${options.logDir}`,
  );
  if (reviewFile) {
    console.log(
      `Review: ${reviewFile}\nUpdates after each capture. Ask an agent: "Read ${reviewFile}"`,
    );
  }
  if (options.testUpstream) console.log(`TEST UPSTREAM OVERRIDE: ${options.testUpstream}`);
  console.log(`\nRun in another terminal:\n\n${target.command}\n`);
  for (const hint of target.hints) console.log(hint);
  console.log("\nCtrl+C stops the logger. Use --force to choose another setup.");
}
