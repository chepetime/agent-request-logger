import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createGateway, type Gateway } from "../../src/gateway.js";
import { resolveTarget } from "../../src/targets.js";

let scratch: string;
let upstream: http.Server;
let gateway: Gateway;
let port: number;
let seen: { headers: string[]; body: string };

async function listen(server: http.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as net.AddressInfo).port;
}
beforeAll(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), "logger-traffic-"));
  upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    seen = { headers: req.rawHeaders, body: Buffer.concat(chunks).toString() };
    res.writeHead(200, ["x-repeated", "one", "x-repeated", "two", "content-length", "0"]);
    res.end();
  });
  gateway = createGateway({
    target: resolveTarget({ agent: "codex", provider: "openai" }, 8787),
    directory: scratch,
    override: new URL(`http://127.0.0.1:${await listen(upstream)}`),
  });
  port = await listen(gateway.server);
});
afterAll(async () => {
  await gateway.close();
  upstream.closeAllConnections();
  upstream.close();
  await fs.rm(scratch, { recursive: true, force: true });
});

/** Write the request exactly, and return the whole response. */
async function send(request: string): Promise<string> {
  const socket = net.connect(port, "127.0.0.1");
  socket.write(request);
  let response = "";
  for await (const chunk of socket) response += chunk;
  return response;
}
const values = (headers: string[], name: string) =>
  headers.filter((_, i) => i % 2 && headers[i - 1].toLowerCase() === name);

it("forwards repeated headers in both directions", async () => {
  const response = await send(
    "POST /v1/responses HTTP/1.1\r\nHost: x\r\nUser-Agent: one\r\nUser-Agent: two\r\n" +
      "Content-Length: 2\r\nConnection: close\r\n\r\n{}",
  );
  expect(values(seen.headers, "user-agent")).toEqual(["one", "two"]);
  expect(response.match(/x-repeated: \w+/gi)).toHaveLength(2);
});

it.each(["GET", "DELETE", "OPTIONS", "POST"])("forwards a chunked %s body", async (method) => {
  seen = { headers: [], body: "" };
  const response = await send(
    `${method} /v1/files HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n` +
      "Connection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
  );
  expect(response).toContain("200 OK");
  expect(seen.body).toBe("hello");
});

it("limits identical retries but keeps every distinct request", async () => {
  await gateway.flush(); // Earlier tests may still be writing their captures.
  const before = (await fs.readdir(scratch)).length;
  const post = (body: string) =>
    send(
      `POST /v1/responses HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n` +
        `Connection: close\r\n\r\n${body}`,
    );
  const saved = async () => {
    await gateway.flush();
    return ((await fs.readdir(scratch)).length - before) / 4;
  };
  for (let i = 0; i < 25; i++) await post(`{"n":${i + 100}}`);
  expect(await saved()).toBe(25);
  for (let i = 0; i < 25; i++) await post(`{"n":999}`);
  expect(await saved()).toBe(45);
});
