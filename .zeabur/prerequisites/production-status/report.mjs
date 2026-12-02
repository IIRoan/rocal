import { createPrivateKey, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { get } from "node:https";
import { setTimeout as delay } from "node:timers/promises";

const namespace = "solace-mail";
const repository = "IIRoan/rocal";
const context = "zeabur/production";
const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount";
const appSecret = "/var/run/secrets/zeabur-github";
const buildsPath = `/apis/builder.zeabur.com/v1alpha1/namespaces/${namespace}/buildruns`;
const workloadsPath = `/apis/apps/v1/namespaces/${namespace}`;

export const workloads = [
  { build: "api", name: "solace-api", container: "api", resource: "deployments" },
  { build: "notifications", name: "notifications", container: "worker", resource: "deployments" },
  { build: "frontend", name: "solace-web", container: "frontend", resource: "statefulsets" },
];

export function readyImage(target, workload) {
  if (!workload || workload.metadata.deletionTimestamp) return;
  const { metadata, spec, status = {} } = workload;
  const replicas = spec.replicas;
  if (!(replicas > 0) || status.observedGeneration !== metadata.generation ||
      status.replicas !== replicas || status.updatedReplicas !== replicas ||
      status.readyReplicas !== replicas || status.availableReplicas !== replicas ||
      status.terminatingReplicas > 0) return;
  if (target.resource === "statefulsets" &&
      (!status.currentRevision || status.currentRevision !== status.updateRevision)) return;
  return spec.template.spec.containers.find(({ name }) => name === target.container)?.image;
}

function imageMatches({ status }, repository, reference) {
  if (status.image !== repository || !/^sha256:[a-f0-9]{64}$/.test(status.imageDigest)) return false;
  const [image, digest] = reference.split("@");
  if (digest && digest !== status.imageDigest) return false;
  if (digest && image === repository) return true;
  return (status.tags ?? []).some((tag) => image === `${repository}:${tag}`);
}

export function deployedRevision(images, runs) {
  const candidates = workloads.map(({ build }) => new Set(runs.filter((run) =>
    run.spec.buildRef === build && run.spec.ref === "refs/heads/master" &&
    /^[a-f0-9]{40}$/.test(run.spec.revision) && run.status?.phase === "Succeeded" &&
    imageMatches(run, `zot.zot.svc:5000/${namespace}/${build}`, images[build]),
  ).map((run) => run.spec.revision)));
  const matches = [...candidates[0]].filter((sha) => candidates.every((set) => set.has(sha)));
  return matches.length === 1 ? matches[0] : undefined;
}

export function observeRollouts({ readRuns, verifyImages, report, retry = delay }) {
  const images = {};
  const queued = new Set();
  let latest;
  let work = Promise.resolve();

  return function observe(target, workload) {
    images[target.build] = readyImage(target, workload);
    if (!workloads.every(({ build }) => images[build])) return work;

    const snapshot = { ...images };
    const key = workloads.map(({ build }) => snapshot[build]).join(" ");
    if (key === latest || queued.has(key)) return work;
    queued.add(key);
    work = work.then(async () => {
      let verifiedSha;
      try {
        for (let attempt = 0; ; attempt += 1) {
          try {
            if (!verifiedSha) {
              const candidate = deployedRevision(snapshot, await readRuns());
              if (!candidate || !await verifyImages(snapshot)) return;
              verifiedSha = candidate;
            }
            await report(verifiedSha);
            latest = key;
            return;
          } catch (error) {
            if (attempt === 5) throw error;
            await retry(2000 * 2 ** attempt);
          }
        }
      } catch (error) {
        console.error("Could not report rollout success", error.code ?? error.name);
      } finally {
        queued.delete(key);
      }
    });
    return work;
  };
}

function httpError(service, status) {
  return Object.assign(new Error(`${service} request failed`), { code: `${service}-${status}` });
}

function kubernetes(ca) {
  return async (path, timeout = 10000) => {
    const token = (await readFile(`${serviceAccount}/token`, "utf8")).trim();
    return new Promise((resolve, reject) => {
      get(new URL(path, "https://kubernetes.default.svc"), {
        ca,
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeout),
      }, resolve).on("error", reject);
    });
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

async function readJson(request, path) {
  const response = await request(path);
  if (response.statusCode !== 200) {
    response.resume();
    throw httpError("kubernetes", response.statusCode);
  }
  let body = "";
  for await (const chunk of response.setEncoding("utf8")) body += chunk;
  return JSON.parse(body);
}

async function readBuildRuns(request) {
  const runs = [];
  let page;
  do {
    const parameters = new URLSearchParams({
      labelSelector: "builder.zeabur.com/build in (api,notifications,frontend)",
      limit: "100",
    });
    if (page) parameters.set("continue", page);
    const result = await readJson(request, `${buildsPath}?${parameters}`);
    runs.push(...result.items);
    page = result.metadata.continue;
  } while (page);
  return runs;
}

export async function watchWorkload(request, target, observe, signal) {
  const path = `${workloadsPath}/${target.resource}`;
  const fieldSelector = `metadata.name=${target.name}`;
  let resourceVersion;
  while (!signal?.aborted) {
    try {
      if (!resourceVersion) {
        const initial = await readJson(request, `${path}?${new URLSearchParams({ fieldSelector })}`);
        resourceVersion = initial.metadata.resourceVersion;
        observe(target, initial.items[0]);
      }
      const parameters = new URLSearchParams({
        fieldSelector, resourceVersion, watch: "true", allowWatchBookmarks: "true", timeoutSeconds: "300",
      });
      const response = await request(`${path}?${parameters}`, 320000);
      if (response.statusCode !== 200) {
        response.resume();
        if (response.statusCode === 410) {
          resourceVersion = undefined;
          continue;
        }
        throw httpError("kubernetes", response.statusCode);
      }
      for await (const line of lines(response)) {
        const { type, object } = JSON.parse(line);
        if (type === "ERROR") {
          if (object.code === 410) {
            resourceVersion = undefined;
            break;
          }
          throw httpError("kubernetes", object.code);
        }
        resourceVersion = object.metadata.resourceVersion;
        if (type === "ADDED" || type === "MODIFIED") observe(target, object);
        if (type === "DELETED") observe(target, undefined);
        if (signal?.aborted) return;
      }
    } catch (error) {
      console.error(`Retrying ${target.name} watch`, error.code ?? error.name);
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
  const observe = observeRollouts({
    readRuns: () => readBuildRuns(request),
    verifyImages: async (images) => {
      const current = await Promise.all(workloads.map(async (target) => {
        const workload = await readJson(request, `${workloadsPath}/${target.resource}/${target.name}`);
        return readyImage(target, workload) === images[target.build];
      }));
      return current.every(Boolean);
    },
    report: async (sha) => {
      if (process.env.DRY_RUN === "true") {
        console.info(`dry-run deploy-succeeded ${sha}`);
        return;
      }
      const token = await installationToken();
      if (await postSuccess((path, body) => github(path, token, body), sha)) {
        console.info(`deploy-succeeded ${sha}`);
      }
    },
  });
  console.info("Watching Solace frontend, API and notifications rollouts");
  await Promise.all(workloads.map((target) => watchWorkload(request, target, observe)));
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("Could not start rollout reporter", error.code ?? error.name);
    process.exitCode = 1;
  });
}
