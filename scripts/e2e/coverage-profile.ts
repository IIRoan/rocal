/** Choose smoke or full native E2E coverage from the event, requested profile, and git diff. */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

import { REPO, isMainModule } from "./common.ts";

export const FULL_PATHS = [
  "apps/backend/*",
  "apps/stalwart/*",
  "crates/*",
  "xtask/*",
  "packages/e2ee/*",
  "packages/api-contracts/*",
  "packages/calendar-client/*",
  "packages/runtime/*",
  "packages/native-core/src/lib/*",
  "packages/native-core/*.ts",
  "packages/native-core/*.cts",
  "packages/native-core/*.cjs",
  "packages/native-core/src/providers/*",
  "packages/native-core/src/components/navigationguard.tsx",
  "packages/calendar-core/src/user-settings-preferences*",
  "packages/native-core/plugins/*",
  "apps/native-*/src/lib/*",
  "apps/native-*/app/_layout.tsx",
  "apps/native-*/*.json",
  "apps/native-*/app.config.*",
  "apps/native-*/babel.config.*",
  "apps/native-*/metro.config.*",
  "scripts/e2e/*",
  "e2e/*",
  ".github/workflows/native-e2e*",
  "patches/*",
  ".cargo/*",
  "*.json",
  "bun.lock",
  "cargo.*",
  "rust-toolchain.toml",
  ".bun-version",
  ".node-version",
  "babel.config.cts",
] as const;

export const SENSITIVE_NAMES = [
  "auth",
  "e2ee",
  "encrypt",
  "crypto",
  "password",
  "passkey",
  "session",
  "recovery",
  "mail-key",
  "mail-pgp",
  "mail-trust",
  "mail-vault",
  "account-key",
  "sealed",
  "sign-in",
  "sign-out",
] as const;

export function fnmatchCase(value: string, pattern: string): boolean {
  let regex = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      regex += ".*";
    } else if (ch === "?") {
      regex += ".";
    } else if (ch === "[") {
      let j = i + 1;
      if (j < pattern.length && pattern[j] === "!") j++;
      if (j < pattern.length && pattern[j] === "]") j++;
      while (j < pattern.length && pattern[j] !== "]") j++;
      if (j >= pattern.length) {
        regex += "\\[";
      } else {
        let stuff = pattern.slice(i + 1, j).replace(/\\/g, "\\\\");
        if (stuff.startsWith("!")) stuff = `^${stuff.slice(1)}`;
        else if (stuff.startsWith("^")) stuff = `\\${stuff}`;
        regex += `[${stuff}]`;
        i = j;
      }
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  regex += "$";
  return new RegExp(regex, "s").test(value);
}

export type CoverageProfile = "smoke" | "full";

export function chooseProfile(
  event: string,
  requested: string,
  paths: readonly string[] | null | undefined,
): CoverageProfile {
  if (requested !== "auto" && requested !== "smoke" && requested !== "full") {
    throw new Error("Unknown native E2E profile");
  }
  if (event === "schedule") {
    return "full";
  }
  if (event === "workflow_dispatch" && requested !== "auto") {
    return requested;
  }
  if (event !== "workflow_dispatch" && requested !== "auto") {
    throw new Error("Only a manual dispatch can override native E2E coverage");
  }
  if ((event !== "pull_request" && event !== "push") || !paths || paths.length === 0) {
    return "full";
  }
  for (const path of paths) {
    const name = path.toLowerCase();
    if (
      FULL_PATHS.some((pattern) => fnmatchCase(name, pattern)) ||
      SENSITIVE_NAMES.some((part) => name.includes(part))
    ) {
      return "full";
    }
  }
  return "smoke";
}

export function changedPaths(
  event: string,
  payload: Record<string, unknown>,
  repo: string = REPO,
): string[] | null {
  let base: string;
  if (event === "pull_request") {
    base = "HEAD^1";
  } else if (event === "push") {
    const rawBefore = payload.before;
    if (typeof rawBefore !== "string" || !/^[0-9a-f]{40}$/.test(rawBefore) || rawBefore === "0".repeat(40)) {
      return null;
    }
    base = rawBefore;
  } else {
    return null;
  }
  const exists = spawnSync("git", ["cat-file", "-e", `${base}^{commit}`], {
    cwd: repo,
    stdio: "pipe",
  });
  if (exists.status !== 0) {
    return null;
  }
  // Include the deleted path when sensitive code is renamed into an ordinary directory.
  const diff = spawnSync("git", ["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (diff.error) throw diff.error;
  if (diff.status !== 0) {
    throw new Error(`git diff exited with status ${diff.status}`);
  }
  const buffer = Buffer.isBuffer(diff.stdout) ? diff.stdout : Buffer.from(diff.stdout ?? "");
  return buffer
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0);
}

export function main(): void {
  const event = process.env.GITHUB_EVENT_NAME;
  if (!event) throw new Error("GITHUB_EVENT_NAME is required");
  let requested = process.env.REQUESTED_PROFILE ?? "auto";
  if (process.env.FORCE_FULL === "true") {
    requested = "full";
  }
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) throw new Error("GITHUB_EVENT_PATH is required");
  const rawPayload: unknown = JSON.parse(readFileSync(eventPath, "utf8"));
  const payload =
    rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)
      ? (rawPayload as Record<string, unknown>)
      : {};
  const profile = chooseProfile(event, requested, changedPaths(event, payload));
  console.log(`Native E2E coverage: ${profile}`);
  const outputPath = process.env.GITHUB_OUTPUT;
  if (outputPath) {
    appendFileSync(outputPath, `profile=${profile}\n`);
  }
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(
      summaryPath,
      `Native E2E profile: **${profile}**. Nightly runs, sensitive changes and unavailable diffs use full coverage.\n`,
    );
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
