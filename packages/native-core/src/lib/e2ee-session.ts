import { setEncryptionAccountVersion } from "@workspace/calendar-core";
import { getAccountKeyVersion } from "@workspace/e2ee";
/** Module-level mirror of the E2EE session so non-React modules can seal data. */
export interface ActiveE2eeSession {
  userId: string;
  deviceId: string;
  accountKey: CryptoKey;
  blindIndexKey: CryptoKey;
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

export function setActiveE2eeSession(session: ActiveE2eeSession | null): void {
  setEncryptionAccountVersion(
    session ? getAccountKeyVersion(session.accountKey) : 0,
  );
  activeE2eeSession = session;
  for (const listener of listeners) listener();
}
