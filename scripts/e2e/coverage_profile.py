import fnmatch
import json
import os
from pathlib import Path
import re
import subprocess

from common import REPO


FULL_PATHS = (
    "apps/backend/*", "apps/stalwart/*", "crates/*", "xtask/*", "packages/e2ee/*",
    "packages/api-contracts/*", "packages/calendar-client/*", "packages/runtime/*", "packages/native-core/src/lib/*",
    "packages/native-core/*.cjs",
    "packages/native-core/src/providers/*", "packages/native-core/src/components/navigationguard.tsx",
    "packages/calendar-core/src/user-settings-preferences*",
    "packages/native-core/plugins/*", "apps/native-*/src/lib/*", "apps/native-*/app/_layout.tsx",
    "apps/native-*/*.json", "apps/native-*/app.config.*", "apps/native-*/babel.config.*", "apps/native-*/metro.config.*",
    "scripts/e2e/*", "e2e/*", ".github/workflows/native-e2e*", "patches/*", ".cargo/*",
    "*.json", "bun.lock", "cargo.*", "rust-toolchain.toml", ".bun-version", ".node-version", "babel.config.cts",
)
SENSITIVE_NAMES = ("auth", "e2ee", "encrypt", "crypto", "password", "passkey", "session", "recovery",
                   "mail-key", "mail-pgp", "mail-trust", "mail-vault", "account-key", "sealed", "sign-in", "sign-out")


def choose_profile(event, requested, paths):
    if requested not in ("auto", "smoke", "full"):
        raise ValueError("Unknown native E2E profile")
    if event == "schedule":
        return "full"
    if event == "workflow_dispatch" and requested != "auto":
        return requested
    if event != "workflow_dispatch" and requested != "auto":
        raise ValueError("Only a manual dispatch can override native E2E coverage")
    if event not in ("pull_request", "push") or not paths:
        return "full"
    for path in paths:
        name = path.lower()
        if any(fnmatch.fnmatchcase(name, pattern) for pattern in FULL_PATHS) or any(part in name for part in SENSITIVE_NAMES):
            return "full"
    return "smoke"


def changed_paths(event, payload, repo=REPO):
    if event == "pull_request":
        base = "HEAD^1"
    elif event == "push":
        base = payload.get("before", "")
        if not isinstance(base, str) or not re.fullmatch(r"[0-9a-f]{40}", base) or base == "0" * 40:
            return None
    else:
        return None
    exists = subprocess.run(["git", "cat-file", "-e", f"{base}^{{commit}}"], cwd=repo, capture_output=True, check=False)
    if exists.returncode != 0:
        return None
    # Include the deleted path when sensitive code is renamed into an ordinary directory.
    diff = subprocess.check_output(["git", "diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"], cwd=repo)
    return [path.decode() for path in diff.split(b"\0") if path]


def main():
    event = os.environ["GITHUB_EVENT_NAME"]
    requested = os.environ.get("REQUESTED_PROFILE", "auto")
    if os.environ.get("FORCE_FULL") == "true":
        requested = "full"
    payload = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    profile = choose_profile(event, requested, changed_paths(event, payload))
    print(f"Native E2E coverage: {profile}")
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
        output.write(f"profile={profile}\n")
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as summary:
        summary.write(f"Native E2E profile: **{profile}**. Nightly runs, sensitive changes and unavailable diffs use full coverage.\n")


if __name__ == "__main__":
    main()
