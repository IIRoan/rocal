import type { CryptoProvider } from "./crypto-provider";
import { hkdfSha256 } from "./hkdf";
import { CRYPTO_POLICY } from "@workspace/calendar-core/crypto-policy";

export const RECOVERY_SECRET_BYTES = CRYPTO_POLICY.recovery.secretBytes;
const CHECKSUM_BYTES = CRYPTO_POLICY.recovery.checksumBytes;
const VERSION_PREFIX = CRYPTO_POLICY.recovery.prefix;
const GROUP_LENGTH = 4;
/** Crockford base32: no I, L, O or U, so a printed key reads back unambiguously. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CHECKSUM_INFO = CRYPTO_POLICY.recovery.checksumInfo;

export function assertRecoverySecret(secret: Uint8Array): void {
  if (secret.length !== RECOVERY_SECRET_BYTES)
    throw new Error("Recovery secret must contain 256 random bits.");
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
  assertRecoverySecret(secret);
  const digest = await hkdfSha256(
    crypto,
    new Uint8Array(secret),
    CHECKSUM_INFO,
  );
  return digest.subarray(0, CHECKSUM_BYTES);
}

export function generateRecoverySecret(crypto: CryptoProvider): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(RECOVERY_SECRET_BYTES));
}

/** Pre-release recovery has one format: a 256-bit secret with the SR2 prefix. */
export async function formatRecoveryKey(
  crypto: CryptoProvider,
  secret: Uint8Array,
): Promise<string> {
  assertRecoverySecret(secret);
  const payload = new Uint8Array(secret.length + CHECKSUM_BYTES);
  payload.set(secret, 0);
  payload.set(await checksum(crypto, secret), secret.length);
  const encoded = encodeBase32(payload);
  const groups: string[] = [];
  for (let index = 0; index < encoded.length; index += GROUP_LENGTH) {
    groups.push(encoded.slice(index, index + GROUP_LENGTH));
  }
  return `${VERSION_PREFIX}-${groups.join("-")}`;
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
  const encodedLength = Math.ceil(
    ((RECOVERY_SECRET_BYTES + CHECKSUM_BYTES) * 8) / 5,
  );
  if (
    !normalized.startsWith(VERSION_PREFIX) ||
    normalized.length !== VERSION_PREFIX.length + encodedLength
  )
    return null;
  const encoded = normalized.slice(VERSION_PREFIX.length);
  const payload = decodeBase32(encoded);
  if (!payload || encodeBase32(payload) !== encoded) return null;
  const secret = payload.slice(0, RECOVERY_SECRET_BYTES);
  const expected = await checksum(crypto, secret);
  const actual = payload.subarray(RECOVERY_SECRET_BYTES);
  return expected.every((byte, index) => byte === actual[index])
    ? secret
    : null;
}
