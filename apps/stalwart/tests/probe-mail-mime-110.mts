/** Probe Stalwart 1.1.0 OpenPGP/MIME handling against an isolated local container. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { asArray, asRecord, asString, httpRequest, parseJsonUnknown, type JsonRecord } from "./probe-subject-search.mts";

const BASE = "http://127.0.0.1:58110";
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const CORPUS = resolve(THIS_DIR, "../../../packages/calendar-core/test-fixtures/stalwart-1.1.0-mail");
const CAPABILITIES = [
  "urn:ietf:params:jmap:core",
  "urn:ietf:params:jmap:mail",
  "urn:ietf:params:jmap:submission",
  "urn:stalwart:jmap",
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

type ParsedMime = {
  headers: Record<string, string>;
  contentType: string;
  params: Record<string, string>;
  body: string;
  parts: ParsedMime[];
};

function parseMime(raw: string): ParsedMime {
  const sep = raw.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
  const split = raw.indexOf(sep);
  const headerBlock = split === -1 ? raw : raw.slice(0, split);
  const body = split === -1 ? "" : raw.slice(split + sep.length);
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const headers: Record<string, string> = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  const rawCt = headers["content-type"] ?? "text/plain";
  const segments = rawCt.split(";").map((s) => s.trim());
  const contentType = segments[0].toLowerCase();
  const params: Record<string, string> = {};
  for (const segment of segments.slice(1)) {
    const eq = segment.indexOf("=");
    if (eq === -1) continue;
    const key = segment.slice(0, eq).trim().toLowerCase();
    const val = segment.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
    params[key] = val;
  }
  const parts: ParsedMime[] = [];
  if (contentType.startsWith("multipart/") && params.boundary) {
    const marker = `--${params.boundary}`;
    const chunks = body.split(marker).slice(1);
    for (const chunk of chunks) {
      if (chunk.startsWith("--")) break;
      const trimmed = chunk.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      parts.push(parseMime(trimmed));
    }
  }
  return { headers, contentType, params, body, parts };
}

function sendLocalSmtp(host: string, port: number, from: string, to: string, message: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const socket = net.createConnection({ host, port });
    socket.setTimeout(15_000, () => socket.destroy(new Error("SMTP timed out")));
    let buffer = "";
    const steps: Array<(code: number) => void> = [];
    const expectCode = (expected: number, next?: () => void) => {
      steps.push((code) => {
        if (code !== expected) {
          socket.destroy(new Error(`Unexpected SMTP status ${code}, expected ${expected}`));
          return;
        }
        next?.();
      });
    };
    const dotStuffed = message.replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
    expectCode(220, () => socket.write("EHLO probe.solace.test\r\n"));
    expectCode(250, () => socket.write(`MAIL FROM:<${from}>\r\n`));
    expectCode(250, () => socket.write(`RCPT TO:<${to}>\r\n`));
    expectCode(250, () => socket.write("DATA\r\n"));
    expectCode(354, () => socket.write(`${dotStuffed}\r\n.\r\n`));
    expectCode(250, () => socket.write("QUIT\r\n"));
    expectCode(221, () => {
      socket.end();
      resolvePromise();
    });

    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      while (true) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) break;
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (/^\d{3} /.test(line)) {
          const handler = steps.shift();
          handler?.(Number(line.slice(0, 3)));
        }
      }
    });
    socket.on("error", reject);
  });
}

class TargetMailProbe {
  readonly recordImport: boolean;
  readonly fixture: JsonRecord;
  readonly domain: string;
  readonly headers: Record<string, string>;
  domainId: string | null = null;
  readonly accounts: Record<string, string> = {};
  sender = "";
  drafts = "";
  identity = "";
  lastMessage: JsonRecord = {};
  lastRaw: Buffer = Buffer.alloc(0);

  constructor(recordImport = false) {
    this.recordImport = recordImport;
    this.fixture = asRecord(parseJsonUnknown(readFileSync(join(CORPUS, "manifest.json"), "utf8")), "manifest");
    if (this.fixture.syntheticOnly !== true) {
      throw new Error("Only the committed synthetic corpus may be used");
    }
    this.domain = asString(this.fixture.domain, "domain");
    if (!this.domain.startsWith("mime-probe-") || !this.domain.endsWith(".solace.test")) {
      throw new Error("Refusing a non-synthetic domain");
    }
    const password = process.env.STALWART_TEST_ADMIN_PASSWORD ?? "solace-test-admin-110";
    if (password !== "solace-test-admin-110") {
      throw new Error("Refusing a secret other than this disposable target's synthetic credential");
    }
    const authorization = Buffer.from(`admin:${password}`).toString("base64");
    this.headers = { Authorization: `Basic ${authorization}`, "Content-Type": "application/json" };
  }

  async request(path: string, body?: JsonRecord | Buffer | string, contentType = "application/json"): Promise<Buffer> {
    const data = body && typeof body === "object" && !Buffer.isBuffer(body) ? JSON.stringify(body) : body;
    const response = await httpRequest(`${BASE}${path}`, {
      method: data !== undefined ? "POST" : "GET",
      headers: { ...this.headers, "Content-Type": contentType },
      body: data,
      timeoutMs: 15_000,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} for ${path}`);
    }
    return response.body;
  }

  async batch(calls: unknown[]): Promise<Array<[string, JsonRecord, string]>> {
    const raw = await this.request("/jmap/", { using: CAPABILITIES, methodCalls: calls });
    const parsed = asRecord(parseJsonUnknown(raw.toString("utf8")), "jmap");
    const responses = asArray(parsed.methodResponses, "methodResponses").map((entry) => {
      const tuple = asArray(entry, "tuple");
      return [asString(tuple[0], "method"), asRecord(tuple[1], "args"), asString(tuple[2], "callId")] as [
        string,
        JsonRecord,
        string,
      ];
    });
    for (const [method, args] of responses) {
      if (method === "error") {
        throw new Error(`Target method refused: ${String(args.type)}`);
      }
    }
    return responses;
  }

  async call(method: string, args: JsonRecord): Promise<JsonRecord> {
    const [first] = await this.batch([[method, args, "probe"]]);
    return first[1];
  }

  static created(result: JsonRecord, name: string): string {
    const createdMap = result.created ? asRecord(result.created, "created") : {};
    const entry = createdMap[name] ? asRecord(createdMap[name], `created.${name}`) : null;
    if (!entry || typeof entry.id !== "string") {
      throw new Error(`Synthetic object creation refused: ${JSON.stringify(result.notCreated ?? {})}`);
    }
    return entry.id;
  }

  async setup(): Promise<void> {
    this.domainId = TargetMailProbe.created(
      await this.call("x:Domain/set", { create: { domain: { name: this.domain, enable: true } } }),
      "domain",
    );
    for (const rawKey of asArray(this.fixture.keys, "keys")) {
      const key = asRecord(rawKey, "key");
      const keyName = asString(key.name, "key.name");
      if (keyName === "unrelated") continue;
      const account = TargetMailProbe.created(
        await this.call("x:Account/set", {
          create: {
            account: {
              "@type": "User",
              name: keyName,
              domainId: this.domainId,
              roles: { "@type": "User" },
              permissions: { "@type": "Inherit" },
              encryptionAtRest: { "@type": "Disabled" },
            },
          },
        }),
        "account",
      );
      this.accounts[keyName] = account;
      const publicKey = TargetMailProbe.created(
        await this.call("x:PublicKey/set", {
          accountId: account,
          create: { key: { key: key.publicKeyArmored, description: "SYNTHETIC MIME fixture probe" } },
        }),
        "key",
      );
      const enabled = await this.call("x:AccountSettings/set", {
        accountId: account,
        update: {
          singleton: {
            encryptionAtRest: {
              "@type": "Enabled",
              publicKey,
              headerProtection: "none",
              encryptOnAppend: false,
              allowSpamTraining: false,
            },
          },
        },
      });
      if (!enabled.updated || !("singleton" in asRecord(enabled.updated, "updated"))) {
        throw new Error("Target account encryption was not acknowledged");
      }
    }
  }

  async cleanup(): Promise<void> {
    for (const account of Object.values(this.accounts)) {
      const result = await this.call("x:Account/set", { destroy: [account] });
      const destroyed = Array.isArray(result.destroyed) ? result.destroyed : [];
      if (!destroyed.includes(account)) throw new Error("Synthetic account cleanup refused");
    }
    if (this.domainId) {
      let result = await this.call("x:Domain/set", { destroy: [this.domainId] });
      const notDestroyed = result.notDestroyed ? asRecord(result.notDestroyed, "notDestroyed") : {};
      const domainErr = notDestroyed[this.domainId] ? asRecord(notDestroyed[this.domainId], "domainErr") : {};
      const linked = Array.isArray(domainErr.linkedObjects) ? domainErr.linkedObjects : [];
      for (const rawItem of linked) {
        const item = asRecord(rawItem, "linked");
        if (item.object !== "DkimSignature") {
          throw new Error("Unknown synthetic domain dependency; refusing broad cleanup");
        }
        const id = asString(item.id, "linked.id");
        const removed = await this.call("x:DkimSignature/set", { destroy: [id] });
        if (!Array.isArray(removed.destroyed) || !removed.destroyed.includes(id)) {
          throw new Error("Synthetic DKIM cleanup refused");
        }
      }
      if (linked.length > 0) {
        result = await this.call("x:Domain/set", { destroy: [this.domainId] });
      }
      if (!Array.isArray(result.destroyed) || !result.destroyed.includes(this.domainId)) {
        throw new Error("Synthetic domain cleanup refused");
      }
    }
  }

  emailCreate(subject: string, body: JsonRecord, bodyValues: JsonRecord = {}): JsonRecord {
    return {
      mailboxIds: { [this.drafts]: true },
      keywords: { $draft: true },
      from: [{ email: `sender@${this.domain}` }],
      to: [{ email: `ecc@${this.domain}` }],
      subject,
      bodyStructure: body,
      bodyValues,
    };
  }

  async send(creationId: string, message: JsonRecord): Promise<void> {
    const result = await this.batch([
      ["Email/set", { accountId: this.sender, create: { [creationId]: message } }, "create"],
      [
        "EmailSubmission/set",
        {
          accountId: this.sender,
          create: {
            send: {
              emailId: `#${creationId}`,
              identityId: this.identity,
              envelope: {
                mailFrom: { email: `sender@${this.domain}` },
                rcptTo: [{ email: `ecc@${this.domain}` }],
              },
            },
          },
        },
        "submit",
      ],
    ]);
    TargetMailProbe.created(result[0][1], creationId);
    TargetMailProbe.created(result[1][1], "send");
  }

  async receive(owner: string, subject: string): Promise<ParsedMime> {
    const account = this.accounts[owner];
    for (let attempt = 0; attempt < 100; attempt++) {
      const ids = asArray((await this.call("Email/query", { accountId: account, filter: { subject } })).ids, "ids");
      if (ids.length > 0) {
        const listed = await this.call("Email/get", {
          accountId: account,
          ids,
          properties: ["id", "blobId", "subject", "bodyStructure", "hasAttachment"],
        });
        const first = asRecord(asArray(listed.list, "list")[0], "email");
        this.lastMessage = first;
        this.lastRaw = await this.request(`/jmap/download/${account}/${asString(first.blobId, "blobId")}/source.eml?accept=message/rfc822`);
        return parseMime(this.lastRaw.toString("utf8"));
      }
      await sleep(100);
    }
    throw new Error("Synthetic delivery timed out");
  }

  async importRfc3156(): Promise<void> {
    const cipher = readFileSync(join(CORPUS, "source-client-ciphertext.asc"), "utf8");
    const boundary = "SYNTHETIC-RFC3156-BOUNDARY";
    const raw =
      `From: sender@${this.domain}\r\nTo: ecc@${this.domain}\r\nBcc: sender@${this.domain}\r\n` +
      `Subject: SYNTHETIC proper RFC3156 import\r\nMessage-ID: <synthetic-rfc3156-import@${this.domain}>\r\n` +
      `MIME-Version: 1.0\r\nContent-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="${boundary}"\r\n` +
      `\r\n--${boundary}\r\nContent-Type: application/pgp-encrypted\r\n\r\nVersion: 1\r\n` +
      `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\nContent-Disposition: inline\r\n\r\n` +
      `${cipher}\r\n--${boundary}--\r\n`;
    const uploaded = asRecord(
      parseJsonUnknown((await this.request(`/jmap/upload/${this.sender}/`, Buffer.from(raw, "utf8"), "message/rfc822")).toString("utf8")),
      "uploaded",
    );
    const result = await this.batch([
      [
        "Email/import",
        {
          accountId: this.sender,
          emails: { proper: { blobId: uploaded.blobId, mailboxIds: { [this.drafts]: true }, keywords: { $draft: true } } },
        },
        "import",
      ],
      [
        "EmailSubmission/set",
        {
          accountId: this.sender,
          create: {
            send: {
              emailId: "#proper",
              identityId: this.identity,
              envelope: {
                mailFrom: { email: `sender@${this.domain}` },
                rcptTo: [{ email: `ecc@${this.domain}` }, { email: `sender@${this.domain}` }],
              },
            },
          },
        },
        "submit",
      ],
    ]);
    TargetMailProbe.created(result[0][1], "proper");
    TargetMailProbe.created(result[1][1], "send");
    const received = await this.receive("ecc", "SYNTHETIC proper RFC3156 import");
    const actual = received.parts[1]?.body ?? "";
    assert.equal(received.params.protocol, "application/pgp-encrypted");
    assert.equal(actual.trim().replaceAll("\r\n", "\n"), cipher.trim().replaceAll("\r\n", "\n"));
    assert.equal(received.headers.bcc, undefined);
    console.log(
      `RFC3156 Email/import + submission: protocol preserved, exact cipher retained, Bcc stripped, hasAttachment=${String(this.lastMessage.hasAttachment)}`,
    );
    if (this.recordImport) {
      writeFileSync(join(CORPUS, "ecc-rfc3156-import.eml"), this.lastRaw);
      writeFileSync(join(CORPUS, "ecc-rfc3156-import.asc"), actual);
      writeFileSync(join(CORPUS, "source-rfc3156-import.eml"), raw);
      const manifest = asRecord(parseJsonUnknown(readFileSync(join(CORPUS, "manifest.json"), "utf8")), "manifest");
      const records = asArray(manifest.records, "records").filter((r) => asRecord(r, "record").name !== "ecc-rfc3156-import");
      records.push({
        name: "ecc-rfc3156-import",
        owner: "ecc",
        subject: "SYNTHETIC proper RFC3156 import",
        rawMime: "ecc-rfc3156-import.eml",
        ciphertext: "ecc-rfc3156-import.asc",
        message: this.lastMessage,
        topContentType: received.headers["content-type"] ?? "",
        expectedSignature: "verified",
        expectedLayers: 1,
        usable: true,
      });
      manifest.records = records;
      const hashes: Record<string, string> = {};
      for (const file of readdirSync(CORPUS)) {
        if ([".asc", ".eml", ".mime"].includes(extname(file))) {
          hashes[file] = createHash("sha256").update(readFileSync(join(CORPUS, file))).digest("hex");
        }
      }
      manifest.filesSha256 = hashes;
      writeFileSync(join(CORPUS, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    }
  }

  async run(): Promise<void> {
    this.sender = this.accounts.sender;
    const mailboxes = asArray((await this.call("Mailbox/get", { accountId: this.sender })).list, "mailboxes");
    const draftsBox = mailboxes.find((box) => asRecord(box, "box").role === "drafts");
    if (!draftsBox) throw new Error("Drafts mailbox not found");
    this.drafts = asString(asRecord(draftsBox, "drafts").id, "drafts.id");
    const identities = asArray((await this.call("Identity/get", { accountId: this.sender })).list, "identities");
    this.identity = asString(asRecord(identities[0], "identity").id, "identity.id");

    const ciphertext = readFileSync(join(CORPUS, "source-client-ciphertext.asc"));
    const uploaded = asRecord(
      parseJsonUnknown((await this.request(`/jmap/upload/${this.sender}/`, ciphertext, "text/plain")).toString("utf8")),
      "uploaded",
    );
    const structured = this.emailCreate(
      "SYNTHETIC probe structured",
      {
        type: "multipart/encrypted",
        subParts: [
          { type: "application/pgp-encrypted", partId: "version" },
          { type: "application/octet-stream", blobId: uploaded.blobId, size: uploaded.size },
        ],
      },
      { version: { value: "Version: 1\r\n" } },
    );
    await this.send("structured", structured);
    const wrapped = await this.receive("ecc", "SYNTHETIC probe structured");
    assert.equal(wrapped.contentType, "multipart/encrypted");
    assert.equal(wrapped.params.protocol, "application/pgp-encrypted");
    assert.notEqual(wrapped.parts[1]?.body.trim(), ciphertext.toString("utf8").trim());
    console.log("structured missing protocol: additional recipient at-rest wrapper confirmed");

    for (const name of ["source-client-ciphertext.asc", "source-nested-client-ciphertext.asc"]) {
      const armor = readFileSync(join(CORPUS, name), "utf8");
      const subject = `SYNTHETIC probe ${name}`;
      await this.send(name.replaceAll(".", "-"), this.emailCreate(subject, { type: "text/plain", partId: "body" }, { body: { value: armor } }));
      const received = await this.receive("ecc", subject);
      assert.equal(received.contentType, "text/plain");
      assert.equal(received.body.trim().replaceAll("\r\n", "\n"), armor.trim().replaceAll("\r\n", "\n"));
      console.log(`${name}: exact inline armor retained without recipient wrapper`);
    }

    await this.importRfc3156();
    const body = readFileSync(join(CORPUS, "source-body.mime"), "utf8");
    for (const owner of ["ecc", "rsa"]) {
      const subject = `SYNTHETIC probe inbound ${owner}`;
      const message = `From: sender@${this.domain}\r\nTo: ${owner}@${this.domain}\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\n${body}`;
      await sendLocalSmtp("127.0.0.1", 58125, `sender@${this.domain}`, `${owner}@${this.domain}`, message);
      const received = await this.receive(owner, subject);
      assert.equal(received.contentType, "multipart/encrypted");
      assert.equal(received.params.protocol, "application/pgp-encrypted");
      console.log(`${owner}: plaintext SMTP became target-produced OpenPGP/MIME`);
    }

    const cases: Array<[string, JsonRecord, boolean]> = [
      [
        "multipart",
        {
          "header:Content-Type": 'multipart/encrypted; protocol="application/pgp-encrypted"; boundary="x"',
          subParts: [{ type: "application/octet-stream", blobId: uploaded.blobId }],
        },
        false,
      ],
      ["partId", { partId: "body", "header:Content-Type": "text/plain" }, false],
      ["duplicate", { type: "text/plain", "header:Content-Type": "text/plain", blobId: uploaded.blobId }, false],
      ["single", { "header:Content-Type": "application/octet-stream", blobId: uploaded.blobId }, true],
    ];
    for (const [label, structure, accepted] of cases) {
      const result = await this.call("Email/set", {
        accountId: this.sender,
        create: { raw: this.emailCreate(`SYNTHETIC raw ${label}`, structure, { body: { value: "SYNTHETIC" } }) },
      });
      if (accepted) {
        TargetMailProbe.created(result, "raw");
      } else {
        const notCreated = result.notCreated ? asRecord(result.notCreated, "notCreated") : {};
        const rawErr = notCreated.raw ? asRecord(notCreated.raw, "notCreated.raw") : {};
        assert.equal(rawErr.type, "invalidProperties");
      }
      console.log(`raw Content-Type ${label}: ${accepted ? "accepted" : "invalidProperties"}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = execFileSync("podman", ["exec", "solace-aster-target-110", "/usr/local/bin/stalwart", "--version"], {
    encoding: "utf8",
  }).trim();
  if (version !== "1.1.0") {
    console.error("Only the explicit local Stalwart 1.1.0 target is supported");
    process.exit(1);
  }
  const ports = execFileSync("podman", ["port", "solace-aster-target-110"], { encoding: "utf8" });
  if (!ports.includes("8080/tcp -> 127.0.0.1:58110") || !ports.includes("25/tcp -> 127.0.0.1:58125")) {
    console.error("Disposable target ports do not match the fixed loopback endpoints");
    process.exit(1);
  }
  const { values } = parseArgs({ options: { "record-rfc3156": { type: "boolean", default: false } } });
  const probe = new TargetMailProbe(values["record-rfc3156"]);
  try {
    await probe.setup();
    await probe.run();
  } finally {
    await probe.cleanup();
  }
}
