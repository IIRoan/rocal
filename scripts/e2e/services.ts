/** Start, probe, and stop disposable E2E Postgres, Stalwart, and S3 services. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  REPO,
  backendPid,
  directory,
  download,
  isMainModule,
  output,
  run,
  spawnManaged,
  stopManaged,
  unpack,
  waitUrl,
} from "./common.ts";

const STALWART = "http://127.0.0.1:58080";
const ADMIN = "solace-test-admin-local";
const AUTHORIZATION = {
  Authorization: `Basic ${Buffer.from(`admin:${ADMIN}`).toString("base64")}`,
};

async function jmap(methods: unknown[]): Promise<Record<string, unknown>> {
  const response = await fetch(`${STALWART}/jmap/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...AUTHORIZATION },
    body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"], methodCalls: methods }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`JMAP call failed with HTTP ${response.status}`);
  }
  return (await response.json()) as Record<string, unknown>;
}

async function startS3(privateDir: string, port = 59000): Promise<void> {
  const s3Env: NodeJS.ProcessEnv = {
    ...process.env,
    COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS: "solace-test-avatars",
    COM_ADOBE_TESTING_S3MOCK_STORE_ROOT: join(privateDir, "avatars"),
    SERVER_ADDRESS: "127.0.0.1",
  };
  const jar = await download("s3mock");
  spawnManaged("s3", ["java", "-Xmx512m", "-jar", jar, "--server.port=0", `--com.adobe.testing.s3mock.http-port=${port}`], s3Env);
  await waitUrl(`http://127.0.0.1:${port}/solace-test-avatars`);
}

async function startStalwart(privateDir: string, binary: string, cli: string): Promise<void> {
  const config = join(privateDir, "stalwart.json");
  writeFileSync(config, JSON.stringify({ "@type": "RocksDb", path: join(privateDir, "mail-store") }));
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    STALWART_RECOVERY_ADMIN: `admin:${ADMIN}`,
    STALWART_RECOVERY_MODE_PORT: STALWART.split(":").pop(),
    STALWART_RECOVERY_MODE: "1",
  };
  const child = spawnManaged("stalwart", [binary, "--config", config], environment);
  await waitUrl(`${STALWART}/jmap/session`, AUTHORIZATION);
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error("The isolated Stalwart process exited");
  }
  // The running recovery-mode process applies the first plan; every restart after it leaves recovery mode.
  delete environment.STALWART_RECOVERY_MODE;
  const planPath = join(privateDir, "mail-plan.ndjson");

  const apply = async (plan: string): Promise<void> => {
    writeFileSync(planPath, `${plan}\n`);
    run([cli, "--url", STALWART, "--user", "admin", "--password", ADMIN, "apply", "--file", planPath, "--quiet"]);
    stopManaged("stalwart");
    spawnManaged("stalwart", [binary, "--config", config], environment);
    await waitUrl(`${STALWART}/jmap/session`, AUTHORIZATION);
  };

  const network = {
    "@type": "reconcile",
    object: "NetworkListener",
    matchOn: ["name"],
    value: {
      "e2e-http": {
        name: "http",
        protocol: "http",
        bind: { [STALWART.replace(/^http:\/\//, "")]: true },
        useTls: false,
        implicitTls: false,
      },
      "e2e-smtp": {
        name: "smtp",
        protocol: "smtp",
        bind: { "127.0.0.1:2525": true },
        useTls: false,
        implicitTls: false,
      },
    },
  };
  await apply(JSON.stringify(network));
  const roles = await jmap([
    ["x:Role/query", {}, "q"],
    ["x:Role/get", { "#ids": { resultOf: "q", name: "x:Role/query", path: "/ids" }, properties: ["id", "description"] }, "g"],
  ]);
  const responses = roles.methodResponses as Array<[string, { list: Array<{ id: string; description: string }> }]>;
  const userRole = responses[1][1].list.find((item) => item.description === "User");
  if (!userRole) throw new Error("Built-in User role not found");
  const substitutions: Record<string, string> = {
    SOLACE_TEST_USER_ROLE_ID: userRole.id,
    SOLACE_TEST_PROVISIONER_PASSWORD: "solace-test-provisioner-local",
    SOLACE_TEST_NOREPLY_PASSWORD: "solace-test-noreply-local",
  };
  let plan = ["apps/stalwart/stalwart/plan/16-provisioner-role.ndjson", "apps/stalwart/test-env/plan.ndjson"]
    .map((rel) => readFileSync(join(REPO, rel), "utf8"))
    .join("\n");
  for (const [key, value] of Object.entries(substitutions)) {
    plan = plan.replaceAll(`\${${key}}`, value);
  }
  await apply(plan);
}

async function startMacos(): Promise<void> {
  const privateDir = join(directory(), "private");
  const pg = join(output(["brew", "--prefix", "postgresql@18"]), "bin");
  const data = join(privateDir, "postgres");
  const password = join(privateDir, "postgres-password");
  writeFileSync(password, "solace-test-pg");
  run(
    [join(pg, "initdb"), "-D", data, "-U", "solace_test", "--pwfile", password, "--auth-host=scram-sha-256", "--auth-local=trust"],
    { quietStdout: true },
  );
  run(
    [join(pg, "pg_ctl"), "-D", data, "-l", join(privateDir, "postgres.log"), "-o", `-h 127.0.0.1 -p 55432 -k ${privateDir}`, "-w", "start"],
    { quietStdout: true },
  );
  run([join(pg, "createdb"), "-h", "127.0.0.1", "-p", "55432", "-U", "solace_test", "solace_test"], {
    env: { ...process.env, PGPASSWORD: "solace-test-pg" },
  });
  const architecture = process.arch === "arm64" ? "arm64" : "x86_64";
  const binary = await unpack(`stalwart-${architecture}`, "stalwart");
  const cli = await unpack(`stalwart-cli-${architecture}`, "stalwart-cli");
  await startStalwart(privateDir, binary, cli);
  await startS3(privateDir);
}

export function cleanup(): void {
  const privateDir = join(directory(), "private");
  if (existsSync(join(privateDir, "backend.pid"))) {
    const pid = backendPid();
    if (pid) {
      try {
        process.kill(pid, "SIGCONT");
        process.kill(pid, "SIGTERM");
      } catch {
        // Backend already exited.
      }
    }
  }
  for (const name of ["emulator", "s3", "stalwart"]) {
    stopManaged(name);
  }
  const devicePath = join(privateDir, "device.json");
  if (process.platform === "darwin") {
    if (existsSync(devicePath)) {
      const identifier = (JSON.parse(readFileSync(devicePath, "utf8")) as { id: string }).id;
      spawnSync("xcrun", ["simctl", "shutdown", identifier], { stdio: "ignore" });
      spawnSync("xcrun", ["simctl", "delete", identifier], { stdio: "ignore" });
    }
    const data = join(privateDir, "postgres");
    if (existsSync(data)) {
      const pg = join(output(["brew", "--prefix", "postgresql@18"]), "bin");
      spawnSync(join(pg, "pg_ctl"), ["-D", data, "-m", "fast", "stop"], { stdio: "ignore" });
    }
  } else if (process.env.GITHUB_ACTIONS === "true") {
    spawnSync("podman", ["rm", "-f", "solace-test-pg", "solace-test-stalwart", "solace-test-s3"], { stdio: "ignore" });
  }
}

if (isMainModule(import.meta.url)) {
  directory();
  const command = process.argv[2];
  if (command === "start") {
    if (process.platform === "darwin") {
      await startMacos();
    } else {
      run([join(REPO, "target/debug/xtask"), "test-env", "up"]);
    }
  } else if (command === "wait-api") {
    if (backendPid() === null) {
      throw new Error("The disposable backend did not start");
    }
    await waitUrl("http://127.0.0.1:4001/api/health");
  } else if (command === "stop") {
    cleanup();
  } else {
    throw new Error("Choose start, wait-api or stop");
  }
}
