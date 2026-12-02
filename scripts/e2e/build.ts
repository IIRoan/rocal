/** Build, fingerprint, refresh, and restore isolated native E2E binaries. */
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

import {
  APPS,
  REPO,
  directory,
  findMatchingEntries,
  isMainModule,
  isWithinDirectory,
  run,
  type AppName,
  type RunOptions,
} from "./common.ts";

export type Platform = "ios" | "android";

export type BuildDeps = {
  run: (command: readonly string[], options?: RunOptions) => string;
  capture: (command: readonly string[], cwd: string) => string;
};

export const buildDeps: BuildDeps = {
  run: (command, options) => run(command, options),
  capture: (command, cwd) => run(command, { cwd, captureStdout: true }),
};

function findHermesc(dir: string): string | null {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findHermesc(full);
      if (nested) return nested;
    } else if (full.endsWith("/destroot/bin/hermesc") || full.endsWith("\\destroot\\bin\\hermesc")) {
      return full;
    }
  }
  return null;
}

export function keepNativeLayer(project: string, built: string, app: AppName): void {
  // The bytecode must come from the hermesc this app's Hermes VM was built with, or launch fails.
  const hermesc = findHermesc(join(project, "ios/Pods/hermes-engine"));
  if (!hermesc) {
    throw new Error("The iOS build has no hermesc to cache with its native layer");
  }
  const layer = join(directory(), `native/${app}`);
  rmSync(layer, { recursive: true, force: true });
  mkdirSync(layer, { recursive: true });
  cpSync(built, join(layer, `${app}.app`), { recursive: true, verbatimSymlinks: true });
  copyFileSync(hermesc, join(layer, "hermesc"));
}

export function buildApps(platform: Platform, appNames: readonly AppName[]): void {
  const binaries = join(directory(), "binaries");
  mkdirSync(binaries, { recursive: true });
  for (const app of appNames) {
    const project = join(REPO, `apps/native-${app}`);
    buildDeps.run(["bunx", "expo", "prebuild", "--platform", platform, "--clean", "--no-install"], { cwd: project });
    if (platform === "ios") {
      buildDeps.run(["pod", "install"], { cwd: join(project, "ios") });
      const workspaces = findMatchingEntries(join(project, "ios"), (name) => name.endsWith(".xcworkspace"));
      if (workspaces.length !== 1) {
        throw new Error("Expected one generated iOS workspace");
      }
      const workspace = workspaces[0];
      const scheme = basename(workspace, ".xcworkspace");
      const derived = join(directory(), `private/build-${app}`);
      buildDeps.run(
        [
          "xcodebuild",
          "-workspace",
          workspace,
          "-scheme",
          scheme,
          "-configuration",
          "Release",
          "-sdk",
          "iphonesimulator",
          "-destination",
          "generic/platform=iOS Simulator",
          "-derivedDataPath",
          derived,
          "CODE_SIGN_IDENTITY=-",
          "CODE_SIGN_STYLE=Manual",
          "DEVELOPMENT_TEAM=",
          "PROVISIONING_PROFILE_SPECIFIER=",
          "ONLY_ACTIVE_ARCH=YES",
          "-quiet",
        ],
        { cwd: project },
      );
      const apps = findMatchingEntries(join(derived, "Build/Products/Release-iphonesimulator"), (name) =>
        name.endsWith(".app"),
      );
      if (apps.length !== 1) {
        throw new Error("Expected one release simulator app");
      }
      cpSync(apps[0], join(binaries, `${app}.app`), { recursive: true, verbatimSymlinks: true });
      keepNativeLayer(project, apps[0], app);
    } else {
      const environment: NodeJS.ProcessEnv = {
        ...process.env,
        GRADLE_OPTS: '-Dorg.gradle.jvmargs="-Xmx4g -XX:MaxMetaspaceSize=1g" -Dorg.gradle.daemon=false',
      };
      buildDeps.run(
        [join(project, "android/gradlew"), "assembleRelease", "-PreactNativeArchitectures=x86_64", "--max-workers=2"],
        { cwd: join(project, "android"), env: environment },
      );
      const apks = findMatchingEntries(join(project, "android/app/build/outputs/apk/release"), (name) =>
        name.endsWith(".apk"),
      );
      if (apks.length !== 1) {
        throw new Error("Expected one release APK");
      }
      copyFileSync(apks[0], join(binaries, `${app}.apk`));
    }
    console.log(`Built ${app}: release ${platform} binary against the isolated loopback API`);
  }
}

