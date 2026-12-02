/** Execute native Maestro user journeys, classify failures, and publish privacy-safe evidence. */
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { APPS, REPO, backendPid, directory, isMainModule, isWithinDirectory, type AppName } from "./common.ts";
import {
  observe as defaultObserveConnectivity,
  prepare as defaultPrepareConnectivity,
  type ConnectivityStatus,
} from "./connectivity.ts";

export const CALENDAR_START = ["01-authentication", "02-calendar-management"] as const;
export const CONVERSATION_JOURNEYS = new Set([
  "07-conversation-first-message",
  "08-conversation-replies",
  "09-conversation-reader",
]);
// Each smoke profile creates the state its existing persistence checks require.
export const SMOKE_CALENDAR: ReadonlyArray<readonly [AppName, string]> = [["calendar", "smoke/03-events"]];
export const SMOKE_MAIL: ReadonlyArray<readonly [AppName, string]> = [
  ["mail", "01-unlock-and-draft"],
  ["mail", "smoke/02-delivery-and-reader"],
  ["mail", "07-conversation-first-message"],
  ["mail", "sign-out"],
];
export const SMOKE: Record<"" | AppName, ReadonlyArray<readonly [AppName, string]>> = {
  calendar: [["calendar", "smoke/01-authentication"], ...SMOKE_CALENDAR],
  mail: [["calendar", "smoke/01-authentication"], ...SMOKE_MAIL],
  "": [["calendar", "smoke/01-authentication"], ...SMOKE_CALENDAR, ...SMOKE_MAIL],
};

// Maestro 2.12.0's iOS driver startup and per-call timeout classes, and the fixed call names its DriverTimeout message can carry.
const STARTUP_TIMEOUT_CLASS = "xcuitest.installer.LocalXCTestInstaller$IOSDriverTimeoutException";
const CALL_TIMEOUT_CLASS = "maestro.MaestroException$DriverTimeout";
const DRIVER_CALLS = new Set([
  "deviceInfo",
  "eraseText",
  "inputText",
  "isDarkModeEnabled",
  "isKeyboardVisible",
  "isScreenStatic",
  "longPress",
  "pressKey",
  "setDarkMode",
  "setLocation",
  "setOrientation",
  "setPermissions",
  "snapshot",
  "swipe",
  "takeScreenshot",
  "tap",
]);
// Maestro 2.12.0 flushes its session log per record (`HH:mm:ss.SSS [LEVEL] logger.method: message`); these loggers and markers are fixed in its source.
const LOG_RECORD = /^\d\d:\d\d:\d\d\.\d{3} \[ *[A-Z]+\] (\S+)\.[^.\s:]+: /;
const INSTALLER_LOGGER = "xcuitest.installer.LocalXCTestInstaller";
const INSTALLER_MARKERS: Record<string, string> = {
  runnerAlreadyRunning: "UI Test runner already running, returning",
  runnerInstallStarted: "[Start] Install XCUITest runner on ",
  runnerInstallDone: "[Done] Install XCUITest runner on ",
  xcodebuildStarted: "[Start] Running XcUITest with `xcodebuild test-without-building`",
  xcodebuildDone: "[Done] Running XcUITest with `xcodebuild test-without-building`",
  driverResponded: "[Done] Perform XCUITest driver status check on ",
};
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

export class MaestroTimeoutError extends Error {
  readonly command: readonly string[];
  readonly timeoutSeconds: number;

  constructor(command: readonly string[], timeoutSeconds: number) {
    super(`Command timed out after ${timeoutSeconds}s`);
    this.name = "MaestroTimeoutError";
    this.command = command;
    this.timeoutSeconds = timeoutSeconds;
  }
}

export class MaestroInterruptedError extends Error {
  constructor() {
    super("Maestro run interrupted");
    this.name = "MaestroInterruptedError";
  }
}

export class JourneyAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JourneyAbortError";
  }
}

export type JourneyResult = {
  app: string;
  name: string;
  passed: boolean;
  seconds: number;
  reason?: string | null;
  deviceForwardingRestored?: boolean;
};

export type FailureDetails = {
  reason: string | null;
  exceptionType: string | null;
  command: string | null;
  step: number | null;
  assertionTarget: string | null;
  exitCode: number | null;
  commandDurationMs: number | null;
  msSincePreviousTap: number | null;
  commandTimeoutMs: number | null;
  driverTimeoutKind: string | null;
  driverTimeoutCall: string | null;
  hierarchySource?: string | null;
  connectivity?: ConnectivityStatus | null;
};

export type ExecOutcome = {
  status: number | null;
  stdout?: string;
};

export type RunDeps = {
  repo: string;
  progressLogBytes: number;
  progressLogLines: number;
  kill: (pid: number, signal: NodeJS.Signals | number) => void;
  killpg: (pgid: number, signal: NodeJS.Signals | number) => void;
  psArgs: (pid: number) => string;
  execSync: (
    command: readonly string[],
    options: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      timeoutMs?: number;
      stdoutFile?: string;
      stderrFile?: string;
    },
  ) => ExecOutcome;
  runMaestro: (
    command: readonly string[],
    environment: NodeJS.ProcessEnv,
    logPath: string,
    timeoutSeconds: number,
    signal?: AbortSignal,
  ) => Promise<number>;
  prepareConnectivity: (device: string, backendExpected?: boolean) => Promise<[ConnectivityStatus, string | null]>;
  observeConnectivity: (device: string, backendExpected?: boolean) => Promise<ConnectivityStatus>;
  captureFailureScreenshot: (platform: string, device: { id: string }, name: string) => void;
  captureMailHttpFailures: (platform: string, device: { id: string }, target: string) => void;
  captureFailureHierarchy: (
    tool: string,
    device: { id: string },
    fixture: Record<string, unknown>,
    name: string,
    environment: NodeJS.ProcessEnv,
  ) => boolean;
  publish: (results: JourneyResult[], summary?: boolean) => void;
  runJourney: (
    platform: string,
    app: AppName,
    flow: string,
    results: JourneyResult[],
    backendExpected?: boolean,
  ) => Promise<boolean>;
  waitApi: () => void;
  log: (line: string) => void;
};

function defaultExecSync(
  command: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    stdoutFile?: string;
    stderrFile?: string;
  },
): ExecOutcome {
  let stdoutFd: number | undefined;
  let stderrFd: number | undefined;
  try {
    stdoutFd = options.stdoutFile ? openSync(options.stdoutFile, "w") : undefined;
    stderrFd = options.stderrFile ? openSync(options.stderrFile, "w") : undefined;
    const result = spawnSync(command[0], command.slice(1), {
      cwd: options.cwd ?? runDeps.repo,
      env: options.env,
      timeout: options.timeoutMs,
      encoding: stdoutFd === undefined ? "utf8" : undefined,
      stdio: ["ignore", stdoutFd ?? "pipe", stderrFd ?? "pipe"],
    });
    if (result.error) throw result.error;
    return {
      status: result.status,
      stdout: typeof result.stdout === "string" ? result.stdout : undefined,
    };
  } finally {
    if (stdoutFd !== undefined) closeSync(stdoutFd);
    if (stderrFd !== undefined) closeSync(stderrFd);
  }
}

