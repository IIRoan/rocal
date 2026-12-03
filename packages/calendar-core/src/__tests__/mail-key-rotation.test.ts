import {
  assertMailVaultGeneration,
  canOpenMailVaultSecret,
  isPostQuantumMailKey,
  hasPostQuantumMailSignatures,
  mailKeyRotationStep,
  resumeMailKeyRotation,
  rotateMailVaultKey,
  supportsPostQuantumMailKeys,
  updateMailVault,
  type MailKeyRotationRequest,
  type OpenedMailVault,
  type RotatableMailVault,
  type SealedMailVault,
} from "../mail-key-rotation";

type Vault = RotatableMailVault & { labels: string[] };

it("recognizes v6 hybrid signatures while preserving the previous confidentiality profile", () => {
  const signed = {
    keyPacket: { version: 6, algorithm: 30 },
    subkeys: [{ keyPacket: { algorithm: 35 } }],
  };
  const previous = {
    keyPacket: { version: 4, algorithm: 27 },
    subkeys: [{ keyPacket: { algorithm: 35 } }],
  };
  expect(isPostQuantumMailKey(signed)).toBe(true);
  expect(hasPostQuantumMailSignatures(signed)).toBe(true);
  expect(isPostQuantumMailKey(previous)).toBe(true);
  expect(hasPostQuantumMailSignatures(previous)).toBe(false);
  expect(
    isPostQuantumMailKey({
      ...signed,
      keyPacket: { version: 4, algorithm: 30 },
    }),
  ).toBe(false);
  expect(
    isPostQuantumMailKey({
      ...signed,
      subkeys: [...signed.subkeys, { keyPacket: { algorithm: 25 } }],
    }),
  ).toBe(false);
});

it("upgrades an already encrypted mailbox to the current signing profile", () => {
  const vault = { ...opened().vault, vaultVersion: 2 };
  expect(
    mailKeyRotationStep({ vault, accountKeyVersion: 2, canGenerate: true }),
  ).toBe("rotate");
  expect(
    mailKeyRotationStep({
      vault,
      accountKeyVersion: 2,
      canGenerate: false,
    }),
  ).toBeNull();
});

it("replaces a pending older profile instead of resuming an unsupported writer", () => {
  expect(
    mailKeyRotationStep({
      vault: { ...opened().vault, vaultVersion: 2 },
      directoryFingerprint: "OLDER",
      accountKeyVersion: 2,
      canGenerate: true,
    }),
  ).toBe("rotate");
});

it("refuses a stored vault relabeled as another signing generation", () => {
  expect(() => assertMailVaultGeneration(2, { vaultVersion: 3 })).toThrow();
  expect(() => assertMailVaultGeneration(3, { vaultVersion: 2 })).toThrow();
  expect(() => assertMailVaultGeneration(3, { vaultVersion: 3 })).not.toThrow();
});

function opened(): OpenedMailVault<Vault> {
  return {
    vault: {
      publicKeyArmored: "legacy-public-key",
      publicKeyFingerprint: "LEGACY",
      encryptedPrivateKeyArmored: "legacy-private-key",
      vaultVersion: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      labels: ["existing-label"],
    },
    passphrase: "old-test-secret",
    stored: {
      vaultVersion: 1,
      encryptedVaultB64: "old-vault-ciphertext",
      kdf: "argon2id",
      kdfParams: {
        saltB64: "test-salt",
        memoryKiB: 65536,
        iterations: 3,
        parallelism: 4,
      },
      wrappedSecret: "old-secret-seal",
      wrapAlgorithm: "e2ee-account-key-v1",
    },
  };
}

function rotation() {
  const base = opened();
  const submit = jest.fn(async (_request: MailKeyRotationRequest) => undefined);
  const seal = jest.fn(
    async (_vault: Vault, _secret: string): Promise<SealedMailVault> => ({
      encryptedVaultB64: "new-vault-ciphertext",
      kdf: base.stored.kdf,
      kdfParams: base.stored.kdfParams,
    }),
  );
  const rekey = jest.fn(async () => ({
    publicKeyArmored: "pq-public-key",
    privateKeyArmored: "pq-private-key",
    fingerprint: "POSTQUANTUM",
    previousKeys: [
      {
        publicKeyFingerprint: "LEGACY",
        privateKeyArmored: "reprotected-legacy-key",
      },
    ],
  }));
  return {
    opened: base,
    isCurrent: () => true,
    generateSecret: () => "fresh-test-secret",
    sealSecret: jest.fn(async () => "new-root-secret-seal"),
    rekey,
    seal,
    submit,
  };
}

