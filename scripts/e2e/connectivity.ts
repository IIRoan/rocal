/** Android emulator connectivity checks and reverse port forwarding repair. */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { backendPid, waitUrl } from "./common.ts";

export const HEALTH_URL = "http://127.0.0.1:4001/api/health";
// The apps reach the disposable API and the S3 mock through these two reverse mappings only.
export const REQUIRED_PORTS = [4001, 59000] as const;
const DEVICE_STATES = new Set(["device", "offline", "unauthorized"]);

export type CommandResult = {
  status: number | null;
  stdout: string;
};

export type ConnectivityDeps = {
  exec: (command: readonly string[], timeoutMs: number) => CommandResult | null;
  waitUrl: (url: string, seconds: number) => Promise<void>;
};

export const connectivityDeps: ConnectivityDeps = {
  exec: (command, timeoutMs) => {
    const result = spawnSync(command[0], command.slice(1), {
      encoding: "utf8",
      timeout: timeoutMs,
    });
    if (result.error) return null;
    return { status: result.status, stdout: result.stdout ?? "" };
  },
  waitUrl: (url, seconds) => waitUrl(url, {}, seconds),
};

export type ConnectivityStatus = {
  backendAlive: boolean;
  hostHealthy: boolean | null;
  deviceState: string;
  reverse: Record<string, boolean>;
  reverseRestored?: boolean;
};

export function adb(device: string, args: readonly string[], seconds = 15): CommandResult | null {
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  const tool = sdk ? join(sdk, "platform-tools/adb") : "adb";
  return connectivityDeps.exec([tool, "-s", device, ...args], seconds * 1000);
}

export async function hostHealthy(): Promise<boolean> {
  try {
    await connectivityDeps.waitUrl(HEALTH_URL, 10);
    return true;
  } catch {
    return false;
  }
}

export function backendAlive(): boolean {
  try {
    return backendPid((pid) => connectivityDeps.exec(["ps", "-p", String(pid), "-o", "args="], 15_000)?.stdout ?? "") !== null;
  } catch {
    return false;
  }
}

export function deviceState(device: string): string {
  const completed = adb(device, ["get-state"]);
  if (completed === null || completed.status !== 0) return "unavailable";
  const state = completed.stdout.trim();
  return DEVICE_STATES.has(state) ? state : "unknown";
}

export function mappedPorts(device: string): Set<number> {
  const completed = adb(device, ["reverse", "--list"]);
  if (completed === null || completed.status !== 0) return new Set();
  const ports = new Set<number>();
  for (const line of completed.stdout.split(/\r?\n/)) {
    // Each line ends with the device-side and host-side sockets; what precedes them differs between adb versions.
    const match = /(?:^|\s)tcp:(4001|59000)\s+tcp:(4001|59000)$/.exec(line.trim());
    if (match && match[1] === match[2]) {
      ports.add(Number(match[1]));
    }
  }
  return ports;
}

/** Fixed booleans and states only; adb output, logs and response bodies never leave this module. */
export async function observe(device: string, backendExpected = true): Promise<ConnectivityStatus> {
  const ports = mappedPorts(device);
  return {
    backendAlive: backendAlive(),
    // A journey that suspends the backend on purpose has no health to report.
    hostHealthy: backendExpected ? await hostHealthy() : null,
    deviceState: deviceState(device),
    reverse: Object.fromEntries(REQUIRED_PORTS.map((port) => [String(port), ports.has(port)])),
  };
}

export function failureReason(status: ConnectivityStatus, backendExpected = true): string | null {
  if (backendExpected && !(status.backendAlive && status.hostHealthy)) {
    return "backend-unavailable";
  }
  if (status.deviceState !== "device") {
    return "device-unavailable";
  }
  if (!Object.values(status.reverse).every(Boolean)) {
    return "device-forwarding-missing";
  }
  return null;
}

/** Re-issues a required mapping that is gone, then reports what is true now and why a journey cannot start. */
export async function prepare(
  device: string,
  backendExpected = true,
): Promise<[ConnectivityStatus, string | null]> {
  const mapped = mappedPorts(device);
  const missing = REQUIRED_PORTS.filter((port) => !mapped.has(port));
  for (const port of missing) {
    adb(device, ["reverse", `tcp:${port}`, `tcp:${port}`]);
  }
  const status = await observe(device, backendExpected);
  status.reverseRestored = missing.length > 0 && missing.every((port) => status.reverse[String(port)]);
  return [status, failureReason(status, backendExpected)];
}