export function fingerprint(platform: Platform, app: AppName): string {
  const project = join(REPO, `apps/native-${app}`);
  const cli = buildDeps
    .capture(["node", "-p", "require.resolve('expo-updates/bin/cli.js', {paths: [process.cwd()]})"], project)
    .trim();
  const parsed = JSON.parse(buildDeps.capture(["node", cli, "fingerprint:generate", "--platform", platform], project)) as {
    hash: string;
  };
  return parsed.hash;
}

/** Rebuild only the Hermes bundle and assets into the cached native app, as Expo's Xcode bundle phase does. */
export function refreshJavascript(app: AppName): void {
  const project = join(REPO, `apps/native-${app}`);
  const layer = join(directory(), `native/${app}`);
  const target = join(directory(), `binaries/${app}.app`);
  const staging = join(directory(), `private/bundle-${app}`);
  for (const dir of [target, staging]) {
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(join(directory(), "binaries"), { recursive: true });
  mkdirSync(staging, { recursive: true });
  cpSync(join(layer, `${app}.app`), target, { recursive: true, verbatimSymlinks: true });
  const entryLines = buildDeps
    .capture(["node", "-e", "require('expo/scripts/resolveAppEntry')", project, "ios", "absolute"], project)
    .trim()
    .split(/\r?\n/);
  const entry = entryLines[entryLines.length - 1];
  const cli = buildDeps
    .capture(["node", "-p", "require.resolve('@expo/cli', {paths: [require.resolve('expo/package.json')]})"], project)
    .trim();
  buildDeps.run(
    [
      "node",
      cli,
      "export:embed",
      "--entry-file",
      entry,
      "--platform",
      "ios",
      "--dev",
      "false",
      "--reset-cache",
      "--bundle-output",
      join(staging, "main.jsbundle"),
      "--assets-dest",
      target,
      "--minify",
      "false",
    ],
    { cwd: project },
  );
  buildDeps.run([
    join(layer, "hermesc"),
    "-emit-binary",
    "-O",
    "-out",
    join(target, "main.jsbundle"),
    join(staging, "main.jsbundle"),
  ]);
  buildDeps.run([
    "codesign",
    "--force",
    "--sign",
    "-",
    "--preserve-metadata=identifier,entitlements,flags",
    "--timestamp=none",
    target,
  ]);
  console.log(`Refreshed ${app}: new JavaScript bundle in the cached native app`);
}

export function restoreBinaries(platform: Platform): void {
  const root = directory();
  const binaries = join(root, "binaries");
  mkdirSync(binaries, { recursive: true });
  const archives = findMatchingEntries(join(root, "private/binary-archives"), (name) => name.endsWith(".tar.gz"));
  if (archives.length === 0) {
    throw new Error("No native build archives were downloaded");
  }
  for (const archive of archives) {
    const entries = run(["tar", "-tzf", archive], { captureStdout: true }).split(/\r?\n/);
    for (const rawEntry of entries) {
      const entry = rawEntry.trim();
      if (!entry) continue;
      if (isAbsolute(entry) || !isWithinDirectory(binaries, resolve(binaries, entry))) {
        throw new Error("Unsafe native build archive path");
      }
    }
    run(["tar", "-xzf", archive, "-C", binaries]);
  }
  const extension = platform === "ios" ? "app" : "apk";
  if (APPS.some((app) => !existsSync(join(binaries, `${app}.${extension}`)))) {
    throw new Error("The native build did not produce both Calendar and Mail");
  }
}

function isPlatform(value: string | undefined): value is Platform {
  return value === "ios" || value === "android";
}

function isAppName(value: string | undefined): value is AppName {
  return value === "calendar" || value === "mail";
}

if (isMainModule(import.meta.url)) {
  const [, , target, arg2, arg3] = process.argv;
  if (target === "fingerprint") {
    if (process.argv.length !== 5 || !isPlatform(arg2) || !isAppName(arg3)) {
      throw new Error("Choose a platform and calendar or mail to fingerprint");
    }
    console.log(fingerprint(arg2, arg3));
  } else if (target === "refresh") {
    if (process.argv.length !== 4 || !isAppName(arg2)) {
      throw new Error("Choose calendar or mail to refresh");
    }
    refreshJavascript(arg2);
  } else if (target === "restore") {
    if (process.argv.length !== 4 || !isPlatform(arg2)) {
      throw new Error("Choose the ios or android archives to restore");
    }
    restoreBinaries(arg2);
  } else {
    if (!isPlatform(target)) {
      throw new Error("Choose ios, android or restore");
    }
    let apps: readonly AppName[] = APPS;
    if (arg2 !== undefined) {
      if (!isAppName(arg2)) throw new Error("Choose calendar or mail");
      apps = [arg2];
    }
    buildApps(target, apps);
  }
}
