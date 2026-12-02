type AccountKeyRing = { version: number; previous: readonly CryptoKey[] };

const rings = new WeakMap<CryptoKey, AccountKeyRing>();

export const LOCAL_DEVICE_WRAP_ALGORITHM = "AES-GCM-256-LOCAL-v2";
export const LOCAL_DEVICE_PUBLIC_KEY = "local-device-key-v2";

export function getAccountKeyVersion(key: CryptoKey): number {
  return rings.get(key)?.version ?? 1;
}

export function getLegacyAccountKeys(key: CryptoKey): readonly CryptoKey[] {
  return rings.get(key)?.previous ?? [];
}

/** Retired keys only decrypt old content; the current key never gets sealed to a retired key. */
export function registerAccountKeyRing(
  key: CryptoKey,
  previous: readonly CryptoKey[],
): void {
  rings.set(key, { version: 2, previous: [...previous] });
}