export async function runMaestro(
  command: readonly string[],
  environment: NodeJS.ProcessEnv,
  logPath: string,
  timeoutSeconds: number,
  abortSignal?: AbortSignal,
): Promise<number> {
  // A new session puts Maestro and its host children, such as xcodebuild, in one group that a timeout or interruption stops together.
  const logFd = openSync(logPath, "w");
  const child = spawn(command[0], command.slice(1), {
    cwd: runDeps.repo,
    env: environment,
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });
  closeSync(logFd);

  return await new Promise<number>((resolvePromise, reject) => {
    let settled = false;
    let reaped = false;
    let pendingError: Error | null = null;

    const killGroupIfUnreaped = () => {
      // Only an unreaped leader still reserves its group id; after a normal wait that id may name an unrelated group.
      if (!reaped && child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        try {
          runDeps.killpg(child.pid, "SIGKILL");
        } catch {
          // Process group already exited.
        }
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onInterrupt);
    };

    const onAbort = () => {
      if (settled) return;
      pendingError = new MaestroInterruptedError();
      killGroupIfUnreaped();
    };

    const onInterrupt = () => {
      if (settled) return;
      pendingError = new MaestroInterruptedError();
      killGroupIfUnreaped();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      pendingError = new MaestroTimeoutError(command, timeoutSeconds);
      killGroupIfUnreaped();
    }, timeoutSeconds * 1000);

    abortSignal?.addEventListener("abort", onAbort, { once: true });
    process.once("SIGINT", onInterrupt);
    process.once("SIGTERM", onInterrupt);

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      reaped = true;
      cleanup();
      reject(error);
    });

    child.once("exit", (code, sig) => {
      reaped = true;
      if (settled) return;
      settled = true;
      cleanup();
      if (pendingError) {
        reject(pendingError);
        return;
      }
      if (code !== null) {
        resolvePromise(code);
      } else {
        resolvePromise(sig ? 128 : 1);
      }
    });
  });
}

