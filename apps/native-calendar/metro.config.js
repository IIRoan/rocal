const { getDefaultConfig } = require("expo/metro-config");
const path = require("path");

/** @type {import('expo/metro-config').MetroConfig} */
const config = getDefaultConfig(__dirname);

const defaultResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === "openpgp") {
    return {
      type: "sourceFile",
      filePath: path.resolve(
        __dirname,
        "../../packages/native-core/src/lib/openpgp-hermes.js",
      ),
    };
  }
  if (
    moduleName === "crypto" &&
    (platform === "ios" || platform === "android")
  ) {
    return context.resolveRequest(
      context,
      "react-native-quick-crypto",
      platform,
    );
  }
  if (defaultResolveRequest) {
    return defaultResolveRequest(context, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
