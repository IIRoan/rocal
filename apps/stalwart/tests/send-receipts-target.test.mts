/** Opt-in receipt probes against a disposable local Stalwart server, using synthetic accounts only. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { asArray, asRecord, asString, httpRequest, parseJsonUnknown, type JsonRecord } from "./probe-subject-search.mts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const URL_ENV = process.env.STALWART_SEND_TEST_URL ?? "";
const PASSWORD = process.env.STALWART_SEND_TEST_PASSWORD ?? "";
const REGISTRY = ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"];
const MAIL = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];

function basic(name: string, password: string): string {
  return `Basic ${Buffer.from(`${name}:${password}`).toString("base64")}`;
}

describe(
  "SendReceiptTargetTests",
  { skip: URL_ENV ? false : "Set STALWART_SEND_TEST_URL for disposable target probes" },
  () => {
    let admin = "";
    let domainName = "";
    let domain = "";
    let account = "";
    let email = "";
    let owner = "";
    let drafts = "";
    let sent = "";
    let identity = "";
    let ciphertext: JsonRecord = {};

    async function request(authorization: string, using: readonly string[], calls: unknown[]): Promise<JsonRecord> {
      const res = await httpRequest(`${URL_ENV.replace(/\/$/, "")}/jmap/`, {
        method: "POST",
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify({ using, methodCalls: calls }),
        timeoutMs: 10_000,
      });
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
      return asRecord(parseJsonUnknown(res.body.toString("utf8")), "jmap");
    }

    async function method(authorization: string, using: readonly string[], name: string, args: JsonRecord): Promise<JsonRecord> {
      const response = await request(authorization, using, [[name, args, "m"]]);
      const row = asArray(response.methodResponses, "methodResponses").find((entry) => {
        const tuple = asArray(entry, "tuple");
        return tuple[0] === name && tuple[2] === "m";
      });
      if (!row) throw new assert.AssertionError({ message: "Synthetic target method did not return its expected result" });
      return asRecord(asArray(row, "row")[1], "result");
    }

    before(async () => {
      const parsed = new URL(URL_ENV);
      if (
        parsed.protocol !== "http:" ||
        !["127.0.0.1", "[::1]", "::1"].includes(parsed.hostname) ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        !["", "/"].includes(parsed.pathname)
      ) {
        throw new Error("Receipt probes require a direct numeric loopback test URL");
      }
      if (!PASSWORD.startsWith("solace-test-")) {
        throw new Error("Receipt probes require a synthetic test credential");
      }
      admin = basic("admin", PASSWORD);
      domainName = `send-probe-${randomUUID().replaceAll("-", "").slice(0, 12)}.test`;
      const created = await method(admin, REGISTRY, "x:Domain/set", { create: { d: { name: domainName, enable: true } } });
      domain = asString(asRecord(asRecord(created.created, "created").d, "d").id, "domain.id");
    });

    after(async () => {
      if (!domain) return;
      let destroyed = await method(admin, REGISTRY, "x:Domain/set", { destroy: [domain] });
      const destroyedList = Array.isArray(destroyed.destroyed) ? destroyed.destroyed : [];
      if (!destroyedList.includes(domain)) {
        const notDestroyed = destroyed.notDestroyed ? asRecord(destroyed.notDestroyed, "notDestroyed") : {};
        const entry = notDestroyed[domain] ? asRecord(notDestroyed[domain], "domain") : {};
        const linked = Array.isArray(entry.linkedObjects) ? entry.linkedObjects : [];
        if (linked.length === 0 || linked.length > 100 || linked.some((item) => asRecord(item, "item").object !== "DkimSignature")) {
          throw new assert.AssertionError({ message: "Synthetic receipt domain has unexpected linked objects" });
        }
        const ids = linked.map((item) => asString(asRecord(item, "item").id, "item.id"));
        const removed = await method(admin, REGISTRY, "x:DkimSignature/set", { destroy: ids });
        const removedIds = Array.isArray(removed.destroyed) ? removed.destroyed : [];
        assert.deepEqual([...removedIds].sort(), [...ids].sort(), "Synthetic DKIM cleanup was not confirmed");
        destroyed = await method(admin, REGISTRY, "x:Domain/set", { destroy: [domain] });
      }
      assert.ok(Array.isArray(destroyed.destroyed) && destroyed.destroyed.includes(domain), "Synthetic receipt domain cleanup was not confirmed");
    });

    beforeEach(async () => {
      const name = `owner-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const secret = `solace-test-${randomUUID().replaceAll("-", "")}`;
      const created = await method(admin, REGISTRY, "x:Account/set", {
        create: {
          a: {
            "@type": "User",
            name,
            domainId: domain,
            roles: { "@type": "User" },
            encryptionAtRest: { "@type": "Disabled" },
            credentials: { "0": { "@type": "Password", secret } },
          },
        },
      });
      account = asString(asRecord(asRecord(created.created, "created").a, "a").id, "account.id");
      email = `${name}@${domainName}`;
      owner = basic(email, secret);
      const boxes = asArray((await method(owner, MAIL, "Mailbox/get", { accountId: account })).list, "mailboxes");
      const draftsBox = boxes.find((b) => asRecord(b, "box").role === "drafts");
      const sentBox = boxes.find((b) => asRecord(b, "box").role === "sent");
      assert.ok(draftsBox && sentBox);
      drafts = asString(asRecord(draftsBox, "drafts").id, "drafts.id");
      sent = asString(asRecord(sentBox, "sent").id, "sent.id");
      const identities = asArray((await method(owner, MAIL, "Identity/get", { accountId: account })).list, "identities");
      identity = asString(asRecord(identities[0], "identity").id, "identity.id");
      const fixture = readFileSync(join(ROOT, "packages/calendar-core/test-fixtures/stalwart-1.1.0-mail/ecc-structured.eml"), "utf8");
      const armor = /-----BEGIN PGP MESSAGE-----[\s\S]*?-----END PGP MESSAGE-----/.exec(fixture);
      assert.ok(armor, "Synthetic encrypted corpus fixture is missing its message");
      const payload = Buffer.from(armor[0].replaceAll("\\r\\n", "\r\n"), "utf8");
      const uploaded = await httpRequest(`${URL_ENV.replace(/\/$/, "")}/jmap/upload/${account}/`, {
        method: "POST",
        headers: { Authorization: owner, "Content-Type": "application/octet-stream" },
        body: payload,
        timeoutMs: 10_000,
      });
      assert.ok(uploaded.status >= 200 && uploaded.status < 300);
      ciphertext = asRecord(parseJsonUnknown(uploaded.body.toString("utf8")), "ciphertext");
    });

    afterEach(async () => {
      if (!account) return;
      const destroyed = await method(admin, REGISTRY, "x:Account/set", { destroy: [account] });
      assert.ok(Array.isArray(destroyed.destroyed) && destroyed.destroyed.includes(account), "Synthetic account cleanup was not confirmed");
      account = "";
    });

    function buildCalls(nonce?: string, identityOverride?: string): Array<[string, JsonRecord, string]> {
      const messageId = `${randomUUID().replaceAll("-", "")}@${domainName}`;
      const headers = {
        from: [{ email }],
        to: [{ email: "synthetic@external.test" }],
        subject: "Synthetic receipt fixture",
        messageId: [messageId],
      };
      const create = {
        draft1: {
          ...headers,
          mailboxIds: { [drafts]: true },
          keywords: { $draft: true },
          textBody: [{ partId: "text", type: "text/plain" }],
          bodyValues: { text: { value: "Synthetic receipt probe" } },
        },
        sent1: {
          ...headers,
          mailboxIds: { [sent]: true },
          keywords: { $seen: true },
          bodyStructure: {
            type: "multipart/encrypted",
            subParts: [
              { type: "application/pgp-encrypted", partId: "version" },
              { type: "application/octet-stream", blobId: ciphertext.blobId, size: ciphertext.size },
            ],
          },
          bodyValues: { version: { value: "Version: 1\r\n" } },
        },
      };
      const sender: JsonRecord = { email };
      if (nonce) sender.parameters = { ENVID: nonce };
      return [
        ["Email/set", { accountId: account, create }, "c1"],
        [
          "EmailSubmission/set",
          {
            accountId: account,
            create: {
              s1: {
                emailId: "#draft1",
                identityId: identityOverride ?? identity,
                envelope: { mailFrom: sender, rcptTo: [{ email: "synthetic@external.test" }] },
              },
            },
            onSuccessDestroyEmail: ["#s1"],
          },
          "c2",
        ],
      ];
    }

    async function batch(calls: unknown[]): Promise<[JsonRecord, JsonRecord]> {
      const responses = asArray((await request(owner, MAIL, calls)).methodResponses, "methodResponses");
      const emailRow = responses.find((row) => asArray(row, "r")[0] === "Email/set" && asArray(row, "r")[2] === "c1");
      const subRow = responses.find((row) => asArray(row, "r")[0] === "EmailSubmission/set" && asArray(row, "r")[2] === "c2");
      assert.ok(emailRow && subRow);
      return [asRecord(asArray(emailRow, "e")[1], "email"), asRecord(asArray(subRow, "s")[1], "sub")];
    }

    function timeWindow(startedMs: number): JsonRecord {
      return {
        after: new Date(startedMs - 48 * 3600_000).toISOString(),
        before: new Date(startedMs + 48 * 3600_000).toISOString(),
      };
    }

    it("exact nonce survives deleted original and preserves submission envelope", async () => {
      const [baselineEmail, baseline] = await batch(buildCalls());
      assert.ok(baseline.created && "s1" in asRecord(baseline.created, "created"));
      const nonce = randomUUID().replaceAll("-", "");
      const started = Date.now();
      const [emailRes, queued] = await batch(buildCalls(nonce));
      const receiptId = asString(asRecord(asRecord(queued.created, "created").s1, "s1").id, "receiptId");
      const original = asString(asRecord(asRecord(emailRes.created, "created").draft1, "draft1").id, "original");
      const stored = asString(asRecord(asRecord(emailRes.created, "created").sent1, "sent1").id, "stored");
      const emails = await method(owner, MAIL, "Email/get", {
        accountId: account,
        ids: [original, stored],
        properties: ["id", "mailboxIds", "bodyStructure"],
      });
      assert.ok(Array.isArray(emails.notFound) && emails.notFound.includes(original));
      const copy = asArray(emails.list, "list").find((item) => asRecord(item, "item").id === stored);
      assert.ok(copy);
      const copyObj = asRecord(copy, "copy");
      assert.equal(asRecord(copyObj.mailboxIds, "mailboxIds")[sent], true);
      assert.equal(asRecord(copyObj.bodyStructure, "bodyStructure").type, "multipart/encrypted");
      for (const skewHours of [-36, 0, 36]) {
        const ids = asArray(
          (
            await method(owner, MAIL, "EmailSubmission/query", {
              accountId: account,
              filter: timeWindow(started + skewHours * 3600_000),
              limit: 100,
              position: 0,
              calculateTotal: true,
            })
          ).ids,
          "ids",
        );
        assert.ok(ids.includes(receiptId));
      }
      const baselineSubId = asString(asRecord(asRecord(baseline.created, "created").s1, "s1").id, "baselineSubId");
      const read = asArray(
        (
          await method(owner, MAIL, "EmailSubmission/get", {
            accountId: account,
            ids: [baselineSubId, receiptId],
            properties: ["id", "emailId", "undoStatus", "envelope"],
          })
        ).list,
        "list",
      ).map((item) => asRecord(item, "sub"));
      const receipt = read.find((item) => item.id === receiptId);
      const old = read.find((item) => item.id !== receiptId);
      assert.ok(receipt && old);
      assert.equal(receipt.emailId, original);
      const env = asRecord(receipt.envelope, "envelope");
      const oldEnv = asRecord(old.envelope, "oldEnvelope");
      assert.equal(asRecord(asRecord(env.mailFrom, "mailFrom").parameters, "params").ENVID, nonce);
      assert.equal(asRecord(env.mailFrom, "mailFrom").email, asRecord(oldEnv.mailFrom, "oldMailFrom").email);
      assert.deepEqual(env.rcptTo, oldEnv.rcptTo);
      assert.ok(receipt.undoStatus === "pending" || receipt.undoStatus === "final");
      const baselineSentId = asString(asRecord(asRecord(baselineEmail.created, "created").sent1, "sent1").id, "baselineSentId");
      const foundBaseline = asArray(
        (await method(owner, MAIL, "Email/get", { accountId: account, ids: [baselineSentId], properties: ["id"] })).list,
        "list",
      ).map((item) => asRecord(item, "item").id);
      assert.ok(foundBaseline.includes(baselineSentId));
    });

    it("sent copy alone does not prove acceptance after a refused batch", async () => {
      const nonce = randomUUID().replaceAll("-", "");
      const started = Date.now();
      const [emailRes, refused] = await batch(buildCalls(nonce, "c"));
      assert.ok(!refused.created || !("s1" in asRecord(refused.created, "created")));
      assert.ok(refused.notCreated && "s1" in asRecord(refused.notCreated, "notCreated"));
      const stored = asString(asRecord(asRecord(emailRes.created, "created").sent1, "sent1").id, "stored");
      const list = asArray(
        (await method(owner, MAIL, "Email/get", { accountId: account, ids: [stored], properties: ["id"] })).list,
        "list",
      );
      assert.equal(list.length, 1);
      const ids = asArray(
        (
          await method(owner, MAIL, "EmailSubmission/query", {
            accountId: account,
            filter: timeWindow(started),
            limit: 100,
            position: 0,
            calculateTotal: true,
          })
        ).ids,
        "ids",
      );
      assert.deepEqual(ids, []);
    });

    it("destroy then late submit is diagnostic and never a retry fence", async () => {
      for (const inspectMissing of [false, true]) {
        const nonce = randomUUID().replaceAll("-", "");
        const calls = buildCalls(nonce);
        const created = asRecord(asArray(asArray((await request(owner, MAIL, calls.slice(0, 1))).methodResponses, "res")[0], "row")[1], "created");
        const original = asString(asRecord(asRecord(created.created, "created").draft1, "draft1").id, "original");
        const destroyed = await method(owner, MAIL, "Email/set", { accountId: account, destroy: [original] });
        assert.ok(Array.isArray(destroyed.destroyed) && destroyed.destroyed.includes(original));
        if (inspectMissing) {
          const missing = await method(owner, MAIL, "Email/get", { accountId: account, ids: [original], properties: ["id"] });
          assert.ok(Array.isArray(missing.notFound) && missing.notFound.includes(original));
        }
        const subCreate = asRecord(asRecord(calls[1][1].create, "create").s1, "s1");
        subCreate.emailId = original;
        const late = asRecord(asArray(asArray((await request(owner, MAIL, calls.slice(1))).methodResponses, "res")[0], "row")[1], "late");
        const createdMap = late.created ? asRecord(late.created, "created") : {};
        const s1 = createdMap.s1 ? asRecord(createdMap.s1, "s1") : null;
        const receiptId = s1 && typeof s1.id === "string" ? s1.id : null;
        if (receiptId) {
          const receipt = asRecord(
            asArray(
              (
                await method(owner, MAIL, "EmailSubmission/get", {
                  accountId: account,
                  ids: [receiptId],
                  properties: ["id", "emailId", "envelope"],
                })
              ).list,
              "list",
            )[0],
            "receipt",
          );
          assert.equal(receipt.emailId, original);
          assert.equal(asRecord(asRecord(asRecord(receipt.envelope, "env").mailFrom, "mailFrom").parameters, "params").ENVID, nonce);
        } else {
          assert.ok(late.notCreated && "s1" in asRecord(late.notCreated, "notCreated"));
        }
        console.log(
          "Late-submit diagnostic:",
          inspectMissing ? "with missing read" : "without missing read",
          receiptId ? "accepted" : "refused",
        );
      }
    });
  },
);
