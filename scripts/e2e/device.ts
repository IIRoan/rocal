/** Boot an isolated iOS simulator or Android emulator and install both test apps. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { join } from "node:path";

import { APPS, directory, isMainModule, output, run, sleepMs, spawnManaged, unpack, type RunOptions } from "./common.ts";

export type DeviceDeps = {
  directory: () => string;
  run: (command: readonly string[], options?: RunOptions) => string;
  output: (command: readonly string[]) => string;
};

export const deviceDeps: DeviceDeps = {
  directory,
  run,
  output,
};

type SimRuntime = {
  version: string;
  identifier: string;
  isAvailable?: boolean;
  supportedDeviceTypes?: Array<{ name: string; identifier: string }>;
};

type SimList = {
  runtimes: SimRuntime[];
  devicetypes: Array<{ name: string; identifier: string }>;
};

function compareVersions(a: string, b: string): number {
  const partsA = a.split(".").map((part) => Number.parseInt(part, 10));
  const partsB = b.split(".").map((part) => Number.parseInt(part, 10));
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const diff = (partsA[i] ?? 0) - (partsB[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function ios(): void {
  const developer = process.env.DEVELOPER_DIR || deviceDeps.output(["xcode-select", "-p"]);
  const simulator = join(developer, "Applications/Simulator.app");
  const available = JSON.parse(deviceDeps.output(["xcrun", "simctl", "list", "-j"])) as SimList;
  let runtimes = available.runtimes.filter(
    (runtime) => runtime.isAvailable && runtime.identifier.includes(".SimRuntime.iOS-"),
  );
  const requested = process.env.SOLACE_E2E_IOS_RUNTIME;
  if (requested) {
    runtimes = runtimes.filter(
      (runtime) => runtime.version === requested || runtime.version.startsWith(`${requested}.`),
    );
  }
  if (runtimes.length === 0) {
    throw new Error("The configured iOS simulator runtime is not installed");
  }
  const runtime = runtimes.reduce((best, current) =>
    compareVersions(current.version, best.version) > 0 ? current : best,
  );
  const deviceTypes = runtime.supportedDeviceTypes ?? available.devicetypes;
  const models = new Map<string, string>();
  for (const model of deviceTypes) {
    if (model.name.startsWith("iPhone")) {
      models.set(model.name, model.identifier);
    }
  }
  const firstModel = models.values().next().value;
  if (!firstModel) {
    throw new Error(`iOS ${runtime.version} has no supported iPhone simulator model`);
  }
  const model = models.get("iPhone 17 Pro Max") ?? models.get("iPhone 18 Pro Max") ?? firstModel;
  console.log(`Creating ${model} on iOS ${runtime.version}`);
  const identifier = deviceDeps.output(["xcrun", "simctl", "create", "Solace E2E", model, runtime.identifier]);
  writeFileSync(join(deviceDeps.directory(), "private/device.json"), JSON.stringify({ id: identifier, platform: "ios" }));
  deviceDeps.run(["defaults", "write", "com.apple.iphonesimulator", "ConnectHardwareKeyboard", "-bool", "false"]);
  deviceDeps.run(["xcrun", "simctl", "boot", identifier]);
  deviceDeps.run(["xcrun", "simctl", "bootstatus", identifier, "-b"]);
  // Xcode 27 replaced Simulator.app with Device Hub; a headless simulator has no host keyboard to disconnect.
  if (existsSync(simulator) && statSync(simulator).isDirectory()) {
    deviceDeps.run([
      "open",
      "-a",
      simulator,
      "--args",
      "-CurrentDeviceUDID",
      identifier,
      "-ConnectHardwareKeyboard",
      "NO",
    ]);
  }
  deviceDeps.run(["xcrun", "simctl", "ui", identifier, "appearance", "light"]);
  for (const app of APPS) {
    deviceDeps.run(["xcrun", "simctl", "install", identifier, join(deviceDeps.directory(), `binaries/${app}.app`)]);
  }
}

function assertPortFree(port: number): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.close((err) => (err ? reject(err) : resolvePromise()));
    });
  });
}

export async function android(): Promise<void> {
  for (const port of [5580, 5581]) {
    await assertPortFree(port);
  }
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? "";
  const sdkmanager = join(sdk, "cmdline-tools/latest/bin/sdkmanager");
  const avdmanager = join(sdk, "cmdline-tools/latest/bin/avdmanager");
  const image = "system-images;android-36;google_apis;x86_64";
  deviceDeps.run([sdkmanager, image, "platform-tools", "emulator"], { quietStdout: true });
  const avdHome = join(deviceDeps.directory(), "private/android/avd");
  mkdirSync(avdHome, { recursive: true });
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    ANDROID_AVD_HOME: avdHome,
    ANDROID_USER_HOME: join(deviceDeps.directory(), "private/android"),
  };
  deviceDeps.run(
    [avdmanager, "create", "avd", "--force", "--name", "solace-e2e", "--package", image, "--device", "pixel_6"],
    { input: "no\n", env: environment },
  );
  const emulator = join(sdk, "emulator/emulator");
  const child = spawnManaged(
    "emulator",
    [
      emulator,
      "-avd",
      "solace-e2e",
      "-port",
      "5580",
      "-no-window",
      "-no-audio",
      "-no-boot-anim",
      "-no-snapshot",
      "-gpu",
      "swiftshader",
      "-memory",
      "2048",
      "-cores",
      "2",
      "-camera-back",
      "none",
      "-camera-front",
      "none",
    ],
    environment,
  );
  const identifier = "emulator-5580";
  const adb = [join(sdk, "platform-tools/adb"), "-s", identifier];
  const deadline = Date.now() + 240_000;
  let booted = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      const log = readFileSync(join(deviceDeps.directory(), "private/emulator.log"), "utf8");
      for (const line of log.split(/\r?\n/).slice(-80)) {
        if (/\b(ERROR|FATAL|PANIC)\s*[|:]/.test(line)) {
          console.log(line);
        }
      }
      throw new Error(`The isolated Android emulator exited with status ${child.exitCode ?? child.signalCode}`);
    }
    const result = spawnSync(adb[0], [...adb.slice(1), "shell", "getprop", "sys.boot_completed"], { encoding: "utf8" });
    if ((result.stdout ?? "").trim() === "1") {
      booted = true;
      break;
    }
    await sleepMs(2000);
  }
  if (!booted) {
    throw new Error("Android emulator did not boot");
  }
  writeFileSync(join(deviceDeps.directory(), "private/device.json"), JSON.stringify({ id: identifier, platform: "android" }));
  for (const scale of ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"]) {
    deviceDeps.run([...adb, "shell", "settings", "put", "global", scale, "1"]);
  }
  // Maestro reads rendered mail through accessibility as the reader switches WebViews.
  deviceDeps.run([...adb, "shell", "echo '_ --force-renderer-accessibility=complete' > /data/local/tmp/webview-command-line"]);
  deviceDeps.run([...adb, "reverse", "tcp:4001", "tcp:4001"]);
  deviceDeps.run([...adb, "reverse", "tcp:59000", "tcp:59000"]);
  for (const app of APPS) {
    deviceDeps.run([...adb, "install", "-r", join(deviceDeps.directory(), `binaries/${app}.apk`)]);
  }
}

if (isMainModule(import.meta.url)) {
  const platform = process.argv[2];
  const tool = await unpack("maestro", "maestro");
  writeFileSync(join(directory(), "private/maestro-path"), tool);
  if (platform === "ios") {
    ios();
  } else {
    await android();
  }
}