export const runDeps: RunDeps = {
  repo: REPO,
  progressLogBytes: 16 * 1024 * 1024,
  progressLogLines: 400_000,
  kill: (pid, sig) => process.kill(pid, sig),
  killpg: (pgid, sig) => process.kill(-pgid, sig),
  psArgs: (pid) => {
    const result = spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" });
    return result.stdout ?? "";
  },
  execSync: defaultExecSync,
  runMaestro,
  prepareConnectivity: defaultPrepareConnectivity,
  observeConnectivity: defaultObserveConnectivity,
  captureFailureScreenshot: (platform, device, name) => captureFailureScreenshot(platform, device, name),
  captureMailHttpFailures: (platform, device, target) => captureMailHttpFailures(platform, device, target),
  captureFailureHierarchy: (tool, device, fixture, name, env) => captureFailureHierarchy(tool, device, fixture, name, env),
  publish: (results, summary) => publish(results, summary),
  runJourney: (platform, app, flow, results, backendExpected) => runJourney(platform, app, flow, results, backendExpected),
  waitApi: () => {
    const result = spawnSync(process.execPath, [join(runDeps.repo, "scripts/e2e/services.ts"), "wait-api"], {
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("wait-api failed");
  },
  log: (line) => console.log(line),
};

export function mailHttpFailures(content: string): Array<{ operation: string; statusCode: number }> {
  const failures: Array<{ operation: string; statusCode: number }> = [];
  for (const chunk of content.split("Mail API request failed").slice(1, 51)) {
    const event = chunk.slice(0, 500);
    const operation = /["']?operation["']?\s*:\s*["'](config|account-status|bootstrap|append-encryption|vault-backup|directory|token)["']/.exec(
      event,
    );
    const status = /["']?statusCode["']?\s*:\s*([1-5]\d\d)\b/.exec(event);
    if (operation && status) {
      failures.push({ operation: operation[1], statusCode: Number.parseInt(status[1], 10) });
    }
  }
  return failures;
}

export function captureMailHttpFailures(platform: string, device: { id: string }, target: string): void {
  const command =
    platform === "ios"
      ? [
          "xcrun",
          "simctl",
          "spawn",
          device.id,
          "log",
          "show",
          "--info",
          "--style",
          "json",
          "--last",
          "15m",
          "--predicate",
          'eventMessage CONTAINS "Mail API request failed"',
        ]
      : ["adb", "-s", device.id, "logcat", "-d", "-t", "1000", "ReactNativeJS:W", "*:S"];
  let result: { available: boolean; failures: Array<{ operation: string; statusCode: number }> } = {
    available: false,
    failures: [],
  };
  try {
    const response = runDeps.execSync(command, { timeoutMs: 20_000 });
    if (response.status === 0) {
      let content = response.stdout;
      if (typeof content !== "string") {
        throw new Error("Unavailable device log");
      }
      if (platform === "ios") {
        const parsed: unknown = JSON.parse(content);
        if (!Array.isArray(parsed)) {
          throw new Error("Unavailable iOS log array");
        }
        content = parsed
          .map((event) =>
            event && typeof event === "object" && !Array.isArray(event) && typeof (event as Record<string, unknown>).eventMessage === "string"
              ? ((event as Record<string, unknown>).eventMessage as string)
              : "",
          )
          .join("\n");
      }
      result = { available: true, failures: mailHttpFailures(content) };
    }
  } catch {
    // Device logs are optional diagnostic evidence; keep failures empty on error.
  }
  writeFileSync(target, JSON.stringify(result, null, 2));
}

export function maestroEnvironment(): NodeJS.ProcessEnv {
  const maestroHome = join(directory(), "private/maestro-home");
  mkdirSync(maestroHome, { recursive: true });
  const options = process.env.JAVA_TOOL_OPTIONS ?? "";
  return {
    ...process.env,
    MAESTRO_CLI_NO_ANALYTICS: "1",
    JAVA_TOOL_OPTIONS: `${options} -Duser.home="${maestroHome}"`.trim(),
  };
}

export function agendaAnchorDate(fixturePath: string): string {
  const mtimeMs = statSync(fixturePath).mtimeMs;
  const anchor = new Date(mtimeMs - 7 * 24 * 60 * 60 * 1000);
  const year = anchor.getUTCFullYear();
  const month = String(anchor.getUTCMonth() + 1).padStart(2, "0");
  const day = String(anchor.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function agendaAnchorLabel(fixturePath: string): string {
  const mtimeMs = statSync(fixturePath).mtimeMs;
  const anchor = new Date(mtimeMs - 7 * 24 * 60 * 60 * 1000);
  return `${MONTHS[anchor.getUTCMonth()]} ${anchor.getUTCDate()}, ${anchor.getUTCFullYear()}`;
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function extractXmlAttr(attrs: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return unescapeXml(match?.[1] ?? match?.[2] ?? "");
}

function extractJunitFailures(xml: string): string[] {
  const snippets: string[] = [];
  const pattern = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
  for (const match of xml.matchAll(pattern)) {
    const attrs = match[2] ?? "";
    const text = unescapeXml(match[3] ?? "");
    const typeAttr = extractXmlAttr(attrs, "type");
    const msgAttr = extractXmlAttr(attrs, "message");
    snippets.push(`${typeAttr} ${msgAttr} ${text}`.slice(-32768));
  }
  return snippets;
}

export function failureContent(logPath: string, reportPath: string | null = null): string {
  let content = readFileSync(logPath, "utf8").slice(-32768);
  if (reportPath) {
    try {
      const fd = openSync(reportPath, "r");
      try {
        if (fstatSync(fd).isFile()) {
          const xml = readFileSync(fd, "utf8");
          for (const snippet of extractJunitFailures(xml)) {
            content = `${snippet}\n${content}`;
          }
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // Malformed or unreadable JUnit XML falls back to the raw console log.
    }
  }
  return content;
}

export function failureKind(logPath: string, reportPath: string | null = null): string {
  const content = failureContent(logPath, reportPath);
  if (content.includes("AppCrash")) return "app-crash";
  if (content.includes("DeviceUnreachableException")) return "driver-connection";
  if (
    content.includes("process main thread busy") ||
    content.includes("Your app is doing heavy work on the main/UI thread")
  ) {
    return "app-main-thread-busy";
  }
  if (
    content.includes("Timed out while evaluating UI query") ||
    content.includes("Your app screen might be too complex")
  ) {
    return "ax-query-timeout";
  }
  if (
    content.includes("the app is not running") ||
    content.includes("The app is not running") ||
    content.includes("App not running during")
  ) {
    return "app-not-running";
  }
  if (content.includes("kAXError") || content.includes("failed, because of unknown reason")) {
    return "driver-ax-error";
  }
  if (
    content.includes("TimeoutException") ||
    content.includes("DEADLINE_EXCEEDED") ||
    content.includes("OperationTimeout") ||
    content.includes("Maestro driver timed out")
  ) {
    return "driver-timeout";
  }
  if (
    content.includes("Connection refused") ||
    content.includes("Failed to connect to") ||
    content.includes("UNAVAILABLE: io exception") ||
    content.includes("DeviceServerDiedException")
  ) {
    return "driver-connection";
  }
  if (content.includes("Assertion is false")) return "assertion";
  if (content.includes("Element not found") || content.includes("No visible element found")) return "selector";
  return "maestro-failure";
}

function isSymlink(filePath: string): boolean {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

function findCommandsJson(rootDir: string): string[] {
  const found: string[] = [];
  const visit = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      if (isSymlink(full)) continue;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        visit(full);
      } else if (st.isFile() && name === "commands.json") {
        found.push(full);
      }
    }
  };
  visit(rootDir);
  return found.sort();
}

export function traceEntries(tracesDir: string): Array<[string, unknown[]]> {
  if (!existsSync(tracesDir) || isSymlink(tracesDir)) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync(tracesDir);
  } catch {
    return [];
  }
  const results: Array<[string, unknown[]]> = [];
  for (const source of findCommandsJson(tracesDir)) {
    try {
      const fd = openSync(source, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || info.size > 8 * 1024 * 1024) continue;
        const real = realpathSync(source);
        if (!isWithinDirectory(rootReal, real)) continue;
        const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
        if (Array.isArray(parsed)) {
          results.push([source, parsed]);
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      continue;
    }
  }
  return results;
}

function isStrictInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

export function collectReaderTimings(tracesDir: string): Array<{
  opening: number;
  tapToBodyMs: number;
  bodyAssertionMs: number;
  bodyWaitBudgetMs: number;
}> {
  const measurements: Array<{
    opening: number;
    tapToBodyMs: number;
    bodyAssertionMs: number;
    bodyWaitBudgetMs: number;
  }> = [];
  const observed = new Set<string>();
  for (const [, entries] of traceEntries(tracesDir)) {
    let tap: number | null = null;
    for (const rawEntry of entries) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
      const entry = rawEntry as Record<string, unknown>;
      const metadata = entry.metadata;
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) continue;
      const meta = metadata as Record<string, unknown>;
      const timestamp = meta.timestamp;
      const duration = meta.duration;
      if (
        meta.status !== "COMPLETED" ||
        !isStrictInt(timestamp) ||
        !isStrictInt(duration) ||
        timestamp <= 0 ||
        duration < 0 ||
        duration > 1_200_000
      ) {
        continue;
      }
      const rawCommand = meta.evaluatedCommand ?? entry.command ?? {};
      if (!rawCommand || typeof rawCommand !== "object" || Array.isArray(rawCommand)) continue;
      const command = rawCommand as Record<string, unknown>;
      if ("tapOnElement" in command) {
        tap = timestamp;
      }
      const assertion = command.assertConditionCommand;
      if (!assertion || typeof assertion !== "object" || Array.isArray(assertion)) continue;
      const assertionObj = assertion as Record<string, unknown>;
      const budget = assertionObj.timeout;
      const condition = assertionObj.condition as Record<string, unknown> | undefined;
      const visible = condition?.visible as Record<string, unknown> | undefined;
      const bodyWait =
        assertionObj.label === "Wait for the expanded message body" || visible?.idRegex === "mail-message-text";
      if (!bodyWait || (budget !== "5000" && budget !== "10000") || tap === null) {
        continue;
      }
      const opening = timestamp + duration - tap;
      const key = `${timestamp}:${duration}`;
      if (opening < 0 || opening > 1_200_000 || observed.has(key)) continue;
      observed.add(key);
      measurements.push({
        opening: measurements.length + 1,
        tapToBodyMs: opening,
        bodyAssertionMs: duration,
        bodyWaitBudgetMs: Number(budget),
      });
    }
  }
  return measurements;
}

type FailedTraceStep = {
  source: string;
  step: number;
  command: Record<string, unknown>;
  metadata: Record<string, unknown>;
  kind: string;
  duration: number | null;
  gap: number | null;
};

export function failedTraceStep(tracesDir: string): FailedTraceStep | null {
  let failed: FailedTraceStep | null = null;
  for (const [source, entries] of traceEntries(tracesDir)) {
    let tapFinished: number | null = null;
    for (let index = 0; index < entries.length; index++) {
      const rawEntry = entries[index];
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
      const entry = rawEntry as Record<string, unknown>;
      const rawMetadata = entry.metadata;
      if (!rawMetadata || typeof rawMetadata !== "object" || Array.isArray(rawMetadata)) continue;
      const metadata = rawMetadata as Record<string, unknown>;
      const rawCommand = entry.command ?? {};
      const command =
        rawCommand && typeof rawCommand === "object" && !Array.isArray(rawCommand)
          ? (rawCommand as Record<string, unknown>)
          : null;
      const timestamp = metadata.timestamp;
      const duration = metadata.duration;
      const durationValid = isStrictInt(duration) && duration >= 0 && duration <= 1_200_000;
      const timestampValid = isStrictInt(timestamp) && timestamp > 0;
      if (
        command &&
        Object.keys(command).some((key) => key.replace(/Command$/, "") === "tapOnElement") &&
        metadata.status === "COMPLETED"
      ) {
        tapFinished = timestampValid && durationValid ? (timestamp as number) + (duration as number) : null;
      }
      if (metadata.status !== "FAILED") continue;
      if (!command) continue;
      const keys = Object.keys(command);
      if (keys.length === 0) continue;
      const kind = keys[0].replace(/Command$/, "");
      if (kind === "runFlow" || kind === "repeat" || kind === "retry") continue;
      const sequence = metadata.sequenceNumber;
      const step = isStrictInt(sequence) && sequence >= 0 && sequence < 1_200_000 ? sequence + 1 : index + 1;
      if (failed === null || step >= failed.step) {
        const rawGap = timestampValid && tapFinished !== null ? (timestamp as number) - tapFinished : null;
        failed = {
          source,
          step,
          command,
          metadata,
          kind,
          duration: durationValid ? (duration as number) : null,
          gap: rawGap !== null && rawGap >= 0 && rawGap <= 1_200_000 ? rawGap : null,
        };
      }
    }
  }
  return failed;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasClass(content: string, name: string): boolean {
  // A whole class token only: a longer identifier, nested class or enclosing package is a different class.
  return new RegExp(`(?<![\\w$.])${escapeRegExp(name)}(?![\\w$]|\\.[\\w$])`).test(content);
}

function driverTimeoutDetails(content: string, reason: string | null): [string | null, string | null] {
  if (reason !== "driver-timeout") return [null, null];
  if (hasClass(content, STARTUP_TIMEOUT_CLASS) || content.includes("iOS driver not ready in time")) {
    return ["startup", null];
  }
  const call = /Maestro driver timed out during (\S{1,64}) call(?![\w$])/.exec(content);
  if (call || hasClass(content, CALL_TIMEOUT_CLASS)) {
    return ["call", call && DRIVER_CALLS.has(call[1]) ? call[1] : "other"];
  }
  return ["other", null];
}

export function failureDetails(
  logPath: string,
  reportPath: string | null,
  tracesDir: string,
  reason: string | null,
  exitCode: number | null = null,
): FailureDetails {
  const content = failureContent(logPath, reportPath);
  // The generic pattern truncates nested classes (MaestroException$DriverTimeout) and skips the xcuitest package, so known timeouts come first.
  const known = [STARTUP_TIMEOUT_CLASS, CALL_TIMEOUT_CLASS].find((name) => hasClass(content, name)) ?? null;
  const exceptionMatch = /\b((?:maestro|java|javax|io|org|com|kotlin)\.(?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*(?:Exception|Error))\b/.exec(
    content,
  );
  const [timeoutKind, timeoutCall] = driverTimeoutDetails(content, reason);
  const details: FailureDetails = {
    reason,
    exceptionType: known ?? (exceptionMatch ? exceptionMatch[1].slice(0, 200) : null),
    command: null,
    step: null,
    assertionTarget: null,
    exitCode,
    commandDurationMs: null,
    msSincePreviousTap: null,
    commandTimeoutMs: null,
    driverTimeoutKind: timeoutKind,
    driverTimeoutCall: timeoutCall,
  };
  const failed = failedTraceStep(tracesDir);
  if (!failed) return details;
  const knownCommands = new Set([
    "launchApp",
    "clearState",
    "tapOnElement",
    "inputText",
    "eraseText",
    "pressKey",
    "assertCondition",
    "scrollUntilVisible",
    "waitForAnimationToEnd",
    "takeScreenshot",
    "swipe",
    "hideKeyboard",
    "evalScript",
  ]);
  details.command = knownCommands.has(failed.kind) ? failed.kind : "other";
  details.step = failed.step;
  details.commandDurationMs = failed.duration;
  details.msSincePreviousTap = failed.gap;
  const assertion = failed.command.assertConditionCommand ?? failed.command.assertCondition;
  if (failed.kind === "assertCondition" && assertion && typeof assertion === "object" && !Array.isArray(assertion)) {
    const encoded = JSON.stringify(assertion);
    for (const [selector, target] of [
      ["(q|Q)", "software-keyboard"],
      ["sign-in-email", "sign-in-email"],
      ["Welcome back", "sign-in-screen"],
    ] as const) {
      if (encoded.includes(selector)) {
        details.assertionTarget = target;
        break;
      }
    }
    const evaluated = failed.metadata.evaluatedCommand ?? failed.command;
    if (evaluated && typeof evaluated === "object" && !Array.isArray(evaluated)) {
      const evaluatedObj = evaluated as Record<string, unknown>;
      const condition = evaluatedObj.assertConditionCommand ?? evaluatedObj.assertCondition;
      let timeout: unknown =
        condition && typeof condition === "object" && !Array.isArray(condition)
          ? (condition as Record<string, unknown>).timeout
          : null;
      if (typeof timeout === "string" && timeout.length <= 7 && /^[0-9]+$/.test(timeout)) {
        timeout = Number.parseInt(timeout, 10);
      }
      if (isStrictInt(timeout) && timeout >= 0 && timeout <= 1_200_000) {
        details.commandTimeoutMs = timeout;
      }
    }
  }
  return details;
}

function linked(targetPath: string, privateRoot: string): boolean {
  // Any link below the private root, even one resolving inside it, could point a read at another invocation's files.
  const rel = relative(privateRoot, targetPath);
  if (rel.startsWith("..") || isAbsolute(rel)) return true;
  if (rel === "") return isSymlink(privateRoot);
  const parts = rel.split(sep).filter(Boolean);
  let current = privateRoot;
  for (const part of parts) {
    current = join(current, part);
    if (isSymlink(current)) return true;
  }
  return false;
}

function onlyDirectory(parent: string, privateRoot: string): [string | null, "found" | "missing" | "unavailable"] {
  // Exactly one real folder is this invocation's; none is proven absent, and anything else is unknown.
  try {
    if (linked(parent, privateRoot)) return [null, "unavailable"];
    if (!existsSync(parent)) return [null, "missing"];
    if (!statSync(parent).isDirectory()) return [null, "unavailable"];
    const names = readdirSync(parent);
    if (names.length > 16) return [null, "unavailable"];
    const folders: string[] = [];
    for (const name of names) {
      const entry = join(parent, name);
      if (isSymlink(entry)) return [null, "unavailable"];
      if (statSync(entry).isDirectory()) folders.push(entry);
    }
    if (folders.length === 1) return [folders[0], "found"];
    return [null, folders.length === 0 ? "missing" : "unavailable"];
  } catch {
    return [null, "unavailable"];
  }
}

function logRecords(
  filePath: string,
  privateRoot: string,
): ["complete" | "truncated" | "missing" | "unavailable", Array<[string, string, string]>] {
  let data: Buffer;
  const cap = runDeps.progressLogBytes;
  try {
    if (linked(dirname(filePath), privateRoot)) return ["unavailable", []];
    const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile()) return ["unavailable", []];
      const buf = Buffer.allocUnsafe(cap + 1);
      let total = 0;
      while (total < buf.length) {
        const bytesRead = readSync(fd, buf, total, buf.length - total, null);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      data = buf.subarray(0, total);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return ["missing", []];
    return ["unavailable", []];
  }
  let slice = data.subarray(0, Math.min(data.length, cap));
  let status: "complete" | "truncated" = "complete";
  if (data.length > cap || (slice.length > 0 && slice[slice.length - 1] !== 0x0a)) {
    // A cap or a killed writer can cut the last record, so only whole lines are read and nothing after them is proven absent.
    const lastNewline = slice.lastIndexOf(0x0a);
    const hadText = slice.length > 0;
    slice = slice.subarray(0, lastNewline + 1);
    status = hadText ? "truncated" : "complete";
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(slice);
  } catch {
    return ["unavailable", []];
  }
  const rawLines = decoded.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const records: Array<[string, string, string]> = [];
  for (let index = 0; index < rawLines.length; index++) {
    if (index >= runDeps.progressLogLines) {
      status = "truncated";
      break;
    }
    const line = rawLines[index];
    const match = LOG_RECORD.exec(line);
    if (match) {
      records.push([match[1], line.slice(match[0].length), line]);
    } else if (records.length > 0) {
      // A multi-line message continues its record; the console listener's status word ends its last line.
      records[records.length - 1][2] = line;
    }
  }
  // Text without a single recognizable record is an unknown format, not proof that nothing happened.
  const hasNonWhitespace = data.toString("latin1").trim().length > 0;
  return records.length > 0 || !hasNonWhitespace ? [status, records] : ["unavailable", []];
}

export function maestroProgress(stateDir: string, tracesDir: string): Record<string, unknown> {
  const privateRoot = join(directory(), "private");
  const [session, sessionFound] = onlyDirectory(join(stateDir, "maestro/tests"), privateRoot);
  const [status, records] = session
    ? logRecords(join(session, "maestro.log"), privateRoot)
    : [sessionFound === "missing" ? "missing" : "unavailable", [] as Array<[string, string, string]>];
  const complete = status === "complete";
  const seen = (value: boolean): boolean | null => {
    // A truncated or unreadable log proves only what it shows, never an absence.
    return value ? true : complete ? false : null;
  };
  const progress: Record<string, unknown> = { sessionLog: status };
  const installer = records.filter(([logger]) => logger === INSTALLER_LOGGER).map(([, message]) => message);
  for (const [key, marker] of Object.entries(INSTALLER_MARKERS)) {
    progress[key] = seen(installer.some((message) => message.startsWith(marker)));
  }
  progress.flowStarted = seen(
    records.some(
      ([logger, message]) =>
        logger === "maestro.cli.runner.TestSuiteInteractor" && message.trimStart().startsWith("Running flow "),
    ),
  );
  const [runDir, runFound] = onlyDirectory(tracesDir, privateRoot);
  const [flowDir, flowFound] = runDir ? onlyDirectory(runDir, privateRoot) : [null, runFound];
  progress.flowDirectory = flowFound;
  for (const [key, name] of [
    ["flowLog", "logs/maestro.log"],
    ["commandsJson", "commands.json"],
  ] as const) {
    try {
      const target = flowDir ? join(flowDir, name) : null;
      if (target === null) {
        progress[key] = flowFound === "missing" ? false : null;
      } else if (linked(target, privateRoot)) {
        progress[key] = null;
      } else {
        progress[key] = existsSync(target) && statSync(target).isFile();
      }
    } catch {
      progress[key] = null;
    }
  }
  const ends = records.filter(([logger]) => logger === "maestro.cli.runner.CliConsoleListener").map(([, , last]) => last);
  progress.commandsStarted = complete ? ends.filter((last) => last.endsWith(" RUNNING")).length : null;
  progress.commandsFinished = complete
    ? ends.filter((last) =>
        last.endsWith(" COMPLETED") || last.endsWith(" FAILED") || last.endsWith(" SKIPPED") || last.endsWith(" WARNED"),
      ).length
    : null;
  progress.lastCommandOpen = complete ? ends.length > 0 && ends[ends.length - 1].endsWith(" RUNNING") : null;
  // The furthest stage the private evidence proves, not where the journey was guaranteed to stop.
  const stages: Array<[string, unknown]> = [
    ["flow-ended", progress.commandsJson],
    ["inside-command", progress.lastCommandOpen],
    ["between-commands", Boolean(progress.commandsStarted)],
    ["flow-setup", Boolean(progress.flowStarted) || flowFound === "found"],
    [
      "driver-channel",
      Boolean(progress.runnerAlreadyRunning) || Boolean(progress.runnerInstallDone) || Boolean(progress.xcodebuildDone),
    ],
    ["driver-install", progress.runnerInstallStarted],
    ["before-driver", complete],
  ];
  const furthest = stages.find(([, proven]) => Boolean(proven));
  progress.furthestStage = furthest ? furthest[0] : null;
  return progress;
}

export function captureFailureScreenshot(platform: string, device: { id: string }, name: string): void {
  const root = directory();
  const target = join(root, `artifacts/screenshots/native/${name}.png`);
  mkdirSync(dirname(target), { recursive: true });
  const logFile = join(root, `private/${name}-native-screenshot.log`);
  try {
    let completed: ExecOutcome;
    if (platform === "ios") {
      completed = runDeps.execSync(["xcrun", "simctl", "io", device.id, "screenshot", "--type=png", target], {
        timeoutMs: 15_000,
        stderrFile: logFile,
      });
    } else {
      const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
      const adbBin = sdk ? join(sdk, "platform-tools/adb") : "adb";
      completed = runDeps.execSync([adbBin, "-s", device.id, "exec-out", "screencap", "-p"], {
        timeoutMs: 15_000,
        stdoutFile: target,
        stderrFile: logFile,
      });
    }
    if (completed.status !== 0) {
      rmSync(target, { force: true });
      runDeps.log(`Native failure screenshot unavailable: ${name}`);
    }
  } catch {
    rmSync(target, { force: true });
    runDeps.log(`Native failure screenshot unavailable: ${name}`);
  }
}

export function sanitizedHierarchy(
  node: Record<string, unknown>,
  fixture: Record<string, unknown>,
  hidden = false,
): Record<string, unknown> {
  const rawAttrs = node.attributes;
  const attributes =
    rawAttrs && typeof rawAttrs === "object" && !Array.isArray(rawAttrs) ? (rawAttrs as Record<string, unknown>) : {};
  const identifier = String(attributes["resource-id"] ?? "").toLowerCase();
  const isHidden =
    hidden ||
    identifier.includes("password") ||
    attributes.password === true ||
    attributes.password === "true" ||
    `${String(attributes.class ?? "")} ${String(attributes.className ?? "")}`.toLowerCase().includes("securetext");
  const names = isHidden
    ? (["resource-id", "bounds", "class", "className"] as const)
    : ([
        "resource-id",
        "bounds",
        "class",
        "className",
        "text",
        "title",
        "accessibilityText",
        "hintText",
        "value",
      ] as const);
  const exported: Record<string, string> = {};
  const secrets = Object.values(fixture).filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const key of names) {
    let value = attributes[key];
    if (typeof value !== "string") continue;
    for (const secret of secrets) {
      value = value.replaceAll(secret, "[redacted]");
    }
    exported[key] = value.slice(0, 512);
  }
  const result: Record<string, unknown> = { attributes: exported };
  for (const key of ["checked", "selected", "enabled", "focused", "clickable"] as const) {
    if (typeof node[key] === "boolean") {
      result[key] = node[key];
    }
  }
  if (Array.isArray(node.children)) {
    result.children = node.children
      .filter((child): child is Record<string, unknown> => Boolean(child) && typeof child === "object" && !Array.isArray(child))
      .map((child) => sanitizedHierarchy(child, fixture, isHidden));
  }
  return result;
}

export function exportFailedStepHierarchy(
  tracesDir: string,
  fixture: Record<string, unknown>,
  name: string,
  details: { step: number | null },
): boolean {
  const failed = failedTraceStep(tracesDir);
  if (!failed || failed.step !== details.step) return false;
  const sourceDir = dirname(failed.source);
  const hierarchyDir = join(sourceDir, "screen-hierarchy");
  const stepPadded = String(failed.step).padStart(3, "0");
  const candidates: string[] = [join(hierarchyDir, `step-${stepPadded}.json`)];
  if (existsSync(hierarchyDir) && !isSymlink(hierarchyDir)) {
    try {
      for (const fileName of readdirSync(hierarchyDir).sort()) {
        if (fileName.startsWith(`step-${stepPadded}-`) && fileName.endsWith(".json")) {
          candidates.push(join(hierarchyDir, fileName));
        }
      }
    } catch {
      // Unreadable hierarchy directory yields no candidates.
    }
  }
  let rawTree: string | null = null;
  let sourceReal: string;
  try {
    sourceReal = realpathSync(sourceDir);
  } catch {
    return false;
  }
  for (const candidate of candidates) {
    try {
      const fd = openSync(candidate, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || info.size > 8 * 1024 * 1024) continue;
        if (!isWithinDirectory(sourceReal, realpathSync(candidate))) continue;
        rawTree = readFileSync(fd, "utf8");
        break;
      } finally {
        closeSync(fd);
      }
    } catch {
      continue;
    }
  }
  if (rawTree === null) return false;
  try {
    const tree: unknown = JSON.parse(rawTree);
    if (!tree || typeof tree !== "object" || Array.isArray(tree)) return false;
    const treeObj = tree as Record<string, unknown>;
    const hasAttrs = Boolean(treeObj.attributes) && typeof treeObj.attributes === "object" && !Array.isArray(treeObj.attributes);
    if (!hasAttrs && !Array.isArray(treeObj.children)) return false;
    const targetDir = join(directory(), "artifacts/hierarchy");
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, `${name}.json`), JSON.stringify(sanitizedHierarchy(treeObj, fixture), null, 2));
    return true;
  } catch {
    return false;
  }
}

export function captureFailureHierarchy(
  tool: string,
  device: { id: string },
  fixture: Record<string, unknown>,
  name: string,
  environment: NodeJS.ProcessEnv,
): boolean {
  const root = directory();
  const source = join(root, `private/${name}-hierarchy.json`);
  const logFile = join(root, `private/${name}-hierarchy.log`);
  try {
    const completed = runDeps.execSync([tool, "--device", device.id, "hierarchy", "--no-reinstall-driver", "--no-ansi"], {
      cwd: runDeps.repo,
      env: environment,
      timeoutMs: 60_000,
      stdoutFile: source,
      stderrFile: logFile,
    });
    if (completed.status !== 0) {
      runDeps.log(`Failure hierarchy unavailable (exit-status=${completed.status}): ${name}`);
      return false;
    }
    let tree: unknown;
    try {
      tree = JSON.parse(readFileSync(source, "utf8"));
    } catch {
      runDeps.log(`Failure hierarchy unavailable (invalid-json): ${name}`);
      return false;
    }
    if (!tree || typeof tree !== "object" || Array.isArray(tree)) {
      runDeps.log(`Failure hierarchy unavailable (invalid-shape): ${name}`);
      return false;
    }
    const targetDir = join(root, "artifacts/hierarchy");
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(
      join(targetDir, `${name}.json`),
      JSON.stringify(sanitizedHierarchy(tree as Record<string, unknown>, fixture), null, 2),
    );
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (error instanceof MaestroTimeoutError || code === "ETIMEDOUT") {
      runDeps.log(`Failure hierarchy unavailable (timeout): ${name}`);
    } else if (error instanceof SyntaxError) {
      runDeps.log(`Failure hierarchy unavailable (invalid-json): ${name}`);
    } else {
      runDeps.log(`Failure hierarchy unavailable (os-error): ${name}`);
    }
    return false;
  }
}

function copySafeScreenshots(rawDir: string, artifactsDir: string): void {
  const rawReal = realpathSync(rawDir);
  const visit = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (isSymlink(full)) continue;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        visit(full);
      } else if (st.isFile() && name.endsWith(".png")) {
        if (!isWithinDirectory(rawReal, realpathSync(full))) continue;
        const target = join(artifactsDir, "screenshots", relative(rawDir, full));
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(full, target);
      }
    }
  };
  visit(rawDir);
}

