/** Reads the settings plan and the API key of the CronJob that applies it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Operation<T> = { "@type": string; object: string; value: T };

export const CONFIG_DIR = join(import.meta.dirname, "../../../.zeabur/solace-mail/stalwart-config");

export function readPlan<T = Record<string, Record<string, unknown>>>(): Operation<T>[] {
  return readFileSync(join(CONFIG_DIR, "plan.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

/** Returns the first operation on an object in the plan. */
export function planEntry<T>(object: string): Operation<T> {
  const entry = readPlan<T>().find((operation) => operation.object === object);
  if (!entry) throw new Error(`${object} missing from the plan`);
  return entry;
}

/** The key an administrator creates for the CronJob, without its secret. */
export function readApiKey(): { permissions: { "@type": string; permissions: Record<string, boolean> } } {
  return JSON.parse(readFileSync(join(CONFIG_DIR, "api-key.json"), "utf8"));
}
