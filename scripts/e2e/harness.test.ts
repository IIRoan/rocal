import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

import { REPO, directory, sleepMs } from "./common.ts";
import { buildDeps, keepNativeLayer, refreshJavascript, restoreBinaries } from "./build.ts";
import { connectivityDeps, type ConnectivityStatus } from "./connectivity.ts";
import { fnmatchCase } from "./coverage-profile.ts";
import { deviceDeps, ios as bootIos } from "./device.ts";
import {
  CALENDAR_START,
  JourneyAbortError,
  MaestroInterruptedError,
  MaestroTimeoutError,
  SMOKE,
  agendaAnchorDate,
  agendaAnchorLabel,
  captureFailureHierarchy,
  captureMailHttpFailures,
  collectReaderTimings,
  exportFailedStepHierarchy,
  failureDetails,
  failureKind,
  mailHttpFailures,
  main as runJourneysMain,
  publish,
  runCalendarStart,
  runDeps,
  runJourney,
  runMaestro,
  runSmoke,
  sanitizedHierarchy,
  type JourneyResult,
} from "./run.ts";

const ANDROID_READY: ConnectivityStatus = {
  backendAlive: true,
  hostHealthy: true,
  deviceState: "device",
  reverse: { "4001": true, "59000": true },
};

// A Maestro stand-in: its host child signals readiness, then acts only once the test opens the gate after the parent's deadline.
const GATED_PARENT = `
const { spawn } = require("node:child_process");
const { existsSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const work = process.argv[1];
const mode = process.argv[2];
const childCode = \`
const { existsSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const work = process.argv[1];
writeFileSync(join(work, "child-ready"), String(process.pid));
const deadline = Date.now() + 60000;
const poll = setInterval(() => {
  if (existsSync(join(work, "gate")) || Date.now() >= deadline) {
    clearInterval(poll);
    writeFileSync(join(work, "acted"), "child acted");
  }
}, 20);
\`;
const child = spawn(process.execPath, ["-e", childCode, work], { stdio: "ignore" });
child.unref();
const waitChild = setInterval(() => {
  if (existsSync(join(work, "child-ready"))) {
    clearInterval(waitChild);
    process.stdout.write("leader-ready\\n");
    if (mode === "sleep") {
      setTimeout(() => {}, 600000);
    } else {
      process.exit(0);
    }
  }
}, 20);
`;

const defaultBuildDeps = { ...buildDeps };
const defaultConnectivityDeps = { ...connectivityDeps };
const defaultDeviceDeps = { ...deviceDeps };
const defaultRunDeps = { ...runDeps };
let savedEnv: NodeJS.ProcessEnv = {};
let tempDirs: string[] = [];

