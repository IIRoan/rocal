# Post-quantum migration

The transition keeps legacy ciphertext readers. An account moves to a fresh AES-256 account key at a password sign-in, after the device proves its existing key matches the password envelope. Its encrypted keyring retains the old account key for existing data. The new key is never encrypted with the old key. The HMAC import-identifier key stays unchanged, preserving import deduplication.

New device copies use local AES-256-GCM wrapping. Web keeps a non-extractable wrapping `CryptoKey` in IndexedDB; native keeps its key in SecureStore. No device wrapping secret reaches the API. Existing RSA device copies remain readable. Migrated password envelopes carry the keyring, so signing in on another updated device restores both generations.

Mail uses the public OpenPGP standards and ML-KEM-768 + X25519 composite encryption. Key generation and decryption must be proven against the selected library, the shipped native runtime and the exact Stalwart binary before activation. A conventional Ed25519 signing primary does not provide post-quantum signatures; the migration targets content confidentiality.

The JavaScript implementation is currently the Proton-maintained `@protontech/openpgp` package, imported through the existing `openpgp` name. It implements standard OpenPGP; this migration adds no Proton service or proprietary encryption protocol.

The new mail vault uses a fresh random secret protected by the new account key. It retains old mail private keys for decryption. The server persists the encrypted backup before switching Stalwart or the directory to the new public key. Interrupted activation retries from the saved vault. A compare-and-replace protects the vault from stale label writes and other devices.

After unlock, the web app and both native apps start mail migration in the background. Opening Calendar is sufficient; opening Mail is not required. The workspace and inbox remain usable while the job runs, and an open inbox reloads its keys when the new vault is stored. Transient failures retry while the session is active; web makes three delayed retries before waiting for another unlock or Mail open. Signing out or switching accounts cancels further work for that session. Concurrent tabs and devices use the same compare-and-replace and can resume an interrupted activation without generating another key.

The account-key upgrade still needs a fresh password sign-in, because only that in-memory password can safely replace its password envelope. A passkey-only session with a legacy root waits for a password sign-in. The password is never saved for a background job.

A recovery kit made before the root upgrade cannot contain the new root. Migration retires that kit and clears its wrapped keys and verifier in the same transaction. Security settings ask for a fresh kit. A new kit protects the full current keyring under an independent recovery secret; recovery accepts only the committed account generation and cannot roll it back. Recovery, password changes and migration take the same owner lock before changing credentials or envelopes.

A first version 2 password envelope includes a derived `ak1:` proof of its exact wrapping password. The API verifies that proof, then checks the credential again under the owner lock before inserting; a concurrent password change cannot leave a backup sealed to the previous password. The proof stays in memory and is never persisted or returned. Legacy version 1 first enrollments may still omit it for shipped-client compatibility until legacy enrollment is retired. A kit-only account must recover its original keys before creating an unrelated version 2 root, including through a passkey session.

Authenticated `GET /api/e2ee/migration` returns only the current account's `accountKeyVersion`, `mailKeyVersion`, `mailRequired` and `migrated`. Completion is derived from committed metadata: account key version 2, plus a version 2 mail vault wrapped under that root and an activated post-quantum directory key when mail is provisioned. An uploaded vault awaiting activation remains pending. There is no client-set completion flag or account list in this endpoint.

## Rollout

1. Deploy the additive API to every backend replica before publishing clients that migrate keys. Then publish the updated web and native readers. Keep all legacy readers. The native notification extension needs a new binary to read both reminder-key generations; an OTA alone cannot update its Swift code.
2. Test one disposable mailbox: password sign-in migration, old and new mail, attachments, drafts, Sent copies, interrupted activation, stale-device writes, password change, sign-out and a second-device sign-in. Verify Stalwart reports the post-quantum capability for the selected key. Never store new messages with an additional classical-only self-recipient.
3. Updated apps upgrade the account key during password sign-in and migrate mail in the background after unlock, keeping existing content readable. Check the authenticated status endpoint after activation; restarting or interrupting the job must leave it pending until activation succeeds. Other accounts stay compatible until migrated. A migrated account refuses old-client writes and asks updated devices with stale keys to sign in again.
4. Run the read-only aggregate report. It returns counts without account names, addresses or identifiers. Use an existing authenticated PostgreSQL connection; never put credentials or user data in command arguments or this repository.

