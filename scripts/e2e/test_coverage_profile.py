import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from coverage_profile import changed_paths, choose_profile


class CoverageProfileTests(unittest.TestCase):
    def test_routine_changes_use_smoke_on_pull_requests_and_pushes(self):
        paths = ["apps/native-calendar/src/components/calendar/EventRow.tsx", "packages/ui/src/button.tsx"]
        for event in ("pull_request", "push"):
            self.assertEqual(choose_profile(event, "auto", paths), "smoke")

    def test_sensitive_changes_keep_full_coverage(self):
        for path in (
            "apps/backend/src/db/migrations/new_migration.rs", "apps/backend/src/auth/password.rs",
            "apps/stalwart/Dockerfile", "crates/solace-api-types/src/mail.rs", "xtask/src/e2e.rs",
            "packages/e2ee/src/account-keyring.ts", "packages/calendar-client/src/calendar-api.ts",
            "packages/calendar-core/src/mail-key-continuity.ts", "packages/calendar-core/src/password-envelope.ts",
            "packages/native-core/src/providers/AuthProvider.tsx", "packages/native-core/src/lib/session.ts",
            "apps/native-mail/src/lib/mail/outgoing-message-crypto.ts", "apps/native-mail/app/(auth)/login.tsx",
            "apps/native-calendar/app/_layout.tsx", "apps/native-mail/app.config.ts", "bun.lock", "Cargo.toml",
            "apps/native-calendar/metro.config.cjs", "packages/native-core/expo-config.cjs", "packages/runtime/src/index.ts",
            "patches/react-native.patch", "e2e/native/common/type.yaml", "scripts/e2e/run.py",
            ".github/workflows/native-e2e-journeys.yml", "packages/native-core/plugins/notification-extension/index.ts",
        ):
            with self.subTest(path=path):
                self.assertEqual(choose_profile("pull_request", "auto", [path]), "full")

    def test_nightly_and_default_manual_runs_are_full(self):
        self.assertEqual(choose_profile("schedule", "auto", ["packages/ui/src/button.tsx"]), "full")
        self.assertEqual(choose_profile("workflow_dispatch", "full", []), "full")
        self.assertEqual(choose_profile("workflow_dispatch", "auto", None), "full")

    def test_a_manual_smoke_run_can_validate_harness_changes(self):
        self.assertEqual(choose_profile("workflow_dispatch", "smoke", ["scripts/e2e/run.py"]), "smoke")

    def test_missing_diffs_and_unknown_events_fail_closed_to_full(self):
        for event, paths in (("pull_request", None), ("pull_request", []), ("push", None), ("unknown", [])):
            self.assertEqual(choose_profile(event, "auto", paths), "full")
        with self.assertRaises(ValueError):
            choose_profile("workflow_dispatch", "invalid", [])
        with self.assertRaises(ValueError):
            choose_profile("pull_request", "smoke", ["packages/e2ee/src/keys.ts"])

    def test_removed_sensitive_paths_and_multi_commit_pushes_are_checked(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            env = {**os.environ, "GIT_AUTHOR_NAME": "Fixture", "GIT_AUTHOR_EMAIL": "fixture@example.test",
                   "GIT_COMMITTER_NAME": "Fixture", "GIT_COMMITTER_EMAIL": "fixture@example.test"}

            def git(*args):
                return subprocess.check_output(["git", *args], cwd=repo, env=env, stderr=subprocess.DEVNULL).decode().strip()

            git("init", "-q")
            sensitive = repo / "packages/e2ee/key.ts"
            sensitive.parent.mkdir(parents=True)
            sensitive.write_text("synthetic fixture")
            git("add", ".")
            git("-c", "commit.gpgsign=false", "commit", "-qm", "initial")
            before = git("rev-parse", "HEAD")
            moved = repo / "packages/ui/key.ts"
            moved.parent.mkdir(parents=True)
            sensitive.rename(moved)
            git("add", "-A")
            git("-c", "commit.gpgsign=false", "commit", "-qm", "move")
            paths = changed_paths("pull_request", {}, repo)
            self.assertIn("packages/e2ee/key.ts", paths)
            self.assertEqual(choose_profile("pull_request", "auto", paths), "full")
            moved.write_text("updated synthetic fixture")
            git("add", ".")
            git("-c", "commit.gpgsign=false", "commit", "-qm", "routine")
            paths = changed_paths("push", {"before": before}, repo)
            self.assertEqual(choose_profile("push", "auto", paths), "full")
            self.assertIsNone(changed_paths("push", {"before": "0" * 40}, repo))
            self.assertIsNone(changed_paths("push", {"before": "f" * 40}, repo))
            self.assertIsNone(changed_paths("push", {"before": "--invalid"}, repo))


if __name__ == "__main__":
    unittest.main()
