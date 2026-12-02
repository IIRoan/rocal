import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as net from "node:net";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { BufferedSocket, freePort, sleep } from "./gate-helpers.mts";

const SCRIPT = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "scripts", "healthcheck.sh");

interface ProbeResult {
  returncode: number;
  stdout: string;
  stderr: string;
}

class ReadinessServer {
  readonly status: number;
  readonly delayMs: number;
  readonly requests: Array<[string, string]> = [];
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();
  port = 0;

  constructor(status = 200, delayMs = 0) {
    this.status = status;
    this.delayMs = delayMs;
    this.server = net.createServer((conn) => {
      this.sockets.add(conn);
      conn.on("close", () => this.sockets.delete(conn));
      conn.on("error", () => undefined);
      void this.handle(conn).catch(() => conn.destroy());
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolvePromise, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        const address = this.server.address();
        assert.ok(address && typeof address !== "string");
        this.port = address.port;
        resolvePromise();
      });
    });
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolvePromise) => {
      this.server.close(() => resolvePromise());
    });
  }

  private async handle(conn: net.Socket): Promise<void> {
    const reader = new BufferedSocket(conn);
    const proxy = (await reader.readUntil(Buffer.from("\n"))).toString("utf8").trim();
    const request = (await reader.readUntil(Buffer.from("\n"))).toString("utf8").trim();
    this.requests.push([proxy, request]);
    if (!proxy.startsWith("PROXY TCP4 ")) {
      conn.end();
      return;
    }
    while (true) {
      const line = (await reader.readUntil(Buffer.from("\n"))).toString("utf8").trim();
      if (!line) break;
    }
    if (this.delayMs > 0) {
      await sleep(this.delayMs);
    }
    if (conn.destroyed) return;
    const body = "private-backend-response";
    const response = `HTTP/1.1 ${this.status} Test\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`;
    conn.end(response);
  }
}

async function withReadiness<T>(
  options: { status?: number; delayMs?: number },
  fn: (server: ReadinessServer) => Promise<T>,
): Promise<T> {
  const server = new ReadinessServer(options.status ?? 200, options.delayMs ?? 0);
  await server.start();
  try {
    return await fn(server);
  } finally {
    await server.close();
  }
}

function probe(port: number | string): Promise<ProbeResult> {
  return new Promise<ProbeResult>((resolvePromise, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      STALWART_HTTP_PORT: String(port),
      ALL_PROXY: "http://192.0.2.1:9",
      NO_PROXY: "",
    };
    const child = spawn("sh", [SCRIPT], { env, stdio: ["ignore", "pipe", "pipe"] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("healthcheck probe timed out"));
    }, 8000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        returncode: code ?? -1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

describe("HealthcheckTests", () => {
  it("invalid port is rejected", async () => {
    const result = await probe("not-a-port");
    assert.equal(result.returncode, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  });

  it("ready store passes with the required proxy header", async () => {
    const { result, requests } = await withReadiness({}, async (server) => ({
      result: await probe(server.port),
      requests: server.requests,
    }));
    assert.equal(result.returncode, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.ok(requests[0]?.[0].startsWith("PROXY TCP4 "));
    assert.equal(requests[0]?.[1], "GET /healthz/ready HTTP/1.1");
  });

  it("unavailable store fails without disclosing the response", async () => {
    const result = await withReadiness({ status: 503 }, (server) => probe(server.port));
    assert.equal(result.returncode, 22);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes("private-backend-response"));
  });

  it("unresponsive store fails at the request deadline", async () => {
    const result = await withReadiness({ delayMs: 5000 }, (server) => probe(server.port));
    assert.equal(result.returncode, 28);
  });

  it("absent listener fails", async () => {
    const port = await freePort();
    const result = await probe(port);
    assert.equal(result.returncode, 7);
  });
});