it("waits for the fresh account root and a crypto engine that supports the standard algorithm", () => {
  const vault = opened().vault;
  expect(
    mailKeyRotationStep({ vault, accountKeyVersion: 1, canGenerate: true }),
  ).toBeNull();
  expect(
    mailKeyRotationStep({ vault, accountKeyVersion: 2, canGenerate: false }),
  ).toBeNull();
  expect(
    mailKeyRotationStep({ vault, accountKeyVersion: 2, canGenerate: true }),
  ).toBe("rotate");
  expect(
    supportsPostQuantumMailKeys({ enums: { publicKey: { x25519: 25 } } }),
  ).toBe(false);
  expect(
    supportsPostQuantumMailKeys({
      enums: { publicKey: { standardHybrid: 35 } },
    }),
  ).toBe(true);
});

it("keeps a pending key and resumes activation instead of generating another key", async () => {
  const input = rotation();
  const pending = await rotateMailVaultKey(input);
  expect(
    mailKeyRotationStep({
      vault: pending.vault,
      directoryFingerprint: "LEGACY",
      accountKeyVersion: 2,
      canGenerate: false,
    }),
  ).toBe("resume");
  expect(
    mailKeyRotationStep({
      vault: pending.vault,
      directoryFingerprint: "postquantum",
      accountKeyVersion: 2,
      canGenerate: true,
    }),
  ).toBeNull();
  await resumeMailKeyRotation({
    opened: pending,
    isCurrent: () => true,
    submit: input.submit,
  });
  expect(input.rekey).toHaveBeenCalledTimes(1);
  expect(input.submit).toHaveBeenLastCalledWith(
    expect.objectContaining({
      fingerprint: "POSTQUANTUM",
      expectedEncryptedVaultB64: "new-vault-ciphertext",
    }),
  );
});

it("refuses activation of a pending superseded profile", async () => {
  const pending = opened();
  pending.vault.vaultVersion = 2;
  pending.stored.vaultVersion = 2;
  const submit = jest.fn();
  await expect(
    resumeMailKeyRotation({ opened: pending, isCurrent: () => true, submit }),
  ).rejects.toThrow("Upgrade the mail vault");
  expect(submit).not.toHaveBeenCalled();
});

it("seals the current and retired keys with a fresh secret before requesting activation", async () => {
  const input = rotation();
  const migrated = await rotateMailVaultKey(input);
  expect(input.rekey).toHaveBeenCalledWith(
    expect.objectContaining({
      passphrase: "old-test-secret",
      newPassphrase: "fresh-test-secret",
    }),
  );
  expect(input.seal).toHaveBeenCalledWith(
    expect.objectContaining({
      vaultVersion: 3,
      labels: ["existing-label"],
      previousKeys: [
        {
          publicKeyFingerprint: "LEGACY",
          privateKeyArmored: "reprotected-legacy-key",
        },
      ],
    }),
    "fresh-test-secret",
  );
  expect(input.submit).toHaveBeenCalledWith(
    expect.objectContaining({
      vaultVersion: 3,
      encryptedVaultB64: "new-vault-ciphertext",
      wrappedSecret: "new-root-secret-seal",
      wrapAlgorithm: "e2ee-account-key-v2",
      expectedEncryptedVaultB64: "old-vault-ciphertext",
    }),
  );
  expect(input.seal.mock.invocationCallOrder[0]).toBeLessThan(
    input.submit.mock.invocationCallOrder[0] ?? 0,
  );
  expect(migrated.passphrase).toBe("fresh-test-secret");
});

it("never submits a vault whose secret could not be sealed", async () => {
  const input = rotation();
  await expect(
    rotateMailVaultKey({ ...input, sealSecret: async () => null }),
  ).rejects.toThrow("not unlocked");
  expect(input.rekey).not.toHaveBeenCalled();
  expect(input.submit).not.toHaveBeenCalled();
});

it("does not activate a key after the user changes accounts during key generation", async () => {
  const input = rotation();
  let current = true;
  const rekey = async () => {
    current = false;
    return input.rekey();
  };
  await expect(
    rotateMailVaultKey({ ...input, rekey, isCurrent: () => current }),
  ).rejects.toThrow("session changed");
  expect(input.seal).not.toHaveBeenCalled();
  expect(input.submit).not.toHaveBeenCalled();
});

it("refetches on a label-save conflict and preserves a key rotated by another device", async () => {
  const stale = opened();
  const current = await rotateMailVaultKey(rotation());
  const conflict = new Error("vault changed");
  const write = jest
    .fn(
      async (
        _request: SealedMailVault & {
          vaultVersion: number;
          expectedEncryptedVaultB64: string;
        },
      ) => undefined,
    )
    .mockRejectedValueOnce(conflict);
  const reopen = jest.fn(async () => current);
  const updated = await updateMailVault({
    opened: stale,
    update: (vault) => ({ ...vault, labels: [...vault.labels, "new-label"] }),
    seal: rotation().seal,
    write,
    reopen,
    isConflict: (error) => error === conflict,
    isCurrent: () => true,
  });
  expect(reopen).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenLastCalledWith(
    expect.objectContaining({
      vaultVersion: 3,
      expectedEncryptedVaultB64: "new-vault-ciphertext",
    }),
  );
  expect(updated.vault.publicKeyFingerprint).toBe("POSTQUANTUM");
  expect(updated.vault.previousKeys).toEqual(current.vault.previousKeys);
  expect(updated.vault.labels).toEqual(["existing-label", "new-label"]);
});