export function publish(results: JourneyResult[], summary = false): void {
  const root = directory();
  const artifacts = join(root, "artifacts");
  const failuresCount = results.filter((result) => !result.passed).length;
  const casesXml = results
    .map((result) => {
      const attrs = `classname="${escapeXmlAttr(result.app)}" name="${escapeXmlAttr(result.name)}" time="${result.seconds}"`;
      if (result.passed) return `<testcase ${attrs} />`;
      const msg = escapeXmlAttr(`Journey failed (${result.reason ?? "maestro-failure"}); inspect screenshots and hierarchy`);
      return `<testcase ${attrs}><failure message="${msg}" /></testcase>`;
    })
    .join("");
  const junit = `<?xml version='1.0' encoding='utf-8'?>\n<testsuite name="Native user journeys" tests="${results.length}" failures="${failuresCount}">${casesXml}</testsuite>`;
  writeFileSync(join(artifacts, "junit.xml"), junit, "utf8");
  writeFileSync(join(artifacts, "results.json"), JSON.stringify({ results }, null, 2));

  const raw = join(root, "private/maestro");
  const privateReal = realpathSync(join(root, "private"));
  if (existsSync(raw) && !isSymlink(raw) && isWithinDirectory(privateReal, realpathSync(raw))) {
    copySafeScreenshots(raw, artifacts);
  }
  const table =
    "| App | Journey | Result |\n| --- | --- | --- |\n" +
    results.map((result) => `| ${result.app} | ${result.name} | ${result.passed ? "PASS" : "FAIL"} |`).join("\n");
  writeFileSync(join(artifacts, "summary.md"), `${table}\n`);
  if (summary && process.env.GITHUB_STEP_SUMMARY) {
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
  }
}

