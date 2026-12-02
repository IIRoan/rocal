/** Check Solace HTTPS and SMTP through each Webdock worker with certificate validation. */
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const MX_HOSTS = ["mx.solace.onl", "mx2.solace.onl"] as const;
const HTTPS_ROUTES: ReadonlyArray<readonly [string, string, number]> = [
  ["api.solace.onl", "/api/health", 200],
  ["api.solace.onl", "/api/health/mail-jmap", 200],
  ["mail.solace.onl", "/jmap/session", 200],
  ["autoconfig.solace.onl", "/mail/config-v1.1.xml", 200],
  ["autodiscover.solace.onl", "/autodiscover/autodiscover.json?Protocol=AutodiscoverV1", 200],
  ["ua-auto-config.solace.onl", "/.well-known/user-agent-configuration.json", 200],
  ["mta-sts.solace.onl", "/.well-known/mta-sts.txt", 200],
];

function httpsGet(host: string, target: string, port: number, path: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolvePromise, reject) => {
    const req = https.request(
      {
        host: target,
        port,
        path,
        method: "GET",
        servername: host,
        headers: { Host: host },
        timeout: 10_000,
        rejectUnauthorized: true,
        checkServerIdentity: (_hostname, cert) => tls.checkServerIdentity(host, cert),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          if (total < 8192) {
            const slice = chunk.subarray(0, 8192 - total);
            chunks.push(slice);
            total += slice.length;
          }
        });
        res.on("end", () => {
          resolvePromise({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${host}${path} timed out`)));
    req.on("error", reject);
    req.end();
  });
}

export async function checkHttps(
  target: string | null,
  port: number,
  routes: ReadonlyArray<readonly [string, string, number]> = HTTPS_ROUTES,
): Promise<void> {
  for (const [host, path, expected] of routes) {
    const { status, body } = await httpsGet(host, target ?? host, port, path);
    if (status !== expected) {
      throw new Error(`${host}${path} expected HTTP ${expected}, got ${status}`);
    }
    if (path === "/.well-known/mta-sts.txt") {
      const policy = body.toString("ascii").split(/\r?\n/);
      const mxHosts = new Set(
        policy
          .filter((line) => line.startsWith("mx:"))
          .map((line) => line.slice(line.indexOf(":") + 1).trim()),
      );
      const expectedMx = new Set<string>(MX_HOSTS);
      const sameMx = mxHosts.size === expectedMx.size && [...expectedMx].every((mx) => mxHosts.has(mx));
      if (!policy.includes("mode: enforce") || !sameMx) {
        throw new Error("MTA-STS policy does not enforce the expected MX hosts");
      }
    }
    console.log(`${target ?? "public DNS"} ${host}${path} HTTPS passed`);
  }
}

function createLineReader(socket: net.Socket): { readReply: () => Promise<{ code: number; lines: string[] }>; detach: () => void } {
  let buffer = "";
  let waiters: Array<{ resolve: (reply: { code: number; lines: string[] }) => void; reject: (err: Error) => void }> = [];
  const lines: string[] = [];

  const flush = () => {
    while (waiters.length > 0) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      lines.push(line);
      if (/^\d{3}(?: |$)/.test(line)) {
        const code = Number(line.slice(0, 3));
        const collected = lines.splice(0, lines.length);
        const waiter = waiters.shift();
        waiter?.resolve({ code, lines: collected });
      }
    }
  };

  const onData = (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    flush();
  };
  const onError = (err: Error) => {
    for (const waiter of waiters.splice(0)) waiter.reject(err);
  };
  const onClose = () => {
    for (const waiter of waiters.splice(0)) waiter.reject(new Error("SMTP connection closed unexpectedly"));
  };

  socket.on("data", onData);
  socket.on("error", onError);
  socket.on("close", onClose);

  return {
    readReply: () =>
      new Promise((resolvePromise, reject) => {
        waiters.push({ resolve: resolvePromise, reject });
        flush();
      }),
    detach: () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    },
  };
}

export async function checkSmtp(host: string, target: string, port: number): Promise<void> {
  const plain = net.createConnection({ host: target, port });
  plain.setTimeout(10_000, () => plain.destroy(new Error(`${host} SMTP timed out`)));
  try {
    await new Promise<void>((resolvePromise, reject) => {
      plain.once("connect", resolvePromise);
      plain.once("error", reject);
    });
    const plainReader = createLineReader(plain);
    const banner = await plainReader.readReply();
    if (banner.code !== 220) throw new Error(`${host} returned SMTP ${banner.code} banner`);
    plain.write("EHLO probe.solace.onl\r\n");
    const ehlo = await plainReader.readReply();
    if (ehlo.code !== 250) throw new Error(`${host} returned SMTP ${ehlo.code} on EHLO`);
    plain.write("STARTTLS\r\n");
    const starttls = await plainReader.readReply();
    if (starttls.code !== 220) throw new Error(`${host} returned SMTP ${starttls.code} on STARTTLS`);
    plainReader.detach();

    const secure = tls.connect({
      socket: plain,
      servername: host,
      rejectUnauthorized: true,
      checkServerIdentity: (_hostname, cert) => tls.checkServerIdentity(host, cert),
    });
    secure.setTimeout(10_000, () => secure.destroy(new Error(`${host} STARTTLS timed out`)));
    await new Promise<void>((resolvePromise, reject) => {
      secure.once("secureConnect", resolvePromise);
      secure.once("error", reject);
    });
    const tlsReader = createLineReader(secure);
    secure.write("EHLO probe.solace.onl\r\n");
    const tlsEhlo = await tlsReader.readReply();
    if (tlsEhlo.code !== 250) throw new Error(`${host} returned SMTP ${tlsEhlo.code} after STARTTLS`);
    secure.write("QUIT\r\n");
    secure.end();
    console.log(`${host} STARTTLS passed`);
  } finally {
    plain.destroy();
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "https-port": { type: "string", default: "443" },
      "smtp-port": { type: "string", default: "25" },
      "skip-smtp": { type: "boolean", default: false },
      "public-dns": { type: "boolean", default: false },
      "mx-https": { type: "boolean", default: false },
      primary: { type: "string", default: MX_HOSTS[0] },
      secondary: { type: "string", default: MX_HOSTS[1] },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log("Usage: bun run scripts/probe-solace-edge.ts [--https-port 443] [--smtp-port 25] [--skip-smtp] [--public-dns] [--mx-https] [--primary HOST] [--secondary HOST]");
    return;
  }
  const httpsPort = Number(values["https-port"]);
  const smtpPort = Number(values["smtp-port"]);
  const targets = [values.primary, values.secondary];
  for (let i = 0; i < MX_HOSTS.length; i++) {
    await checkHttps(targets[i], httpsPort);
    if (!values["skip-smtp"]) {
      await checkSmtp(MX_HOSTS[i], targets[i], smtpPort);
    }
  }
  if (values["mx-https"]) {
    await checkHttps(values.primary, httpsPort, [
      [MX_HOSTS[0], "/jmap/session", 200],
      [MX_HOSTS[0], "/.well-known/mta-sts.txt", 200],
    ]);
  }
  if (values["public-dns"]) {
    await checkHttps(null, 443);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