it("stops a label save after sign-out without replacing the stored vault", async () => {
  const input = rotation();
  const write = jest.fn(async () => undefined);
  let current = true;
  await expect(
    updateMailVault({
      opened: input.opened,
      update: (vault) => ({ ...vault, labels: ["changed"] }),
      seal: async (vault, secret) => {
        current = false;
        return input.seal(vault, secret);
      },
      write,
      reopen: async () => input.opened,
      isConflict: () => false,
      isCurrent: () => current,
    }),
  ).rejects.toThrow("session changed");
  expect(write).not.toHaveBeenCalled();
});

it("bounds repeated label conflicts and immediately surfaces other failures", async () => {
  const input = rotation();
  const failure = new Error("storage unavailable");
  for (const conflict of [false, true]) {
    const write = jest.fn(async () => {
      throw failure;
    });
    await expect(
      updateMailVault({
        opened: input.opened,
        update: (vault) => ({ ...vault, labels: ["changed"] }),
        seal: input.seal,
        write,
        reopen: async () => input.opened,
        isConflict: () => conflict,
        isCurrent: () => true,
      }),
    ).rejects.toBe(failure);
    expect(write).toHaveBeenCalledTimes(conflict ? 3 : 1);
  }
});

it("rejects late save and activation results after the account changes", async () => {
  const input = rotation();
  const pending = await rotateMailVaultKey(input);
  let current = true;
  await expect(
    resumeMailKeyRotation({
      opened: pending,
      isCurrent: () => current,
      submit: async () => {
        current = false;
      },
    }),
  ).rejects.toThrow("session changed");
  current = true;
  await expect(
    updateMailVault({
      opened: pending,
      update: (vault) => ({ ...vault, labels: ["changed"] }),
      seal: input.seal,
      write: async () => {
        current = false;
      },
      reopen: async () => pending,
      isConflict: () => false,
      isCurrent: () => current,
    }),
  ).rejects.toThrow("session changed");
});

function keyShape(version: number, primary: number, subkeys: number[]) {
  return {
    keyPacket: { version, algorithm: primary },
    subkeys: subkeys.map((algorithm) => ({ keyPacket: { algorithm } })),
  };
}

test("accepts only the generated v4 Ed25519 key with one ML-KEM-768+X25519 subkey", () => {
  expect(isPostQuantumMailKey(keyShape(4, 27, [35]))).toBe(true);
  expect(isPostQuantumMailKey(keyShape(4, 27, [35, 25]))).toBe(false);
  expect(isPostQuantumMailKey(keyShape(4, 27, [35, 35]))).toBe(false);
  expect(isPostQuantumMailKey(keyShape(4, 27, []))).toBe(false);
  expect(isPostQuantumMailKey(keyShape(4, 22, [35]))).toBe(false);
  expect(isPostQuantumMailKey(keyShape(4, 1, [35]))).toBe(false);
  expect(isPostQuantumMailKey(keyShape(6, 27, [35]))).toBe(false);
  expect(isPostQuantumMailKey(keyShape(4, 35, []))).toBe(false);
});

test("opens a version 2 vault secret only under the current version 2 account key", () => {
  expect(
    canOpenMailVaultSecret({
      vaultVersion: 2,
      wrapperVersion: 2,
      accountKeyVersion: 2,
    }),
  ).toBe(true);
  expect(
    canOpenMailVaultSecret({
      vaultVersion: 2,
      wrapperVersion: 1,
      accountKeyVersion: 2,
    }),
  ).toBe(false);
  expect(
    canOpenMailVaultSecret({
      vaultVersion: 2,
      wrapperVersion: 2,
      accountKeyVersion: 1,
    }),
  ).toBe(false);
  expect(
    canOpenMailVaultSecret({
      vaultVersion: 1,
      wrapperVersion: 1,
      accountKeyVersion: 2,
    }),
  ).toBe(true);
});

test("refuses a vault whose stored record claims another generation", () => {
  expect(() => assertMailVaultGeneration(2, { vaultVersion: 2 })).not.toThrow();
  expect(() => assertMailVaultGeneration(1, { vaultVersion: 1 })).not.toThrow();
  expect(() => assertMailVaultGeneration(1, { vaultVersion: 2 })).toThrow(
    "does not match",
  );
  expect(() => assertMailVaultGeneration(2, { vaultVersion: 1 })).toThrow(
    "does not match",
  );
});
