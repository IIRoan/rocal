/** Shared helpers for isolated native and web end-to-end harnesses. */
import { spawn, spawnSync, type ChildProcess, type SpawnSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import toolsManifest from "./tools.json" with { type: "json" };

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const APPS = ["calendar", "mail"] as const;
export type AppName = (typeof APPS)[number];

export function isMainModule(metaUrl: string): boolean {
  return Boolean(process.argv[1] && resolve(process.argv[1]) === fileURLToPath(metaUrl));
}

export function directory(): string {
  const value = process.env.SOLACE_E2E_DIR ?? "";
  const resolved = resolve(value);
  if (process.env.SOLACE_E2E !== "1" || !value || basename(resolved) !== "solace-e2e") {
    throw new Error("Set SOLACE_E2E=1 and SOLACE_E2E_DIR to an isolated solace-e2e directory");
  }
  mkdirSync(resolved, { recursive: true });
  const privateDir = join(resolved, "private");
  mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  chmodSync(privateDir, 0o700);
  mkdirSync(join(resolved, "artifacts"), { recursive: true });
  return resolved;
}

export type RunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  captureStdout?: boolean;
  quietStdout?: boolean;
  timeoutMs?: number;
};

export function run(command: readonly string[], options: RunOptions = {}): string {
  const [executable, ...args] = command;
  const stdio: SpawnSyncOptions["stdio"] = options.captureStdout
    ? ["pipe", "pipe", "inherit"]
    : options.quietStdout
      ? ["pipe", "ignore", "inherit"]
      : ["pipe", "inherit", "inherit"];
  const result = spawnSync(executable, args, {
    cwd: options.cwd ?? REPO,
    env: options.env,
    input: options.input,
    encoding: "utf8",
    stdio,
    timeout: options.timeoutMs,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status ?? "signal"}): ${executable}`);
  }
  return typeof result.stdout === "string" ? result.stdout : "";
}

export function output(command: readonly string[], cwd?: string): string {
  return run(command, { cwd, captureStdout: true }).trim();
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export async function download(name: string): Promise<string> {
  if (!(name in toolsManifest)) {
    throw new Error(`Unknown tool specification: ${name}`);
  }
  const spec = (toolsManifest as Record<string, { url: string; sha256: string }>)[name];
  const parsedUrl = new URL(spec.url);
  if (parsedUrl.protocol !== "https:") {
    throw new Error(`Tool download URL must use https: ${name}`);
  }
  const toolsDir = join(directory(), "private/tools");
  mkdirSync(toolsDir, { recursive: true });
  const target = join(toolsDir, basename(parsedUrl.pathname));
  try {
    const existing = readFileSync(target);
    if (createHash("sha256").update(existing).digest("hex") === spec.sha256) {
      return target;
    }
    rmSync(target, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }
  const stagingDir = mkdtempSync(join(toolsDir, ".download-"));
  const tempFile = join(stagingDir, basename(parsedUrl.pathname));
  try {
    run(["curl", "-fsSL", "--retry", "3", "--max-time", "120", "-o", tempFile, "--", parsedUrl.href]);
    const digest = createHash("sha256").update(readFileSync(tempFile)).digest("hex");
    if (digest !== spec.sha256) {
      throw new Error(`Checksum mismatch for ${name}`);
    }
    renameSync(tempFile, target);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
  return target;
}

function listFilesRecursive(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function assertArchiveEntriesSafe(entries: string[], destination: string): void {
  const destRoot = resolve(destination);
  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (isAbsolute(entry) || !isWithinDirectory(destRoot, resolve(destRoot, entry))) {
      throw new Error("Unsafe tool archive path");
    }
  }
}

export async function unpack(name: string, executable: string): Promise<string> {
  const archive = await download(name);
  const destination = join(dirname(archive), name);
  mkdirSync(destination, { recursive: true });
  const header = readFileSync(archive).subarray(0, 4);
  const isZip = header.length >= 2 && header[0] === 0x50 && header[1] === 0x4b;
  if (isZip) {
    const listing = output(["unzip", "-Z1", archive]);
    assertArchiveEntriesSafe(listing.split(/\r?\n/), destination);
    run(["unzip", "-oq", archive, "-d", destination]);
  } else {
    const listing = output(["tar", "-tf", archive]);
    assertArchiveEntriesSafe(listing.split(/\r?\n/), destination);
    run(["tar", "-xf", archive, "-C", destination]);
  }
  const matches = listFilesRecursive(destination).filter((file) => basename(file) === executable);
  if (matches.length !== 1) {
    throw new Error(`Could not locate ${executable}`);
  }
  chmodSync(matches[0], 0o755);
  return matches[0];
}

export type PsRunner = (pid: number) => string;

export function defaultPsArgs(pid: number): string {
  const result = spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" });
  return result.stdout ?? "";
}

export function backendPid(psArgs: PsRunner = defaultPsArgs): number | null {
  const pid = Number.parseInt(readFileSync(join(directory(), "private/backend.pid"), "utf8").trim(), 10);
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const command = psArgs(pid);
  return command.includes("xtask e2e serve") ? pid : null;
}

export function spawnManaged(name: string, command: readonly string[], environment?: NodeJS.ProcessEnv): ChildProcess {
  const privateDir = join(directory(), "private");
  const logFd = openSync(join(privateDir, `${name}.log`), "a");
  const [executable, ...args] = command;
  try {
    const child = spawn(executable, args, {
      cwd: REPO,
      env: environment,
      stdio: ["ignore", logFd, logFd],
      detached: true,
    });
    child.unref();
    if (child.pid === undefined) {
      throw new Error(`Failed to spawn ${name}`);
    }
    writeFileSync(
      join(privateDir, `${name}.process.json`),
      JSON.stringify({ pid: child.pid, command: [...command] }),
    );
    return child;
  } finally {
    closeSync(logFd);
  }
}

export function stopManaged(name: string): void {
  const manifest = join(directory(), `private/${name}.process.json`);
  let rawManifest: string;
  try {
    rawManifest = readFileSync(manifest, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  const recorded = JSON.parse(rawManifest) as { pid: number; command: string[] };
  const pid = recorded.pid;
  const argsOutput = defaultPsArgs(pid);
  if (pid > 1 && recorded.command.every((arg) => argsOutput.includes(arg))) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Process group already exited.
    }
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
      sleepSync(200);
    }
  }
  unlinkSync(manifest);
}

export async function waitUrl(url: string, headers: Record<string, string> = {}, seconds = 120): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
      if (response.status === 200) return;
    } catch {
      // Service is not listening yet.
    }
    await sleepMs(1000);
  }
  throw new Error(`Local test service did not become ready: ${url}`);
}

export function findMatchingEntries(dir: string, predicate: (name: string, fullPath: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((name) => join(dir, name))
    .filter((full) => predicate(basename(full), full));
}

export function walkFiles(dir: string, predicate: (fullPath: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkFiles(full, predicate));
    } else if (predicate(full)) {
      results.push(full);
    }
  }
  return results;
}
