import type { CryptoProvider } from "./crypto-provider";
import { hkdfSha256 } from "./hkdf";
import { CRYPTO_POLICY } from "@workspace/calendar-core/crypto-policy";

export const RECOVERY_SECRET_BYTES = CRYPTO_POLICY.recovery.secretBytes;
const LEGACY_SECRET_BYTES = CRYPTO_POLICY.recovery.legacySecretBytes;
const CHECKSUM_BYTES = CRYPTO_POLICY.recovery.checksumBytes;
const VERSION_PREFIX = CRYPTO_POLICY.recovery.prefix;
const GROUP_LENGTH = 4;
/** Crockford base32: no I, L, O or U, so a printed key reads back unambiguously. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** The provider has no digest, so the typo check is an HKDF of the secret rather than a plain SHA-256. */
const CHECKSUM_INFO = "solace/recovery-checksum/v1";

export function recoverySecretVersion(secret: Uint8Array): 1 | 2 {
  if (secret.length === RECOVERY_SECRET_BYTES) return 2;
  if (secret.length === LEGACY_SECRET_BYTES) return 1;
  throw new Error("Recovery secret has the wrong length.");
}

function encodeBase32(bytes: Uint8Array): string {
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += ALPHABET.charAt((buffer >> bits) & 31);
    }
  }
  if (bits > 0) {
    output += ALPHABET.charAt((buffer << (5 - bits)) & 31);
  }
  return output;
}

function decodeBase32(text: string): Uint8Array | null {
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    const value = ALPHABET.indexOf(char);
    if (value < 0) return null;
    buffer = ((buffer << 5) | value) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

async function checksum(
  crypto: CryptoProvider,
  secret: Uint8Array,
): Promise<Uint8Array> {
  const info =
    recoverySecretVersion(secret) === 1
      ? CHECKSUM_INFO
      : "solace/recovery-checksum/v2";
  const digest = await hkdfSha256(crypto, new Uint8Array(secret), info);
  return digest.subarray(0, CHECKSUM_BYTES);
}

export function generateRecoverySecret(
  crypto: CryptoProvider,
  version: 1 | 2 = 2,
): Uint8Array {
  if (version !== 1 && version !== 2)
    throw new Error("Unsupported recovery key version.");
  return crypto.getRandomValues(
    new Uint8Array(version === 2 ? RECOVERY_SECRET_BYTES : LEGACY_SECRET_BYTES),
  );
}

/** New kits use the SR2 prefix; unprefixed 128-bit kits retain their exact historical format. */
export async function formatRecoveryKey(
  crypto: CryptoProvider,
  secret: Uint8Array,
): Promise<string> {
  const version = recoverySecretVersion(secret);
  const payload = new Uint8Array(secret.length + CHECKSUM_BYTES);
  payload.set(secret, 0);
  payload.set(await checksum(crypto, secret), secret.length);
  const encoded = encodeBase32(payload);
  const groups: string[] = [];
  for (let index = 0; index < encoded.length; index += GROUP_LENGTH) {
    groups.push(encoded.slice(index, index + GROUP_LENGTH));
  }
  return `${version === 2 ? `${VERSION_PREFIX}-` : ""}${groups.join("-")}`;
}

/** The secret of a typed key, or null when it is malformed or fails its checksum. */
export async function parseRecoveryKey(
  crypto: CryptoProvider,
  value: string,
): Promise<Uint8Array | null> {
  const normalized = value
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  const legacyLength = Math.ceil(
    ((LEGACY_SECRET_BYTES + CHECKSUM_BYTES) * 8) / 5,
  );
  const currentLength = Math.ceil(
    ((RECOVERY_SECRET_BYTES + CHECKSUM_BYTES) * 8) / 5,
  );
  const legacy = normalized.length === legacyLength;
  const current =
    normalized.startsWith(VERSION_PREFIX) &&
    normalized.length === VERSION_PREFIX.length + currentLength;
  if (!legacy && !current) return null;
  const encoded = current
    ? normalized.slice(VERSION_PREFIX.length)
    : normalized;
  const payload = decodeBase32(encoded);
  if (!payload || encodeBase32(payload) !== encoded) return null;
  const secretBytes = current ? RECOVERY_SECRET_BYTES : LEGACY_SECRET_BYTES;
  const secret = payload.slice(0, secretBytes);
  const expected = await checksum(crypto, secret);
  const actual = payload.subarray(secretBytes);
  return expected.every((byte, index) => byte === actual[index])
    ? secret
    : null;
}
