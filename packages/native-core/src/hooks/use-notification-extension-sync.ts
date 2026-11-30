import { useEffect } from "react";
import { AppState, Platform } from "react-native";
import { useAuth } from "../providers/AuthProvider";
import { useE2ee } from "../providers/E2eeProvider";
import { useUserTimeFormat } from "./use-user-time-format";
import { useUserTimezone } from "./use-user-timezone";
import { getNativeExpoOrigin } from "../lib/api";
import { API_BASE_URL } from "../lib/constants";
import {
  clearNotificationExtensionSecrets,
  writeNotificationExtensionKey,
  writeNotificationExtensionKeyRing,
  writeNotificationExtensionMailAuth,
  writeNotificationExtensionReminderFormat,
} from "../lib/notification-extension-store";
import { exportNotificationKeyRing } from "../lib/notification-title-crypto";
import { getSessionCookieAsync } from "../lib/session-cookie";

async function syncMailAuth(isCurrent: () => boolean): Promise<void> {
  const cookie = await getSessionCookieAsync();
  if (!cookie || !isCurrent()) {
    return;
  }
  await writeNotificationExtensionMailAuth({
    apiBaseUrl: API_BASE_URL,
    cookie,
    origin: getNativeExpoOrigin() || null,
  });
}

/** Which secrets an app's notification extension needs; share nothing more than its pushes require. */
export interface NotificationExtensionSecrets {
  /** Session cookie so the extension can fetch sender and subject for mail pushes. */
  mailAuth: boolean;
  /** Notification key so the extension can decrypt reminder titles, with the account's time zone and format for their start. */
  notificationKey: boolean;
}

/** Keeps the notification extension's shared-keychain secrets in step with the session, cleared on sign-out. */
export function useNotificationExtensionSync({
  mailAuth,
  notificationKey,
}: NotificationExtensionSecrets): void {
  const { isAuthenticated, isLoading, user } = useAuth();
  const { isEnabled, isReady, runWithAccountKey } = useE2ee();
  const timeZone = useUserTimezone();
  const timeFormat = useUserTimeFormat();

  useEffect(() => {
    if (Platform.OS !== "ios" || isLoading) {
      return;
    }
    if (!isAuthenticated) {
      // repo-rules-allow async-promise-handling: clearNotificationExtensionSecrets catches every delete internally.
      void clearNotificationExtensionSecrets();
      return;
    }
    if (!mailAuth) {
      return;
    }

    let cancelled = false;
    const isCurrent = () => !cancelled;
    void syncMailAuth(isCurrent).catch(() => undefined);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void syncMailAuth(isCurrent).catch(() => undefined);
      }
    });
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [isAuthenticated, isLoading, mailAuth, user?.id]);

  useEffect(() => {
    if (
      !notificationKey ||
      Platform.OS !== "ios" ||
      !isAuthenticated ||
      !isReady ||
      !isEnabled
    ) {
      return;
    }
    let cancelled = false;
    void runWithAccountKey(async (accountKey) => {
      const keys = await exportNotificationKeyRing(accountKey);
      const current = keys[0];
      if (!cancelled && current) {
        await writeNotificationExtensionKeyRing(keys);
        if (!cancelled) await writeNotificationExtensionKey(current);
      }
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    isAuthenticated,
    isEnabled,
    isReady,
    notificationKey,
    runWithAccountKey,
    user?.id,
  ]);

  useEffect(() => {
    if (!notificationKey || Platform.OS !== "ios" || !isAuthenticated) {
      return;
    }
    void writeNotificationExtensionReminderFormat({
      timeZone,
      timeFormat,
    }).catch(() => undefined);
  }, [isAuthenticated, notificationKey, timeFormat, timeZone]);
}
