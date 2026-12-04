const fs = require("node:fs/promises") as typeof import("node:fs/promises");
const cryptoPolicy =
  require("../../../calendar-core/src/crypto-policy.json") as typeof import("../../../calendar-core/src/crypto-policy.json");

/** Render the same notification extension source for Expo and the Swift security scan. */
async function notificationServiceSource() {
  const swift = await fs.readFile(
    require.resolve("./NotificationService.swift"),
    "utf8",
  );
  const { aesGcm, notification } = cryptoPolicy;
  return `${swift}\nprivate enum SolaceCryptoPolicy {\n  static let keyBytes = ${aesGcm.keyBits / 8}\n  static let ivBytes = ${aesGcm.ivBytes}\n  static let tagBytes = ${aesGcm.tagBits / 8}\n  static let notificationVersion = ${JSON.stringify(notification.wireVersion)}\n}\n`;
}

module.exports = notificationServiceSource;
