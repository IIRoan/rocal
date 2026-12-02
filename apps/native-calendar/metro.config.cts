import type { MetroConfig } from "expo/metro-config";

const path = require("node:path") as typeof import("node:path");
const { getDefaultConfig } = require("expo/metro-config") as typeof import("expo/metro-config");

const config: MetroConfig = getDefaultConfig(__dirname);

const openpgpHermesShim = path.resolve(
  __dirname,
  "../../packages/native-core/src/lib/openpgp-hermes.ts",
);

const defaultResolveRequest = config.resolver?.resolveRequest;
config.resolver = {
  ...config.resolver,
  resolveRequest: (context, moduleName, platform) => {
    if (moduleName === "openpgp") {
      return {
        type: "sourceFile",
        filePath: openpgpHermesShim,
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
  },
};

module.exports = config;
