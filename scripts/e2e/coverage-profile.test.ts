import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { changedPaths, chooseProfile } from "./coverage-profile.ts";

describe("Native E2E coverage profile", () => {
  it("routine changes use smoke on pull requests and pushes", () => {
    const paths = ["apps/native-calendar/src/components/calendar/EventRow.tsx", "packages/ui/src/button.tsx"];
    for (const event of ["pull_request", "push"]) {
      expect(chooseProfile(event, "auto", paths)).toBe("smoke");
    }
  });

  it("sensitive changes keep full coverage", () => {
    const sensitivePaths = [
      "apps/backend/src/db/migrations/new_migration.rs",
      "apps/backend/src/auth/password.rs",
      "apps/stalwart/Dockerfile",
      "crates/solace-api-types/src/mail.rs",
      "xtask/src/e2e.rs",
      "packages/e2ee/src/account-keyring.ts",
      "packages/calendar-client/src/calendar-api.ts",
      "packages/calendar-core/src/mail-key-continuity.ts",
      "packages/calendar-core/src/password-envelope.ts",
      "packages/native-core/src/providers/AuthProvider.tsx",
      "packages/native-core/src/lib/session.ts",
      "apps/native-mail/src/lib/mail/outgoing-message-crypto.ts",
      "apps/native-mail/app/(auth)/login.tsx",
      "apps/native-calendar/app/_layout.tsx",
      "apps/native-mail/app.config.ts",
      "bun.lock",
      "Cargo.toml",
      "apps/native-calendar/metro.config.cts",
      "packages/native-core/expo-config.ts",
      "packages/native-core/fingerprint.config.cts",
      "packages/runtime/src/index.ts",
      "patches/react-native.patch",
      "e2e/native/common/type.yaml",
      "scripts/e2e/run.ts",
      ".github/workflows/native-e2e-journeys.yml",
      "packages/native-core/plugins/notification-extension/index.ts",
    ];
    for (const path of sensitivePaths) {
      expect(chooseProfile("pull_request", "auto", [path])).toBe("full");
    }
  });

  it("nightly and default manual runs are full", () => {
    expect(chooseProfile("schedule", "auto", ["packages/ui/src/button.tsx"])).toBe("full");
    expect(chooseProfile("workflow_dispatch", "full", [])).toBe("full");
    expect(chooseProfile("workflow_dispatch", "auto", null)).toBe("full");
  });

  it("a manual smoke run can validate harness changes", () => {
    expect(chooseProfile("workflow_dispatch", "smoke", ["scripts/e2e/run.ts"])).toBe("smoke");
  });

  it("missing diffs and unknown events fail closed to full", () => {
    const cases: Array<[string, string[] | null]> = [
      ["pull_request", null],
      ["pull_request", []],
      ["push", null],
      ["unknown", []],
    ];
    for (const [event, paths] of cases) {
      expect(chooseProfile(event, "auto", paths)).toBe("full");
    }
    expect(() => chooseProfile("workflow_dispatch", "invalid", [])).toThrow("Unknown native E2E profile");
    expect(() => chooseProfile("pull_request", "smoke", ["packages/e2ee/src/keys.ts"])).toThrow(
      "Only a manual dispatch can override native E2E coverage",
    );
  });

  it("removed sensitive paths and multi-commit pushes are checked", () => {
    const repo = mkdtempSync(join(tmpdir(), "solace-coverage-profile-"));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.test",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.test",
      };
      const git = (...args: string[]): string => {
        const result = spawnSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed with ${result.status}`);
        return (result.stdout ?? "").trim();
      };

      git("init", "-q");
      const sensitive = join(repo, "packages/e2ee/key.ts");
      mkdirSync(dirname(sensitive), { recursive: true });
      writeFileSync(sensitive, "synthetic fixture");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-qm", "initial");
      const before = git("rev-parse", "HEAD");

      const moved = join(repo, "packages/ui/key.ts");
      mkdirSync(dirname(moved), { recursive: true });
      renameSync(sensitive, moved);
      git("add", "-A");
      git("-c", "commit.gpgsign=false", "commit", "-qm", "move");
      const prPaths = changedPaths("pull_request", {}, repo);
      expect(prPaths).toContain("packages/e2ee/key.ts");
      expect(chooseProfile("pull_request", "auto", prPaths)).toBe("full");

      writeFileSync(moved, "updated synthetic fixture");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-qm", "routine");
      const pushPaths = changedPaths("push", { before }, repo);
      expect(chooseProfile("push", "auto", pushPaths)).toBe("full");

      expect(changedPaths("push", { before: "0".repeat(40) }, repo)).toBeNull();
      expect(changedPaths("push", { before: "f".repeat(40) }, repo)).toBeNull();
      expect(changedPaths("push", { before: "--invalid" }, repo)).toBeNull();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