export async function runJourney(
  platform: string,
  app: AppName,
  flowPath: string,
  results: JourneyResult[],
  backendExpected = true,
): Promise<boolean> {
  const root = directory();
  const device = JSON.parse(readFileSync(join(root, "private/device.json"), "utf8")) as { id: string };
  const fixture = JSON.parse(readFileSync(join(root, "private/fixture.json"), "utf8")) as Record<string, string>;
  const tool = readFileSync(join(root, "private/maestro-path"), "utf8");
  const home = app === "calendar" ? "Create new event" : "Compose message";
  const name = basename(flowPath, ".yaml");
  const started = performance.now();
  const screenshots = join(root, `private/maestro/${app}-${name}`);
  mkdirSync(screenshots, { recursive: true });
  const reportFile = join(root, `private/${app}-${name}.xml`);
  const logFile = join(root, `private/${app}-${name}.log`);
  const fixturePath = join(root, "private/fixture.json");
  const command: string[] = [
    tool,
    "--device",
    device.id,
    "test",
    "--format",
    "JUNIT",
    "--output",
    reportFile,
    "--test-output-dir",
    screenshots,
    "--env",
    `APP_ID=onl.solace.${app}.e2e`,
    "--env",
    `HOME_LABEL=${home}`,
    "--env",
    "SCREENSHOT_DIR=journey",
    "--env",
    `AGENDA_DATE_LABEL=${agendaAnchorLabel(fixturePath)}`,
    "--env",
    `AGENDA_DATE_KEY=${agendaAnchorDate(fixturePath)}`,
    "--env",
    `EMAIL=${fixture.email}`,
    "--env",
    `PASSWORD=${fixture.password}`,
  ];
  for (const [key, variable] of [
    ["peerEmail", "PEER_EMAIL"],
    ["peerPassword", "PEER_PASSWORD"],
  ] as const) {
    if (key in fixture) {
      command.push("--env", `${variable}=${fixture[key]}`);
    }
  }
  command.push(flowPath);
  if (results.length > 0 && platform === "android") {
    command.splice(4, 0, "--no-reinstall-driver");
  }
  const environment = maestroEnvironment();
  let stateDir: string | null = null;
  if (platform === "ios") {
    // Each iOS invocation logs into its own state folder, so its progress cannot mix with another Maestro session's log.
    const stateRoot = join(root, "private/maestro-state");
    mkdirSync(stateRoot, { recursive: true });
    stateDir = mkdtempSync(join(stateRoot, `${app}-${name}-`));
    environment.XDG_STATE_HOME = stateDir;
    // The progress parser reads Maestro's default record format, which this variable would replace.
    delete environment.MAESTRO_CLI_LOG_PATTERN_FILE;
  }
  runDeps.log(`Running ${platform}: ${app}/${name}`);
  // The emulator reaches the API only through adb reverse mappings, which vanish when its adb connection restarts.
  const [preflight, blocked] =
    platform === "android" ? await runDeps.prepareConnectivity(device.id, backendExpected) : [null, null];
  const restored = Boolean(preflight?.reverseRestored);
  if (restored) {
    runDeps.log(`Restored Android port forwarding before ${app}/${name}`);
  }
  let passed = false;
  let reason: string | null = blocked;
  let exitCode: number | null = null;
  // Without the API the journey would only report a sign-in or loading assertion that says nothing about the app.
  if (!blocked) {
    let timeout = 600;
    if (platform === "ios") {
      timeout = app === "calendar" && name === "01-authentication" ? 1500 : 1200;
    }
    // A failed journey runs once: a replay would start from app and server state it already changed, such as a completed sign-in.
    try {
      exitCode = await runDeps.runMaestro(command, environment, logFile, timeout);
      passed = exitCode === 0;
      if (!passed) {
        reason = failureKind(logFile, reportFile);
      }
    } catch (error) {
      if (error instanceof MaestroTimeoutError) {
        reason = "journey-timeout";
      } else {
        throw error;
      }
    }
  }
  if (app === "mail" && CONVERSATION_JOURNEYS.has(name)) {
    const timings = collectReaderTimings(screenshots);
    const targetDir = join(root, "artifacts/reader-timings");
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, `${name}.json`), JSON.stringify({ openings: timings }, null, 2));
    if (passed && timings.length === 0) {
      passed = false;
      reason = "missing-reader-timings";
    }
  }
  if (!passed) {
    const failuresDir = join(root, "artifacts/failures");
    mkdirSync(failuresDir, { recursive: true });
    let originalHierarchy = false;
    let details: FailureDetails;
    if (blocked) {
      details = {
        reason,
        exceptionType: null,
        command: null,
        step: null,
        assertionTarget: null,
        exitCode: null,
        commandDurationMs: null,
        msSincePreviousTap: null,
        commandTimeoutMs: null,
        driverTimeoutKind: null,
        driverTimeoutCall: null,
        hierarchySource: null,
      };
    } else {
      details = failureDetails(logFile, reportFile, screenshots, reason, exitCode);
      originalHierarchy = exportFailedStepHierarchy(screenshots, fixture, `${app}-${name}`, details);
      details.hierarchySource = originalHierarchy ? "failed-step" : null;
    }
    if (platform === "android") {
      // After a failed journey this only observes: repairing here would hide what the journey ran against.
      details.connectivity = blocked ? preflight : await runDeps.observeConnectivity(device.id, backendExpected);
    }
    writeFileSync(join(failuresDir, `${app}-${name}.json`), JSON.stringify(details, null, 2));
    if (app === "mail") {
      runDeps.captureMailHttpFailures(platform, device, join(failuresDir, `${app}-${name}-http.json`));
    }
    if (stateDir) {
      // Read before any later capture starts another Maestro session in the same environment.
      mkdirSync(join(root, "artifacts/progress"), { recursive: true });
      writeFileSync(
        join(root, `artifacts/progress/${app}-${name}.json`),
        JSON.stringify(maestroProgress(stateDir, screenshots), null, 2),
      );
    }
    if (!blocked) {
      runDeps.captureFailureScreenshot(platform, device, `${app}-${name}`);
      if (!originalHierarchy && runDeps.captureFailureHierarchy(tool, device, fixture, `${app}-${name}`, environment)) {
        details.hierarchySource = "post-failure";
        writeFileSync(join(failuresDir, `${app}-${name}.json`), JSON.stringify(details, null, 2));
    if (app === "mail") {
      runDeps.captureMailHttpFailures(platform, device, join(failuresDir, `${app}-${name}-http.json`));
    }
      }
    }
  }
  const status = passed ? "PASS" : `FAIL (${reason})`;
  runDeps.log(`${status}: ${app}/${name}; inspect the journey report and screenshots`);
  const record: JourneyResult = {
    app,
    name,
    passed,
    seconds: Math.round(((performance.now() - started) / 1000) * 100) / 100,
    reason,
    ...(restored ? { deviceForwardingRestored: true } : {}),
  };
  results.push(record);
  runDeps.publish(results);
  return passed;
}

