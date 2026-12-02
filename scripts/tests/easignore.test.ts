import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// EAS uploads by .easignore alone, so a pattern added only to a .gitignore (say, a new secret) would be uploaded.
const root = join(import.meta.dir, "../..");

function patterns(file: string): string[] {
  return readFileSync(join(root, file), "utf8")
    .split("\n")
    .map((line) => line.trim().replace(/\/$/, ""))
    .filter((line) => Boolean(line) && !line.startsWith("#"));
}

describe("easignore", () => {
  it("covers every pattern ignored by root and native .gitignore files", () => {
    const easignore = new Set(patterns(".easignore"));
    for (const [file, prefix] of [
      [".gitignore", ""],
      ["apps/native-calendar/.gitignore", "/apps/native-*/"],
      ["apps/native-mail/.gitignore", "/apps/native-*/"],
      ["packages/native-core/.gitignore", "/packages/native-core/"],
    ] as const) {
      for (const pattern of patterns(file)) {
        expect(
          easignore.has(pattern) || easignore.has(prefix + pattern),
          `${file} ignores "${pattern}" but .easignore does not`,
        ).toBe(true);
      }
    }
  });
});
