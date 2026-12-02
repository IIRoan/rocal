import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const rustShared = new Set([
  "crates/solace-api-tests/Cargo.toml", ".dockerignore", "Cargo.toml", "Cargo.lock", "xtask/Cargo.toml",
  "packages/calendar-ics/src/windows-zones.json",
]);
export const stalwartFiles = new Set([
  ".dockerignore", "Dockerfile", "scripts/install-stalwart.sh", "scripts/healthcheck.sh",
  "stalwart/cli-schema.json", "stalwart/cli-schema.latest",
]);

export function affected(paths: Iterable<string>) {
  const result = new Set<string>();
  for (const path of paths) {
    if (rustShared.has(path) || path.startsWith("crates/solace-api-types/")) {
      result.add("api").add("notifications");
    } else if (path === "apps/backend/src/main.rs" || path === "apps/backend/Dockerfile") {
      result.add("api");
    } else if (path.startsWith("apps/backend/src/") || ["apps/backend/Cargo.toml", "apps/backend/build.rs"].includes(path)) {
      result.add("api").add("notifications");
    } else if (path.startsWith("apps/notifications/")) {
      const relative = path.slice("apps/notifications/".length);
      if (["Dockerfile", "Cargo.toml", "build.rs"].includes(relative) || relative.startsWith("src/")) result.add("notifications");
    } else if (path.startsWith("apps/stalwart/")) {
      const relative = path.slice("apps/stalwart/".length);
      if (stalwartFiles.has(relative) || relative.startsWith("stalwart/plan/")) result.add("stalwart");
    }
  }
  return result;
}

function ancestor(before: string, after: string) {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", before, after], { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status === 0;
}

function main(before: string, head: string, path: string) {
  const exists = existsSync(path);
  const state: { data: Record<string, string>; [key: string]: unknown } = exists ? JSON.parse(readFileSync(path, "utf8")) : {
    apiVersion: "v1", kind: "ConfigMap",
    metadata: { name: "solace-release-requests", namespace: "solace-gitops" },
    data: { sourceRevision: before },
  };
  const baseline = state.data.sourceRevision;
  if (exists && ancestor(head, baseline)) {
    console.info("The release planner has already processed this revision.");
    return;
  }
  if (!ancestor(baseline, head)) throw Error("The release baseline is outside the protected branch history.");
  const raw = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", baseline, head], { encoding: "utf8" });
  const components = [...affected(raw.split("\0"))].sort();
  if (!components.length && exists) {
    console.info("No production image inputs changed.");
    return;
  }
  state.data.sourceRevision = head;
  for (const component of components) state.data[component] = head;
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
  console.info("Requested images:", components.join(", ") || "none");
}

if ((import.meta as ImportMeta & { main: boolean }).main) main(process.argv[2], process.argv[3], process.argv[4]);