export async function runCalendarStart(platform: string): Promise<void> {
  const results: JourneyResult[] = [];
  for (let index = 0; index < CALENDAR_START.length; index++) {
    const name = CALENDAR_START[index];
    const passed = await runDeps.runJourney(platform, "calendar", join(runDeps.repo, `e2e/native/calendar/${name}.yaml`), results);
    if (index === 0 && !passed) {
      throw new JourneyAbortError("The calendar authentication prerequisite failed");
    }
  }
  const outputPath = process.env.GITHUB_OUTPUT;
  if (outputPath) {
    appendFileSync(outputPath, "ready=true\n");
  }
  if (!results.every((result) => result.passed)) {
    throw new JourneyAbortError("The calendar management journey failed");
  }
}

export function calendarCheckpoint(): JourneyResult[] {
  let valid = false;
  let results: JourneyResult[] = [];
  try {
    const parsed = JSON.parse(readFileSync(join(directory(), "artifacts/results.json"), "utf8")) as {
      results?: unknown;
    };
    if (Array.isArray(parsed.results) && parsed.results.length === CALENDAR_START.length) {
      const items = parsed.results as Array<Record<string, unknown>>;
      valid = CALENDAR_START.every(
        (name, index) =>
          items[index]?.app === "calendar" && items[index]?.name === name && typeof items[index]?.passed === "boolean",
      );
      results = items as JourneyResult[];
    }
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new JourneyAbortError("The calendar checkpoint is missing, incomplete or invalid");
  }
  if (results[0].passed !== true) {
    throw new JourneyAbortError("The calendar authentication prerequisite failed");
  }
  return results;
}

