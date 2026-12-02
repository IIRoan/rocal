/** The public UI uses the Solace authorization result; public JMAP never depends on that result. */
import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as dgram from "node:dgram";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  KEY,
  ProxyV2Upstream,
  ROOT,
  freePort,
  httpRequestRaw,
  sleep,
  startGate,
  stopGate,
} from "./gate-helpers.mts";

const HAPROXY_BINARY = process.env.HAPROXY_TEST_BINARY;

type AuthorizerRequest = {
  path: string;
  cookie: string;
  authorization: string | undefined;
  gate: string | undefined;
  clientIp: string | undefined;
};

class LoopbackDns {
  readonly families: readonly number[];
  readonly queries: number[] = [];
  readonly socket: dgram.Socket;
  port = 0;

  constructor(families: readonly number[] = [1, 28]) {
    this.families = families;
    this.socket = dgram.createSocket("udp4");
    this.socket.on("message", (packet, rinfo) => {
      let end = 12;
      while (end < packet.length && packet[end] !== 0) {
        end += packet[end] + 1;
      }
      end += 1;
      const question = packet.subarray(12, end + 4);
      const kind = packet.readUInt16BE(end);
      this.queries.push(kind);
      let answer = Buffer.alloc(0);
      if (this.families.includes(kind)) {
        const addrBytes =
          kind === 1
            ? Buffer.from([127, 0, 0, 1])
            : Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
        const rrHeader = Buffer.alloc(12);
        rrHeader[0] = 0xc0;
        rrHeader[1] = 0x0c;
        rrHeader.writeUInt16BE(kind, 2);
        rrHeader.writeUInt16BE(1, 4);
        rrHeader.writeUInt32BE(10, 6);
        rrHeader.writeUInt16BE(addrBytes.length, 10);
        answer = Buffer.concat([rrHeader, addrBytes]);
      }
      const header = Buffer.alloc(12);
      packet.copy(header, 0, 0, 2);
      header.writeUInt16BE(0x8180, 2);
      header.writeUInt16BE(1, 4);
      header.writeUInt16BE(answer.length > 0 ? 1 : 0, 6);
      header.writeUInt16BE(0, 8);
      header.writeUInt16BE(0, 10);
      const response = Buffer.concat([header, question, answer]);
      this.socket.send(response, rinfo.port, rinfo.address);
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolvePromise, reject) => {
      this.socket.once("error", reject);
      this.socket.bind(0, "127.0.0.1", () => {
        this.port = this.socket.address().port;
        resolvePromise();
      });
    });
  }

  close(): void {
    this.socket.close();
  }
}

function createAuthorizerServer(requests: AuthorizerRequest[], onSlowStarted: () => void): http.Server {
  return http.createServer((req, res) => {
    const cookie = typeof req.headers.cookie === "string" ? req.headers.cookie : "";
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const gateHeader = typeof req.headers["x-solace-admin-gate"] === "string" ? req.headers["x-solace-admin-gate"] : undefined;
    const clientIp = typeof req.headers["x-real-ip"] === "string" ? req.headers["x-real-ip"] : undefined;
    requests.push({ path: req.url ?? "", cookie, authorization: authHeader, gate: gateHeader, clientIp });

    const respond = () => {
      let code = cookie.includes("session_token=owner") || cookie.includes("session_token=slow-owner") ? 204 : 404;
      for (const [value, status] of [
        ["expired", 401],
        ["stepup", 403],
        ["unavailable", 503],
        ["redirect", 302],
        ["ok200", 200],
      ] as const) {
        if (cookie.includes(`session_token=${value}`)) code = status;
      }
      if (gateHeader !== KEY) code = 404;
      const headers: http.OutgoingHttpHeaders = { "Content-Length": "0" };
      if (code === 204) {
        headers["Set-Cookie"] = [
          "__Secure-better-auth.session_token=renewed; HttpOnly; Secure",
          "__Secure-better-auth.session_data=renewed-data; HttpOnly; Secure",
        ];
      }
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(code, headers);
        res.end();
      }
    };

    if (cookie.includes("session_token=timeout") || cookie.includes("session_token=slow-owner")) {
      onSlowStarted();
      const timer = setTimeout(respond, 3000);
      timer.unref();
    } else {
      respond();
    }
  });
}

