import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import type { Readable } from "node:stream";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

const repository = "IIRoan/solace";
const context = "zeabur/production";
const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount";
const appSecret = "/var/run/secrets/zeabur-github";
const workloadsPath = "/apis/apps/v1/namespaces/solace-mail";

export type Workload = {
  metadata: { generation: number; deletionTimestamp?: string; annotations?: Record<string, string> };
  spec: { replicas: number; template: { spec: { containers: { name: string; image: string }[] } } };
  status?: {
    observedGeneration?: number;
    replicas?: number;
    updatedReplicas?: number;
    readyReplicas?: number;
    availableReplicas?: number;
    terminatingReplicas?: number;
    currentRevision?: string;
    updateRevision?: string;
  };
};

type Release = { revision: string; frontend: string; api: string; notifications: string };
type Status = { context: string; state: string };

function readyImage(workload: Workload, container: string) {
  const { metadata, spec, status = {} } = workload;
  const replicas = spec.replicas;
  if (metadata.deletionTimestamp || !(replicas > 0) || status.observedGeneration !== metadata.generation ||
      status.replicas !== replicas || status.updatedReplicas !== replicas ||
      status.readyReplicas !== replicas || status.availableReplicas !== replicas ||
      (status.terminatingReplicas ?? 0) > 0) return;
  return spec.template.spec.containers.find(({ name }) => name === container)?.image;
}

export function completedRelease(frontend: Workload): Release | undefined {
  const { currentRevision, updateRevision } = frontend.status ?? {};
  const image = readyImage(frontend, "frontend");
  if (!image || !currentRevision || currentRevision !== updateRevision) return;
  try {
    const release = JSON.parse(frontend.metadata.annotations?.["solace.onl/release"] ?? "null") as Partial<Release> | null;
    if (release?.frontend === image && typeof release.revision === "string" && /^[a-f0-9]{40}$/.test(release.revision) &&
        typeof release.api === "string" && typeof release.notifications === "string") {
      return { frontend: image, revision: release.revision, api: release.api, notifications: release.notifications };
    }
  } catch {
    // Older and manually updated workloads may lack valid release metadata.
  }
}

export async function backendsReady(read: (path: string) => Promise<Workload>, release: Release) {
  const backends = [
    { key: "api", name: "solace-api", container: "api" },
    { key: "notifications", name: "notifications", container: "worker" },
  ] as const;
  const checks = await Promise.all(backends.map(async ({ key, name, container }) =>
    readyImage(await read(`${workloadsPath}/deployments/${name}`), container) === release[key]));
  return checks.every(Boolean);
}

function httpError(service: string, status: number | undefined) {
  return Object.assign(new Error(`${service} request failed`), { code: `${service}-${status}` });
}

function errorLabel(error: unknown) {
  return error instanceof Error ? ("code" in error ? error.code : error.name) : "Error";
}

function kubernetes(ca: Buffer) {
  return async (path: string, timeout = 10000) => {
    const token = (await readFile(`${serviceAccount}/token`, "utf8")).trim();
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(new URL(path, "https://kubernetes.default.svc"), {
        ca,
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeout),
      }, resolve).on("error", reject);
    });
    if (response.statusCode !== 200) {
      response.resume();
      throw httpError("kubernetes", response.statusCode);
    }
    return response;
  };
}

async function* lines(response: Readable) {
  let rest = "";
  for await (const chunk of response.setEncoding("utf8")) {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop() ?? "";
    for (const line of parts) if (line) yield line;
  }
  if (rest) yield rest;
}

export async function watchFrontend(
  request: (path: string, timeout: number) => Promise<Readable>,
  complete: (release: Release) => Promise<boolean>,
  signal?: AbortSignal,
) {
  const parameters = new URLSearchParams({
    fieldSelector: "metadata.name=solace-web",
    watch: "true",
    sendInitialEvents: "true",
    resourceVersionMatch: "NotOlderThan",
    allowWatchBookmarks: "true",
    timeoutSeconds: "300",
  });
  const path = `${workloadsPath}/statefulsets?${parameters}`;
  let reported: string | undefined;
  while (!signal?.aborted) {
    try {
      const response = await request(path, 320000);
      for await (const line of lines(response)) {
        const { type, object } = JSON.parse(line) as { type: string; object: Workload & { code?: number } };
        if (type === "ERROR") throw httpError("kubernetes", object.code);
        if (type === "ADDED" || type === "MODIFIED") {
          const release = completedRelease(object);
          if (release && release.revision !== reported && await complete(release)) {
            reported = release.revision;
          }
        }
        if (signal?.aborted) return;
      }
    } catch (error) {
      console.error("Retrying Solace rollout watch", errorLabel(error));
      await delay(5000);
    }
  }
}

const jwtPart = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function appJwt(issuer: string, key: KeyObject) {
  const now = Math.floor(Date.now() / 1000);
  const claims = `${jwtPart({ alg: "RS256", typ: "JWT" })}.${jwtPart({ iss: issuer, iat: now - 60, exp: now + 540 })}`;
  return `${claims}.${sign("RSA-SHA256", Buffer.from(claims), key).toString("base64url")}`;
}

async function github<T>(path: string, token: string, body?: object): Promise<T> {
  const response = await fetch(`https://api.github.com${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "solace-production-status",
      "X-GitHub-Api-Version": "2026-03-10",
    },
    body: body && JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw httpError("github", response.status);
  }
  return response.json() as Promise<T>;
}

async function installationToken() {
  const issuer = (await readFile(`${appSecret}/app-id`, "utf8")).trim();
  const key = createPrivateKey(await readFile(`${appSecret}/private-key`, "utf8"));
  const jwt = appJwt(issuer, key);
  const installation = await github<{ id: number }>(`/repos/${repository}/installation`, jwt);
  const { token } = await github<{ token: string }>(`/app/installations/${installation.id}/access_tokens`, jwt, {
    repositories: ["solace"],
    permissions: { statuses: "write" },
  });
  return token;
}

export async function postSuccess(request: (path: string, body?: Status & Record<string, string>) => Promise<unknown>, sha: string) {
  const prior = await request(`/repos/${repository}/commits/${sha}/status?per_page=100`) as { statuses: Status[] };
  if (prior.statuses.some((status) => status.context === context && status.state === "success")) return false;
  await request(`/repos/${repository}/statuses/${sha}`, {
    state: "success",
    context,
    description: "Solace rollout ready",
    target_url: "https://solace.onl",
  });
  return true;
}

async function main() {
  const request = kubernetes(await readFile(`${serviceAccount}/ca.crt`));
  console.info("Watching Solace frontend rollout completion");
  await watchFrontend(request, async (release) => {
    if (!await backendsReady(async (path) => await json(await request(path)) as Workload, release)) return false;
    const sha = release.revision;
    if (process.env.DRY_RUN === "true") {
      console.info(`dry-run deploy-succeeded ${sha}`);
      return true;
    }
    // Retry delivery of the completed rollout even if readiness changes later.
    for (let attempt = 0; ; attempt += 1) {
      try {
        const token = await installationToken();
        if (await postSuccess((path, body) => github(path, token, body), sha)) {
          console.info(`deploy-succeeded ${sha}`);
        }
        return true;
      } catch (error) {
        if (attempt === 5) throw error;
        await delay(2000 * 2 ** attempt);
      }
    }
  });
}

if ((import.meta as ImportMeta & { main: boolean }).main) {
  main().catch((error) => {
    console.error("Could not start rollout reporter", errorLabel(error));
    process.exitCode = 1;
  });
}
