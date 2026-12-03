#!/usr/bin/env node
/** Apply, snapshot, or diff Stalwart desired-state NDJSON using stalwart-cli only. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface PlanEntry {
  "@type": string;
  object: string;
  value?: Record<string, { name?: string; url?: string; description?: string } | null>;
}

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

const ROOT = join(import.meta.dirname, "..");
const { env } = process;
const planDir = env.STALWART_PLAN_DIR || join(ROOT, "stalwart/plan");
const typesFile = env.STALWART_TYPES_FILE || join(ROOT, "stalwart/types.txt");
const url = env.STALWART_URL || "https://mail.solace.onl";
const token = env.STALWART_TOKEN || env.STALWART_ADMIN_TOKEN || fail("STALWART_TOKEN or STALWART_ADMIN_TOKEN is required");
const domainId = env.STALWART_DOMAIN_ID || "b";

const usage = () => fail("usage: stalwart-plan.mts apply|dry-run|snapshot|drift|dns-publish [--write DIR]", 2);
const [command, flag, writeDir, ...extra] = process.argv.slice(2);
if (extra.length > 0 || (flag !== undefined && (flag !== "--write" || !writeDir))) usage();

const temp = mkdtempSync(join(tmpdir(), "stalwart-plan-"));
process.on("exit", () => rmSync(temp, { recursive: true, force: true }));

function cli(args: string[], stdout: "inherit" | "ignore" = "inherit") {
  const result = spawnSync("stalwart-cli", ["--url", url, "--api-key", token, ...args], {
    stdio: ["inherit", stdout, "inherit"],
  });
  // The error itself holds the arguments, and with them the token.
  if (result.error) fail(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function readPlan() {
  if (!existsSync(planDir)) fail(`missing plan dir: ${planDir}`);
  const files = readdirSync(planDir).filter((name) => name.endsWith(".ndjson")).sort();
  if (files.length === 0) fail(`no plan files in ${planDir}`);
  return files.map((name) => readFileSync(join(planDir, name), "utf8")).join("");
}

function apply(...options: string[]) {
  const file = join(temp, "plan.ndjson");
  writeFileSync(file, readPlan());
  cli(["apply", "--file", file, ...options]);
}

function snapshot(...options: string[]) {
  const types = readFileSync(typesFile, "utf8").split(/\s+/).filter(Boolean);
  const unresolved = "Tenant,Certificate,Account,DkimSignature,MtaRoute,PublicKey,Directory,Role";
  cli(["snapshot", ...types, "--allow-unresolved", unresolved, "--quiet", ...options]);
}

function objectNames(ndjson: string) {
  const entries: PlanEntry[] = ndjson.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
  const names = entries.flatMap(({ "@type": type, object, value }) => {
    const items = Object.entries(value ?? {}).map(([key, item]) => item?.name ?? item?.url ?? item?.description ?? key);
    return (type === "update" ? ["_singleton"] : items).map((name) => `  ${object} ${name}`);
  });
  return [...new Set(names)].sort();
}

switch (command) {
  case "apply":
    apply();
    cli(["create", "Action/ReloadSettings", "--json", "{}"], "ignore");
    break;
  case "dry-run":
    apply("--dry-run");
    break;
  case "snapshot":
    if (writeDir) {
      mkdirSync(writeDir, { recursive: true });
      snapshot("--output", `${writeDir}/snapshot.ndjson`);
      console.log(`wrote ${writeDir}/snapshot.ndjson`);
    } else {
      snapshot();
    }
    break;
  case "drift": {
    const file = join(temp, "live.ndjson");
    snapshot("--output", file);
    const live = objectNames(readFileSync(file, "utf8"));
    const want = objectNames(readPlan());
    const missing = want.filter((name) => !live.includes(name));
    const unmanaged = live.filter((name) => !want.includes(name));
    console.log(`plan objects: ${want.length}  live snapshot objects: ${live.length}`);
    if (missing.length > 0) console.log(["in plan, not in snapshot:", ...missing].join("\n"));
    if (unmanaged.length > 0) console.log(["in snapshot, not in plan (ok for unmanaged types):", ...unmanaged].join("\n"));
    if (missing.length > 0) process.exitCode = 1;
    else console.log("no missing plan objects in live snapshot");
    break;
  }
  case "dns-publish": {
    const due = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const fields = [
      `domainId=${domainId}`,
      'updateRecords={"dkim":true,"dmarc":true,"tlsRpt":true,"srv":true}',
      `status={"@type":"Pending","due":"${due}"}`,
    ];
    cli(["create", "Task/DnsManagement", ...fields.flatMap((field) => ["--field", field])]);
    break;
  }
  default:
    usage();
}
