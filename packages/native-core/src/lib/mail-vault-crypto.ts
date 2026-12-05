import {
  argon2id as nobleArgon2id,
  argon2idAsync as nobleArgon2idAsync,
} from "@noble/hashes/argon2.js";
import * as ExpoCrypto from "expo-crypto";
import { createLogger } from "@workspace/logger";
import { loadQuickCrypto } from "./load-quick-crypto";
import {
  MAIL_PQ_VAULT_VERSION,
  type MailVaultPreviousKey,
} from "@workspace/calendar-core/mail-key-rotation";
import type { MailVaultKdfParams } from "@workspace/calendar-core";
import { mailVaultKdfParamsSchema } from "@workspace/calendar-core/mail-vault-kdf";
import {
  AES_GCM_KEY_BYTES,
  ARGON2ID_DEFAULTS,
  CRYPTO_POLICY,
} from "@workspace/calendar-core/crypto-policy";

const JS_SAFE_ARGON2_MEMORY_KIB = 8192;
const JS_SAFE_ARGON2_ITERATIONS = 1;
const JS_SAFE_ARGON2_PARALLELISM = 1;
const NATIVE_SAFE_ARGON2_MEMORY_KIB = ARGON2ID_DEFAULTS.memoryKiB;
const NATIVE_SAFE_ARGON2_ITERATIONS = ARGON2ID_DEFAULTS.passes;
const NATIVE_SAFE_ARGON2_PARALLELISM = ARGON2ID_DEFAULTS.parallelism;

const log = createLogger("native:vault-crypto");

export type LabelDef = {
  id: string;
  name: string;
  color: string;
};

export type UserKeyVault = {
  userId: string;
  email: string;
  publicKeyArmored: string;
  publicKeyFingerprint: string;
  /** Armored PGP private key, itself protected by the original passphrase. */
  encryptedPrivateKeyArmored: string;
  kdf: string;
  kdfParams: MailVaultKdfParams;
  vaultVersion: number;
  createdAt: string;
  /** User-defined mail labels — synced across web and native via the vault backup. */
  labels?: LabelDef[];
  /** Earlier mail keys, kept so mail sealed to them stays readable. */
  previousKeys?: MailVaultPreviousKey[];
};

/** Version 2 envelopes hold version 2 vaults, which apps that only read version 1 refuse instead of half-loading. */
type VaultEnvelope = {
  version: 1 | 2;
  algorithm: "AES-GCM-256";
  ivB64: string;
  ciphertextB64: string;
};

function isUserKeyVault(value: unknown): value is UserKeyVault {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.userId === "string" &&
    typeof record.email === "string" &&
    typeof record.publicKeyArmored === "string" &&
    typeof record.publicKeyFingerprint === "string" &&
    typeof record.encryptedPrivateKeyArmored === "string" &&
    typeof record.kdfParams === "object" &&
    record.kdfParams !== null &&
    typeof record.vaultVersion === "number" &&
    (record.previousKeys === undefined ||
      (Array.isArray(record.previousKeys) &&
        record.previousKeys.every(isPreviousKey)))
  );
}

function isPreviousKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.publicKeyFingerprint === "string" &&
    typeof record.privateKeyArmored === "string"
  );
}

function parseVaultEnvelope(raw: string): VaultEnvelope {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Invalid mail vault envelope");
  }
  const record = parsed as Record<string, unknown>;
  const version = record.version;
  if (version !== 1 && version !== 2) {
    throw new Error(`Unsupported vault envelope version: ${String(version)}`);
  }
  if (record.algorithm !== "AES-GCM-256") {
    throw new Error(`Unsupported vault algorithm: ${String(record.algorithm)}`);
  }
  const { ivB64, ciphertextB64 } = record;
  if (typeof ivB64 !== "string" || typeof ciphertextB64 !== "string") {
    throw new Error("Invalid mail vault envelope");
  }
  return { version, algorithm: "AES-GCM-256", ivB64, ciphertextB64 };
}

function parseUserKeyVault(raw: string, envelope: VaultEnvelope): UserKeyVault {
  const parsed: unknown = JSON.parse(raw);
  if (
    !isUserKeyVault(parsed) ||
    parsed.vaultVersion >= MAIL_PQ_VAULT_VERSION !== (envelope.version === 2)
  ) {
    throw new Error("Invalid mail vault content");
  }
  return parsed;
}

// Binary helpers (avoid Buffer.from where possible for Hermes compat)

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function encodeUtf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

