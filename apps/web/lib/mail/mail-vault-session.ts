import { getAccountKeyVersion } from "@workspace/e2ee";
import {
  assertMailVaultGeneration,
  MAIL_PQ_VAULT_VERSION,
  MAIL_PQ_SIGNED_VAULT_VERSION,
  targetMailVaultVersion,
  mailKeyRotationStep,
  resumeMailKeyRotation,
  rotateMailVaultKey,
  updateMailVault,
  type OpenedMailVault,
  type StoredMailVault,
} from "@workspace/calendar-core/mail-key-rotation";
import { createLogger } from "@workspace/logger";
import { calendarApiService } from "@/lib/calendar-api-service";
import {
  getActiveE2eeSession,
  subscribeActiveE2eeSession,
} from "@/lib/e2ee-session";
import { mailDemoApiService } from "./api-service";
import {
  getStoredDerivedVaultKey,
  putStoredDerivedVaultKey,
} from "./derived-vault-key-storage";
import type { LabelDef, MailVaultBackupRecord, UserKeyVault } from "./types";
import {
  createEncryptedMailVault,
  unlockEncryptedMailVault,
  unlockEncryptedMailVaultWithDerivedKey,
} from "./vault-crypto";
import {
  generateVaultSecret,
  unwrapVaultSecret,
  wrapVaultSecret,
} from "./vault-secret";
import { getStoredMailVault, putStoredMailVault } from "./vault-storage";
import { mailCryptoWorkerClient } from "./worker-client";

const log = createLogger("mail-vault-session");

export type OpenedWebMailVault = OpenedMailVault<UserKeyVault>;
type ActiveSession = NonNullable<ReturnType<typeof getActiveE2eeSession>>;

/** The account's vault backup, preferring the server copy and caching it on this device. */
export async function loadMailVaultBackup(
  email: string,
): Promise<MailVaultBackupRecord> {
  const [remoteBackup, localBackup] = await Promise.all([
    mailDemoApiService.getAccountVaultBackup().catch(() => null),
    getStoredMailVault(email),
  ]);
  if (remoteBackup) {
    await putStoredMailVault(remoteBackup);
    return remoteBackup;
  }
  if (!localBackup) {
    throw new Error("No encrypted vault backup found for this mailbox.");
  }
  return localBackup;
}

/** Opens the vault with the passphrase sealed to the user's E2EE account key, so only their signed-in device can. */
export async function openMailVaultBackup(
  backup: MailVaultBackupRecord,
  accountUserId: string | null | undefined,
): Promise<OpenedWebMailVault> {
  const session = getActiveE2eeSession();
  if (!session || session.userId !== accountUserId)
    throw new Error("Mail encryption session changed.");
  if (!backup.wrappedSecret) {
    throw new Error(
      "This mail vault is not sealed to your encryption key and cannot be opened.",
    );
  }
  const passphrase = await unwrapVaultSecret(
    backup.wrappedSecret,
    backup.vaultVersion,
  );
  if (!passphrase) {
    throw new Error(
      "Your encryption keys are not unlocked on this device. Sign in with your email password, then try again.",
    );
  }
  const cachedDerivedKey = accountUserId
    ? await getStoredDerivedVaultKey(accountUserId).catch(() => null)
    : null;
  const cachedVault = cachedDerivedKey
    ? await unlockEncryptedMailVaultWithDerivedKey(
        backup.encryptedVaultB64,
        cachedDerivedKey,
      ).catch(() => null)
    : null;
  const vault =
    cachedVault ??
    (await unlockEncryptedMailVault(
      backup.encryptedVaultB64,
      passphrase,
      backup.kdfParams,
      (key) => {
        // An account switch during the derivation must not file this key under the next account.
        if (
          !accountUserId ||
          session?.userId !== accountUserId ||
          getActiveE2eeSession() !== session
        )
          return;
        void Promise.resolve(
          putStoredDerivedVaultKey(accountUserId, key),
        ).catch(() => undefined);
      },
    ));
  if (getActiveE2eeSession() !== session || vault.userId !== accountUserId)
    throw new Error("Mail encryption session changed.");
  assertMailVaultGeneration(backup.vaultVersion, vault);
  return { vault, passphrase, stored: backup };
}

/** Opens the stored vault when another device or a background upgrade already moved it past the one this mailbox holds. */
export async function openNewerUpgradedVault(
  stored: StoredMailVault,
  ownerUserId: string,
): Promise<OpenedWebMailVault | null> {
  const session = getActiveE2eeSession();
  const isCurrent = () => getActiveE2eeSession() === session;
  // The request cookie and sealing key belong to the active account, so a mailbox of another account must not reload through them.
  if (
    stored.vaultVersion >= MAIL_PQ_SIGNED_VAULT_VERSION ||
    session?.userId !== ownerUserId ||
    getAccountKeyVersion(session.accountKey) < 2
  )
    return null;
  const latest = await mailDemoApiService.getAccountVaultBackup();
  if (
    !isCurrent() ||
    latest.vaultVersion <= stored.vaultVersion ||
    latest.encryptedVaultB64 === stored.encryptedVaultB64
  )
    return null;
  await putStoredMailVault(latest);
  const opened = await openMailVaultBackup(latest, session.userId);
  return isCurrent() && opened.vault.userId === ownerUserId ? opened : null;
}

