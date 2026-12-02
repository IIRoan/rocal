import { mailVaultKdfParamsSchema } from "../mail-vault-kdf";
import { mailVaultFixtures } from "./fixtures/mail-vault-fixtures";

const defaults = {
  saltB64: Buffer.alloc(16).toString("base64"),
  memoryKiB: 65_536,
  iterations: 3,
  parallelism: 4,
};

it.each([
  defaults,
  { ...defaults, memoryKiB: 131_072, iterations: 4 },
  ...mailVaultFixtures.fixtures.map((fixture) => fixture.kdfParams),
])("accepts supported and legacy vault settings %j", (params) => {
  expect(mailVaultKdfParamsSchema.parse(params)).toEqual(params);
});

it.each([8, 16, 384])("accepts padded and unpadded %i-byte salts", (length) => {
  const saltB64 = Buffer.alloc(length).toString("base64");
  for (const salt of [saltB64, saltB64.replace(/=+$/, "")]) {
    expect(
      mailVaultKdfParamsSchema.parse({ ...defaults, saltB64: salt }).saltB64,
    ).toBe(salt);
  }
});

it.each([
  { memoryKiB: 131_073 },
  { memoryKiB: 8192.5 },
  { memoryKiB: NaN },
  { memoryKiB: Infinity },
  { memoryKiB: 0 },
  { memoryKiB: -1 },
  { memoryKiB: 31, parallelism: 4 },
  { iterations: 5 },
  { iterations: 0 },
  { iterations: 1.5 },
  { parallelism: 5 },
  { parallelism: 0 },
  { parallelism: 1.5 },
  { saltB64: "" },
  { saltB64: Buffer.alloc(7).toString("base64") },
  { saltB64: Buffer.alloc(385).toString("base64") },
  { saltB64: "not-a-base64-salt" },
  { saltB64: "A".repeat(21) },
  { iterations: "3" },
  { saltB64: null },
  { unexpected: true },
])("rejects malformed or excessive settings %j", (invalid) => {
  expect(
    mailVaultKdfParamsSchema.safeParse({ ...defaults, ...invalid }).success,
  ).toBe(false);
});
