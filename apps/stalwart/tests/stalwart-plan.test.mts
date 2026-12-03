import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";

import { ROOT } from "./gate-helpers.mts";

const PLAN_DIR = join(ROOT, "stalwart/plan");
const PLAN = readdirSync(PLAN_DIR).sort().map((name) => readFileSync(join(PLAN_DIR, name), "utf8")).join("");
const TARGET = ["--url", "https://mail.solace.onl", "--api-key", "test-token"];

/** Stands in for stalwart-cli: records its arguments and the plan it was handed, and answers snapshots with LIVE. */
const STUB = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const option = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const plan = option("--file") && readFileSync(option("--file"), "utf8");
appendFileSync(process.env.CALLS, JSON.stringify({ args, plan }) + "\\n");
if (option("--output")) writeFileSync(option("--output"), process.env.LIVE);
process.exit(Number(process.env.STATUS));
`;

function run(t: TestContext, args: string[], env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "stalwart-plan-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const name of ["bin", "tmp"]) mkdirSync(join(dir, name));
  writeFileSync(join(dir, "bin/stalwart-cli"), STUB, { mode: 0o755 });
  writeFileSync(join(dir, "calls"), "");
  const result = spawnSync(process.execPath, [join(ROOT, "scripts/stalwart-plan.mts"), ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: join(dir, "bin"),
      TMPDIR: join(dir, "tmp"),
      CALLS: join(dir, "calls"),
      LIVE: PLAN,
      STATUS: "0",
      STALWART_ADMIN_TOKEN: "test-token",
      ...env,
    },
  });
  const calls: { args: string[]; plan?: string }[] = readFileSync(join(dir, "calls"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(readdirSync(join(dir, "tmp")), [], "temporary files are removed");
  return { ...result, calls, dir };
}

describe("StalwartPlanTests", () => {
  it("apply sends every plan file in order, then reloads the settings", (t) => {
    const { status, calls } = run(t, ["apply"]);
    assert.equal(status, 0);
    assert.deepEqual(calls[0].args.slice(0, -1), [...TARGET, "apply", "--file"]);
    assert.equal(calls[0].plan, PLAN);
    assert.deepEqual(calls[1].args, [...TARGET, "create", "Action/ReloadSettings", "--json", "{}"]);
    assert.equal(calls.length, 2);
  });

  it("a refused plan is not followed by a reload", (t) => {
    const { status, calls } = run(t, ["apply"], { STATUS: "3" });
    assert.equal(status, 3);
    assert.equal(calls.length, 1);
  });

  it("dry-run never applies or reloads", (t) => {
    const { status, calls } = run(t, ["dry-run"]);
    assert.equal(status, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.at(-1), "--dry-run");
  });

  it("snapshot writes into the chosen directory", (t) => {
    const { status, stdout, dir } = run(t, ["snapshot", "--write", "out/dir"]);
    assert.equal(status, 0);
    assert.equal(stdout, "wrote out/dir/snapshot.ndjson\n");
    assert.equal(readFileSync(join(dir, "out/dir/snapshot.ndjson"), "utf8"), PLAN);
  });

  it("drift fails only for plan objects missing from the server", (t) => {
    const extra = '{"@type":"create","object":"Extra","value":{"a":{"name":"named"},"b":{"url":"linked"},"c":{}}}\n';
    const otherSettings = PLAN.replace(/^.*"object":"Http".*$/m, '{"@type":"update","object":"Http","value":{"a":1}}');
    const unmanaged = run(t, ["drift"], { LIVE: otherSettings + extra });
    assert.equal(unmanaged.status, 0);
    assert.match(unmanaged.stdout, /unmanaged types\):\n {2}Extra c\n {2}Extra linked\n {2}Extra named\nno missing plan objects/);

    const missing = run(t, ["drift"], { LIVE: extra });
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /^in plan, not in snapshot:\n {2}AcmeProvider /m);
    assert.doesNotMatch(missing.stdout, /no missing plan objects/);
  });

  it("dns-publish asks for the managed records of the chosen domain", (t) => {
    const { status: exit, calls } = run(t, ["dns-publish"], { STALWART_DOMAIN_ID: "z" });
    assert.equal(exit, 0);
    const records = 'updateRecords={"dkim":true,"dmarc":true,"tlsRpt":true,"srv":true}';
    const expected = [...TARGET, "create", "Task/DnsManagement", "--field", "domainId=z", "--field", records, "--field"];
    assert.deepEqual(calls[0].args.slice(0, -1), expected);
    const status = calls[0].args.at(-1) ?? "";
    assert.match(status, /^status=\{"@type":"Pending","due":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ"\}$/);
  });

  it("rejects bad arguments and a missing token without calling the server", (t) => {
    const invalid = [[], ["unknown"], ["drift", "--nope"], ["snapshot", "--write"], ["snapshot", "--write", "a", "b"]];
    for (const args of invalid) {
      const { status, calls } = run(t, args);
      assert.deepEqual({ status, calls }, { status: 2, calls: [] }, args.join(" "));
    }
    const { status, stderr, calls } = run(t, ["apply"], { STALWART_ADMIN_TOKEN: "" });
    assert.deepEqual({ status, calls }, { status: 1, calls: [] });
    assert.equal(stderr, "STALWART_TOKEN or STALWART_ADMIN_TOKEN is required\n");
  });

  it("never prints the token when stalwart-cli is missing", (t) => {
    const { status, stderr } = run(t, ["dry-run"], { PATH: "/nonexistent" });
    assert.equal(status, 1);
    assert.match(stderr, /ENOENT/);
    assert.doesNotMatch(stderr, /test-token/);
  });
});
