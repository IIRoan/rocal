/** Claude Code `PostToolBatch` hook: scans the changed files with React Doctor and returns its findings to the agent. */
import { existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const REACT_DOCTOR = join(ROOT, "node_modules/.bin/react-doctor");
const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit", "ApplyPatch"];

const batch: { tool_calls: { tool_name: string }[] } = await Bun.stdin.json();
if (batch.tool_calls.some((call) => EDIT_TOOLS.includes(call.tool_name)) && existsSync(REACT_DOCTOR)) {
  const scan = Bun.spawnSync([REACT_DOCTOR, "--verbose", "--scope", "changed", "--blocking", "warning", "--no-score"], {
    cwd: ROOT,
    stderr: "pipe",
  });
  const output = `${scan.stdout}${scan.stderr}`.trim();
  if (!scan.success && output) {
    const additionalContext = `React Doctor found issues in the changed files. Review this output and fix the regressions before finishing. For confirmed issues that cannot be fixed now, create GitHub issues with the rule, file/line, confidence, impact, and proposed fix.\n\n${output}`;
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolBatch", additionalContext } }));
  }
}
