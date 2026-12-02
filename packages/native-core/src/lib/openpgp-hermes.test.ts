import * as openpgp from "openpgp";
import { encryptMailForRecipients } from "@workspace/calendar-core/mail-pgp-encryption";
import fixtures from "../../../../crates/solace-api-tests/fixtures/pgp/rotation-keys.json";

it("encrypts and opens a signed post-quantum draft using native browser AES-GCM", async () => {
  const key = fixtures.next[0];
  const privateKey = await openpgp.readPrivateKey({
    armoredKey: key.privateKeyArmored,
  });
  const publicKey = await openpgp.readKey({ armoredKey: key.publicKeyArmored });
  const plaintext = "Synthetic native draft";
  const encrypted = await encryptMailForRecipients(
    { plaintext, recipientPublicKeysArmored: [key.publicKeyArmored] },
    { signingKey: privateKey, isCurrent: () => true },
    openpgp,
  );
  const message = await openpgp.readMessage({
    armoredMessage: encrypted.armoredMessage,
  });
  const packet = message.packets.find(
    (entry) => entry instanceof openpgp.SymEncryptedIntegrityProtectedDataPacket,
  );
  expect(packet).toMatchObject({ version: 2, aeadAlgorithm: openpgp.enums.aead.gcm });
  const decrypted = await openpgp.decrypt({
    message,
    decryptionKeys: privateKey,
    verificationKeys: publicKey,
  });
  expect(decrypted.data).toBe(plaintext);
  await expect(decrypted.signatures[0].verified).resolves.toBe(true);
});
