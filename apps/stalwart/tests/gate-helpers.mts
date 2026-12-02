/** Shared fixtures for HAProxy backend-gate and admin-gate integration tests. */
import { spawn, type ChildProcess } from "node:child_process";
import * as http from "node:http";
import * as net from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const KEY = "k".repeat(64);
export const PROXY_V2_SIGNATURE = Buffer.from("\r\n\r\n\x00\r\nQUIT\n", "latin1");

export function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function freePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate free port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolvePromise(port)));
    });
  });
}

export function formatIpv4(buf: Buffer): string {
  return `${buf[0]}.${buf[1]}.${buf[2]}.${buf[3]}`;
}

export function formatIpv6(buf: Buffer): string {
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push(buf.readUInt16BE(i));
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(":");
  }
  const head = groups.slice(0, bestStart).map((g) => g.toString(16)).join(":");
  const tail = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(":");
  return `${head}::${tail}`;
}

export class BufferedSocket {
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private error: Error | null = null;
  private waiter: (() => void) | null = null;
  readonly socket: net.Socket;

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.notify();
    });
    socket.on("error", (err: Error) => {
      this.error = err;
      this.closed = true;
      this.notify();
    });
    socket.on("close", () => {
      this.closed = true;
      this.notify();
    });
  }

  private notify(): void {
    const fn = this.waiter;
    this.waiter = null;
    fn?.();
  }

  private waitForMore(): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    if (this.closed) return Promise.reject(new Error("upstream closed early"));
    return new Promise((resolvePromise) => {
      this.waiter = resolvePromise;
    });
  }

  async readExact(size: number): Promise<Buffer> {
    while (this.buffer.length < size) {
      await this.waitForMore();
    }
    const out = this.buffer.subarray(0, size);
    this.buffer = this.buffer.subarray(size);
    return out;
  }

  async readUntil(delimiter: Buffer): Promise<Buffer> {
    while (true) {
      const idx = this.buffer.indexOf(delimiter);
      if (idx !== -1) {
        const end = idx + delimiter.length;
        const out = this.buffer.subarray(0, end);
        this.buffer = this.buffer.subarray(end);
        return out;
      }
      await this.waitForMore();
    }
  }
}

export type RecordedUpstreamRequest = {
  source: string;
  path: string;
  headers: Record<string, string>;
};

/** Stands in for Stalwart: records the PROXY v2 source, path and headers of each request. */
export class ProxyV2Upstream {
  readonly requests: RecordedUpstreamRequest[] = [];
  responseHeaders: Array<[string, string]> = [];
  rolloutStatus = 200;
  readonly server: net.Server;
  port = 0;

  constructor() {
    this.server = net.createServer((conn) => {
      this.handle(conn).catch(() => {
        conn.destroy();
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolvePromise, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to bind upstream"));
          return;
        }
        this.port = addr.port;
        resolvePromise();
      });
    });
  }

  async close(): Promise<void> {
    await new Promise<void>((resolvePromise) => {
      this.server.close(() => resolvePromise());
    });
  }

  private async handle(conn: net.Socket): Promise<void> {
    const reader = new BufferedSocket(conn);
    try {
      const header = await reader.readExact(16);
      if (!header.subarray(0, 12).equals(PROXY_V2_SIGNATURE)) return;
      const family = header[13];
      const length = header.readUInt16BE(14);
      if (family !== 0x11 && family !== 0x21) return;
      const addresses = await reader.readExact(length);
      const source = family === 0x11 ? formatIpv4(addresses.subarray(0, 4)) : formatIpv6(addresses.subarray(0, 16));
      const raw = await reader.readUntil(Buffer.from("\r\n\r\n"));
      const lines = raw.subarray(0, raw.length - 4).toString("utf8").split("\r\n");
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      if (headers["user-agent"] === "solace-rollout-check") {
        conn.end(`HTTP/1.1 ${this.rolloutStatus} Test\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      const reqPath = lines[0].split(" ")[1] ?? "";
      this.requests.push({ source, path: reqPath, headers });
      const extra = this.responseHeaders.map(([name, value]) => `${name}: ${value}\r\n`).join("");
      conn.end(`HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n${extra}\r\nok`);
    } finally {
      conn.end();
    }
  }
}

export async function waitTcpOpen(port: number, processRef: ChildProcess, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (processRef.exitCode !== null || processRef.signalCode !== null) {
      throw new Error("gate configuration failed");
    }
    const open = await new Promise<boolean>((resolvePromise) => {
      const sock = net.createConnection({ host: "127.0.0.1", port });
      sock.once("connect", () => {
        sock.destroy();
        resolvePromise(true);
      });
      sock.once("error", () => {
        sock.destroy();
        resolvePromise(false);
      });
    });
    if (open) return;
    await sleep(50);
  }
  processRef.kill("SIGTERM");
  throw new Error("gate did not start");
}

export async function startGate(binary: string, configPath: string, env: NodeJS.ProcessEnv, waitPort: number): Promise<ChildProcess> {
  const child = spawn(binary, ["-db", "-f", configPath], { env, stdio: "ignore" });
  try {
    await waitTcpOpen(waitPort, child);
    return child;
  } catch (error) {
    await stopGate(child);
    throw error;
  }
}

export async function stopGate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolvePromise) => {
    child.once("exit", () => resolvePromise());
  });
  child.kill("SIGTERM");
  await Promise.race([exited, sleep(5000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([exited, sleep(1000)]);
  }
}

export function httpRequestRaw(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolvePromise, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
        timeout: options.timeoutMs ?? 7000,
        agent: false,
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          resolvePromise({ status: res.statusCode ?? 0, headers: res.headers });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("HTTP request timed out")));
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}