function listYamlFlows(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".yaml"))
    .sort()
    .map((name) => join(dir, name));
}

export async function runMailTail(platform: string, scenariosDir: string, results: JourneyResult[]): Promise<void> {
  if (!results.filter((result) => result.app === "mail").every((result) => result.passed)) {
    throw new JourneyAbortError("The mail content prerequisites failed");
  }
  const backend = backendPid(runDeps.psArgs);
  if (backend === null) {
    throw new Error("Refusing to suspend a process outside the disposable backend");
  }
  runDeps.kill(backend, "SIGSTOP");
  let offlinePassed = false;
  try {
    offlinePassed = await runDeps.runJourney(platform, "mail", join(scenariosDir, "mail/offline.yaml"), results, false);
  } finally {
    runDeps.kill(backend, "SIGCONT");
  }
  if (!offlinePassed) {
    throw new JourneyAbortError("The mail offline-read prerequisite failed");
  }
  runDeps.waitApi();
  if (!(await runDeps.runJourney(platform, "mail", join(scenariosDir, "common/online-recovery.yaml"), results))) {
    throw new JourneyAbortError("The mail online-recovery prerequisite failed");
  }
  for (const flow of listYamlFlows(join(scenariosDir, "mail"))) {
    const stem = basename(flow, ".yaml");
    if (CONVERSATION_JOURNEYS.has(stem) && !(await runDeps.runJourney(platform, "mail", flow, results))) {
      throw new JourneyAbortError("The mail conversation prerequisite failed");
    }
  }
  await runDeps.runJourney(platform, "mail", join(scenariosDir, "mail/sign-out.yaml"), results);
}

