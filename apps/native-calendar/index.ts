// Install native WebCrypto before Expo Router loads any route; require keeps evaluation order without ESM hoisting.
declare function require(id: string): Record<string, () => void>;

require("@workspace/native-core/lib/install-native-crypto");
require("@workspace/native-core/lib/push-notification-handler").registerForegroundPushNotificationHandler();
require("@workspace/native-core/lib/boot-heal").healAuthStorageAtBoot();
require("expo-router/entry");
