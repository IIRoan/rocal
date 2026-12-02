/** Opt-in contract probes against an isolated, synthetic Stalwart 1.1.1 server. */
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { asArray, asRecord, asString, httpRequest, parseJsonUnknown, type JsonRecord } from "./probe-subject-search.mts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const URL_ENV = process.env.STALWART_UPGRADE_TEST_URL ?? "";
const PASSWORD = process.env.STALWART_UPGRADE_TEST_PASSWORD ?? "";
const REGISTRY = ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"];

function basic(name: string, password: string): string {
  return `Basic ${Buffer.from(`${name}:${password}`).toString("base64")}`;
}

describe("TargetContractTests", { skip: URL_ENV ? false : "Set STALWART_UPGRADE_TEST_URL for isolated target probes" }, () => {
  let admin = "";
  let prefix = "";
  let domain = "";
  const accounts: string[] = [];
  const roles: string[] = [];

  async function request(path: string, body?: JsonRecord, authorization?: string): Promise<JsonRecord> {
    const res = await httpRequest(`${URL_ENV.replace(/\/$/, "")}${path}`, {
      method: body !== undefined ? "POST" : "GET",
      headers: { Authorization: authorization ?? admin, "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      timeoutMs: 10_000,
    });
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status} for ${path}`);
    return asRecord(parseJsonUnknown(res.body.toString("utf8")), `response ${path}`);
  }

  async function call(method: string, args: JsonRecord, authorization?: string): Promise<JsonRecord> {
    const envelope = await request("/jmap/", { using: REGISTRY, methodCalls: [[method, args, "c"]] }, authorization);
    const responses = asArray(envelope.methodResponses, "methodResponses");
    const first = responses.length === 1 ? asArray(responses[0], "response") : null;
    if (!first || first[0] !== method || first[2] !== "c") {
      throw new assert.AssertionError({ message: `Unexpected target response for ${method}` });
    }
    return asRecord(first[1], "result");
  }

  async function createAccount(
    suffix: string,
    options: { roles?: JsonRecord; denied?: boolean; authorization?: string; secret?: string } = {},
  ): Promise<[string, string | null, JsonRecord]> {
    const name = `${prefix}-${suffix}`;
    const disabledPermissions: Record<string, boolean> = {};
    if (options.denied !== false) disabledPermissions.emailReceive = true;
    const result = await call(
      "x:Account/set",
      {
        create: {
          u: {
            "@type": "User",
            name,
            domainId: domain,
            roles: options.roles ?? { "@type": "User" },
            permissions: { "@type": "Merge", enabledPermissions: {}, disabledPermissions },
            credentials: { "0": { "@type": "Password", secret: options.secret ?? "solace-test-owner-110" } },
            encryptionAtRest: { "@type": "Disabled" },
          },
        },
      },
      options.authorization,
    );
    const createdMap = result.created ? asRecord(result.created, "created") : {};
    const entry = createdMap.u ? asRecord(createdMap.u, "created.u") : null;
    const id = entry && typeof entry.id === "string" ? entry.id : null;
    if (id) accounts.push(id);
    return [name, id, result];
  }

  before(async () => {
    const parsed = new URL(URL_ENV);
    if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]", "::1"].includes(parsed.hostname)) {
      throw new Error("Target probes require a loopback test server");
    }
    if (!PASSWORD.startsWith("solace-test-")) {
      throw new Error("Target probes require a synthetic test credential");
    }
    admin = basic("admin", PASSWORD);
    prefix = `probe-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const domRes = await call("x:Domain/set", { create: { d: { name: `${prefix}.test`, enable: true } } });
    domain = asString(asRecord(asRecord(domRes.created, "created").d, "created.d").id, "domain.id");
    await call("x:Encryption/set", {
      update: {
        singleton: {
          atRestEnable: true,
          gatewayEnable: false,
          harvestKeys: { match: {}, else: "false" },
        },
      },
    });
    const roleIds = asArray((await call("x:Role/query", {})).ids, "role ids");
    const descriptions = asArray((await call("x:Role/get", { ids: roleIds })).list, "roles");
    assert.ok(descriptions.some((r) => asRecord(r, "role").description === "User"));
  });

  after(async () => {
    if (accounts.length > 0) await call("x:Account/set", { destroy: accounts });
    if (roles.length > 0) await call("x:Role/set", { destroy: roles });
    if (domain) await call("x:Domain/set", { destroy: [domain] });
  });

  it("same-create receive denial preserves owner bootstrap", async () => {
    const [name, account] = await createAccount("staged");
    assert.ok(account);
    const owner = basic(`${name}@${prefix}.test`, "solace-test-owner-110");
    const session = await request("/jmap/session", undefined, owner);
    assert.ok(account in asRecord(session.accounts, "accounts"));
    const settings = await call("x:AccountSettings/get", { accountId: account, ids: ["singleton"] }, owner);
    const first = asRecord(asArray(settings.list, "list")[0], "settings");
    assert.equal(asRecord(first.encryptionAtRest, "encryptionAtRest")["@type"], "Disabled");
    const current = asRecord(asArray((await call("x:Account/get", { ids: [account] })).list, "list")[0], "account");
    assert.deepEqual(asRecord(current.permissions, "permissions").disabledPermissions, { emailReceive: true });
  });

  it("account text filter finds owner markers without a global inventory", async () => {
    const [, account] = await createAccount("marker");
    assert.ok(account);
    const owner = `synthetic-OwNeR_${randomUUID().replaceAll("-", "")}-mixed`;
    for (const markerPrefix of ["Solace managed mailbox v1:", "Solace activated mailbox v1:"]) {
      const updated = await call("x:Account/set", { update: { [account]: { description: markerPrefix + owner } } });
      assert.ok(updated.updated && account in asRecord(updated.updated, "updated"));
      const found = await call("x:Account/query", { filter: { text: owner }, limit: 1000, calculateTotal: true });
      assert.deepEqual(found.ids, [account]);
      assert.equal(found.total, 1);
    }
  });

  it("same-create accepts bridge secret and password refusal leaves no account", async () => {
    const secret = createHmac("sha256", "synthetic bridge key")
      .update(`${prefix}:bridge:mail-bridge:v1`)
      .digest("base64url");
    const [name, account] = await createAccount("bridge", { secret });
    assert.ok(account);
    const owner = basic(`${name}@${prefix}.test`, secret);
    const session = await request("/jmap/session", undefined, owner);
    assert.ok(account in asRecord(session.accounts, "accounts"));
    const [weakName, refused, result] = await createAccount("weak", { secret: "x" });
    assert.equal(refused, null);
    assert.ok(result.notCreated && "u" in asRecord(result.notCreated, "notCreated"));
    const queried = await call("x:Account/query", { filter: { name: weakName, domainId: domain } });
    assert.deepEqual(queried.ids, []);
  });

  it("owner can register key and enable before receiving", async () => {
    const [name, account] = await createAccount("key");
    assert.ok(account);
    const owner = basic(`${name}@${prefix}.test`, "solace-test-owner-110");
    const key = readFileSync(join(ROOT, "crates/solace-api-tests/fixtures/pgp/test1.asc"), "utf8");
    const registered = await call(
      "x:PublicKey/set",
      { accountId: account, create: { k: { key, description: "Synthetic upgrade fixture" } } },
      owner,
    );
    const keyId = asString(asRecord(asRecord(registered.created, "created").k, "k").id, "keyId");
    const policy = {
      "@type": "Enabled",
      publicKey: keyId,
      headerProtection: "none",
      encryptOnAppend: false,
      allowSpamTraining: false,
    };
    const updated = await call(
      "x:AccountSettings/set",
      { accountId: account, update: { singleton: { encryptionAtRest: policy } } },
      owner,
    );
    assert.ok(updated.updated && "singleton" in asRecord(updated.updated, "updated"));
    const current = asRecord(asArray((await call("x:Account/get", { ids: [account] })).list, "list")[0], "account");
    assert.deepEqual(current.encryptionAtRest, policy);
    const activated = await call("x:Account/set", {
      update: { [account]: { "permissions/disabledPermissions/emailReceive": null } },
    });
    assert.ok(activated.updated && account in asRecord(activated.updated, "updated"));
  });

  it("public key addresses are not client writable", async () => {
    const [name, account] = await createAccount("readonly");
    assert.ok(account);
    const owner = basic(`${name}@${prefix}.test`, "solace-test-owner-110");
    const key = readFileSync(join(ROOT, "crates/solace-api-tests/fixtures/pgp/test1.asc"), "utf8");
    const result = await call(
      "x:PublicKey/set",
      {
        accountId: account,
        create: {
          k: { key, description: "Synthetic read-only fixture", emailAddresses: { "synthetic@example.test": true } },
        },
      },
      owner,
    );
    assert.ok(result.notCreated && "k" in asRecord(result.notCreated, "notCreated"));
  });

  it("bare provisioner cannot create user role accounts", async () => {
    const plan = asRecord(parseJsonUnknown(readFileSync(join(ROOT, "apps/stalwart/stalwart/plan/16-provisioner-role.ndjson"), "utf8")), "plan");
    const definition = { ...asRecord(asRecord(plan.value, "value")["solace-provisioner"], "role"), description: `${prefix} bare provisioner` };
    const roleRes = await call("x:Role/set", { create: { r: definition } });
    const role = asString(asRecord(asRecord(roleRes.created, "created").r, "r").id, "role.id");
    roles.push(role);
    const [name, account] = await createAccount("bare", { roles: { "@type": "Custom", roleIds: { [role]: true } } });
    assert.ok(account);
    const caller = basic(`${name}@${prefix}.test`, "solace-test-owner-110");
    const [, created, refusal] = await createAccount("refused", { authorization: caller });
    assert.equal(created, null);
    assert.ok(refusal.notCreated && "u" in asRecord(refusal.notCreated, "notCreated"));
  });

  it("default policy is explicitly disabled for gateway and harvesting", async () => {
    const policy = asRecord(asArray((await call("x:Encryption/get", { ids: ["singleton"] })).list, "list")[0], "policy");
    assert.equal(policy.atRestEnable, true);
    assert.equal(policy.gatewayEnable, false);
    assert.deepEqual(policy.harvestKeys, { match: {}, else: "false" });
  });
});