export async function runSmoke(platform: string): Promise<void> {
  const app = process.env.E2E_APP ?? "";
  if (app !== "" && app !== "calendar" && app !== "mail") {
    throw new JourneyAbortError("E2E_APP must be empty, calendar or mail");
  }
  const results: JourneyResult[] = [];
  for (const [owner, name] of SMOKE[app]) {
    if (!(await runDeps.runJourney(platform, owner, join(runDeps.repo, `e2e/native/${owner}/${name}.yaml`), results))) {
      break;
    }
  }
  runDeps.publish(results);
  if (results.length !== SMOKE[app].length || !results.every((result) => result.passed)) {
    throw new JourneyAbortError("Native smoke journeys failed");
  }
}

export async function main(platform: string, diagnostic = false, resume = false): Promise<void> {
  const requested = process.env.E2E_APP;
  const apps: readonly AppName[] = requested ? [requested as AppName] : APPS;
  if (apps.some((app) => app !== "calendar" && app !== "mail")) {
    throw new JourneyAbortError("E2E_APP must be calendar or mail");
  }
  const results = resume ? calendarCheckpoint() : [];
  const scenarios = join(runDeps.repo, "e2e/native");
  if (diagnostic) {
    if (platform !== "ios") {
      throw new JourneyAbortError("The focused diagnostic supports iOS only");
    }
    for (const name of CALENDAR_START) {
      if (!(await runDeps.runJourney(platform, "calendar", join(scenarios, `calendar/${name}.yaml`), results))) {
        throw new JourneyAbortError("The focused iOS diagnostic failed");
      }
    }
    runDeps.publish(results);
    return;
  }
  // Mail unlocks the account Calendar sets up, so a Mail-only run signs in through Calendar first.
  if (
    apps.length === 1 &&
    apps[0] === "mail" &&
    !(await runDeps.runJourney(platform, "calendar", join(scenarios, "calendar/01-authentication.yaml"), results))
  ) {
    throw new JourneyAbortError("The calendar authentication prerequisite failed");
  }
  for (const app of apps) {
    const flows = listYamlFlows(join(scenarios, app)).filter((flowPath) => {
      const fileName = basename(flowPath);
      const stem = basename(flowPath, ".yaml");
      return (
        fileName !== "offline.yaml" &&
        fileName !== "sign-out.yaml" &&
        !CONVERSATION_JOURNEYS.has(stem) &&
        !(resume && app === "calendar" && (CALENDAR_START as readonly string[]).includes(stem))
      );
    });
    if (flows.length === 0) {
      throw new Error(`No ${app} user journeys found`);
    }
    for (let index = 0; index < flows.length; index++) {
      const passed = await runDeps.runJourney(platform, app, flows[index], results);
      if (index === 0 && !passed) {
        throw new JourneyAbortError(`The ${app} authentication/content prerequisite failed`);
      }
    }
  }
  if (apps.includes("mail")) {
    await runMailTail(platform, scenarios, results);
  }
  runDeps.publish(results);
  const expected =
    apps.reduce((sum, app) => sum + listYamlFlows(join(scenarios, app)).length, 0) +
    (apps.includes("mail") ? 1 : 0) +
    (apps.length === 1 && apps[0] === "mail" ? 1 : 0);
  if (results.length !== expected || !results.every((result) => result.passed)) {
    throw new JourneyAbortError("Native end-to-end journeys failed or required scenarios did not run");
  }
}

if (isMainModule(import.meta.url)) {
  const [, , first, ...rest] = process.argv;
  try {
    if (first === "collect") {
      const saved = join(directory(), "artifacts/results.json");
      const results: JourneyResult[] = existsSync(saved)
        ? (JSON.parse(readFileSync(saved, "utf8")) as { results: JourneyResult[] }).results
        : [{ app: "setup", name: "setup-did-not-complete", passed: false, seconds: 0 }];
      publish(results, true);
    } else if (rest.length === 0) {
      await main(first);
    } else if (rest.length === 1 && rest[0] === "--calendar-start") {
      await runCalendarStart(first);
    } else if (rest.length === 1 && rest[0] === "--diagnostic") {
      await main(first, true, false);
    } else if (rest.length === 1 && rest[0] === "--continue") {
      await main(first, false, true);
    } else if (rest.length === 1 && rest[0] === "--smoke") {
      await runSmoke(first);
    } else {
      throw new JourneyAbortError("Unknown journey arguments");
    }
  } catch (error) {
    if (error instanceof JourneyAbortError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}
