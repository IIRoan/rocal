import {
  encryptsOnAppend,
  isMailAccountEncryptedAtRest,
  parseMailAccountEncryption,
} from "../mail-account-encryption";

const enabled = {
  "@type": "Enabled",
  publicKey: "synthetic-key",
  headerProtection: "none",
  encryptOnAppend: false,
  allowSpamTraining: false,
};

describe("target mail encryption policy", () => {
  it("requires the explicit target key, header policy and flags", () => {
    expect(isMailAccountEncryptedAtRest({ encryptionAtRest: enabled })).toBe(true);
    expect(isMailAccountEncryptedAtRest({ encryptionAtRest: { "@type": "Disabled" } })).toBe(false);
    expect(isMailAccountEncryptedAtRest({ encryptionAtRest: { ...enabled, encryptOnAppend: true } })).toBe(true);
  });

  it.each([
    undefined, {}, { encryptionAtRest: "Enabled" },
    { encryptionAtRest: { ...enabled, "@type": "Aes256" } },
    { encryptionAtRest: { ...enabled, publicKey: "" } },
    { encryptionAtRest: { ...enabled, headerProtection: "noConfidentiality" } },
    { encryptionAtRest: { ...enabled, allowSpamTraining: true } },
    { encryptionAtRest: { ...enabled, unrecognized: true } },
    { encryptionAtRest: { "@type": "Enabled" } },
  ])("rejects malformed, unknown and retired settings without translation", (settings) => {
    expect(() => parseMailAccountEncryption(settings)).toThrow("require an update");
  });

  it("reports append encryption only while it is on", () => {
    expect(encryptsOnAppend({ encryptionAtRest: { ...enabled, encryptOnAppend: true } })).toBe(true);
    expect(encryptsOnAppend({ encryptionAtRest: enabled })).toBe(false);
    expect(encryptsOnAppend({ encryptionAtRest: { "@type": "Disabled" } })).toBe(false);
  });
});