/** The earlier keys the worker also decrypts with; the vault's one passphrase protects them all. */
export function previousPrivateKeysArmored(vault: UserKeyVault): string[] {
  return (vault.previousKeys ?? []).map((key) => key.privateKeyArmored);
}

/** Moves the vault to a post-quantum key once the account key is version 2, or finishes a rotation the server did not; on failure it reopens what the server stored. */
export async function upgradeMailVault(input: {
  opened: OpenedWebMailVault;
  directoryFingerprint?: string;
  displayName: string | null;
  session: ActiveSession;
  targetVaultVersion?: 2 | 3;
}): Promise<OpenedWebMailVault> {
  const { session } = input;
  const isCurrent = () => getActiveE2eeSession() === session;
  // The vault, the sealing key and the request cookie must all belong to the account that started this upgrade.
  if (!isCurrent() || input.opened.vault.userId !== session.userId)
    throw new Error("Mail encryption session changed.");
  const accountKeyVersion = getAccountKeyVersion(session.accountKey);
  const { vault } = input.opened;
  const targetVaultVersion = input.targetVaultVersion ?? MAIL_PQ_VAULT_VERSION;
  const step = mailKeyRotationStep({
    vault,
    directoryFingerprint: input.directoryFingerprint,
    accountKeyVersion,
    targetVaultVersion,
    canGenerate:
      accountKeyVersion >= 2 &&
      vault.vaultVersion < targetVaultVersion &&
      (targetVaultVersion >= MAIL_PQ_SIGNED_VAULT_VERSION
        ? await mailCryptoWorkerClient.supportsPostQuantumMailSignatures()
        : await mailCryptoWorkerClient.supportsPostQuantumMailKeys()),
  });
  const submit = (
    request: Parameters<typeof mailDemoApiService.rotateMailKey>[0],
  ) => mailDemoApiService.rotateMailKey(request);
  try {
    if (step === "resume") {
      await resumeMailKeyRotation({ opened: input.opened, isCurrent, submit });
      return input.opened;
    }
    if (step !== "rotate") return input.opened;
    const rotated = await rotateMailVaultKey({
      opened: input.opened,
      targetVaultVersion,
      isCurrent,
      generateSecret: generateVaultSecret,
      sealSecret: wrapVaultSecret,
      rekey: (keys) =>
        mailCryptoWorkerClient.rekeyMailVault({
          ...keys,
          userIDs: [
            { name: input.displayName || vault.email, email: vault.email },
          ],
        }),
      seal: (next, secret) => createEncryptedMailVault(next, secret),
      submit,
    });
    const stored = { ...rotated.stored, email: vault.email };
    await putStoredMailVault(stored);
    return { ...rotated, stored };
  } catch (error) {
    log.warn("Mail key upgrade did not finish; it resumes on the next open", {
      step,
      error,
    });
    if (!isCurrent()) throw error;
    const latest = await mailDemoApiService
      .getAccountVaultBackup()
      .catch(() => null);
    if (!isCurrent()) throw error;
    if (
      !latest ||
      latest.encryptedVaultB64 === input.opened.stored.encryptedVaultB64
    )
      return input.opened;
    await putStoredMailVault(latest);
    const opened = await openMailVaultBackup(latest, session.userId);
    if (!isCurrent()) throw error;
    return opened;
  }
}

let upgradeFlight: {
  session: ActiveSession;
  promise: Promise<OpenedWebMailVault | null>;
} | null = null;
let upgradeRetry: {
  session: ActiveSession;
  attempt: number;
  timer: ReturnType<typeof setTimeout>;
} | null = null;
/** A listener gets the new vault when this device upgraded it, or null to reread the stored vault. */
const upgradeListeners = new Set<(opened: OpenedWebMailVault | null) => void>();
/** A failed upgrade retries a few times within the session; the next unlock or Mail open starts again after that. */
const UPGRADE_RETRY_DELAYS_MS = [30_000, 120_000, 600_000];

let releasesOnSessionChange = false;

/** Drop retries and in-flight work when their encryption session ends. */
function releaseStaleUpgrade(): void {
  const session = getActiveE2eeSession();
  if (upgradeFlight && upgradeFlight.session !== session) upgradeFlight = null;
  if (upgradeRetry && upgradeRetry.session !== session) {
    clearTimeout(upgradeRetry.timer);
    upgradeRetry = null;
  }
}

