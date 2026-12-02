import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { postSuccess, readyRevision, watchFrontend, workloads } from "../.zeabur/prerequisites/production-status/report.mjs";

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

test("verify all three live workloads against the deployed SHA", async () => {
  const current = Object.fromEntries(workloads.map((target) => [target.name, workload(target)]));
  const read = async (path) => path.includes("/buildruns?")
    ? { items: [...runs, run("api", differentSha), run("frontend", differentSha)] }
    : current[path.split("/").at(-1)];
  const observed = image("frontend");
  assert.equal(await readyRevision(read, observed), sha);
  for (const [target, status] of [
    [api, { observedGeneration: 6 }],
    [notifications, { terminatingReplicas: 1 }],
    [frontend, { currentRevision: "old" }],
    [frontend, { availableReplicas: 1 }],
  ]) {
    current[target.name] = workload(target, status);
    assert.equal(await readyRevision(read, observed), undefined);
    current[target.name] = workload(target);
  }
  assert.equal(await readyRevision(read, image("frontend", differentSha)), undefined);
  current[api.name].spec.template.spec.containers[0].image = image("api", differentSha);
  assert.equal(await readyRevision(read, observed), undefined);
  current[api.name] = workload(api);
  const wrongDigest = observed.replace(digest, `sha256:${"2".repeat(64)}`);
  current[frontend.name].spec.template.spec.containers[0].image = wrongDigest;
  assert.equal(await readyRevision(read, wrongDigest), undefined);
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

test("one watch checks completion across reconnects and ignores later downtime", async () => {
  const requests = [];
  const seen = [];
  const abort = new AbortController();
  const event = (type, object) => `${JSON.stringify({ type, object })}\n`;
  const frames = [
    event("ADDED", workload(frontend, { readyReplicas: 1 })),
    [event("ADDED", workload(frontend)), event("MODIFIED", workload(frontend, { readyReplicas: 0 })),
      event("MODIFIED", workload(frontend)), event("DELETED", {})].join(""),
  ];
  const request = async (path) => {
    requests.push(new URL(path, "https://example.test").searchParams);
    const body = frames.shift();
    if (!body) abort.abort();
    const response = Readable.from(body ? [body.slice(0, 8), body.slice(8)] : []);
    return Object.assign(response, { statusCode: 200 });
  };
  await watchFrontend(request, async (image) => {
    seen.push(image);
    return true;
  }, abort.signal);
  assert.deepEqual(seen, [image("frontend")]);
  assert.equal(requests.length, 3);
  for (const parameters of requests) {
    assert.equal(parameters.get("fieldSelector"), "metadata.name=solace-web");
    assert.equal(parameters.get("watch"), "true");
    assert.equal(parameters.get("sendInitialEvents"), "true");
  }
});
