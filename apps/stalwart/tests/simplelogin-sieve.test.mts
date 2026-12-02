/** Offline checks that the SimpleLogin DATA-stage script in the plan stays safe. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { asRecord, asString, parseJsonUnknown, type JsonRecord } from "./probe-subject-search.mts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SIEVE = join(ROOT, "stalwart/sieve/solace-simplelogin.sieve");
const PLAN = join(ROOT, "stalwart/plan/30-mta.ndjson");

function planEntry(objectName: string): JsonRecord {
  for (const line of readFileSync(PLAN, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = asRecord(parseJsonUnknown(line), "plan line");
    if (entry.object === objectName) return entry;
  }
  throw new assert.AssertionError({ message: `${objectName} missing from 30-mta.ndjson` });
}

describe("SimpleLoginSieveTest", () => {
  it("plan contents match source", () => {
    const source = readFileSync(SIEVE, "utf8").trim();
    const script = asRecord(asRecord(planEntry("SieveSystemScript").value, "value")["solace-simplelogin"], "solace-simplelogin");
    assert.equal(script.isActive, true);
    assert.equal(asString(script.contents, "contents"), source, `plan is stale, set contents to:\n${JSON.stringify(source)}`);
  });

  it("markers are stripped before any condition", () => {
    const source = readFileSync(SIEVE, "utf8");
    const firstIf = source.indexOf("\nif ");
    assert.ok(firstIf >= 0);
    for (const header of ["X-Solace-SimpleLogin", "X-Solace-Original-From"]) {
      const idx = source.indexOf(`deleteheader "${header}";`);
      assert.ok(idx >= 0 && idx < firstIf, `deleteheader ${header} must precede first if`);
    }
  });

  it("script only runs for inbound smtp", () => {
    const stage = planEntry("MtaStageData");
    assert.equal(stage["@type"], "update");
    assert.deepEqual(asRecord(stage.value, "value").script, {
      else: "false",
      match: { "0": { if: "local_port == 25", then: "'solace-simplelogin'" } },
    });
  });
});
