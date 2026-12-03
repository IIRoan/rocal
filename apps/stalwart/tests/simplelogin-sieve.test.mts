/** Offline checks that the SimpleLogin DATA-stage script in the plan stays safe. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { planEntry, ROOT } from "./gate-helpers.mts";

const PLAN = "30-mta.ndjson";
const SOURCE = readFileSync(join(ROOT, "stalwart/sieve/solace-simplelogin.sieve"), "utf8");

describe("SimpleLoginSieveTest", () => {
  it("plan contents match source", () => {
    const { value } = planEntry<Record<string, { isActive: boolean; contents: string }>>(PLAN, "SieveSystemScript");
    const script = value["solace-simplelogin"];
    const source = SOURCE.trim();
    assert.equal(script.isActive, true);
    assert.equal(script.contents, source, `plan is stale, set contents to:\n${JSON.stringify(source)}`);
  });

  it("markers are stripped before any condition", () => {
    const firstIf = SOURCE.indexOf("\nif ");
    for (const header of ["X-Solace-SimpleLogin", "X-Solace-Original-From"]) {
      const position = SOURCE.indexOf(`deleteheader "${header}";`);
      assert.ok(position >= 0 && position < firstIf, header);
    }
  });

  it("script only runs for inbound smtp", () => {
    const stage = planEntry<{ script: unknown }>(PLAN, "MtaStageData");
    assert.equal(stage["@type"], "update");
    assert.deepEqual(stage.value.script, {
      else: "false",
      match: { "0": { if: "local_port == 25", then: "'solace-simplelogin'" } },
    });
  });
});