function toUint8Array(value: Uint8Array | ArrayBuffer): Uint8Array {
  return value instanceof Uint8Array
    ? new Uint8Array(value)
    : new Uint8Array(value);
}

function asArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes as Uint8Array<ArrayBuffer>;
}

function fillRandomBytes(bytes: Uint8Array): Uint8Array {
  const view = asArrayBufferView(bytes);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(view);
    return bytes;
  }
  ExpoCrypto.getRandomValues(view);
  return bytes;
}

export function hasNativeArgon2(): boolean {
  return typeof loadQuickCrypto()?.argon2Sync === "function";
}

export function isArgon2SafeToRunLocally(
  params: MailVaultKdfParams,
  nativeArgon2 = hasNativeArgon2(),
): boolean {
  if (nativeArgon2) {
    return (
      params.memoryKiB <= NATIVE_SAFE_ARGON2_MEMORY_KIB &&
      params.iterations <= NATIVE_SAFE_ARGON2_ITERATIONS &&
      params.parallelism <= NATIVE_SAFE_ARGON2_PARALLELISM
    );
  }

  return (
    params.memoryKiB <= JS_SAFE_ARGON2_MEMORY_KIB &&
    params.iterations <= JS_SAFE_ARGON2_ITERATIONS &&
    params.parallelism <= JS_SAFE_ARGON2_PARALLELISM
  );
}

export function tryNativeArgon2id(
  passwordBytes: Uint8Array,
  saltBytes: Uint8Array,
  kdfParams: MailVaultKdfParams,
): Uint8Array | null {
  const params = mailVaultKdfParamsSchema.parse(kdfParams);
  const argon2Sync = loadQuickCrypto()?.argon2Sync;
  if (typeof argon2Sync !== "function") {
    return null;
  }

  try {
    const derived = argon2Sync("argon2id", {
      message: passwordBytes,
      nonce: saltBytes,
      parallelism: params.parallelism,
      tagLength: AES_GCM_KEY_BYTES,
      memory: params.memoryKiB,
      passes: params.iterations,
    });
    const bytes = toUint8Array(derived);
    return bytes.length === AES_GCM_KEY_BYTES ? bytes : null;
  } catch {
    return null;
  }
}

export function deriveArgon2id(
  passwordBytes: Uint8Array,
  saltBytes: Uint8Array,
  params: MailVaultKdfParams,
): Uint8Array {
  return (
    tryNativeArgon2id(passwordBytes, saltBytes, params) ??
    nobleArgon2id(passwordBytes, saltBytes, {
      m: params.memoryKiB,
      t: params.iterations,
      p: params.parallelism,
      dkLen: AES_GCM_KEY_BYTES,
    })
  );
}

// Key derivation — native Argon2id when linked, noble otherwise

/** Derives a 32-byte AES-GCM key with argon2id, byte-identical to the web vault-crypto module. */
async function deriveVaultKeyBytes(
  passphrase: string,
  kdfParams: MailVaultKdfParams,
): Promise<Uint8Array> {
  const params = mailVaultKdfParamsSchema.parse(kdfParams);
  log.debug(
    "[vault-crypto] deriveVaultKeyBytes: starting argon2id derivation",
    {
      memoryKiB: params.memoryKiB,
      iterations: params.iterations,
      parallelism: params.parallelism,
      saltLength: params.saltB64.length,
      native: hasNativeArgon2(),
    },
  );

  const passwordBytes = encodeUtf8(passphrase);
  const saltBytes = base64ToBytes(params.saltB64);
  // Yield between JavaScript KDF slices so background migration also stays responsive without the native bridge.
  const derived =
    tryNativeArgon2id(passwordBytes, saltBytes, params) ??
    (await nobleArgon2idAsync(passwordBytes, saltBytes, {
      m: params.memoryKiB,
      t: params.iterations,
      p: params.parallelism,
      dkLen: AES_GCM_KEY_BYTES,
    }));

  log.debug(
    "[vault-crypto] deriveVaultKeyBytes: argon2id derivation complete, dkLen=32",
  );
  return derived;
}

function requireSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error(
      "crypto.subtle is unavailable: rebuild the development client so react-native-quick-crypto is linked.",
    );
  }
  return subtle;
}

export async function aesGcmDecrypt(
  keyBytes: Uint8Array,
  ivBytes: Uint8Array,
  ciphertextWithTag: Uint8Array,
): Promise<string> {
  const subtle = requireSubtle();
  const key = await subtle.importKey(
    "raw",
    toArrayBuffer(keyBytes),
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  );
  const plaintext = await subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(ivBytes),
      tagLength: CRYPTO_POLICY.aesGcm.tagBits,
    },
    key,
    toArrayBuffer(ciphertextWithTag),
  );
  return decodeUtf8(new Uint8Array(plaintext));
}