function makeTempDir(prefix = "solace-e2e-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setEnv(values: Record<string, string | undefined>, clear = false): void {
  if (clear) {
    for (const key of Object.keys(process.env)) {
      if (key !== "PATH") delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function walkAll(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    results.push(full);
    if (!lstatSync(full).isSymbolicLink() && statSync(full).isDirectory()) {
      results.push(...walkAll(full));
    }
  }
  return results;
}

function readRegularNonSymlink(filePath: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readAllFilesBytes(dir: string): Buffer {
  const chunks: Buffer[] = [];
  for (const file of walkAll(dir)) {
    const bytes = readRegularNonSymlink(file);
    if (bytes !== null) {
      chunks.push(bytes);
    }
  }
  return Buffer.concat(chunks);
}

beforeEach(() => {
  savedEnv = { ...process.env };
  tempDirs = [];
  Object.assign(buildDeps, defaultBuildDeps);
  Object.assign(connectivityDeps, defaultConnectivityDeps);
  Object.assign(deviceDeps, defaultDeviceDeps);
  Object.assign(runDeps, defaultRunDeps);
  runDeps.captureMailHttpFailures = () => {};
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value !== undefined) process.env[key] = value;
  }
  Object.assign(buildDeps, defaultBuildDeps);
  Object.assign(connectivityDeps, defaultConnectivityDeps);
  Object.assign(deviceDeps, defaultDeviceDeps);
  Object.assign(runDeps, defaultRunDeps);
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function runGatedMaestro(mode: "exit" | "sleep", timeoutSeconds: number, abortSignal?: AbortSignal) {
  const work = makeTempDir("solace-maestro-gate-");
  const logPath = join(work, "maestro.log");
  const reserved: boolean[] = [];
  const realKillpg = defaultRunDeps.killpg;
  runDeps.killpg = (group, sig) => {
    // Signal 0 reaches an unreaped leader; once reaped, its id is free for reuse and must never be signaled as a group.
    try {
      process.kill(group, 0);
      reserved.push(true);
    } catch {
      reserved.push(false);
    }
    realKillpg(group, sig);
  };
  let outcome: number | Error;
  try {
    outcome = await runMaestro([process.execPath, "-e", GATED_PARENT, work, mode], { ...process.env }, logPath, timeoutSeconds, abortSignal);
  } catch (error) {
    outcome = error as Error;
  }
  expect(reserved.every(Boolean)).toBe(true);
  expect(reserved.length).toBe(mode === "exit" ? 0 : 1);
  // The child was alive and ready before the parent's deadline, so a missing action below is never a startup race.
  expect(existsSync(join(work, "child-ready"))).toBe(true);
  expect(readFileSync(logPath, "utf8")).toContain("leader-ready");
  writeFileSync(join(work, "gate"), "");
  await sleepMs(400);
  return { outcome, acted: existsSync(join(work, "acted")) };
}

describe("Native E2E harness", () => {
  it("native API cache tracks shared timezone data", () => {
    const workflow = readFileSync(join(REPO, ".github/workflows/native-e2e-harness.yml"), "utf8");
    const key = /key: native-e2e-xtask-[^\n]+hashFiles\(([^)]*)\)/.exec(workflow);
    expect(key).not.toBeNull();
    const patterns = Array.from(key![1].matchAll(/'([^']+)'/g), (match) => match[1]);
    const source = join(REPO, "apps/backend/src/integrations/ics/zones.rs");
    const includes = Array.from(readFileSync(source, "utf8").matchAll(/include_str!\(\s*"([^"]+)"/g), (match) => match[1]);
    expect(includes.length).toBeGreaterThan(0);
    for (const include of includes) {
      const asset = relative(REPO, resolve(dirname(source), include)).replace(/\\/g, "/");
      expect(patterns.some((pattern) => fnmatchCase(asset, pattern))).toBe(true);
    }
  });

  it("persistence scope is a literal argument and empty scope checks both apps", () => {
    const workflow = readFileSync(join(REPO, ".github/workflows/native-e2e-journeys.yml"), "utf8");
    const step = workflow.split("- name: Check persisted encryption and account state\n")[1].split("- name:")[0];
    const command = step.split("        run: ")[1].trimEnd();
    const script = command.startsWith("|\n")
      ? command
          .slice(2)
          .split("\n")
          .map((line) => line.replace(/^          /, ""))
          .join("\n")
      : command;
    const root = makeTempDir();
    const executable = join(root, "target/debug/xtask");
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(
      executable,
      `#!${process.execPath}\nconst fs = require("node:fs");\nfs.writeFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)));\n`,
    );
    chmodSync(executable, 0o755);
    const captured = join(root, "arguments.json");
    const sentinel = join(root, "must-not-execute");
    for (const app of ["", "calendar", "mail", `calendar; touch ${sentinel}`]) {
      const result = spawnSync("bash", ["-e", "-c", script.replace("${{ inputs.app }}", app)], {
        cwd: root,
        env: { ...process.env, E2E_APP: app, CAPTURE: captured },
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(JSON.parse(readFileSync(captured, "utf8"))).toEqual(app ? ["e2e", "verify", app] : ["e2e", "verify"]);
      expect(existsSync(sentinel)).toBe(false);
    }
  });

  it("mail HTTP diagnostics keep only fixed operations and statuses", () => {
    const content = `private-token-sentinel recipient@example.com
Mail API request failed { operation: 'bootstrap', statusCode: 503, body: 'private-response-sentinel' }
Mail API request failed {"operation":"token","statusCode":403,"cookie":"private-cookie-sentinel"}
Mail API request failed {"operation":"recipient@example.com","statusCode":500}
Mail API request failed {"operation":"directory","statusCode":999}
`;
    expect(mailHttpFailures(content)).toEqual([
      { operation: "bootstrap", statusCode: 503 },
      { operation: "token", statusCode: 403 },
    ]);
    expect(mailHttpFailures(content.repeat(100)).length).toBe(26);
  });

  it("mail HTTP diagnostics read iOS events without exporting raw logs", () => {
    const folder = makeTempDir();
    const target = join(folder, "http.json");
    const raw = JSON.stringify([
      {
        eventMessage:
          'Mail API request failed {"operation":"account-status","statusCode":409,"secret":"private-sentinel"}',
      },
    ]);
    const calls: Array<{ command: readonly string[]; timeoutMs?: number }> = [];
    runDeps.execSync = (command, options) => {
      calls.push({ command, timeoutMs: options.timeoutMs });
      return { status: 0, stdout: raw };
    };
    captureMailHttpFailures("ios", { id: "synthetic-device" }, target);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({
      available: true,
      failures: [{ operation: "account-status", statusCode: 409 }],
    });
    expect(readFileSync(target, "utf8")).not.toContain("private-sentinel");
    expect(calls[0].timeoutMs).toBe(20_000);
    expect(calls[0].command).toContain("--info");

    runDeps.execSync = () => {
      throw new Error("private-error-sentinel");
    };
    captureMailHttpFailures("ios", { id: "synthetic-device" }, target);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ available: false, failures: [] });
  });

  it("iOS uses a phone supported by the selected runtime", () => {
    const previousPhone = { name: "iPhone 17 Pro Max", identifier: "iPhone-17-Pro-Max" };
    const standardPhone = { name: "iPhone 18 Pro Max", identifier: "iPhone-18-Pro-Max" };
    const duo = { name: "iPhone Duo", identifier: "iPhone-Duo" };
    const tablet = { name: "iPad Air", identifier: "iPad-Air" };
    const simulators = {
      devicetypes: [previousPhone, standardPhone, duo, tablet],
      runtimes: [
        {
          version: "27.0",
          identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0",
          isAvailable: true,
          supportedDeviceTypes: [tablet, standardPhone],
        },
        {
          version: "27.1",
          identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-1",
          isAvailable: true,
          supportedDeviceTypes: [duo],
        },
      ],
    };
    for (const [runtime, phone] of [
      ["27.0", standardPhone],
      ["27.1", duo],
    ] as const) {
      const work = makeTempDir();
      mkdirSync(join(work, "private"), { recursive: true });
      setEnv({ DEVELOPER_DIR: work, SOLACE_E2E_IOS_RUNTIME: runtime });
      const outputs = [JSON.stringify(simulators), "test-device"];
      const outputCalls: Array<readonly string[]> = [];
      deviceDeps.directory = () => work;
      deviceDeps.run = () => "";
      deviceDeps.output = (cmd) => {
        outputCalls.push(cmd);
        return outputs.shift() ?? "";
      };
      bootIos();
      const identifier = `com.apple.CoreSimulator.SimRuntime.iOS-${runtime.replace(".", "-")}`;
      expect(outputCalls[outputCalls.length - 1]).toEqual(["xcrun", "simctl", "create", "Solace E2E", phone.identifier, identifier]);
    }
  });

  it("Maestro keeps normal exit codes and output and never kills a reaped group", async () => {
    const temp = makeTempDir();
    let killpgCalls = 0;
    runDeps.killpg = (group, sig) => {
      killpgCalls++;
      defaultRunDeps.killpg(group, sig);
    };
    for (const expected of [0, 3]) {
      const logPath = join(temp, `exit-${expected}.log`);
      const script = `process.stdout.write("normal-output\\n"); process.stderr.write("normal-error\\n"); process.exit(${expected});`;
      const code = await runMaestro([process.execPath, "-e", script], { ...process.env }, logPath, 30);
      expect(code).toBe(expected);
      expect(readFileSync(logPath, "utf8").trim().split(/\s+/).sort()).toEqual(["normal-error", "normal-output"]);
    }
    expect(killpgCalls).toBe(0);
    // The leader was reaped by a normal wait, so its group id may already name an unrelated process group.
    const { outcome, acted } = await runGatedMaestro("exit", 30);
    expect(outcome).toBe(0);
    expect(acted).toBe(true);
  });

  it("Maestro timeout stops its host children before reaping the leader", async () => {
    const { outcome, acted } = await runGatedMaestro("sleep", 1.5);
    expect(outcome).toBeInstanceOf(MaestroTimeoutError);
    expect(acted).toBe(false);
  });

  it("an interrupted Maestro run does not orphan its new session", async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 600);
    try {
      const { outcome, acted } = await runGatedMaestro("sleep", 60, controller.signal);
      expect(outcome).toBeInstanceOf(MaestroInterruptedError);
      expect(acted).toBe(false);
    } finally {
      clearTimeout(timer);
    }
  });

  it("macOS and container mail fixtures use the same Stalwart release", () => {
    const dockerfile = readFileSync(join(REPO, "apps/stalwart/test-env/Dockerfile"), "utf8");
    const target = /FROM stalwartlabs\/stalwart:v([^@\s]+)@sha256:/.exec(dockerfile);
    expect(target).not.toBeNull();
    const tools = JSON.parse(readFileSync(join(REPO, "scripts/e2e/tools.json"), "utf8")) as Record<
      string,
      { url: string; sha256: string }
    >;
    for (const arch of ["arm64", "x86_64"]) {
      const tool = tools[`stalwart-${arch}`];
      expect(tool.url).toContain(`/releases/download/v${target?.[1]}/`);
      expect(tool.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("focused iOS diagnostic runs authentication and calendar in order and stops on failure", async () => {
    const calls: Array<[string, string, string]> = [];
    let publishCalls = 0;
    let shouldPass = true;
    runDeps.runJourney = async (platform, app, flow) => {
      calls.push([platform, app, basename(flow, ".yaml")]);
      return shouldPass;
    };
    runDeps.publish = () => {
      publishCalls++;
    };
    await runJourneysMain("ios", true);
    expect(calls).toEqual([
      ["ios", "calendar", "01-authentication"],
      ["ios", "calendar", "02-calendar-management"],
    ]);
    expect(publishCalls).toBe(1);

    calls.length = 0;
    publishCalls = 0;
    shouldPass = false;
    await expect(runJourneysMain("ios", true)).rejects.toThrow(/failed/);
    expect(calls.length).toBe(1);
    expect(publishCalls).toBe(0);

    calls.length = 0;
    await expect(runJourneysMain("android", true)).rejects.toThrow(/iOS only/);
    expect(calls.length).toBe(0);
  });

  it("smoke profiles keep content and account prerequisites and stop at the first failure", async () => {
    for (const steps of Object.values(SMOKE)) {
      for (const [owner, name] of steps) {
        expect(existsSync(join(REPO, `e2e/native/${owner}/${name}.yaml`))).toBe(true);
      }
    }
    const calls: Array<[string, string]> = [];
    let publishCalls = 0;
    let shouldPass = true;
    runDeps.publish = () => {
      publishCalls++;
    };
    runDeps.runJourney = async (_platform, owner, flow, results) => {
      const rel = relative(join(REPO, `e2e/native/${owner}`), flow)
        .replace(/\.yaml$/, "")
        .replace(/\\/g, "/");
      calls.push([owner, rel]);
      results.push({ app: owner, name: basename(flow, ".yaml"), passed: shouldPass, seconds: 0 });
      return shouldPass;
    };

    setEnv({ E2E_APP: "mail" });
    await runSmoke("ios");
    expect(calls).toEqual([
      ["calendar", "smoke/01-authentication"],
      ["mail", "01-unlock-and-draft"],
      ["mail", "smoke/02-delivery-and-reader"],
      ["mail", "07-conversation-first-message"],
      ["mail", "sign-out"],
    ]);
    expect(publishCalls).toBe(1);

    calls.length = 0;
    publishCalls = 0;
    setEnv({ E2E_APP: "" });
    await runSmoke("android");
    expect(calls).toEqual([
      ["calendar", "smoke/01-authentication"],
      ["calendar", "smoke/03-events"],
      ["mail", "01-unlock-and-draft"],
      ["mail", "smoke/02-delivery-and-reader"],
      ["mail", "07-conversation-first-message"],
      ["mail", "sign-out"],
    ]);
    expect(publishCalls).toBe(1);

    calls.length = 0;
    shouldPass = false;
    setEnv({ E2E_APP: "calendar" });
    await expect(runSmoke("ios")).rejects.toThrow(/smoke journeys failed/);
    expect(calls).toEqual([["calendar", "smoke/01-authentication"]]);

    setEnv({ E2E_APP: "unknown" });
    await expect(runSmoke("ios")).rejects.toThrow(/calendar or mail/);
  });

  it("smoke never continues after a failed content or account prerequisite", async () => {
    for (const [app, steps] of Object.entries(SMOKE)) {
      for (let failedIndex = 0; failedIndex < steps.length; failedIndex++) {
        const calls: Array<[string, string]> = [];
        runDeps.publish = () => {};
        runDeps.runJourney = async (_platform, owner, flow, results) => {
          const rel = relative(join(REPO, `e2e/native/${owner}`), flow)
            .replace(/\.yaml$/, "")
            .replace(/\\/g, "/");
          calls.push([owner, rel]);
          const passed = calls.length <= failedIndex;
          results.push({ app: owner, name: basename(flow, ".yaml"), passed, seconds: 0 });
          return passed;
        };
        setEnv({ E2E_APP: app });
        await expect(runSmoke("android")).rejects.toThrow(/smoke journeys failed/);
        expect(calls).toEqual(steps.slice(0, failedIndex + 1).map(([o, n]) => [o, n]));
      }
    }
  });

  it("JavaScript refresh reuses the cached native app and its own hermesc", () => {
    const temp = makeTempDir();
    const root = join(temp, "solace-e2e");
    setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
    const layer = join(directory(), "native/mail");
    mkdirSync(join(layer, "mail.app"), { recursive: true });
    writeFileSync(join(layer, "mail.app/Solace"), "native");
    writeFileSync(join(layer, "hermesc"), "");
    const commands: string[][] = [];
    const answers = ["warning\n/repo/apps/native-mail/index.ts\n", "/repo/node_modules/@expo/cli/build/bin/cli\n"];
    buildDeps.capture = () => answers.shift() ?? "";
    buildDeps.run = (command) => {
      commands.push([...command]);
      return "";
    };
    refreshJavascript("mail");
    const target = join(root, "binaries/mail.app");
    expect(readFileSync(join(target, "Solace"), "utf8")).toBe("native");
    const [embed, compileBytecode, sign] = commands;
    expect(embed.slice(1, 3)).toEqual(["/repo/node_modules/@expo/cli/build/bin/cli", "export:embed"]);
    expect(embed[embed.indexOf("--entry-file") + 1]).toBe("/repo/apps/native-mail/index.ts");
    expect(
      ["--dev", "--minify", "--assets-dest"].map((flag) => embed[embed.indexOf(flag) + 1]),
    ).toEqual(["false", "false", target]);
    expect(compileBytecode.slice(0, 4)).toEqual([join(layer, "hermesc"), "-emit-binary", "-O", "-out"]);
    expect(compileBytecode[4]).toBe(join(target, "main.jsbundle"));
    expect(sign.slice(0, 3)).toEqual(["codesign", "--force", "--sign"]);
    expect(sign[sign.length - 1]).toBe(target);
  });

  it("a native layer without its hermesc is not cached", () => {
    const temp = makeTempDir();
    const project = join(temp, "project");
    mkdirSync(join(project, "ios/Pods/hermes-engine"), { recursive: true });
    setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: join(temp, "solace-e2e") }, true);
    expect(() => keepNativeLayer(project, join(project, "built.app"), "mail")).toThrow(/no hermesc/);
  });

  it("staged calendar failures stay visible and continue the remaining suite", async () => {
    const temp = makeTempDir();
    const repository = join(temp, "repository");
    const calendar = ["01-authentication", "02-calendar-management", "03-content", "04-dependent"];
    for (const [app, names] of [
      ["calendar", calendar],
      ["mail", ["01-unlock", "offline", "sign-out"]],
    ] as const) {
      const parent = join(repository, "e2e/native", app);
      mkdirSync(parent, { recursive: true });
      for (const name of names) writeFileSync(join(parent, `${name}.yaml`), "");
    }
    const expected: Array<[string, string]> = [
      ...calendar.map((name): [string, string] => ["calendar", name]),
      ...(["01-unlock", "offline", "online-recovery", "sign-out"] as const).map((name): [string, string] => ["mail", name]),
    ];
    const failureCases: Array<[string, string] | null> = [null, expected[0], expected[1], expected[2]];
    for (let index = 0; index < failureCases.length; index++) {
      const failed = failureCases[index];
      const calls: Array<[string, string]> = [];
      const outputFile = join(temp, `output-${index}`);
      const root = join(temp, String(index), "solace-e2e");
      setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root, GITHUB_OUTPUT: outputFile }, true);
      let killCalled = false;
      runDeps.repo = repository;
      runDeps.psArgs = () => "xtask e2e serve";
      runDeps.waitApi = () => {};
      runDeps.kill = () => {
        killCalled = true;
      };
      runDeps.runJourney = async (_platform, app, flow, results) => {
        const stem = basename(flow, ".yaml");
        calls.push([app, stem]);
        const passed = !(failed && failed[0] === app && failed[1] === stem);
        results.push({ app, name: stem, passed, seconds: 1 });
        publish(results);
        return passed;
      };
      writeFileSync(join(directory(), "private/backend.pid"), "4242");
      if (failed === null || failed === expected[2]) {
        await runCalendarStart("ios");
      } else {
        await expect(runCalendarStart("ios")).rejects.toBeInstanceOf(JourneyAbortError);
      }
      expect(calls).toEqual(expected.slice(0, failed === expected[0] ? 1 : 2));
      if (failed === expected[0]) {
        expect(existsSync(outputFile)).toBe(false);
        await expect(runJourneysMain("ios", false, true)).rejects.toBeInstanceOf(JourneyAbortError);
        expect(killCalled).toBe(false);
      } else {
        expect(readFileSync(outputFile, "utf8")).toBe("ready=true\n");
        if (failed === null) {
          await runJourneysMain("ios", false, true);
        } else {
          await expect(runJourneysMain("ios", false, true)).rejects.toBeInstanceOf(JourneyAbortError);
        }
        expect(calls).toEqual(failed === expected[2] ? expected.slice(0, 3) : expected);
        expect(killCalled).toBe(failed !== expected[2]);
        const rows = (JSON.parse(readFileSync(join(directory(), "artifacts/results.json"), "utf8")) as { results: JourneyResult[] })
          .results;
        expect(rows.length).toBe(calls.length);
        expect(rows.filter((row) => !row.passed).map((row) => row.name)).toEqual(failed === null ? [] : [failed[1]]);
      }
    }
  });

  it("split iOS jobs run only their app and mail signs in through calendar first", async () => {
    const temp = makeTempDir();
    const repository = join(temp, "repository");
    for (const [app, names] of [
      ["calendar", ["01-authentication", "02-calendar-management", "03-content"]],
      ["mail", ["01-unlock", "offline", "sign-out"]],
    ] as const) {
      const parent = join(repository, "e2e/native", app);
      mkdirSync(parent, { recursive: true });
      for (const name of names) writeFileSync(join(parent, `${name}.yaml`), "");
    }
    const mailRun: Array<[string, string]> = [
      ["calendar", "01-authentication"],
      ["mail", "01-unlock"],
      ["mail", "offline"],
      ["mail", "online-recovery"],
      ["mail", "sign-out"],
    ];
    const cases: Array<[string, [string, string] | null, boolean, Array<[string, string]>]> = [
      [
        "calendar",
        null,
        true,
        [
          ["calendar", "01-authentication"],
          ["calendar", "02-calendar-management"],
          ["calendar", "03-content"],
        ],
      ],
      ["mail", null, false, mailRun],
      ["mail", mailRun[0], false, mailRun.slice(0, 1)],
      ["contacts", null, false, []],
    ];
    for (let index = 0; index < cases.length; index++) {
      const [app, failed, staged, expected] = cases[index];
      const calls: Array<[string, string]> = [];
      const root = join(temp, String(index), "solace-e2e");
      setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root, E2E_APP: app }, true);
      let killCalled = false;
      runDeps.repo = repository;
      runDeps.psArgs = () => "xtask e2e serve";
      runDeps.waitApi = () => {};
      runDeps.kill = () => {
        killCalled = true;
      };
      runDeps.runJourney = async (_platform, journeyApp, flow, results) => {
        const stem = basename(flow, ".yaml");
        calls.push([journeyApp, stem]);
        const passed = !(failed && failed[0] === journeyApp && failed[1] === stem);
        results.push({ app: journeyApp, name: stem, passed, seconds: 1 });
        publish(results);
        return passed;
      };
      writeFileSync(join(directory(), "private/backend.pid"), "4242");
      if (staged) await runCalendarStart("ios");
      if (failed === null && app !== "contacts") {
        await runJourneysMain("ios", false, staged);
      } else {
        await expect(runJourneysMain("ios", false, staged)).rejects.toBeInstanceOf(JourneyAbortError);
      }
      expect(calls).toEqual(expected);
      expect(killCalled).toBe(app === "mail" && failed === null);
    }
  });

  it("calendar continuation rejects missing, reordered, duplicate, and invalid results", async () => {
    const temp = makeTempDir();
    setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: join(temp, "solace-e2e") }, true);
    const target = join(directory(), "artifacts/results.json");
    const prefix = CALENDAR_START.map((name) => ({ app: "calendar", name, passed: true, seconds: 1 }));
    const invalid: unknown[] = [
      null,
      {},
      [],
      prefix.slice(0, 1),
      [...prefix].reverse(),
      [prefix[0], prefix[0]],
      [{ ...prefix[0], passed: false }, prefix[1]],
      [prefix[0], { ...prefix[1], passed: "true" }],
    ];
    let runCalls = 0;
    runDeps.runJourney = async () => {
      runCalls++;
      return true;
    };
    for (const results of invalid) {
      writeFileSync(target, JSON.stringify({ results }));
      await expect(runJourneysMain("ios", false, true)).rejects.toBeInstanceOf(JourneyAbortError);
    }
    unlinkSync(target);
    await expect(runJourneysMain("ios", false, true)).rejects.toBeInstanceOf(JourneyAbortError);
    expect(runCalls).toBe(0);
  });

  it("failure assertion target exports only known labels without credentials", () => {
    const root = makeTempDir();
    const log = join(root, "log.txt");
    writeFileSync(log, "Flow failed");
    const traces = join(root, "traces");
    mkdirSync(traces);
    for (const [selector, expected] of [
      ["(q|Q)", "software-keyboard"],
      ["sign-in-email", "sign-in-email"],
      ["Welcome back", "sign-in-screen"],
      ["private-unknown", null],
    ] as const) {
      const assertion = { selector, text: "password-secret-sentinel" };
      writeFileSync(
        join(traces, "commands.json"),
        JSON.stringify([{ command: { assertConditionCommand: assertion }, metadata: { status: "FAILED" } }]),
      );
      const details = failureDetails(log, null, traces, "maestro-failure");
      expect(details.assertionTarget).toBe(expected);
      expect(details.step).toBe(1);
      expect(JSON.stringify(details)).not.toContain("secret-sentinel");
      expect(JSON.stringify(details)).not.toContain("private-unknown");
    }
    writeFileSync(
      join(traces, "commands.json"),
      JSON.stringify([
        { command: { assertConditionCommand: { selector: "(q|Q)" } }, metadata: { status: "FAILED" } },
        { command: { assertConditionCommand: { selector: "private-unknown" } }, metadata: { status: "FAILED" } },
      ]),
    );
    let details = failureDetails(log, null, traces, "maestro-failure");
    expect(details.assertionTarget).toBeNull();
    expect(details.step).toBe(2);

    writeFileSync(
      join(traces, "commands.json"),
      JSON.stringify([
        { command: { assertConditionCommand: { selector: "(q|Q)" } }, metadata: { status: "FAILED" } },
        { command: { inputTextCommand: { text: "password-secret-sentinel" } }, metadata: { status: "FAILED" } },
      ]),
    );
    details = failureDetails(log, null, traces, "maestro-failure");
    expect(details.command).toBe("inputText");
    expect(details.step).toBe(2);
    expect(details.assertionTarget).toBeNull();
    expect(JSON.stringify(details)).not.toContain("secret-sentinel");
  });

  it("failed journey uses its original hierarchy and exports only bounded timings", async () => {
    const temp = makeTempDir();
    const root = join(temp, "solace-e2e");
    setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
    const fixture = { email: "email-secret-sentinel", password: "password-secret-sentinel" };
    const privateDir = join(directory(), "private");
    writeFileSync(join(privateDir, "device.json"), JSON.stringify({ id: "synthetic-device" }));
    writeFileSync(join(privateDir, "fixture.json"), JSON.stringify(fixture));
    writeFileSync(join(privateDir, "maestro-path"), "synthetic-maestro");
    const original = {
      attributes: { text: "Original failed screen email-secret-sentinel", private: "never-export" },
      children: [{ attributes: { "resource-id": "sign-in-password", text: "password-secret-sentinel" } }],
    };
    let originalAvailable = true;
    let commandCalls = 0;
    runDeps.log = () => {};
    runDeps.captureFailureScreenshot = () => {};
    runDeps.runMaestro = async (_command, _env, logFile) => {
      commandCalls++;
      const traces = join(privateDir, "maestro/calendar-synthetic/flow");
      const hierarchy = join(traces, "screen-hierarchy");
      mkdirSync(hierarchy, { recursive: true });
      if (originalAvailable) {
        writeFileSync(join(hierarchy, "step-007-private-selector-sentinel.json"), JSON.stringify(original));
      }
      const entries = [
        { command: { tapOnElement: {} }, metadata: { status: "COMPLETED", timestamp: 99000, duration: 100 } },
        {
          command: { assertConditionCommand: { text: "private-selector-sentinel" } },
          metadata: {
            status: "FAILED",
            timestamp: 100000,
            duration: 45000,
            sequenceNumber: 6,
            evaluatedCommand: { assertConditionCommand: { timeout: "30000", text: "private-selector-sentinel" } },
          },
        },
      ];
      writeFileSync(join(traces, "commands.json"), JSON.stringify(entries));
      writeFileSync(logFile, "Assertion is false");
      return 1;
    };
    runDeps.execSync = (_command, options) => {
      commandCalls++;
      if (options.stdoutFile) {
        writeFileSync(options.stdoutFile, JSON.stringify({ attributes: { text: "Later restarted driver screen" } }));
      }
      return { status: 0 };
    };

    expect(await runJourney("ios", "calendar", "synthetic.yaml", [])).toBe(false);
    const target = join(root, "artifacts/hierarchy/calendar-synthetic.json");
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual(sanitizedHierarchy(original, fixture));
    expect(commandCalls).toBe(1);
    let details = JSON.parse(readFileSync(join(root, "artifacts/failures/calendar-synthetic.json"), "utf8"));
    expect(details.commandDurationMs).toBe(45000);
    expect(details.msSincePreviousTap).toBe(900);
    expect(details.commandTimeoutMs).toBe(30000);
    expect(details.step).toBe(7);
    expect(details.hierarchySource).toBe("failed-step");
    for (const path of walkAll(join(root, "artifacts"))) {
      expect(basename(path)).not.toContain("private-selector-sentinel");
      const bytes = readRegularNonSymlink(path);
      if (bytes !== null) {
        const text = bytes.toString("utf8");
        expect(text).not.toContain("secret-sentinel");
        expect(text).not.toContain("never-export");
      }
    }

    originalAvailable = false;
    commandCalls = 0;
    unlinkSync(join(privateDir, "maestro/calendar-synthetic/flow/screen-hierarchy/step-007-private-selector-sentinel.json"));
    expect(await runJourney("ios", "calendar", "synthetic.yaml", [])).toBe(false);
    expect(commandCalls).toBe(2);
    details = JSON.parse(readFileSync(join(root, "artifacts/failures/calendar-synthetic.json"), "utf8"));
    expect(details.hierarchySource).toBe("post-failure");
    expect(JSON.parse(readFileSync(target, "utf8")).attributes.text).toBe("Later restarted driver screen");
  });

  it("recovered assertion does not replace a later unknown failure", () => {
    const temp = makeTempDir();
    setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: join(temp, "solace-e2e") }, true);
    const root = directory();
    const traces = join(root, "private/traces");
    const hierarchy = join(traces, "screen-hierarchy");
    mkdirSync(hierarchy, { recursive: true });
    const entries = [
      { command: { runFlowCommand: {} }, metadata: { status: "FAILED", sequenceNumber: 0 } },
      { command: { assertConditionCommand: {} }, metadata: { status: "FAILED", sequenceNumber: 2 } },
      { command: { assertConditionCommand: {} }, metadata: { status: "COMPLETED", sequenceNumber: 3 } },
      { command: { backCommand: {} }, metadata: { status: "FAILED", sequenceNumber: 8 } },
    ];
    writeFileSync(join(traces, "commands.json"), JSON.stringify(entries));
    writeFileSync(join(hierarchy, "step-003-stale.json"), JSON.stringify({ attributes: { text: "Recovered failure" } }));
    const expected = { children: [{ attributes: { text: "Current failure" }, children: [] }] };
    writeFileSync(join(hierarchy, "step-009.json"), JSON.stringify(expected));
    const log = join(root, "private/journey.log");
    writeFileSync(log, "Failure");
    const details = failureDetails(log, null, traces, "maestro-failure");
    expect(details.command).toBe("other");
    expect(details.step).toBe(9);
    expect(exportFailedStepHierarchy(traces, {}, "calendar-synthetic", details)).toBe(true);
    const exported = JSON.parse(readFileSync(join(root, "artifacts/hierarchy/calendar-synthetic.json"), "utf8"));
    expect(exported).toEqual(sanitizedHierarchy(expected, {}));
  });

  it("failure timings reject unbounded or non-numeric metadata", () => {
    const root = makeTempDir();
    const log = join(root, "log.txt");
    writeFileSync(log, "Assertion is false");
    const traces = join(root, "traces");
    mkdirSync(traces);
    for (const invalid of [null, true, -1, 1_200_001, "private-timing-sentinel", {}]) {
      const entries = [
        { command: { tapOnElement: {} }, metadata: { status: "COMPLETED", timestamp: 99000, duration: invalid } },
        { command: { assertConditionCommand: { timeout: invalid } }, metadata: { status: "FAILED", timestamp: 100000, duration: invalid } },
      ];
      writeFileSync(join(traces, "commands.json"), JSON.stringify(entries));
      const details = failureDetails(log, null, traces, "assertion");
      expect(details.commandDurationMs).toBeNull();
      expect(details.msSincePreviousTap).toBeNull();
      expect(details.commandTimeoutMs).toBeNull();
      expect(JSON.stringify(details)).not.toContain("private-timing-sentinel");
    }
    for (const timestamp of [null, true, -1, 98000, 1_500_000, "private-timing-sentinel"]) {
      const entries = [
        { command: { tapOnElement: {} }, metadata: { status: "COMPLETED", timestamp: 99000, duration: 100 } },
        { command: { assertConditionCommand: { timeout: null } }, metadata: { status: "FAILED", timestamp, duration: 0 } },
      ];
      writeFileSync(join(traces, "commands.json"), JSON.stringify(entries));
      const details = failureDetails(log, null, traces, "assertion");
      expect(details.commandDurationMs).toBe(0);
      expect(details.msSincePreviousTap).toBeNull();
    }
  });

  it("original hierarchy rejects other steps, invalid JSON, and path escapes", () => {
    for (const kind of ["other-step", "invalid", "array", "oversized", "file-link", "directory-link", "trace-link", "root-link"] as const) {
      const temp = makeTempDir();
      setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: join(temp, "solace-e2e") }, true);
      const root = directory();
      let traces = join(root, "private/traces");
      const flow = join(traces, "flow");
      const hierarchy = join(flow, "screen-hierarchy");
      mkdirSync(hierarchy, { recursive: true });
      const entries = [{ command: { assertConditionCommand: {} }, metadata: { status: "FAILED", sequenceNumber: 6 } }];
      writeFileSync(join(flow, "commands.json"), JSON.stringify(entries));
      const outside = join(root, "private/outside");
      mkdirSync(outside, { recursive: true });
      const external = join(outside, "step-007-private-filename-sentinel.json");
      writeFileSync(external, JSON.stringify({ attributes: { text: "private-outside-sentinel" } }));
      const target = join(hierarchy, basename(external));
      if (kind === "other-step") {
        writeFileSync(join(hierarchy, "step-008-private-filename-sentinel.json"), readFileSync(external));
      } else if (kind === "invalid" || kind === "array") {
        writeFileSync(target, kind === "invalid" ? "private-invalid-sentinel" : "[]");
      } else if (kind === "oversized") {
        writeFileSync(target, "");
        truncateSync(target, 8 * 1024 * 1024 + 1);
      } else if (kind === "file-link") {
        symlinkSync(external, target);
      } else if (kind === "directory-link") {
        rmSync(hierarchy, { recursive: true });
        symlinkSync(outside, hierarchy, "dir");
      } else if (kind === "trace-link") {
        unlinkSync(join(flow, "commands.json"));
        writeFileSync(join(outside, "commands.json"), JSON.stringify(entries));
        symlinkSync(join(outside, "commands.json"), join(flow, "commands.json"));
      } else {
        const linkedDir = join(root, "private/linked");
        symlinkSync(traces, linkedDir, "dir");
        traces = linkedDir;
      }
      expect(exportFailedStepHierarchy(traces, {}, "calendar-synthetic", { step: 7 })).toBe(false);
      expect(existsSync(join(root, "artifacts/hierarchy/calendar-synthetic.json"))).toBe(false);
    }
  });

  it("hierarchy failures report only fixed categories", () => {
    const cases: Array<[string, Error | null, number, string]> = [
      ["exit-status=7", null, 7, ""],
      ["invalid-json", null, 0, "private-invalid-json"],
      ["invalid-shape", null, 0, "[]"],
      ["timeout", new MaestroTimeoutError(["private-command"], 60), 0, ""],
      ["os-error", new Error("private-os-error"), 0, ""],
    ];
    for (const [reason, failure, code, content] of cases) {
      const temp = makeTempDir();
      setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: join(temp, "solace-e2e") }, true);
      directory();
      const logs: string[] = [];
      runDeps.log = (line) => logs.push(line);
      runDeps.execSync = (_command, options) => {
        if (failure) throw failure;
        if (options.stdoutFile) writeFileSync(options.stdoutFile, content);
        return { status: code };
      };
      captureFailureHierarchy("test-maestro", { id: "test-device" }, {}, "test-flow", {});
      const output = logs.join("\n");
      expect(output).toContain(`(${reason}): test-flow`);
      expect(output).not.toContain("private");
    }
  });

  it("mail recovery order and prerequisite failures", async () => {
    const temp = makeTempDir();
    const root = join(temp, "solace-e2e");
    const repository = join(temp, "repository");
    for (const [app, names] of [
      ["calendar", ["01-authentication"]],
      [
        "mail",
        [
          "01-unlock-and-draft",
          "04-mailboxes-and-labels",
          "07-conversation-first-message",
          "08-conversation-replies",
          "09-conversation-reader",
          "offline",
          "sign-out",
        ],
      ],
    ] as const) {
      const parent = join(repository, "e2e/native", app);
      mkdirSync(parent, { recursive: true });
      for (const name of names) writeFileSync(join(parent, `${name}.yaml`), "synthetic");
    }
    setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
    writeFileSync(join(directory(), "private/backend.pid"), "4242");
    const expected = [
      "01-authentication",
      "01-unlock-and-draft",
      "04-mailboxes-and-labels",
      "suspended",
      "offline",
      "resumed",
      "online-recovery",
      "07-conversation-first-message",
      "08-conversation-replies",
      "09-conversation-reader",
      "sign-out",
    ];
    for (const failedCase of [
      null,
      "04-mailboxes-and-labels",
      "offline",
      "online-recovery",
      "07-conversation-first-message",
      "08-conversation-replies",
      "09-conversation-reader",
    ] as const) {
      const steps: string[] = [];
      const suspended: string[] = [];
      runDeps.repo = repository;
      runDeps.psArgs = () => "xtask e2e serve";
      runDeps.waitApi = () => {};
      runDeps.kill = (_pid, sig) => {
        steps.push(sig === "SIGSTOP" ? "suspended" : "resumed");
      };
      runDeps.runJourney = async (_platform, app, flow, results, backendExpected = true) => {
        const stem = basename(flow, ".yaml");
        if (!backendExpected) suspended.push(stem);
        if (stem === "online-recovery") {
          expect(flow).toBe(join(repository, "e2e/native/common/online-recovery.yaml"));
        }
        steps.push(stem);
        const passed = stem !== failedCase;
        results.push({ app, name: stem, passed, seconds: 1 });
        return passed;
      };
      if (failedCase === null) {
        await runJourneysMain("android");
      } else {
        await expect(runJourneysMain("android")).rejects.toBeInstanceOf(JourneyAbortError);
      }
      let end = failedCase === null ? expected.length : expected.indexOf(failedCase) + 1;
      if (failedCase === "offline") end += 1;
      expect(steps).toEqual(expected.slice(0, end));
      // Only the journey that runs against the suspended backend may skip the API health check.
      expect(suspended).toEqual(steps.includes("offline") ? ["offline"] : []);
    }
  });

  it("reader timings export only numeric observations from the expanded body", () => {
    const traces = makeTempDir();
    const entries = [
      {
        metadata: {
          status: "COMPLETED",
          timestamp: 1000,
          duration: 300,
          evaluatedCommand: { tapOnElement: { selector: "private-sender-sentinel" } },
        },
      },
      {
        metadata: {
          status: "COMPLETED",
          timestamp: 1400,
          duration: 200,
          evaluatedCommand: {
            assertConditionCommand: {
              label: "Wait for the expanded message body",
              condition: { visible: { textRegex: "private-body-sentinel", below: { textRegex: "Signature verified" } } },
              timeout: "5000",
            },
          },
        },
      },
      {
        metadata: {
          status: "COMPLETED",
          timestamp: 1700,
          duration: 100,
          evaluatedCommand: {
            assertConditionCommand: {
              condition: { visible: { textRegex: "private-password-sentinel" } },
              timeout: "10000",
            },
          },
        },
      },
    ];
    writeFileSync(join(traces, "commands.json"), JSON.stringify(entries));
    const readings = collectReaderTimings(traces);
    expect(readings).toEqual([{ opening: 1, tapToBodyMs: 600, bodyAssertionMs: 200, bodyWaitBudgetMs: 5000 }]);
    expect(JSON.stringify(readings)).not.toContain("sentinel");
  });

  it("reader timings reject failed, unbounded, and external trace records", () => {
    const root = makeTempDir();
    const traces = join(root, "traces");
    mkdirSync(traces);
    const tap = { metadata: { status: "COMPLETED", timestamp: 1000, duration: 20, evaluatedCommand: { tapOnElement: {} } } };
    const assertion = {
      metadata: {
        status: "COMPLETED",
        timestamp: 1100,
        duration: 20,
        evaluatedCommand: { assertConditionCommand: { condition: { visible: { idRegex: "mail-message-text" } }, timeout: "5000" } },
      },
    };
    for (const update of [{ status: "FAILED" }, { timestamp: true }, { duration: -1 }, { duration: "private-sentinel" }]) {
      const changed = { metadata: { ...assertion.metadata, ...update } };
      writeFileSync(join(traces, "commands.json"), JSON.stringify([tap, changed]));
      expect(collectReaderTimings(traces)).toEqual([]);
    }
    writeFileSync(join(traces, "commands.json"), JSON.stringify([assertion]));
    expect(collectReaderTimings(traces)).toEqual([]);
    unlinkSync(join(traces, "commands.json"));
    writeFileSync(join(root, "outside.json"), JSON.stringify([tap, assertion]));
    symlinkSync(join(root, "outside.json"), join(traces, "commands.json"));
    expect(collectReaderTimings(traces)).toEqual([]);
    const link = join(root, "linked-traces");
    symlinkSync(traces, link, "dir");
    expect(collectReaderTimings(link)).toEqual([]);
  });

  it("a successful conversation cannot skip its reader timing evidence", async () => {
    const temp = makeTempDir();
    const root = join(temp, "solace-e2e");
    setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
    const privateDir = join(directory(), "private");
    writeFileSync(join(privateDir, "device.json"), JSON.stringify({ id: "synthetic-device" }));
    writeFileSync(join(privateDir, "fixture.json"), JSON.stringify({ email: "journey@solace.test", password: "private-fixture" }));
    writeFileSync(join(privateDir, "maestro-path"), "synthetic-maestro");
    const results: JourneyResult[] = [];
    runDeps.log = () => {};
    runDeps.runMaestro = async (_cmd, _env, logFile) => {
      writeFileSync(logFile, "");
      return 0;
    };
    runDeps.captureFailureScreenshot = () => {};
    runDeps.captureFailureHierarchy = () => false;
    expect(await runJourney("ios", "mail", "09-conversation-reader.yaml", results)).toBe(false);
    expect(results[0].reason).toBe("missing-reader-timings");
  });

  it("agenda anchor stays bound to fixture time across day and year rollovers", () => {
    const temp = makeTempDir();
    const fixture = join(temp, "fixture.json");
    writeFileSync(fixture, "{}");
    for (const [iso, expected, key] of [
      ["2026-11-05T23:59:00Z", "October 29, 2026", "2026-10-29"],
      ["2027-01-03T00:01:00Z", "December 27, 2026", "2026-12-27"],
    ] as const) {
      const instant = new Date(iso);
      utimesSync(fixture, instant, instant);
      expect(agendaAnchorLabel(fixture)).toBe(expected);
      expect(agendaAnchorDate(fixture)).toBe(key);
    }
  });

  it("iOS driver failure categories preserve the specific cause", () => {
    const cases: Array<[string, string]> = [
      ["Maestro driver timed out during viewHierarchy", "driver-timeout"],
      ["Maestro driver timed out during viewHierarchy: process main thread busy", "app-main-thread-busy"],
      ["Maestro driver timed out during viewHierarchy. Your app is doing heavy work on the main/UI thread.", "app-main-thread-busy"],
      ["Maestro driver timed out during viewHierarchy: Timed out while evaluating UI query", "ax-query-timeout"],
      ["Maestro driver timed out during viewHierarchy. Your app screen might be too complex.", "ax-query-timeout"],
      ["Error getting main window kAXErrorCannotComplete", "driver-ax-error"],
      ["Request for viewHierarchy failed, because of unknown reason", "driver-ax-error"],
      ["Request failed, the app is not running", "app-not-running"],
      ["The app is not running. It may have crashed or been closed.", "app-not-running"],
      ["App not running during viewHierarchy command", "app-not-running"],
      ["Assertion is false: Welcome back is visible", "assertion"],
      ["Unexpected private response", "maestro-failure"],
    ];
    const temp = makeTempDir();
    const log = join(temp, "maestro.log");
    for (const [message, expected] of cases) {
      writeFileSync(log, message);
      expect(failureKind(log)).toBe(expected);
    }
  });

  it("driver timeouts export only a fixed kind, known call, and exact class", () => {
    const secrets = "UDID-sentinel-1B2C https://url-sentinel.test/api body-sentinel cookie-token-sentinel";
    const startup = "xcuitest.installer.LocalXCTestInstaller$IOSDriverTimeoutException";
    const call = "maestro.MaestroException$DriverTimeout";
    const cases: Array<[string, string, string | null, string, string | null, string | null, string | null]> = [
      [
        "startup-class-and-message",
        `${startup}: iOS driver not ready in time, consider increasing timeout by configuring MAESTRO_DRIVER_STARTUP_TIMEOUT env variable (${secrets})`,
        null,
        "driver-timeout",
        startup,
        "startup",
        null,
      ],
      ["startup-message-only", `Error: iOS driver not ready in time ${secrets}`, null, "maestro-failure", null, null, null],
      [
        "known-call",
        `${call}: Maestro driver timed out during tap call with: {"errorMessage": "${secrets}"}`,
        null,
        "driver-timeout",
        call,
        "call",
        "tap",
      ],
      [
        "known-call-in-junit",
        "1/1 Flow Failed",
        `<testsuite><testcase><failure>Maestro driver timed out during snapshot call with: ${secrets}</failure></testcase></testsuite>`,
        "driver-timeout",
        null,
        "call",
        "snapshot",
      ],
      [
        "unknown-call",
        `Maestro driver timed out during launchRocket${secrets.split(" ")[0]} call with: ${secrets}`,
        null,
        "driver-timeout",
        null,
        "call",
        "other",
      ],
      ["call-class-without-message", `${call} ${secrets}`, null, "maestro-failure", call, null, null],
      ["call-class-with-timeout-marker", `${call} TimeoutException ${secrets}`, null, "driver-timeout", call, "call", "other"],
      ["startup-class-suffix", `${startup}Extra TimeoutException ${secrets}`, null, "driver-timeout", null, "other", null],
      ["startup-class-prefix", `not.${startup} TimeoutException ${secrets}`, null, "driver-timeout", null, "other", null],
      ["call-class-suffix", `${call}Handler TimeoutException ${secrets}`, null, "driver-timeout", "maestro.MaestroException", "other", null],
      ["call-class-nested", `${call}.Inner TimeoutException ${secrets}`, null, "driver-timeout", "maestro.MaestroException", "other", null],
      ["callback-is-not-call", `Maestro driver timed out during tap callback with: ${secrets}`, null, "driver-timeout", null, "other", null],
      ["generic-timeout", `java.net.SocketTimeoutException: timeout ${secrets}`, null, "driver-timeout", "java.net.SocketTimeoutException", "other", null],
      ["not-a-timeout", `Assertion is false: Welcome back is visible ${secrets}`, null, "assertion", null, null, null],
      ["driver-connection", `maestro.DeviceUnreachableException: ${secrets}`, null, "driver-connection", "maestro.DeviceUnreachableException", null, null],
    ];
    for (const [, consoleText, report, reason, exception, kind, called] of cases) {
      const temp = makeTempDir();
      const log = join(temp, "journey.log");
      const junit = join(temp, "journey.xml");
      writeFileSync(log, consoleText);
      if (report) writeFileSync(junit, report);
      expect(failureKind(log, junit)).toBe(reason);
      const details = failureDetails(log, junit, join(temp, "no-traces"), reason, 1);
      expect([details.exceptionType, details.driverTimeoutKind, details.driverTimeoutCall]).toEqual([exception, kind, called]);
      expect(Object.keys(details).sort()).toEqual(
        [
          "reason",
          "exceptionType",
          "command",
          "step",
          "assertionTarget",
          "exitCode",
          "commandDurationMs",
          "msSincePreviousTap",
          "commandTimeoutMs",
          "driverTimeoutKind",
          "driverTimeoutCall",
        ].sort(),
      );
      const exported = JSON.stringify(details);
      for (const secret of secrets.split(" ")) expect(exported).not.toContain(secret);
      expect(exported).not.toContain("launchRocket");
    }
  });

  it("iOS failures export fixed Maestro progress from their own private logs", async () => {
    const email = "journey@solace.test";
    const password = "progress-password-sentinel";
    const device = "UDID-progress-sentinel";
    const installer = "xcuitest.installer.LocalXCTestInstaller";
    const interactor = "maestro.cli.runner.TestSuiteInteractor";
    const consoleLogger = "maestro.cli.runner.CliConsoleListener";
    const record = (logger: string, message: string, method = "start") =>
      `03:35:41.123 [ INFO] ${logger}.${method}: ${message}`;
    const install = [
      record(installer, "start()"),
      record(installer, `[Start] Install XCUITest runner on ${device}`),
      record(installer, "Installing driver with xcodebuild"),
      record("maestro.cli.report.TestDebugReporter", `[Done] Install XCUITest runner on ${device}`, "logSystemInfo"),
      record(installer, `[Start] Running XcUITest with \`xcodebuild test-without-building\` with 22087 and config: ${device}`),
    ];
    const built = [
      ...install,
      record(installer, "[Done] Running XcUITest with `xcodebuild test-without-building`"),
      record(installer, `[Done] Install XCUITest runner on ${device}`),
      record(installer, `[Failed] Perform XCUITest driver status check on ${device}, exception: java.net.ConnectException`),
    ];
    const ready = [
      ...built,
      record(installer, `[Done] Perform XCUITest driver status check on ${device}`),
      record(interactor, " Running flow 01-authentication", "runFlow"),
      record(consoleLogger, `Assert that "[Done] Install XCUITest runner on ${device}" is visible COMPLETED`, "onCommandFinished"),
    ];
    const launched = [
      ...ready,
      record(consoleLogger, 'Launch app "onl.solace.calendar.e2e" RUNNING', "onCommandStart"),
      record(consoleLogger, 'Launch app "onl.solace.calendar.e2e" COMPLETED', "onCommandFinished"),
      record(consoleLogger, 'Launch app "onl.solace.calendar.e2e" PENDING', "onCommandReset"),
    ];
    const typing = [...launched, record(consoleLogger, `Input text ${password}`, "onCommandStart"), `second line ${email} RUNNING`];
    const failed = [
      ...launched,
      record(consoleLogger, "Assert that Create new event is visible RUNNING", "onCommandStart"),
      record(consoleLogger, "Assert that Create new event is visible FAILED", "onCommandFinished"),
    ];
    const unknown: Record<string, unknown> = {
      runnerAlreadyRunning: null,
      runnerInstallStarted: null,
      runnerInstallDone: null,
      xcodebuildStarted: null,
      xcodebuildDone: null,
      driverResponded: null,
      flowStarted: null,
      commandsStarted: null,
      commandsFinished: null,
      lastCommandOpen: null,
      furthestStage: null,
    };
    const quiet: Record<string, unknown> = {
      runnerAlreadyRunning: false,
      driverResponded: false,
      flowStarted: false,
      commandsStarted: 0,
      commandsFinished: 0,
      lastCommandOpen: false,
      flowDirectory: "missing",
      flowLog: false,
      commandsJson: false,
    };
    type LogSpec = string[] | Buffer | string | null;
    type FlowSpec = string[] | string | null;
    const cases: Record<string, [LogSpec, FlowSpec, boolean, Record<string, unknown>]> = {
      "driver-install": [
        install,
        null,
        true,
        {
          ...quiet,
          sessionLog: "complete",
          runnerInstallStarted: true,
          runnerInstallDone: false,
          xcodebuildStarted: true,
          xcodebuildDone: false,
          furthestStage: "driver-install",
        },
      ],
      "driver-channel": [
        built,
        null,
        true,
        { ...quiet, sessionLog: "complete", runnerInstallDone: true, xcodebuildDone: true, furthestStage: "driver-channel" },
      ],
      "flow-setup": [
        ready,
        ["logs/maestro.log"],
        true,
        {
          sessionLog: "complete",
          driverResponded: true,
          flowStarted: true,
          flowDirectory: "found",
          flowLog: true,
          commandsJson: false,
          commandsStarted: 0,
          commandsFinished: 1,
          lastCommandOpen: false,
          furthestStage: "flow-setup",
        },
      ],
      "between-commands": [
        launched,
        ["logs/maestro.log"],
        true,
        { commandsStarted: 1, commandsFinished: 2, lastCommandOpen: false, furthestStage: "between-commands" },
      ],
      "inside-command": [
        typing,
        ["logs/maestro.log"],
        true,
        { commandsStarted: 2, commandsFinished: 2, lastCommandOpen: true, furthestStage: "inside-command" },
      ],
      "flow-ended": [
        failed,
        ["logs/maestro.log", "commands.json"],
        false,
        { commandsJson: true, lastCommandOpen: false, furthestStage: "flow-ended" },
      ],
      "missing-log": [null, null, true, { ...unknown, sessionLog: "missing", flowDirectory: "missing", flowLog: false, commandsJson: false }],
      "symlinked-log": ["symlink", null, true, { ...unknown, sessionLog: "unavailable" }],
      "symlinked-log-file": ["symlink-file", null, true, { ...unknown, sessionLog: "unavailable" }],
      "two-sessions": ["two", null, true, { ...unknown, sessionLog: "unavailable" }],
      "unrecognized-format": [install.map((line) => `[INFO] ${line}`), null, true, { ...unknown, sessionLog: "unavailable" }],
      "unterminated-record": [
        Buffer.from(`${install.join("\n")}\n${record(installer, "[Done] Install XCUITest run")}`),
        null,
        true,
        {
          sessionLog: "truncated",
          runnerInstallStarted: true,
          runnerInstallDone: null,
          commandsStarted: null,
          commandsFinished: null,
          lastCommandOpen: null,
          furthestStage: "driver-install",
        },
      ],
      "invalid-utf8": [
        Buffer.concat([Buffer.from(`${install.join("\n")}\n`), Buffer.from([0xff, 0xfe]), Buffer.from(`${record(consoleLogger, "Input text RUNNING")}\n`)]),
        null,
        true,
        { ...unknown, sessionLog: "unavailable" },
      ],
      "dangling-log": ["dangling-file", null, true, { ...unknown, sessionLog: "unavailable" }],
      "dangling-session": ["dangling-folder", null, true, { ...unknown, sessionLog: "unavailable" }],
      "linked-state-ancestor": ["linked-ancestor", null, true, { ...unknown, sessionLog: "unavailable" }],
      "linked-flow-ancestor": [ready, "linked-ancestor", true, { flowDirectory: "unavailable", flowLog: null, commandsJson: null }],
      "linked-flow-files": [ready, "linked-files", true, { flowDirectory: "found", flowLog: null, commandsJson: null, furthestStage: "flow-setup" }],
      "symlinked-flow": [ready, "symlink", true, { flowDirectory: "unavailable", flowLog: null, commandsJson: null, furthestStage: "flow-setup" }],
      truncated: [
        [...install, ...Array.from({ length: 200 }, () => record(consoleLogger, "Filler RUNNING")), ...built.slice(install.length)],
        null,
        true,
        {
          sessionLog: "truncated",
          runnerInstallStarted: true,
          runnerInstallDone: null,
          driverResponded: null,
          commandsStarted: null,
          lastCommandOpen: null,
          furthestStage: "driver-install",
        },
      ],
      "line-cap": [
        built,
        null,
        true,
        {
          sessionLog: "truncated",
          xcodebuildDone: true,
          runnerInstallDone: null,
          driverResponded: null,
          commandsFinished: null,
          furthestStage: "driver-channel",
        },
      ],
    };
    const expectedKeys = [
      "sessionLog",
      "runnerAlreadyRunning",
      "runnerInstallStarted",
      "runnerInstallDone",
      "xcodebuildStarted",
      "xcodebuildDone",
      "driverResponded",
      "flowStarted",
      "flowDirectory",
      "flowLog",
      "commandsJson",
      "commandsStarted",
      "commandsFinished",
      "lastCommandOpen",
      "furthestStage",
    ].sort();

    for (const [caseName, [log, flowFiles, timedOut, expected]] of Object.entries(cases)) {
      const temp = makeTempDir();
      const root = join(temp, "solace-e2e");
      const outside = join(temp, "outside-progress-path-sentinel");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "maestro.log"), typing.join("\n"));
      setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
      runDeps.progressLogBytes = caseName === "truncated" ? Buffer.byteLength(`${install.join("\n")}\n`) : defaultRunDeps.progressLogBytes;
      runDeps.progressLogLines = caseName === "line-cap" ? 6 : defaultRunDeps.progressLogLines;
      const privateDir = join(directory(), "private");
      writeFileSync(join(privateDir, "device.json"), JSON.stringify({ id: device }));
      writeFileSync(join(privateDir, "fixture.json"), JSON.stringify({ email, password }));
      writeFileSync(join(privateDir, "maestro-path"), "synthetic-maestro");
      const environments: NodeJS.ProcessEnv[] = [];
      const observed: { environment?: NodeJS.ProcessEnv; progressFirst?: boolean } = {};
      const consoleLines: string[] = [];
      runDeps.log = (line) => consoleLines.push(line);
      runDeps.captureFailureScreenshot = () => {};
      runDeps.captureFailureHierarchy = (_tool, _dev, _fix, name, env) => {
        observed.environment = env;
        observed.progressFirst = existsSync(join(root, `artifacts/progress/${name}.json`));
        return false;
      };
      runDeps.runMaestro = async (command, env, logFile) => {
        environments.push(env);
        const stateHome = env.XDG_STATE_HOME as string;
        const testsDir = join(stateHome, "maestro/tests");
        const sessionDir = join(testsDir, "2026-11-13_033540");
        if (log === "symlink") {
          mkdirSync(testsDir, { recursive: true });
          symlinkSync(outside, sessionDir, "dir");
        } else if (log === "symlink-file") {
          mkdirSync(sessionDir, { recursive: true });
          symlinkSync(join(outside, "maestro.log"), join(sessionDir, "maestro.log"));
        } else if (log === "dangling-file") {
          mkdirSync(sessionDir, { recursive: true });
          symlinkSync(join(outside, "missing.log"), join(sessionDir, "maestro.log"));
        } else if (log === "dangling-folder") {
          mkdirSync(testsDir, { recursive: true });
          symlinkSync(join(outside, "missing"), sessionDir, "dir");
        } else if (log === "linked-ancestor") {
          const other = join(privateDir, "maestro-state/other-invocation/maestro");
          mkdirSync(join(other, "tests/2026-11-13_033540"), { recursive: true });
          writeFileSync(join(other, "tests/2026-11-13_033540/maestro.log"), `${typing.join("\n")}\n`);
          symlinkSync(other, join(stateHome, "maestro"), "dir");
        } else if (Buffer.isBuffer(log)) {
          mkdirSync(sessionDir, { recursive: true });
          writeFileSync(join(sessionDir, "maestro.log"), log);
        } else if (log === "two") {
          for (const name of ["2026-11-13_033540", "2026-11-13_033541"]) {
            mkdirSync(join(testsDir, name), { recursive: true });
            writeFileSync(join(testsDir, name, "maestro.log"), typing.join("\n"));
          }
        } else if (Array.isArray(log)) {
          mkdirSync(sessionDir, { recursive: true });
          writeFileSync(join(sessionDir, "maestro.log"), `${log.join("\n")}\n`);
        }
        const runDir = join(command[command.indexOf("--test-output-dir") + 1], "2026-11-13_033540");
        if (log !== null) mkdirSync(runDir, { recursive: true });
        if (flowFiles === "symlink") {
          symlinkSync(outside, join(runDir, "01-authentication"), "dir");
        } else if (flowFiles === "linked-files") {
          mkdirSync(join(runDir, "01-authentication/logs"), { recursive: true });
          symlinkSync(join(outside, "maestro.log"), join(runDir, "01-authentication/logs/maestro.log"));
          symlinkSync(join(outside, "maestro.log"), join(runDir, "01-authentication/commands.json"));
        } else if (flowFiles === "linked-ancestor") {
          mkdirSync(join(runDir, "01-authentication/logs"), { recursive: true });
          writeFileSync(join(runDir, "01-authentication/logs/maestro.log"), "other invocation");
          renameSync(join(privateDir, "maestro"), join(privateDir, "other-maestro"));
          symlinkSync(join(privateDir, "other-maestro"), join(privateDir, "maestro"), "dir");
        } else if (Array.isArray(flowFiles)) {
          for (const rel of flowFiles) {
            const full = join(runDir, "01-authentication", rel);
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, `${password} ${email}`);
          }
        }
        writeFileSync(logFile, `${password} ${device}`);
        if (timedOut) throw new MaestroTimeoutError(command, 1200);
        return 1;
      };
      const results: JourneyResult[] = [];
      expect(await runJourney("ios", "calendar", "01-authentication.yaml", results)).toBe(false);
      expect(results[0].reason).toBe(timedOut ? "journey-timeout" : "maestro-failure");
      expect(dirname(environments[0].XDG_STATE_HOME as string)).toBe(join(privateDir, "maestro-state"));
      expect(observed.environment).toBe(environments[0]);
      expect(observed.progressFirst).toBe(true);
      const progress = JSON.parse(readFileSync(join(root, "artifacts/progress/calendar-01-authentication.json"), "utf8"));
      expect(Object.keys(progress).sort()).toEqual(expectedKeys);
      for (const [k, v] of Object.entries(expected)) {
        expect(progress[k]).toEqual(v);
      }
      const failure = JSON.parse(readFileSync(join(root, "artifacts/failures/calendar-01-authentication.json"), "utf8"));
      expect(Object.keys(failure).sort()).toEqual(
        [
          "reason",
          "exceptionType",
          "command",
          "step",
          "assertionTarget",
          "exitCode",
          "commandDurationMs",
          "msSincePreviousTap",
          "commandTimeoutMs",
          "driverTimeoutKind",
          "driverTimeoutCall",
          "hierarchySource",
        ].sort(),
      );
      const exported = Buffer.concat([Buffer.from(consoleLines.join("\n")), readAllFilesBytes(join(root, "artifacts"))]);
      for (const sentinel of [password, email, device, "progress-path-sentinel", "22087", "Create new event", "onl.solace"]) {
        expect(exported.includes(Buffer.from(sentinel))).toBe(false);
      }
    }
  });

  it("only iOS calendar authentication allows extra time for sign-in and driver exit", async () => {
    const cases: Array<[string, "calendar" | "mail", string, number, number, boolean]> = [
      ["ios", "calendar", "01-authentication", 1260, 1500, true],
      ["ios", "calendar", "01-authentication", 1501, 1500, false],
      ["ios", "calendar", "02-calendar-management", 1, 1200, true],
      ["ios", "mail", "01-unlock-and-draft", 1, 1200, true],
      ["ios", "mail", "01-authentication", 1, 1200, true],
      ["android", "calendar", "01-authentication", 1, 600, true],
    ];
    const temp = makeTempDir();
    const root = join(temp, "solace-e2e");
    setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
    const privateDir = join(directory(), "private");
    writeFileSync(join(privateDir, "device.json"), JSON.stringify({ id: "synthetic-device" }));
    writeFileSync(join(privateDir, "fixture.json"), JSON.stringify({ email: "journey@solace.test", password: "synthetic" }));
    writeFileSync(join(privateDir, "maestro-path"), "synthetic-maestro");
    runDeps.log = () => {};
    runDeps.captureFailureScreenshot = () => {};
    runDeps.captureFailureHierarchy = () => false;
    runDeps.prepareConnectivity = async () => [{ ...ANDROID_READY, reverseRestored: false }, null];
    for (const [platform, app, name, duration, expected, passed] of cases) {
      const timeouts: number[] = [];
      runDeps.runMaestro = async (cmd, _env, logFile, timeout) => {
        timeouts.push(timeout);
        writeFileSync(logFile, "");
        if (duration > timeout) throw new MaestroTimeoutError(cmd, timeout);
        return 0;
      };
      const results: JourneyResult[] = [];
      expect(await runJourney(platform, app, `${name}.yaml`, results)).toBe(passed);
      expect(results[0].passed).toBe(passed);
      if (!passed) expect(results[0].reason).toBe("journey-timeout");
      expect(timeouts).toEqual([expected]);
    }
  });

  it("only iOS journeys get a unique Maestro state and passing journeys export no progress", async () => {
    const temp = makeTempDir();
    const root = join(temp, "solace-e2e");
    const inherited = join(temp, "inherited");
    setEnv(
      { SOLACE_E2E: "1", SOLACE_E2E_DIR: root, XDG_STATE_HOME: inherited, MAESTRO_CLI_LOG_PATTERN_FILE: "%msg%n" },
      true,
    );
    const privateDir = join(directory(), "private");
    writeFileSync(join(privateDir, "device.json"), JSON.stringify({ id: "synthetic-device" }));
    writeFileSync(join(privateDir, "fixture.json"), JSON.stringify({ email: "journey@solace.test", password: "synthetic" }));
    writeFileSync(join(privateDir, "maestro-path"), "synthetic-maestro");
    const environments: NodeJS.ProcessEnv[] = [];
    const timeouts: number[] = [];
    runDeps.log = () => {};
    runDeps.captureFailureScreenshot = () => {};
    runDeps.captureFailureHierarchy = () => false;
    runDeps.prepareConnectivity = async () => [{ ...ANDROID_READY, reverseRestored: false }, null];
    runDeps.observeConnectivity = async () => ANDROID_READY;
    runDeps.runMaestro = async (_cmd, env, logFile, timeout) => {
      environments.push(env);
      timeouts.push(timeout);
      writeFileSync(logFile, "");
      return environments.length === 3 ? 1 : 0;
    };
    const results: JourneyResult[] = [];
    for (const platform of ["ios", "ios", "android"]) {
      await runJourney(platform, "mail", "synthetic.yaml", results);
    }
    const iosStates = environments.slice(0, 2).map((env) => env.XDG_STATE_HOME as string);
    expect(iosStates[0]).not.toBe(iosStates[1]);
    for (const state of iosStates) {
      expect(dirname(state)).toBe(join(privateDir, "maestro-state"));
      expect(statSync(state).isDirectory()).toBe(true);
    }
    expect("MAESTRO_CLI_LOG_PATTERN_FILE" in environments[0]).toBe(false);
    expect("MAESTRO_CLI_LOG_PATTERN_FILE" in environments[1]).toBe(false);
    expect(environments[2].XDG_STATE_HOME).toBe(inherited);
    expect(environments[2].MAESTRO_CLI_LOG_PATTERN_FILE).toBe("%msg%n");
    expect(results.map((r) => r.passed)).toEqual([true, true, false]);
    expect(timeouts).toEqual([1200, 1200, 600]);
    expect(existsSync(join(root, "artifacts/progress"))).toBe(false);
  });

  it("journey output and driver failures stay private but classified", async () => {
    const timeout = "java.net.SocketTimeoutException";
    const cases: Array<[string, string, string | null, unknown[] | null, number, string | null, Record<string, unknown> | null]> = [
      ["passing-output", "secret-output-sentinel", null, null, 0, null, null],
      [
        "console-driver-error",
        `${timeout}: secret-output-sentinel cookie-token-sentinel`,
        null,
        null,
        1,
        "driver-timeout",
        { exceptionType: timeout, command: null, exitCode: 1 },
      ],
      [
        "junit-failure-text",
        "1/1 Flow Failed",
        `<testsuite><testcase><failure>${timeout}: secret-output-sentinel cookie-token-sentinel</failure></testcase></testsuite>`,
        [{ command: { inputTextCommand: { text: "secret-output-sentinel" } }, metadata: { status: "FAILED" } }],
        1,
        "driver-timeout",
        { exceptionType: timeout, command: "inputText", exitCode: 1 },
      ],
      [
        "junit-error-type",
        "Flow failed",
        `<testsuite><testcase><error type="${timeout}" message="cookie-token-sentinel" /></testcase></testsuite>`,
        null,
        1,
        "driver-timeout",
        { exceptionType: timeout, command: null, exitCode: 1 },
      ],
    ];
    for (const [index, [marker, reason]] of (
      [
        ["Maestro driver timed out during viewHierarchy", "driver-timeout"],
        ["process main thread busy", "app-main-thread-busy"],
        ["Your app is doing heavy work on the main/UI thread.", "app-main-thread-busy"],
        ["Timed out while evaluating UI query", "ax-query-timeout"],
        ["Your app screen might be too complex.", "ax-query-timeout"],
        ["kAXErrorCannotComplete", "driver-ax-error"],
        ["failed, because of unknown reason", "driver-ax-error"],
        ["the app is not running", "app-not-running"],
        ["The app is not running. It may have crashed or been closed.", "app-not-running"],
        ["App not running during viewHierarchy command", "app-not-running"],
      ] as const
    ).entries()) {
      cases.push([
        `ios-driver-${index}`,
        `${marker}: secret-output-sentinel cookie-token-sentinel`,
        null,
        null,
        1,
        reason,
        { exceptionType: null, command: null, exitCode: 1 },
      ]);
    }
    for (const [, consoleOutput, report, trace, code, reason, expectedDetails] of cases) {
      const temp = makeTempDir();
      const root = join(temp, "solace-e2e");
      setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
      const privateDir = join(directory(), "private");
      writeFileSync(join(privateDir, "device.json"), JSON.stringify({ id: "synthetic-device" }));
      writeFileSync(join(privateDir, "fixture.json"), JSON.stringify({ email: "journey@solace.test", password: "secret-output-sentinel" }));
      writeFileSync(join(privateDir, "maestro-path"), "synthetic-maestro");
      const consoleLines: string[] = [];
      let screenshotCalls = 0;
      runDeps.log = (line) => consoleLines.push(line);
      runDeps.captureFailureScreenshot = () => {
        screenshotCalls++;
      };
      runDeps.captureFailureHierarchy = () => false;
      runDeps.runMaestro = async (command, _env, logFile) => {
        writeFileSync(logFile, consoleOutput);
        if (report) writeFileSync(command[command.indexOf("--output") + 1], report);
        if (trace) writeFileSync(join(privateDir, "maestro/mail-synthetic/commands.json"), JSON.stringify(trace));
        return code;
      };
      const results: JourneyResult[] = [];
      expect(await runJourney("ios", "mail", "synthetic.yaml", results)).toBe(reason === null);
      expect(results[0].reason).toBe(reason);
      expect(screenshotCalls).toBe(reason === null ? 0 : 1);
      expect(readFileSync(join(privateDir, "mail-synthetic.log"), "utf8")).toBe(consoleOutput);
      const failureFile = join(root, "artifacts/failures/mail-synthetic.json");
      if (expectedDetails) {
        const actual = JSON.parse(readFileSync(failureFile, "utf8"));
        for (const [k, v] of Object.entries(expectedDetails)) expect(actual[k]).toEqual(v);
      } else {
        expect(existsSync(failureFile)).toBe(false);
      }
      const exported = Buffer.concat([Buffer.from(consoleLines.join("\n")), readAllFilesBytes(join(root, "artifacts"))]);
      expect(exported.includes(Buffer.from("secret-output-sentinel"))).toBe(false);
      expect(exported.includes(Buffer.from("cookie-token-sentinel"))).toBe(false);
    }
  });

  it("a failed journey never replays and keeps its first-attempt evidence", async () => {
    const unreachable = "first-attempt-sentinel\nmaestro.DeviceUnreachableException: Device became unreachable during viewHierarchy";
    const cases: Array<[string, string, string]> = [
      ["ios", unreachable, "driver-connection"],
      ["ios", `first-attempt-sentinel\njava.net.SocketTimeoutException\n${unreachable}`, "driver-connection"],
      ["ios", "first-attempt-sentinel\nAssertion is false: sign-in-email is visible", "assertion"],
      ["android", unreachable, "driver-connection"],
    ];
    for (const [platform, output, reason] of cases) {
      const temp = makeTempDir();
      const root = join(temp, "solace-e2e");
      setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
      const privateDir = join(directory(), "private");
      writeFileSync(join(privateDir, "device.json"), JSON.stringify({ id: "synthetic-device" }));
      writeFileSync(join(privateDir, "fixture.json"), JSON.stringify({ email: "journey@solace.test", password: "synthetic" }));
      writeFileSync(join(privateDir, "maestro-path"), "synthetic-maestro");
      const evidence = join(privateDir, "maestro/mail-synthetic/first-attempt.png");
      const invocations: Array<readonly string[]> = [];
      const consoleLines: string[] = [];
      runDeps.log = (line) => consoleLines.push(line);
      runDeps.prepareConnectivity = async () => [{ ...ANDROID_READY, reverseRestored: false }, null];
      runDeps.observeConnectivity = async () => ANDROID_READY;
      runDeps.captureFailureScreenshot = () => {};
      runDeps.captureFailureHierarchy = () => false;
      runDeps.runMaestro = async (command, _env, logFile) => {
        invocations.push(command);
        const reportPath = command[command.indexOf("--output") + 1];
        if (invocations.length > 1) {
          writeFileSync(reportPath, '<testsuites><testsuite name="replay-sentinel"/></testsuites>');
          writeFileSync(logFile, "replay-sentinel\n1/1 Flow Passed");
          return 0;
        }
        writeFileSync(evidence, "signed-in-before-disconnect");
        writeFileSync(reportPath, '<testsuites><testsuite name="first-attempt-report"><testcase name="synthetic"/></testsuite></testsuites>');
        writeFileSync(logFile, output);
        return 1;
      };
      const results: JourneyResult[] = [];
      expect(await runJourney(platform, "mail", "synthetic.yaml", results)).toBe(false);
      expect(invocations.length).toBe(1);
      expect(consoleLines.join("\n")).not.toContain("Retrying");
      expect(results.map((r) => [r.passed, r.reason])).toEqual([[false, reason]]);
      expect(readFileSync(evidence, "utf8")).toBe("signed-in-before-disconnect");
      expect(readFileSync(join(privateDir, "mail-synthetic.log"), "utf8")).toContain("first-attempt-sentinel");
      expect(readFileSync(join(privateDir, "mail-synthetic.log"), "utf8")).not.toContain("replay-sentinel");
      expect(readFileSync(join(privateDir, "mail-synthetic.xml"), "utf8")).toContain("first-attempt-report");
      expect(JSON.parse(readFileSync(join(root, "artifacts/failures/mail-synthetic.json"), "utf8")).reason).toBe(reason);
    }
  });

  it("Android journeys start only when the API and both port mappings are reachable", async () => {
    const cases: Array<[string, number[], boolean, boolean, boolean, string, boolean, number, string | null, ConnectivityStatus | null]> = [
      ["ready", [4001, 59000], true, true, true, "device", true, 1, null, null],
      ["api-mapping-restored", [59000], true, true, true, "device", true, 1, null, null],
      [
        "mapping-cannot-be-restored",
        [],
        false,
        true,
        true,
        "device",
        true,
        0,
        "device-forwarding-missing",
        { ...ANDROID_READY, reverse: { "4001": false, "59000": false }, reverseRestored: false },
      ],
      [
        "backend-process-gone",
        [4001, 59000],
        true,
        false,
        false,
        "device",
        true,
        0,
        "backend-unavailable",
        { ...ANDROID_READY, backendAlive: false, hostHealthy: false, reverseRestored: false },
      ],
      [
        "api-not-answering",
        [4001, 59000],
        true,
        true,
        false,
        "device",
        true,
        0,
        "backend-unavailable",
        { ...ANDROID_READY, hostHealthy: false, reverseRestored: false },
      ],
      [
        "device-offline",
        [4001, 59000],
        true,
        true,
        true,
        "offline",
        true,
        0,
        "device-unavailable",
        { ...ANDROID_READY, deviceState: "offline", reverseRestored: false },
      ],
      [
        "device-state-unrecognised",
        [4001, 59000],
        true,
        true,
        true,
        "private-adb-sentinel",
        true,
        0,
        "device-unavailable",
        { ...ANDROID_READY, deviceState: "unknown", reverseRestored: false },
      ],
      ["backend-suspended-on-purpose", [4001, 59000], true, true, false, "device", false, 1, null, null],
    ];
    for (const [caseName, initialMapped, mappable, backend, healthy, state, backendExpected, runs, reason, exported] of cases) {
      const temp = makeTempDir();
      const root = join(temp, "solace-e2e");
      setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
      const privateDir = join(directory(), "private");
      writeFileSync(join(privateDir, "device.json"), JSON.stringify({ id: "synthetic-device" }));
      writeFileSync(join(privateDir, "fixture.json"), JSON.stringify({ email: "journey@solace.test", password: "synthetic" }));
      writeFileSync(join(privateDir, "maestro-path"), "synthetic-maestro");
      writeFileSync(join(privateDir, "backend.pid"), "4242");
      const mapped = new Set<number>(initialMapped);
      const calls: string[][] = [];
      let screenshotCalls = 0;
      let hierarchyCalls = 0;
      const printed: string[] = [];
      runDeps.log = (line) => printed.push(line);
      runDeps.captureFailureScreenshot = () => {
        screenshotCalls++;
      };
      runDeps.captureFailureHierarchy = () => {
        hierarchyCalls++;
        return false;
      };
      connectivityDeps.exec = (command) => {
        calls.push([...command]);
        if (command[0] === "ps") {
          return { status: 0, stdout: backend ? "xtask e2e serve" : "private-adb-sentinel" };
        }
        const args = command.slice(3);
        if (args[0] === "get-state") {
          return { status: 0, stdout: `${state}\n` };
        }
        if (args[0] === "reverse" && args[1] === "--list") {
          const listed = [...mapped]
            .sort((a, b) => a - b)
            .map((port) => `synthetic-device tcp:${port} tcp:${port}\n`)
            .join("");
          return { status: 0, stdout: `${listed}synthetic-device tcp:7001 tcp:private-adb-sentinel\n` };
        }
        if (mappable) mapped.add(Number(args[1].replace(/^tcp:/, "")));
        return { status: mappable ? 0 : 1, stdout: "private-adb-sentinel" };
      };
      connectivityDeps.waitUrl = async () => {
        calls.push(["health"]);
        if (!healthy) throw new Error("private-response-sentinel");
      };
      runDeps.runMaestro = async (command, _env, logFile) => {
        calls.push([...command]);
        writeFileSync(logFile, "1/1 Flow Passed");
        return 0;
      };

      const results: JourneyResult[] = [];
      const passed = await runJourney("android", "calendar", "synthetic.yaml", results, backendExpected);
      const maestroIdx = calls.flatMap((cmd, i) => (cmd[0] === "synthetic-maestro" ? [i] : []));
      const restoreIdx = calls.flatMap((cmd, i) => (cmd[3] === "reverse" && cmd[4] !== "--list" ? [i] : []));
      expect(maestroIdx.length).toBe(runs);
      expect(passed).toBe(reason === null);
      expect(results[0].reason).toBe(reason);
      expect(calls.some((cmd) => cmd[0] === "health")).toBe(backendExpected);
      if (caseName === "api-mapping-restored") {
        expect(restoreIdx.map((i) => calls[i].slice(4))).toEqual([["tcp:4001", "tcp:4001"]]);
        expect(restoreIdx[0]).toBeLessThan(maestroIdx[0]);
        expect(results[0].deviceForwardingRestored).toBe(true);
      } else {
        expect(restoreIdx.length).toBe(mappable || mapped.size > 0 ? 0 : 2);
        expect("deviceForwardingRestored" in results[0]).toBe(false);
      }
      const failureFile = join(root, "artifacts/failures/calendar-synthetic.json");
      if (reason === null) {
        expect(existsSync(failureFile)).toBe(false);
      } else {
        expect(JSON.parse(readFileSync(failureFile, "utf8"))).toEqual({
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
          connectivity: exported,
        });
        expect(screenshotCalls).toBe(0);
        expect(hierarchyCalls).toBe(0);
      }
      const evidence = printed.join("\n") + readAllFilesBytes(join(root, "artifacts")).toString("utf8");
      expect(evidence).not.toContain("private-adb-sentinel");
      expect(evidence).not.toContain("private-response-sentinel");
    }
  });

  it("failed Android journey records connectivity without repairing it and iOS is left alone", async () => {
    for (const platform of ["android", "ios"]) {
      const temp = makeTempDir();
      const root = join(temp, "solace-e2e");
      setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
      const privateDir = join(directory(), "private");
      writeFileSync(join(privateDir, "device.json"), JSON.stringify({ id: "synthetic-device" }));
      writeFileSync(join(privateDir, "fixture.json"), JSON.stringify({ email: "journey@solace.test", password: "synthetic" }));
      writeFileSync(join(privateDir, "maestro-path"), "synthetic-maestro");
      writeFileSync(join(privateDir, "backend.pid"), "4242");
      const mapped = new Set([4001, 59000]);
      const calls: string[][] = [];
      let healthCalls = 0;
      runDeps.log = () => {};
      runDeps.captureFailureScreenshot = () => {};
      runDeps.captureFailureHierarchy = () => false;
      connectivityDeps.exec = (command) => {
        calls.push([...command]);
        if (command[0] === "ps") return { status: 0, stdout: "xtask e2e serve" };
        if (command[3] === "get-state") return { status: 0, stdout: "device\n" };
        const listed = [...mapped]
          .sort((a, b) => a - b)
          .map((port) => `synthetic-device tcp:${port} tcp:${port}\n`)
          .join("");
        return { status: 0, stdout: listed };
      };
      connectivityDeps.waitUrl = async () => {
        healthCalls++;
      };
      runDeps.runMaestro = async (command, _env, logFile) => {
        calls.push([...command]);
        mapped.delete(4001);
        writeFileSync(logFile, "Assertion is false: sign-in-email is visible");
        return 1;
      };
      const results: JourneyResult[] = [];
      expect(await runJourney(platform, "calendar", "synthetic.yaml", results)).toBe(false);
      const details = JSON.parse(readFileSync(join(root, "artifacts/failures/calendar-synthetic.json"), "utf8"));
      expect(details.reason).toBe("assertion");
      if (platform === "ios") {
        expect("connectivity" in details).toBe(false);
        expect([...new Set(calls.map((c) => c[0]))]).toEqual(["synthetic-maestro"]);
        expect(healthCalls).toBe(0);
      } else {
        expect(details.connectivity).toEqual({
          backendAlive: true,
          hostHealthy: true,
          deviceState: "device",
          reverse: { "4001": false, "59000": true },
        });
        expect(calls.some((cmd) => cmd[3] === "reverse" && cmd[4] !== "--list")).toBe(false);
      }
    }
  });

  it("failure hierarchies preserve selectors and states without credentials", () => {
    const fixture = {
      email: "journey@solace.test",
      password: "private-password-sentinel",
      peerEmail: "peer-private-sentinel@solace.test",
      peerPassword: "peer-private-sentinel",
    };
    const tree = {
      attributes: { text: "Maestro folder", value: fixture.email, sessionCookie: "private-cookie-sentinel" },
      selected: true,
      checked: false,
      children: [
        {
          attributes: { "resource-id": "sign-in-password", value: fixture.password, text: "another-private-value" },
          children: [{ attributes: { text: "nested-private-value" } }],
        },
        { attributes: { className: "SecureTextField", value: "private-secure-field-value" } },
        { attributes: { text: fixture.peerEmail, value: fixture.peerPassword } },
      ],
    };
    const exported = sanitizedHierarchy(tree, fixture);
    const encoded = JSON.stringify(exported);
    for (const value of [
      ...Object.values(fixture),
      "private-cookie-sentinel",
      "another-private-value",
      "nested-private-value",
      "private-secure-field-value",
    ]) {
      expect(encoded).not.toContain(value);
    }
    expect(exported.selected).toBe(true);
    expect(exported.checked).toBe(false);
    expect((exported.attributes as Record<string, string>).text).toBe("Maestro folder");
    expect(((exported.children as Array<Record<string, unknown>>)[0].attributes as Record<string, string>)["resource-id"]).toBe(
      "sign-in-password",
    );
  });

  it("iOS driver is reinstalled between journeys and peer credentials stay private", async () => {
    const fixture = {
      email: "journey@solace.test",
      password: "primary-private-sentinel",
      peerEmail: "peer-private-sentinel@solace.test",
      peerPassword: "peer-private-sentinel",
    };
    for (const platform of ["ios", "android"]) {
      const temp = makeTempDir();
      const root = join(temp, "solace-e2e");
      setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
      const privateDir = join(directory(), "private");
      writeFileSync(join(privateDir, "device.json"), JSON.stringify({ id: "synthetic-device" }));
      writeFileSync(join(privateDir, "fixture.json"), JSON.stringify(fixture));
      writeFileSync(join(privateDir, "maestro-path"), "synthetic-maestro");
      const results: JourneyResult[] = [{ app: "calendar", name: "previous", passed: true, seconds: 1 }];
      let recordedCommand: readonly string[] = [];
      runDeps.log = () => {};
      runDeps.prepareConnectivity = async () => [{ ...ANDROID_READY, reverseRestored: false }, null];
      runDeps.runMaestro = async (cmd, _env, logFile) => {
        recordedCommand = cmd;
        writeFileSync(logFile, "");
        return 0;
      };
      expect(await runJourney(platform, "mail", "synthetic.yaml", results)).toBe(true);
      expect(recordedCommand.includes("--no-reinstall-driver")).toBe(platform === "android");
      expect(recordedCommand).toContain(`PEER_EMAIL=${fixture.peerEmail}`);
      expect(recordedCommand).toContain(`PEER_PASSWORD=${fixture.peerPassword}`);
      expect(readAllFilesBytes(join(root, "artifacts")).includes(Buffer.from("private-sentinel"))).toBe(false);
    }
  });

  it("failure metadata rejects unknown commands and external trace links", () => {
    const root = makeTempDir();
    const log = join(root, "log.txt");
    writeFileSync(log, "Unrecognized failure");
    const report = join(root, "report.xml");
    writeFileSync(report, "<invalid");
    const traces = join(root, "traces");
    mkdirSync(traces);
    const unknown = { command: { "secret-output-sentinel": { text: "private-cookie-sentinel" } }, metadata: { status: "FAILED" } };
    writeFileSync(join(traces, "commands.json"), JSON.stringify([unknown]));
    const details = failureDetails(log, report, traces, "maestro-failure");
    expect(details.command).toBe("other");
    expect(details.exceptionType).toBeNull();
    const outside = join(root, "outside.json");
    writeFileSync(outside, JSON.stringify([{ command: { inputText: {} }, metadata: { status: "FAILED" } }]));
    unlinkSync(join(traces, "commands.json"));
    symlinkSync(outside, join(traces, "commands.json"));
    expect(failureDetails(log, report, traces, "maestro-failure").command).toBeNull();
    expect(JSON.stringify(details)).not.toContain("sentinel");
  });

  it("missing explicit test environment cannot create a runtime", () => {
    setEnv({}, true);
    expect(() => directory()).toThrow(/isolated/);
  });

  it("evidence excludes raw traces, credentials, and symlink targets", () => {
    const temp = makeTempDir();
    const root = join(temp, "solace-e2e");
    setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
    const privateDir = join(directory(), "private");
    mkdirSync(join(privateDir, "maestro/case"), { recursive: true });
    writeFileSync(join(privateDir, "maestro/case/failure.png"), "synthetic screenshot");
    writeFileSync(join(privateDir, "maestro/case/commands.json"), "inputText: production-secret-sentinel");
    writeFileSync(join(privateDir, "credentials.png"), "production-secret-sentinel");
    symlinkSync(join(privateDir, "credentials.png"), join(privateDir, "maestro/case/linked.png"));
    publish([{ app: "calendar", name: "calendar-crud", passed: false, seconds: 1 }]);
    const published = walkAll(join(root, "artifacts"));
    expect(published.some((p) => basename(p) === "failure.png")).toBe(true);
    expect(published.some((p) => basename(p) === "commands.json" || basename(p) === "linked.png")).toBe(false);
    expect(readAllFilesBytes(join(root, "artifacts")).includes(Buffer.from("production-secret-sentinel"))).toBe(false);
    expect(readFileSync(join(root, "artifacts/junit.xml"), "utf8")).toContain('failures="1"');
  });

  it("a symlinked trace directory cannot publish external files", () => {
    const temp = makeTempDir();
    const root = join(temp, "solace-e2e");
    setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
    const privateDir = join(directory(), "private");
    const unrelated = join(temp, "credentials");
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(join(unrelated, "secret.png"), "production-secret-sentinel");
    symlinkSync(unrelated, join(privateDir, "maestro"), "dir");
    publish([]);
    expect(existsSync(join(root, "artifacts/screenshots"))).toBe(false);
  });

  it("app transfer preserves executable bits and internal framework links", () => {
    const temp = makeTempDir();
    const root = join(temp, "solace-e2e");
    const source = join(temp, "source");
    const framework = join(source, "calendar.app/Frameworks/Fixture.framework/Versions");
    mkdirSync(join(framework, "A"), { recursive: true });
    writeFileSync(join(framework, "A/Fixture"), "synthetic framework");
    symlinkSync("A", join(framework, "Current"), "dir");
    const binary = join(source, "calendar.app/calendar");
    writeFileSync(binary, "synthetic executable");
    chmodSync(binary, 0o755);
    mkdirSync(join(source, "mail.app"), { recursive: true });
    setEnv({ SOLACE_E2E: "1", SOLACE_E2E_DIR: root }, true);
    const archives = join(directory(), "private/binary-archives");
    mkdirSync(archives, { recursive: true });
    const tar = spawnSync("tar", ["-C", source, "-czf", join(archives, "apps.tar.gz"), "."]);
    expect(tar.status).toBe(0);
    restoreBinaries("ios");
    const restored = join(root, "binaries/calendar.app");
    expect((statSync(join(restored, "calendar")).mode & 0o100) !== 0).toBe(true);
    const link = join(restored, "Frameworks/Fixture.framework/Versions/Current");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(link, "Fixture"), "utf8")).toBe("synthetic framework");
  });
});
