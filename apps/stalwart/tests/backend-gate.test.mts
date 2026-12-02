/** Optional loopback test of backend-gate.cfg with a real HAProxy; set HAPROXY_TEST_BINARY to run it. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as net from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  BufferedSocket,
  KEY,
  PROXY_V2_SIGNATURE,
  ProxyV2Upstream,
  ROOT,
  freePort,
  httpRequestRaw,
  sleep,
  startGate,
  stopGate,
} from "./gate-helpers.mts";
import { asRecord, asString, parseJsonUnknown, type JsonRecord } from "./probe-subject-search.mts";

const GATE_FIXTURE = process.env.SOLACE_GATE_CONFIG_DIR;
const PUBLIC_IP_HEADER = GATE_FIXTURE ? "CF-Connecting-IP" : "X-Real-IP";
const HAPROXY_BINARY = process.env.HAPROXY_TEST_BINARY;

function ipv4Bytes(address: string): Buffer {
  return Buffer.from(address.split(".").map((octet) => Number.parseInt(octet, 10)));
}

function buildProxyV2Header(sourceIp: string, destIp: string, srcPort: number, dstPort: number): Buffer {
  const header = Buffer.alloc(4);
  header[0] = 0x21;
  header[1] = 0x11;
  header.writeUInt16BE(12, 2);
  const ports = Buffer.alloc(4);
  ports.writeUInt16BE(srcPort, 0);
  ports.writeUInt16BE(dstPort, 2);
  return Buffer.concat([PROXY_V2_SIGNATURE, header, ipv4Bytes(sourceIp), ipv4Bytes(destIp), ports]);
}

function proxiedConnection(port: number): Promise<net.Socket> {
  return new Promise((resolvePromise, reject) => {
    const conn = net.createConnection({ host: "127.0.0.1", port });
    conn.setTimeout(3000, () => conn.destroy(new Error("proxied connection timed out")));
    conn.once("error", reject);
    conn.once("connect", () => {
      conn.write(buildProxyV2Header("192.0.2.123", "192.0.2.25", 49000, port), (err) => {
        if (err) reject(err);
        else resolvePromise(conn);
      });
    });
  });
}

class SmtpHealthServer {
  starttls = false;
  readonly server: net.Server;

  constructor() {
    this.server = net.createServer((conn) => {
      this.handle(conn).catch(() => {
        conn.destroy();
      });
    });
  }

  async start(port: number): Promise<void> {
    await new Promise<void>((resolvePromise, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", () => resolvePromise());
    });
  }

  async close(): Promise<void> {
    await new Promise<void>((resolvePromise) => {
      this.server.close(() => resolvePromise());
    });
  }

  private async handle(conn: net.Socket): Promise<void> {
    conn.setTimeout(25_000, () => conn.destroy());
    const reader = new BufferedSocket(conn);
    try {
      const header = await reader.readExact(16);
      const expectedPrefix = Buffer.concat([PROXY_V2_SIGNATURE, Buffer.from([0x21, 0x11])]);
      if (!header.subarray(0, 14).equals(expectedPrefix)) return;
      await reader.readExact(header.readUInt16BE(14));
      conn.write("220 fixture ESMTP\r\n");
      const ehlo = (await reader.readUntil(Buffer.from("\n"))).toString("utf8");
      if (ehlo.toUpperCase().startsWith("EHLO ")) {
        const features = this.starttls ? "250-STARTTLS\r\n" : "";
        conn.write(`250-fixture\r\n${features}250 HELP\r\n`);
      }
      const quit = (await reader.readUntil(Buffer.from("\n"))).toString("utf8");
      if (quit === "QUIT\r\n") {
        conn.write("221 closing\r\n");
      }
    } finally {
      conn.end();
    }
  }
}

describe("BackendGateTests", { skip: HAPROXY_BINARY ? false : "set HAPROXY_TEST_BINARY for the gate test" }, () => {
  let upstream: ProxyV2Upstream;
  let gatePort = 0;
  let publicPort = 0;
  let gate: ChildProcess;

  before(async () => {
    upstream = new ProxyV2Upstream();
    await upstream.start();
    gatePort = await freePort();
    publicPort = await freePort();
    const gateDir = GATE_FIXTURE ?? ROOT;
    const config = join(gateDir, GATE_FIXTURE ? "haproxy.cfg" : "backend-gate.cfg");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SOLACE_ADMIN_AUTH_URL: "",
      STALWART_GATE_PORT: String(gatePort),
      STALWART_GATE_LUA_PATH: join(gateDir, "admin-gate.lua"),
      STALWART_PUBLIC_PORT: String(publicPort),
      STALWART_HTTP_PORT: String(upstream.port),
      STALWART_GATE_KEY_SHA256: createHash("sha256").update(KEY).digest("hex"),
    };
    gate = await startGate(HAPROXY_BINARY ?? "", config, env, gatePort);
  });

  after(async () => {
    if (gate) await stopGate(gate);
    if (upstream) await upstream.close();
  });

  async function request(
    path: string,
    options: { method?: string; key?: string | null; headers?: Record<string, string>; publicPort?: boolean; port?: number } = {},
  ): Promise<number> {
    const method = options.method ?? "GET";
    const key = options.key === undefined ? KEY : options.key;
    const allHeaders: Record<string, string> = { ...(options.headers ?? {}) };
    if (key !== null) allHeaders["X-Solace-Gate"] = key;
    const port = options.port ?? (options.publicPort ? publicPort : gatePort);
    const response = await httpRequestRaw({
      port,
      path,
      method,
      headers: allHeaders,
      body: method === "POST" ? "" : undefined,
      timeoutMs: 5000,
    });
    return response.status;
  }

  it("rejects missing or wrong key", async () => {
    assert.equal(await request("/jmap/session", { key: null }), 404);
    assert.equal(await request("/jmap/session", { key: "wrong" }), 404);
  });

  it("allows only backend paths", async () => {
    for (const path of ["/admin", "/login", "/account", "/oauth/x", "/api/principal", "/"]) {
      assert.equal(await request(path), 404, path);
    }
    assert.equal(await request("/api/auth"), 404);
    assert.equal(await request("/api/auth", { method: "POST" }), 200);
    assert.equal(await request("/auth/token", { method: "POST" }), 200);
    assert.equal(await request("/jmap/download/a/b/c"), 200);
  });

  it("forwards real IP, rewrites discovery, and strips key", async () => {
    const beforeCount = upstream.requests.length;
    assert.equal(await request("/.well-known/jmap", { headers: { "X-Real-IP": "203.0.113.7" } }), 200);
    const forwarded = upstream.requests[beforeCount];
    assert.equal(forwarded.path, "/jmap/session");
    assert.equal(forwarded.source, "203.0.113.7");
    assert.ok(!("x-solace-gate" in forwarded.headers));
  });

  it("public JMAP works without private key or VPS", async () => {
    for (const path of [
      "/jmap/session",
      "/jmap/",
      "/jmap/download/a/b/name.txt",
      "/jmap/upload/a/",
      "/jmap/eventsource",
      "/.well-known/jmap",
      "/.well-known/mta-sts.txt",
      "/api/discover",
      "/metrics/prometheus",
      "/mail/config-v1.1.xml",
      "/autodiscover/autodiscover.xml",
      "/autodiscover/autodiscover.json",
    ]) {
      assert.equal(await request(path, { key: null, publicPort: true }), 200, path);
    }
  });

  it("public gateway blocks management and normalization bypasses", async () => {
    for (const path of [
      "/",
      "/admin",
      "/admin/oauth/callback",
      "/login",
      "/account",
      "/oauth/authorize",
      "/api/principal",
      "/api/auth",
      "/auth/code",
      "/auth/token",
      "/auth/register",
      "/device",
      "/logo",
      "/healthz/ready",
      "/jmap/../admin",
      "/jmap/%2e%2e/admin",
      "/jmap/%2e%2e%2fadmin",
      "/auth/../../admin",
      "//admin",
      "/api/auth/../principal",
      "/metrics/prometheus/../admin",
    ]) {
      const beforeCount = upstream.requests.length;
      assert.equal(await request(path, { publicPort: true }), 404, path);
      assert.equal(upstream.requests.length, beforeCount, path);
    }
  });

  it("public gateway forwards auth and client IP without gate key", async () => {
    const beforeCount = upstream.requests.length;
    const headers = { [PUBLIC_IP_HEADER]: "203.0.113.9", Authorization: "Bearer mailbox-test-token" };
    assert.equal(await request("/jmap/", { method: "POST", headers, publicPort: true }), 200);
    const forwarded = upstream.requests[beforeCount];
    assert.equal(forwarded.source, "203.0.113.9");
    assert.equal(forwarded.headers.authorization, "Bearer mailbox-test-token");
    assert.ok(!("x-solace-gate" in forwarded.headers));
    assert.equal(await request("/jmap/session", { key: null }), 404);
  });

  it("public gateway preserves IPv6 client addresses", async () => {
    const beforeCount = upstream.requests.length;
    assert.equal(await request("/jmap/session", { headers: { [PUBLIC_IP_HEADER]: "2001:db8::9" }, publicPort: true }), 200);
    assert.equal(upstream.requests[beforeCount].source, "2001:db8::9");
  });

  it("direct public port uses Traefik client IP", { skip: !GATE_FIXTURE }, async () => {
    for (const clientIp of ["203.0.113.17", "2001:db8::17"]) {
      const headers = { "X-Forwarded-For": clientIp, "CF-Connecting-IP": "192.0.2.42", "X-Real-IP": "192.0.2.43" };
      assert.equal(await request("/jmap/session", { key: null, headers, port: 8085 }), 200);
      const forwarded = upstream.requests[upstream.requests.length - 1];
      assert.equal(forwarded.source, clientIp);
      assert.ok(!("cf-connecting-ip" in forwarded.headers));
    }
  });

  it("tunnel public port keeps Cloudflare client IP", { skip: !GATE_FIXTURE }, async () => {
    const headers = { "X-Forwarded-For": "192.0.2.44", "CF-Connecting-IP": "203.0.113.18" };
    assert.equal(await request("/jmap/session", { key: null, headers, publicPort: true }), 200);
    assert.equal(upstream.requests[upstream.requests.length - 1].source, "203.0.113.18");
  });

  it("private tunnel listener preserves client IP", { skip: !GATE_FIXTURE }, async () => {
    const headers = { "X-Forwarded-For": "192.0.2.44", "CF-Connecting-IP": "203.0.113.18", "X-Solace-Tunnel": "1" };
    assert.equal(await request("/jmap/session", { key: null, headers, port: 8085 }), 200);
    const forwarded = upstream.requests[upstream.requests.length - 1];
    assert.equal(forwarded.source, "203.0.113.18");
    assert.ok(!("x-solace-tunnel" in forwarded.headers));
  });

  it("unconfigured session gate denies direct Stalwart login", async () => {
    for (const headers of [
      {},
      { "X-Real-IP": "203.0.113.11" },
      { "X-Real-IP": "2001:db8:1::9" },
      { "X-Real-IP": "invalid" },
      { "X-Forwarded-For": "203.0.113.11" },
    ]) {
      for (const path of ["/login", "/admin", "/account", "/api/auth", "/auth/token"]) {
        const beforeCount = upstream.requests.length;
        assert.equal(await request(path, { headers, key: null, publicPort: true }), 404, path);
        assert.equal(upstream.requests.length, beforeCount, path);
      }
    }
  });

  it("SMTP forwards one proxy header with the sender address", { skip: !GATE_FIXTURE }, async () => {
    const listener = net.createServer();
    await new Promise<void>((resolvePromise, reject) => {
      listener.once("error", reject);
      listener.listen(25, "127.0.0.1", () => resolvePromise());
    });
    const accepted = new Promise<net.Socket>((resolvePromise) => {
      listener.once("connection", resolvePromise);
    });
    try {
      const edge = await proxiedConnection(22525);
      edge.write("EHLO test.example\r\n");
      const conn = await accepted;
      const reader = new BufferedSocket(conn);
      const header = await reader.readExact(16);
      assert.ok(header.subarray(0, 14).equals(Buffer.concat([PROXY_V2_SIGNATURE, Buffer.from([0x21, 0x11])])));
      const addresses = await reader.readExact(header.readUInt16BE(14));
      assert.ok(addresses.subarray(0, 4).equals(ipv4Bytes("192.0.2.123")));
      assert.equal((await reader.readExact(19)).toString("utf8"), "EHLO test.example\r\n");
      conn.destroy();
      edge.destroy();
    } finally {
      await new Promise<void>((resolvePromise) => listener.close(() => resolvePromise()));
    }
  });

  it("Zeabur rollout checks both protocols and drains MX health", { skip: !GATE_FIXTURE }, async () => {
    const readiness = async (): Promise<number> => {
      const res = await httpRequestRaw({ port: 8084, path: "/readyz", timeoutMs: 2000 });
      return res.status;
    };
    const waitForStatus = async (expected: number): Promise<void> => {
      const deadline = Date.now() + 9000;
      let last = 0;
      while (Date.now() < deadline) {
        last = await readiness();
        if (last === expected) return;
        await sleep(200);
      }
      assert.fail(`rollout readiness stayed ${last}, expected ${expected}`);
    };

    await waitForStatus(503);
    const smtpUpstream = new SmtpHealthServer();
    await smtpUpstream.start(25);
    try {
      await waitForStatus(503);
      smtpUpstream.starttls = true;
      await waitForStatus(200);
      smtpUpstream.starttls = false;
      await waitForStatus(503);
      smtpUpstream.starttls = true;
      await waitForStatus(200);
      upstream.rolloutStatus = 503;
      await waitForStatus(503);
      upstream.rolloutStatus = 200;
      await waitForStatus(200);

      const healthConn = await proxiedConnection(18080);
      const healthReader = new BufferedSocket(healthConn);
      healthConn.write("GET /jmap/session HTTP/1.1\r\nHost: mail.solace.onl\r\n\r\n");
      const statusLine = (await healthReader.readUntil(Buffer.from("\n"))).toString("utf8");
      assert.equal(statusLine.split(" ")[1], "200");
      healthConn.destroy();

      const smtpConn = await proxiedConnection(22525);
      const smtpReader = new BufferedSocket(smtpConn);
      const banner = (await smtpReader.readUntil(Buffer.from("\n"))).toString("utf8");
      assert.ok(banner.startsWith("220 "));
      smtpConn.setTimeout(30_000);
      const parsedDrain = parseJsonUnknown(readFileSync(join(GATE_FIXTURE, "drain-command.json"), "utf8"));
      assert.ok(Array.isArray(parsedDrain) && parsedDrain.length > 0 && parsedDrain.every((item): item is string => typeof item === "string"));
      const drainStarted = performance.now();
      const drain = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise, reject) => {
        const child = spawn(parsedDrain[0], parsedDrain.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
        child.once("error", reject);
        child.once("close", (code) => {
          resolvePromise({
            status: code,
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
          });
        });
      });
      assert.equal(drain.status, 0, drain.stderr);
      assert.ok((performance.now() - drainStarted) / 1000 >= 18);
      assert.equal(drain.stdout.trim(), "", drain.stdout);
      smtpConn.setTimeout(3000);
      await assert.rejects(() => proxiedConnection(18080));
      await assert.rejects(
        () =>
          new Promise<void>((resolvePromise, reject) => {
            const conn = net.createConnection({ host: "127.0.0.1", port: 8084 });
            conn.setTimeout(2000, () => conn.destroy(new Error("timeout")));
            conn.once("connect", () => {
              conn.destroy();
              resolvePromise();
            });
            conn.once("error", reject);
          }),
      );
      smtpConn.write("EHLO fixture.example\r\n");
      const ehloLines: string[] = [];
      while (true) {
        const line = (await smtpReader.readUntil(Buffer.from("\n"))).toString("utf8");
        ehloLines.push(line);
        if (/^\d{3} /.test(line)) break;
      }
      assert.ok(ehloLines.some((line) => line.includes("250-STARTTLS") || line.includes("250 STARTTLS")));
      smtpConn.destroy();
      assert.equal(await request("/jmap/session", { key: null, publicPort: true }), 200);
    } finally {
      upstream.rolloutStatus = 200;
      await smtpUpstream.close();
    }
  });
});

describe("RestrictedHttpsListenerPlanTests", () => {
  const plan = readFileSync(join(ROOT, "stalwart/plan/10-network.ndjson"), "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => asRecord(parseJsonUnknown(line), "plan line"));
  const listenerEntry = plan.find((entry) => entry.object === "NetworkListener");
  const httpEntry = plan.find((entry) => entry.object === "Http");
  const listeners: Record<string, JsonRecord> = {};
  if (listenerEntry) {
    for (const rawListener of Object.values(asRecord(listenerEntry.value, "listeners"))) {
      const listener = asRecord(rawListener, "listener");
      listeners[asString(listener.name, "listener.name")] = listener;
    }
  }
  const rule = httpEntry ? asRecord(asRecord(httpEntry.value, "http.value").allowedEndpoints, "allowedEndpoints") : {};

  it("Stalwart terminates the passthrough TLS itself", () => {
    const httpsListener = listeners.https;
    assert.ok(httpsListener);
    assert.equal(httpsListener.protocol, "http");
    assert.equal(httpsListener.useTls, true);
    assert.equal(httpsListener.implicitTls, true);
    assert.deepEqual(httpsListener.bind, { "[::]:8443": true });
    assert.equal(listeners.http?.useTls, false);
  });

  it("the HTTPS listener admits only public paths", () => {
    assert.equal(rule.else, "200");
    const matches = Object.values(asRecord(rule.match, "rule.match"));
    assert.equal(matches.length, 1);
    const condition = asRecord(matches[0], "condition");
    assert.equal(condition.then, "404");
    const expr = asString(condition.if, "condition.if");
    assert.ok(expr.startsWith("listener == 'https' && (!("), expr);
    for (const pub of [
      "'/jmap'",
      "'/jmap/'",
      "'/.well-known/'",
      "'/api/discover'",
      "'/mail/config-v1.1.xml'",
      "'/autodiscover/autodiscover.xml'",
      "'/autodiscover/autodiscover.json'",
    ]) {
      assert.ok(expr.includes(pub), pub);
    }
    for (const unsafe of ["'/../'", "'/./'", "'//'", "'%2e'", "'%2E'", "'%2f'", "'%2F'"]) {
      assert.ok(expr.includes(`contains(url, ${unsafe})`), unsafe);
    }
    for (const priv of ["/admin", "/login", "/api/principal", "/auth", "/account", "/oauth", "/device"]) {
      assert.ok(!expr.includes(`'${priv}`), priv);
    }
  });
});
