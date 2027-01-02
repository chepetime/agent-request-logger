// Forwarding cost over loopback: direct, through a bare TCP relay, and through
// the logger. Run `pnpm bench`. The relay is about the least a Node proxy can
// cost, so it shows how much of the logger's cost is the logger's own.
//
// The upstream, each proxy, and the client are separate processes, so a proxy's
// CPU time is only its own.
import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const MIB = 1024 * 1024;
const BODY = 256 * MIB;
const SMALL_BODY = MIB;
const BLOCK = Buffer.alloc(64 * 1024, "x");
const REPEATS = 5;
// A monotonic clock that all processes on the machine share.
const now = () => Number(process.hrtime.bigint()) / 1e6;

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.send({ port: server.address().port });
  process.on("disconnect", () => process.exit());
}

async function write(stream, bytes) {
  for (let sent = 0; sent < bytes; sent += BLOCK.length) {
    const block = BLOCK.subarray(0, Math.min(BLOCK.length, bytes - sent));
    if (!stream.write(block)) await once(stream, "drain");
  }
  stream.end();
}

async function upstream() {
  await listen(
    http.createServer((request, response) => {
      const query = new URL(request.url, "http://x").searchParams;
      request.resume();
      request.on("end", () => {
        if (!query.has("chunks")) return void write(response, Number(query.get("down") ?? 2));
        let left = Number(query.get("chunks"));
        response.writeHead(200, { "content-type": "text/event-stream" });
        const timer = setInterval(() => {
          const delta = "a token or two of model output";
          response.write(`data: {"at":${now()},"choices":[{"delta":{"content":"${delta}"}}]}\n\n`);
          if (--left === 0) {
            clearInterval(timer);
            response.end();
          }
        }, 5);
      });
    }),
  );
}

async function relay(port) {
  await listen(
    net.createServer((client) => {
      const server = net.connect(port, "127.0.0.1");
      for (const socket of [client, server]) socket.setNoDelay().on("error", () => {});
      client.pipe(server);
      server.pipe(client);
    }),
  );
}

// The gateway as the CLI runs it, with captures and the review on a worker.
async function logger(origin) {
  const { createGateway } = await import("../dist/gateway.js");
  const { createCaptures } = await import("../dist/captures.js");
  const { resolveTarget } = await import("../dist/targets.js");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "logger-bench-"));
  const captures = createCaptures({
    directory,
    agent: "bench",
    review: true,
    onReviewError: console.error,
  });
  const gateway = createGateway({
    target: resolveTarget(
      { agent: "codex", provider: "custom", customBaseUrl: origin, customRenderer: "openai" },
      8787,
    ),
    directory,
    save: (exchange) => captures.save(exchange),
  });
  process.on("message", async (message) => {
    if (message === "flush") await gateway.flush();
    if (message === "clean") await fs.rm(directory, { recursive: true, force: true });
    process.send({ cpu: process.cpuUsage() });
  });
  await listen(gateway.server);
}

async function start(name, value) {
  const child = fork(new URL(import.meta.url), [name, String(value ?? "")]);
  const [{ port }] = await once(child, "message");
  return { child, port };
}

async function ask(child, message) {
  child.send(message);
  const [{ cpu }] = await once(child, "message");
  return (cpu.user + cpu.system) / 1000;
}

function exchange(port, url, upload, onData) {
  return new Promise((resolve, reject) => {
    const options = { host: "127.0.0.1", port, path: url, method: "POST" };
    const request = http.request(options, (response) => {
      let received = 0;
      response.on("data", (chunk) => {
        received += chunk.length;
        onData?.(chunk);
      });
      response.on("end", () => resolve(received));
      response.on("error", reject);
    });
    request.on("error", reject);
    write(request, upload).catch(reject);
  });
}

const sorted = (values) => [...values].sort((a, b) => a - b);
const percentile = (values, p) => sorted(values)[Math.floor((values.length - 1) * p)];
const median = (values) => percentile(values, 0.5);

