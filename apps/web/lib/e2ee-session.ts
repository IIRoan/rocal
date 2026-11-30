import { setEncryptionAccountVersion } from "@workspace/calendar-core";
import { getAccountKeyVersion } from "@workspace/e2ee";
import { bindMailSendOwner } from "@workspace/calendar-core";

export interface ActiveE2eeSession {
  userId: string;
  deviceId: string;
  accountKey: CryptoKey;
  blindIndexKey: CryptoKey;
  activatedAt: Date;
}

let activeE2eeSession: ActiveE2eeSession | null = null;
const listeners = new Set<() => void>();

export function subscribeActiveE2eeSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActiveE2eeSession(): ActiveE2eeSession | null {
  return activeE2eeSession;
}

export function setActiveE2eeSession(session: ActiveE2eeSession): void {
  bindMailSendOwner(session.userId);
  setEncryptionAccountVersion(
    session ? getAccountKeyVersion(session.accountKey) : 0,
  );
  activeE2eeSession = session;
  for (const listener of listeners) listener();
}

export function clearActiveE2eeSession(): void {
  bindMailSendOwner(null);
  setEncryptionAccountVersion(0);
  activeE2eeSession = null;
  for (const listener of listeners) listener();
}

export function hasActiveE2eeSession(): boolean {
  return activeE2eeSession !== null;
}
