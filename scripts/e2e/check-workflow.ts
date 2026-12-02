/** Validate E2E GitHub Actions workflows with checksum-pinned actionlint. */
import { join } from "node:path";

import { REPO, findMatchingEntries, isMainModule, run, unpack } from "./common.ts";

if (isMainModule(import.meta.url)) {
  const tool = await unpack("actionlint", "actionlint");
  const workflowsDir = join(REPO, ".github/workflows");
  const nativeWorkflows = findMatchingEntries(
    workflowsDir,
    (name) => name.startsWith("native-e2e") && name.endsWith(".yml"),
  );
  run([tool, ...nativeWorkflows, join(workflowsDir, "web-e2e.yml")]);
}