describe("SolaceAdminGateTests", { skip: HAPROXY_BINARY ? false : "set HAPROXY_TEST_BINARY" }, () => {
  let upstream: ProxyV2Upstream;
  let authorizer: http.Server;
  let authorizerPort = 0;
  let tempDir = "";
  let baseEnv: NodeJS.ProcessEnv = {};
  let publicPort = 0;
  let gate: ChildProcess;
  const authorizerRequests: AuthorizerRequest[] = [];
  let slowWaiters: Array<() => void> = [];
  let slowFlag = false;

  const markSlowStarted = () => {
    slowFlag = true;
    for (const resolve of slowWaiters.splice(0)) resolve();
  };

  const waitSlowStarted = async (timeoutMs: number): Promise<boolean> => {
    if (slowFlag) return true;
    return await new Promise<boolean>((resolvePromise) => {
      const timer = setTimeout(() => resolvePromise(false), timeoutMs);
      slowWaiters.push(() => {
        clearTimeout(timer);
        resolvePromise(true);
      });
    });
  };

  before(async () => {
    upstream = new ProxyV2Upstream();
    await upstream.start();
    authorizer = createAuthorizerServer(authorizerRequests, markSlowStarted);
    await new Promise<void>((resolvePromise, reject) => {
      authorizer.once("error", reject);
      authorizer.listen(0, "127.0.0.1", () => {
        const addr = authorizer.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Could not bind authorizer"));
          return;
        }
        authorizerPort = addr.port;
        resolvePromise();
      });
    });
    tempDir = mkdtempSync(join(tmpdir(), "solace-admin-session-"));
    const gatePort = await freePort();
    publicPort = await freePort();
    baseEnv = {
      ...process.env,
      STALWART_GATE_PORT: String(gatePort),
      STALWART_PUBLIC_PORT: String(publicPort),
      STALWART_GATE_LUA_PATH: join(ROOT, "admin-gate.lua"),
      STALWART_HTTP_PORT: String(upstream.port),
      STALWART_GATE_KEY_SHA256: createHash("sha256").update(KEY).digest("hex"),
      STALWART_ADMIN_GATE_KEY: KEY,
      SOLACE_ADMIN_LOGIN_URL: "https://app.solace.test/login",
      SOLACE_ADMIN_AUTH_URL: `http://127.0.0.1:${authorizerPort}/api/internal/stalwart/admin-access`,
    };
    gate = await startGate(HAPROXY_BINARY ?? "", join(ROOT, "backend-gate.cfg"), baseEnv, publicPort);
  });

  after(async () => {
    if (gate) await stopGate(gate);
    if (authorizer) {
      await new Promise<void>((resolvePromise) => authorizer.close(() => resolvePromise()));
    }
    if (upstream) await upstream.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  async function request(
    path: string,
    cookie?: string,
    extraHeaders?: Record<string, string | null>,
    port = publicPort,
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
    const merged: Record<string, string | null> = { "X-Real-IP": "203.0.113.11", ...(extraHeaders ?? {}) };
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(merged)) {
      if (v !== null) headers[k] = v;
    }
    if (cookie) headers.Cookie = cookie;
    return httpRequestRaw({ port, path, headers, timeoutMs: 7000 });
  }

  it("signed-out entry redirects to Solace without contacting Stalwart", async () => {
    const beforeCount = upstream.requests.length;
    const { status, headers } = await request("/admin/");
    assert.equal(status, 302);
    assert.equal(headers.location, "https://app.solace.test/login?next=%2Fadmin");
    assert.equal(headers["cache-control"], "no-store");
    assert.equal(upstream.requests.length, beforeCount);
  });

  it("only exact authorization success grants UI access", async () => {
    for (const value of ["other", "expired", "unavailable", "redirect", "ok200", "timeout"]) {
      const { status } = await request("/login", `__Secure-better-auth.session_token=${value}`);
      assert.equal(status, 404, value);
    }
    const { status } = await request("/login", "__Secure-better-auth.session_token=owner");
    assert.equal(status, 200);
  });

  it("authorization deadline refuses a late success", async () => {
    const beforeCount = upstream.requests.length;
    const start = performance.now();
    const { status } = await request("/login", "__Secure-better-auth.session_token=slow-owner");
    assert.equal(status, 404);
    assert.ok(performance.now() - start < 1800);
    assert.equal(upstream.requests.length, beforeCount);
  });

  it("public JMAP is responsive during slow admin authorization", async () => {
    slowFlag = false;
    const slowRequest = request("/login", "__Secure-better-auth.session_token=slow-owner");
    assert.equal(await waitSlowStarted(2000), true);
    const start = performance.now();
    const { status } = await request("/jmap/session");
    assert.equal(status, 200);
    assert.ok(performance.now() - start < 800);
    await slowRequest;
  });

  it("HTTP timeout does not depend on the Lua execution budget", async () => {
    const config = join(tempDir, "timeout-gate.cfg");
    const contents = readFileSync(join(ROOT, "backend-gate.cfg"), "utf8");
    writeFileSync(config, contents.replace("tune.lua.session-timeout 1s", "tune.lua.session-timeout 10s"));
    const customPublic = await freePort();
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      STALWART_GATE_PORT: String(await freePort()),
      STALWART_PUBLIC_PORT: String(customPublic),
    };
    const proc = await startGate(HAPROXY_BINARY ?? "", config, env, customPublic);
    try {
      const start = performance.now();
      const { status } = await request("/login", "__Secure-better-auth.session_token=slow-owner", undefined, customPublic);
      assert.equal(status, 404);
      assert.ok(performance.now() - start < 1800);
    } finally {
      await stopGate(proc);
    }
  });

  it("operator IP and client headers do not bypass Solace auth", async () => {
    for (const headers of [
      { "X-Real-IP": "203.0.113.11" },
      { "X-Forwarded-For": "203.0.113.11" },
      { "X-Solace-Admin": "allowed", "X-Solace-Gate": KEY },
    ]) {
      const { status } = await request("/login", undefined, headers);
      assert.equal(status, 404);
    }
  });

  it("duplicate session cookie is refused", async () => {
    const cookie = "__Secure-better-auth.session_token=owner; __Secure-better-auth.session_token=other";
    assert.equal((await request("/login", cookie)).status, 404);
  });

  it("admin UI requires a valid client address but no operator network", async () => {
    const beforeCount = authorizerRequests.length;
    for (const value of [null, "", "invalid"] as const) {
      const { status } = await request("/login", "__Secure-better-auth.session_token=owner", { "X-Real-IP": value });
      assert.equal(status, 404, String(value));
    }
    assert.equal(authorizerRequests.length, beforeCount);
    for (const value of ["198.51.100.1", "203.0.113.11", "2001:db8:1::7"]) {
      const { status } = await request("/login", "__Secure-better-auth.session_token=owner", { "X-Real-IP": value });
      assert.equal(status, 200, value);
      assert.equal(upstream.requests[upstream.requests.length - 1].source, value);
      assert.equal(authorizerRequests[authorizerRequests.length - 1].clientIp, value);
    }
  });

  it("private authorizer hostname uses the configured DNS resolver", async () => {
    const ipv6Authorizer = createAuthorizerServer(authorizerRequests, markSlowStarted);
    let ipv6Port = 0;
    await new Promise<void>((resolvePromise, reject) => {
      ipv6Authorizer.once("error", reject);
      ipv6Authorizer.listen(0, "::1", () => {
        const addr = ipv6Authorizer.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Could not bind IPv6 authorizer"));
          return;
        }
        ipv6Port = addr.port;
        resolvePromise();
      });
    });
    try {
      // Some private networks resolve their names to IPv6 only.
      for (const [families, port, query] of [
        [[1, 28], authorizerPort, 1],
        [[28], ipv6Port, 28],
      ] as const) {
        const dns = new LoopbackDns(families);
        await dns.start();
        const config = join(tempDir, `dns-gate-${query}.cfg`);
        const contents = readFileSync(join(ROOT, "backend-gate.cfg"), "utf8");
        writeFileSync(config, contents.replace("parse-resolv-conf", `nameserver test_dns 127.0.0.1:${dns.port}`));
        const customPublic = await freePort();
        const env: NodeJS.ProcessEnv = {
          ...baseEnv,
          SOLACE_ADMIN_AUTH_URL: `http://solace-api.solace.internal:${port}/api/internal/stalwart/admin-access`,
          STALWART_GATE_PORT: String(await freePort()),
          STALWART_PUBLIC_PORT: String(customPublic),
        };
        const proc = await startGate(HAPROXY_BINARY ?? "", config, env, customPublic);
        try {
          const { status } = await request("/admin/", "__Secure-better-auth.session_token=owner", undefined, customPublic);
          assert.equal(status, 200);
          assert.ok(dns.queries.includes(query));
        } finally {
          await stopGate(proc);
          dns.close();
        }
      }
    } finally {
      await new Promise<void>((resolvePromise) => ipv6Authorizer.close(() => resolvePromise()));
    }
  });

  it("step-up returns to Solace passkey login", async () => {
    const { status, headers } = await request("/admin/", "__Secure-better-auth.session_token=stepup");
    assert.equal(status, 302);
    assert.equal(headers.location, "https://app.solace.test/login?next=%2Fadmin&stepUp=1");
  });

  it("application cookies and Stalwart credentials stay separate", async () => {
    const beforeCount = upstream.requests.length;
    const cookie =
      "__Secure-better-auth.session_token=owner; solace-passkey-step-up=verified; " +
      "__Secure-better-auth.session_data=private; solace_enc_pw=encrypted; stalwart-login=preserved";
    const { status, headers } = await request("/login", cookie, { Authorization: "Bearer stalwart-token" });
    assert.equal(status, 200);
    const authorized = authorizerRequests[authorizerRequests.length - 1];
    assert.equal(authorized.path, "/api/internal/stalwart/admin-access");
    assert.equal(authorized.cookie, "__Secure-better-auth.session_token=owner; solace-passkey-step-up=verified");
    assert.equal(authorized.authorization, undefined);
    assert.equal(authorized.gate, KEY);
    const forwarded = upstream.requests[beforeCount].headers;
    assert.equal(forwarded.cookie, "stalwart-login=preserved");
    assert.equal(forwarded.authorization, "Bearer stalwart-token");
    assert.equal((headers["set-cookie"] ?? []).length, 2);
  });

  it("no-remember preference reaches the authorizer", async () => {
    const cookie = "__Secure-better-auth.session_token=owner; __Secure-better-auth.dont_remember=signed-preference";
    const { status } = await request("/admin/", cookie);
    assert.equal(status, 200);
    assert.equal(authorizerRequests[authorizerRequests.length - 1].cookie, cookie);
  });

  it("public JMAP survives admin auth failure and strips app cookies", async () => {
    const beforeCount = authorizerRequests.length;
    assert.equal((await request("/jmap/session", "__Secure-better-auth.session_token=unavailable")).status, 200);
    assert.equal(authorizerRequests.length, beforeCount);
    assert.ok(!("cookie" in upstream.requests[upstream.requests.length - 1].headers));
  });

  it("Stalwart cannot replace application cookies", async () => {
    upstream.responseHeaders = [
      ["Set-Cookie", "__Secure-better-auth.session_token =forged; Domain=solace.onl"],
      ["Set-Cookie", "solace-passkey-step-up=forged; Domain=solace.onl"],
      ["Set-Cookie", "solace_enc_pw=forged; Domain=solace.onl"],
      ["Set-Cookie", "stalwart-login=preserved; Secure"],
    ];
    try {
      const { status, headers } = await request("/jmap/session");
      assert.equal(status, 200);
      assert.deepEqual(headers["set-cookie"], ["stalwart-login=preserved; Secure"]);
    } finally {
      upstream.responseHeaders = [];
    }
  });

  it("invalid auth origin fails closed", async () => {
    const customPublic = await freePort();
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      SOLACE_ADMIN_AUTH_URL: "http://attacker.invalid/admin-access",
      STALWART_GATE_PORT: String(await freePort()),
      STALWART_PUBLIC_PORT: String(customPublic),
    };
    const proc = await startGate(HAPROXY_BINARY ?? "", join(ROOT, "backend-gate.cfg"), env, customPublic);
    try {
      const { status } = await request(
        "/login",
        "__Secure-better-auth.session_token=owner",
        { "X-Real-IP": "203.0.113.11" },
        customPublic,
      );
      assert.equal(status, 404);
    } finally {
      await stopGate(proc);
    }
  });

  it("missing gateway key or unsafe login target never calls the API", async () => {
    for (const overrides of [
      { STALWART_ADMIN_GATE_KEY: "" },
      { SOLACE_ADMIN_LOGIN_URL: "javascript:alert(1)" },
      { SOLACE_ADMIN_LOGIN_URL: "https://user:secret@app.solace.test/login" },
    ]) {
      const customPublic = await freePort();
      const env: NodeJS.ProcessEnv = {
        ...baseEnv,
        ...overrides,
        STALWART_GATE_PORT: String(await freePort()),
        STALWART_PUBLIC_PORT: String(customPublic),
      };
      const proc = await startGate(HAPROXY_BINARY ?? "", join(ROOT, "backend-gate.cfg"), env, customPublic);
      const beforeCount = authorizerRequests.length;
      try {
        const { status } = await request("/admin/", "__Secure-better-auth.session_token=owner", undefined, customPublic);
        assert.equal(status, 404);
        assert.equal(authorizerRequests.length, beforeCount);
      } finally {
        await stopGate(proc);
      }
    }
    await sleep(10);
  });
});
