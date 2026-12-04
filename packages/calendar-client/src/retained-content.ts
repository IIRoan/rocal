import type { Schema } from "@workspace/api-contracts";
import {
  USER_SETTINGS_PREFERENCES_AAD,
  MAIL_SYNCED_SETTINGS_AAD,
  encryptedNameAad,
} from "@workspace/calendar-core";
import { parseEncryptedJsonPayload, type E2eeProvider } from "@workspace/e2ee";
import type { HttpClient } from "./http-client";

function aad(record: Schema<"RetainedContent">): string {
  switch (record.kind) {
    case "calendarName":
      return encryptedNameAad("calendar", record.encryptionKeyVersion);
    case "categoryName":
      return encryptedNameAad("category", record.encryptionKeyVersion);
    case "appSettings":
      return USER_SETTINGS_PREFERENCES_AAD;
    case "mailSettings":
      return MAIL_SYNCED_SETTINGS_AAD;
    case "recentContacts":
      return "recent-contacts:v1";
  }
}

/** A bounded batch resumes from committed ciphertext next launch; failures never replace a value with a placeholder. */
export async function resealRetainedContent(
  client: HttpClient,
  provider: E2eeProvider,
  providerCurrent: () => boolean,
): Promise<void> {
  const sessionCurrent = await provider.captureSessionGuard();
  const isCurrent = () => providerCurrent() && sessionCurrent();
  if (!isCurrent()) return;
  const report = await client.get<Schema<"RetainedContentInventory">>(
    "/api/e2ee/retained-content",
    { isCurrent },
  );
  if (report.accountKeyVersion !== 2) return;
  for (const record of report.batch) {
    if (!isCurrent()) return;
    await reseal(record).catch(() => undefined);
  }

  async function reseal(record: Schema<"RetainedContent">): Promise<void> {
    if (parseEncryptedJsonPayload(record.encryptedContent)?.version !== 1)
      return;
    const context = aad(record);
    const opened = await provider.decryptJson(record.encryptedContent, context);
    if (opened === null || opened === undefined || !isCurrent()) return;
    // Preserve the entire JSON value, including fields this client does not know.
    const sealed = await provider.encryptJson(opened, context);
    const encryptedContent = parseEncryptedJsonPayload(sealed);
    if (!isCurrent() || encryptedContent?.version !== 2) return;
    await client.put<Schema<"SuccessMessage">>(
      "/api/e2ee/retained-content",
      {
        kind: record.kind,
        id: record.id,
        encryptionKeyVersion: record.encryptionKeyVersion,
        expectedEncryptedContent: record.encryptedContent,
        encryptedContent: {
          version: encryptedContent.version,
          algorithm: encryptedContent.algorithm,
          iv: encryptedContent.iv,
          ciphertext: encryptedContent.ciphertext,
        },
      } satisfies Schema<"ResealRetainedContentRequest">,
      { isCurrent },
    );
  }
}
