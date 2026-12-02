import { createPrivateKey, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { get } from "node:https";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

const repository = "IIRoan/rocal";
const context = "zeabur/production";
const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount";
const appSecret = "/var/run/secrets/zeabur-github";
const workloadsPath = "/apis/apps/v1/namespaces/solace-mail";

function readyImage(workload, container) {
  const { metadata, spec, status = {} } = workload;
  const replicas = spec.replicas;
  if (metadata.deletionTimestamp || !(replicas > 0) || status.observedGeneration !== metadata.generation ||
      status.replicas !== replicas || status.updatedReplicas !== replicas ||
      status.readyReplicas !== replicas || status.availableReplicas !== replicas ||
      status.terminatingReplicas > 0) return;
  return spec.template.spec.containers.find(({ name }) => name === container)?.image;
}

export function completedRelease(frontend) {
  const { currentRevision, updateRevision } = frontend.status ?? {};
  const image = readyImage(frontend, "frontend");
  if (!image || !currentRevision || currentRevision !== updateRevision) return;
  try {
    const release = JSON.parse(frontend.metadata.annotations?.["solace.onl/release"] ?? "null");
    if (release?.frontend === image && /^[a-f0-9]{40}$/.test(release.revision) &&
        typeof release.api === "string" && typeof release.notifications === "string") return release;
  } catch {
    // Older and manually updated workloads may lack valid release metadata.
  }
}

export async function backendsReady(read, release) {
  const checks = await Promise.all([
    { key: "api", name: "solace-api", container: "api" },
    { key: "notifications", name: "notifications", container: "worker" },
  ].map(async ({ key, name, container }) =>
    readyImage(await read(`${workloadsPath}/deployments/${name}`), container) === release[key]));
  return checks.every(Boolean);
}

function httpError(service, status) {
  return Object.assign(new Error(`${service} request failed`), { code: `${service}-${status}` });
}

function kubernetes(ca) {
  return async (path, timeout = 10000) => {
    const token = (await readFile(`${serviceAccount}/token`, "utf8")).trim();
    const response = await new Promise((resolve, reject) => {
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

async function* lines(response) {
  let rest = "";
  for await (const chunk of response.setEncoding("utf8")) {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop();
    for (const line of parts) if (line) yield line;
  }
  if (rest) yield rest;
}

export async function watchFrontend(request, complete, signal) {
  const parameters = new URLSearchParams({
    fieldSelector: "metadata.name=solace-web",
    watch: "true",
    sendInitialEvents: "true",
    resourceVersionMatch: "NotOlderThan",
    allowWatchBookmarks: "true",
    timeoutSeconds: "300",
  });
  const path = `${workloadsPath}/statefulsets?${parameters}`;
  let reported;
  while (!signal?.aborted) {
    try {
      const response = await request(path, 320000);
      for await (const line of lines(response)) {
        const { type, object } = JSON.parse(line);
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
      console.error("Retrying Solace rollout watch", error.code ?? error.name);
      await delay(5000);
    }
  }
}

const jwtPart = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

function appJwt(issuer, key) {
  const now = Math.floor(Date.now() / 1000);
  const claims = `${jwtPart({ alg: "RS256", typ: "JWT" })}.${jwtPart({ iss: issuer, iat: now - 60, exp: now + 540 })}`;
  return `${claims}.${sign("RSA-SHA256", Buffer.from(claims), key).toString("base64url")}`;
}

async function github(path, token, body) {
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
  return response.json();
}

async function installationToken() {
  const issuer = (await readFile(`${appSecret}/app-id`, "utf8")).trim();
  const key = createPrivateKey(await readFile(`${appSecret}/private-key`, "utf8"));
  const jwt = appJwt(issuer, key);
  const installation = await github(`/repos/${repository}/installation`, jwt);
  const { token } = await github(`/app/installations/${installation.id}/access_tokens`, jwt, {
    repositories: ["rocal"],
    permissions: { statuses: "write" },
  });
  return token;
}

export async function postSuccess(request, sha) {
  const prior = await request(`/repos/${repository}/commits/${sha}/status?per_page=100`);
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
    if (!await backendsReady(async (path) => json(await request(path)), release)) return false;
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

if (import.meta.main) {
  main().catch((error) => {
    console.error("Could not start rollout reporter", error.code ?? error.name);
    process.exitCode = 1;
  });
}
