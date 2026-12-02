/** Probe PostgreSQL subject indexing on fresh, outbound-isolated Stalwart containers. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import * as net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const SUBJECT = "calm morning river zivhltjjiztavuxvdhhhncfflylqx";
export const MARKER = SUBJECT.split(" ").pop() ?? "";
export const PASSWORD = "solace-test-subject-probe";
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const FIXTURE = resolve(THIS_DIR, "../../../packages/calendar-core/test-fixtures/stalwart-1.1.0-mail/ecc-rfc3156-import.eml");
const CAPABILITIES = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown, label = "object"): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected ${label}`);
  }
  return value as JsonRecord;
}

export function asArray(value: unknown, label = "array"): unknown[] {
  if (!Array.isArray(value)) throw new Error(`Expected ${label}`);
  return value;
}

export function asString(value: unknown, label = "string"): string {
  if (typeof value !== "string") throw new Error(`Expected ${label}`);
  return value;
}

export function parseJsonUnknown(text: string): unknown {
  return JSON.parse(text);
}

export type PodmanDeps = {
  runSync: (args: readonly string[]) => { status: number | null; stdout: string; timedOut: boolean };
  podman: (...args: string[]) => string;
  sleep: (ms: number) => Promise<void>;
};

export function podman(...args: string[]): string {
  const result = probeDeps.runSync(args);
  if (result.timedOut) {
    throw new Error(`Disposable container ${args[0] ?? "podman"} command timed out`);
  }
  if (result.status !== 0) {
    throw new Error(`Disposable container ${args[0] ?? "podman"} command failed (exit ${result.status ?? "unknown"})`);
  }
  return result.stdout.trim();
}

export const probeDeps: PodmanDeps = {
  runSync: (args) => {
    const result = spawnSync("podman", args, { encoding: "utf8", timeout: 90_000 });
    const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    if (result.error && !timedOut) {
      throw new Error(`Disposable container ${args[0] ?? "podman"} command failed`);
    }
    return { status: result.status, stdout: result.stdout ?? "", timedOut };
  },
  podman,
  sleep: (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
};

async function removeOwned(...args: string[]): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      probeDeps.podman(...args);
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      await probeDeps.sleep(500);
    }
  }
}

export async function waitUntil<T>(check: () => Promise<T> | T, timeoutSeconds = 60): Promise<T> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    try {
      return await check();
    } catch {
      await probeDeps.sleep(200);
    }
  }
  throw new Error("Disposable target did not become ready");
}

export async function withTarget<T>(
  image: string,
  fn: (ctx: { base: string; database: string; server: string }) => Promise<T>,
): Promise<T> {
  const name = `solace-subject-probe-${randomBytes(6).toString("hex")}`;
  const network = `${name}-network`;
  const database = `${name}-pg`;
  const server = `${name}-mail`;
  const created: string[] = [];
  let networkCreated = false;
  let result: T | undefined;
  let bodyError: unknown = null;
  let hasBodyError = false;
  try {
    probeDeps.podman("network", "create", "--internal", network);
    networkCreated = true;
    created.push(database);
    probeDeps.podman(
      "run",
      "-d",
      "--pull=never",
      "--name",
      database,
      "--network",
      network,
      "--memory",
      "512m",
      "-e",
      "POSTGRES_USER=solace_probe",
      "-e",
      `POSTGRES_PASSWORD=${PASSWORD}`,
      "-e",
      "POSTGRES_DB=stalwart_probe",
      "docker.io/library/postgres:18",
    );
    await waitUntil(() =>
      probeDeps.podman("exec", database, "pg_isready", "-h", "127.0.0.1", "-U", "solace_probe", "-d", "stalwart_probe"),
    );
    created.push(server);
    probeDeps.podman(
      "run",
      "-d",
      "--pull=never",
      "--name",
      server,
      "--network",
      network,
      "--memory",
      "1g",
      "-p",
      "127.0.0.1::8080",
      "-e",
      `PGHOST=${database}`,
      "-e",
      "PGDATABASE=stalwart_probe",
      "-e",
      "PGUSER=solace_probe",
      "-e",
      `PGPASSWORD=${PASSWORD}`,
      "-e",
      `SOLACE_TEST_ADMIN_PASSWORD=${PASSWORD}`,
      "-e",
      `SOLACE_TEST_PROVISIONER_PASSWORD=${PASSWORD}`,
      "-e",
      `SOLACE_TEST_NOREPLY_PASSWORD=${PASSWORD}`,
      image,
    );
    const inspected = asArray(parseJsonUnknown(probeDeps.podman("inspect", server)), "inspect");
    const details = asRecord(inspected[0], "inspect[0]");
    const networkSettings = asRecord(details.NetworkSettings, "NetworkSettings");
    const ports = asRecord(networkSettings.Ports, "Ports");
    const bindings = asArray(ports["8080/tcp"], "8080/tcp");
    const firstBinding = bindings.length === 1 ? asRecord(bindings[0], "binding") : null;
    if (!firstBinding || firstBinding.HostIp !== "127.0.0.1") {
      throw new Error("Refusing a target without an exclusive loopback binding");
    }
    const hostPort = asString(firstBinding.HostPort, "HostPort");
    await waitUntil(() => probeDeps.podman("exec", server, "test", "-f", "/tmp/solace-test-ready"), 180);
    result = await fn({ base: `http://127.0.0.1:${hostPort}`, database, server });
  } catch (error) {
    bodyError = error;
    hasBodyError = true;
  } finally {
    const failures: string[] = [];
    for (const container of [...created].reverse()) {
      try {
        await removeOwned("rm", "-f", "-v", "--ignore", "-t", "0", container);
      } catch (error) {
        failures.push(`container: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (networkCreated) {
      try {
        await removeOwned("network", "rm", "-f", network);
      } catch (error) {
        failures.push(`network: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!hasBodyError && failures.length > 0) {
      throw new Error(`Disposable target cleanup failed (${failures.join(", ")})`);
    }
  }
  if (hasBodyError) throw bodyError;
  return result as T;
}

function decodeChunkedBody(raw: Buffer): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const lineEnd = raw.indexOf("\r\n", offset);
    if (lineEnd === -1) break;
    const sizeText = raw.subarray(offset, lineEnd).toString("ascii").split(";", 1)[0].trim();
    const size = Number.parseInt(sizeText, 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const chunkStart = lineEnd + 2;
    parts.push(raw.subarray(chunkStart, chunkStart + size));
    offset = chunkStart + size + 2;
  }
  return Buffer.concat(parts);
}

export function httpRequest(
  urlString: string,
  options: { method?: string; headers?: Record<string, string>; body?: Buffer | string; timeoutMs?: number } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  const parsed = new URL(urlString);
  if (parsed.protocol !== "http:" || (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost")) {
    return Promise.reject(new Error("Stalwart test HTTP helper allows loopback http:// URLs only"));
  }
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
  const method = options.method ?? (options.body !== undefined ? "POST" : "GET");
  const bodyBuf =
    options.body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, "utf8");
  const requestHeaders: Record<string, string> = {
    Host: parsed.host,
    Connection: "close",
    ...options.headers,
  };
  if (options.body !== undefined && !Object.keys(requestHeaders).some((k) => k.toLowerCase() === "content-length")) {
    requestHeaders["Content-Length"] = String(bodyBuf.length);
  }
  const head = `${method} ${parsed.pathname}${parsed.search} HTTP/1.1\r\n${Object.entries(requestHeaders)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\r\n")}\r\n\r\n`;

  return new Promise((resolvePromise, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    socket.setTimeout(options.timeoutMs ?? 3000, () => {
      socket.destroy(new Error("HTTP request timed out"));
    });
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(head);
      if (bodyBuf.length > 0) socket.write(bodyBuf);
    });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("end", () => {
      const raw = Buffer.concat(chunks);
      const separator = raw.indexOf("\r\n\r\n");
      if (separator === -1) {
        reject(new Error("Malformed HTTP response from loopback Stalwart"));
        return;
      }
      const headerLines = raw.subarray(0, separator).toString("latin1").split("\r\n");
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})\b/.exec(headerLines[0] ?? "");
      if (!statusMatch) {
        reject(new Error(`Malformed HTTP status line: ${headerLines[0] ?? ""}`));
        return;
      }
      const status = Number.parseInt(statusMatch[1], 10);
      const headers: Record<string, string | string[] | undefined> = {};
      for (const line of headerLines.slice(1)) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        const existing = headers[name];
        if (existing === undefined) {
          headers[name] = value;
        } else if (Array.isArray(existing)) {
          existing.push(value);
        } else {
          headers[name] = [existing, value];
        }
      }
      const rawBody = raw.subarray(separator + 4);
      const transferEncoding = headers["transfer-encoding"];
      const isChunked =
        typeof transferEncoding === "string"
          ? transferEncoding.toLowerCase().includes("chunked")
          : Array.isArray(transferEncoding) && transferEncoding.some((v) => v.toLowerCase().includes("chunked"));
      const body = isChunked ? decodeChunkedBody(rawBody) : rawBody;
      resolvePromise({ status, headers, body });
    });
  });
}

function replaceSubjectHeader(rawEmail: Buffer, newSubject: string): Buffer {
  const text = rawEmail.toString("latin1");
  const splitIndex = text.indexOf("\r\n\r\n");
  const sep = splitIndex !== -1 ? "\r\n\r\n" : "\n\n";
  const idx = splitIndex !== -1 ? splitIndex : text.indexOf("\n\n");
  if (idx === -1) throw new Error("Fixture email is missing header boundary");
  const headerPart = text.slice(0, idx);
  const bodyPart = text.slice(idx + sep.length);
  const lines = headerPart.split(/\r?\n/);
  const updated: string[] = [];
  let skippingContinuation = false;
  let replaced = false;
  for (const line of lines) {
    if (skippingContinuation) {
      if (/^[ \t]/.test(line)) continue;
      skippingContinuation = false;
    }
    if (/^subject:/i.test(line)) {
      updated.push(`Subject: ${newSubject}`);
      skippingContinuation = true;
      replaced = true;
    } else {
      updated.push(line);
    }
  }
  if (!replaced) updated.push(`Subject: ${newSubject}`);
  return Buffer.from(`${updated.join("\r\n")}\r\n\r\n${bodyPart}`, "latin1");
}

export class Probe {
  readonly base: string;
  readonly headers: Record<string, string>;

  constructor(base: string) {
    this.base = base;
    const token = Buffer.from(`noreply@solace.test:${PASSWORD}`).toString("base64");
    this.headers = { Authorization: `Basic ${token}` };
  }

  async request(path: string, data?: Buffer | string, contentType = "application/json"): Promise<JsonRecord> {
    const response = await httpRequest(`${this.base}${path}`, {
      method: data !== undefined ? "POST" : "GET",
      headers: { ...this.headers, "Content-Type": contentType },
      body: data,
      timeoutMs: 3000,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} for ${path}`);
    }
    return asRecord(parseJsonUnknown(response.body.toString("utf8")), `response ${path}`);
  }

  async call(method: string, args: JsonRecord): Promise<JsonRecord> {
    const body = JSON.stringify({ using: CAPABILITIES, methodCalls: [[method, args, "probe"]] });
    const result = await this.request("/jmap/", body);
    const first = asArray(asArray(result.methodResponses, "methodResponses")[0], "methodResponses[0]");
    if (first[0] !== method) {
      throw new Error("Synthetic JMAP method refused");
    }
    return asRecord(first[1], "methodResponse");
  }

  async run(database: string, server: string): Promise<JsonRecord> {
    const session = await waitUntil(() => this.request("/jmap/session"));
    const primaryAccounts = asRecord(session.primaryAccounts, "primaryAccounts");
    const account = asString(primaryAccounts["urn:ietf:params:jmap:mail"], "mail account");
    const mailboxes = asArray((await this.call("Mailbox/get", { accountId: account })).list, "mailboxes");
    const draftsBox = mailboxes.find((box) => asRecord(box, "box").role === "drafts");
    if (!draftsBox) throw new Error("Drafts mailbox not found");
    const drafts = asString(asRecord(draftsBox, "drafts").id, "drafts.id");

    const subjects: Record<string, [string, Record<string, [string, boolean]>]> = {
      original: [
        SUBJECT,
        {
          calm: ["calm", true],
          morning: ["morning", true],
          river: ["river", true],
          marker: [MARKER, true],
          fullSubject: [SUBJECT, true],
          prefix: ["river*", true],
          phrase: ['"morning river"', true],
          reversedPhrase: [`"${MARKER} calm"`, false],
        },
      ],
      german: [
        `Die Versicherungen werden nach unserer Besprechung morgen alle Rechnungen prüfen. ${MARKER}`,
        {
          literal: ["Rechnungen", true],
          literal2: ["Besprechung", true],
          prefix: ["Rechn*", true],
          phrase: ['"Besprechung morgen"', true],
          absent: ["neverpresent", false],
        },
      ],
      english: [
        `Quarterly reports for the river project ${MARKER}`,
        {
          literal: ["reports", true],
          singular: ["report", false],
          prefix: ["report*", true],
          stopword: ["the", true],
          phrase: ['"the river"', true],
          absent: ["neverpresent", false],
        },
      ],
    };

    const checks: Record<string, JsonRecord> = {};
    let original: JsonRecord | null = null;
    for (const [name, [subject, queries]] of Object.entries(subjects)) {
      const result = await this.probeSubject(session, account, drafts, subject, queries, database);
      checks[name] = result;
      if (name === "original") original = result;
    }
    const origQueries = original ? asRecord(asRecord(original.queries, "queries").subject, "queries.subject") : {};
    return {
      stalwart: probeDeps.podman("exec", server, "/usr/local/bin/stalwart", "--version"),
      checks,
      passed: Object.values(checks).every((entry) => entry.passed === true),
      reproduced: origQueries.river === false,
    };
  }

  async probeSubject(
    session: JsonRecord,
    account: string,
    drafts: string,
    subject: string,
    queries: Record<string, [string, boolean]>,
    database: string,
  ): Promise<JsonRecord> {
    const message = replaceSubjectHeader(readFileSync(FIXTURE), subject);
    const uploadUrl = asString(session.uploadUrl, "uploadUrl").replace("{accountId}", account);
    const uploadPath = new URL(uploadUrl).pathname;
    if (!uploadPath.startsWith("/jmap/upload/")) {
      throw new Error("Unexpected disposable upload path");
    }
    const uploaded = await this.request(uploadPath, message, "message/rfc822");
    const imported = await this.call("Email/import", {
      accountId: account,
      emails: {
        probe: { blobId: uploaded.blobId, mailboxIds: { [drafts]: true }, keywords: { $draft: true } },
      },
    });
    const created = imported.created ? asRecord(imported.created, "created") : {};
    const probeCreated = created.probe ? asRecord(created.probe, "created.probe") : null;
    const identifier = probeCreated && typeof probeCreated.id === "string" ? probeCreated.id : null;
    if (!identifier) {
      throw new Error("Synthetic draft import refused");
    }
    try {
      const matches = async (text: string, field = "subject"): Promise<boolean> => {
        const res = await this.call("Email/query", {
          accountId: account,
          filter: { [field]: text, inMailbox: drafts },
          limit: 100,
        });
        return asArray(res.ids, "ids").includes(identifier);
      };
      await waitUntil(async () => {
        if (!(await matches(MARKER))) throw new Error("Synthetic draft has not entered the index");
      });
      const actual: Record<string, Record<string, boolean>> = {};
      for (const field of ["subject", "text"] as const) {
        const fieldResults: Record<string, boolean> = {};
        for (const [name, [text]] of Object.entries(queries)) {
          fieldResults[name] = await matches(text, field);
        }
        actual[field] = fieldResults;
      }
      const passedQueries = Object.values(actual).every((values) =>
        Object.entries(queries).every(([name, [, expected]]) => values[name] === expected),
      );
      const report: JsonRecord = { queries: actual, passed: passedQueries };
      if (subject !== SUBJECT) return report;
      const sql = `SELECT json_build_object(
        'storedSubject', subj::text,
        'matchesSimpleVector', subj = to_tsvector('simple', 'calm morning river zivhltjjiztavuxvdhhhncfflylqx'),
        'matchesNorwegianVector', subj = to_tsvector('norwegian', 'calm morning river zivhltjjiztavuxvdhhhncfflylqx'),
        'englishRiverMatches', subj @@ plainto_tsquery('english', 'river'),
        'simpleRiverMatches', subj @@ plainto_tsquery('simple', 'river'),
        'norwegianRiverMatches', subj @@ plainto_tsquery('norwegian', 'river'))
        FROM s_email WHERE subj @@ plainto_tsquery('simple', 'zivhltjjiztavuxvdhhhncfflylqx')`;
      const index = asRecord(
        parseJsonUnknown(probeDeps.podman("exec", database, "psql", "-U", "solace_probe", "-d", "stalwart_probe", "-Atc", sql)),
        "index",
      );
      report.index = index;
      report.passed = passedQueries && index.matchesSimpleVector === true;
      return report;
    } finally {
      const removed = await this.call("Email/set", { accountId: account, destroy: [identifier] });
      const destroyed = Array.isArray(removed.destroyed) ? removed.destroyed : [];
      if (!destroyed.includes(identifier)) {
        throw new Error("Synthetic draft cleanup refused");
      }
    }
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      "assert-fixed": { type: "boolean", default: false },
      image: { type: "string", default: "localhost/solace-test-stalwart" },
    },
  });
  const report = await withTarget(values.image, async ({ base, database, server }) => {
    const outcome = await new Probe(base).run(database, server);
    console.log(JSON.stringify(outcome, null, 2));
    return outcome;
  });
  return values["assert-fixed"] && report.passed !== true ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
