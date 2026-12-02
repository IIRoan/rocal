// Install native WebCrypto before Expo Router loads any route; OpenPGP.js 6 reads WebCrypto at evaluation.
declare function require(id: string): Record<string, () => void>;

require("@workspace/native-core/lib/install-native-crypto");
require("@workspace/native-core/lib/push-notification-handler").registerForegroundPushNotificationHandler();
require("@workspace/native-core/lib/boot-heal").healAuthStorageAtBoot();
require("expo-router/entry");