export async function aesGcmEncrypt(
  keyBytes: Uint8Array,
  ivBytes: Uint8Array,
  plaintextBytes: Uint8Array,
): Promise<Uint8Array> {
  const subtle = requireSubtle();
  const key = await subtle.importKey(
    "raw",
    toArrayBuffer(keyBytes),
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const ciphertext = await subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(ivBytes),
      tagLength: CRYPTO_POLICY.aesGcm.tagBits,
    },
    key,
    toArrayBuffer(plaintextBytes),
  );
  return new Uint8Array(ciphertext);
}

/** Web's `unlockEncryptedMailVault`, reimplemented with pure-JS crypto that runs under Hermes. */
export async function unlockEncryptedMailVault(
  encryptedVaultB64: string,
  passphrase: string,
  kdfParams: MailVaultKdfParams,
): Promise<UserKeyVault> {
  log.debug("[vault-crypto] unlockEncryptedMailVault: starting", {
    kdf: "argon2id",
    vaultDataLength: encryptedVaultB64.length,
  });

  try {
    log.debug(
      "[vault-crypto] unlockEncryptedMailVault: parsed outer base64 envelope",
    );
    const envelope = parseVaultEnvelope(
      decodeUtf8(base64ToBytes(encryptedVaultB64)),
    );

    const keyBytes = await deriveVaultKeyBytes(passphrase, kdfParams);

    const ivBytes = base64ToBytes(envelope.ivB64);
    const ciphertextWithTag = base64ToBytes(envelope.ciphertextB64);

    log.debug("[vault-crypto] unlockEncryptedMailVault: decrypting AES-GCM", {
      ivLength: ivBytes.length,
      ciphertextLength: ciphertextWithTag.length,
    });

    const plaintextBinary = await aesGcmDecrypt(
      keyBytes,
      ivBytes,
      ciphertextWithTag,
    );
    const vault = parseUserKeyVault(plaintextBinary, envelope);

    log.debug(
      "[vault-crypto] unlockEncryptedMailVault: SUCCESS vaultVersion=%d",
      vault.vaultVersion,
    );
    return vault;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.debug("[vault-crypto] unlockEncryptedMailVault: FAILED");
    throw new Error(`Failed to decrypt mail vault: ${msg}`);
  }
}

/** Seals a vault with argon2id; byte-compatible with the web's `createEncryptedMailVault`. */
export async function createEncryptedMailVault(
  vault: UserKeyVault,
  passphrase: string,
  overrides?: Partial<MailVaultKdfParams>,
): Promise<{
  encryptedVaultB64: string;
  kdf: "argon2id";
  kdfParams: MailVaultKdfParams;
}> {
  const kdfParams: MailVaultKdfParams = {
    saltB64: overrides?.saltB64 ?? generateSalt(),
    memoryKiB: overrides?.memoryKiB ?? ARGON2ID_DEFAULTS.memoryKiB,
    iterations: overrides?.iterations ?? ARGON2ID_DEFAULTS.passes,
    parallelism: overrides?.parallelism ?? ARGON2ID_DEFAULTS.parallelism,
  };

  const keyBytes = await deriveVaultKeyBytes(passphrase, kdfParams);

  const ivBytes = fillRandomBytes(new Uint8Array(CRYPTO_POLICY.aesGcm.ivBytes));

  const persistedVault: UserKeyVault = { ...vault, kdf: "argon2id", kdfParams };
  const plaintextBytes = encodeUtf8(JSON.stringify(persistedVault));

  const ciphertextWithTag = await aesGcmEncrypt(
    keyBytes,
    ivBytes,
    plaintextBytes,
  );

  const envelope: VaultEnvelope = {
    version: vault.vaultVersion >= MAIL_PQ_VAULT_VERSION ? 2 : 1,
    algorithm: "AES-GCM-256",
    ivB64: bytesToBase64(ivBytes),
    ciphertextB64: bytesToBase64(ciphertextWithTag),
  };

  const encryptedVaultB64 = bytesToBase64(encodeUtf8(JSON.stringify(envelope)));

  return { encryptedVaultB64, kdf: "argon2id", kdfParams };
}

function generateSalt(): string {
  return bytesToBase64(
    fillRandomBytes(new Uint8Array(CRYPTO_POLICY.mailVault.saltBytes)),
  );
}
