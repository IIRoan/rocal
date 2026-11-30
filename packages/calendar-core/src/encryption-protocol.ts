export const ENCRYPTION_PROTOCOL_VERSION = 2;
let accountKeyVersion = 0;

export function setEncryptionAccountVersion(version: number): void {
  accountKeyVersion = version;
}

export function encryptionProtocolHeaders(): Record<string, string> {
  return {
    "x-solace-encryption-version": String(ENCRYPTION_PROTOCOL_VERSION),
    "x-solace-account-key-version": String(accountKeyVersion),
  };
}
