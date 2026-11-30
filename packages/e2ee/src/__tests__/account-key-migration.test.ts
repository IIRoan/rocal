import { webcrypto } from "node:crypto";
import { createE2eeModule } from "../e2ee-module";
import type { CryptoProvider } from "../crypto-provider";
import { getAccountKeyVersion } from "../account-key-ring";
import { accountKeyRingCovers } from "../device-key";
import { stubArgon2id } from "./envelope-fixtures";

// Node's WebCrypto implements the shared provider with narrower platform types.
const crypto = webcrypto as unknown as CryptoProvider;
const e2ee = createE2eeModule(crypto, { argon2id: stubArgon2id });

it("refuses a current-format payload sealed to a retired root", async () => {
  const retired = await e2ee.generateAccountKey();
  const current = await e2ee.migrateAccountKey(retired);
  const old = await e2ee.encryptJsonPayload(retired, "legacy", "secret");
  await expect(e2ee.decryptJsonPayload(current, old, "secret")).resolves.toBe(
    "legacy",
  );
  await expect(
    e2ee.decryptJsonPayload(current, { ...old, version: 2 }, "secret"),
  ).rejects.toThrow();
  await expect(
    e2ee.decryptJsonPayload(retired, { ...old, version: 2 }, "secret"),
  ).rejects.toThrow();
});

it("proves key continuity for the whole local history before it can be replaced", async () => {
  const local = await e2ee.generateAccountKey();
  const current = await e2ee.migrateAccountKey(local);
  expect(await accountKeyRingCovers(e2ee, local, current)).toBe(true);
  expect(await accountKeyRingCovers(e2ee, current, current)).toBe(true);
  const divergent = await e2ee.migrateAccountKey(
    await e2ee.generateAccountKey(),
  );
  expect(await accountKeyRingCovers(e2ee, local, divergent)).toBe(false);
  expect(await accountKeyRingCovers(e2ee, current, divergent)).toBe(false);
});

it("keeps legacy data readable while the retired account key cannot open new content", async () => {
  const old = await e2ee.generateAccountKey();
  const before = await e2ee.encryptJsonPayload(old, { title: "old" }, "event");
  const current = await e2ee.migrateAccountKey(old);
  const after = await e2ee.encryptJsonPayload(
    current,
    { title: "new" },
    "event",
  );
  expect(current).not.toBe(old);
  expect(await e2ee.migrateAccountKey(current)).toBe(current);
  expect(getAccountKeyVersion(current)).toBe(2);
  expect(await e2ee.decryptJsonPayload(current, before, "event")).toEqual({
    title: "old",
  });
  await expect(e2ee.decryptJsonPayload(old, after, "event")).rejects.toThrow();
  await expect(
    e2ee.decryptJsonPayload(current, before, "other"),
  ).rejects.toThrow();
});

it("restores the current and retired keys through a password envelope on another module", async () => {
  const old = await e2ee.generateAccountKey();
  const current = await e2ee.migrateAccountKey(old);
  const search = await e2ee.generateBlindIndexKey();
  const envelope = await e2ee.createPasswordEnvelope(
    current,
    search,
    "test password",
  );
  expect(envelope.keyVersion).toBe(2);
  const other = createE2eeModule(crypto, { argon2id: stubArgon2id });
  const restored = await other.unwrapPasswordEnvelope(
    "test password",
    envelope,
  );
  expect(getAccountKeyVersion(restored.accountKey)).toBe(2);
  for (const key of [old, current]) {
    const payload = await e2ee.encryptJsonPayload(key, "readable", "content");
    expect(
      await other.decryptJsonPayload(restored.accountKey, payload, "content"),
    ).toBe("readable");
  }
  expect(
    await other.createBlindIndexTokens(
      restored.blindIndexKey,
      "stable import id",
    ),
  ).toEqual(await e2ee.createBlindIndexTokens(search, "stable import id"));
  await expect(
    other.unwrapPasswordEnvelope("wrong", envelope),
  ).rejects.toThrow();
});

it("stores only ciphertext for a local symmetric device key and binds the two key purposes", async () => {
  const account = await e2ee.migrateAccountKey(await e2ee.generateAccountKey());
  const search = await e2ee.generateBlindIndexKey();
  const local = await e2ee.generateDeviceWrappingKey();
  expect(local.extractable).toBe(false);
  const wrappedAccount = await e2ee.wrapSymmetricKey(account, local);
  const wrappedSearch = await e2ee.wrapSymmetricKey(search, local);
  const restored = await e2ee.unwrapAccountKey(wrappedAccount, local);
  expect(getAccountKeyVersion(restored)).toBe(2);
  const data = await e2ee.encryptJsonPayload(account, "private");
  expect(await e2ee.decryptJsonPayload(restored, data)).toBe("private");
  await expect(e2ee.unwrapAccountKey(wrappedSearch, local)).rejects.toThrow();
  await expect(
    e2ee.unwrapBlindIndexKey(wrappedAccount, local),
  ).rejects.toThrow();
  const wrong = await e2ee.generateDeviceWrappingKey();
  await expect(e2ee.unwrapAccountKey(wrappedAccount, wrong)).rejects.toThrow();
});

it("still reads RSA device copies and legacy password envelopes", async () => {
  const account = await e2ee.generateAccountKey();
  const search = await e2ee.generateBlindIndexKey();
  const rsa = await e2ee.generateWrappingKeyPair();
  const wrapped = await e2ee.wrapSymmetricKey(account, rsa.publicKey);
  const restored = await e2ee.unwrapAccountKey(wrapped, rsa.privateKey);
  const data = await e2ee.encryptJsonPayload(account, "legacy");
  expect(await e2ee.decryptJsonPayload(restored, data)).toBe("legacy");
  await expect(
    e2ee.wrapSymmetricKey(await e2ee.migrateAccountKey(account), rsa.publicKey),
  ).rejects.toThrow("Version 2 account keys require local AES");
  const envelope = await e2ee.createPasswordEnvelope(
    account,
    search,
    "legacy password",
  );
  const fromPassword = await e2ee.unwrapPasswordEnvelope(
    "legacy password",
    envelope,
  );
  expect(getAccountKeyVersion(fromPassword.accountKey)).toBe(1);
  expect(await e2ee.decryptJsonPayload(fromPassword.accountKey, data)).toBe(
    "legacy",
  );
});
