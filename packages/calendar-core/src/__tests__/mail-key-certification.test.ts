import { describe, expect, it } from "@jest/globals";
import * as openpgp from "openpgp";
import {
  isPostQuantumMailKey,
  mailVerificationKeys,
  rekeyMailKeys,
  supportsPostQuantumMailKeys,
} from "../mail-key-rotation";
import {
  inspectMailPublicKey,
  MAIL_PGP_KEY_GENERATION_PROFILE,
  splitArmoredPublicKeys,
  userIdAddress,
} from "../mail-pgp-key-inspection";

const ALICE = "alice@solace.test";
const BOB = "bob@solace.test";

function classical(email: string) {
  return openpgp.generateKey({
    ...MAIL_PGP_KEY_GENERATION_PROFILE,
    userIDs: [{ name: "Synthetic", email }],
    format: "object",
  });
}

function postQuantum(email: string) {
  // Typings of this OpenPGP.js release lack the "pqc" subkey type.
  return openpgp.generateKey({
    type: "curve25519",
    subkeys: [{ type: "pqc" as never }],
    userIDs: [{ name: "Synthetic", email }],
    format: "object",
  });
}

async function certifiedByKnown(
  armoredKey: string,
  knownArmoredKey: string,
  certifiedAddress = ALICE,
) {
  const inspected = await inspectMailPublicKey(
    { armoredKey, knownArmoredKey, forEncryption: true, certifiedAddress },
    openpgp,
  );
  return inspected.certifiedByKnown === true;
}

describe("key rotation certification", () => {
  it("accepts a replacement only when the pinned key certified a self-certified user ID naming the exact address", async () => {
    const [old, next, stranger, bobNext] = await Promise.all([
      classical(ALICE),
      postQuantum(ALICE),
      classical(ALICE),
      postQuantum(BOB),
    ]);
    const known = old.publicKey.armor();
    const certified = (await next.privateKey.signAllUsers([old.privateKey]))
      .toPublic()
      .armor();
    const byStranger = (
      await next.privateKey.signAllUsers([stranger.privateKey])
    )
      .toPublic()
      .armor();
    const bobCertified = (
      await bobNext.privateKey.signAllUsers([old.privateKey])
    )
      .toPublic()
      .armor();

    await expect(certifiedByKnown(certified, known)).resolves.toBe(true);
    await expect(certifiedByKnown(next.publicKey.armor(), known)).resolves.toBe(
      false,
    );
    await expect(certifiedByKnown(byStranger, known)).resolves.toBe(false);
    await expect(certifiedByKnown(certified, known, BOB)).resolves.toBe(false);
    await expect(certifiedByKnown(bobCertified, known)).resolves.toBe(false);
  }, 60_000);

  it("reads only a whole address or one terminal bracketed address from a user ID, like the API", () => {
    expect(userIdAddress("Owner <Alice@Solace.test>")).toBe(ALICE);
    expect(userIdAddress("<alice@solace.test>")).toBe(ALICE);
    expect(userIdAddress(" alice@solace.test ")).toBe(ALICE);
    for (const malformed of [
      "Owner <alice@solace.test> trailing",
      "<bob@solace.test> <alice@solace.test>",
      "Owner <alice@solace.test>>",
      "Owner <alice@solace.test",
      "Owner alice@solace.test",
      "Owner <alice@@solace.test>",
    ])
      expect(userIdAddress(malformed)).toBeNull();
  });

  it("accepts a certified replacement whose user ID is only the bracketed address", async () => {
    const [old, next] = await Promise.all([
      classical(ALICE),
      openpgp.generateKey({
        type: "curve25519",
        subkeys: [{ type: "pqc" as never }],
        userIDs: [{ email: ALICE }],
        format: "object",
      }),
    ]);
    const certified = (await next.privateKey.signAllUsers([old.privateKey]))
      .toPublic()
      .armor();
    await expect(certifiedByKnown(certified, old.publicKey.armor())).resolves.toBe(
      true,
    );
  }, 60_000);

  it("has every earlier vault key certify the key a rotation creates", async () => {
    expect(supportsPostQuantumMailKeys(openpgp)).toBe(true);
    const old = await openpgp.generateKey({
      ...MAIL_PGP_KEY_GENERATION_PROFILE,
      userIDs: [{ name: "Synthetic", email: ALICE }],
      passphrase: "synthetic-old-secret",
      format: "armored",
    });
    const oldPublic = await openpgp.readKey({ armoredKey: old.publicKey });
    const rotated = await rekeyMailKeys(
      {
        vault: {
          publicKeyArmored: old.publicKey,
          publicKeyFingerprint: oldPublic.getFingerprint().toUpperCase(),
          encryptedPrivateKeyArmored: old.privateKey,
          vaultVersion: 1,
          createdAt: "2026-11-30T12:00:00.000Z",
        },
        passphrase: "synthetic-old-secret",
        newPassphrase: "synthetic-new-secret",
        userIDs: [{ name: "Synthetic", email: ALICE }],
      },
      openpgp,
    );
    expect(
      isPostQuantumMailKey(
        await openpgp.readKey({ armoredKey: rotated.publicKeyArmored }),
      ),
    ).toBe(true);
    await expect(
      certifiedByKnown(rotated.publicKeyArmored, old.publicKey),
    ).resolves.toBe(true);
  }, 60_000);
});

describe("sender key values", () => {
  it("splits a value holding the current key and the keys it replaced, within the history cap", async () => {
    const [current, earlier] = await Promise.all([
      classical(ALICE),
      classical(ALICE),
    ]);
    const blocks = splitArmoredPublicKeys(
      `${current.publicKey.armor()}\n${earlier.publicKey.armor()}`,
    );
    expect(blocks).toHaveLength(2);
    expect(() => splitArmoredPublicKeys("not a key")).toThrow(
      "Invalid public mail key.",
    );
    expect(() =>
      splitArmoredPublicKeys(Array(11).fill(blocks[0]).join("\n")),
    ).toThrow("Invalid public mail key.");
    const keys = await Promise.all(
      blocks.map((armoredKey) => openpgp.readKey({ armoredKey })),
    );
    expect(mailVerificationKeys(keys, [current.privateKey], true)).toBe(keys);
  }, 60_000);
});