```sh
psql --set=ON_ERROR_STOP=1 \
  --file=scripts/post-quantum-status.sql
```

Require no pending accounts before retiring legacy writers. Confirm updated-device recovery before removing old device registrations.

Client version headers form a compatibility gate for honest older binaries, rather than authentication against modified clients. Migrated app sessions need current headers for JMAP POSTs and mail-token issuance. Existing bearer-only access remains valid until its token expires; migration does not revoke those tokens. The updated notification extension sends version 2 headers for its read-only JMAP requests and never writes mailbox content.

The synthetic fixture in `packages/calendar-core/test-fixtures/stalwart-1.1.0-pq` captures a real Stalwart 1.1.0 delivery using ML-KEM-768+X25519 and AES-256-OCB with SEIPDv2. Web worker and native mail tests decrypt its text, HTML and attachment; legacy-mail fixtures remain readable. Native Jest removes Hermes-missing builtins, and the browser library compiles to Hermes bytecode, but neither check replaces an installed iOS smoke test.

## Retirement and historical data

This checklist owns the temporary migration code; `crypto-maintainers` own the client/API cleanup and `release-engineering` owns the rollout evidence and operator report.

- [ ] Every supported API replica and rollback target has the additive migration routes: remove the migration-route 404 fallbacks in web bootstrap and native `migratePasswordAccountKeys`.
- [ ] Corrected aggregate pending counts remain zero, no vault activation is pending, every supported client enrolls v2 account/mail keys, new v1 enrollment has been retired, and second-device password recovery has been verified. Retire or update released callers before removing v1 root upgrades, mail rekey/resume, background migration retries/listeners, the migration-status route and this rollout's SQL report.
- [ ] Every supported native binary has the updated notification extension: retire legacy RSA device registration/writers and the single notification-key slot once device recovery is verified. Keep v2 vault CAS, create-if-absent enrollment, key-continuity checks, generation-safe recovery, serialized append-encryption repair and permanent downgrade protections.
- [ ] Separately prove that retained events, names, settings, folder names, mail, backups and pending reminders no longer require retired keys through verified re-encryption, recovery or expiry before deleting any historical reader or key.

If continuity verification finds local keys absent from the account backup, migration stops and sign-out keeps that device's recovery material. Keep the device and resolve recovery before clearing app data, reinstalling or retiring historical readers. Initial enrollment is create-if-absent; another first device opens the committed envelope instead of replacing it. Explicit password changes still rewrap the committed keys.

All accounts completing protocol migration permits removing legacy writers and migration scaffolding in a later change. It does not permit deleting retired decryption keys: older mail, settings, folder names and calendar content still need them until re-encrypted and verified. Keep old-format readers while any retained content or recovery backup requires them.

The version 2 keyring holds one retired account key for this migration. A future generation must retain every still-needed older key rather than replace that history.

Event `encryptionKeyVersion` describes the row-binding format independently of the inner encrypted payload's account-key generation. Existing row-bound events can carry format 2 with payload generation 1 and remain readable through history; a failed bound read never retries unbound AAD. Rewrapping a device keeps its same-account binding trust marker.

New writes use the new account key. Existing content stays readable through the encrypted keyring; a full historical re-encryption pass is separate from account activation. Re-encryption cannot revoke old ciphertext or key wrappers already copied by someone else. Backup retention determines when copies under the old format leave storage.

Ordinary external email still depends on the recipient's capabilities. Encryption at rest occurs after SMTP receipt; it does not make an external plaintext delivery end-to-end encrypted.

An OpenPGP message shares one content-encryption key across its recipients. If any recipient has only a classical encryption key, that copy exposes the shared content key to a future quantum attack, so the whole message lacks post-quantum confidentiality. Mixed recipients remain interoperable without a post-quantum guarantee.
