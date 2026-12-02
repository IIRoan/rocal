/** Only these secrets go in the keychain access group shared with the notification extension. */
import * as SecureStore from "expo-secure-store";
import Constants from "expo-constants";
import { Platform } from "react-native";
import type { TimeFormat } from "@workspace/calendar-core";

/** Must match `SharedKeychain` in plugins/notification-service-extension. */
export const NOTIFICATION_EXTENSION_ITEMS = {
  notificationKey: "notification_key",
  notificationKeys: "notification_keys_v2",
  legacyMailAuth: "mail_auth",
  mailPreviewAuth: "mail_preview_auth_v1",
  reminderFormat: "reminder_format",
} as const;

export type NotificationExtensionMailPreviewAuth = {
  apiBaseUrl: string;
  token: string;
  expiresAt: string;
};

let storageQueue = Promise.resolve();

function withStorage<T>(run: () => Promise<T>): Promise<T> {
  const operation = storageQueue.then(run);
  storageQueue = operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}

export function resolveNotificationExtensionOptions(input: {
  platform: string;
  extra: unknown;
}): SecureStore.SecureStoreOptions | null {
  if (
    input.platform !== "ios" ||
    !input.extra ||
    typeof input.extra !== "object"
  ) {
    return null;
  }
  const config = (input.extra as { notificationExtension?: unknown })
    .notificationExtension as
    { appGroup?: unknown; keychainService?: unknown } | undefined;
  if (
    typeof config?.appGroup !== "string" ||
    !config.appGroup ||
    typeof config.keychainService !== "string" ||
    !config.keychainService
  ) {
    return null;
  }
  return {
    accessGroup: config.appGroup,
    keychainService: config.keychainService,
    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  };
}

function sharedOptions(): SecureStore.SecureStoreOptions | null {
  return resolveNotificationExtensionOptions({
    platform: Platform.OS,
    extra: Constants.expoConfig?.extra,
  });
}

async function writeItem(
  key: string,
  value: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const options = sharedOptions();
  if (!options) {
    return;
  }
  await withStorage(async () => {
    if (!isCurrent()) return;
    const current = await SecureStore.getItemAsync(key, options);
    if (!isCurrent()) return;
    if (current !== value) {
      await SecureStore.setItemAsync(key, value, options);
      if (!isCurrent()) await SecureStore.deleteItemAsync(key, options);
    }
  });
}

/** Raw 32-byte notification key (base64url), never the account key. */
export async function writeNotificationExtensionKey(
  notificationKey: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  await writeItem(
    NOTIFICATION_EXTENSION_ITEMS.notificationKey,
    notificationKey,
    isCurrent,
  );
}

/** Only derived notification keys reach the extension, including one retired generation for pending reminders. */
export async function writeNotificationExtensionKeyRing(
  keys: string[],
  isCurrent: () => boolean = () => true,
): Promise<void> {
  await writeItem(
    NOTIFICATION_EXTENSION_ITEMS.notificationKeys,
    JSON.stringify(keys),
    isCurrent,
  );
}

/** The account's zone and 12/24-hour choice, so a reminder's start reads as it does in the app. */
export async function writeNotificationExtensionReminderFormat(
  format: {
    timeZone: string;
    timeFormat: TimeFormat;
  },
  isCurrent: () => boolean = () => true,
): Promise<void> {
  await writeItem(
    NOTIFICATION_EXTENSION_ITEMS.reminderFormat,
    JSON.stringify(format),
    isCurrent,
  );
}

export async function writeNotificationExtensionMailPreviewAuth(
  auth: NotificationExtensionMailPreviewAuth,
  isCurrent: () => boolean,
): Promise<void> {
  await writeItem(
    NOTIFICATION_EXTENSION_ITEMS.mailPreviewAuth,
    JSON.stringify(auth),
    isCurrent,
  );
}

export async function clearNotificationExtensionMailPreviewAuth(): Promise<void> {
  const options = sharedOptions();
  if (options)
    await withStorage(() =>
      SecureStore.deleteItemAsync(
        NOTIFICATION_EXTENSION_ITEMS.mailPreviewAuth,
        options,
      ),
    );
}

// TODO(release-engineering): Retire legacy-slot cleanup only after the native rollout gates in docs/post-quantum-migration.md.
export async function clearLegacyNotificationMailAuth(): Promise<void> {
  const options = sharedOptions();
  if (options)
    await withStorage(() =>
      SecureStore.deleteItemAsync(
        NOTIFICATION_EXTENSION_ITEMS.legacyMailAuth,
        options,
      ),
    );
}

export async function clearNotificationExtensionSecrets(): Promise<void> {
  const options = sharedOptions();
  if (!options) {
    return;
  }
  await withStorage(async () => {
    await Promise.all(
      Object.values(NOTIFICATION_EXTENSION_ITEMS).map((key) =>
        SecureStore.deleteItemAsync(key, options).catch(() => undefined),
      ),
    );
  });
}
