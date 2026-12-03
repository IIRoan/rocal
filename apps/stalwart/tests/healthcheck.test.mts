import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { freePort, listen, ROOT, serve } from "./gate-helpers.mts";

const BODY = "private-backend-response";

/** Serves one status behind a PROXY v1 header and records the lines of each request. */
async function readiness(t: TestContext, status = 200, delayMs = 0) {
  const requests: string[][] = [];
  const server = serve(async (socket) => {
    const lines: string[] = [];
    for await (const line of createInterface(socket)) {
      if (!line) break;
      lines.push(line);
    }
    requests.push(lines);
    await sleep(delayMs);
    socket.write(`HTTP/1.1 ${status} Test\r\nContent-Length: ${BODY.length}\r\nConnection: close\r\n\r\n${BODY}`);
    socket.destroySoon();
  });
  t.after(() => server.close());
  return { port: await listen(server), requests };
}

async function probe(port: number | string) {
  const env = { ...process.env, STALWART_HTTP_PORT: String(port), ALL_PROXY: "http://192.0.2.1:9", NO_PROXY: "" };
  const child = spawn("sh", [join(ROOT, "scripts/healthcheck.sh")], { env, timeout: 8000 });
  const [[code], stdout, stderr] = await Promise.all([once(child, "close"), text(child.stdout), text(child.stderr)]);
  return { code, stdout, stderr };
}

describe("HealthcheckTests", () => {
  it("invalid port is rejected", async () => {
    assert.deepEqual(await probe("not-a-port"), { code: 1, stdout: "", stderr: "" });
  });

  it("ready store passes with the required proxy header", async (t) => {
    const { port, requests } = await readiness(t);
    const { code, stdout, stderr } = await probe(port);
    assert.equal(code, 0, stderr);
    assert.equal(stdout, "");
    assert.match(requests[0][0], /^PROXY TCP4 /);
    assert.equal(requests[0][1], "GET /healthz/ready HTTP/1.1");
  });

  it("unavailable store fails without disclosing the response", async (t) => {
    const { port } = await readiness(t, 503);
    const { code, stdout, stderr } = await probe(port);
    assert.equal(code, 22);
    assert.equal(stdout, "");
    assert.ok(!stderr.includes(BODY));
  });

  it("unresponsive store fails at the request deadline", async (t) => {
    const { port } = await readiness(t, 200, 5000);
    assert.equal((await probe(port)).code, 28);
  });

  it("absent listener fails", async () => {
    assert.equal((await probe(await freePort())).code, 7);
  });
});
