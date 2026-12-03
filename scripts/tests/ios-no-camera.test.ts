import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Apple rejects uploads whose native code can request camera or microphone access without a purpose string, and we declare neither.
const CAPTURE_API = /AVCaptureDevice|requestRecordPermission/;
const root = path.join(import.meta.dir, "../..");

test("no autolinked iOS source can request camera or microphone access", () => {
  // Every installed module counts, since Expo autolinks modules the apps never list directly.
  const files = [
    "node_modules/**/{ios,apple}/**/*.{swift,m,mm,h}",
    "packages/native-core/plugins/**/*.{swift,m,mm,h}",
  ].flatMap((pattern) => [...new Bun.Glob(pattern).scanSync(root)]);
  assert.ok(files.length > 0, "no iOS sources found; run bun install first");
  for (const file of files) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(root, file), "utf8"),
      CAPTURE_API,
      `${file} can request camera or microphone access`,
    );
  }
});
