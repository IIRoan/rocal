import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFingerprintAsync } from "expo/fingerprint";

const require = createRequire(import.meta.url);
const root = join(import.meta.dir, "../..");

async function checkApp(app: "calendar" | "mail"): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "solace-fingerprint-"));
  try {
    const nativeModule = join(directory, "node_modules/solace-fingerprint-native");
    await mkdir(join(nativeModule, "ios"), { recursive: true });
    const expoPkgPath = require.resolve("expo/package.json");
    const expoPkg = JSON.parse(readFileSync(expoPkgPath, "utf8")) as { version: string };
    await symlink(dirname(expoPkgPath), join(directory, "node_modules/expo"));
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify({
        name: "solace-fingerprint-fixture",
        dependencies: {
          expo: expoPkg.version,
          "solace-fingerprint-native": "1.0.0",
        },
      }),
    );
    await writeFile(join(nativeModule, "package.json"), JSON.stringify({ name: "solace-fingerprint-native", version: "1.0.0" }));
    await writeFile(
      join(nativeModule, "expo-module.config.json"),
      JSON.stringify({ platforms: ["apple"], apple: { modules: ["FixtureModule"] } }),
    );
    await writeFile(join(nativeModule, "ios/Fixture.podspec"), 'Pod::Spec.new do |s|\n s.name = "Fixture"\nend\n');
    const nativeSource = join(nativeModule, "ios/Fixture.swift");
    await writeFile(nativeSource, "let value = 1\n");
    const appConfig = {
      expo: {
        name: "Fixture",
        slug: "fixture",
        version: "1.0.6",
        runtimeVersion: { policy: "appVersion" },
      },
    };
    const configPath = join(directory, "app.json");
    await writeFile(configPath, JSON.stringify(appConfig));
    const fingerprintConfig = join(root, `apps/native-${app}/fingerprint.config.js`);
    if (existsSync(fingerprintConfig)) {
      await writeFile(join(directory, "fingerprint.config.js"), `module.exports = require(${JSON.stringify(fingerprintConfig)});\n`);
    }
    const options = { platforms: ["ios" as const], silent: true };
    const initial = await createFingerprintAsync(directory, options);
    appConfig.expo.version = "1.0.7";
    await writeFile(configPath, JSON.stringify(appConfig));
    const versionChanged = await createFingerprintAsync(directory, options);
    expect(versionChanged.hash, `${app}: an appVersion runtime change must build a new binary`).not.toBe(initial.hash);

    await writeFile(nativeSource, "let value = 2\n");
    const nativePatched = await createFingerprintAsync(directory, options);
    expect(nativePatched.hash, `${app}: a native patch must build a new binary`).not.toBe(versionChanged.hash);

    await writeFile(join(directory, "index.ts"), "export const value = 1;\n");
    const jsOnly = await createFingerprintAsync(directory, options);
    expect(jsOnly.hash, `${app}: JavaScript-only changes stay eligible for OTA`).toBe(nativePatched.hash);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("native Expo fingerprint", () => {
  it.each(["calendar", "mail"] as const)(
    "%s rebuilds on version changes and native patches but not JS-only edits",
    async (app) => {
      await checkApp(app);
    },
  );
});
