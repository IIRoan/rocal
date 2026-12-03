import policy from "./crypto-policy.json";

/** Versioned cross-platform policy; legacy reader bounds deliberately differ from new writer defaults. */
export const CRYPTO_POLICY = policy;
export const AES_GCM_KEY_BYTES = policy.aesGcm.keyBits / 8;
export const AES_GCM_ALGORITHM = {
  name: "AES-GCM",
  length: policy.aesGcm.keyBits,
} as const;
export const ARGON2ID_DEFAULTS = policy.argon2id;
