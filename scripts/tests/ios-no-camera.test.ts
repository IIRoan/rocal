import { describe, expect, it } from "bun:test";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Apple rejects uploads whose native code can request camera or microphone access without a purpose string, and we declare neither.
const CAPTURE_API = /AVCaptureDevice|requestRecordPermission/;
const root = join(import.meta.dir, "../..");

describe("iOS native capture APIs", () => {
  it("contains no camera or microphone capture APIs across autolinked iOS sources", () => {
    // Every installed module counts, since Expo autolinks modules the apps never list directly.
    const files = globSync(
      [
        "node_modules/**/{ios,apple}/**/*.{swift,m,mm,h}",
        "packages/native-core/plugins/**/*.{swift,m,mm,h}",
      ],
      { cwd: root },
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(join(root, file), "utf8"), `${file} can request camera or microphone access`).not.toMatch(
        CAPTURE_API,
      );
    }
  });
});