async function runMailKeyUpgrade(
  session: ActiveSession,
): Promise<OpenedWebMailVault | null> {
  const isCurrent = () => getActiveE2eeSession() === session;
  const migration = await calendarApiService.getEncryptionMigrationStatus({
    isCurrent,
  });
  if (
    !isCurrent() ||
    migration.accountKeyVersion < 2 ||
    !migration.mailRequired
  )
    return null;
  const targetVaultVersion = targetMailVaultVersion(migration);
  if (migration.mailKeyVersion >= targetVaultVersion) {
    // Another device or an earlier attempt finished, so an inbox still on the old key rereads the stored vault.
    for (const listener of upgradeListeners) listener(null);
    return null;
  }
  const [status, backup] = await Promise.all([
    mailDemoApiService.getAccountStatus(),
    mailDemoApiService.getAccountVaultBackup(),
  ]);
  if (!isCurrent() || !status.provisioned) return null;
  const opened = await openMailVaultBackup(backup, session.userId);
  if (!isCurrent()) return null;
  const upgraded = await upgradeMailVault({
    opened,
    directoryFingerprint: status.fingerprint,
    displayName: status.displayName,
    session,
    targetVaultVersion,
  });
  if (!isCurrent()) return null;
  // A stored new key must reach an open mailbox even before its activation is confirmed, since new mail may already use it.
  if (upgraded.stored.encryptedVaultB64 !== backup.encryptedVaultB64)
    for (const listener of upgradeListeners) listener(upgraded);
  const confirmed = await calendarApiService.getEncryptionMigrationStatus({
    isCurrent,
  });
  if (!isCurrent()) return null;
  if (confirmed.mailKeyVersion < targetVaultVersion)
    throw new Error("The mail key activation is still pending.");
  return upgraded;
}

function scheduleUpgradeRetry(session: ActiveSession): void {
  const attempt =
    upgradeRetry?.session === session ? upgradeRetry.attempt + 1 : 0;
  if (upgradeRetry) clearTimeout(upgradeRetry.timer);
  upgradeRetry = null;
  const delay = UPGRADE_RETRY_DELAYS_MS[attempt];
  if (delay === undefined) return;
  const timer = setTimeout(() => {
    if (getActiveE2eeSession() !== session) return;
    ensureMailKeyUpgraded().catch(() => undefined);
  }, delay);
  upgradeRetry = { session, attempt, timer };
}

// TODO(crypto-maintainers): Remove this background mail-key upgrade after the retirement gates in docs/post-quantum-migration.md.
/** One background mail-key upgrade per unlocked session, so neither Calendar nor an open inbox waits for it. */
export function ensureMailKeyUpgraded(): Promise<OpenedWebMailVault | null> {
  const session = getActiveE2eeSession();
  if (!session) return Promise.resolve(null);
  if (!releasesOnSessionChange) {
    subscribeActiveE2eeSession(releaseStaleUpgrade);
    releasesOnSessionChange = true;
  }
  if (upgradeFlight?.session === session) return upgradeFlight.promise;
  const promise = runMailKeyUpgrade(session).then(
    (upgraded) => {
      if (upgradeFlight?.promise === promise) upgradeFlight = null;
      if (upgradeRetry?.session === session) {
        clearTimeout(upgradeRetry.timer);
        upgradeRetry = null;
      }
      return upgraded;
    },
    (error: unknown) => {
      log.warn("Background mail key upgrade did not finish", { error });
      if (upgradeFlight?.promise === promise) upgradeFlight = null;
      if (getActiveE2eeSession() === session) scheduleUpgradeRetry(session);
      return null;
    },
  );
  upgradeFlight = { session, promise };
  return promise;
}

/** Tells an open mailbox that the stored vault moved to a new key, so it can reload its keys. */
export function subscribeMailKeyUpgrade(
  listener: (opened: OpenedWebMailVault | null) => void,
): () => void {
  upgradeListeners.add(listener);
  return () => {
    upgradeListeners.delete(listener);
  };
}

// TODO(crypto-maintainers): Remove this background mail-key upgrade after the retirement gates in docs/post-quantum-migration.md.
/** An inbox still on a classical key asks again on each mail sync: a failed upgrade starts over and a finished one is reread. */
export async function recheckMailKeyUpgrade(): Promise<void> {
  await ensureMailKeyUpgraded();
}

function isConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    error.statusCode === 409
  );
}

/** Saves labels over the vault this device read; a conflict reopens the stored vault so its keys and history are kept. */
export async function saveMailVaultLabels(input: {
  opened: OpenedWebMailVault;
  change: (labels: LabelDef[]) => LabelDef[];
  accountUserId: string | null | undefined;
}): Promise<OpenedWebMailVault> {
  const session = getActiveE2eeSession();
  const fingerprint = input.opened.vault.publicKeyFingerprint;
  return updateMailVault({
    opened: input.opened,
    update: (vault) => ({ ...vault, labels: input.change(vault.labels ?? []) }),
    seal: (vault, passphrase) => createEncryptedMailVault(vault, passphrase),
    write: async (request) => {
      const stored = await mailDemoApiService.upsertAccountVaultBackup(request);
      await putStoredMailVault(stored);
    },
    reopen: async () => {
      const reopened = await openMailVaultBackup(
        await mailDemoApiService.getAccountVaultBackup(),
        input.accountUserId,
      );
      if (reopened.vault.publicKeyFingerprint !== fingerprint)
        throw new Error(
          "Your mail keys changed on another device. Reload Mail and try again.",
        );
      return reopened;
    },
    isConflict,
    isCurrent: () => getActiveE2eeSession() === session,
  });
}