/** Milliseconds from the upstream writing each chunk to the client reading it. */
async function chunkDelays(port, route, streams, chunks) {
  const delays = [];
  await Promise.all(
    Array.from({ length: streams }, (_, index) => {
      let text = "";
      return exchange(port, `${route}?chunks=${chunks}&stream=${index}`, 2, (chunk) => {
        const received = now();
        const lines = (text + chunk).split("\n");
        text = lines.pop();
        for (const line of lines) {
          if (line.startsWith("data:")) delays.push(received - JSON.parse(line.slice(5)).at);
        }
      });
    }),
  );
  return delays;
}

async function transfer(target, route, direction, size, count) {
  const upload = direction === "up" ? size : 2;
  // Each request has its own URL, or the retry limit would skip most captures.
  let sent = 0;
  const url = () => `${route}?n=${sent++}${direction === "up" ? "" : `&down=${size}`}`;
  const times = [];
  const cpu = [];
  const captureCpu = [];
  // The first round warms up the code and the sockets.
  for (let round = 0; round <= REPEATS; round++) {
    const before = target.logger ? await ask(target.child, "cpu") : 0;
    const started = now();
    for (let index = 0; index < count; index++) await exchange(target.port, url(), upload);
    const elapsed = now() - started;
    const forwarded = target.logger ? await ask(target.child, "cpu") : 0;
    const captured = target.logger ? await ask(target.child, "flush") : 0;
    if (!round) continue;
    times.push(elapsed);
    cpu.push(forwarded - before);
    captureCpu.push(captured - forwarded);
  }
  const ms = median(times);
  return {
    "MB/s": Math.round((size * count) / 1e3 / ms),
    "ms per request": Number((ms / count).toFixed(2)),
    ...(target.logger && {
      "proxy CPU ms": Math.round(median(cpu)),
      "capture CPU ms after": Math.round(median(captureCpu)),
    }),
  };
}

async function main() {
  const server = await start("upstream");
  const tcp = await start("relay", server.port);
  const proxy = await start("logger", `http://127.0.0.1:${server.port}`);
  const targets = { direct: server, "TCP relay": tcp, logger: { ...proxy, logger: true } };
  // A model route is captured; any other path is only forwarded.
  const model = "/v1/chat/completions";
  const other = "/v1/files";
  console.log(`${os.cpus()[0].model}, ${os.cpus().length} cores, Node ${process.version}`);

  for (const [streams, chunks] of [
    [1, 2000],
    [20, 500],
  ]) {
    console.log(`\nDelay per streamed chunk in ms: ${streams} stream(s), one chunk each 5 ms`);
    const table = {};
    for (const [name, target] of Object.entries(targets)) {
      await chunkDelays(target.port, model, streams, 100);
      const delays = await chunkDelays(target.port, model, streams, chunks);
      table[name] = {
        chunks: delays.length,
        p50: Number(percentile(delays, 0.5).toFixed(3)),
        p99: Number(percentile(delays, 0.99).toFixed(3)),
      };
    }
    console.table(table);
  }

  for (const [title, size, count] of [
    [`${BODY / MIB} MiB body`, BODY, 1],
    [`${SMALL_BODY / MIB} MiB body, 50 in turn`, SMALL_BODY, 50],
  ]) {
    for (const direction of ["down", "up"]) {
      console.log(`\n${title}, ${direction}load (median of ${REPEATS})`);
      const table = {};
      for (const [name, target] of Object.entries(targets)) {
        if (!target.logger) table[name] = await transfer(target, model, direction, size, count);
        else {
          table["logger, forward only"] = await transfer(target, other, direction, size, count);
          table["logger, with capture"] = await transfer(target, model, direction, size, count);
        }
      }
      console.table(table);
    }
  }

  await ask(proxy.child, "clean");
  for (const { child } of [server, tcp, proxy]) child.disconnect();
}

// Last, so that everything above is initialized.
const [role, argument] = process.argv.slice(2);
if (role === "upstream") await upstream();
else if (role === "relay") await relay(Number(argument));
else if (role === "logger") await logger(argument);
else await main();
