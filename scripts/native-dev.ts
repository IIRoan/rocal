#!/usr/bin/env bun

import { createLogger } from "@workspace/logger";
import { spawn } from "bun";

const log = createLogger("native:dev");

function normalizeUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

const tunnelUrl = process.env.CLOUDFLARED_PUBLIC_URL?.trim();
if (!tunnelUrl) {
  log.error("Set CLOUDFLARED_PUBLIC_URL to your own development tunnel URL.");
  process.exit(1);
}
const publicUrl = normalizeUrl(tunnelUrl);
const expoArgs = process.argv.slice(2);
const hasClientFlag =
  expoArgs.includes("--dev-client") || expoArgs.includes("--go");
const resolvedExpoArgs = hasClientFlag
  ? expoArgs
  : ["--dev-client", ...expoArgs];

const env = {
  ...process.env,
  APP_VARIANT: process.env.APP_VARIANT || "development",
  EXPO_PUBLIC_API_URL: publicUrl,
  EXPO_PUBLIC_APP_URL: publicUrl,
  PASSKEY_ORIGIN: process.env.PASSKEY_ORIGIN?.trim() || publicUrl,
};

log.info(`Using APP_VARIANT=${env.APP_VARIANT}`);
log.info(`Forcing EXPO_PUBLIC_API_URL to ${env.EXPO_PUBLIC_API_URL}`);
log.info(`Forcing EXPO_PUBLIC_APP_URL to ${env.EXPO_PUBLIC_APP_URL}`);
log.info(`Forcing PASSKEY_ORIGIN to ${env.PASSKEY_ORIGIN}`);

const expoCommand = [
  process.execPath,
  "x",
  "expo",
  "start",
  ...resolvedExpoArgs,
];
log.step(`Starting Expo with: ${expoCommand.join(" ")}`);

const expoProc = spawn(expoCommand, {
  cwd: process.cwd(),
  env,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});

let cleanedUp = false;
const cleanup = (): void => {
  if (cleanedUp) return;
  cleanedUp = true;
  expoProc.kill();
};

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    cleanup();
    process.exit(0);
  });
}

const code = await expoProc.exited;
process.exit(code);
