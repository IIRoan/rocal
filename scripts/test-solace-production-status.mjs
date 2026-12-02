import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import {
  deployedRevision, observeRollouts, postSuccess, readyImage, watchWorkload, workloads,
} from "../.zeabur/prerequisites/production-status/report.mjs";

const [api, notifications, frontend] = workloads;
const sha = "a".repeat(40);
const differentSha = "b".repeat(40);
const digest = `sha256:${"1".repeat(64)}`;

function run(build, revision = sha) {
  return {
    spec: { buildRef: build, ref: "refs/heads/master", revision },
    status: {
      phase: "Succeeded",
      image: `zot.zot.svc:5000/solace-mail/${build}`,
      imageDigest: digest,
      tags: [`master-1234-${revision.slice(0, 7)}`],
    },
  };
}

function image(build, revision) {
  const { status } = run(build, revision);
  const reference = `${status.image}:${status.tags[0]}`;
  return build === "frontend" ? `${reference}@${status.imageDigest}` : reference;
}

function workload(target, override = {}) {
  return {
    metadata: { generation: 7 },
    spec: {
      replicas: 2,
      template: { spec: { containers: [{ name: target.container, image: image(target.build) }] } },
    },
    status: {
      observedGeneration: 7,
      replicas: 2,
      updatedReplicas: 2,
      readyReplicas: 2,
      availableReplicas: 2,
      currentRevision: "new",
      updateRevision: "new",
      ...override,
    },
  };
}

const runs = workloads.map(({ build }) => run(build));

test("one successful release requires all three completed rollouts", async () => {
  const reports = [];
  const observe = observeRollouts({
    readRuns: async () => runs,
    verifyImages: async () => true,
    report: async (revision) => { reports.push(revision); },
  });
  await observe(api, workload(api));
  await observe(notifications, workload(notifications, { terminatingReplicas: 1 }));
  await observe(frontend, workload(frontend, { currentRevision: "old" }));
  await observe(frontend, workload(frontend));
  assert.deepEqual(reports, []);
  await observe(notifications, workload(notifications));
  assert.deepEqual(reports, [sha]);

  await observe(frontend, workload(frontend, { readyReplicas: 0 }));
  await observe(api, undefined);
  await observe(api, workload(api));
  await observe(frontend, workload(frontend));
  assert.deepEqual(reports, [sha]);
});

test("matching counts cannot make old generations or incomplete readiness eligible", () => {
  assert.equal(readyImage(api, workload(api, { observedGeneration: 6 })), undefined);
  assert.equal(readyImage(frontend, workload(frontend, { availableReplicas: 1 })), undefined);
  assert.equal(readyImage(frontend, workload(frontend, { currentRevision: undefined })), undefined);
});

test("identify the deployed commit even if a newer build has completed", () => {
  const images = Object.fromEntries(workloads.map(({ build }) => [build, image(build)]));
  assert.equal(deployedRevision(images, [...runs, run("frontend", differentSha)]), sha);
  assert.equal(deployedRevision({ ...images, api: image("api", differentSha) }, [...runs, run("api", differentSha)]), undefined);
  assert.equal(deployedRevision({ ...images, frontend: images.frontend.replace(digest, `sha256:${"2".repeat(64)}`) }, runs), undefined);
});

test("a live recheck rejects stale watch state", async () => {
  const reports = [];
  const observe = observeRollouts({
    readRuns: async () => runs,
    verifyImages: async () => false,
    report: async (revision) => { reports.push(revision); },
  });
  for (const target of workloads) await observe(target, workload(target));
  assert.deepEqual(reports, []);
});

test("a request failure can retry a verified success after a later outage", async () => {
  const reports = [];
  let attempts = 0;
  const observe = observeRollouts({
    readRuns: async () => runs,
    verifyImages: async () => attempts === 0,
    report: async (revision) => {
      attempts += 1;
      if (attempts === 1) throw Error("GitHub unavailable");
      reports.push(revision);
    },
    retry: async () => { observe(frontend, workload(frontend, { readyReplicas: 0 })); },
  });
  for (const target of workloads) await observe(target, workload(target));
  assert.deepEqual(reports, [sha]);
});

test("GitHub writes only a success and skips an existing success for that commit", async () => {
  const writes = [];
  let statuses = [];
  const request = async (path, body) => {
    if (body) {
      writes.push({ path, body });
      statuses = [body];
    }
    return { statuses };
  };
  assert.equal(await postSuccess(request, sha), true);
  assert.equal(await postSuccess(request, sha), false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, `/repos/IIRoan/rocal/statuses/${sha}`);
  assert.equal(writes[0].body.context, "zeabur/production");
  assert.equal(writes[0].body.state, "success");
});

test("a watch resumes from its bookmark and lists again after the version expires", async () => {
  const requests = [];
  const seen = [];
  const abort = new AbortController();
  const list = (version) => JSON.stringify({ metadata: { resourceVersion: version }, items: [] });
  const watch = (version) => `${JSON.stringify({ type: "BOOKMARK", object: { metadata: { resourceVersion: version } } })}\n`;
  const modified = `${JSON.stringify({ type: "MODIFIED", object: { metadata: { resourceVersion: "31" } } })}\n`;
  const responses = [[200, list("10")], [200, watch("20")], [410, ""], [200, list("30")], [200, modified]];
  const request = async (path) => {
    requests.push(new URL(path, "https://example.test").searchParams);
    const [statusCode, body] = responses.shift();
    return Object.assign(Readable.from([body.slice(0, 8), body.slice(8)]), { statusCode });
  };
  await watchWorkload(request, frontend, (_, object) => {
    seen.push(object?.metadata.resourceVersion);
    if (object) abort.abort();
  }, abort.signal);
  assert.deepEqual(seen, [undefined, undefined, "31"]);
  assert.deepEqual(requests.map((parameters) => parameters.get("resourceVersion")), [null, "10", "20", null, "30"]);
  assert.ok(requests.every((parameters) => parameters.get("fieldSelector") === "metadata.name=solace-web"));
});
